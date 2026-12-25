/**
 * Responsibility: Adapt the official Gemini Decisions API to the shared SystemOne contract.
 * Scope: Explicitly configured provider, bounded typed decisions and categorical metrics only.
 */
import type {SystemOne,SystemOneAnswer,SystemOneAssessment,SystemOneAssessOptions,SystemOneEntry,SystemOneQuestion,SystemOneQuality,SystemOneState} from './system-one.ts'
import {recordSystemOneMetric} from './system-one-metrics.ts'

export interface GoogleDecisionSystemOneOptions {
    readonly apiKey: string
    readonly id?: string
    readonly quality?: SystemOneQuality
    readonly timeoutMs?: number
    /** Test transport; never selected from the environment or a model response. */
    readonly fetch?: (input:string,init:RequestInit)=>Promise<Response>
}

const endpoint='https://generativelanguage.googleapis.com/v1beta/decisions'
const model='gemini-decision-2'
const maxBytes=1_000_000
const object=(x:unknown):x is Record<string,unknown>=>!!x&&typeof x==='object'&&!Array.isArray(x)
const probability=(x:unknown):x is number=>typeof x==='number'&&Number.isFinite(x)&&x>=0&&x<=1
const text=(x:SystemOneEntry):string=>typeof x==='string'?x:JSON.stringify(x)
const sameKeys=(x:Record<string,unknown>,keys:string[])=>Object.keys(x).length===keys.length&&keys.every(k=>Object.hasOwn(x,k))
const validCount=(n:number)=>n>=2&&n<=255
const questionKey=(value:string)=>value.length>=1&&value.length<=64&&!/[^A-Za-z0-9_-]/.test(value)
const optionKey=(value:string)=>value.length>0&&[...value].length<=128&&
    new TextEncoder().encode(value).length<=512&&value.trim()===value&&
    !/[\p{White_Space}\p{Cc}\uFEFF]/u.test(value.replaceAll(' ',''))

function wireQuestions(questions:Readonly<Record<string,SystemOneQuestion>>){
    const entries=Object.entries(questions)
    if(!entries.length||entries.length>1000||entries.some(([name])=>!questionKey(name)))throw RangeError()
    return Object.fromEntries(entries.map(([name,q])=>{
        if(q.instructions===undefined||q.instructions===null||!text(q.instructions).trim())throw RangeError()
        const instructions=text(q.instructions)
        if(q.type==='noul'){
            const criteria=q.criteria?Object.fromEntries(Object.entries(q.criteria).map(([k,v])=>{
                if(k!=='true'&&k!=='false'||v===undefined||v===null)throw RangeError()
                return [k+'_description',text(v)]
            })):undefined
            return [name,{type:q.type,instructions,...(criteria&&Object.keys(criteria).length?{criteria}:{})}]
        }
        if(q.type==='choice'){
            const choices=Object.entries(q.criteria)
            if(!validCount(choices.length)||choices.some(([k])=>!optionKey(k)))throw RangeError()
            return [name,{type:q.type,instructions,criteria:Object.fromEntries(choices.map(([k,v])=>[k,v===null?'':text(v)]))}]
        }
        if(q.type!=='score'||!validCount(q.criteria.length)||q.criteria.some(v=>v===null||!text(v).trim()))throw RangeError()
        return [name,{type:q.type,instructions,criteria:q.criteria.map(text)}]
    }))
}

function checkedAnswer(q:SystemOneQuestion,value:unknown):SystemOneAnswer|undefined{
    if(!object(value)||value.type!==q.type||!probability(value.confidence))return
    const confidence=value.confidence
    if(q.type==='noul'){
        if(!probability(value.noul)||Math.abs(confidence-Math.max(value.noul,1-value.noul))>.02)return
        return {type:q.type,noul:value.noul,confidence}
    }
    const keys=q.type==='choice'?Object.keys(q.criteria):q.criteria.map((_,i)=>String(i))
    const raw=value.probabilities
    if(!object(raw)||!sameKeys(raw,keys)||keys.some(k=>!probability(raw[k])))return
    const probabilities=Object.fromEntries(keys.map(k=>[k,raw[k] as number]))
    if(Math.abs(Object.values(probabilities).reduce((a,b)=>a+b,0)-1)>.025)return
    if(q.type==='choice'){
        if(typeof value.choice!=='string'||!Object.hasOwn(probabilities,value.choice))return
        const p=probabilities[value.choice]!
        if(Math.abs(confidence-p)>.02||Math.max(...Object.values(probabilities))-p>Number.EPSILON)return
        return {type:q.type,choice:value.choice,confidence,probabilities}
    }
    if(typeof value.score!=='number'||!Number.isFinite(value.score)||value.score<0||value.score>keys.length-1)return
    const average=keys.reduce((sum,k)=>sum+Number(k)*probabilities[k]!,0)
    if(Math.abs(average-value.score)>.025*Math.max(1,keys.length-1))return
    const legend=value.legend
    if(!object(legend)||!sameKeys(legend,keys)||keys.some(k=>legend[k]!==text(q.criteria[Number(k)]!)))return
    return {type:q.type,score:value.score,confidence,probabilities,legend:Object.fromEntries(keys.map(k=>[k,q.criteria[Number(k)]!]))}
}

async function boundedJson(response:Response){
    const reader=response.body?.getReader()
    if(!reader)throw Error('invalid-response')
    let bytes=0,out=''
    const decoder=new TextDecoder('utf-8',{fatal:true})
    try{
        for(;;){
            const next=await reader.read()
            if(next.done)break
            bytes+=next.value.byteLength
            if(bytes>maxBytes)throw Error('invalid-response')
            out+=decoder.decode(next.value,{stream:true})
        }
        return JSON.parse(out+decoder.decode())
    }finally{void reader.cancel().catch(()=>{})}
}

/** This backend is opt-in and unqualified by default; it never chooses or retries other providers. */
export class GoogleDecisionSystemOne implements SystemOne {
    constructor(private readonly config:GoogleDecisionSystemOneOptions){}
    async assess(state:SystemOneState,questions:Readonly<Record<string,SystemOneQuestion>>,options:SystemOneAssessOptions={}):Promise<SystemOneAssessment|null>{
        const started=performance.now(),backendId=this.config.id??'google-decisions',quality=this.config.quality??'low'
        const record=(success:boolean,available:boolean,error?:string)=>recordSystemOneMetric(options,backendId,quality,questions,performance.now()-started,success,available,error)
        const budget=this.config.timeoutMs??3500
        if(!this.config.apiKey?.trim()||!Number.isInteger(budget)||budget<1||budget>60_000){record(false,false,'configuration');return null}
        let body:string
        try{
            body=JSON.stringify({model,input:text(state),questions:wireQuestions(questions)})
            if(new TextEncoder().encode(body).length>maxBytes)throw RangeError()
        }catch{record(false,false,'invalid-request');return null}
        let response:Response
        const signal=AbortSignal.timeout(budget)
        try{
            response=await (this.config.fetch??fetch)(endpoint,{method:'POST',redirect:'error',signal,
                headers:{'Content-Type':'application/json','x-goog-api-key':this.config.apiKey},body})
        }catch{record(false,false,signal.aborted?'timeout':'network');return null}
        if(!response.ok){void response.body?.cancel().catch(()=>{});record(false,false,'HTTP '+response.status);return null}
        try{
            const data=await boundedJson(response)
            if(!object(data)||!object(data.answers)||!sameKeys(data.answers,Object.keys(questions)))throw Error()
            const answers:Record<string,SystemOneAnswer>=Object.create(null)
            for(const [k,q] of Object.entries(questions)){
                const answer=checkedAnswer(q,data.answers[k])
                if(!answer)throw Error()
                answers[k]=answer
            }
            const usage=data.usage
            if(!object(usage)||usage.total_output_tokens!==0||
                typeof usage.total_input_tokens!=='number'||!Number.isSafeInteger(usage.total_input_tokens)||usage.total_input_tokens<0)throw Error()
            if(signal.aborted){record(false,false,'timeout');return null}
            record(true,true)
            return {answers,backendId,quality,model,latencyMs:performance.now()-started,
                usage:{total_input_tokens:usage.total_input_tokens,total_output_tokens:0}}
        }catch{record(false,true,signal.aborted?'timeout':'invalid-response');return null}
    }
}
