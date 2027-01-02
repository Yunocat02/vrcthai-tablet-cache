import {buildAtlas, newSlotsPerRun, RateLimit, type NewsArt,type LoadImage} from './atlas.ts'
import {check,hash,mergeLive,normalize,paginate,visibleNews,reuseLive} from './catalog.ts'
import {normalizeNews} from './news.ts'
import {createBundle,validate,type Bundle} from './bundle.ts'

export type Guard={
  lastStart:number, blockedUntil:number, strikes:number, busy:boolean, manifestHash:string, etag:string,
  previousHash?:string
}
export const initial:Guard={lastStart:0,blockedUntil:0,strikes:0,busy:false,manifestHash:'',etag:''}
const etagPattern=/^(W\/)?"[\w.-]{1,128}"$/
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
  // Seconds. When set, Pages is redeployed only if shops, news or images changed, or the
  // served status is at least this old. Unset: deploy on every successful run.
  pagesRefresh?:number
  // Reports a recovered problem. pages.ts turns it into a workflow warning; tests stay quiet.
  warn?:(code:string,text:string)=>void
  // Whether image() would take this URL. A new shop with a URL it refuses gets no image slot.
  imageAllowed?:(url:string)=>boolean
  // Seconds after the run starts when new image downloads stop. The rest wait for the next run,
  // so a slow image host cannot push the job past its time limit with the guard reserved.
  imageBudget?:number
}
// Fast-lane status for the Gist: Pages status.json plus its check time.
export type LiveStatus=Bundle['status']&{statusCheckedAt:number}
// The longest cooldown a server may ask for. Retry-After comes from the source or an image
// host, so an absurd value must never stop the mirror for good.
export const MAX_BLOCK=86400
export function timeToRetry(raw:string|undefined,now:number,strikes:number) {
  const fallback=now+900*2**Math.min(6,strikes),limit=now+MAX_BLOCK
  if(!raw)return fallback
  if(/^\d+$/.test(raw.trim())){
    const t=now+Number(raw)
    return Number.isSafeInteger(t)?Math.min(t,limit):limit
  }
  const parsed=Date.parse(raw)
  return Number.isFinite(parsed)&&parsed>now*1000?Math.min(Math.ceil(parsed/1000),limit):fallback
}
// A reservation this old belongs to a run that is gone: cancelled, timed out, or lost with its
// runner. It never needs to be cleared by hand. 60 minutes is far beyond the 20-minute job limit
// and matches the image cooldown, the longest one a dead run may have failed to save (only an
// explicit Retry-After can be longer).
export const LEASE=3600
export function validGuard(g:Guard){
  check(g&&typeof g.busy==='boolean'&&typeof g.manifestHash==='string'&&typeof g.etag==='string'&&
    [g.lastStart,g.blockedUntil,g.strikes].every(n=>Number.isSafeInteger(n)&&n>=0)&&
    (!g.manifestHash||/^[0-9a-f]{64}$/.test(g.manifestHash))&&
    (g.previousHash===undefined||(typeof g.previousHash==='string'&&/^[0-9a-f]{64}$/.test(g.previousHash)&&
      !!g.manifestHash&&g.manifestHash!==g.previousHash))&&
    (!g.etag||etagPattern.test(g.etag)),'GUARD_MISSING_OR_INVALID')
}
export function canStart(g:Guard,now:number){
  validGuard(g)
  if(g.busy&&now<g.lastStart+LEASE)return false
  return now>=Math.max(g.lastStart+300,blockEnd(g))
}
// A cooldown is saved by the run that began at lastStart, which ends within the lease. A stored
// time beyond lastStart + LEASE + MAX_BLOCK predates the cap, so it is read as the cap.
export function blockEnd(g:Guard){
  return Math.min(g.blockedUntil,g.lastStart+LEASE+MAX_BLOCK)
}
export async function run(r:Runner){
  const runStart=r.now()
  let g=await r.read()
  const warn=r.warn??(code=>console.warn(code))
  if(!canStart(g,r.now())){
    if(g.busy)warn('GUARD_BUSY','A previous run did not finish. Waiting until its reservation expires.')
    // The ordinary 5-minute spacing stays quiet. A cooldown is worth seeing on the run.
    else if(blockEnd(g)>g.lastStart+300&&r.now()<blockEnd(g))warn('GUARD_COOLDOWN','A rate limit or image cooldown is active until '+
      new Date(blockEnd(g)*1000).toISOString().replace('.000','')+'. This run skipped the refresh.')
    return {ready:false,status:undefined as LiveStatus|undefined}
  }
  if(g.busy)warn('GUARD_LEASE_EXPIRED','A previous run stopped without finishing. Its reservation expired, so this run continues.')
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
      warn('RESUMING_FROM_SERVED_DEPLOYMENT',
        'Pages did not publish the previous deployment. Continuing from the deployment it serves.')
    }
  }
  check(!g.manifestHash||prev,'MISSING_PUBLISHED_CACHE')
  if(prev){await validate(prev);check(hash(prev.manifest)===g.manifestHash,'CACHE_MISMATCH')}
  // A persistent reservation is required before touching upstream, even after a cancellation.
  const reservation:Guard={...g,lastStart:r.now(),busy:true}
  await r.save(reservation)
  let startedImages=false
  let result:Bundle,etag='',metrics,deploy=true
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
        if(live.etag&&etagPattern.test(live.etag))etag=live.etag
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
    const stopImages=runStart+(r.imageBudget??Number.MAX_SAFE_INTEGER)
    const built=await buildAtlas(src,r.now(),r.image,prev?.atlas,news,()=>r.now()<stopImages,r.imageAllowed)
    metrics=built.metrics
    if(metrics.held)warn('IMAGE_SLOTS_HELD',metrics.held+' new shop images wait for a later run: each run gives at most '+
      newSlotsPerRun+' new slots per image kind. Check the source if this number is unexpected.')
    result=createBundle(src,built.atlas,checked,statusCheckedAt,news.items,newsCheckedAt)
    await validate(result)
    // Skip the Pages deployment when only live status changed. Image check times live in
    // the layout, so a recheck still deploys and is not repeated on the next run.
    if(prev&&r.pagesRefresh!==undefined&&
      prev.manifest.catalogVersion===result.manifest.catalogVersion&&
      prev.manifest.layoutHash===result.manifest.layoutHash&&
      hash(prev.manifest.atlases)===hash(result.manifest.atlases)&&
      r.now()-prev.manifest.statusCheckedAt<r.pagesRefresh)deploy=false
    if(deploy)await r.stage(result)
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
  // Tablets only accept Gist status for the catalog Pages serves. When the catalog changes,
  // hold the Gist until Pages serves the new one; a later run then sees it as prev.
  const status:LiveStatus|undefined=prev&&prev.manifest.catalogVersion===result.manifest.catalogVersion?
    {...result.status,statusCheckedAt:result.manifest.statusCheckedAt}:undefined
  const summary={shops:result.catalog.shops.length,news:result.catalog.news?.length,...metrics}
  if(!deploy){
    // Pages still serves prev. Keep its checksum and the ETag that pairs with prev.status,
    // so a later 304 never restores live data older than what the Gist already shows.
    await r.save({...reservation,busy:false,strikes:0,blockedUntil:0})
    return {ready:false,status,...summary}
  }
  // Never fall back across a change of slots, image check times or texture revisions.
  // The guard retains just one checksum, without storing any shop or image data.
  const manifestHash=hash(result.manifest)
  const previousHash=prev && manifestHash!==g.manifestHash && metrics.downloads===0 &&
    prev.manifest.layoutHash===result.manifest.layoutHash &&
    hash(prev.manifest.atlases)===hash(result.manifest.atlases) ? g.manifestHash : undefined
  await r.save({...reservation,busy:false,strikes:0,blockedUntil:0,etag,manifestHash,previousHash})
  return {ready:true,status,...summary}
}
