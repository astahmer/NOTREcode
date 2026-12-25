import * as NodeSocket from '@effect/platform-node/NodeSocket'
import { assert, describe, it } from '@effect/vitest'
import { configGet } from '@notrecode/config/contracts'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { onboardingStatus } from '@notrecode/plugin-manager/contracts'
import { SetupFirstVisit } from '@notrecode/plugin-manager/setup-first-visit'
import { threadsList } from '@notrecode/threads/contracts'
import { layerStaticTokens, serve } from '@notrecode/transport'
import { connect } from '@notrecode/transport/client'
import { KernelClient } from '@notrecode/web-plugin/client'
import { Effect } from 'effect'

/**
 * A new installation's first page asked `onboarding.status` twice, once for each island that reads it (web-traffic
 * recording, 2026-12-25). The requests are counted where the server runs them, through the page's own client.
 */
describe('a new installation’s first page', () => {
  it.layer(NodeSocket.layerWebSocketConstructor, { excludeTestServices: true })(it => {
    it.effect('asks for the setup checklist once, for the first-visit check and the first-run card', () =>
      Effect.gen(function* () {
        const asked: Array<string> = []
        const count = (operation: string) => Effect.sync(() => asked.push(operation))
        const kernel = yield* makeKernel([
          definePlugin({
            id: 'start',
            version: '1.0.0',
            operations: [onboardingStatus, configGet, threadsList],
            setup: Effect.succeed([
              contribute(onboardingStatus).impl({ name: 'impl', run: () => Effect.as(count('onboarding.status'), { complete: false, steps: [] }) }),
              contribute(configGet).impl({ name: 'impl', run: () => Effect.succeed({ settings: [] }) }),
              contribute(threadsList).impl({ name: 'impl', run: () => Effect.as(count('threads.list'), { threads: [], next: null, empty: [] }) }),
            ]),
          }),
        ])
        const server = yield* serve({ expose: ['onboarding.status', 'config.get', 'threads.list'], port: 0 }).pipe(
          Effect.provideService(Kernel, kernel),
          Effect.provide(layerStaticTokens(new Map([['owner-token', { participant: { id: 'owner', kind: 'human' }, scope: { project: 'p1' } }]]))),
        )
        const client = KernelClient.of(yield* connect(server.wsUrl, { token: 'owner-token' }))

        assert.isTrue(yield* SetupFirstVisit.check(client, { remote: false, owner: true }))
        yield* SetupFirstVisit.report(client)
        assert.deepStrictEqual(asked, ['threads.list', 'onboarding.status'])
      }),
    )
  })
})
