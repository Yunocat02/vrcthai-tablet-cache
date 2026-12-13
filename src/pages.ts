import {appendFile,writeFile} from 'node:fs/promises'
import {readBundle,stage} from './bundle.ts'
import {check} from './catalog.ts'
import {checkImage,https} from './network.ts'
import {run} from './sync.ts'
import {guardStore} from './guard.ts'

const SOURCE='https://api.vrcthai.com/shops'
// Written for the workflow's Gist step. Outside .live-site, so it is never deployed to Pages.
export const STATUS_FILE='.status-gist.json'
// Minutes between Pages deployments when only live status changed. 0 (the default) deploys
// every run, which tablets built before the Gist lane need to stay fresh.
// At most 60: tablets mark shops and news stale when catalogCheckedAt is 2 hours old.
export function refreshSeconds(raw:string|undefined){
  const minutes=raw===undefined||raw.trim()===''?0:Number(raw)
  check(Number.isInteger(minutes)&&minutes>=0&&minutes<=60,'PAGES_REFRESH_INVALID')
  return minutes===0?undefined:minutes*60
}
export async function sync(){
  const e=process.env
  check(e.GITHUB_ACTIONS==='true'&&e.GITHUB_REPOSITORY==='Yunocat02/vrcthai-tablet-cache'&&
    e.GITHUB_REF==='refs/heads/main'&&e.VRCTHAI_APPROVED==='yes'&&e.GITHUB_OUTPUT,'DEPLOY_DISABLED')
  const hosts=(e.IMAGE_HOSTS||'').split(',').map(h=>h.trim().toLowerCase()).filter(Boolean)
  check(hosts.length,'IMAGE_HOSTS_REQUIRED')
  const pages='https://yunocat02.github.io/vrcthai-tablet-cache/'
  const pagesRefresh=refreshSeconds(e.PAGES_REFRESH_MINUTES)
  const guard=guardStore()
  const saved=await guard.read()
  const wait=(saved.lastStart+300)*1000-Date.now()
  // Small differences in runner start time should not waste the whole interval.
  // Never sleep through a rate limit. run() re-reads the lock before any API call.
  if(!saved.busy&&saved.blockedUntil*1000<=Date.now()&&wait>0&&wait<=45_000)
    await new Promise(resolve=>setTimeout(resolve,wait+100))
  const result=await run({
    async news(){
      const response=await https(new URL('https://api.vrcthai.com/vrchat/news'))
      check(response.status===200,'NEWS_HTTP')
      return JSON.parse(response.body.toString('utf8'))
    },
    now:()=>Math.floor(Date.now()/1000),
    ...guard,
    async restore(expectedHash){
      return readBundle(async name=>(await https(new URL(name,pages),{max:8*1024*1024})).body,expectedHash)
    },
    async page(offset){
      const data=await https(new URL(SOURCE+'?limit=50&offset='+offset))
      return JSON.parse(data.body.toString('utf8'))
    },
    async live(etag){
      const response=await https(new URL(SOURCE+'/live-status'),{headers:etag?{'If-None-Match':etag}:{}})
      return {status:response.status,etag:response.etag,data:response.status===200?JSON.parse(response.body.toString('utf8')):null}
    },
    async image(url,modified){
      const source=checkImage(url,hosts)
      await new Promise(resolve=>setTimeout(resolve,450))
      return https(source,{max:6*1024*1024,headers:modified?{'If-Modified-Since':modified}:{}})
    },
    stage:bundle=>stage(bundle,'live'),
    pagesRefresh,
    warn:(code,text)=>console.log('::warning title='+code+'::'+text)
  })
  const {status,...summary}=result
  if(status)await writeFile(STATUS_FILE,JSON.stringify(status))
  await appendFile(e.GITHUB_OUTPUT,'ready='+String(result.ready)+'\nstatus='+String(!!status)+'\n')
  console.log(JSON.stringify({...summary,gist:!!status}))
}
