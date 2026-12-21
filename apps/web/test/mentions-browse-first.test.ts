// @vitest-environment happy-dom
import * as NodeSocket from '@effect/platform-node/NodeSocket'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { uiContributions } from '@notrecode/runtime-contracts/ui-contribution'
import { MentionRows } from '@notrecode/threads/web/mention-rows'
import { type Authenticated, layerStaticTokens, serve } from '@notrecode/transport'
import { connect } from '@notrecode/transport/client'
import { KernelClient } from '@notrecode/web-plugin/client'
import { Deferred, Effect, Stream } from 'effect'

/**
 * Owner 2026-12-19: the composer `+` did nothing for 30-60 s on a busy host, then the menu appeared. The menu waited
 * for `ui.contributions` and the skills read before it drew a row, though the page's own commands need no server.
 */

const owner: Authenticated = { participant: { id: 'alice', kind: 'human' }, scope: {} }

const start = Effect.gen(function* () {
  const answered = yield* Deferred.make<void>()
  const plugin = definePlugin({
    id: 'mentions-browse-fixture',
    version: '1.0.0',
    operations: [uiContributions],
    setup: Effect.succeed([contribute(uiContributions).impl({ name: 'impl', run: () => Deferred.await(answered).pipe(Effect.as([])) })]),
  })
  const kernel = yield* makeKernel([plugin])
  const server = yield* serve({ expose: [uiContributions.id], port: 0 }).pipe(
    Effect.provideService(Kernel, kernel),
    Effect.provide(layerStaticTokens(new Map([['alice-token', owner]]))),
  )
  const client = yield* connect(server.wsUrl, { token: 'alice-token' })

  return { client, answered }
})

describe('the composer + menu', () => {
  it.layer(NodeSocket.layerWebSocketConstructor, { excludeTestServices: true })(it => {
    it.effect("draws the page's own commands before the server answers, then every command once it does", () =>
      Effect.gen(function* () {
        const { client, answered } = yield* start
        const answers = yield* MentionRows.load({ draft: '', threadId: 't1', browse: true }).pipe(
          Stream.tap(answer => (answer.loading === true ? Deferred.succeed(answered, undefined) : Effect.void)),
          Stream.take(2),
          Stream.runCollect,
          Effect.timeout('5 seconds'),
          Effect.provideService(KernelClient, KernelClient.of(client)),
        )
        assert.deepStrictEqual(
          answers.map(answer => ({ query: answer.query, loading: answer.loading, targets: answer.rows.map(row => row.target) })),
          [
            { query: '+', loading: true, targets: ['web.file', 'web.model'] },
            { query: '+', loading: false, targets: ['web.file', 'web.model'] },
          ],
        )
      }),
    )
  })
})
