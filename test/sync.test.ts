import {test} from 'node:test'
import assert from 'node:assert/strict'
import {RateLimit} from '../src/atlas.ts'
import {demoTime,demoRows,demoImage} from '../src/fixture.ts'
import {type Bundle} from '../src/bundle.ts'
import {run,type Runner,initial, timeToRetry} from '../src/sync.ts'
import {hash} from '../src/catalog.ts'

function setup(){
  const state={guard:{...initial},now:demoTime,calls:[] as string[],published:undefined as Bundle|undefined}
  const deps:Runner={
    now:()=>state.now,
    read:async()=>({...state.guard}),
    save:async g=>{state.guard={...g}},
    restore:async()=>state.published!,
    page:async()=>{
      state.calls.push('shops')
      return demoRows().slice(0,2).map(r=>({...r,shop_info:{...r.shop_info,shop_logo_url:null,shop_promote_url:null}}))
    },
    live:async()=>{
      state.calls.push('live')
      return {status:200,etag:'W/"abc"',data:{updated_at:state.now,open_shops:{
        '100':{shop_id:100,is_open:true,occupants:4,updated_at:state.now}
      }}}
    },
    image:async()=>{throw new Error('UNEXPECTED_IMAGE')},
    stage:async bundle=>{state.published=bundle}
  }
  return {deps,state}
}
// Pages serves `served`. With an expected hash it must match, like readBundle.
const servedBy=(served:()=>Bundle)=>async(expected?:string)=>{
  const bundle=served()
  if(expected&&expected!==hash(bundle.manifest))throw new Error('STALE_DEPLOYMENT')
  return bundle
}
test('a stale deployment resumes from the validated bundle Pages serves without reusing an ETag',async()=>{
  const {deps,state}=setup()
  await run(deps)
  const prior=state.published!
  state.now+=300
  await run(deps)
  // Pages acknowledged the second deployment but keeps serving the first one.
  assert.notEqual(state.guard.manifestHash,hash(prior.manifest))
  const guard=state.guard
  state.calls=[]
  deps.restore=servedBy(()=>prior)
  state.now+=300
  // Other restore failures still stop before any upstream request.
  await assert.rejects(run({...deps,restore:async()=>{throw new Error('SHEET_HASH')}}),/SHEET_HASH/)
  await assert.rejects(run({...deps,restore:async h=>{
    if(h)throw new Error('STALE_DEPLOYMENT')
    throw new Error('SHEET_HASH')
  }}),/SHEET_HASH/)
  assert.deepEqual(state.guard,guard)
  assert.deepEqual(state.calls,[])
  // Cooldowns are still honored.
  state.guard={...guard,blockedUntil:state.now+60}
  assert.equal((await run(deps)).ready,false)
  state.now+=60
  let seen='unused'
  const out=await run({...deps,live:async tag=>{seen=tag;return deps.live(tag)}})
  assert.equal(out.ready,true)
  assert.equal(seen,'')
  assert.deepEqual(state.calls,['shops','live'])
  assert.equal(state.guard.manifestHash,hash(state.published!.manifest))
  assert.equal(state.guard.busy,false)
})
test('a stale deployment resumes from the served bundle even after atlas changes',async()=>{
  const {deps,state}=setup()
  await run(deps)
  const prior=state.published!
  state.now+=300
  await run({...deps,page:async()=>demoRows().slice(0,2),image:demoImage})
  assert.ok(state.published!.atlas.pages.size>0)
  assert.equal(state.guard.previousHash,undefined)
  state.now+=7200
  const out=await run({...deps,restore:servedBy(()=>prior),page:async()=>demoRows().slice(0,2),image:demoImage})
  assert.equal(out.ready,true)
  assert.equal(state.guard.manifestHash,hash(state.published!.manifest))
})
test('news shares the global clock and keeps the previous verified feed on optional failure',async()=>{
  const {deps,state}=setup()
  const note={id:'a',shop_id:'100',category:'announcement',title_th:'ข่าว',title:'News',
    description_th:'เวลาเปิดร้าน',description:'Opening hours',date:demoTime,image_url:'demo:banner/1'}
  await run({...deps,news:async()=>[note,{...note,id:'b',date:demoTime+600}],image:demoImage})
  const first=state.published!
  assert.equal(first.catalog.news?.length,1)
  assert.equal(first.catalog.news![0].image?.page,0)
  assert.equal(first.manifest.newsCheckedAt,demoTime)
  state.now+=300
  await run({...deps,news:async()=>null})
  assert.deepEqual(state.published!.catalog,first.catalog)
  assert.equal(state.published!.manifest.newsCheckedAt,demoTime)
  state.now+=300
  await run({...deps,news:async()=>[{...note,title:'Updated'}]})
  assert.notEqual(state.published!.catalog.catalogVersion,first.catalog.catalogVersion)
  assert.equal(state.published!.manifest.newsCheckedAt,state.now)
  state.now+=300
  await assert.rejects(run({...deps,news:async()=>{throw new RateLimit('855')}}),/RATE_LIMIT/)
  assert.equal(state.guard.blockedUntil,state.now+855)
})
test('NET-01 admission survives fresh runner, 304 reuses only verified live data',async()=>{
  const {deps,state}=setup()
  assert.equal((await run(deps)).ready,true)
  const v=state.published!.manifest
  state.now+=299
  assert.equal((await run({...deps})).ready,false)
  assert.deepEqual(state.calls,['shops','live'])
  state.now++
  await run({...deps,live:async etag=>{assert.equal(etag,'W/"abc"');return {status:304}}})
  assert.equal(state.published!.status.items['100'].occupants,4)
  assert.equal(state.published!.status.items['100'].checkedAt,demoTime)
  assert.equal(state.published!.manifest.catalogVersion,v.catalogVersion)
  assert.notEqual(state.published!.manifest.statusVersion,v.statusVersion)
})
test('NET-01 304 without prior data, invalid guard, guard write failure and cancellation all fail closed',async()=>{
  const {deps,state}=setup()
  await assert.rejects(run({...deps,save:async()=>{throw new Error('UNAVAILABLE')}}),/UNAVAILABLE/)
  state.guard.busy=true
  await assert.rejects(run(deps),/UNFINISHED/)
  state.guard.busy=false;state.guard.blockedUntil=NaN
  await assert.rejects(run(deps),/INVALID/)
  state.guard.blockedUntil=0
  assert.deepEqual(state.calls,[])
  await assert.rejects(run({...deps,live:async()=>({status:304})}),/WITHOUT_CACHE/)
  assert.equal(state.published,undefined)
})
test('NET-01 429 stops all remaining calls, persistent global cooldown and HTTP dates',async()=>{
  const {deps,state}=setup()
  await assert.rejects(run({...deps,page:async()=>{throw new RateLimit('620')}}),/RATE_LIMIT/)
  assert.equal(state.guard.blockedUntil,demoTime+620)
  state.now+=619
  assert.equal((await run({...deps})).ready,false)
  assert.deepEqual(state.calls,[])
  state.now++
  await assert.rejects(run({...deps,live:async()=>{throw new RateLimit()}}),/RATE_LIMIT/)
  assert.equal(state.guard.blockedUntil,state.now+1800)
  assert.equal(timeToRetry(new Date((state.now+500)*1000).toUTCString(),state.now,0),state.now+500)
  assert.equal(timeToRetry('not a time',state.now,0),state.now+900)
  assert.equal(state.published,undefined)
})
test('NET-01 image 429 terminates without refreshing another image and respects one hour',async()=>{
  const {deps,state}=setup()
  let count=0
  await assert.rejects(run({...deps,page:async()=>demoRows(),image:async()=>{count++;throw new RateLimit('300')}}),/RATE_LIMIT/)
  assert.equal(count,1)
  assert.equal(state.guard.blockedUntil,state.now+3600)
})
test('NET-01 partial catalog, timeout, 5xx, stale cache and sensitive metadata',async()=>{
  const {deps,state}=setup()
  await run(deps)
  const old=state.published!
  state.now+=300
  await assert.rejects(run({...deps,page:async()=>{throw new Error('timeout')}}),/timeout/)
  assert.equal(state.published,old)
  state.now+=300
  const catalogCheck=state.now
  await run({...deps,live:async()=>{state.now+=12;return {status:503}}})
  assert.equal(state.published!.status.items['100'].source,'catalog')
  assert.equal(state.published!.manifest.statusCheckedAt,catalogCheck)
  assert.doesNotMatch(JSON.stringify(state.guard),/demo:|staff|active_instances/)
  state.now+=300
  await assert.rejects(run({...deps,restore:async()=>old}),/CACHE_MISMATCH/)
  state.published=undefined
  await assert.rejects(run({...deps}),/MISSING_PUBLISHED_CACHE/)
})
