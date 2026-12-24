/**
 * Responsibility: Read a bounded UTF-8 HTTP response without retaining excess data.
 * Scope: Shared built-in inference and transcription transport; no model or routing policy.
 */
export class ResponseBodyError extends Error {
    constructor(readonly code:'response_size'|'response_decode'){
        super(code==='response_size'?'Provider response exceeded the allowed size.':'Provider response could not be decoded.')
    }
}

/** Count actual delivered bytes; encoded Content-Length is only an optional conservative precheck. */
export async function readBoundedResponseText(response:Response,maxBytes:number,checkLength=true):Promise<string>{
    const reader=response.body?.getReader()
    if(!reader)return ''
    const decoder=new TextDecoder('utf-8',{fatal:true})
    let length=0,text=''
    const decode=(chunk?:Uint8Array)=>{
        try{return chunk===undefined?decoder.decode():decoder.decode(chunk,{stream:true})}
        catch{throw new ResponseBodyError('response_decode')}
    }
    try{
        const advertised=response.headers.get('content-length')
        if(checkLength&&advertised!==null&&/^\d+$/.test(advertised)&&Number(advertised)>maxBytes)
            throw new ResponseBodyError('response_size')
        while(true){
            const chunk=await reader.read()
            if(chunk.done)break
            length+=chunk.value.byteLength
            if(length>maxBytes)throw new ResponseBodyError('response_size')
            text+=decode(chunk.value)
        }
        return text+decode()
    }catch(error){
        void reader.cancel().catch(()=>{})
        throw error
    }finally{reader.releaseLock()}
}
