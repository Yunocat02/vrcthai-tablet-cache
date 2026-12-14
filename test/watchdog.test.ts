import {test} from 'node:test'
import assert from 'node:assert/strict'
import {assess,issueBody,type Run} from '../src/watchdog.ts'

const now=1_800_000_000
const ok=(minutesAgo:number):Run=>({created:now-minutesAgo*60,status:'completed',conclusion:'success',url:'u'})
const failed=(minutesAgo:number,code?:string):Run=>({...ok(minutesAgo),conclusion:'failure',code})
const fresh={statusCheckedAt:now-300}
const page={catalogCheckedAt:now-300}

test('a healthy mirror reports nothing and starts nothing', () => {
  assert.deepEqual(assess({now,pages:page,gist:fresh,tokenExpires:now+60*86400,runs:[ok(3),ok(9),ok(15)]}),
    {problems:[],dispatch:false})
  // Without a Gist or a token expiry there is nothing to check for them.
  assert.deepEqual(assess({now,pages:page,runs:[ok(3)]}).problems,[])
})

test('stale data, a stale Gist and repeated failures are reported with the error code', () => {
  const {problems,dispatch}=assess({now,pages:{catalogCheckedAt:now-21*60},gist:{statusCheckedAt:now-21*60},
    runs:[failed(2,'UPSTREAM_TIMEOUT'),failed(8),failed(14),ok(20)]})
  assert.equal(dispatch,false)
  assert.equal(problems.length,3)
  assert.match(problems[0],/Pages shop list is 21 min old/)
  assert.match(problems[1],/Gist status is 21 min old/)
  // Up to 20 minutes is one or two missed runs: tablets may show Stale, but no alert yet.
  assert.deepEqual(assess({now,pages:{catalogCheckedAt:now-20*60},gist:{statusCheckedAt:now-20*60},runs:[ok(3)]}).problems,[])
  assert.match(problems[2],/last 3 refresh runs failed \(latest error: UPSTREAM_TIMEOUT\)/)
  // Two failures in a row are not yet an alert.
  assert.deepEqual(assess({now,pages:page,runs:[failed(2),failed(8),ok(14)]}).problems,[])
})

test('a silent trigger is reported and gets a backup run', () => {
  assert.deepEqual(assess({now,pages:page,runs:[ok(19)]}).dispatch,false)
  const late=assess({now,pages:page,runs:[ok(21)]})
  assert.equal(late.dispatch,true)
  assert.match(late.problems[0],/has not started a refresh run for 21 min/)
  assert.equal(assess({now,pages:page,runs:[]}).dispatch,true)
  // The watchdog's own backup run must not make a silent trigger look alive.
  const backup:Run={...ok(5),byWatchdog:true}
  assert.equal(assess({now,pages:page,runs:[backup,ok(25)]}).dispatch,true)
  assert.equal(assess({now,pages:page,runs:[backup,ok(10)]}).dispatch,false)
})

test('cancelled runs neither break nor fake a failure streak, and timeouts count as failures', () => {
  const cancelled=(m:number):Run=>({...ok(m),conclusion:'cancelled'})
  const timedOut=(m:number):Run=>({...ok(m),conclusion:'timed_out'})
  assert.equal(assess({now,pages:page,runs:[failed(2),cancelled(5),failed(8),cancelled(11),timedOut(14)]}).problems.length,1)
  assert.deepEqual(assess({now,pages:page,runs:[cancelled(2),cancelled(5),cancelled(8),failed(11),ok(14)]}).problems,[])
})

test('the Gist token is flagged two weeks before it expires, and when it is refused', () => {
  assert.deepEqual(assess({now,pages:page,gist:fresh,tokenExpires:now+15*86400,runs:[ok(3)]}).problems,[])
  assert.match(assess({now,pages:page,gist:fresh,tokenExpires:now+13*86400+60,runs:[ok(3)]}).problems[0],/13 days left/)
  assert.match(assess({now,pages:page,gist:'HTTP_401',runs:[ok(3)]}).problems[0],/GIST_TOKEN secret was refused/)
  assert.match(assess({now,pages:'HTTP_404',runs:[ok(3)]}).problems[0],/Pages manifest could not be read \(HTTP_404\)/)
})

test('the issue body starts with the marker the watchdog looks for', () => {
  const body=issueBody(['A problem.'],now,'https://example.invalid/run')
  assert.ok(body.startsWith('<!-- vrcth-watchdog -->\n'))
  assert.match(body,/- A problem\./)
})
