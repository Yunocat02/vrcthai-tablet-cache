import {test} from 'node:test'
import assert from 'node:assert/strict'
import {expand,maxWindows,mergeLive,normalize,paginate,reuseLive,thaiBreaks,thaiCompounds,type StatusFile} from '../src/catalog.ts'
import {demoRows,demoTime} from '../src/fixture.ts'

const date=(v:string)=>Date.parse(v+'+07:00')/1000
const sample=(i:number,archived=false)=>({
  shop_info:{shop_id:i,shop_name:'Demo '+i,is_archived:archived},
  schedules:[],is_open:false,occupants:0
})
test('DATA-01 reads the unfiltered 50/50/17 pages and finds 11 active rows at the end',async()=>{
  const inputs=Array.from({length:117},(_,i)=>sample(i+1,i>=22&&i<106))
  const calls:number[]=[]
  const rows=await paginate(async offset=>{
    calls.push(offset)
    return inputs.slice(offset,offset+50)
  })
  assert.deepEqual(calls,[0,50,100])
  const src=normalize(rows,demoTime)
  assert.equal(src.length,33)
  assert.ok(src.some(r=>r.shop.id==='117'))
  assert.equal(normalize([sample(4),sample(4),sample(5),sample(5,true)],demoTime).length,1)
})
test('DATA-01 fails a duplicate, damaged or endless catalog without accepting a partial page',async()=>{
  const fifty=Array.from({length:50},(_,i)=>sample(i+1))
  await assert.rejects(paginate(async()=>fifty),/DUPLICATE/)
  await assert.rejects(paginate(async offset=>offset?{}:fifty),/PAGE/)
  await assert.rejects(paginate(async offset=>Array.from({length:50},(_,i)=>sample(i+offset+1))),/PAGE_LIMIT/)
  assert.throws(()=>normalize([],demoTime),/DROP/)
  assert.throws(()=>normalize([sample(1)],demoTime,5),/DROP/)
  assert.throws(()=>normalize([null],demoTime),/SHAPE/)
})
test('DATA-02 strips markup, secrets and unknown fields, keeps valid Thai and separates null from zero',()=>{
  const row=demoRows()[0]
  row.shop_info.custom_description='<b>กำลังจะเปิด</b> <sprite> https://invalid.example/?token=secret @private'
  row.shop_info.shop_name='น้ำผึ้ง'.repeat(100)
  const src=normalize([{...row,staff:['private'],active_instances:['private'],occupants:null},sample(30)],demoTime)
  const shop=src.find(v=>v.shop.id==='100')!
  assert.equal(shop.shop.description,'กำลังจะเปิด')
  assert.ok(shop.shop.name.length<=96)
  assert.equal(shop.status.occupants,null)
  assert.equal(src.find(v=>v.shop.id==='30')!.status.occupants,0)
  assert.doesNotMatch(JSON.stringify(src.map(t=>t.shop)),/secret|private|demo:|<|>/)
  row.shop_info.description_mode='disabled'
  assert.equal(normalize([row],demoTime)[0].shop.description,'')
})
test('DATA-03 publishes canonical community links for all-ages shops only',()=>{
  const group='grp_0a1b2c3d-4e5f-4a6b-8c7d-0e1f2a3b4c5d'
  const row=(id:number,info:Record<string,unknown>,extra:Record<string,unknown>={})=>({
    ...sample(id),...extra,shop_info:{...sample(id).shop_info,...info}})
  const src=normalize([
    row(1,{discord_invite:'https://discord.com/invite/Abc-123/',group_id:group},
      {locations:[{location_name:'Main'},{location_name:'Main'},{location_name:'Annex'}]}),
    row(2,{discord_invite:'https://discord.gg/Abc123',group_id:group},{tags:[{tag_name:'NSFW'}]}),
    row(3,{discord_invite:'https://evil.example/discord.gg/x',group_id:'grp_nope'}),
    row(4,{discord_invite:'https://discord.gg/Dup123',group_id:group}),
    row(4,{},{tags:[{tag_name:'18+'}]})
  ],demoTime)
  const shop=(id:string)=>src.find(s=>s.shop.id===id)!.shop
  assert.equal(shop('1').discord,'https://discord.gg/Abc-123')
  assert.equal(shop('1').group,group)
  assert.deepEqual(shop('1').worlds,['Main','Annex'])
  assert.equal(shop('1').location,'Main')
  for(const id of ['2','3','4']){
    assert.equal(shop(id).discord,undefined)
    assert.equal(shop(id).group,undefined)
    assert.equal(shop(id).worlds,undefined)
  }
  assert.equal(shop('4').adultOnly,true)
})
test('DATA-03 a Discord address without https:// never reaches the feed through shop text',()=>{
  const row=(text:string)=>({...sample(1),tags:[{tag_name:'18+'}],locations:[{location_name:'Hall '+text}],
    shop_info:{...sample(1).shop_info,shop_name:'Bar '+text,description_mode:'custom',custom_description:'Join '+text+' tonight'}})
  for(const text of ['discord.com/invite/Abc123','DiscordApp.com/invite/Abc123','https://discord.com/invite/Abc123','disc<b></b>ord.com/invite/Abc123']){
    const {shop}=normalize([row(text)],demoTime)[0]
    assert.deepEqual([shop.name,shop.location,shop.description],['Bar','Hall','Join tonight'],text)
  }
  // Naming the service is not an address.
  assert.equal(normalize([row('our discord')],demoTime)[0].shop.description,'Join our discord tonight')
})
const weekly={schedule_type:'WEEKLY',is_active:true,schedule_value:'Friday',open_time:'22:00',close_time:'02:00'}
test('TIME-01 Friday-to-Saturday [start,end) in GMT+7 and seven days plus next',()=>{
  const before=date('2026-12-12T01:59'), end=before+60
  const {windows}=expand([weekly,weekly],before)
  assert.equal(windows.length,3)
  assert.deepEqual(windows[0],[date('2026-12-11T22:00'),end])
  assert.ok(windows[0][0]<=before&&before<windows[0][1])
  assert.ok(!(windows[0][0]<=end&&end<windows[0][1]))
  assert.equal(windows[2][0],date('2026-12-25T22:00'))
})
test('TIME-01 monthly 31 skips short months, leap day ONCE and invalid modes',()=>{
  const once={...weekly,schedule_type:'ONCE',schedule_value:'2028-02-29'}
  const month={...weekly,schedule_type:'MONTHLY',schedule_value:'31'}
  assert.deepEqual(expand([month],date('2027-02-01T00:00')).windows,[
    [date('2027-01-31T22:00'),date('2027-02-01T02:00')],
    [date('2027-03-31T22:00'),date('2027-04-01T02:00')]
  ])
  const out=expand([once,{...once,open_time:'19:00',close_time:'20:00'},
    {...once,schedule_value:'2027-02-29'},{...weekly,open_time:'02:00'},
    {...month,schedule_value:'last'},{...weekly,is_active:false}],date('2028-02-29T19:30'))
  assert.equal(out.windows.length,2)
  assert.equal(out.windows[0][0],date('2028-02-29T19:00'))
  assert.equal(out.scheduleUnknown,true)
})
test('TIME-01 an oversized schedule keeps its earliest windows and is marked incomplete',()=>{
  const hour=(n:number)=>String(n%24).padStart(2,'0')+':00'
  const rows=['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'].flatMap(day=>
    Array.from({length:24},(_,h)=>({...weekly,schedule_value:day,open_time:hour(h),close_time:hour(h+1)})))
  const now=date('2026-12-12T00:30'),full=expand(rows,now)
  assert.equal(full.windows.length,maxWindows)
  assert.equal(full.scheduleUnknown,true)
  assert.deepEqual(full.windows[0],[date('2026-12-12T00:00'),date('2026-12-12T01:00')])
  // A busy but acceptable schedule is untouched.
  const fine=expand(rows.slice(0,100),now)
  assert.equal(fine.scheduleUnknown,false)
})
test('TIME-02 missing live ID is not a closure and timestamps must be plausible',()=>{
  const src=normalize([{...sample(1),is_open:true},sample(2)],demoTime)
  const entry={shop_id:2,updated_at:demoTime*1000,is_open:true,occupants:14}
  mergeLive(src,{updated_at:demoTime*1000,open_shops:{'2':entry}},demoTime)
  assert.equal(src[0].status.state,'open')
  assert.equal(src[1].status.occupants,14)
  const other=normalize([sample(2)],demoTime)
  mergeLive(other,{updated_at:demoTime-1,open_shops:{'2':entry}},demoTime)
  assert.equal(other[0].status.state,'unknown')
  assert.throws(()=>mergeLive(src,{updated_at:0,open_shops:{}},demoTime),/LIVE_TIME/)
  assert.throws(()=>mergeLive(src,{updated_at:demoTime,open_shops:{'3':entry}},demoTime),/LIVE_ID/)
})
test('TIME-02 source age is preserved at 900 seconds and expires at 901 even after repeated 304',()=>{
  const blank={...sample(1),is_open:null,occupants:null}
  const data={updated_at:demoTime*1000,open_shops:{
    '1':{shop_id:1,is_open:true,occupants:17,updated_at:demoTime-899}
  }}
  const src=normalize([blank],demoTime)
  mergeLive(src,data,demoTime)
  const first=src[0].status
  assert.equal(first.checkedAt,demoTime-899)
  assert.equal(first.occupants,17)
  const prior:StatusFile={schemaVersion:1,catalogVersion:'c',statusVersion:'s',items:{'1':first}}
  for(const [delta,expected] of [[1,'open'],[2,'unknown'],[300,'unknown']] as const){
    const now=demoTime+delta
    for(const response of [200,304]){
      const fresh=normalize([blank],now)
      if(response===304)reuseLive(fresh,prior,now)
      else mergeLive(fresh,data,now)
      assert.equal(fresh[0].status.state,expected)
      assert.equal(fresh[0].status.occupants,expected==='open'?17:null)
      assert.equal(fresh[0].status.checkedAt,expected==='open'?first.checkedAt:now)
    }
  }
})
test('DATA-04 marks Thai word boundaries so readers can break lines between words',()=>{
  const text='ยินดีต้อนรับสู่ร้าน Mofumix Cafe ทุกคน'
  const marked=thaiBreaks(text)
  assert.equal(marked.replace(/\u200B/g,''),text)
  assert.ok(marked.split('\u200B').length>=4)
  assert.ok(!/\u200B[ A-Za-z]|[ A-Za-z]\u200B/.test(marked))
  for(const word of ['ความสุข','การเดินทาง','ทำความรู้จัก'])assert.ok(!thaiBreaks('เพื่อ'+word+'ของทุกคน').includes(word.slice(0,word.startsWith('การ')?3:word.indexOf('ความ')+4)+'\u200B'))
  for(const word of thaiCompounds)assert.ok(thaiBreaks('มา'+word+'กันนะ').includes(word),word)
  assert.equal(thaiBreaks('Plain English only'),'')
  assert.equal(thaiBreaks(''),'')
  const row={...sample(1),shop_info:{...sample(1).shop_info,description_mode:'custom',custom_description:text}}
  const [entry]=normalize([row],demoTime)
  assert.equal(entry.shop.description,text)
  assert.equal(entry.shop.descriptionWrap,marked)
  assert.equal(normalize([sample(2)],demoTime)[0].shop.descriptionWrap,undefined)
})
