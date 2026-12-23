/**
 * Responsibility: Transcribe explicitly selected bounded audio through one configured speech model.
 * Scope: HTTP protocol and validation, no routing advice, automatic fallback, storage or analysis.
 */
import {BlockList,isIP} from 'node:net'
import type {GenerationResult, LlmFailure, ProviderConfig} from './types.ts'

const formats={
    'audio/wav':'wav',
    'audio/webm':'webm',
    'audio/ogg':'ogg',
    'audio/mp4':'m4a',
    'audio/mpeg':'mp3',
    'audio/flac':'flac',
} as const
export type AudioInput={readonly bytes:Uint8Array;readonly mimeType:keyof typeof formats}
export type AudioTranscriptionOptions={
    config:ProviderConfig
    modelId:string
    timeoutMs?:number
    signal?:AbortSignal
}
const maxAudioBytes=8*1024*1024
const maxResponseBytes=96*1024
const privateAudioHosts=new BlockList()
for(const [network,prefix] of [['127.0.0.0',8],['10.0.0.0',8],['172.16.0.0',12],['192.168.0.0',16]] as const)
    privateAudioHosts.addSubnet(network,prefix)
privateAudioHosts.addAddress('::1','ipv6')
privateAudioHosts.addSubnet('fc00::',7,'ipv6')
function privateHost(host:string){
    const name=host.replace(/^\[|\]$/g,'')
    const family=isIP(name)
    return !!family&&privateAudioHosts.check(name,family===6?'ipv6':'ipv4')
}

/** Caller selects an actual speech model and provider; no chat-model substitution. */
export async function transcribeAudio(input:AudioInput,options:AudioTranscriptionOptions):Promise<GenerationResult>{
    const {config,modelId}=options
    const model={providerId:config.id,modelId}
    let local=false
    const failure=(kind:LlmFailure['kind'],message:string,status?:number):GenerationResult=>({
        ok:false,text:'',model,local,
        failure:{kind,message,retryable:false,fatal:false,...(status===undefined?{}:{status})},
    })
    const format=Object.hasOwn(formats,input.mimeType)?formats[input.mimeType]:undefined
    if(!format||!(input.bytes instanceof Uint8Array)||input.bytes.length===0||input.bytes.length>maxAudioBytes)
        return failure('configuration','Choose supported audio up to 8 MiB.')
    if(config.enabled===false||config.available===false||!modelId?.trim()||modelId!==modelId.trim()||modelId.length>180||/[\s\p{Cc}\p{Cf}]/u.test(modelId))
        return failure('configuration','An eligible explicit transcription model is required.')
    if(!['ollama','openrouter','groq','openai'].includes(config.id))
        return failure('unsupported','This provider has no supported transcription transport.')
    if(config.id==='ollama'&&/(?:-|:)cloud$/i.test(modelId))
        return failure('unsupported','Choose a non-cloud Ollama transcription model.')
    if(config.id==='ollama'&&format!=='wav')
        return failure('unsupported','Ollama transcription requires WAV audio.')
    if(config.id!=='ollama'&&!config.apiKey?.trim())
        return failure('authentication','A configured transcription provider key is required.')
    let endpoint:URL
    const defaults:Record<string,string>={ollama:'http://127.0.0.1:11434',openrouter:'https://openrouter.ai/api/v1',groq:'https://api.groq.com/openai/v1',openai:'https://api.openai.com/v1'}
    try{
        const base=(config.id==='ollama'?config.host??config.baseUrl:config.baseUrl)??defaults[config.id]
        endpoint=new URL(base)
        const loopback=['localhost','127.0.0.1','[::1]'].includes(endpoint.hostname)
        // A named local server must be a loopback or an explicitly configured private IP.
        local=config.id==='ollama'&&(loopback||config.local===true&&privateHost(endpoint.hostname))
        if(endpoint.username||endpoint.password||endpoint.search||endpoint.hash||
            !['http:','https:'].includes(endpoint.protocol)||
            (config.id==='ollama'&&config.local===true&&!local)||
            (endpoint.protocol==='http:'&&!local&&!loopback))throw new Error()
        endpoint.pathname=endpoint.pathname.replace(/\/+$/,'')+(config.id==='ollama'&&!endpoint.pathname.replace(/\/+$/,'').endsWith('/v1')?'/v1':'')+'/audio/transcriptions'
    }catch{return failure('configuration','Invalid transcription provider endpoint.')}
    const timeoutMs=options.timeoutMs??config.timeoutMs??60000
    if(!Number.isInteger(timeoutMs)||timeoutMs<100||timeoutMs>240000)
        return failure('configuration','Invalid transcription timeout.')
    if(options.signal?.aborted)return failure('network','Transcription was cancelled.')
    const timer=AbortSignal.timeout(timeoutMs)
    const signal=options.signal?AbortSignal.any([timer,options.signal]):timer
    // Snapshot the original before any asynchronous provider work.
    const bytes=Uint8Array.from(input.bytes)
    const headers:Record<string,string>={}
    if(config.apiKey)headers.Authorization='Bearer '+config.apiKey
    let body:BodyInit
    if(config.id==='openrouter'){
        headers['Content-Type']='application/json'
        body=JSON.stringify({model:modelId,input_audio:{format,data:Buffer.from(bytes).toString('base64')},
            response_format:'json',provider:{zdr:true,data_collection:'deny'}})
    }else{
        const data=new FormData()
        data.append('model',modelId)
        data.append('file',new Blob([bytes],{type:input.mimeType}),'recording.'+format)
        data.append('response_format','json')
        body=data
    }
    try{
        const response=await fetch(endpoint,{method:'POST',headers,body,redirect:'error',signal})
        if(!response.ok){
            await response.body?.cancel().catch(()=>{})
            const kind=response.status===401||response.status===403?'authentication':response.status===429?'rate_limit':'provider'
            return failure(kind,'The selected provider could not transcribe this recording.',response.status)
        }
        const reader=response.body?.getReader()
        if(!reader)return failure('invalid_response','Transcription response was empty.')
        const decoder=new TextDecoder('utf-8',{fatal:true})
        let length=0,text=''
        try{
            while(true){
                const chunk=await reader.read()
                if(chunk.done)break
                length+=chunk.value.length
                if(length>maxResponseBytes){
                    await reader.cancel().catch(()=>{})
                    return failure('invalid_response','Transcription response exceeded the allowed size.')
                }
                text+=decoder.decode(chunk.value,{stream:true})
            }
            text+=decoder.decode()
        }catch{
            await reader.cancel().catch(()=>{})
            if(signal.aborted)throw new Error('Cancelled.')
            return failure('invalid_response','The transcription response could not be decoded.')
        }finally{reader.releaseLock()}
        let data
        try{data=JSON.parse(text)}catch{return failure('invalid_response','The transcription response was not JSON.')}
        if(typeof data?.text!=='string'||data.text.length>32000)
            return failure('invalid_response','The provider did not return a valid transcription.')
        const {usage}=data
        const finite=(value:unknown):value is number=>typeof value==='number'&&Number.isFinite(value)&&value>=0
        const counts=finite(usage?.input_tokens)&&finite(usage?.output_tokens)&&finite(usage?.total_tokens)
            ?{promptTokens:usage.input_tokens,completionTokens:usage.output_tokens,totalTokens:usage.total_tokens,available:true}
            :undefined
        return {ok:true,text:data.text,model,local,
            ...(counts?{usage:counts}:{}),...(finite(usage?.cost)?{costUsd:usage.cost}:{})}
    }catch{
        if(options.signal?.aborted)return failure('network','Transcription was cancelled.')
        if(timer.aborted)return failure('timeout','Transcription timed out.')
        return failure('network','Transcription transport or response failed.')
    }
}
