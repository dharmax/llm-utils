/**
 * Responsibility: Check and serialize bounded, caller-provided image bytes for vision requests.
 * Scope: No URL fetching, image decoding, model selection or document interpretation.
 */
import {Buffer} from 'node:buffer'
import type {ImageInput} from './types.ts'

const maxImages=4,maxBytes=8*1024*1024
function matches(bytes:Uint8Array,mimeType:ImageInput['mimeType']):boolean {
    const prefix=(values:number[],at=0)=>values.every((value,i)=>bytes[at+i]===value)
    if(mimeType==='image/png')return prefix([137,80,78,71,13,10,26,10])
    if(mimeType==='image/jpeg')return prefix([255,216,255])
    if(mimeType==='image/webp')return prefix([82,73,70,70])&&prefix([87,69,66,80],8)
    return false
}

export function validateImages(images:readonly ImageInput[]|undefined):readonly ImageInput[] {
    if(images===undefined)return []
    if(!Array.isArray(images)||images.length>maxImages)throw new RangeError('Supply at most four images.')
    let total=0
    const checked:ImageInput[]=[]
    for(const image of images){
        const source=image?.bytes
        if(!(source instanceof Uint8Array)||!source.length)throw new TypeError('Supply matching PNG, JPEG or WebP image bytes.')
        total+=source.byteLength
        if(total>maxBytes)throw new RangeError('Image input exceeds the 8 MiB aggregate limit.')
        const bytes=Uint8Array.from(source),mimeType=image.mimeType
        if(!matches(bytes,mimeType))throw new TypeError('Supply matching PNG, JPEG or WebP image bytes.')
        checked.push({mimeType,bytes})
    }
    return checked
}
export function encodedImageSize(images:readonly ImageInput[]):number {
    return images.reduce((total,image)=>total+4*Math.ceil(image.bytes.byteLength/3)+image.mimeType.length+64,0)
}
export function imageData(image:ImageInput):string{return Buffer.from(image.bytes).toString('base64')}
export function imageDataUrl(image:ImageInput):string{return 'data:'+image.mimeType+';base64,'+imageData(image)}
