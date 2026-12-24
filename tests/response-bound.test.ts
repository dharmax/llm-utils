/** Actor: a cloud assistant receives normal or hostile provider replies through the real HTTP transport. */
import {expect,it} from 'bun:test'
import {OpenAIAdapter} from '../src/adapters.ts'
import type {ProviderConfig} from '../src/types.ts'

it('an opt-in response budget bounds bytes without changing ordinary provider use',async()=>{
    let mode='normal',calls=0,redirects=0
    const normal={choices:[{message:{content:'שלום'},finish_reason:'stop'}],usage:{prompt_tokens:3,completion_tokens:5,total_tokens:8,cost:0.001}}
    const server=Bun.serve({hostname:'127.0.0.1',port:0,fetch(req){
        calls++
        if(new URL(req.url).pathname==='/target'){redirects++;return Response.json(normal)}
        if(mode==='redirect')return Response.redirect(new URL('/target',req.url),307)
        if(mode==='large')return Response.json({choices:[{message:{content:'x'.repeat(1024)}}]})
        if(mode==='error')return new Response('x'.repeat(1024),{status:500})
        if(mode==='malformed')return new Response(Uint8Array.of(255))
        if(mode==='stream')return new Response(new ReadableStream({start(c){c.enqueue(new Uint8Array(130));c.enqueue(new Uint8Array(130));c.close()}}))
        if(mode==='slow')return new Response(new ReadableStream({start(c){c.enqueue(Uint8Array.of(123))}}))
        return Response.json(normal)
    }})
    try{
        const config:ProviderConfig={id:'openrouter',baseUrl:server.url.href,apiKey:'fixture',redirect:'error',maxResponseBytes:256}
        const ask=(overrides:Partial<ProviderConfig>={},timeoutMs=1000)=>new OpenAIAdapter('openrouter').generate({config:{...config,...overrides},modelId:'fixture',prompt:'answer',timeoutMs})
        const good=await ask()
        expect(good.ok).toBe(true);expect(good.text).toBe('שלום');expect(good.usage?.totalTokens).toBe(8);expect(good.costUsd).toBe(.001)
        mode='large';const large=await ask();expect(large.ok).toBe(false);expect(large.failure?.code).toBe('response_size');expect(large.raw).toBeUndefined()
        expect((await ask({maxResponseBytes:undefined})).text.length).toBe(1024)
        mode='error';expect((await ask()).failure?.code).toBe('response_size')
        mode='stream';expect((await ask()).failure?.code).toBe('response_size')
        mode='malformed';expect((await ask()).failure?.code).toBe('response_decode')
        const before=calls;expect((await ask({maxResponseBytes:0})).failure?.kind).toBe('configuration');expect(calls).toBe(before)
        mode='redirect';expect((await ask()).ok).toBe(false);expect(redirects).toBe(0)
        mode='slow';const slow=await ask({},100);expect(slow.ok).toBe(false);expect(slow.failure?.kind).toBe('timeout')
    }finally{server.stop(true)}
})
