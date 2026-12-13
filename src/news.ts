import {check,dict,hash,idOf,safeText,type News} from './catalog.ts'

export type Feed={items:News[],urls:Map<string,string>}
function timestamp(v:unknown){
  let n=0
  if(typeof v==='number'&&Number.isSafeInteger(v))n=v>=1e12?Math.floor(v/1000):v
  if(typeof v==='string'&&/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/i.test(v)){
    const date=Date.parse(v.slice(0,10)+'T00:00:00Z')
    if(Number.isFinite(date)&&new Date(date).toISOString().slice(0,10)===v.slice(0,10))
      n=Math.floor(Date.parse(v)/1000)
  }
  return n>=1_600_000_000&&n<4_102_444_800?n:0
}
function copy(v:unknown,max:number){
  if(typeof v!=='string')return ''
  const clean=safeText(v.replace(/(?:discord(?:app)?\.com\/|(?:usr|grp|wrld)_[\w-]+)\S*/gi,''),max+1)
  const value=clean.length>max?clean.slice(0,max-1).toWellFormed().trimEnd()+'…':clean
  return safeText(value,max).trim()
}
export function normalizeNews(raw:unknown,ids:Set<string>,now:number):Feed{
  check(Array.isArray(raw)&&raw.length<=2000,'NEWS_SHAPE')
  const byId=new Map<string,{entry:News,url:string}>()
  let valid=0
  for(const row of raw){
    if(!dict(row))continue
    const upstream=typeof row.id==='string'?row.id.trim():idOf(row.id)
    if(!upstream||upstream.length>256)continue
    // Group and community posts may have no matching directory entry. Keep the
    // publication, but only expose a shop link when it can actually be opened.
    const linked=idOf(row.shop_id),shopId=ids.has(linked)?linked:''
    const shopName=copy(row.shop_name,96)
    const title=copy(row.title,96),localized=copy(row.title_th,96)
    if(!title&&!localized)continue
    const label=typeof row.category==='string'?row.category.trim().toLowerCase():''
    const category=label==='events'?'event':label==='collaboration'?'collab':
      label==='promo'?'promotion':['announcement','collab','promotion','event'].includes(label)?label:'news'
    const date=timestamp(row.date),until=timestamp(row.end_date)
    // Many public event posts only carry the publication time. Do not synthesize
    // a countdown or closing time for them.
    const scheduled=category==='event'&&date>0&&until>date
    const publishedAt=timestamp(row.created_at)||(!scheduled?date:0)
    const start=scheduled?date:0,end=scheduled?until:0
    if(!scheduled&&!publishedAt)continue
    valid++
    if(publishedAt>now||until>0&&until<=now)continue
    const body=copy(row.description,360),translated=copy(row.description_th,360)
    const id='vrc-'+hash(upstream).slice(0,32)
    const entry:News={id,shopId,kind:scheduled?'event':'news',
      titleTh:localized||title,titleEn:title||localized,
      bodyTh:translated||body||localized||title,bodyEn:body||translated||title||localized,
      start,end,publishedAt,isPinned:row.is_pinned===true,image:null,category,shopName}
    const url=typeof row.image_url==='string'&&row.image_url.length<=2048?row.image_url:''
    const old=byId.get(id)?.entry
    if(!old||publishedAt>(old.publishedAt??0)||publishedAt===old.publishedAt&&entry.isPinned)
      byId.set(id,{entry,url})
  }
  check(!raw.length||valid>0,'NEWS_SHAPE')
  const sorted=[...byId.values()].sort(({entry:a},{entry:b})=>
    Number(b.isPinned)-Number(a.isPinned)||(b.publishedAt??0)-(a.publishedAt??0)||
    a.start-b.start||a.id.localeCompare(b.id,'en')).slice(0,50)
  return {items:sorted.map(v=>v.entry),urls:new Map(sorted.filter(v=>v.url).map(v=>[v.entry.id,v.url]))}
}
