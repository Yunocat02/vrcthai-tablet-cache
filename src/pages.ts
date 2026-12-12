import {appendFile,readFile} from 'node:fs/promises'
import {readBundle,stage} from './bundle.ts'
import {check} from './catalog.ts'
import {checkImage,https} from './network.ts'
import {run} from './sync.ts'
import {guardStore} from './guard.ts'

const SOURCE='https://api.vrcthai.com/shops'
export async function sync(){
  const e=process.env
  check(e.GITHUB_ACTIONS==='true'&&e.GITHUB_REPOSITORY==='Yunocat02/vrcthai-tablet-cache'&&
    e.GITHUB_REF==='refs/heads/main'&&e.VRCTHAI_APPROVED==='yes'&&e.GITHUB_OUTPUT,'DEPLOY_DISABLED')
  const hosts=(e.IMAGE_HOSTS||'').split(',').map(h=>h.trim().toLowerCase()).filter(Boolean)
  check(hosts.length,'IMAGE_HOSTS_REQUIRED')
  const pages='https://yunocat02.github.io/vrcthai-tablet-cache/'
  const result=await run({
    news:JSON.parse(await readFile('content/news.json','utf8')),
    now:()=>Math.floor(Date.now()/1000),
    ...guardStore(),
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
    stage:bundle=>stage(bundle,'live')
  })
  await appendFile(e.GITHUB_OUTPUT,'ready='+String(result.ready)+'\n')
  console.log(JSON.stringify(result))
}
