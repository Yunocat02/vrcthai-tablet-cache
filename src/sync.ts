import {buildAtlas, RateLimit, type NewsArt,type LoadImage} from './atlas.ts'
import {check,hash,mergeLive,normalize,paginate,visibleNews,reuseLive} from './catalog.ts'
import {normalizeNews} from './news.ts'
import {createBundle,validate,type Bundle} from './bundle.ts'

export type Guard={
  lastStart:number, blockedUntil:number, strikes:number, busy:boolean, manifestHash:string, etag:string,
  previousHash?:string
}
export const initial:Guard={lastStart:0,blockedUntil:0,strikes:0,busy:false,manifestHash:'',etag:''}
export type Live={status:number,data?:unknown,etag?:string}
export type Runner={
  news?:()=>Promise<unknown>
  now:()=>number
  read:()=>Promise<Guard>
  save:(guard:Guard)=>Promise<void>
  // With an expected hash, the served manifest must match it (STALE_DEPLOYMENT otherwise).
  // Without one, return whatever bundle Pages serves, fully validated.
  restore:(expectedHash?:string)=>Promise<Bundle>
  page:(offset:number)=>Promise<unknown>
  live:(etag:string)=>Promise<Live>
  image:LoadImage
  stage:(bundle:Bundle)=>Promise<void>
}
export function timeToRetry(raw:string|undefined,now:number,strikes:number) {
  const fallback=now+900*2**Math.min(6,strikes)
  if(!raw)return fallback
  if(/^\d+$/.test(raw.trim())){
    const t=now+Number(raw)
    return Number.isSafeInteger(t)?t:Number.MAX_SAFE_INTEGER
  }
  const parsed=Date.parse(raw)
  return Number.isFinite(parsed)&&parsed>now*1000?Math.ceil(parsed/1000):fallback
}
export function canStart(g:Guard,now:number){
  check(g&&typeof g.busy==='boolean'&&typeof g.manifestHash==='string'&&typeof g.etag==='string'&&
    [g.lastStart,g.blockedUntil,g.strikes].every(n=>Number.isSafeInteger(n)&&n>=0)&&
    (!g.manifestHash||/^[0-9a-f]{64}$/.test(g.manifestHash))&&
    (g.previousHash===undefined||(typeof g.previousHash==='string'&&/^[0-9a-f]{64}$/.test(g.previousHash)&&
      !!g.manifestHash&&g.manifestHash!==g.previousHash))&&
    (!g.etag||/^(W\/)?"[\w.-]{1,128}"$/.test(g.etag)),'GUARD_MISSING_OR_INVALID')
  check(!g.busy,'GUARD_UNFINISHED')
  return now>=Math.max(g.lastStart+300,g.blockedUntil)
}
export async function run(r:Runner){
  let g=await r.read()
  if(!canStart(g,r.now()))return {ready:false}
  let prev:Bundle|undefined
  if(g.manifestHash){
    try{prev=await r.restore(g.manifestHash)}
    catch(error){
      // Pages may report success and keep serving an older deployment, or time out and
      // cancel the deployment. Clients only ever see what Pages serves, so continue from
      // that bundle after full validation instead of waiting for a snapshot that was never
      // published. Any other restore error still stops the refresh.
      if(!(error instanceof Error)||error.message!=='STALE_DEPLOYMENT')throw error
      prev=await r.restore()
      g={...g,manifestHash:hash(prev.manifest),previousHash:undefined,etag:''}
      console.warn('RESUMING_FROM_SERVED_DEPLOYMENT')
    }
  }
  check(!g.manifestHash||prev,'MISSING_PUBLISHED_CACHE')
  if(prev){await validate(prev);check(hash(prev.manifest)===g.manifestHash,'CACHE_MISMATCH')}
  // A persistent reservation is required before touching upstream, even after a cancellation.
  const reservation:Guard={...g,lastStart:r.now(),busy:true}
  await r.save(reservation)
  let startedImages=false
  let result:Bundle,etag='',metrics
  try{
    const rows=await paginate(r.page)
    const checked=r.now()
    let statusCheckedAt=checked
    const src=normalize(rows,checked,prev?.catalog.shops.length)
    try{
      const live=await r.live(g.etag)
      if(live.status===304){
        check(g.etag&&prev,'LIVE_304_WITHOUT_CACHE')
        reuseLive(src,prev.status,r.now())
        etag=g.etag
      }else{
        check(live.status===200,'BAD_LIVE')
        mergeLive(src,live.data,r.now())
        if(live.etag&&/^(W\/)?"[\w.-]{1,128}"$/.test(live.etag))etag=live.etag
      }
      statusCheckedAt=r.now()
    }catch(error){
      if(error instanceof RateLimit||error instanceof Error&&error.message==='LIVE_304_WITHOUT_CACHE')throw error
      // Complete fresh catalog flags are still usable if the optional live feed fails.
      console.warn('LIVE_UNAVAILABLE_USING_CATALOG')
    }
    let news:NewsArt={items:[],urls:new Map()},newsCheckedAt=0
    if(r.news){
      const ids=new Set(src.map(row=>row.shop.id))
      try{
        news=normalizeNews(await r.news(),ids,checked)
        newsCheckedAt=r.now()
      }catch(error){
        if(error instanceof RateLimit)throw error
        console.warn('NEWS_UNAVAILABLE')
        const old=prev?.catalog.news?.filter(n=>n.id.startsWith('vrc-'))??[]
        news={items:visibleNews(old,ids,checked).map(n=>({...n})),urls:new Map(),stale:true}
        newsCheckedAt=prev?.manifest.newsCheckedAt??0
      }
    }
    startedImages=true
    const built=await buildAtlas(src,r.now(),r.image,prev?.atlas,news)
    metrics=built.metrics
    result=createBundle(src,built.atlas,checked,statusCheckedAt,news.items,newsCheckedAt)
    await validate(result)
    await r.stage(result)
  }catch(error){
    const limited=error instanceof RateLimit
    const now=r.now()
    const blockedUntil=Math.max(
      limited?timeToRetry(error.retryAfter,now,g.strikes):0,
      startedImages?now+3600:0,reservation.lastStart+300
    )
    await r.save({...reservation,busy:false,blockedUntil,strikes:g.strikes+(limited?1:0)})
    throw error
  }
  // Never fall back across a change of slots, image check times or texture revisions.
  // The guard retains just one checksum, without storing any shop or image data.
  const manifestHash=hash(result.manifest)
  const previousHash=prev && manifestHash!==g.manifestHash && metrics.downloads===0 &&
    prev.manifest.layoutHash===result.manifest.layoutHash &&
    hash(prev.manifest.atlases)===hash(result.manifest.atlases) ? g.manifestHash : undefined
  await r.save({...reservation,busy:false,strikes:0,blockedUntil:0,etag,manifestHash,previousHash})
  return {ready:true,shops:result.catalog.shops.length,news:result.catalog.news?.length,...metrics}
}
