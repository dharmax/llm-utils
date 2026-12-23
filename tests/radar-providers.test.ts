/**
 * Responsibility: Verify discovery and Radar preserve useful model facts without authorizing inference.
 * Scope: Synthetic credentials and loopback model/catalog endpoints, no live provider access.
 */
import {expect,test} from 'bun:test'
import {mkdtemp,rm} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {Asker,ProviderDiscovery,refreshModelAdvice,readModelAdvice,z} from '../src/index.ts'

const hardware=async()=>({platform:'fixture',architecture:'fixture',ramBytes:16*1024**3,cpu:'fixture',logicalCpus:8,gpus:[]})
const routerKey='fixture-openrouter-secret',groqKey='fixture-groq-secret'
const image=Uint8Array.from(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jc1sAAAAASUVORK5CYII=','base64'))
const routerModels=[
    {id:'vendor/vision:free',context_length:65536,top_provider:{max_completion_tokens:4096},
        architecture:{input_modalities:['text','image'],output_modalities:['text']},
        endpoints:['/api/v1/chat/completions'],supported_parameters:['tools','structured_outputs','reasoning'],
        pricing:{prompt:'0',completion:'0',input_cache_read:'0'},description:'Untrusted description '+routerKey},
    {id:'vendor/paid',context_length:10000,pricing:{prompt:0.0000002,completion:'0.0000008',input_cache_read:'bogus'}},
]
const groqModels=[
    {id:'fixture-vision',active:true,context_window:128000,max_completion_tokens:4096},
    {id:'retired',active:false,context_window:1000,max_completion_tokens:100},
]

test('Radar detects new configured gateways without making them eligible, reads only account model metadata, and permits an explicitly chosen image provider',async()=>{
    let routerReads=0,groqReads=0,groqWrites=0,ollamaTags=0
    const local=Bun.serve({hostname:'127.0.0.1',port:0,fetch(req){
        if(new URL(req.url).pathname==='/api/tags'){ollamaTags++;return Response.json({models:[{name:'fixture-local:latest'}]})}
        if(new URL(req.url).pathname==='/api/show')return Response.json({capabilities:['completion','vision','thinking'],details:{family:'fixture'}})
        return new Response('',{status:404})
    }})
    const router=Bun.serve({hostname:'127.0.0.1',port:0,fetch(req){
        expect(new URL(req.url).pathname).toBe('/api/v1/models/user')
        expect(req.method).toBe('GET')
        expect(req.headers.get('Authorization')).toBe('Bearer '+routerKey)
        routerReads++;return Response.json({data:routerModels})
    }})
    const groq=Bun.serve({hostname:'127.0.0.1',port:0,async fetch(req){
        expect(req.headers.get('Authorization')).toBe('Bearer '+groqKey)
        if(new URL(req.url).pathname==='/openai/v1/models'){
            expect(req.method).toBe('GET')
            groqReads++;return Response.json({data:groqModels})
        }
        expect(new URL(req.url).pathname).toBe('/openai/v1/chat/completions')
        expect(req.method).toBe('POST');groqWrites++
        const body=await req.json()
        expect(body.model).toBe('fixture-vision')
        expect(body.messages.at(-1).content[1].image_url.url).toBe('data:image/png;base64,'+Buffer.from(image).toString('base64'))
        expect(body.response_format.type).toBe('json_schema')
        return Response.json({choices:[{message:{content:'{"text":"Fictional document"}'},finish_reason:'stop'}]})
    }})
    const env={OPENROUTER_API_KEY:routerKey,OPENROUTER_BASE_URL:router.url.origin+'/api/v1',
        GROQ_API_KEY:groqKey,GROQ_BASE_URL:groq.url.origin+'/openai/v1'}
    const before=Object.fromEntries(Object.keys(env).map(key=>[key,process.env[key]]))
    try{
        Object.assign(process.env,env)
        const configs=await ProviderDiscovery.discover({ollamaHost:local.url.origin})
        expect(configs.openrouter).toMatchObject({id:'openrouter',baseUrl:env.OPENROUTER_BASE_URL,available:false,redirect:'error'})
        expect(configs.groq).toMatchObject({id:'groq',baseUrl:env.GROQ_BASE_URL,available:false,redirect:'error'})
        expect(routerReads+groqReads+groqWrites).toBe(0)
        const facts=await ProviderDiscovery.discoverEnvironment({providers:configs,hardware})
        const routerFacts=facts.providers.find(p=>p.id==='openrouter')
        const groqFacts=facts.providers.find(p=>p.id==='groq')
        expect(routerFacts).toMatchObject({configured:true,available:false,verification:'verified',catalogue:'account'})
        expect(routerFacts?.models?.[0]).toMatchObject({id:'vendor/vision:free',contextWindow:65536,maxOutputTokens:4096,
            inputModalities:['text','image'],outputModalities:['text'],supportedEndpoints:['/api/v1/chat/completions'],
            supportedParameters:['tools','structured_outputs','reasoning'],inputPer1M:0,outputPer1M:0,cachedInputPer1M:0})
        expect(routerFacts?.models?.[1]?.inputPer1M).toBeCloseTo(0.2)
        expect(routerFacts?.models?.[1]?.cachedInputPer1M).toBeUndefined()
        expect(groqFacts).toMatchObject({configured:true,available:false,verification:'verified',catalogue:'account',
            models:[{id:'fixture-vision',contextWindow:128000,maxOutputTokens:4096}]})
        expect(groqFacts?.models?.[0]?.inputModalities).toBeUndefined()
        expect(facts.providers.find(p=>p.id==='ollama')?.models?.[0]).toMatchObject({
            capabilities:['completion','vision','thinking'],inputModalities:['text','image'],outputModalities:['text']})
        expect(JSON.stringify(facts)).not.toContain(routerKey)
        expect(JSON.stringify(facts)).not.toContain(groqKey)
        expect(JSON.stringify(facts)).not.toContain('Untrusted description')
        expect(routerReads).toBe(1);expect(groqReads).toBe(1)
        const unapproved=new Asker({providers:[configs.groq!],defaultModel:'groq/fixture-vision',advicePath:false})
        expect((await unapproved.ask('Must not send')).ok).toBe(false)
        expect(groqWrites).toBe(0)
        const approved=new Asker({providers:[{...configs.groq!,available:true}],defaultModel:'groq/fixture-vision',advicePath:false})
        expect((await approved.json('Read this fictional image',z.object({text:z.string()}),{
            images:[{mimeType:'image/png',bytes:image}],model:'groq/fixture-vision',allowedProviders:['groq']})).data?.text).toBe('Fictional document')
        expect(groqWrites).toBe(1)
        expect(ollamaTags).toBe(2) // explicit discovery and explicit environment observation
    }finally{
        for(const [key,value] of Object.entries(before))if(value===undefined)delete process.env[key];else process.env[key]=value
        local.stop(true);router.stop(true);groq.stop(true)
    }
})

test('Public catalogues, gateway redirects, and partial/oversized model lists never masquerade as authenticated usable models',async()=>{
    let forwarded=0,mode:'public'|'redirect'|'large'|'partial'|'invalid'='public'
    const other=Bun.serve({hostname:'127.0.0.1',port:0,fetch(){forwarded++;return Response.json({data:groqModels})}})
    const server=Bun.serve({hostname:'127.0.0.1',port:0,fetch(req){
        if(mode==='public'){
            expect(new URL(req.url).pathname).toBe('/models')
            expect(req.headers.get('Authorization')).toBeNull()
            return Response.json({data:routerModels})
        }
        if(mode==='redirect')return Response.redirect(other.url,307)
        if(mode==='large')return Response.json({data:[{id:'fixture',ignored:'a'.repeat(5*1024*1024)}]})
        if(mode==='partial')return Response.json({data:groqModels,total_count:10,links:{next:'/models?offset=2'}})
        return Response.json({unexpected:'malformed list'})
    }})
    const inspect=(id:string,apiKey?:string)=>ProviderDiscovery.discoverEnvironment({hardware,
        providers:{[id]:{id,baseUrl:server.url.origin,apiKey,available:true}}})
    try{
        const publicFacts=await inspect('openrouter')
        expect(publicFacts.providers[0]).toMatchObject({verification:'unverified',catalogue:'public'})
        expect(publicFacts.providers[0]?.models?.[0]?.inputModalities).toEqual(['text','image'])
        mode='redirect'
        expect((await inspect('groq',groqKey)).providers[0]?.verification).toBe('unverified')
        expect(forwarded).toBe(0)
        mode='large'
        expect((await inspect('groq',groqKey)).providers[0]).toMatchObject({verification:'unverified'})
        expect((await inspect('groq',groqKey)).providers[0]?.models).toBeUndefined()
        mode='partial'
        expect((await inspect('openrouter',routerKey)).providers[0]).toMatchObject({verification:'verified',catalogue:'account'})
        expect((await inspect('openrouter',routerKey)).providers[0]?.models).toBeUndefined()
        mode='invalid'
        expect((await inspect('groq',groqKey)).providers[0]?.verification).toBe('unverified')
    }finally{server.stop(true);other.stop(true)}
})

test('Radar research receives a modality-aware workload portfolio and current sanitized metadata without inference, then persists the actual evidence',async()=>{
    let tags=0,shows=0,remoteReads=0
    const local=Bun.serve({hostname:'127.0.0.1',port:0,fetch(req){
        if(new URL(req.url).pathname==='/api/tags'){tags++;return Response.json({models:[{name:'fixture-local'}]})}
        if(new URL(req.url).pathname==='/api/show'){shows++;return Response.json({capabilities:['completion','vision']})}
        throw Error('Unexpected local operation')
    }})
    const remote=Bun.serve({hostname:'127.0.0.1',port:0,fetch(req){
        expect(req.method).toBe('GET');remoteReads++;return Response.json({data:routerModels})
    }})
    const directory=await mkdtemp(join(tmpdir(),'llm-radar-portfolio-'))
    try{
        const advicePath=join(directory,'advice.json')
        const snapshot=await refreshModelAdvice({id:'fixture-advisor',async research({prompt,environment}){
            expect(prompt).toContain('Document OCR in Hebrew')
            expect(prompt).toContain('inputModalities')
            expect(prompt).toContain('uncached prefill')
            expect(prompt).toContain('reasoning tokens')
            expect(prompt).not.toContain(routerKey)
            expect(environment.providers.find(p=>p.id==='openrouter')).toMatchObject({catalogue:'account',verification:'verified'})
            return {workloads:{
                scan:{primary:{target:{providerId:'ollama',modelId:'fixture-local'},availability:'installed',
                    capabilities:['vision'],reason:'Local candidate, evaluate accuracy on representative scans.'},fallbacks:[]},
                fast:{primary:{target:{providerId:'openrouter',modelId:'vendor/vision:free'},availability:'accessible',
                    reason:'Account-listed candidate, verify actual rate limits and inference before use.'},fallbacks:[]}
            },recommendedPulls:[],notes:['Catalog visibility is not billing or inference proof.']}
        }},{
            scan:{description:'Document OCR in Hebrew',inputModalities:['image','text'],outputModalities:['text'],requiresStructuredOutput:true},
            fast:{description:'Short low-latency classification',maxLatencyMs:2000,thinking:'off'}
        },{providers:{
            ollama:{id:'ollama',host:local.url.origin,local:true},
            openrouter:{id:'openrouter',baseUrl:remote.url.origin,apiKey:routerKey,available:false}
        },hardware,advicePath})
        expect(tags).toBe(1);expect(shows).toBe(1);expect(remoteReads).toBe(1)
        expect(readModelAdvice(advicePath)).toEqual(snapshot)
        expect(JSON.stringify(snapshot)).not.toContain(routerKey)
        expect(snapshot.environment.providers.find(p=>p.id==='ollama')?.models?.[0]?.inputModalities).toContain('image')
    }finally{await rm(directory,{recursive:true,force:true});local.stop(true);remote.stop(true)}
})

test('The public OpenRouter catalogue is a Radar candidate even before any credentials or spending are configured',async()=>{
    const original=globalThis.fetch
    const key=process.env.OPENROUTER_API_KEY,base=process.env.OPENROUTER_BASE_URL
    let reads=0
    try{
        delete process.env.OPENROUTER_API_KEY;delete process.env.OPENROUTER_BASE_URL
        const candidate=ProviderDiscovery.configured().openrouter
        expect(candidate).toMatchObject({id:'openrouter',available:false,local:false,redirect:'error'})
        expect(candidate?.apiKey).toBeUndefined();expect(candidate?.baseUrl).toBeUndefined()
        // The earlier loopback actor verifies actual public transport; this boundary witness
        // checks the zero-configuration canonical endpoint without contacting that service.
        globalThis.fetch=(async (input,init)=>{
            expect(String(input)).toBe('https://openrouter.ai/api/v1/models')
            expect(new Headers(init?.headers).get('Authorization')).toBeNull()
            expect(init?.redirect).toBe('error')
            reads++
            return Response.json({data:routerModels})
        }) as typeof fetch
        const result=await ProviderDiscovery.discoverEnvironment({providers:{openrouter:candidate!},hardware})
        expect(result.providers[0]).toMatchObject({configured:false,available:false,verification:'unverified',catalogue:'public'})
        expect(result.providers[0]?.models?.[0]?.inputModalities).toEqual(['text','image'])
        const disabled=new Asker({providers:[candidate!],defaultModel:'openrouter/vendor/vision:free',advicePath:false})
        expect((await disabled.ask('No inference yet')).ok).toBe(false)
        expect(reads).toBe(1)
    }finally{
        globalThis.fetch=original
        if(key===undefined)delete process.env.OPENROUTER_API_KEY;else process.env.OPENROUTER_API_KEY=key
        if(base===undefined)delete process.env.OPENROUTER_BASE_URL;else process.env.OPENROUTER_BASE_URL=base
    }
})
