/**
 * Responsibility: Radar preserves advertised Google decision-versus-generation metadata without enabling an inference route.
 * Scope: Synthetic authenticated metadata-only loopback request.
 */
import {test,expect} from 'bun:test'
import {ProviderDiscovery} from '../src/discovery.ts'

test('Google catalogue distinguishes decision-only zero-output model from text generation, without authorizing provider',async()=>{
    let calls=0
    const server=Bun.serve({hostname:'127.0.0.1',port:0,fetch(req){
        calls++
        expect(new URL(req.url).pathname).toBe('/v1beta/models')
        expect(req.method).toBe('GET')
        expect(req.headers.get('x-goog-api-key')).toBe('fixture-key')
        return Response.json({models:[
            {name:'models/gemini-decision-2',inputTokenLimit:262144,outputTokenLimit:0,supportedGenerationMethods:['decisions']},
            {name:'models/gemini-3.5-flash-lite',inputTokenLimit:1048576,outputTokenLimit:65536,supportedGenerationMethods:['generateContent']}
        ]})
    }})
    try{
        const facts=await ProviderDiscovery.discoverEnvironment({providers:{google:{id:'google',apiKey:'fixture-key',baseUrl:server.url.origin+'/v1beta',available:false}},
            hardware:async()=>({platform:'fixture',architecture:'fixture',ramBytes:16*1024**3,cpu:'fixture',logicalCpus:8,gpus:[]})})
        const google=facts.providers.find(p=>p.id==='google')
        expect(google).toMatchObject({configured:true,available:false,verification:'verified',catalogue:'account'})
        expect(google?.models?.[0]).toMatchObject({id:'gemini-decision-2',contextWindow:262144,maxOutputTokens:0,supportedEndpoints:['decisions']})
        expect(google?.models?.[1]).toMatchObject({id:'gemini-3.5-flash-lite',supportedEndpoints:['generateContent'],maxOutputTokens:65536})
        expect(calls).toBe(1)
        expect(JSON.stringify(facts)).not.toContain('fixture-key')
    }finally{server.stop(true)}
})
