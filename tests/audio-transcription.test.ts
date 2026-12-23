/**
 * Responsibility: Verify the selected audio transcription transport through real HTTP requests.
 * Scope: Generated test audio only; no live credential, provider or private recording.
 */
import {test,expect} from 'bun:test'
import {transcribeAudio} from '../src/audio-transcription.ts'

function wav(){
    const bytes=new Uint8Array(44+320)
    const view=new DataView(bytes.buffer)
    const put=(s:string,offset:number)=>bytes.set(new TextEncoder().encode(s),offset)
    put('RIFF',0);view.setUint32(4,bytes.length-8,true);put('WAVEfmt ',8)
    view.setUint32(16,16,true);view.setUint16(20,1,true);view.setUint16(22,1,true)
    view.setUint32(24,16000,true);view.setUint32(28,32000,true);view.setUint16(32,2,true)
    view.setUint16(34,16,true);put('data',36);view.setUint32(40,320,true)
    return bytes
}
test('A selected local speech-capable model receives exactly the WAV and no fallback',async()=>{
    const audio=wav()
    let requests=0
    const server=Bun.serve({hostname:'127.0.0.1',port:0,async fetch(req){
        requests++
        expect(new URL(req.url).pathname).toBe('/v1/audio/transcriptions')
        const body=await req.formData()
        expect(body.get('model')).toBe('gemma4:e4b')
        expect(body.get('response_format')).toBe('json')
        expect(new Uint8Array(await (body.get('file') as File).arrayBuffer())).toEqual(audio)
        return Response.json({text:'I should call my dentist.'})
    }})
    try{
        const result=await transcribeAudio({bytes:audio,mimeType:'audio/wav'},{config:{id:'ollama',host:server.url.origin,local:true},modelId:'gemma4:e4b'})
        expect(result.ok).toBe(true);expect(result.text).toBe('I should call my dentist.');expect(result.local).toBe(true)
        expect(requests).toBe(1)
        const bad=await transcribeAudio({bytes:audio,mimeType:'audio/webm'},{config:{id:'ollama',host:server.url.origin},modelId:'gemma4:e4b'})
        expect(bad.ok).toBe(false);expect(requests).toBe(1)
    }finally{server.stop(true)}
})
test('A cloud transcription is explicitly bound, includes retention policy and never follows redirects',async()=>{
    let requests=0,leak=0
    const audio=wav()
    const destination=Bun.serve({hostname:'127.0.0.1',port:0,fetch(){leak++;return Response.json({text:'not expected'})}})
    const server=Bun.serve({hostname:'127.0.0.1',port:0,async fetch(req){
        requests++
        expect(new URL(req.url).pathname).toBe('/api/v1/audio/transcriptions')
        expect(req.headers.get('authorization')).toBe('Bearer SYNTHETIC')
        const body=await req.json()
        expect(body.model).toBe('openai/whisper-1')
        expect(body.input_audio).toEqual({format:'wav',data:Buffer.from(audio).toString('base64')})
        expect(body.provider).toEqual({zdr:true,data_collection:'deny'})
        if(requests===2)return Response.redirect(destination.url,307)
        return Response.json({text:'Call tomorrow.',usage:{input_tokens:21,output_tokens:3,total_tokens:24,cost:0.001}})
    }})
    try{
        const options={config:{id:'openrouter',baseUrl:server.url.origin+'/api/v1',apiKey:'SYNTHETIC'},modelId:'openai/whisper-1'}
        const result=await transcribeAudio({bytes:audio,mimeType:'audio/wav'},options)
        expect(result.ok).toBe(true);expect(result.text).toBe('Call tomorrow.');expect(result.costUsd).toBe(.001)
        const refused=await transcribeAudio({bytes:audio,mimeType:'audio/wav'},options)
        expect(refused.ok).toBe(false);expect(requests).toBe(2);expect(leak).toBe(0)
    }finally{server.stop(true);destination.stop(true)}
})
test('A cancelled or unsupported source is rejected without dispatch',async()=>{
    const controller=new AbortController();controller.abort()
    const audio=wav()
    const result=await transcribeAudio({bytes:audio,mimeType:'audio/wav'},{config:{id:'ollama',host:'http://127.0.0.1:1'},modelId:'gemma4:e4b',signal:controller.signal})
    expect(result.ok).toBe(false)
    const unsupported=await transcribeAudio({bytes:audio,mimeType:'audio/wav'},{config:{id:'unknown',baseUrl:'http://127.0.0.1:1'},modelId:'model'})
    expect(unsupported.failure?.kind).toBe('unsupported')
})
test('A local speech selection rejects cloud tags and unverified remote HTTP before transmitting bytes',async()=>{
    const input={bytes:wav(),mimeType:'audio/wav' as const}
    for(const [host,modelId] of [['http://127.0.0.1:1','gemma4:cloud'],['http://example.org','gemma4:e4b']]){
        const result=await transcribeAudio(input,{config:{id:'ollama',host,local:true},modelId})
        expect(result.ok).toBe(false)
        expect(['configuration','unsupported']).toContain(result.failure?.kind??'')
    }
})
test('The selected multipart speech model reports malformed and oversized responses without accepting them',async()=>{
    let calls=0
    const server=Bun.serve({hostname:'127.0.0.1',port:0,async fetch(req){
        calls++
        expect(new URL(req.url).pathname).toBe('/openai/v1/audio/transcriptions')
        expect(req.headers.get('authorization')).toBe('Bearer SYNTHETIC')
        const form=await req.formData()
        expect(form.get('model')).toBe('whisper-large-v3')
        expect(['audio/wav','audio/x-wav']).toContain((form.get('file') as File).type)
        expect(new Uint8Array(await (form.get('file') as File).arrayBuffer())).toEqual(wav())
        if(calls===1)return Response.json({text:'A short memo.'})
        if(calls===2)return new Response('not JSON')
        return new Response('x'.repeat(100*1024))
    }})
    try{
        const input={bytes:wav(),mimeType:'audio/wav' as const}
        const options={config:{id:'groq',baseUrl:server.url.origin+'/openai/v1',apiKey:'SYNTHETIC'},modelId:'whisper-large-v3'}
        expect((await transcribeAudio(input,options)).text).toBe('A short memo.')
        for(let i=0;i<2;i++)expect((await transcribeAudio(input,options)).failure?.kind).toBe('invalid_response')
        expect(calls).toBe(3)
    }finally{server.stop(true)}
})
