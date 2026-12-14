import {lookup} from 'node:dns'
import {request} from 'node:https'
import {isIP} from 'node:net'
import ipaddr from 'ipaddr.js'
import {check} from './catalog.ts'
import {RateLimit} from './atlas.ts'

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
type Options={headers?:Record<string,string>,body?:string,max?:number,timeout?:number}
// api.vrcthai.com answers in about 2 s but can take 10-15 s more to send a 70 KB page.
// The limit covers the whole download, so it must allow for that slow body.
export const TIMEOUT_MS=60_000
// Give timeouts and socket errors a short code so the log says what went wrong.
export function networkError(error:unknown){
  const e=error as {name?:unknown,code?:unknown}|null
  if(e&&(e.name==='AbortError'||e.name==='TimeoutError'))return new Error('UPSTREAM_TIMEOUT')
  if(e&&typeof e.code==='string'&&/^E[A-Z]{2,30}$/.test(e.code))return new Error('NETWORK_'+e.code)
  return error
}
export function https(url:URL,opt:Options={}){
  const max=opt.max??4*1024*1024
  return new Promise<{status:number,body:Buffer,etag?:string,modified?:string}>((resolve,fail)=>{
    const reject=(error:unknown)=>fail(networkError(error))
    const req=request(url,{
      method:opt.body?'PATCH':'GET',agent:false,family:4,signal:AbortSignal.timeout(opt.timeout??TIMEOUT_MS),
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
      res.on('data',(chunk:Buffer)=>{
        n+=chunk.length
        if(n>max){reject(new Error('SIZE_LIMIT'));res.destroy();return}
        chunks.push(chunk)
      })
      res.on('end',()=>resolve({status,body:Buffer.concat(chunks),etag:res.headers.etag,modified:res.headers['last-modified']}))
    })
    req.on('error',reject)
    req.end(opt.body)
  })
}
