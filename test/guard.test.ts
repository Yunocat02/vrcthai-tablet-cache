import {test} from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {mkdtempSync} from 'node:fs'
import {rm} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {guardStore} from '../src/guard.ts'
import {initial} from '../src/sync.ts'

// Git marks its object files read-only. The async rm() also removes those on Windows; rmSync does not.
const remove=(dir:string)=>rm(dir,{recursive:true,force:true})

test('guard reserves before use and rejects stale writers, busy readers and unrelated refs',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'vrcth-guard-test-'))
  const git=(...args:string[])=>execFileSync('git',args,{cwd:dir,encoding:'utf8',input:'',stdio:'pipe'}).trim()
  try{
    git('init','--quiet','-b','main')
    git('init','--bare','--quiet','origin.git')
    git('remote','add','origin',join(dir,'origin.git'))
    const ref='refs/heads/vrcth-sync-state'
    const commit=(msg:string)=>git('-c','user.name=test','-c','user.email=test@example.invalid','commit-tree',git('mktree'),'-m',msg)
    const prior={...initial,lastStart:1700000000,blockedUntil:1700000300,strikes:1,
      manifestHash:'a'.repeat(64),etag:'W/"old"'}
    const header='Original scheduler metadata v1'
    const old=commit(header+'\n\n'+JSON.stringify(prior))
    git('push','origin',old+':refs/heads/old-sync-state')
    const {source,target:seed}=guardStore(dir).prepareMigration('old-sync-state',header)
    assert.equal(old,source)
    assert.equal(git('ls-remote','--heads','origin',ref),'')
    git('push','--atomic','--force-with-lease='+ref+':','origin',seed+':'+ref)
    assert.throws(()=>guardStore(dir).prepareMigration('old-sync-state',header),/GUARD_TARGET_EXISTS/)
    const a=guardStore(dir,10),b=guardStore(dir,10)
    assert.deepEqual(await a.read(),prior)
    await b.read()
    const updated={...initial,lastStart:1700000010}
    await a.save({...updated,busy:true})
    await assert.rejects(b.save({...updated,lastStart:1700000080}))
    // A busy record stays readable; canStart decides whether its reservation expired.
    assert.equal((await guardStore(dir).read()).busy,true)
    await a.save(updated)
    assert.deepEqual(await guardStore(dir).read(),updated)
    git('--git-dir=origin.git','update-ref',ref,seed)
    const invalid=commit('Unrelated work')
    git('push','--force-with-lease='+ref+':'+seed,'origin',invalid+':'+ref)
    await assert.rejects(guardStore(dir).read(),/GUARD_REF_UNEXPECTED/)
  }finally{await remove(dir)}
})
test('an unreachable remote fails with a short code after one retry, without git output',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'vrcth-guard-test-'))
  const git=(...args:string[])=>execFileSync('git',args,{cwd:dir,encoding:'utf8',input:'',stdio:'pipe'}).trim()
  try{
    git('init','--quiet','-b','main')
    git('remote','add','origin',join(dir,'missing.git'))
    await assert.rejects(guardStore(dir,10).read(),(error:Error)=>error.message==='GUARD_GIT_FAILED')
  }finally{await remove(dir)}
})
