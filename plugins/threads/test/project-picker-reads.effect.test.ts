// @vitest-environment happy-dom
import { HtmlPlay } from '@effect/ui/html/testing'
import { TestHost } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { KernelClient } from '@notrecode/web-plugin/client'
import { Deferred, Effect, Schema, Stream } from 'effect'
import { ProjectPicker } from '../src/ui/project-picker.ts'

/**
 * 2026-12-19: a thread page sent `runtime.info` twice 350 ms apart, inside the 10 s its other readers reuse it for. The
 * folder picker read it through `HostCall.call` with no `readOnly`, which the transport client takes for a write: never
 * shared, and it marks every answer the page remembers stale.
 */

/** Answers the picker's typed reads empty, and records the options of the call by id each operation was sent with. */
const recording = (asked: Map<string, string>, done: Deferred.Deferred<void>): KernelClient['Service'] => ({
  participant: { id: 'local', kind: 'human' },
  invoke: operation =>
    Schema.decodeUnknownEffect(operation.output)(
      operation.id === 'projects.list'
        ? { projects: [] }
        : operation.id === 'projects.icons'
          ? { icons: [] }
          : { directory: '/h', parent: '/h', home: '/h', filter: '', folders: [], truncated: false },
    ).pipe(Effect.orDie),
  invokeById: (operation, input, options) =>
    Effect.sync(() => asked.set(operation, JSON.stringify(options))).pipe(Effect.andThen(Deferred.succeed(done, undefined)), Effect.as({ project: '/h/srv' })),
  stream: operation => Stream.die(`no ${operation.id} in this test`),
  generations: Stream.empty,
  status: Stream.empty,
  nextAttempt: Stream.empty,
  retryNow: Effect.void,
  protocol: Effect.succeed(2),
  backlog: Effect.succeed({ streams: 0, queued: 0 }),
})

describe('the folder picker’s reads on this server', () => {
  it.effect('read runtime.info as a read the page shares, not as a write', () =>
    Effect.gen(function* () {
      const asked = new Map<string, string>()
      const done = yield* Deferred.make<void>()
      yield* HtmlPlay.make(ProjectPicker, { id: 'new-thread', mode: 'choose', project: '', threadId: '' }).pipe(
        Effect.provide(TestHost.layer()),
        Effect.provideService(KernelClient, recording(asked, done)),
      )
      yield* Deferred.await(done)
      assert.strictEqual(asked.get('runtime.info'), '{"readOnly":true}')
    }),
  )
})
