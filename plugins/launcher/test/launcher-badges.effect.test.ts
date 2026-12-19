// @vitest-environment happy-dom
import { HtmlPlay } from '@effect/ui/html/testing'
import { Locator, TestHost } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { KernelClient } from '@notrecode/web-plugin/client'
import { pagePanels } from '@notrecode/web-plugin/page-panels'
import { Effect, Stream } from 'effect'
import { Launcher } from '../src/ui/launcher.ts'

/**
 * 2026-12-19: a page sent `runtime.info` again 2.5 s after it answered, inside its 10 s reuse. The launcher read each
 * view's badge by id with no `readOnly`, which the transport client takes for a write: it marks every answer the page
 * remembers stale.
 */

/** Records the operation and options of every call by id; the badge's query counts 3. */
const recording = (asked: Array<string>): KernelClient['Service'] => ({
  participant: { id: 'local', kind: 'human' },
  invoke: operation => Effect.die(`no ${operation.id} in this test`),
  invokeById: (operation, input, options) =>
    Effect.sync(() => {
      asked.push(`${operation} ${JSON.stringify(input)} ${JSON.stringify(options)}`)
      return operation === 'inbox.counts' ? { unread: 3 } : []
    }),
  stream: operation => Stream.die(`no ${operation.id} in this test`),
  generations: Stream.empty,
  status: Stream.empty,
  nextAttempt: Stream.empty,
  retryNow: Effect.void,
  protocol: Effect.succeed(2),
  backlog: Effect.succeed({ streams: 0, queued: 0 }),
})

describe('the launcher’s badge counts', () => {
  it.effect('are reads, so they leave the answers the page remembers fresh', () =>
    Effect.gen(function* () {
      const asked: Array<string> = []
      pagePanels.provide(() =>
        Promise.resolve([{ kind: 'notification-inbox', title: 'Notifications', badge: { operation: 'inbox.counts', field: 'unread' } }]),
      )
      const play = yield* HtmlPlay.make(Launcher, {}).pipe(Effect.provide(TestHost.layer()), Effect.provideService(KernelClient, recording(asked)))
      yield* play.expect(Locator.attr('data-launcher-count', 'notification-inbox')).toHaveText('3')
      assert.deepStrictEqual(asked.toSorted(), ['inbox.counts {} {"readOnly":true}', 'plugins.list {} undefined'])
      pagePanels.provide(() => Promise.resolve([]))
    }),
  )
})
