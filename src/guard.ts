import {execFileSync} from 'node:child_process'
import {check} from './catalog.ts'
import {validGuard,type Guard} from './sync.ts'

// This single-purpose ref always points to an empty tree. Never put shop data or secrets here.
const ref='refs/heads/vrcth-sync-state'
const label='VRCTH scheduler metadata v1'
export function guardStore(cwd=process.cwd(),pause=3000){
  const once=(args:string[],input:string)=>execFileSync('git',args,{
    cwd,encoding:'utf8',input,stdio:['pipe','pipe','pipe'],timeout:30_000
  }).trim()
  // Commands that talk to GitHub get one more try after a short pause. A failure never shows
  // git's own output, which can include remote details.
  const git=(args:string[],input='')=>{
    try{return once(args,input)}
    catch{
      if(!['fetch','push','ls-remote'].includes(args[0]))throw new Error('GUARD_GIT_FAILED')
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,pause)
      try{return once(args,input)}catch{throw new Error('GUARD_GIT_FAILED')}
    }
  }
  let current=''
  const tree=git(['mktree'])
  const record=(g:Guard)=>JSON.stringify({lastStart:g.lastStart,blockedUntil:g.blockedUntil,
    strikes:g.strikes,busy:g.busy,manifestHash:g.manifestHash,etag:g.etag,previousHash:g.previousHash})
  function readFrom(source:string,header:string){
    git(['fetch','--quiet','--no-tags','origin',source])
    const sha=git(['rev-parse','FETCH_HEAD'])
    const message=git(['log','-1','--format=%B',sha])
    check(git(['rev-parse',sha+'^{tree}'])===tree&&
      !git(['log','-1','--format=%P',sha])&&message.startsWith(header+'\n\n'),'GUARD_REF_UNEXPECTED')
    const value:Guard=JSON.parse(message.slice(header.length))
    check(message===header+'\n\n'+record(value),'GUARD_REF_UNEXPECTED')
    // A busy record is still readable. canStart decides whether its reservation expired.
    validGuard(value)
    return {sha,value}
  }
  const commit=(g:Guard)=>git(['-c','user.name=github-actions[bot]','-c',
    'user.email=41898282+github-actions[bot]@users.noreply.github.com',
    'commit-tree',tree,'-m',label,'-m',record(g)])
  return {
    prepareMigration(branch:string,header:string){
      check(/^[a-z0-9-]+-sync-state$/.test(branch)&&'refs/heads/'+branch!==ref&&
        /^[A-Za-z0-9-]+ scheduler metadata v1$/.test(header),'GUARD_SOURCE_INVALID')
      check(!git(['ls-remote','--heads','origin',ref]),'GUARD_TARGET_EXISTS')
      const {sha,value}=readFrom('refs/heads/'+branch,header)
      check(value.manifestHash,'MISSING_PUBLISHED_CACHE')
      return {source:sha,target:commit(value)}
    },
    async read():Promise<Guard> {
      const {sha,value}=readFrom(ref,label)
      current=sha
      return value
    },
    async save(g:Guard){
      check(current,'GUARD_READ_REQUIRED')
      validGuard(g)
      const next=commit(g)
      // Compare-and-swap only the dedicated empty ref. Do not overwrite a newer reservation.
      try{git(['push','--quiet','--force-with-lease='+ref+':'+current,'origin',next+':'+ref])}
      catch(error){
        // The first push may have landed with its reply lost; the retry then sees a moved ref.
        if(git(['ls-remote','origin',ref]).split('\t')[0]!==next)throw error
      }
      current=next
    }
  }
}
