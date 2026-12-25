/**
 * Responsibility: Exercise one explicit Decisions API batch and conservative rejection of malformed provider replies.
 * Scope: Deterministic synthetic transport, no live provider calls, tokens, credentials or host mutations.
 */
import {test,expect} from 'bun:test'
import {GoogleDecisionSystemOne} from '../src/google-decisions.ts'
import {type SystemOneQuestion} from '../src/system-one.ts'
import type {MetricEvent} from '../src/metrics.ts'

const questions:Record<string,SystemOneQuestion>={
    adult:{type:'choice',instructions:'Age classification',criteria:{ordinary:'Not adults-only',adult:'Clearly adult',uncertain:'Unsure'}},
    related:{type:'noul',instructions:{task:'Plausible connection?'},criteria:{true:'Any plausible link',false:'Plainly unrelated'}},
    quality:{type:'score',instructions:['Rate legibility'],criteria:['random characters',{label:'uncertain'},'clear deliberate writing']}
}
const answers={
    adult:{type:'choice',choice:'ordinary',confidence:.95,probabilities:{ordinary:.95,adult:.02,uncertain:.03}},
    related:{type:'noul',noul:1,confidence:1},
    quality:{type:'score',score:1.9,confidence:.9,probabilities:{0:.02,1:.06,2:.92},legend:{0:'random characters',1:'{"label":"uncertain"}',2:'clear deliberate writing'}}
}
const valid={answers,usage:{total_input_tokens:100,total_output_tokens:0}}
test('A literary host calls the genuine Decisions contract once for all three closed-ended questions; no generated text or automatic action',async()=>{
    let calls=0
    const events:MetricEvent[]=[]
    const backend=new GoogleDecisionSystemOne({apiKey:'fictional-secret',fetch:(async(url,options)=>{
        calls++
        expect(String(url)).toBe('https://generativelanguage.googleapis.com/v1beta/decisions')
        expect(options?.redirect).toBe('error')
        expect(new Headers(options?.headers).get('x-goog-api-key')).toBe('fictional-secret')
        const request=JSON.parse(String(options?.body))
        expect(request.model).toBe('gemini-decision-2')
        expect(request.input).toBe('{"title":"Sunrise","text":"Light through a window"}')
        expect(request.questions.related.criteria).toEqual({true_description:'Any plausible link',false_description:'Plainly unrelated'})
        expect(request.questions.related.instructions).toBe('{"task":"Plausible connection?"}')
        expect(request.questions.quality.criteria).toEqual(['random characters','{"label":"uncertain"}','clear deliberate writing'])
        return Response.json(valid)
    })})
    const result=await backend.assess({title:'Sunrise',text:'Light through a window'},questions,{metricsSink:{append:e=>{events.push(e)}}})
    expect(calls).toBe(1)
    expect(result?.backendId).toBe('google-decisions')
    expect(result?.quality).toBe('low')
    expect(result?.answers.adult?.choice).toBe('ordinary')
    expect(result?.answers.related?.noul).toBe(1)
    expect(result?.answers.quality?.legend?.['1']).toEqual({label:'uncertain'})
    expect(result?.usage).toEqual({total_input_tokens:100,total_output_tokens:0})
    expect(events[0]).toMatchObject({kind:'system1',questionCount:3,success:true,available:true})
})
test('Malformed, incomplete, contradictory or generating replies cannot become typed decisions; metrics do not disclose provider data',async()=>{
    const events:MetricEvent[]=[]
    const variants=[
        {answers:{...answers,adult:{...answers.adult,choice:'unknown'}},usage:valid.usage},
        {answers:{...answers,related:{type:'noul',noul:1,confidence:.1}},usage:valid.usage},
        {answers:{...answers,quality:{...answers.quality,score:0}},usage:valid.usage},
        {answers:{adult:answers.adult},usage:valid.usage},
        {...valid,usage:{total_input_tokens:100,total_output_tokens:1}}
    ]
    for(const invalid of variants){
        const backend=new GoogleDecisionSystemOne({apiKey:'fictional-secret',fetch:(async()=>Response.json(invalid))})
        expect(await backend.assess('Fictional submission',questions,{metricsSink:{append:e=>{events.push(e)}}})).toBeNull()
    }
    const denied=new GoogleDecisionSystemOne({apiKey:'fictional-secret',fetch:(async()=>new Response('fictional-secret / private response',{status:429}))})
    expect(await denied.assess('Fictional submission',questions,{metricsSink:{append:e=>{events.push(e)}}})).toBeNull()
    let calls=0
    const invalidInput=new GoogleDecisionSystemOne({apiKey:'fictional-secret',fetch:(async()=>{calls++;return Response.json(valid)})})
    expect(await invalidInput.assess('fictional',{})).toBeNull()
    expect(calls).toBe(0)
    expect(events.at(-1)).toMatchObject({success:false,error:'HTTP 429'})
    expect(JSON.stringify(events)).not.toContain('fictional-secret')
    expect(JSON.stringify(events)).not.toContain('Fictional submission')
})


test('Unbounded input and response, timeout, and undefined project credentials abstain without retry or sensitive metrics',async()=>{
    let calls=0
    const metrics:MetricEvent[]=[]
    const options={metricsSink:{append:(e:MetricEvent)=>{metrics.push(e)}}}
    const enormous=new GoogleDecisionSystemOne({apiKey:'fixture-key',fetch:async()=>{calls++;return new Response('x'.repeat(1_000_001))}})
    expect(await enormous.assess('x'.repeat(1_000_001),questions,options)).toBeNull()
    expect(calls).toBe(0)
    expect(await enormous.assess('short fictional text',questions,options)).toBeNull()
    expect(calls).toBe(1)
    const timeout=new GoogleDecisionSystemOne({apiKey:'fixture-key',timeoutMs:10,fetch:async(_url,init)=>{
        calls++
        return new Promise<Response>((_,reject)=>{
            if(init.signal?.aborted)reject(Error('fixture-key'))
            else init.signal?.addEventListener('abort',()=>reject(Error('fixture-key')),{once:true})
        })
    }})
    expect(await timeout.assess('short fictional text',questions,options)).toBeNull()
    expect(calls).toBe(2)
    expect(metrics.at(-1)).toMatchObject({success:false,error:'timeout'})
    const missing=new GoogleDecisionSystemOne({apiKey:'',fetch:async()=>{calls++;return Response.json(valid)}})
    expect(await missing.assess('short fictional text',questions,options)).toBeNull()
    expect(calls).toBe(2)
    expect(JSON.stringify(metrics)).not.toContain('fixture-key')
    expect(JSON.stringify(metrics)).not.toContain('short fictional text')
})
