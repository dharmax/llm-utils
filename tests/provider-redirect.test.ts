/**
 * Responsibility: Verify that callers can confine provider requests to the configured origin.
 * Scope: Real two-listener synthetic transport and direct Responses option forwarding;
 * no live provider or private input.
 */
import {expect,test} from 'bun:test'
import {Asker,OpenAIAdapter,ProviderDiscovery,type ProviderConfig} from '../src/index.ts'

const marker='Fictional redirect test payload'
const response={
    choices:[{message:{content:'accepted'},finish_reason:'stop'}],
    content:[{type:'text',text:'accepted'}],
    candidates:[{content:{parts:[{text:'accepted'}]}}],
    message:{content:'accepted'},done_reason:'stop',
}

for(const id of ['openai','compatible-gateway','anthropic','google','ollama']){
    test(id+': explicit redirect refusal keeps inference at the configured origin, while default follows',async()=>{
        const forwarded:Array<{method:string;body:string}>=[]
        const target=Bun.serve({hostname:'127.0.0.1',port:0,async fetch(request){
            forwarded.push({method:request.method,body:await request.text()})
            return Response.json(response)
        }})
        let status=307
        const received:string[]=[]
        const gateway=Bun.serve({hostname:'127.0.0.1',port:0,async fetch(request){
            received.push(await request.text())
            return Response.redirect(target.url,status)
        }})
        const ask=(baseUrl:string,redirect?:ProviderConfig['redirect'])=>new Asker({
            providers:[{id,apiKey:'fictional-key',baseUrl,redirect}],
            defaultModel:id+'/fixture',advicePath:false
        }).ask(marker,{model:id+'/fixture',timeoutMs:3000})
        try{
            for(const redirectStatus of [307,308]){
                status=redirectStatus
                const before=forwarded.length,atGateway=received.length
                const blocked=await ask(gateway.url.origin,'error')
                expect(blocked.ok).toBe(false)
                expect(received).toHaveLength(atGateway+1)
                expect(received.at(-1)).toContain(marker)
                expect(forwarded).toHaveLength(before)
                expect((await ask(target.url.origin,'error')).text).toBe('accepted')
                expect(forwarded).toHaveLength(before+1)
                expect((await ask(gateway.url.origin)).text).toBe('accepted')
                expect(forwarded).toHaveLength(before+2)
                expect(forwarded.at(-1)?.method).toBe('POST')
                expect(forwarded.at(-1)?.body).toContain(marker)
            }
        }finally{gateway.stop(true);target.stop(true)}
    },10000)
}

test('native OpenAI Responses transport forwards the configured redirect policy, preserving the default',async()=>{
    const original=globalThis.fetch
    const calls:Array<{url:string;redirect:RequestRedirect|undefined}>=[]
    globalThis.fetch=(async (url:string|URL|Request,init?:RequestInit)=>{
        calls.push({url:String(url),redirect:init?.redirect})
        return Response.json({status:'completed',output_text:'accepted'})
    }) as typeof fetch
    try{
        const adapter=new OpenAIAdapter()
        for(const redirect of ['error',undefined] as const){
            const result=await adapter.generate({
                modelId:'fixture',prompt:marker,config:{id:'openai',apiKey:'fixture',redirect}
            })
            expect(result.text).toBe('accepted')
        }
        expect(calls).toEqual([
            {url:'https://api.openai.com/v1/responses',redirect:'error'},
            {url:'https://api.openai.com/v1/responses',redirect:undefined},
        ])
    }finally{globalThis.fetch=original}
})

test('explicit metadata verification also refuses redirection of synthetic provider credentials',async()=>{
    let reached=0
    const target=Bun.serve({hostname:'127.0.0.1',port:0,fetch(){
        reached++
        return Response.json({data:[{id:'fictional-model'}]})
    }})
    const gateway=Bun.serve({hostname:'127.0.0.1',port:0,fetch(){
        return Response.redirect(target.url,307)
    }})
    const discover=(baseUrl:string,redirect?:ProviderConfig['redirect'])=>ProviderDiscovery.discoverEnvironment({
        providers:{anthropic:{id:'anthropic',apiKey:'fictional-key',baseUrl,redirect}},
        hardware:async()=>({platform:'fixture',architecture:'fixture',ramBytes:1,cpu:'fixture',logicalCpus:1,gpus:[]}),
        timeoutMs:3000
    })
    try{
        expect((await discover(gateway.url.origin,'error')).providers[0]?.verification).toBe('unverified')
        expect(reached).toBe(0)
        // Authenticated metadata now fails closed by default; inference's legacy default is unchanged.
        expect((await discover(gateway.url.origin)).providers[0]?.verification).toBe('unverified')
        expect(reached).toBe(0)
        expect((await discover(target.url.origin)).providers[0]?.verification).toBe('verified')
        expect(reached).toBe(1)
    }finally{gateway.stop(true);target.stop(true)}
},10000)

test('explicit Ollama metadata policy refuses a redirect without suppressing local model discovery',async()=>{
    let reached=0
    const target=Bun.serve({hostname:'127.0.0.1',port:0,fetch(){
        reached++
        return Response.json({models:[{name:'fixture'}]})
    }})
    const gateway=Bun.serve({hostname:'127.0.0.1',port:0,fetch(){
        return Response.redirect(target.url,307)
    }})
    try{
        expect((await ProviderDiscovery.probeOllama(gateway.url.origin,{redirect:'error'})).installed).toBe(false)
        expect(reached).toBe(0)
        expect((await ProviderDiscovery.probeOllama(target.url.origin,{redirect:'error'})).installed).toBe(true)
        expect(reached).toBe(1)
        expect((await ProviderDiscovery.probeOllama(gateway.url.origin)).installed).toBe(true)
        expect(reached).toBe(2)
    }finally{gateway.stop(true);target.stop(true)}
},10000)
