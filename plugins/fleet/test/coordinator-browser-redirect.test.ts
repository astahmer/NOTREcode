import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { browserRedirectOf } from '../src/coordinator.ts'
import { makeTestCoordinator } from '../src/testing.ts'
import { live } from './cluster.ts'

const page = { accept: 'text/html,application/xhtml+xml' }

describe('a browser opening the fleet coordinator', () => {
  it('is sent to the web UI on the same host name; other requests keep the 426', () => {
    const webPort = 7340
    assert.strictEqual(
      browserRedirectOf({ method: 'GET', headers: { ...page, host: 'm4-work.tail0000.ts.net:7350' }, webPort }),
      'http://m4-work.tail0000.ts.net:7340/',
    )
    assert.strictEqual(browserRedirectOf({ method: 'GET', headers: { ...page, host: '[::1]:7350' }, webPort }), 'http://[::1]:7340/')
    assert.isUndefined(browserRedirectOf({ method: 'GET', headers: { host: 'box:7350' }, webPort }))
    assert.isUndefined(browserRedirectOf({ method: 'POST', headers: { ...page, host: 'box:7350' }, webPort }))
    assert.isUndefined(browserRedirectOf({ method: 'GET', headers: { ...page, host: 'box:7350', upgrade: 'websocket' }, webPort }))
    assert.isUndefined(browserRedirectOf({ method: 'GET', headers: { ...page, host: 'box:7350' }, webPort: undefined }))
  })

  it.live('gets a redirect from the listening coordinator, and a worker still connects over WebSocket', () =>
    live(
      Effect.gen(function* () {
        const coordinator = yield* makeTestCoordinator({ leaseTtlMs: 10_000, heartbeatMs: 1_000, webPort: 7340 })
        const httpUrl = coordinator.url.replace(/^ws/u, 'http')
        const port = new URL(httpUrl).port

        const browser = yield* Effect.promise(() => fetch(httpUrl, { headers: page, redirect: 'manual' }))
        assert.strictEqual(browser.status, 302)
        assert.strictEqual(browser.headers.get('location'), `http://127.0.0.1:7340/`)
        assert.notStrictEqual(port, '7340')

        const script = yield* Effect.promise(() => fetch(httpUrl, { redirect: 'manual' }))
        assert.strictEqual(script.status, 426)

        const opened = yield* Effect.callback<string>(resume => {
          const socket = new WebSocket(coordinator.url)
          socket.addEventListener('open', () => {
            socket.close()
            resume(Effect.succeed('open'))
          })
          socket.addEventListener('error', () => resume(Effect.succeed('error')))
        })
        assert.strictEqual(opened, 'open')
      }),
    ),
  )
})
