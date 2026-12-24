import { assert, describe, it } from '@effect/vitest'
import { KernelClient } from '@notrecode/web-plugin/client'
import { Deferred, Effect, Fiber, Schema, Stream } from 'effect'
import { threadsMentionSource } from '../src/ui-metadata.ts'
import { MentionLabelReads } from '../src/ui/mention-labels.ts'

/**
 * 2026-12-20: reloading a busy coordinator thread sent `threads.get` 165 times. Its mails name other threads
 * (`thread:<id>`), and each drawn chip read its own thread, four at a time, queued behind the server's other work.
 */

const ThreadsAsked = Schema.Struct({ thread: Schema.optionalKey(Schema.String), threads: Schema.optionalKey(Schema.Array(Schema.String)) })

const threadRow = (ref: string) => ({
  ref,
  id: `${ref}-full-id`,
  title: `Title of ${ref}`,
  project: null,
  createdBy: { id: 'local', kind: 'human' },
  createdAt: 1,
  updatedAt: 1,
  archivedAt: null,
  forkedFrom: null,
  importedFrom: null,
})

/** Answers the page's mention sources and any thread read, one thread or many, and records each thread read's input. */
const recording = (asked: Array<{ readonly operation: string; readonly input: typeof ThreadsAsked.Type }>): KernelClient['Service'] => ({
  participant: { id: 'local', kind: 'human' },
  invoke: operation =>
    operation.id === 'ui.contributions'
      ? Schema.decodeUnknownEffect(operation.output)([threadsMentionSource]).pipe(Effect.orDie)
      : Effect.die(`no ${operation.id} in this test`),
  invokeById: (operation, input) =>
    Effect.sync(() => {
      const request = Schema.decodeUnknownSync(ThreadsAsked)(input)
      asked.push({ operation, input: request })
      if (operation === 'threads.titles') return { threads: (request.threads ?? []).map(threadRow) }
      if (operation === 'threads.get') return threadRow(request.thread ?? '')
      throw new Error(`no ${operation} in this test`)
    }),
  stream: operation => Stream.die(`no ${operation.id} in this test`),
  generations: Stream.empty,
  status: Stream.empty,
  nextAttempt: Stream.empty,
  retryNow: Effect.void,
  protocol: Effect.succeed(2),
  backlog: Effect.succeed({ streams: 0, queued: 0 }),
})

describe('the thread references a draw names', () => {
  it.effect('read their threads in one call, and each chip is named by its own thread', () =>
    Effect.gen(function* () {
      const asked: Array<{ readonly operation: string; readonly input: typeof ThreadsAsked.Type }> = []
      const targets = Array.from({ length: 30 }, (_, index) => `t${String(index).padStart(2, '0')}`)
      const labels = yield* MentionLabelReads.resolve(targets.map(target => ({ kind: 'thread', target }))).pipe(
        Effect.provideService(KernelClient, recording(asked)),
      )

      assert.strictEqual(asked.length, 1, `one thread read for the draw, not ${asked.length}`)
      assert.deepStrictEqual(asked[0]?.input.threads, targets)
      assert.deepStrictEqual(
        targets.map(target => labels[`thread:${target}`]?.label),
        targets.map(target => `Title of ${target}`),
      )
    }),
  )

  // 2026-12-24: each older page that named a new reference restarted the timeline's read, and asked again what was on its way.
  it.effect('are kept when the draw that asked is replaced: the next draw asks only for what is new', () =>
    Effect.gen(function* () {
      const asked: Array<{ readonly operation: string; readonly input: typeof ThreadsAsked.Type }> = []
      const started = yield* Deferred.make<void>()
      const answers = yield* Deferred.make<void>()
      const client = recording(asked)
      const slow = KernelClient.of({
        ...client,
        invokeById: (operation, input) =>
          client.invokeById(operation, input).pipe(Effect.tap(() => Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(answers))))),
      })
      const older = { kind: 'thread', target: 'kept-older' }
      const newer = { kind: 'thread', target: 'kept-newer' }

      const replaced = yield* MentionLabelReads.resolve([newer]).pipe(Effect.provideService(KernelClient, slow), Effect.forkChild)
      yield* Deferred.await(started)
      yield* Fiber.interrupt(replaced)
      const next = yield* MentionLabelReads.resolve([older, newer]).pipe(Effect.provideService(KernelClient, slow), Effect.forkChild)
      yield* Deferred.succeed(answers, undefined)
      const labels = yield* Fiber.join(next)

      assert.deepStrictEqual(
        asked.map(read => read.input.threads),
        [['kept-newer'], ['kept-older']],
      )
      assert.deepStrictEqual([labels['thread:kept-older']?.label, labels['thread:kept-newer']?.label], ['Title of kept-older', 'Title of kept-newer'])
    }),
  )
})
