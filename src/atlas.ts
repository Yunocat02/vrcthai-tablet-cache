import sharp from 'sharp'
import {check,hash,kinds,type Kind,type Source,type Tile} from './catalog.ts'

const size=1024, margin=2
export const caps={logo:512,banner:512}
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
const requestBudget=256
type Update={kind:Kind,entry:Entry}
type Task={url:string,urlHash:string,due:number,updates:Update[]}
type Pixels=Map<number,Buffer|null>

// Decode one page at a time. Return its original PNG if no pixel actually changed.
async function render(kind:Kind,page:number,changes:Pixels,prior?:Buffer){
  const start=page*perPage[kind],end=start+perPage[kind]
  const updates=[...changes].filter(([slot])=>slot>=start&&slot<end)
  if(prior&&!updates.length)return prior
  const pixels=prior?await sharp(prior,{limitInputPixels:size*size}).ensureAlpha().raw().toBuffer()
    :Buffer.alloc(size*size*4)
  let dirty=false
  for(const [slot,input] of updates){
    const {left,top,width,height}=rect(kind,slot)
    for(let j=0;j<height;j++){
      const off=((j+top)*size+left)*4
      const row=pixels.subarray(off,off+width*4)
      if(!input){
        row.fill(0)
        dirty=true
      }else{
        const data=input.subarray(j*width*4,(j+1)*width*4)
        if(!row.equals(data)){data.copy(row);dirty=true}
      }
    }
    changes.delete(slot)
  }
  if(prior&&!dirty)return prior
  return sharp(pixels,{raw}).png({compressionLevel:9,adaptiveFiltering:true}).toBuffer()
}

export async function buildAtlas(sources:Source[],now:number,load:LoadImage,previous?:Atlas){
  const result:Atlas={sheets:[],pages:new Map(),indexes:{logo:{next:0,entries:{}},banner:{next:0,entries:{}}}}
  const pending=new Map<string,Task>()
  const changes:Record<Kind,Pixels>={logo:new Map(),banner:new Map()}
  const eligible=new Set(sources.map(s=>keyFor(s.shop.id)))
  let missing=0,full=0,downloads=0
  for(const kind of kinds){
    const index=result.indexes[kind],prior=previous?.indexes[kind]
    index.next=prior?.next??0
    // Retire each removed slot permanently. A stale client may still display those UVs.
    for(const [key,old] of Object.entries(prior?.entries??{})){
      if(!eligible.has(key)&&old.present)changes[kind].set(old.slot,null)
    }
    for(const src of sources){
      src.shop[kind]=null
      const url=src.images[kind],key=keyFor(src.shop.id),old=prior?.entries[key]
      if(!url&&!old)continue
      if(!old&&index.next>=caps[kind]){full++;continue}
      const urlHash=hash(url),same=old?.urlHash===urlHash
      const slot=old?.slot??index.next++
      // A deferred change keeps a different fingerprint so it stays due next run.
      const entry:Entry=same?{...old}:{slot,urlHash:hash(''),checkedAt:now,present:false}
      index.entries[key]=entry
      if(!same&&old?.present)changes[kind].set(slot,null)
      if(!url||same&&now-entry.checkedAt<3600)continue
      const due=same?entry.checkedAt:0
      const task=pending.get(urlHash)??{url,urlHash,due,updates:[]}
      task.due=Math.min(due,task.due)
      task.updates.push({kind,entry})
      pending.set(urlHash,task)
    }
  }

  // Request each changed URL once, even when shared by multiple shops or image kinds.
  for(const {url,urlHash,updates} of [...pending.values()].sort((a,b)=>a.due-b.due).slice(0,requestBudget)){
    const validator=updates[0].entry.modified
    const conditional=updates.every(({entry})=>entry.present&&entry.modified===validator)?validator:undefined
    const decoded=new Map<Kind,Buffer>()
    let modified:string|undefined,unchanged=false
    try{
      downloads++
      const response=await load(url,conditional)
      if(response.status===304){
        check(conditional,'IMAGE_304_WITHOUT_CACHE')
        unchanged=true
      }else{
        check(response.status===200,'IMAGE_HTTP')
        if(response.modified&&new Date(response.modified).toUTCString()===response.modified)
          modified=response.modified
        for(const {kind} of updates){
          if(!decoded.has(kind))decoded.set(kind,await decode(response.body,kind))
        }
      }
    }catch(error){
      if(error instanceof RateLimit)throw error
      decoded.clear()
    }
    for(const {kind,entry} of updates){
      entry.checkedAt=now
      if(unchanged)continue
      const image=decoded.get(kind)
      if(entry.present||image)changes[kind].set(entry.slot,image??null)
      entry.urlHash=urlHash
      entry.present=!!image
      if(image&&modified)entry.modified=modified
      else delete entry.modified
    }
  }
  for(const kind of kinds){
    const index=result.indexes[kind]
    for(const src of sources){
      const entry=index.entries[keyFor(src.shop.id)]
      if(entry?.present)src.shop[kind]=tile(kind,entry.slot)
      else if(entry&&src.images[kind])missing++
    }
    for(let page=0;page<Math.ceil(index.next/perPage[kind]);page++){
      const name=pageName(kind,page)
      const prior=previous?.pages.get(name)
      check(prior||page*perPage[kind]>=(previous?.indexes[kind].next??0),'IMAGE_CACHE_INCOMPLETE')
      const bytes=await render(kind,page,changes[kind],prior)
      result.pages.set(name,bytes)
      result.sheets.push({kind,page,layoutVersion:'fixed-v1',revision:hash(bytes)})
    }
  }
  return {atlas:result,metrics:{missing,full,downloads,deferred:pending.size-downloads}}
}
