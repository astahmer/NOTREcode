import * as NodeSocket from '@effect/platform-node/NodeSocket'
import { assert, describe, it } from '@effect/vitest'
import { configChanges, configGet, type EffectiveSetting } from '@notrecode/config/contracts'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { onboardingStatus } from '@notrecode/plugin-manager/contracts'
import { threadsList } from '@notrecode/threads/contracts'
import { layerStaticTokens, serve } from '@notrecode/transport'
import { connect } from '@notrecode/transport/client'
import { followReads } from '@notrecode/web-plugin/followed-reads'
import { Effect, Option, Schema, Stream } from 'effect'
import { SetupFirstVisit } from '../../../plugins/plugin-manager/src/ui/setup-first-visit.ts'
import { followSettingReads, followWebSettings } from '../src/web/web-settings.ts'
import { KernelClient } from '@notrecode/web-plugin/client'

/**
 * A starting page asked `onboarding.status` twice, 48 ms apart, `config.get` once more for a setting it held, and one more
 * `threads.list` than it drew (recorded 2026-12-23). The requests are counted where the server runs them.
 */

const setupOpens = (value: Schema.Json): EffectiveSetting => ({
  key: 'web.setupOpens',
  plugin: 'web',
  value,
  source: 'default',
  default: value,
  hasDefault: true,
  modified: false,
  layers: [],
  apply: 'live',
  scopes: ['installation'],
  secret: false,
  description: 'When the setup page opens by itself.',
  note: null,
})

/** A real server that counts what it runs, and the page's own client with its settings followed. */
const startPage = Effect.fn('start page')(function* (setting: Schema.Json) {
  const asked: Array<string> = []
  const count = (operation: string) => Effect.sync(() => asked.push(operation))
  const plugin = definePlugin({
    id: 'start',
    version: '1.0.0',
    operations: [onboardingStatus, configGet, configChanges, threadsList],
    setup: Effect.succeed([
      contribute(onboardingStatus).impl({ name: 'impl', run: () => Effect.as(count('onboarding.status'), { complete: false, steps: [] }) }),
      contribute(configGet).impl({ name: 'impl', run: () => Effect.as(count('config.get'), { settings: [setupOpens(setting)] }) }),
      contribute(configChanges).impl({ name: 'impl', run: () => Stream.never }),
      // A refused read keeps the shell, so this page never leaves for the setup page.
      contribute(threadsList).impl({ name: 'impl', run: () => Effect.andThen(count('threads.list'), Effect.die('no threads in this test')) }),
    ]),
  })
  const kernel = yield* makeKernel([plugin])
  const server = yield* serve({ expose: ['onboarding.status', 'config.get', 'config.changes', 'threads.list'], port: 0 }).pipe(
    Effect.provideService(Kernel, kernel),
    Effect.provide(layerStaticTokens(new Map([['owner-token', { participant: { id: 'owner', kind: 'human' }, scope: { project: 'p1' } }]]))),
  )
  const connected = yield* connect(server.wsUrl, { token: 'owner-token' })
  const client = KernelClient.of(yield* followReads(connected))
  yield* followSettingReads(client)
  // The shell follows its own `web.*` settings before any island mounts.
  yield* followWebSettings(['web.theme']).pipe(Stream.runDrain, Effect.provideService(KernelClient, client), Effect.forkScoped)
  yield* followWebSettings(['web.theme']).pipe(Stream.runHead, Effect.provideService(KernelClient, client))

  /** What the two first-page islands ask, one after the other as they mount. */
  const islands = Effect.gen(function* () {
    const report = yield* SetupFirstVisit.report(client)
    yield* SetupFirstVisit.handOver(client, { complete: report.complete, remote: false, participant: Option.some('owner') })
    yield* SetupFirstVisit.report(client)
  })

  return { asked, islands }
})

describe('a starting page asks the server for each thing once', () => {
  it.layer(NodeSocket.layerWebSocketConstructor, { excludeTestServices: true })(it => {
    it.effect('the checklist is read once for both islands, and the setting comes from the settings the page holds', () =>
      Effect.gen(function* () {
        const page = yield* startPage('never')
        yield* page.islands
        assert.deepStrictEqual([...page.asked].sort(), ['config.get', 'onboarding.status'], 'setup was left once: no thread is asked for')
      }),
    )

    it.effect('an installation that may still open setup is asked for one thread, and nothing twice', () =>
      Effect.gen(function* () {
        const page = yield* startPage('first-visit')
        yield* page.islands
        assert.deepStrictEqual([...page.asked].sort(), ['config.get', 'onboarding.status', 'threads.list'])
      }),
    )
  })
})
