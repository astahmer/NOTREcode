import { assert, describe, it } from '@effect/vitest'
import { artifactBaseOf, connectionOf } from '../src/web/connection-choice.ts'

/**
 * Which transport a page opens. The verification suite drives a remote `mao serve` by serving the repo's app locally with
 * `maocode-ws`/`maocode-token` injected (`verification/src/scratch/remote.ts`); the page used to send those to the relay
 * path instead, because a Vite page carries no `maocode-served` marker, and landed on the sign-in screen.
 */

describe('the page connection a served app opens', () => {
  it('uses the injected transport when the page declares one, even without the served marker', () => {
    // What `scratch shot --url` produces: the dev bundle plus the meta tags of the remote installation.
    assert.strictEqual(connectionOf({ served: false, search: '', ws: 'ws://100.64.0.5:3080', token: 'page-token' }), 'transport')
  })

  it('keeps `?relay=1` as the explicit way to the relay', () => {
    assert.strictEqual(connectionOf({ served: false, search: '?relay=1', ws: 'ws://127.0.0.1:1', token: 't' }), 'relay')
    assert.strictEqual(connectionOf({ served: false, search: '?relay=1', ws: '', token: '' }), 'relay')
  })

  it('falls back to the relay only when the page declares no transport at all', () => {
    assert.strictEqual(connectionOf({ served: false, search: '', ws: '', token: '' }), 'relay')
    assert.strictEqual(connectionOf({ served: false, search: '', ws: 'ws://127.0.0.1:1', token: '' }), 'relay')
  })

  it('connects a served page to its own origin, whatever meta it carries', () => {
    assert.strictEqual(connectionOf({ served: true, search: '', ws: '', token: '' }), 'served')
    assert.strictEqual(connectionOf({ served: true, search: '', ws: 'ws://127.0.0.1:1', token: 't' }), 'served')
  })
})

/** Where a page fetches stored pictures over HTTP: the server beside its transport, never inlined data unless it must. */
describe('where a page fetches stored files', () => {
  it("is its own origin when served, the transport's http(s) origin when given one, and none through the relay", () => {
    assert.strictEqual(artifactBaseOf({ served: true, search: '', ws: '', token: '' }), '')
    assert.strictEqual(artifactBaseOf({ served: false, search: '', ws: 'ws://127.0.0.1:4391/', token: 't' }), 'http://127.0.0.1:4391')
    assert.strictEqual(artifactBaseOf({ served: false, search: '', ws: 'wss://maocode.example.org', token: 't' }), 'https://maocode.example.org')
    assert.strictEqual(artifactBaseOf({ served: false, search: '?relay=1', ws: 'ws://127.0.0.1:1', token: 't' }), null)
  })
})
