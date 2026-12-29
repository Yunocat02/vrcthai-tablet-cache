import {test} from 'node:test'
import assert from 'node:assert/strict'
import sharp from 'sharp'
import {buildAtlas,pageName,tile,keyFor,caps,perPage,newSlotsPerRun,knownImage} from '../src/atlas.ts'
import {normalize} from '../src/catalog.ts'
import {normalizeNews} from '../src/news.ts'
import {demoRows,demoTime,demoImage,fixture} from '../src/fixture.ts'
import {files,readBundle,validate,createBundle} from '../src/bundle.ts'
import {checkImage, publicIp} from '../src/network.ts'

test('IMG-01 Unity bottom-left UVs, padding and page rollover',()=>{
  assert.deepEqual(tile('logo',0),{page:0,uv:[2/1024,898/1024,124/1024,124/1024]})
  assert.equal(tile('logo',64).page,1)
  assert.equal(tile('banner',32).page,1)
  assert.equal(tile('banner',31).uv[1],2/1024)
})
test('IMG-01 WebP and PNG, stable slots on reorder, no repeated download within the hour',async()=>{
  const rows=demoRows().slice(0,3)
  const src=normalize(rows,demoTime)
  const first=await buildAtlas(src,demoTime,demoImage)
  assert.equal(first.metrics.downloads,6)
  assert.equal(first.metrics.missing,0)
  const more=normalize(rows.reverse(),demoTime+300)
  const cached=await buildAtlas(more,demoTime+300,demoImage,first.atlas)
  assert.equal(cached.metrics.downloads,0)
  assert.deepEqual(cached.atlas.sheets,first.atlas.sheets)
  const changed=normalize(rows,demoTime+600)
  changed[1].images.logo='demo:logo/5'
  const update=await buildAtlas(changed,demoTime+600,demoImage,cached.atlas)
  assert.equal(update.metrics.downloads,1)
  assert.notEqual(update.atlas.sheets[0].revision,first.atlas.sheets[0].revision)
  assert.equal(update.atlas.sheets[1].revision,first.atlas.sheets[1].revision)
})
test('a briefly failing image host keeps the art tablets already show; a broken image is still removed',async()=>{
  const rows=demoRows().slice(0,3)
  const first=await buildAtlas(normalize(rows,demoTime),demoTime,demoImage)
  const later=demoTime+3600
  const down=await buildAtlas(normalize(rows,later),later,async()=>{throw new Error('UPSTREAM_TIMEOUT')},first.atlas)
  assert.equal(down.metrics.downloads,6)
  assert.equal(down.metrics.missing,0)
  assert.deepEqual(down.atlas.sheets,first.atlas.sheets)
  const late=await buildAtlas(normalize(rows,later),later,async()=>{throw new Error('RUN_DEADLINE')},first.atlas)
  assert.deepEqual(late.atlas.sheets,first.atlas.sheets)
  const gone=await buildAtlas(normalize(rows,later),later,async()=>{throw new Error('HTTP_404')},first.atlas)
  assert.equal(gone.metrics.missing,6)
})
test('a time budget stops new image downloads and the rest follow on the next run',async()=>{
  const rows=demoRows().slice(0,3)
  let left=2
  const capped=await buildAtlas(normalize(rows,demoTime),demoTime,demoImage,undefined,undefined,()=>left-->0)
  assert.equal(capped.metrics.downloads,2)
  assert.equal(capped.metrics.deferred,4)
  const rest=await buildAtlas(normalize(rows,demoTime+300),demoTime+300,demoImage,capped.atlas)
  assert.equal(rest.metrics.downloads,4)
  assert.equal(rest.metrics.missing,0)
})
test('IMG-01 removed owner is blanked permanently and a new owner receives a different UV',async()=>{
  const rows=demoRows()
  const first=await buildAtlas(normalize(rows.slice(0,2),demoTime),demoTime,demoImage)
  const fresh=normalize(rows.slice(1,3),demoTime+300)
  const {atlas}=await buildAtlas(fresh,demoTime+300,demoImage,first.atlas)
  assert.equal(atlas.indexes.logo.entries[keyFor('100')],undefined)
  assert.equal(atlas.indexes.logo.entries[keyFor('102')].slot,2)
  const rgba=await sharp(atlas.pages.get(pageName('logo',0))).raw().toBuffer()
  assert.equal(rgba[(64*1024+64)*4+3],0)
  assert.equal(rgba[(64*1024+192)*4+3],255)
})
test('a shared URL is fetched once and untouched or identical PNGs are reused by reference',async()=>{
  const src=normalize(demoRows(),demoTime)
  for(const item of src)item.images.logo=item.images.banner='demo:logo/1'
  const first=await buildAtlas(src,demoTime,demoImage)
  const second=await buildAtlas(src,demoTime+300,demoImage,first.atlas)
  const third=await buildAtlas(src,demoTime+3600,demoImage,second.atlas)
  assert.deepEqual([first,second,third].map(b=>b.metrics.downloads),[1,0,1])
  for(const [name,bytes] of first.atlas.pages){
    assert.equal(second.atlas.pages.get(name),bytes)
    assert.equal(third.atlas.pages.get(name),bytes)
  }
})
test('over 128 shops use more pages and defer excess requests without losing existing art',async()=>{
  const row=demoRows()[0]
  const rows=Array.from({length:130},(_,i)=>({...row,shop_info:{...row.shop_info,
    shop_id:100+i,shop_logo_url:'logo/'+i,shop_promote_url:'banner/'+i}}))
  const src=normalize(rows,demoTime)
  const image=await demoImage('demo:logo/0')
  const first=await buildAtlas(src,demoTime,async()=>image)
  assert.equal(first.metrics.downloads,256)
  assert.equal(first.metrics.deferred,4)
  assert.equal(first.atlas.sheets.length,8)
  const prior=src[0].shop.banner
  const next=await buildAtlas(src,demoTime+300,async()=>image,first.atlas)
  assert.equal(next.metrics.downloads,4)
  assert.equal(next.metrics.missing,0)
  assert.deepEqual(src[0].shop.banner,prior)
  assert.equal(src[129].shop.banner?.page,4)
  const data=files(createBundle(src,next.atlas,demoTime+300,demoTime+300))
  await readBundle(async name=>data.get(name)!)
})
test('IMG-01 invalid, missing, over-budget images and hourly conditional validation',async()=>{
  const src=normalize(demoRows().slice(0,2),demoTime)
  src[1].images.banner=''
  const modified=new Date(demoTime*1000).toUTCString()
  const first=await buildAtlas(src,demoTime,async u=>u==='demo:logo/0'?{...await demoImage(u),modified}:
    {status:200,body:u.includes('banner')?Buffer.from('broken'):Buffer.alloc(7*1024*1024)})
  assert.equal(first.metrics.missing,2)
  assert.equal(src[0].shop.banner,null)
  assert.equal(src[1].shop.logo,null)
  let conditionals=0
  const next=await buildAtlas(src,demoTime+3600,async(u,stamp)=>{
    if(stamp===modified){conditionals++;return {status:304,body:Buffer.alloc(0)}}
    return demoImage(u)
  },first.atlas)
  assert.equal(next.metrics.downloads,3)
  assert.equal(conditionals,1)
  assert.equal(next.metrics.missing,0)
  const revoked=await buildAtlas(src,demoTime+7200,async()=>({status:404,body:Buffer.alloc(0)}),next.atlas)
  assert.equal(revoked.metrics.missing,3)
  assert.equal(src[0].shop.logo,null)
  const erased=await sharp(revoked.atlas.pages.get(pageName('logo',0))).raw().toBuffer()
  assert.equal(erased.some(channel=>channel!==0),false)
})
test('IMG-01 only JPEG, PNG and WebP files reach the image decoder',async()=>{
  const drawing=Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><rect width="64" height="64" fill="red"/></svg>')
  assert.equal(knownImage(drawing),false)
  assert.equal(knownImage(Buffer.from('GIF89a\u0001\u0000\u0001\u0000\u0000\u0000\u0000;')),false)
  assert.equal(knownImage(Buffer.alloc(0)),false)
  for(const format of ['jpeg','png','webp'] as const){
    const bytes=await sharp({create:{width:8,height:8,channels:3,background:'#ff0000'}}).toFormat(format).toBuffer()
    assert.equal(knownImage(bytes),true,format)
  }
  const src=normalize(demoRows().slice(0,1),demoTime)
  const built=await buildAtlas(src,demoTime,async u=>u.includes('logo')?{status:200,body:drawing}:demoImage(u))
  assert.equal(src[0].shop.logo,null)
  assert.notEqual(src[0].shop.banner,null)
  assert.equal(built.metrics.missing,1)
})
test('IMG-01 full atlas degrades to text without recycling protected slots',async()=>{
  const src=normalize(demoRows().slice(0,1),demoTime)
  const empty=await buildAtlas([],demoTime,demoImage)
  for(const kind of ['logo','banner'] as const){
    empty.atlas.indexes[kind].next=caps[kind]
    const bytes=await sharp({create:{width:1024,height:1024,channels:4,background:'#00000000'}}).png().toBuffer()
    for(let i=0;i<caps[kind]/perPage[kind];i++)empty.atlas.pages.set(pageName(kind,i),bytes)
  }
  const built=await buildAtlas(src,demoTime,demoImage,empty.atlas)
  assert.equal(built.metrics.full,2)
  assert.equal(built.metrics.downloads,0)
  assert.equal(src[0].shop.logo,null)
})
test('IMG-01 a flood of new shops cannot spend the lifetime slots in one run',async()=>{
  const shop=(id:number,logo:string|null,banner:string|null=null)=>({shop_info:{shop_id:id,shop_name:'S'+id,
    is_archived:false,shop_logo_url:logo,shop_promote_url:banner},schedules:[]})
  const allowed=(url:string)=>url.startsWith('demo:')
  const real=demoRows().slice(0,2)
  const first=await buildAtlas(normalize(real,demoTime),demoTime,demoImage,undefined,undefined,undefined,allowed)
  assert.equal(first.atlas.indexes.logo.next,2)
  // 600 shops with URLs the loader would refuse: no slot, no request.
  const junk=Array.from({length:600},(_,i)=>shop(5000+i,'not a url','https://elsewhere.example/'+i))
  let now=demoTime+400
  const refused=await buildAtlas(normalize([...real,...junk],now),now,demoImage,first.atlas,undefined,undefined,allowed)
  assert.deepEqual([refused.atlas.indexes.logo.next,refused.atlas.indexes.banner.next],[2,2])
  assert.deepEqual([refused.metrics.refused,refused.metrics.downloads,refused.metrics.held],[1200,0,0])
  // 40 shops with loadable URLs: 16 slots per run, the rest in ID order on later runs.
  const many=Array.from({length:40},(_,i)=>shop(7000+i,'demo:logo/'+i))
  let atlas=first.atlas
  const steps:number[][]=[]
  for(let run=0;run<3;run++){
    now+=400
    const src=normalize([...real,...many],now)
    const built=await buildAtlas(src,now,demoImage,atlas,undefined,undefined,allowed)
    steps.push([built.atlas.indexes.logo.next,built.metrics.held,built.metrics.missing])
    if(run===0){
      assert.deepEqual(src.find(s=>s.shop.id==='7015')!.shop.logo,tile('logo',17))
      assert.equal(src.find(s=>s.shop.id==='7016')!.shop.logo,null)
    }
    atlas=built.atlas
  }
  assert.deepEqual(steps,[[2+newSlotsPerRun,24,0],[2+2*newSlotsPerRun,8,0],[42,0,0]])
  // A first build, with nothing published yet, is not limited.
  const fresh=await buildAtlas(normalize([...real,...many],now),now,demoImage)
  assert.equal(fresh.atlas.indexes.logo.next,42)
})
test('NET-02 manifest, atlas and public file contracts reject crossed revisions',async()=>{
  const bundle=await fixture()
  const map=files(bundle)
  await readBundle(async n=>map.get(n)!)
  assert.doesNotMatch(JSON.stringify(bundle.catalog),/demo:|member|staff|instance_id/)
  map.set('atlas/logo-00.png',map.get('atlas/banner-00.png')!)
  await assert.rejects(readBundle(async n=>map.get(n)!),/SHEET_HASH/)
  bundle.status.catalogVersion='newer'
  await assert.rejects(validate(bundle),/CATALOG_VERSION/)
})
test('DATA-03 bundle validation keeps community links off 18+ venues and checks world lists',async()=>{
  const src=normalize(demoRows(),demoTime)
  const {atlas}=await buildAtlas(src,demoTime,demoImage)
  const shop=src[0].shop
  assert.deepEqual(src[1].shop.worlds,['Demo District 2','Demo Annex'])
  shop.discord='https://discord.gg/Abc123'
  shop.group='grp_0a1b2c3d-4e5f-4a6b-8c7d-0e1f2a3b4c5d'
  await validate(createBundle(src,atlas,demoTime,demoTime))
  shop.adultOnly=true
  await assert.rejects(validate(createBundle(src,atlas,demoTime,demoTime)),/SHOP_DISCORD/)
  delete shop.discord
  await assert.rejects(validate(createBundle(src,atlas,demoTime,demoTime)),/SHOP_GROUP/)
  shop.adultOnly=false
  shop.discord='https://discord.gg/bad code'
  await assert.rejects(validate(createBundle(src,atlas,demoTime,demoTime)),/SHOP_DISCORD/)
  delete shop.discord
  shop.worlds=['Elsewhere','Annex']
  await assert.rejects(validate(createBundle(src,atlas,demoTime,demoTime)),/SHOP_WORLDS/)
})
test('Network policy blocks non-public addresses and non-allowlisted origins',()=>{
  for(const ip of ['127.0.0.1','169.254.169.254','192.168.1.2','::1','::ffff:10.1.2.3'])assert.equal(publicIp(ip),false)
  const hosts=['media.example.org']
  assert.equal(checkImage('https://media.example.org/logo.png',hosts).hostname,hosts[0])
  for(const url of ['http://media.example.org/x','https://media.example.org:8443/x','https://fake-media.example.org/x','https://me@media.example.org/x','https://127.0.0.1/x'])assert.throws(()=>checkImage(url,hosts))
})

test('news shares an image request with a shop and rotates through two fixed banks',async()=>{
  const news=(id:string)=>normalizeNews([{id:'kept',image_url:'demo:banner/0',title:'Latest',date:demoTime},
    {id,image_url:'demo:banner/'+id,title:'Event',date:demoTime}],new Set(),demoTime)
  const src=normalize(demoRows().slice(0,1),demoTime)
  const feed=news('1')
  const first=await buildAtlas(src,demoTime,demoImage,undefined,feed)
  assert.equal(first.metrics.downloads,3)
  assert.equal(feed.items[0].image?.page,0)
  const update=news('2')
  const second=await buildAtlas(src,demoTime+300,demoImage,first.atlas,update)
  assert.equal(second.metrics.downloads,1)
  assert.equal(update.items[1].image?.page,1)
  const data=files(createBundle(src,second.atlas,demoTime+300,demoTime+300,update.items,demoTime+300))
  const restored=await readBundle(async n=>data.get(n)!)
  const cooldown=news('3')
  const early=await buildAtlas(src,demoTime+600,demoImage,restored.atlas,cooldown)
  assert.equal(early.metrics.downloads,0)
  assert.equal(cooldown.items.find(v=>v.titleTh==='Event')?.image,null)
  assert.equal(cooldown.items.find(v=>v.titleTh==='Latest')?.image?.page,1)
  const next=await buildAtlas(src,demoTime+1500,demoImage,early.atlas,cooldown)
  assert.equal(next.metrics.downloads,1)
  assert.equal(cooldown.items.find(v=>v.titleTh==='Event')?.image?.page,0)
  data.set('atlas/news-01.png',Buffer.alloc(3))
  await assert.rejects(readBundle(async n=>data.get(n)!),/NEWS_SHEET_HASH/)
})
test('banner cover fills the frame and upgrades an old padded tile without downloading',async()=>{
  const src=normalize(demoRows().slice(0,1),demoTime)
  const first=await buildAtlas(src,demoTime,()=>demoImage('demo:logo/1'))
  const path=pageName('banner',0)
  async function checkCorner(bytes:Buffer){
    const data=await sharp(bytes).raw().toBuffer()
    assert.equal(data[(1024*3+3)*4+3],255)
  }
  await checkCorner(first.atlas.pages.get(path)!)
  delete first.atlas.indexes.banner.entries[keyFor('100')].cover
  const padded=await sharp({create:{width:1024,height:1024,channels:4,background:'#00000000'}})
    .composite([{input:{create:{width:124,height:124,channels:4,background:'#234567ff'}},left:66,top:2}]).png().toBuffer()
  first.atlas.pages.set(path,padded)
  const migrated=await buildAtlas(src,demoTime+300,demoImage,first.atlas)
  await checkCorner(migrated.atlas.pages.get(path)!)
  assert.equal(migrated.metrics.downloads,0)
  assert.equal(migrated.atlas.indexes.banner.entries[keyFor('100')].cover,'preview')
})
