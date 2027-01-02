import sharp from 'sharp'
import {check,hash,kinds,type Kind,type News,type Source,type Tile} from './catalog.ts'

const size=1024, margin=2
export const caps={logo:512,banner:512}
export const perPage={logo:64,banner:32}
// Slots are never reused, so one bad catalog answer must not be able to spend them all.
// Once an atlas exists, each run gives at most this many new slots per image kind. The rest
// wait for later runs, in shop ID order.
export const newSlotsPerRun=16
export type Sheet={kind:Kind|'news',page:number,layoutVersion:string,revision:string}
export type Entry={slot:number,urlHash:string,checkedAt:number,present:boolean,modified?:string,cover?:'preview'|'original'}
export type Index={next:number, entries:Record<string, Entry>}
type NewsIndex=Index&{bank:number,reuseAt:number}
export type Atlas={pages:Map<string,Buffer>, sheets:Sheet[], indexes:Record<Kind,Index>&{news?:NewsIndex}}
export type ImageReply={status:number,body:Buffer,modified?:string}
export type LoadImage=(url:string,modified?:string)=>Promise<ImageReply>
export const keyFor=(id:string)=>hash(id)
export const pageName=(kind:Kind|'news',n:number)=>'atlas/'+kind+'-'+String(n).padStart(2,'0')+'.png'
export class RateLimit extends Error{
  retryAfter?:string
  constructor(retryAfter?:string){super('RATE_LIMIT');this.retryAfter=retryAfter}
}
// Failures that may pass on their own: worth one more try, or keeping old data until later.
export function isTransient(error:unknown){
  return error instanceof Error&&!(error instanceof RateLimit)&&
    /^(UPSTREAM_TIMEOUT|NETWORK_[A-Z_]+|HTTP_5\d\d)$/.test(error.message)
}
// The request never reached the server, so another try is not a second fetch. api.vrcthai.com
// allows one fetch per 5 minutes: a timeout or an HTTP error means it already counted one.
export function unsent(error:unknown){
  return error instanceof Error&&
    /^NETWORK_(ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ENETUNREACH|EHOSTUNREACH|CONNECT_TIMEOUT)$/.test(error.message)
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
// The file signature of the three accepted formats: JPEG, PNG and WebP.
const pngSignature=Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a])
export function knownImage(bytes:Buffer){
  if(bytes.length<12)return false
  if(bytes[0]===0xff&&bytes[1]===0xd8&&bytes[2]===0xff)return true
  if(bytes.subarray(0,8).equals(pngSignature))return true
  return bytes.toString('latin1',0,4)==='RIFF'&&bytes.toString('latin1',8,12)==='WEBP'
}
async function decode(bytes:Buffer, kind:Kind){
  check(bytes.length>0&&bytes.length<=6*1024*1024,'IMAGE_SIZE')
  // Checked before the image library sees the file, so a download can never reach its other
  // parsers (SVG, GIF, TIFF, HEIF, PDF). Those were refused before too, but only after parsing.
  check(knownImage(bytes),'IMAGE_FORMAT')
  const src=sharp(bytes,{limitInputPixels:12_000_000,failOn:'warning'})
  const meta=await src.metadata()
  check(['jpeg','png','webp'].includes(meta.format)&&(meta.pages??1)===1,'IMAGE_FORMAT')
  const {width,height}=rect(kind,0)
  return src.autoOrient().resize(width-2*margin,height-2*margin,{fit:kind==='banner'?'cover':'contain',background:'#00000000'})
    .extend({top:margin,left:margin,bottom:margin,right:margin,extendWith:'copy'})
    .toColourspace('srgb').ensureAlpha().raw().toBuffer()
}
const raw={width:size,height:size,channels:4 as const}
const requestBudget=256
type Update={kind:Kind,entry:Entry,news?:boolean}
export type NewsArt={items:News[],urls:Map<string,string>,stale?:boolean}
export const newsTile=(slot:number,bank:number):Tile=>({...tile('banner',slot),page:bank})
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

// more() returning false stops new downloads. The rest stay due and run next time.
// accepts() says whether load() would take a URL at all. A shop whose URL it refuses gets no slot.
export async function buildAtlas(sources:Source[],now:number,load:LoadImage,previous?:Atlas,news?:NewsArt,more=()=>true,
  accepts:(url:string)=>boolean=()=>true){
  const result:Atlas={sheets:[],pages:new Map(),indexes:{logo:{next:0,entries:{}},banner:{next:0,entries:{}}}}
  const pending=new Map<string,Task>()
  // Group updates by URL, so an image shared by several shops or news items is fetched once.
  const enqueue=(url:string,urlHash:string,due:number,update:Update)=>{
    const task=pending.get(urlHash)??{url,urlHash,due,updates:[]}
    task.due=Math.min(task.due,due)
    task.updates.push(update)
    pending.set(urlHash,task)
  }
  const changes:Record<Kind,Pixels>={logo:new Map(),banner:new Map()}
  const eligible=new Set(sources.map(s=>keyFor(s.shop.id)))
  let missing=0,full=0,downloads=0,refused=0,held=0
  for(const kind of kinds){
    const index=result.indexes[kind],prior=previous?.indexes[kind]
    index.next=prior?.next??0
    const slotLimit=previous?index.next+newSlotsPerRun:caps[kind]
    // Retire each removed slot permanently. A stale client may still display those UVs.
    for(const [key,old] of Object.entries(prior?.entries??{})){
      if(!eligible.has(key)&&old.present)changes[kind].set(old.slot,null)
    }
    for(const src of sources){
      src.shop[kind]=null
      const url=src.images[kind],key=keyFor(src.shop.id),old=prior?.entries[key]
      if(!url&&!old)continue
      if(!old&&!accepts(url)){refused++;continue}
      if(!old&&index.next>=caps[kind]){full++;continue}
      if(!old&&index.next>=slotLimit){held++;continue}
      const urlHash=hash(url),same=old?.urlHash===urlHash
      const slot=old?.slot??index.next++
      // A deferred change keeps a different fingerprint so it stays due next run.
      const entry:Entry=same?{...old}:{slot,urlHash:hash(''),checkedAt:now,present:false}
      index.entries[key]=entry
      if(!same&&old?.present)changes[kind].set(slot,null)
      if(!url||same&&now-entry.checkedAt<3600)continue
      enqueue(url,urlHash,same?entry.checkedAt:0,{kind,entry})
    }
  }

  // Keep an active news page and rotate only when publication IDs or URLs change.
  // Readers may still have the retired URL cached. Delay the next swap by 20 min.
  const newsUpdates:Pixels=new Map()
  const priorNews=previous?.indexes.news
  let previousSheet:Buffer|undefined
  if(news){
    const eligible=news.items.filter(item=>news.urls.has(item.id)||news.stale&&
      priorNews?.entries[keyFor(item.id)]).slice(0,perPage.banner)
    const adding=eligible.some(item=>{
      const entry=priorNews?.entries[keyFor(item.id)]
      return !entry || !news.stale&&entry.urlHash!==hash(news.urls.get(item.id)!)
    })
    const rotate=!!priorNews&&adding&&now>=priorNews.reuseAt
    const bank=rotate?1-priorNews!.bank:(priorNews?.bank??0)
    const index:NewsIndex={bank,reuseAt:rotate?now+1200:(priorNews?.reuseAt??0),next:0,entries:{}}
    if(priorNews?.next){
      previousSheet=previous!.pages.get(pageName('news',priorNews.bank))
      check(previousSheet,'MISSING_NEWS_PAGE')
    }
    const retained=new Set<number>()
    for(const item of eligible){
      const key=keyFor(item.id),old=priorNews?.entries[key]
      if(!old||!news.stale&&old.urlHash!==hash(news.urls.get(item.id)!))continue
      index.entries[key]={...old}
      retained.add(old.slot)
    }
    for(const old of Object.values(priorNews?.entries??{}))
      if(!retained.has(old.slot)&&old.present)newsUpdates.set(old.slot,null)
    for(const item of eligible){
      const key=keyFor(item.id),url=news.urls.get(item.id)
      let entry=index.entries[key]
      if(!entry){
        if(!url||priorNews&&!rotate)continue
        let slot=0
        while(retained.has(slot))slot++
        retained.add(slot)
        entry=index.entries[key]={slot,urlHash:hash(url),checkedAt:now,present:false}
      }else if(now-entry.checkedAt<3600)continue
      if(!url)continue
      enqueue(url,hash(url),entry.checkedAt===now?0:entry.checkedAt,{kind:'banner',entry,news:true})
    }
    if(retained.size)index.next=Math.max(...retained)+1
    if(priorNews||index.next)result.indexes.news=index
  }
  // Request each changed URL once, even when shared by multiple shops or image kinds.
  for(const {url,urlHash,updates} of [...pending.values()].sort((a,b)=>a.due-b.due).slice(0,requestBudget)){
    if(!more())break
    const validator=updates[0].entry.modified
    const conditional=updates.every(({kind,entry})=>entry.present&&entry.modified===validator&&
      (kind!=='banner'||entry.cover==='original'))?validator:undefined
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
      // A host that is briefly down or slow must not blank an image tablets already show.
      if(isTransient(error)||error instanceof Error&&error.message==='RUN_DEADLINE')unchanged=true
      decoded.clear()
    }
    for(const {kind,entry,news:isNews} of updates){
      entry.checkedAt=now
      if(unchanged)continue
      const image=decoded.get(kind)
      if(entry.present||image)(isNews?newsUpdates:changes[kind]).set(entry.slot,image??null)
      entry.urlHash=urlHash
      entry.present=!!image
      if(image&&kind==='banner')entry.cover='original'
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
      if(kind==='banner'&&prior)await upgradeBanners(index,page,prior,changes[kind])
      const bytes=await render(kind,page,changes[kind],prior)
      result.pages.set(name,bytes)
      result.sheets.push({kind,page,layoutVersion:'fixed-v1',revision:hash(bytes)})
    }
  }
  const idx=result.indexes.news
  if(news){
    for(const item of news.items){
      const entry=idx?.entries[keyFor(item.id)]
      if(item.image!==undefined)item.image=idx&&entry?.present?newsTile(entry.slot,idx.bank):null
    }
    if(idx?.next){
      const bytes=await render('banner',0,newsUpdates,previousSheet)
      result.pages.set(pageName('news',idx.bank),bytes)
      result.sheets.push({kind:'news',page:idx.bank,layoutVersion:'fixed-v1',revision:hash(bytes)})
    }
  }
  return {atlas:result,metrics:{missing,full,downloads,deferred:pending.size-downloads,refused,held}}
}

// Convert existing padded tiles locally, then request original pixels at the next hourly check.
async function upgradeBanners(index:Index,page:number,prior:Buffer,changes:Pixels){
  const legacy=Object.values(index.entries).filter(e=>e.present&&!e.cover&&Math.floor(e.slot/32)===page)
  if(!legacy.length)return
  const pixels=await sharp(prior).ensureAlpha().raw().toBuffer()
  for(const entry of legacy){
    const {left,top,width,height}=rect('banner',entry.slot)
    const tile=await sharp(pixels,{raw}).extract({left:left+margin,top:top+margin,
      width:width-2*margin,height:height-2*margin}).png().toBuffer()
    const cropped=await sharp(tile).trim({background:'#00000000',threshold:1}).png().toBuffer()
    changes.set(entry.slot,await decode(cropped,'banner'))
    entry.cover='preview'
  }
}
