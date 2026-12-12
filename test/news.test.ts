import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFile} from 'node:fs/promises'
import {hash,normalize,parseNews,visibleNews,newsFor} from '../src/catalog.ts'
import {demoRows,demoTime,fixture} from '../src/fixture.ts'
import {files,readBundle} from '../src/bundle.ts'

test('adult labels survive duplicate IDs and tag truncation without keyword guesses',()=>{
  const row=demoRows()[0]
  const from=(tag_name:string)=>({...row,tags:[{tag_name}]})
  for(const label of ['18+','18 +','１８＋',' NSFW ','nsfw']){
    const src=normalize([row,from(label)],demoTime)
    assert.equal(src[0].shop.adultOnly,true)
  }
  const tags=[...Array.from({length:12},(_,i)=>({tag_name:String(i)})),{tag_name:'nsfw'}]
  assert.equal(normalize([{...row,tags}],demoTime)[0].shop.adultOnly,true)
  row.shop_info.shop_name='NSFW 18+'
  assert.equal(normalize([from('Dance club')],demoTime)[0].shop.adultOnly,false)
})

const note={id:'info',kind:'news',shopId:'',titleTh:'ข่าว',titleEn:'News',
  bodyTh:'เวลาเปิดร้าน',bodyEn:'Opening times',start:0,end:0}
const event={...note,id:'concert',shopId:'100',kind:'event',start:demoTime+10,end:demoTime+60}
test('dated active ONCE schedules become events with shop IDs for 18+ warnings',()=>{
  const [shop,adult]=demoRows()
  const slot={is_active:true,schedule_value:'2026-12-12',schedule_type:'ONCE',open_time:'22:00',close_time:'01:00'}
  const schedules=[slot,slot,{...slot,schedule_value:'2026-11-31'},
    {...slot,schedule_value:'2026-12-11'},{...slot,is_active:false},...shop.schedules]
  const sources=normalize([{...shop,schedules},{...adult,schedules,tags:[{tag_name:'nsfw'}]}],demoTime)
  const result=newsFor(sources,parseNews([note,{...event,shopId:'101'},{...event,id:'gone',shopId:'999'}]),demoTime)
  assert.deepEqual(parseNews(result),result)
  assert.deepEqual(result.map(n=>n.shopId),['','101','100','101'])
  assert.equal(sources.find(s=>s.shop.id===result[3].shopId)?.shop.adultOnly,true)
  assert.equal(result[2].start,Date.parse('2026-12-12T22:00+07:00')/1000)
  assert.equal(result[2].end-result[2].start,10800)
  assert.equal(newsFor(sources,[{...result[2],id:'manual'}],demoTime).length,2)
  assert.equal(newsFor(sources,[],result[2].end).length,0)
  assert.equal(newsFor(sources,Array(50).fill(note),demoTime).length,50)
})
test('editorial content is validated and linked to active shops only',async()=>{
  parseNews(JSON.parse(await readFile('content/news.json','utf8')))
  const list=parseNews([note,event,{...note,id:'later',start:demoTime+60}])
  const ids=new Set(['100'])
  assert.deepEqual(visibleNews(list,ids,demoTime),[note,event])
  assert.deepEqual(visibleNews(list,new Set(),demoTime),[note])
  assert.deepEqual(visibleNews(list,ids,event.end),[note,list[2]])
  for(const bad of [{...note,kind:'event'},{...event,end:demoTime},{...event,shopId:'-1'},
    {...event,bodyTh:'@contact'},{...note,bodyEn:'<i>news</i>'},{...event,titleTh:'https://example.org'},
    {...event,bodyEn:''},{...note,start:demoTime*1000},{...note,author:'user'}])
    assert.throws(()=>parseNews([bad]),/NEWS_/)
  assert.throws(()=>parseNews([note,note]),/NEWS_ID/)
  assert.throws(()=>parseNews(Array(51).fill(note)),/NEWS_COUNT/)
})

test('restore a published v1 feed from before news and age labels without resetting slots',async()=>{
  const bundle=await fixture()
  const {catalog,status,manifest}=bundle
  delete catalog.news
  for(const row of catalog.shops)delete row.adultOnly
  const catalogVersion=hash(catalog.shops)
  catalog.catalogVersion=status.catalogVersion=manifest.catalogVersion=catalogVersion
  status.statusVersion=manifest.statusVersion=hash({catalogVersion,items:status.items})
  const data=files(bundle)
  const restored=await readBundle(async name=>data.get(name)!,hash(manifest))
  assert.deepEqual(restored.atlas.indexes,bundle.atlas.indexes)
})
