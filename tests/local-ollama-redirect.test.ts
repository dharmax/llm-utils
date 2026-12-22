/**
 * Responsibility: Verify an explicitly local Ollama inference never follows a provider redirect.
 * Scope: Two loopback fixture servers, with normal and nonlocal transport as contrasts.
 */
import {expect,test} from 'bun:test'
import {Asker} from '../src/index.ts'

test('Explicitly local Ollama refuses an HTTP redirect without posting to its target',async()=>{
    let destinations=0
    const target=Bun.serve({hostname:'127.0.0.1',port:0,fetch(){
        destinations++
        return Response.json({message:{content:'target'},done_reason:'stop'})
    }})
    const gateway=Bun.serve({hostname:'127.0.0.1',port:0,fetch(){
        return Response.redirect(target.url,307)
    }})
    const ask=(host:string,local:boolean)=>new Asker({
        providers:[{id:'ollama',host,local}],defaultModel:'ollama/fixture',advicePath:false
    }).ask('Synthetic fixture')
    try{
        expect((await ask(gateway.url.origin,true)).ok).toBe(false)
        expect(destinations).toBe(0)
        expect((await ask(target.url.origin,true)).text).toBe('target')
        expect(destinations).toBe(1)
        expect((await ask(gateway.url.origin,false)).text).toBe('target')
        expect(destinations).toBe(2)
    }finally{gateway.stop(true);target.stop(true)}
},10000)
