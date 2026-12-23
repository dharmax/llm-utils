/**
 * Responsibility: Verify a local caller can disable extended reasoning for a simple request.
 * Scope: Real loopback Ollama wire protocol, synthetic response only.
 */
import {test,expect} from 'bun:test'
import {Asker} from '../src/index.ts'

test('A local user can choose fast non-thinking inference without changing ordinary sampling options',async()=>{
    const seen:any[]=[]
    const provider=Bun.serve({hostname:'127.0.0.1',port:0,async fetch(req){
        seen.push(await req.json())
        return Response.json({message:{content:'Hello'},done:true})
    }})
    try{
        const asker=new Asker({providers:[{id:'ollama',host:provider.url.origin,providerOptions:{think:true,top_k:17}}],defaultModel:'ollama/fixture',advicePath:false})
        expect((await asker.ask('Say hello',{providerOptions:{think:false},maxTokens:16})).text).toBe('Hello')
        expect(seen[0].think).toBe(false)
        expect(seen[0].options).not.toHaveProperty('think')
        expect(seen[0].options).toMatchObject({top_k:17,num_predict:16})
        expect((await asker.ask('Reason')).ok).toBe(true)
        expect(seen[1].think).toBe(true)
        const ordinary=new Asker({providers:[{id:'ollama',host:provider.url.origin}],defaultModel:'ollama/fixture',advicePath:false})
        expect((await ordinary.ask('Default')).ok).toBe(true)
        expect(seen[2]).not.toHaveProperty('think')
    }finally{provider.stop(true)}
})
