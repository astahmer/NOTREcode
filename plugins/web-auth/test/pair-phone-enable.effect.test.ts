import { assert, describe, it } from '@effect/vitest'
import { KernelClient } from '@notrecode/web-plugin/client'
import { Effect, Schema, Stream } from 'effect'
import { webSignIn, webOrigins } from '../src/contracts.ts'
import { PairingFlow } from '../src/ui/pair-phone.ts'

/**
 * 2026-12-19, scratch serve at 390 px: "Listen on Wi-Fi" restarted the server onto the LAN, but the page minted at once,
 * on the server it replaced, which still bound loopback and listed no Wi-Fi address; the panel kept its button.
 */
type Answer = 'loopback' | 'dropped' | 'lan'

const restarting = (state: { readonly answers: Array<Answer>; readonly asked: Array<string> }): KernelClient['Service'] => ({
  participant: { id: 'local', kind: 'human' },
  invoke: (operation, input) =>
    Effect.suspend(() => {
      state.asked.push(operation.id)
      if (operation.id === webSignIn.id)
        return Schema.decodeUnknownEffect(operation.output)({ link: 'http://192.168.1.44:7340/#login=abc', qr: '', expiresAt: 1, warnings: [] })
      const answer = state.answers.shift() ?? 'lan'
      if (answer === 'dropped') return Effect.die('the connection closed while the server handed over')
      const listed =
        answer === 'lan'
          ? { origins: [{ reach: 'lan', origin: 'http://192.168.1.44:7340' }], enable: [] }
          : { origins: [], enable: [{ reach: 'lan', operation: 'web.listenOnLan' }] }
      return operation.id === webOrigins.id ? Schema.decodeUnknownEffect(operation.output)(listed) : Effect.die(`no ${operation.id} ${JSON.stringify(input)}`)
    }).pipe(Effect.orDie),
  invokeById: operation => Effect.sync(() => state.asked.push(operation)),
  stream: operation => Stream.die(`no ${operation.id} in this test`),
  generations: Stream.empty,
  status: Stream.empty,
  nextAttempt: Stream.empty,
  retryNow: Effect.void,
  protocol: Effect.succeed(2),
  backlog: Effect.succeed({ streams: 0, queued: 0 }),
})

describe('the Wi-Fi press', () => {
  it.live('waits for the restarted server to list its Wi-Fi address, then draws that code', () =>
    Effect.gen(function* () {
      const answers: Array<Answer> = ['loopback', 'dropped', 'loopback']
      const asked: Array<string> = []
      const state = { answers, asked }
      const minted = yield* PairingFlow.enableThenMint(restarting(state), 'web.listenOnLan', 'lan')
      assert.strictEqual(minted.pairing.code?.host, '192.168.1.44:7340', `the press ended without a Wi-Fi code: ${state.asked.join(', ')}`)
      assert.strictEqual(state.asked[0], 'web.listenOnLan')
    }),
  )
})
