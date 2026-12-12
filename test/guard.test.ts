import {test} from 'node:test'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {mkdtempSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {guardStore} from '../src/guard.ts'
import {initial} from '../src/sync.ts'

test('guard reserves before use and rejects stale writers, busy readers and unrelated refs',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'yoru-guard-test-'))
  const git=(...args:string[])=>execFileSync('git',args,{cwd:dir,encoding:'utf8',input:'',stdio:'pipe'}).trim()
  try{
    git('init','--quiet','-b','main')
    git('init','--bare','--quiet','origin.git')
    git('remote','add','origin',join(dir,'origin.git'))
    const ref='refs/heads/yoru-sync-state'
    const commit=(msg:string)=>git('-c','user.name=test','-c','user.email=test@example.invalid','commit-tree',git('mktree'),'-m',msg)
    const seed=commit('Yoru scheduler metadata v1\n\n'+JSON.stringify(initial))
    git('push','origin',seed+':'+ref)
    const a=guardStore(dir),b=guardStore(dir)
    assert.deepEqual(await a.read(),initial)
    await b.read()
    const updated={...initial,lastStart:1700000010}
    await a.save({...updated,busy:true})
    await assert.rejects(b.save({...updated,lastStart:1700000080}))
    await assert.rejects(guardStore(dir).read(),/GUARD_UNFINISHED/)
    await a.save(updated)
    assert.deepEqual(await guardStore(dir).read(),updated)
    git('--git-dir=origin.git','update-ref',ref,seed)
    const invalid=commit('Unrelated work')
    git('push','--force-with-lease='+ref+':'+seed,'origin',invalid+':'+ref)
    await assert.rejects(guardStore(dir).read(),/GUARD_REF_UNEXPECTED/)
  }finally{rmSync(dir,{recursive:true,force:true})}
})
