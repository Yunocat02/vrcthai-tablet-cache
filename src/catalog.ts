import { createHash } from 'node:crypto'

export type Kind = 'logo' | 'banner'
export const kinds: Kind[] = ['logo', 'banner']
export type Tile = {page:number, uv: [number,number,number,number]}
export type Shop = {
  id:string, name:string, slug:string, description:string, location:string, tags:string[],
  adultOnly?:boolean,
  windows: [number, number][], scheduleUnknown:boolean, logo:Tile|null, banner:Tile|null,
  // Community contacts from the shop profile. Never published for 18+ venues.
  discord?:string, group?:string,
  // All world names when a shop lists more than one. The first is always `location`.
  worlds?:string[],
  // The description with U+200B between Thai words, so readers can break lines there.
  descriptionWrap?:string
}
export type Status = {
  state:'open'|'closed'|'unknown', occupants:number|null, checkedAt:number, source:'catalog'|'live'
}
export type News = {
  id:string, shopId:string, kind:'news'|'event', titleTh:string, titleEn:string,
  bodyTh:string, bodyEn:string, start:number, end:number
  publishedAt?:number,isPinned?:boolean,image?:Tile|null,category?:string,shopName?:string
}
export type Catalog = {schemaVersion:1, catalogVersion:string, shops:Shop[], news?:News[]}
export type StatusFile = {schemaVersion:1,catalogVersion:string,statusVersion:string,items:Record<string,Status>}
export type ObjectRow = Record<string,unknown>
export type Source = {shop:Shop, status:Status, images:Record<Kind,string>, once:[number,number][]}
export const dict = (v:unknown):v is ObjectRow => v!=null && typeof v==='object' && !Array.isArray(v)
export const list = (v:unknown):unknown[] => Array.isArray(v) ? v : []
export const hash = (v:unknown) => createHash('sha256').update(Buffer.isBuffer(v) ? v : JSON.stringify(v)).digest('hex')
export function check(test:unknown, code:string): asserts test {
  if(!test) throw new Error(code)
}
export function idOf(v:unknown) {
  const id=typeof v==='string' || Number.isSafeInteger(v) ? String(v) : ''
  return /^[1-9][0-9]{0,19}$/.test(id) ? id : ''
}
export function clean(v:unknown, limit:number) {
  if(typeof v!=='string') return ''
  return v.normalize('NFC').replace(/<[^<>]*>/gu,'').replace(/[<>\p{Cc}\p{Cf}]/gu,' ')
    .replace(/\s+/g,' ').trim().slice(0,limit).toWellFormed()
}
export function safeText(v:unknown,limit:number) {
  // Shop copy must stay display-only. Exclude URLs, emails, handles and platform identifiers.
  const t=clean(v,limit*4)
  return clean(t.replace(/(?:https?:\/\/|www\.|discord\.gg\/|(?:usr|grp|wrld)_[\w-]+|\S*@)\S*/gi,''),limit)
}
// Shop copy also drops Discord addresses typed without https://, as news copy does. An 18+
// shop's invite must not reach the feed through its description. Kept out of safeText because
// parseNews requires already published text to pass through safeText unchanged.
function shopText(v:unknown,limit:number){
  return safeText(clean(v,limit*4).replace(/discord(?:app)?\.com\/\S*/gi,''),limit)
}
// Thai has no spaces between words and uGUI breaks lines only at spaces. Mark each
// boundary between two Thai words with U+200B; readers that ignore the field lose nothing.
const thaiWords=new Intl.Segmenter('th',{granularity:'word'})
// Prefixes that form one word with what follows (ความ|สุข, ทำความ|รู้จัก, การ|เดินทาง)
// never end a line. A word that merely ends in การ, like ต้องการ, still may.
const thaiPrefix=(segment:string)=>segment==='การ'||segment.endsWith('ความ')
// Compounds the segmenter splits but a reader sees as one word.
export const thaiCompounds=['เหนื่อยล้า','เป็นกันเอง','เลิกเรียน','เลิกงาน']
export function thaiBreaks(text:string){
  if(!/[\u0E01-\u0E5B]/.test(text))return ''
  const inside=new Set<number>()
  for(const word of thaiCompounds)
    for(let at=text.indexOf(word);at>=0;at=text.indexOf(word,at+1))
      for(let k=at+1;k<at+word.length;k++)inside.add(k)
  let out='',prev=''
  for(const {segment,index} of thaiWords.segment(text)){
    if(/[\u0E01-\u0E5B]$/.test(prev)&&/^[\u0E01-\u0E5B]/.test(segment)&&!thaiPrefix(prev)&&!inside.has(index))out+='\u200B'
    out+=segment;prev=segment
  }
  return out===text?'':out
}
// Only canonical invite and group identifiers pass. Anything else is dropped, never rewritten.
export function discordInvite(v:unknown){
  if(typeof v!=='string'||v.length>200)return ''
  const m=/^https?:\/\/(?:www\.)?(?:discord\.gg|discord(?:app)?\.com\/invite)\/([A-Za-z0-9-]{2,32})\/?$/i.exec(v.trim())
  return m?'https://discord.gg/'+m[1]:''
}
export const groupPattern=/^grp_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
export const invitePattern=/^https:\/\/discord\.gg\/[A-Za-z0-9-]{2,32}$/
export function groupId(v:unknown){
  return typeof v==='string'&&groupPattern.test(v)?v:''
}
const DAY=86400, GMT7=7*3600
// The most opening windows one shop may publish. validate() rejects a bundle above this limit.
export const maxWindows=128
const weekdays=['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday']
function clock(v:unknown) {
  if(typeof v!=='string'||!/^([01]\d|2[0-3]):[0-5]\d$/.test(v))return null
  return Number(v.slice(0,2))*3600 + Number(v.slice(3))*60
}
export function expand(schedules:unknown, now:number) {
  const midnight=Math.floor((now+GMT7)/DAY)*DAY-GMT7
  const result=new Map<string,[number,number]>()
  const once=new Map<string,[number,number]>()
  let scheduleUnknown=!Array.isArray(schedules)
  function add(start:number, end:number){
    if(end>midnight)result.set(start+'/'+end,[start,end])
  }
  for(const row of list(schedules)){
    if(!dict(row)||row.is_active!==true){
      if(!dict(row)||row.is_active!==false)scheduleUnknown=true
      continue
    }
    const open=clock(row.open_time), close=clock(row.close_time)
    if(open===null||close===null||open===close){ scheduleUnknown=true;continue }
    const finish=close+(close<open?DAY:0)
    const value=row.schedule_value, type=row.schedule_type
    if(type==='ONCE' && typeof value==='string' && /^\d{4}-\d\d-\d\d$/.test(value)){
      const day=Date.parse(value+'T00:00:00Z')
      if(Number.isFinite(day)&&new Date(day).toISOString().slice(0,10)===value){
        const start=day/1000-GMT7+open, end=day/1000-GMT7+finish
        add(start,end)
        if(end>now&&start>=1_600_000_000&&end<4_102_444_800)
          once.set(start+'/'+end,[start,end])
        continue
      }
    }
    const weekly=type==='WEEKLY' && typeof value==='string' && weekdays.includes(value)
    const monthly=type==='MONTHLY' && typeof value==='string' && /^(0?[1-9]|[12]\d|3[01])$/.test(value)
    if(!weekly&&!monthly){scheduleUnknown=true;continue}
    // 70 days cover the longest gap between two 31st days, including a seven-day viewport.
    for(let i=-1;i<=70;i++){
      const day=midnight+i*DAY, dt=new Date((day+GMT7)*1000)
      if(weekly?weekdays[dt.getUTCDay()]===value:dt.getUTCDate()===Number(value)){
        add(day+open,day+finish)
        if(i>=7)break
      }
    }
  }
  const sorted=[...result.values()].sort(([a,b],[c,d])=>a-c||b-d)
  const next=sorted.findIndex(([start])=>start>=midnight+7*DAY)
  const windows=next===-1?sorted:sorted.slice(0,next+1)
  // Keep the earliest windows of an oversized schedule and mark it incomplete. Without this
  // cap, one shop with too many rows fails validation and stops the refresh for every shop.
  if(windows.length>maxWindows){windows.length=maxWindows;scheduleUnknown=true}
  return {windows,scheduleUnknown,once:[...once.values()]}
}

export async function paginate(getPage:(offset:number)=>Promise<unknown>){
  const seen=new Set<string>(), rows:unknown[]=[]
  for(let page=0; page<50; page++){
    const batch=await getPage(page*50)
    check(Array.isArray(batch)&&batch.length<=50,'CATALOG_PAGE')
    const sig=hash(batch.map(row=>row?.shop_info?.shop_id))
    check(!seen.has(sig),'CATALOG_DUPLICATE_PAGE')
    seen.add(sig);rows.push(...batch)
    if(batch.length<50)return rows
  }
  throw new Error('CATALOG_PAGE_LIMIT')
}
function status(raw:ObjectRow, now:number, source:Status['source']):Status {
  const n=raw.occupants
  return {
    state:raw.is_open===true?'open':raw.is_open===false?'closed':'unknown',
    occupants:typeof n==='number' && Number.isSafeInteger(n) && n>=0 && n<=1_000_000 ? n:null,
    checkedAt:now,source
  }
}
function image(v:unknown){
  return typeof v==='string'&&v.length<=2048?v:''
}
export function normalize(rows:unknown[], now:number, previousCount=0){
  const excluded=new Set<string>(), byId=new Map<string, Source>()
  for(const row of rows){
    check(dict(row)&&dict(row.shop_info),'CATALOG_SHAPE')
    const info=row.shop_info, id=idOf(info.shop_id)
    check(id,'CATALOG_ID')
    const name=shopText(info.shop_name,96)
    if(!name||info.is_archived!==false){excluded.add(id);continue}
    const s=status(row,now,'catalog')
    const tags=list(row.tags).filter(dict).map(t=>safeText(t.tag_name,32)).filter(Boolean)
    const adultOnly=tags.some(t=>/^(?:nsfw|18\s*\+)$/i.test(t.normalize('NFKC')))
    const prior=byId.get(id)
    if(prior){
      prior.shop.adultOnly ||= adultOnly
      if(prior.shop.adultOnly){delete prior.shop.discord;delete prior.shop.group}
      if(prior.status.state!==s.state) prior.status.state='unknown'
      if(prior.status.occupants!==s.occupants) prior.status.occupants=null
      continue
    }
    const worlds=[...new Set(list(row.locations).filter(dict).map(t=>shopText(t.location_name,120)).filter(Boolean))].slice(0,4)
    const location=worlds[0]||''
    const description=String(info.description_mode).toLowerCase()==='custom'?shopText(info.custom_description,480):''
    const {once,...schedule}=expand(row.schedules,now)
    const shop:Shop={id,name,slug:safeText(info.slug,96),description,location,adultOnly,
      tags:[...new Set(tags)].sort().slice(0,12),...schedule,logo:null,banner:null}
    if(!adultOnly){
      const discord=discordInvite(info.discord_invite),group=groupId(info.group_id)
      if(discord)shop.discord=discord
      if(group)shop.group=group
    }
    if(worlds.length>1)shop.worlds=worlds
    const descriptionWrap=thaiBreaks(description)
    if(descriptionWrap)shop.descriptionWrap=descriptionWrap
    byId.set(id,{shop,once,status:s,images:{logo:image(info.shop_logo_url),banner:image(info.shop_promote_url)}})
  }
  for(const id of excluded)byId.delete(id)
  check(byId.size>0 && byId.size>=previousCount/2,'CATALOG_SUSPICIOUS_DROP')
  return [...byId.values()].sort((a,b)=>a.shop.id.localeCompare(b.shop.id,'en'))
}

// Older published entries have nine fields. Validate both shapes before restoring.
export function parseNews(input:unknown):News[]{
  check(Array.isArray(input)&&input.length<=50,'NEWS_COUNT')
  const used=new Set<string>()
  function text(value:unknown,max:number){
    check(typeof value==='string'&&value.length>0&&safeText(value,max)===value,'NEWS_TEXT')
    return value
  }
  function time(value:unknown){
    check(typeof value==='number'&&Number.isSafeInteger(value)&&
      (value===0||value>=1_600_000_000&&value<4_102_444_800),'NEWS_TIME')
    return value
  }
  return input.map((r:unknown)=>{
    check(dict(r)&&[9,14].includes(Object.keys(r).length),'NEWS_SHAPE')
    const {id,shopId,kind}=r
    check(typeof id==='string'&&/^[a-z0-9_-]{1,64}$/.test(id)&&!used.has(id),'NEWS_ID')
    used.add(id)
    check(shopId===''||idOf(shopId)===shopId,'NEWS_SHOP')
    check(kind==='news'||kind==='event','NEWS_KIND')
    const start=time(r.start),end=time(r.end)
    check((!end||end>start)&&(kind==='news'||start>0&&end>0),'NEWS_RANGE')
    const entry:News={id,shopId,kind,titleTh:text(r.titleTh,96),titleEn:text(r.titleEn,96),
      bodyTh:text(r.bodyTh,360),bodyEn:text(r.bodyEn,360),start,end}
    if(Object.keys(r).length===14){
      check(typeof r.isPinned==='boolean'&&(r.image===null||dict(r.image)),'NEWS_META')
      entry.publishedAt=time(r.publishedAt)
      entry.isPinned=r.isPinned
      entry.image=r.image as Tile|null
      check(typeof r.category==='string'&&['announcement','collab','promotion','event','news'].includes(r.category),'NEWS_CATEGORY')
      entry.category=r.category
      entry.shopName=r.shopName===''?'':text(r.shopName,96)
    }
    return entry
  })
}
export function visibleNews(news:News[],ids:Set<string>,now:number){
  return news.filter(n=>(!n.shopId||ids.has(n.shopId))&&(!n.end||now<n.end)&&
    (n.kind==='event'||n.start<=now))
}

export function newsFor(sources:Source[],entries:News[],now:number){
  const news=visibleNews(entries,new Set(sources.map(src=>src.shop.id)),now)
  const specials:News[]=[]
  for(const {shop,once} of sources){
    const title=safeText(shop.name,96)
    if(!title)continue
    for(const [start,end] of once){
      const id='once-'+shop.id+'-'+start+'-'+end
      if(end<=now||news.some(n=>n.id===id||n.kind==='event'&&n.shopId===shop.id&&n.start===start))continue
      specials.push({id,shopId:shop.id,kind:'event',
        titleTh:title,titleEn:title,bodyTh:'รอบเปิดพิเศษตามตารางร้าน',bodyEn:'One-time opening on the shop schedule.',start,end})
    }
  }
  return news.concat(specials.sort((a,b)=>a.start-b.start||a.end-b.end)).slice(0,50)
}

function stamp(v:unknown, now:number) {
  if(typeof v!=='number'||!Number.isSafeInteger(v))return 0
  const n=v>=1e12?Math.floor(v/1000):v
  return n>=1_600_000_000 && n<=now+60 ? n:0
}
export function mergeLive(sources:Source[], live:unknown, now:number){
  check(dict(live)&&dict(live.open_shops),'LIVE_SHAPE')
  const asOf=stamp(live.updated_at,now)
  check(asOf,'LIVE_TIME')
  const open=new Map<string,Status>()
  for(const [id,row] of Object.entries(live.open_shops)){
    check(dict(row)&&idOf(row.shop_id)===id&&row.is_open===true,'LIVE_ID')
    const entryTime=stamp(row.updated_at, now)
    const observed=Math.min(entryTime,asOf,now)
    if(observed>0 && now-observed<=900)open.set(id,status(row,observed,'live'))
  }
  for(const src of sources){
    const next=open.get(src.shop.id)
    if(!next)continue
    if(src.status.state==='closed'&&next.checkedAt<src.status.checkedAt){
      src.status={...src.status,state:'unknown',occupants:null}
    }else src.status=next
  }
}
// Use only a validated previous live response, never treat absence from the live set as closure.
export function reuseLive(sources:Source[], previous:StatusFile|undefined, now:number) {
  check(previous,'LIVE_304_WITHOUT_CACHE')
  for(const src of sources){
    const old=previous.items[src.shop.id]
    if(old?.source==='live'&&old.state==='open'&&old.checkedAt<=now&&now-old.checkedAt<=900){
      if(src.status.state==='closed')src.status={...src.status,state:'unknown',occupants:null}
      else src.status={...old}
    }
  }
}
