import sharp from 'sharp'
import {check,hash,kinds,type Kind,type Source,type Tile} from './catalog.ts'

const size=1024, margin=2
export const caps={logo:128,banner:128}
export const perPage={logo:64,banner:32}
export type Sheet={kind:Kind,page:number,layoutVersion:string,revision:string}
export type Entry={slot:number,urlHash:string,checkedAt:number,present:boolean,modified?:string}
export type Index={next:number, entries:Record<string, Entry>}
export type Atlas={pages:Map<string,Buffer>, sheets:Sheet[], indexes:Record<Kind,Index>}
export type ImageReply={status:number,body:Buffer,modified?:string}
export type LoadImage=(url:string,modified?:string)=>Promise<ImageReply>
export const keyFor=(id:string)=>hash(id)
export const pageName=(kind:Kind,n:number)=>'atlas/'+kind+'-'+String(n).padStart(2,'0')+'.png'
export class RateLimit extends Error{
  retryAfter?:string
  constructor(retryAfter?:string){super('RATE_LIMIT');this.retryAfter=retryAfter}
}

function rect(kind:Kind,slot:number){
  const w=kind==='logo'?128:256, h=128
  return {left:slot%(size/w)*w,top:Math.floor(slot%perPage[kind]/(size/w))*h,width:w,height:h}
}
export function tile(kind:Kind,slot:number):Tile{
  const {left,top,width,height}=rect(kind,slot)
  return {page:Math.floor(slot/perPage[kind]),
    uv:[(left+margin)/size,1-(top+height-margin)/size,(width-2*margin)/size,(height-2*margin)/size]}
}
async function decode(bytes:Buffer, kind:Kind){
  check(bytes.length>0&&bytes.length<=6*1024*1024,'IMAGE_SIZE')
  const src=sharp(bytes,{limitInputPixels:12_000_000,failOn:'warning'})
  const meta=await src.metadata()
  check(['jpeg','png','webp'].includes(meta.format)&&(meta.pages??1)===1,'IMAGE_FORMAT')
  const {width,height}=rect(kind,0)
  return src.autoOrient().resize(width-2*margin,height-2*margin,{fit:'contain',background:'#00000000'})
    .extend({top:margin,left:margin,bottom:margin,right:margin,extendWith:'copy'})
    .toColourspace('srgb').ensureAlpha().raw().toBuffer()
}
const raw={width:size,height:size,channels:4 as const}
function paint(sheet:Buffer,kind:Kind,slot:number,input?:Buffer){
  const {left,top,width,height}=rect(kind,slot)
  for(let j=0;j<height;j++){
    const off=((j+top)*size+left)*4
    if(input)input.copy(sheet,off,j*width*4,(j+1)*width*4)
    else sheet.fill(0,off,off+width*4)
  }
}
export async function buildAtlas(sources:Source[],now:number,load:LoadImage,previous?:Atlas){
  const result:Atlas={sheets:[],pages:new Map(),indexes:{logo:{next:0,entries:{}},banner:{next:0,entries:{}}}}
  let missing=0, full=0, downloads=0
  const eligible=new Set(sources.map(s=>keyFor(s.shop.id)))
  const seen=new Map<string,Buffer|null>()
  let storedBytes=0
  for(const kind of kinds){
    const buffers:Buffer[]=[], oldIndex=previous?.indexes[kind]
    const index=result.indexes[kind]
    index.next=oldIndex?.next??0
    const blank=()=>Buffer.alloc(size*size*4)
    for(let page=0;page<Math.ceil(index.next/perPage[kind]);page++){
      const oldBytes=previous?.pages.get(pageName(kind,page))
      check(oldBytes,'IMAGE_CACHE_INCOMPLETE')
      buffers.push(await sharp(oldBytes,{limitInputPixels:size*size}).ensureAlpha().raw().toBuffer())
    }
    // A removed slot becomes blank permanently. Never let cached UVs resolve to another shop.
    for(const [key,entry] of Object.entries(oldIndex?.entries??{})){
      if(!eligible.has(key))paint(buffers[Math.floor(entry.slot/perPage[kind])],kind,entry.slot)
    }
    for(const src of sources){
      src.shop[kind]=null
      const url=src.images[kind], key=keyFor(src.shop.id), old=oldIndex?.entries[key]
      if(!url&&!old)continue
      if(!old&&index.next>=caps[kind]){full++;continue}
      const slot=old?.slot??index.next++, page=Math.floor(slot/perPage[kind])
      const sheet=buffers[page]??=blank()
      const urlHash=hash(url)
      const same=old?.urlHash===urlHash
      const entry:Entry=same?{...old}:{slot,urlHash,checkedAt:now,present:false}
      index.entries[key]=entry
      if(!url){paint(sheet,kind,slot);entry.present=false;continue}
      if(!same||now-entry.checkedAt>=3600){
        entry.checkedAt=now
        try{
          let bytes=seen.get(urlHash)
          if(bytes===null)throw new Error('IMAGE_PREVIOUSLY_FAILED')
          if(bytes===undefined){
            downloads++
            const response=await load(url,same&&old.present?old.modified:undefined)
            if(response.status===304){
              check(same&&old.present&&old.modified,'IMAGE_304_WITHOUT_CACHE')
            }else{
              check(response.status===200,'IMAGE_HTTP')
              bytes=response.body
              // Retain only bounded encoded data. Decoded pixels live in sheet buffers.
              if(storedBytes+bytes.length<=24*1024*1024){
                seen.set(urlHash,bytes);storedBytes+=bytes.length
              }
              if(response.modified&&new Date(response.modified).toUTCString()===response.modified)
                entry.modified=response.modified
              else delete entry.modified
            }
          }
          if(bytes){paint(sheet,kind,slot,await decode(bytes,kind));entry.present=true}
        }catch(error){
          if(error instanceof RateLimit)throw error
          seen.set(urlHash,null)
          // A removed file or revoked host must not remain visible via the old pixels.
          paint(sheet,kind,slot)
          entry.present=false
          delete entry.modified
        }
      }
      if(entry.present)src.shop[kind]=tile(kind,slot)
      else missing++
    }
    for(const [page,pixels] of buffers.entries()){
      const name=pageName(kind,page)
      const prev=previous?.pages.get(name)
      const unchanged=prev&&(await sharp(prev).ensureAlpha().raw().toBuffer()).equals(pixels)
      const bytes=unchanged?prev:await sharp(pixels,{raw}).png({compressionLevel:9}).toBuffer()
      result.pages.set(name,bytes)
      result.sheets.push({kind,page,layoutVersion:'fixed-v1',revision:hash(bytes)})
    }
  }
  return {atlas:result,metrics:{missing,full,downloads}}
}
