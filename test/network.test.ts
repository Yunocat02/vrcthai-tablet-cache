import {test} from 'node:test'
import assert from 'node:assert/strict'
import {RateLimit} from '../src/atlas.ts'
import {networkError,TIMEOUT_MS} from '../src/network.ts'

test('timeouts and socket errors get a readable code', () => {
  const aborted=Object.assign(new Error('The operation was aborted'),{name:'AbortError',code:'ABORT_ERR'})
  assert.equal((networkError(aborted) as Error).message,'UPSTREAM_TIMEOUT')
  assert.equal((networkError(new DOMException('x','TimeoutError')) as Error).message,'UPSTREAM_TIMEOUT')
  const reset=Object.assign(new Error('socket hang up'),{code:'ECONNRESET'})
  assert.equal((networkError(reset) as Error).message,'NETWORK_ECONNRESET')
})

test('coded errors pass through unchanged', () => {
  const limited=new RateLimit('60')
  assert.equal(networkError(limited),limited)
  const http=new Error('HTTP_502')
  assert.equal(networkError(http),http)
})

test('the limit allows a slow upstream body', () => {
  // Observed: about 2 s to the first byte, then up to 15 s for a 70 KB page.
  assert.ok(TIMEOUT_MS>=45_000)
})
