import {lookup} from 'node:dns'
import {request} from 'node:https'
import {isIP} from 'node:net'
import ipaddr from 'ipaddr.js'
import {check} from './catalog.ts'
import {RateLimit,isTransient} from './atlas.ts'
export {unsent} from './atlas.ts'

export function checkImage(url:string,hosts:string[]){
  const u=new URL(url)
  check(u.protocol==='https:'&&!u.port&&!u.username&&!u.password&&!u.hash&&!isIP(u.hostname)&&
    /^[a-z0-9.-]+\.[a-z]{2,}$/i.test(u.hostname)&&hosts.includes(u.hostname)&&
    !['api.vrcthai.com','api.github.com','localhost'].includes(u.hostname),'IMAGE_HOST_REJECTED')
  return u
}
export function publicIp(ip:string){
  return ipaddr.process(ip).range()==='unicast'
}
export type Options={headers?:Record<string,string>,max?:number,timeout?:number,idle?:number,connect?:number}
// api.vrcthai.com answers in about 2 s but can take 10-15 s more to send a 70 KB page.
// The total limit covers the whole download, so it must allow for that slow body.
// The idle limit still drops a connection that stops sending anything.
export const TIMEOUT_MS=60_000, IDLE_MS=20_000, CONNECT_MS=15_000
// Give timeouts and socket errors a short code so the log says what went wrong.
export function networkError(error:unknown){
  const e=error as {name?:unknown,code?:unknown}|null
  if(e&&(e.name==='AbortError'||e.name==='TimeoutError'))return new Error('UPSTREAM_TIMEOUT')
  // A certificate or TLS failure will not pass on its own. Keep it apart from transient errors.
  if(e&&typeof e.code==='string'&&/CERT|TLS|SSL/.test(e.code))return new Error('TLS_FAILED')
  if(e&&typeof e.code==='string'&&/^E(?!RR_)[A-Z_]{2,30}$/.test(e.code))return new Error('NETWORK_'+e.code)
  return error
}
// Read-only by design: every request is a GET without a body.
export function https(url:URL,opt:Options={}){
  const max=opt.max??4*1024*1024
  return new Promise<{status:number,body:Buffer,etag?:string,modified?:string}>((resolve,fail)=>{
    let idle=false,connected=false,connectTimer:NodeJS.Timeout|undefined
    const done=()=>clearTimeout(connectTimer)
    const reject=(error:unknown)=>{
      done()
      const e=idle?new Error('UPSTREAM_TIMEOUT'):networkError(error)
      // Before the TLS handshake finished, nothing was sent: say so, so it can be retried safely.
      fail(!connected&&e instanceof Error&&e.message==='UPSTREAM_TIMEOUT'?new Error('NETWORK_CONNECT_TIMEOUT'):e)
    }
    const req=request(url,{
      method:'GET',agent:false,family:4,signal:AbortSignal.timeout(opt.timeout??TIMEOUT_MS),
      headers:{'User-Agent':'Yunocat-VRC-Thai-Tablet/1',...opt.headers},
      // Resolve once and use this same address for the connection, without redirects.
      lookup(host,_options,callback){
        lookup(host,{family:4},(error,address,family)=>{
          if(error)return callback(error,'',4)
          if(!publicIp(address))return callback(new Error('ADDRESS_REJECTED'),'',4)
          callback(null,address,family)
        })
      }
    },res=>{
      const status=res.statusCode??0
      if(status===429){reject(new RateLimit(res.headers['retry-after']));res.destroy();return}
      if(![200,204,304].includes(status)){reject(new Error('HTTP_'+status));res.destroy();return}
      const chunks:Buffer[]=[]
      let n=0
      res.on('error',reject)
      // A body cut off mid-way must never pass as complete.
      res.on('close',()=>{if(!res.complete)reject(new Error('NETWORK_ABORTED'))})
      res.on('data',(chunk:Buffer)=>{
        n+=chunk.length
        if(n>max){reject(new Error('SIZE_LIMIT'));res.destroy();return}
        chunks.push(chunk)
      })
      res.on('end',()=>{done();resolve({status,body:Buffer.concat(chunks),etag:res.headers.etag,modified:res.headers['last-modified']})})
    })
    // Time the connection and TLS handshake on their own. Until the handshake finishes nothing
    // was sent, so the request may be retried without counting as a second fetch.
    connectTimer=setTimeout(()=>req.destroy(new Error('NETWORK_CONNECT_TIMEOUT')),opt.connect??CONNECT_MS)
    req.on('socket',socket=>socket.once('secureConnect',()=>{connected=true;done()}))
    // Socket inactivity, before or during the response.
    req.setTimeout(opt.idle??IDLE_MS,()=>{idle=true;req.destroy(new Error('UPSTREAM_TIMEOUT'))})
    req.on('error',reject)
    req.end()
  })
}
// One more try after a pause, only for failures that may pass on their own (`when`).
// Never after a rate limit or a bad answer: those would fail the same way again.
export async function retry<T>(work:()=>Promise<T>,pause=5000,when:(error:unknown)=>boolean=isTransient):Promise<T>{
  try{return await work()}
  catch(error){
    if(!when(error))throw error
    await new Promise(resolve=>setTimeout(resolve,pause))
    return work()
  }
}
