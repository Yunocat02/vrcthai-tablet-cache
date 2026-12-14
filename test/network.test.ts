import {test} from 'node:test'
import assert from 'node:assert/strict'
import {RateLimit} from '../src/atlas.ts'
import {networkError,retry,unsent,TIMEOUT_MS} from '../src/network.ts'

test('timeouts and socket errors get a readable code', () => {
  const aborted=Object.assign(new Error('The operation was aborted'),{name:'AbortError',code:'ABORT_ERR'})
  assert.equal((networkError(aborted) as Error).message,'UPSTREAM_TIMEOUT')
  assert.equal((networkError(new DOMException('x','TimeoutError')) as Error).message,'UPSTREAM_TIMEOUT')
  const reset=Object.assign(new Error('socket hang up'),{code:'ECONNRESET'})
  assert.equal((networkError(reset) as Error).message,'NETWORK_ECONNRESET')
  const dns=Object.assign(new Error('getaddrinfo EAI_AGAIN'),{code:'EAI_AGAIN'})
  assert.equal((networkError(dns) as Error).message,'NETWORK_EAI_AGAIN')
  // A bad certificate is not transient: never retried, and a broken image is not kept forever.
  const cert=Object.assign(new Error('altname'),{code:'ERR_TLS_CERT_ALTNAME_INVALID'})
  assert.equal((networkError(cert) as Error).message,'TLS_FAILED')
  assert.equal((networkError(Object.assign(new Error('x'),{code:'CERT_HAS_EXPIRED'})) as Error).message,'TLS_FAILED')
  const other=Object.assign(new Error('x'),{code:'ERR_STREAM_PREMATURE_CLOSE'})
  assert.equal(networkError(other),other)
})

test('coded errors pass through unchanged', () => {
  const limited=new RateLimit('60')
  assert.equal(networkError(limited),limited)
  const http=new Error('HTTP_502')
  assert.equal(networkError(http),http)
})

test('one retry, and only for failures that may pass on their own', async () => {
  const attempts=async(error:Error)=>{
    let n=0
    await retry(async()=>{n++;throw error},1).catch(()=>{})
    return n
  }
  assert.equal(await attempts(new Error('UPSTREAM_TIMEOUT')),2)
  assert.equal(await attempts(new Error('NETWORK_ECONNRESET')),2)
  assert.equal(await attempts(new Error('HTTP_503')),2)
  assert.equal(await attempts(new Error('HTTP_404')),1)
  assert.equal(await attempts(new Error('CATALOG_PAGE')),1)
  assert.equal(await attempts(new RateLimit('60')),1)
  let n=0
  assert.equal(await retry(async()=>{if(n++===0)throw new Error('HTTP_502');return 'ok'},1),'ok')
})

test('the source API is retried only when the first request never reached it', async () => {
  const attempts=async(error:Error)=>{
    let n=0
    await retry(async()=>{n++;throw error},1,unsent).catch(()=>{})
    return n
  }
  for(const code of ['ENOTFOUND','EAI_AGAIN','ECONNREFUSED','CONNECT_TIMEOUT'])
    assert.equal(await attempts(new Error('NETWORK_'+code)),2,code)
  // These reached the server, so a retry would be a second fetch within 5 minutes.
  for(const code of ['UPSTREAM_TIMEOUT','NETWORK_ECONNRESET','NETWORK_ABORTED','HTTP_503'])
    assert.equal(await attempts(new Error(code)),1,code)
})

test('the limit allows a slow upstream body', () => {
  // Observed: about 2 s to the first byte, then up to 15 s for a 70 KB page.
  assert.ok(TIMEOUT_MS>=45_000)
})
