// @vitest-environment happy-dom
import { BrowserHost } from '@effect/ui/html'
import { assert, describe, it } from '@effect/vitest'
import { Connection, KernelClient } from '@notrecode/web-plugin/client'
import { Effect, Schedule, Schema, Stream } from 'effect'
import type { HostStatusReading } from '../src/contracts.ts'
import { HostStatus } from '../src/ui/status.ts'

const gib = 1024 ** 3

const reading: HostStatusReading = {
  host: { name: 'mac-1', platform: 'darwin', cores: 10 },
  cpuPercent: 34.5,
  load: { one: 3.2, five: 2.8, fifteen: 2.1 },
  memory: { totalBytes: 32 * gib, usedBytes: 21.4 * gib },
  disk: { path: '/Users/me/.notrecode', totalBytes: 994 * gib, availableBytes: 24 * gib },
}

/**
 * Live :7340 2026-12-21: CPU, RAM and Disk each opened `machine.status`, 3 per page, even after the feed was shared per client:
 * the shell hands each island its own copy of the page's client (`plugin-island.ts`).
 */
describe('the host status items', () => {
  it.live('share one machine.status feed and one settings read across CPU, memory and disk', () =>
    Effect.gen(function* () {
      const calls: Array<string> = []
      const client = KernelClient.of({
        participant: { id: 'local', kind: 'human' },
        invoke: () => Effect.die('unused'),
        invokeById: id => Effect.sync(() => (calls.push(id), { values: {} })),
        stream: operation =>
          Stream.suspend(() => {
            calls.push(operation.id)

            return Stream.concat(Stream.fromEffect(Effect.orDie(Schema.decodeUnknownEffect(operation.output)(reading))), Stream.never)
          }),
        generations: Stream.empty,
        status: Stream.empty,
        nextAttempt: Stream.empty,
        retryNow: Effect.void,
        protocol: Effect.succeed(2),
        backlog: Effect.succeed({ streams: 0, queued: 0 }),
      })
      const element = yield* Effect.acquireRelease(
        Effect.sync(() => document.body.appendChild(document.createElement('div'))),
        created => Effect.sync(() => created.remove()),
      )
      for (const metric of ['cpu', 'memory', 'disk'] as const) {
        const slot = element.appendChild(document.createElement('div'))
        yield* BrowserHost.mountEffect(HostStatus.module(metric).component, {}, slot, { head: false }).pipe(
          Effect.provideService(KernelClient, KernelClient.of(Connection.derived({ base: client, derived: { ...client } }))),
        )
      }
      yield* Effect.suspend(() => (element.querySelectorAll('[data-host-status]').length === 3 ? Effect.void : Effect.fail('not yet'))).pipe(
        Effect.retry(Schedule.spaced('10 millis')),
        Effect.timeout('5 seconds'),
      )
      assert.deepStrictEqual(calls.toSorted(), ['config.values', 'machine.status'])
    }).pipe(Effect.scoped),
  )
})
