/**
 * Responsibility: Discover configured providers, model availability and hardware facts.
 * Scope: Bounded metadata probes and sanitized facts; never execute a generation request.
 */
import type {ModelInfo, ProviderConfig} from './types.ts'
import {arch, cpus, platform, totalmem} from 'node:os'
import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {readdir, readFile} from 'node:fs/promises'

export interface DiscoveryOptions {
    ollamaHost?: string
    customProviders?: Record<string, ProviderConfig>
    timeoutMs?: number
}

export interface HardwareSummary {
    platform: string
    architecture: string
    ramBytes: number
    cpu: string
    logicalCpus: number
    gpus: Array<{name: string; vramBytes?: number}>
}

export interface ProviderAccessSummary {
    id: string
    configured: boolean
    available: boolean
    local: boolean
    /** Evidence of metadata/list access only, never verification of inference or billing. */
    verification: 'verified' | 'rejected' | 'unverified'
    /** Scope of the observed model list; absent when no built-in list was observed. */
    catalogue?: 'installed' | 'account' | 'public'
    entitlements: string[]
    /** Absent means unknown or incomplete; empty means the complete observed list was empty. */
    models?: ModelInfo[]
}

export interface ModelEnvironmentSummary {
    hardware: HardwareSummary
    providers: ProviderAccessSummary[]
}

type MetadataVerification = {verification: ProviderAccessSummary['verification']; catalogue?: ProviderAccessSummary['catalogue']; models?: ModelInfo[]}

export interface EnvironmentDiscoveryOptions extends DiscoveryOptions {
    providers?: Record<string, ProviderConfig>
    entitlements?: Record<string, string[]>
    hardware?: () => Promise<HardwareSummary>
    /** Verify custom providers without coupling advice to a web/API vendor. */
    verifyProvider?: (config: ProviderConfig) => Promise<MetadataVerification>
}

/** Redact known credentials even when accidentally embedded in free-form facts. */
export function sanitizeFacts<T>(facts: T, providers: Record<string, ProviderConfig> = {}): T {
    const secrets = [...Object.values(providers).flatMap(p => p.apiKey ? [p.apiKey] : []),
        ...Object.entries(process.env).flatMap(([key, value]) => /key|token|secret|password|credential/i.test(key) && value ? [value] : [])]
    const clean = (value: unknown): unknown => {
        if (typeof value === 'string') {
            let result = value.replace(/https?:\/\/[^\s]+/g, raw => {
                try {
                    const url = new URL(raw)
                    url.username = ''; url.password = ''; url.search = ''; url.hash = ''
                    return url.toString()
                } catch { return '[redacted-url]' }
            })
            for (const secret of secrets)
                result = result.split(secret).join('[redacted]')
            return result.replace(/\b(?:sk-[\w-]{8,}|Bearer\s+[^\s]+)\b/gi, '[redacted]')
        }
        if (Array.isArray(value)) return value.map(clean)
        if (value && typeof value === 'object')
            return Object.fromEntries(Object.entries(value).filter(([key]) => !/api.?key|secret|password|credential|access.?token/i.test(key)).map(([key, item]) => [clean(key), clean(item)]))
        return value
    }
    return clean(facts) as T
}

export async function discoverHardware(): Promise<HardwareSummary> {
    const processors = cpus()
    const gpus: HardwareSummary['gpus'] = []
    try {
        const {stdout} = await promisify(execFile)('nvidia-smi', ['--query-gpu=name,memory.total', '--format=csv,noheader,nounits'], {timeout: 2000, maxBuffer: 64 * 1024})
        for (const row of stdout.trim().split('\n')) {
            const [name, memory] = row.split(',').map(s => s.trim())
            if (name) gpus.push({name, ...(Number(memory) > 0 ? {vramBytes: Number(memory) * 1024 ** 2} : {})})
        }
    } catch { /* Optional hardware evidence. */ }
    if (platform() === 'linux' && !gpus.length) {
        try {
            for (const card of (await readdir('/sys/class/drm')).filter(name => /^card\d+$/.test(name))) {
                try {
                    const bytes = Number((await readFile(`/sys/class/drm/${card}/device/mem_info_vram_total`, 'utf8')).trim())
                    if (bytes > 0) gpus.push({name: card, vramBytes: bytes})
                } catch { /* This card does not expose VRAM. */ }
            }
        } catch { /* DRM unavailable. */ }
    }
    return {platform: platform(), architecture: arch(), ramBytes: totalmem(), cpu: processors[0]?.model ?? 'unknown', logicalCpus: processors.length, gpus}
}

function modelFacts(model: ModelInfo): ModelInfo {
    return {id: model.id, providerId: model.providerId, local: model.local, sizeB: model.sizeB,
        parameterSize: model.parameterSize, quantization: model.quantization, family: model.family,
        architecture: model.architecture, contextWindow: model.contextWindow,
        maxOutputTokens: model.maxOutputTokens, inputPer1M: model.inputPer1M, outputPer1M: model.outputPer1M,
        cachedInputPer1M: model.cachedInputPer1M, supportedParameters: model.supportedParameters,
        inputModalities: model.inputModalities, outputModalities: model.outputModalities,
        capabilities: model.capabilities, supportedEndpoints: model.supportedEndpoints}
}

const maxModelRows=1024,maxCatalogueBytes=4*1024*1024,maxShowBytes=1024*1024
function timeoutBudget(value?:number):number{
    return typeof value==='number'&&Number.isFinite(value)&&value>0?Math.max(1,Math.min(30_000,Math.floor(value))):3000
}
async function boundedJson(response:Response,limit:number):Promise<unknown>{
    const length=response.headers.get('content-length')
    if(length!==null&&Number(length)>limit){void response.body?.cancel().catch(()=>undefined);throw new Error('Metadata response too large.')}
    if(!response.body)throw new Error('Missing metadata response.')
    const reader=response.body.getReader(),decoder=new TextDecoder('utf-8',{fatal:true})
    let size=0,text=''
    try{
        while(true){
            const next=await reader.read()
            if(next.done)break
            size+=next.value.byteLength
            if(size>limit){void reader.cancel().catch(()=>undefined);throw new Error('Metadata response too large.')}
            text+=decoder.decode(next.value,{stream:true})
        }
        return JSON.parse(text+decoder.decode())
    }finally{reader.releaseLock()}
}
function record(value:unknown):Record<string,unknown>{
    return value!==null&&typeof value==='object'&&!Array.isArray(value)?value as Record<string,unknown>:{}
}
function modelId(value:unknown):string|undefined{
    return typeof value==='string'&&value.length>0&&value.length<=512&&!/\s|[\u0000-\u001f\u007f]/u.test(value)?value:undefined
}
function shortFact(value:unknown):string|undefined{
    return typeof value==='string'&&value.length>0&&value.length<=256&&!/[\u0000-\u001f\u007f]/u.test(value)?value:undefined
}
function labels(value:unknown):string[]|undefined{
    if(!Array.isArray(value))return undefined
    return [...new Set(value.filter((entry):entry is string=>typeof entry==='string'&&/^[a-zA-Z0-9_./:-]{1,160}$/.test(entry)))].slice(0,64)
}
function positiveInt(value:unknown):number|undefined{
    return typeof value==='number'&&Number.isSafeInteger(value)&&value>0?value:undefined
}
function pricePerMillion(value:unknown):number|undefined{
    if(typeof value!=='number'&&(typeof value!=='string'||!/^\+?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(value.trim())))return undefined
    const price=Number(value)*1_000_000
    return Number.isFinite(price)&&price>=0?price:undefined
}
function metadataBase(value:string,authenticated:boolean):string|undefined{
    try{
        const url=new URL(value)
        // Explicit HTTP loopback endpoints remain convenient for local fixtures. Never send
        // real credentials in plaintext to a remote host or in a URL/query.
        if(url.username||url.password||url.search||url.hash||!['http:','https:'].includes(url.protocol))return undefined
        if(authenticated&&url.protocol==='http:'&&!['127.0.0.1','localhost','[::1]'].includes(url.hostname))return undefined
        return url.href.replace(/\/+$/,'')
    }catch{return undefined}
}
function remoteModels(rows:unknown[],providerId:string):ModelInfo[]|undefined{
    if(rows.length>maxModelRows)return undefined
    const list:ModelInfo[]=[],seen=new Set<string>()
    for(const raw of rows){
        const row=record(raw)
        if(providerId==='groq'&&row.active===false)continue
        const id=modelId(typeof row.id==='string'?row.id:typeof row.name==='string'?row.name.replace(/^models\//,''):undefined)
        if(!id||seen.has(id))return undefined // malformed/duplicate rows are not a trustworthy exhaustive list
        seen.add(id)
        const model:ModelInfo={id,providerId,local:false}
        if(providerId==='openrouter'){
            const pricing=record(row.pricing),architecture=record(row.architecture),top=record(row.top_provider)
            for(const [field,value] of Object.entries({inputPer1M:pricing.prompt,outputPer1M:pricing.completion,cachedInputPer1M:pricing.input_cache_read})){
                const price=pricePerMillion(value)
                if(price!==undefined)Object.assign(model,{[field]:price})
            }
            const context=positiveInt(row.context_length),output=positiveInt(top.max_completion_tokens)
            if(context!==undefined)model.contextWindow=context
            if(output!==undefined)model.maxOutputTokens=output
            const inputModalities=labels(architecture.input_modalities),outputModalities=labels(architecture.output_modalities)
            const supportedParameters=labels(row.supported_parameters),supportedEndpoints=labels(row.endpoints)
            if(inputModalities!==undefined)model.inputModalities=inputModalities
            if(outputModalities!==undefined)model.outputModalities=outputModalities
            if(supportedParameters!==undefined)model.supportedParameters=supportedParameters
            if(supportedEndpoints!==undefined)model.supportedEndpoints=supportedEndpoints
        }else if(providerId==='google'){
            // Preserve provider-advertised methods instead of inferring generation from a model name.
            const endpoints=labels(row.supportedGenerationMethods)
            const context=positiveInt(row.inputTokenLimit)
            const output=row.outputTokenLimit===0?0:positiveInt(row.outputTokenLimit)
            if(endpoints!==undefined)model.supportedEndpoints=endpoints
            if(context!==undefined)model.contextWindow=context
            if(output!==undefined)model.maxOutputTokens=output
        }else if(providerId==='groq'){
            const context=positiveInt(row.context_window),output=positiveInt(row.max_completion_tokens)
            if(context!==undefined)model.contextWindow=context
            if(output!==undefined)model.maxOutputTokens=output
        }
        list.push(model)
    }
    return list
}

export class ProviderDiscovery {
    /**
     * Probes an Ollama instance to check for availability and installed models.
     */
    static async probeOllama(host = 'http://127.0.0.1:11434', options: {enrich?: boolean; timeoutMs?: number; redirect?: ProviderConfig['redirect']} = {}): Promise<{
        installed: boolean
        models: ModelInfo[]
        host: string
    }> {
        const url = host.startsWith('http://') || host.startsWith('https://')
            ? host
            : `http://${host}`

        try {
            const budget=timeoutBudget(options.timeoutMs)
            const res = await fetch(`${url.replace(/\/$/, '')}/api/tags`, {redirect: options.redirect, signal: AbortSignal.timeout(budget)})
            if (!res.ok)
                return {installed: false, models: [], host: url}

            const data=record(await boundedJson(res,maxCatalogueBytes))
            if(!Array.isArray(data.models)||data.models.length>maxModelRows)return {installed:false,models:[],host:url}
            const models:ModelInfo[]=[]
            for(const raw of data.models){
                const m=record(raw),name=modelId(m.name??m.model)
                if(!name)return {installed:false,models:[],host:url}
                const size=typeof m.size==='number'&&Number.isFinite(m.size)&&m.size>=0?Number((m.size/1024**3).toFixed(1)):undefined
                models.push({id:name,providerId:'ollama',local:true,sizeB:size})
            }

            if (options.enrich) {
                // Bound both the number and total time of optional show requests; retain all observed tags.
                const deadline=performance.now()+Math.max(budget,15_000)
                for (const model of models.slice(0,64)) {
                    const remaining=Math.floor(deadline-performance.now())
                    if(remaining<=0)break
                    try {
                        const show = await fetch(`${url.replace(/\/$/, '')}/api/show`, {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({model: model.id}), redirect: options.redirect, signal: AbortSignal.timeout(Math.min(budget,remaining))})
                        if (!show.ok) continue
                        const metadata=record(await boundedJson(show,maxShowBytes))
                        const details=record(metadata.details),info=record(metadata.model_info)
                        const capabilities=labels(metadata.capabilities)
                        if(capabilities!==undefined){
                            model.capabilities=capabilities
                            const inputs:string[]=[]
                            if(capabilities.includes('completion')){inputs.push('text');model.outputModalities=['text']}
                            if(capabilities.includes('vision'))inputs.push('image')
                            if(inputs.length)model.inputModalities=inputs
                        }
                        const size=shortFact(details.parameter_size),quantization=shortFact(details.quantization_level)
                        const family=shortFact(details.family),architecture=shortFact(info['general.architecture'])
                        if(size!==undefined)model.parameterSize=size
                        if(quantization!==undefined)model.quantization=quantization
                        if(family!==undefined)model.family=family
                        if(architecture!==undefined)model.architecture=architecture
                        const context = Object.entries(info).find(([key, value]) => key.endsWith('.context_length') && typeof value === 'number')?.[1]
                        if (typeof context === 'number' && Number.isFinite(context) && context > 0) model.contextWindow = context
                    } catch { /* Preserve tags if optional show fails. */ }
                }
            }
            return {installed: true, models, host: url}
        } catch {
            return {installed: false, models: [], host: url}
        }
    }

    /** Explicit environment observation. Returned facts never contain provider configuration/secrets. */
    static async discoverEnvironment(options: EnvironmentDiscoveryOptions = {}): Promise<ModelEnvironmentSummary> {
        const configs = options.providers ?? this.configured(options)
        const providers: ProviderAccessSummary[] = []
        const allConfigs: Record<string, ProviderConfig> = {...Object.fromEntries(Object.keys(options.entitlements ?? {}).map(id => [id, {id, available: false}])), ...configs}
        for (const [id, config] of Object.entries(allConfigs)) {
            const summary: ProviderAccessSummary = {id, configured: Boolean(config.apiKey || config.baseUrl || config.host || config.available),
                available: config.enabled !== false && config.available !== false,
                local: config.local ?? id === 'ollama', verification: 'unverified',
                entitlements: options.entitlements?.[id] ?? config.entitlements ?? [],
                ...(config.models ? {models: config.models.map(modelFacts)} : {})}
            if (config.enabled === false) summary.available = false
            else if (id === 'ollama') {
                const probe = await this.probeOllama(config.host ?? config.baseUrl ?? options.ollamaHost, {enrich: true, timeoutMs: options.timeoutMs, redirect: config.redirect})
                summary.verification = probe.installed ? 'verified' : 'unverified'
                summary.available = probe.installed
                if(probe.installed){summary.models=probe.models;summary.catalogue='installed'}
            } else if (summary.configured || id === 'openrouter') {
                try {
                    const verified = options.verifyProvider ? await options.verifyProvider(config) : await this.verifyRemote(config, options.timeoutMs ?? 3000)
                    summary.verification = verified.verification
                    if (verified.catalogue) summary.catalogue=verified.catalogue
                    if (verified.models) summary.models = verified.models.map(modelFacts)
                    if (verified.verification === 'rejected') summary.available = false
                    // A successful metadata list must not enable a caller-excluded provider.
                } catch { /* Unknown access is explicitly unverified. */ }
            }
            providers.push(summary)
        }
        return sanitizeFacts({hardware: await (options.hardware ?? discoverHardware)(), providers}, configs)
    }

    private static async verifyRemote(config: ProviderConfig, timeoutMs: number): Promise<MetadataVerification> {
        let endpoint:string,base:string
        let headers:Record<string,string>
        let catalogue:MetadataVerification['catalogue']='account'
        // Metadata verification may carry credentials in provider-specific HTTP headers.
        // Refuse redirects even when a caller has not set the inference redirect policy.
        let redirect:RequestRedirect|undefined=config.apiKey?'error':config.redirect
        if(config.id==='openrouter'){
            base=config.baseUrl??'https://openrouter.ai/api/v1'
            endpoint=config.apiKey?'/models/user':'/models'
            catalogue=config.apiKey?'account':'public'
            headers=config.apiKey?{Authorization:'Bearer '+config.apiKey}:{}
            redirect='error'
        }else if(config.id==='groq'&&config.apiKey){
            base=config.baseUrl??'https://api.groq.com/openai/v1'
            endpoint='/models'
            headers={Authorization:'Bearer '+config.apiKey}
            redirect='error'
        }else if(config.id==='openai'&&config.apiKey){
            base=config.baseUrl??'https://api.openai.com/v1'
            endpoint='/models'
            headers={Authorization:'Bearer '+config.apiKey}
        }else if(config.id==='google'&&config.apiKey){
            base=config.baseUrl??'https://generativelanguage.googleapis.com/v1beta'
            endpoint='/models'
            headers={'x-goog-api-key':config.apiKey}
        }else if(config.id==='anthropic'&&config.apiKey){
            base=config.baseUrl??'https://api.anthropic.com/v1'
            endpoint=base.replace(/\/+$/,'').endsWith('/v1')?'/models':'/v1/models'
            headers={'x-api-key':config.apiKey,'anthropic-version':'2023-06-01'}
        }else return {verification:'unverified'}
        const origin=metadataBase(base,Boolean(config.apiKey))
        if(!origin)return {verification:'unverified'}
        const res=await fetch(origin+endpoint,{headers,redirect,signal:AbortSignal.timeout(timeoutBudget(timeoutMs))})
        if(res.status===401||res.status===403)return {verification:'rejected'}
        if(!res.ok)return {verification:'unverified'}
        const data=record(await boundedJson(res,maxCatalogueBytes))
        const rows=data.data??data.models
        if(!Array.isArray(rows))return {verification:'unverified'}
        const verification=catalogue==='public'?'unverified':'verified'
        // Do not treat a truncated page, oversized or malformed row as an exhaustive empty model list.
        const links=record(data.links)
        const partial=data.has_more===true||Boolean(data.nextPageToken)||Boolean(links.next)||
            (typeof data.total_count==='number'&&data.total_count>rows.length)
        const models=partial?undefined:remoteModels(rows,config.id)
        return {verification,catalogue,...(models!==undefined?{models}:{})}
    }

    /** Detect local configuration without contacting any provider or admitting newly discovered gateways to inference. */
    static configured(options:DiscoveryOptions={}):Record<string,ProviderConfig>{
        const env=typeof process!=='undefined'?process.env:{}
        const ollamaHost=options.ollamaHost??env.OLLAMA_HOST??env.LOCAL_LLM_URL??'http://127.0.0.1:11434'
        const providers:Record<string,ProviderConfig>={
            ollama:{id:'ollama',host:ollamaHost,available:false,local:true,redirect:'error'},
            openai:{id:'openai',apiKey:env.OPENAI_API_KEY,baseUrl:env.OPENAI_BASE_URL,
                available:Boolean(env.OPENAI_API_KEY||env.OPENAI_BASE_URL),local:false,redirect:'error'},
            google:{id:'google',apiKey:env.GEMINI_API_KEY??env.GOOGLE_API_KEY,baseUrl:env.GEMINI_BASE_URL,
                available:Boolean(env.GEMINI_API_KEY??env.GOOGLE_API_KEY),local:false,redirect:'error'},
            anthropic:{id:'anthropic',apiKey:env.ANTHROPIC_API_KEY,baseUrl:env.ANTHROPIC_BASE_URL,
                available:Boolean(env.ANTHROPIC_API_KEY),local:false,redirect:'error'},
        }
        // Discover new compatible gateways as candidates. A credential is not permission
        // to route personal prompts there; the caller must explicitly enable inference.
        providers.openrouter={
            id:'openrouter',available:false,local:false,redirect:'error',
            ...(env.OPENROUTER_API_KEY||env.OPENROUTER_BASE_URL?{
                apiKey:env.OPENROUTER_API_KEY,baseUrl:env.OPENROUTER_BASE_URL??'https://openrouter.ai/api/v1'
            }:{})
        }
        if(env.GROQ_API_KEY||env.GROQ_BASE_URL)providers.groq={
            id:'groq',apiKey:env.GROQ_API_KEY,baseUrl:env.GROQ_BASE_URL??'https://api.groq.com/openai/v1',
            available:false,local:false,redirect:'error'
        }
        return {...providers,...options.customProviders}
    }

    /** Auto-detects providers and probes the selected Ollama installation; remote gateway discovery is metadata-only. */
    static async discover(options:DiscoveryOptions={}):Promise<Record<string,ProviderConfig>>{
        const providers=this.configured(options),config=providers.ollama!
        if(config.enabled!==false&&!options.customProviders?.ollama){
            const ollama=await this.probeOllama(config.host,{timeoutMs:options.timeoutMs,redirect:config.redirect})
            providers.ollama={...config,host:ollama.host,available:ollama.installed&&ollama.models.length>0,models:ollama.models}
        }
        return providers
    }
}
