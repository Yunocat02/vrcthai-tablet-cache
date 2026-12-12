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
type Options={headers?:Record<string,string>,body?:string,max?:number}
export function https(url:URL,opt:Options={}){
  const max=opt.max??4*1024*1024
  return new Promise<{status:number,body:Buffer,etag?:string,modified?:string}>((resolve,reject)=>{
    const req=request(url,{
      method:opt.body?'PATCH':'GET',agent:false,family:4,signal:AbortSignal.timeout(12_000),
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
