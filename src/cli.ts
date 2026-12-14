import {readFile} from 'node:fs/promises'
import {readBundle,stage,validate,files} from './bundle.ts'
import {fixture} from './fixture.ts'
import {sync} from './pages.ts'

async function main(){
  const command=process.argv[2]||'fixture'
  if(command==='sync')return sync()
  if(!['fixture','dry-run','validate'].includes(command))throw new Error('UNKNOWN_COMMAND')
  const bundle=command==='validate'?await readBundle(n=>readFile('out/'+n)):await fixture()
  await validate(bundle)
  if(command==='fixture')await stage(bundle,'fixture')
  const bytes=[...files(bundle).values()].reduce((sum,buf)=>sum+buf.length,0)
  console.log({offline:true,command,shops:bundle.catalog.shops.length,atlases:bundle.atlas.pages.size,bytes})
}
main().catch(error=>{
  const code=error instanceof Error&&/^[A-Z0-9_]{1,64}$/.test(error.message)?error.message:
    error instanceof SyntaxError?'UPSTREAM_JSON':'CACHE_FAILED'
  console.error(code)
  process.exitCode=1
})
