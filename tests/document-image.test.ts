/**
 * Responsibility: Verify that an application can ask its chosen model to read a document image.
 * Scope: Synthetic image bytes and real loopback provider transport; no live inference.
 */
import {expect,test} from 'bun:test'
import {Asker,CompletionEngine,OpenAIAdapter,OllamaProvider,ModelRouter,PromptEngine,z,type ImageInput,type ModelAdviceSnapshot,type SystemOneAssessment} from '../src/index.ts'

const bytes=Uint8Array.from(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jc1sAAAAASUVORK5CYII=','base64'))
const base64=Buffer.from(bytes).toString('base64')
const images=[{mimeType:'image/png' as const,bytes}]
const schema=z.object({text:z.string()})
const answer=JSON.stringify({text:'Fictional receipt total 42'})
const response={choices:[{message:{content:answer}}],content:[{type:'text',text:answer}],candidates:[{content:{parts:[{text:answer}]}}],message:{content:answer},done_reason:'stop'}

test('A document reader sends the original image and typed question to the configured vision model; normal text still works',async()=>{
    const requests:any[]=[]
    const server=Bun.serve({hostname:'127.0.0.1',port:0,async fetch(req){if(new URL(req.url).pathname==='/api/show')return Response.json({capabilities:['completion','vision']});requests.push(await req.json());return Response.json(response)}})
    try{
        for(const id of ['ollama','openai','google','anthropic','custom']){
            const reader=new Asker({providers:[{id,baseUrl:server.url.origin,apiKey:'fictional',redirect:'error'}],defaultModel:id+'/vision-fixture',advicePath:false})
            const result=await reader.json('Read the literal document text.',schema,{images})
            expect(result.data).toEqual({text:'Fictional receipt total 42'})
            const body=requests.at(-1)
            expect(JSON.stringify(body)).toContain('Read the literal document text.')
            // Each selected wire protocol must send the same original bytes, not merely mention an attachment.
            if(id==='ollama')expect(body.messages.at(-1).images).toEqual([base64])
            else if(id==='google')expect(body.contents[0].parts[1].inlineData).toEqual({mimeType:'image/png',data:base64})
            else if(id==='anthropic')expect(body.messages[0].content[1].source).toEqual({type:'base64',media_type:'image/png',data:base64})
            else expect(body.messages.at(-1).content[1].image_url.url).toBe('data:image/png;base64,'+base64)
            expect((await reader.json('Text only',schema)).ok).toBe(true)
            expect(JSON.stringify(requests.at(-1))).not.toContain(base64)
        }
    }finally{server.stop(true)}
})

test('Malformed or oversized image input is refused before transport, and redirect or fallback cannot resend document bytes',async()=>{
    let received=0,forwarded=0
    const other=Bun.serve({hostname:'127.0.0.1',port:0,fetch(){forwarded++;return Response.json(response)}})
    const original=Bun.serve({hostname:'127.0.0.1',port:0,fetch(req){if(new URL(req.url).pathname==='/api/show')return Response.json({capabilities:['vision']});received++;return Response.redirect(other.url,307)}})
    const reader=new Asker({providers:[{id:'ollama',host:original.url.origin},{id:'openai',baseUrl:other.url.origin}],defaultModel:'ollama/fixture',advicePath:false})
    try{
        expect((await reader.json('Read',schema,{images:[{mimeType:'image/jpeg',bytes}]})).failure?.kind).toBe('configuration')
        expect((await reader.json('Read',schema,{images,maxInputBytes:8})).failure?.code).toBe('input_size')
        expect(received).toBe(0)
        expect((await reader.json('Read',schema,{images})).ok).toBe(false)
        expect(received).toBe(1)
        expect(forwarded).toBe(0)
        const custom=new CompletionEngine([{id:'text-only',async generate(){throw new Error('must not call')}}])
        const result=await custom.generate('read',{providerId:'text-only',modelId:'fixture'},{id:'text-only'},{images})
        expect(result.failure?.kind).toBe('unsupported')
    }finally{original.stop(true);other.stop(true)}
})

test('A text-only Ollama model is reported as unsuitable without sending the scan to it or another provider',async()=>{
    let submitted=0
    const server=Bun.serve({hostname:'127.0.0.1',port:0,fetch(req){
        if(new URL(req.url).pathname==='/api/show')return Response.json({capabilities:['completion']})
        submitted++;return Response.json(response)
    }})
    try{
        const reader=new Asker({providers:[{id:'ollama',host:server.url.origin}],defaultModel:'ollama/text-only',advicePath:false})
        expect((await reader.json('Read',schema,{images})).failure?.code).toBe('vision_unavailable')
        expect(submitted).toBe(0)
        expect((await reader.json('Text only',schema)).ok).toBe(true)
        expect(submitted).toBe(1)
    }finally{server.stop(true)}
})

test('Native Responses protocol embeds the same image, not a public URL or remote file',async()=>{
    const fetchOriginal=globalThis.fetch
    let request:any
    globalThis.fetch=(async (_url,init)=>{request=JSON.parse(String(init?.body));expect(init?.redirect).toBe('error');return Response.json({output_text:answer,status:'completed'})}) as typeof fetch
    try{
        const result=await new OpenAIAdapter().generate({modelId:'fixture',prompt:'read',config:{id:'openai',apiKey:'fixture'},images})
        expect(result.ok).toBe(true)
        expect(request.input.at(-1).content[1]).toEqual({type:'input_image',image_url:'data:image/png;base64,'+base64})
    }finally{globalThis.fetch=fetchOriginal}
})

test('A document with no selected model or a disabled selected provider is not rerouted to an available model',async()=>{
    let selected=0,alternate=0
    const preferred=Bun.serve({hostname:'127.0.0.1',port:0,fetch(){selected++;return Response.json(response)}})
    const other=Bun.serve({hostname:'127.0.0.1',port:0,fetch(){alternate++;return Response.json(response)}})
    const fallback={id:'openai',baseUrl:other.url.origin,apiKey:'fictional'}
    const disabled={id:'selected',baseUrl:preferred.url.origin,enabled:false}
    try{
        const noDefault=new Asker({providers:[fallback],advicePath:false})
        expect((await noDefault.json('Read',schema,{images})).failure?.code).toBe('image_route')
        const configured=new Asker({providers:[disabled,fallback],defaultModel:'selected/fixture',advicePath:false})
        expect((await configured.json('Read',schema,{images})).failure?.code).toBe('image_route')
        expect((await configured.json('Read',schema,{images,model:'selected/fixture'})).failure?.code).toBe('image_route')
        expect((await configured.json('Read',schema,{images,model:'openai/fixture',allowedProviders:['selected']})).failure?.code).toBe('image_route')
        expect((await configured.json('Read',schema,{images,model:'openai/fixture',providerConfig:disabled})).failure?.code).toBe('image_route')
        expect(selected).toBe(0)
        expect(alternate).toBe(0)
        expect((await configured.json('Read',schema,{images,model:'openai/fixture'})).ok).toBe(true)
        expect(alternate).toBe(1)
    }finally{preferred.stop(true);other.stop(true)}
})

test('A document goes only to the explicitly configured model, never to a situated selector or task alternative',async()=>{
    const requests:unknown[]=[],selectorInputs:unknown[]=[],alternateRequests:unknown[]=[]
    const chosen=Bun.serve({hostname:'127.0.0.1',port:0,async fetch(req){requests.push(await req.json());return Response.json(response)}})
    const alternate=Bun.serve({hostname:'127.0.0.1',port:0,async fetch(req){alternateRequests.push(await req.json());return Response.json(response)}})
    const selector=Bun.serve({hostname:'127.0.0.1',port:0,async fetch(req){selectorInputs.push(await req.json());return Response.json({
        answers:{route:{choice:'choice1'}},backendId:'fixture',quality:'low',latencyMs:1
    })}})
    const providers={openai:{id:'openai',baseUrl:chosen.url.origin},alternate:{id:'alternate',baseUrl:alternate.url.origin}}
    const advice={
        updatedAt:'2026-12-23T00:00:00.000Z',advisor:'fixture',
        environment:{hardware:{platform:'fixture',architecture:'fixture',ramBytes:1,cpu:'fixture',logicalCpus:1,gpus:[]},providers:[]},
        workloads:{scan:{primary:{target:{providerId:'openai',modelId:'chosen'},availability:'accessible',reason:'fixture'},
            fallbacks:[{target:{providerId:'alternate',modelId:'other'},availability:'accessible',reason:'fixture'}]}},
        recommendedPulls:[],notes:[]
    } satisfies ModelAdviceSnapshot
    try{
        const reader=new Asker({
            providers,defaultModel:'openai/chosen',router:new ModelRouter({defaultModel:'openai/chosen',adviceSnapshot:advice,advicePath:false,providers}),
            systemOne:{async assess(state){return await (await fetch(selector.url,{method:'POST',body:JSON.stringify(state)})).json() as SystemOneAssessment}}
        })
        const result=await reader.json('Fictional private document question',schema,{images,task:'scan'})
        expect(result.model).toEqual({providerId:'openai',modelId:'chosen'})
        expect(result.ok).toBe(true)
        expect(requests).toHaveLength(1)
        expect(JSON.stringify(requests[0])).toContain(base64)
        expect(alternateRequests).toHaveLength(0)
        expect(selectorInputs).toHaveLength(0)
        // Ordinary text remains eligible for the configured selector.
        expect((await reader.ask('Text task', {task:'scan'})).model.providerId).toBe('alternate')
        expect(selectorInputs).toHaveLength(1)
        expect(alternateRequests).toHaveLength(1)
    }finally{chosen.stop(true);alternate.stop(true);selector.stop(true)}
})

test('While context or template loading waits, the selected document and provider cannot be changed by mutating caller objects',async()=>{
    const received:unknown[]=[]
    let alternate=0
    const chosen=Bun.serve({hostname:'127.0.0.1',port:0,async fetch(req){received.push(await req.json());return Response.json(response)}})
    const other=Bun.serve({hostname:'127.0.0.1',port:0,fetch(){alternate++;return Response.json(response)}})
    try{
        for(const templated of [false,true]){
            const entered=Promise.withResolvers<void>(),resume=Promise.withResolvers<void>()
            const mutableBytes=Uint8Array.from(bytes),document=[{mimeType:'image/png' as const,bytes:mutableBytes}]
            const target={providerId:'openai',modelId:'chosen'}
            const config={id:'openai',baseUrl:chosen.url.origin}
            const reader=new Asker({providers:[config],advicePath:false,promptEngine:new PromptEngine({async load(){
                entered.resolve();await resume.promise;return 'Read the document.'
            }})})
            const pending=templated?reader.promptJson('read',{},schema,{images:document,model:target,providerConfig:config}):
                reader.json('Read the document.',schema,{images:document,model:target,providerConfig:config,context:async()=>{
                    entered.resolve();await resume.promise;return 'Fictional context'
                }})
            await entered.promise
            mutableBytes.fill(0);document.length=0
            target.modelId='changed'
            config.baseUrl=other.url.origin
            resume.resolve()
            expect((await pending).model).toEqual({providerId:'openai',modelId:'chosen'})
            expect(JSON.stringify(received.at(-1))).toContain(base64)
            expect(alternate).toBe(0)
        }
        expect(received).toHaveLength(2)
    }finally{chosen.stop(true);other.stop(true)}
})

test('Sparse and genuinely oversized images are rejected before transport; image-capable custom adapters inherit redirect refusal',async()=>{
    let submitted=0
    const server=Bun.serve({hostname:'127.0.0.1',port:0,fetch(){submitted++;return Response.json(response)}})
    try{
        const reader=new Asker({providers:[{id:'openai',baseUrl:server.url.origin}],defaultModel:'openai/fixture',advicePath:false})
        const sparse=new Array<ImageInput>(1)
        expect((await reader.json('Read',schema,{images:sparse})).failure?.code).toBe('image_input')
        const large=new Uint8Array(8*1024*1024+1);large.set(bytes)
        expect((await reader.json('Read',schema,{images:[{mimeType:'image/png',bytes:large}]})).failure?.code).toBe('image_input')
        expect(submitted).toBe(0)
        const custom=new CompletionEngine([{id:'vision',supportsImages:true,async generate(options){
            expect(options.config.redirect).toBe('error')
            expect(options.images?.[0]?.bytes).toEqual(bytes)
            return {ok:true,text:'fictional',model:{providerId:'vision',modelId:options.modelId}}
        }}])
        expect((await custom.generate('read',{providerId:'vision',modelId:'fixture'},{id:'vision'},{images})).ok).toBe(true)
    }finally{server.stop(true)}
})

test('A redirected or canceled direct Ollama capability check never submits the document',async()=>{
    let submitted=0,forwarded=0,redirect=true
    const controller=new AbortController()
    const other=Bun.serve({hostname:'127.0.0.1',port:0,fetch(){forwarded++;return Response.json({capabilities:['vision']})}})
    const original=Bun.serve({hostname:'127.0.0.1',port:0,fetch(req){
        if(new URL(req.url).pathname==='/api/show'){
            if(redirect)return Response.redirect(other.url,308)
            controller.abort()
            return Response.json({capabilities:['vision']})
        }
        submitted++;return Response.json(response)
    }})
    try{
        const adapter=new OllamaProvider()
        const config={id:'ollama',host:original.url.origin}
        const failed=await adapter.generate({modelId:'vision-fixture',prompt:'Read',config,images})
        expect(failed.failure?.code).toBe('vision_probe')
        expect(forwarded).toBe(0)
        expect(submitted).toBe(0)
        redirect=false
        const canceled=await adapter.generate({modelId:'vision-fixture',prompt:'Read',config,images,signal:controller.signal})
        expect(canceled.failure?.kind).toBe('timeout')
        expect(forwarded).toBe(0)
        expect(submitted).toBe(0)
    }finally{original.stop(true);other.stop(true)}
})
