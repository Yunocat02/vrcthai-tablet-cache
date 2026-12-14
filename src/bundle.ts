import { mkdir, readFile, readdir, rename, rmdir, unlink, writeFile } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import sharp from 'sharp'
import {check,groupPattern,hash,idOf,invitePattern,kinds,newsFor,parseNews,visibleNews,type Catalog,type News,type Source,type StatusFile} from './catalog.ts'
import {keyFor,tile,newsTile,pageName,perPage,caps,type Atlas,type Sheet} from './atlas.ts'

export type Manifest={
  schemaVersion:1,catalogVersion:string,statusVersion:string,catalogCheckedAt:number,
  statusCheckedAt:number,newsCheckedAt?:number,atlases:Sheet[],layoutHash:string
}
export type Bundle={manifest:Manifest,catalog:Catalog,status:StatusFile,atlas:Atlas}

export function createBundle(sources:Source[],atlas:Atlas,catalogCheckedAt:number,statusCheckedAt:number,entries:News[]=[],newsCheckedAt=0):Bundle {
  const shops=sources.map(src=>src.shop)
  const news=newsFor(sources,entries,catalogCheckedAt)
  const items=Object.fromEntries(sources.map(src=>[src.shop.id,src.status]))
  const catalogVersion=hash({shops,news}),statusVersion=hash({catalogVersion,items})
  return {
    manifest:{schemaVersion:1,catalogVersion,statusVersion,catalogCheckedAt,statusCheckedAt,newsCheckedAt,
      atlases:atlas.sheets,layoutHash:hash(atlas.indexes)},
    catalog:{schemaVersion:1,catalogVersion,shops,news},
    status:{schemaVersion:1,catalogVersion,statusVersion,items},
    atlas
  }
}
const stamp=(v:number)=>Number.isSafeInteger(v)&&v>0
const str=(v:string,max:number)=>typeof v==='string'&&v.length<=max&&!/[<>\p{Cc}\p{Cf}]/u.test(v)
export async function validate(bundle:Bundle) {
  const {manifest:m,catalog:c,status:s,atlas:a}=bundle
  check([m,c,s].every(f=>f.schemaVersion===1),'SCHEMA')
  check(stamp(m.catalogCheckedAt)&&stamp(m.statusCheckedAt),'TIMESTAMP')
  check(m.newsCheckedAt===undefined||m.newsCheckedAt===0||stamp(m.newsCheckedAt),'NEWS_TIMESTAMP')
  check([m,c,s].every(doc=>JSON.stringify(doc).length<=2_000_000),'CLIENT_JSON_LIMIT')
  // Restore the previous v1 feed once, preserving every reserved UV and timer.
  const legacy=c.news===undefined
  check(hash(legacy?c.shops:{shops:c.shops,news:c.news})===m.catalogVersion&&c.catalogVersion===m.catalogVersion&&
    s.catalogVersion===m.catalogVersion,'CATALOG_VERSION')
  check(s.statusVersion===m.statusVersion&&hash({catalogVersion:m.catalogVersion,items:s.items})===m.statusVersion,'STATUS_VERSION')
  check(hash(a.indexes)===m.layoutHash&&hash(a.sheets)===hash(m.atlases),'LAYOUT_VERSION')
  const ids=new Set<string>(), owners=new Set<string>()
  check(Array.isArray(c.shops)&&c.shops.length>0&&c.shops.length<=2500&&c.shops.length===Object.keys(s.items).length,'COUNT')
  for(const r of c.shops){
    check(idOf(r.id)===r.id&&r.id&&!ids.has(r.id),'SHOP_ID')
    ids.add(r.id);owners.add(keyFor(r.id))
    check(str(r.name,96)&&r.name&&str(r.slug,96)&&str(r.description,480)&&str(r.location,120),'SHOP_TEXT')
    check(Array.isArray(r.tags)&&r.tags.length<=12&&r.tags.every(t=>str(t,32)),'TAGS')
    check(legacy||typeof r.adultOnly==='boolean','AGE_FLAG')
    // Optional community fields. Absent in feeds published before they existed.
    check(r.discord===undefined||!r.adultOnly&&typeof r.discord==='string'&&invitePattern.test(r.discord),'SHOP_DISCORD')
    check(r.group===undefined||!r.adultOnly&&typeof r.group==='string'&&groupPattern.test(r.group),'SHOP_GROUP')
    check(r.worlds===undefined||Array.isArray(r.worlds)&&r.worlds.length>=2&&r.worlds.length<=4&&
      r.worlds.every(w=>str(w,120)&&w!=='')&&new Set(r.worlds).size===r.worlds.length&&r.worlds[0]===r.location,'SHOP_WORLDS')
    check(r.descriptionWrap===undefined||typeof r.descriptionWrap==='string'&&r.descriptionWrap.length<=960&&
      r.descriptionWrap!==r.description&&r.descriptionWrap.replace(/\u200B/g,'')===r.description,'SHOP_WRAP')
    check(Array.isArray(r.windows)&&r.windows.length<=128&&r.windows.every(w=>Array.isArray(w)&&w.length===2&&w.every(stamp)&&w[1]>w[0]&&w[1]-w[0]<86400),'WINDOW')
    const state=s.items[r.id]
    check(state&&['open','closed','unknown'].includes(state.state)&&stamp(state.checkedAt)&&
      ['live','catalog'].includes(state.source)&&(state.occupants===null||
      Number.isSafeInteger(state.occupants)&&state.occupants>=0&&state.occupants<=1_000_000),'STATUS_ITEM')
    for(const k of kinds){
      const ref=r[k], owner=a.indexes[k].entries[keyFor(r.id)]
      check(owner?.present?hash(ref)===hash(tile(k,owner.slot)):ref===null,'UV_OR_OWNER')
    }
  }
  if(!legacy)check(hash(visibleNews(parseNews(c.news),ids,m.catalogCheckedAt))===hash(c.news),'NEWS_VISIBILITY')
  let total=0
  for(const k of kinds){
    const idx=a.indexes[k],slots=new Set<number>()
    check(Number.isInteger(idx.next)&&idx.next>=0&&idx.next<=caps[k],'NEXT_SLOT')
    for(const [owner,item] of Object.entries(idx.entries)){
      check(owners.has(owner)&&Number.isInteger(item.slot)&&item.slot>=0&&item.slot<idx.next&&!slots.has(item.slot),'SLOT')
      check(/^[a-f\d]{64}$/.test(item.urlHash)&&stamp(item.checkedAt)&&typeof item.present==='boolean','IMAGE_INDEX')
      slots.add(item.slot)
    }
    for(let i=0;i<Math.ceil(idx.next/perPage[k]);i++){
      total++
      const bytes=a.pages.get(pageName(k,i)),sheet=m.atlases.find(p=>p.kind===k&&p.page===i)
      check(bytes&&bytes.length<32*1024*1024&&sheet?.revision===hash(bytes)&&sheet.layoutVersion==='fixed-v1','SHEET_HASH')
      const meta=await sharp(bytes,{limitInputPixels:1024*1024}).metadata()
      check(meta.width===1024&&meta.height===1024&&meta.format==='png'&&meta.channels===4,'SHEET_FORMAT')
    }
  }
  const news=a.indexes.news
  if(news){
    check((news.bank===0||news.bank===1)&&Number.isSafeInteger(news.reuseAt)&&news.reuseAt>=0&&
      Number.isSafeInteger(news.next)&&news.next>=0&&news.next<=perPage.banner,'NEWS_INDEX')
    const active=new Set((c.news??[]).map(n=>keyFor(n.id))),slots=new Set<number>()
    for(const [owner,e] of Object.entries(news.entries)){
      check(active.has(owner)&&Number.isInteger(e.slot)&&e.slot>=0&&e.slot<news.next&&!slots.has(e.slot),'NEWS_SLOT')
      check(/^[a-f\d]{64}$/.test(e.urlHash)&&stamp(e.checkedAt)&&typeof e.present==='boolean','NEWS_OWNER')
      slots.add(e.slot)
    }
    if(news.next){
      total++
      const bytes=a.pages.get(pageName('news',news.bank)),sheet=m.atlases.find(p=>p.kind==='news'&&p.page===news.bank)
      check(bytes&&bytes.length<8*1024*1024&&sheet?.revision===hash(bytes)&&sheet.layoutVersion==='fixed-v1','NEWS_SHEET_HASH')
      const meta=await sharp(bytes,{limitInputPixels:1024*1024}).metadata()
      check(meta.width===1024&&meta.height===1024&&meta.format==='png'&&meta.channels===4,'NEWS_SHEET_FORMAT')
    }
  }
  for(const n of c.news??[]){
    const owner=news?.entries[keyFor(n.id)]
    check(news&&owner?.present?n.image&&hash(n.image)===hash(newsTile(owner.slot,news.bank)):n.image==null,'NEWS_UV')
  }
  check(total===m.atlases.length&&total===a.pages.size,'SHEET_COUNT')
}
export function files(bundle:Bundle){
  const map=new Map(bundle.atlas.pages)
  for(const [name,data] of Object.entries({
    'manifest.json':bundle.manifest,'shops.json':bundle.catalog,'status.json':bundle.status,'layout.json':bundle.atlas.indexes
  })) map.set(name,Buffer.from(JSON.stringify(data)))
  return map
}
export async function readBundle(read:(name:string)=>Promise<Buffer>,expectedHash?:string){
  const json=async (name:string)=>JSON.parse((await read(name)).toString('utf8'))
  const manifest:Manifest=await json('manifest.json')
  if(expectedHash)check(hash(manifest)===expectedHash,'STALE_DEPLOYMENT')
  const catalog:Catalog=await json('shops.json'),status:StatusFile=await json('status.json')
  const atlas:Atlas={sheets:manifest.atlases,indexes:await json('layout.json'),pages:new Map()}
  const maxSheets=kinds.reduce((sum,k)=>sum+Math.ceil(caps[k]/perPage[k]),1)
  check(Array.isArray(manifest.atlases)&&manifest.atlases.length<=maxSheets,'ATLAS_COUNT')
  for(const item of manifest.atlases){
    check(Number.isInteger(item.page)&&item.page>=0&&(item.kind==='news'?item.page<=1:
      kinds.includes(item.kind)&&item.page<caps[item.kind]/perPage[item.kind]),'PAGE')
    const name=pageName(item.kind,item.page)
    atlas.pages.set(name,await read(name))
  }
  const result={manifest,catalog,status,atlas}
  await validate(result)
  return result
}
export async function stage(bundle:Bundle,mode:'fixture'|'live'){
  await validate(bundle)
  const path='.staging-'+mode+'-'+process.pid,target=mode==='fixture'?'out':'.live-site'
  await mkdir(path)
  for(const [name,bytes] of files(bundle)){
    await mkdir(dirname(join(path,name)),{recursive:true})
    await writeFile(join(path,name),bytes,{flag:'wx'})
  }
  await readBundle(n=>readFile(join(path,n)),hash(bundle.manifest))
  // Only replace a previous output produced by this tool. Never erase an arbitrary directory.
  const backup='.staging-backup-'+process.pid
  let old:string[]|undefined
  try{
    const previous=await readBundle(n=>readFile(join(target,n)))
    const keys=[...files(previous).keys()]
    for(const entry of await readdir(target,{recursive:true,withFileTypes:true})){
      const rel=(entry.parentPath===target?'':'atlas/')+entry.name
      check(!entry.isSymbolicLink()&&(entry.isDirectory()?rel==='atlas':keys.includes(rel)),'UNEXPECTED_OUTPUT')
    }
    await rename(target,backup);old=keys
  }catch(e){ if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e }
  try{await rename(path,target)}
  catch(e){if(old)await rename(backup,target);throw e}
  if(old){
    for(const key of old)await unlink(join(backup,key))
    if(old.some(k=>k.startsWith('atlas/')))await rmdir(join(backup,'atlas'))
    await rmdir(backup)
  }
}
