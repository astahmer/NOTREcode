// @vitest-environment happy-dom
import { Component } from '@effect/ui'
import { BrowserHost } from '@effect/ui/html'
import { assert, describe, it } from '@effect/vitest'
import { human } from '@notrecode/kernel-test/invocation'
import { IslandParams } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { Effect, Layer, Schedule, Schema, Stream } from 'effect'
import { RevisionChip } from '../src/ui/revision-chip.ts'

const person = human('local')
const notFound = { _tag: 'VcsRevisionNotFound', revision: '85224a3d', message: 'No revision 85224a3d.', hint: '' }

/**
 * Live 2026-12-19: vcs.show failed on 52 of 68 calls in an hour, each a chip asking for inline code shaped like a revision
 * (a thread id prefix such as `85224a3d`) that the repository does not hold. A chip asks once per ref and thread; every
 * other chip for that ref already knows the answer.
 */
describe('revision chip misses', () => {
  it.live('a ref no revision answers is asked for once, however many chips show it', () =>
    Effect.gen(function* () {
      const calls: Array<string> = []
      const client = KernelClient.of({
        participant: person.participant,
        // The answer the repository gave live, decoded as the operation's own error.
        invoke: operation =>
          Effect.suspend(() => {
            calls.push(operation.id)
            return operation.error === undefined
              ? Effect.die('an operation without errors')
              : Schema.decodeUnknownEffect(operation.error)(notFound).pipe(Effect.orDie, Effect.flatMap(Effect.fail))
          }),
        invokeById: () => Effect.die('unused'),
        stream: () => Stream.die('unused'),
        generations: Stream.empty,
        status: Stream.empty,
        nextAttempt: Stream.empty,
        retryNow: Effect.void,
        protocol: Effect.succeed(2),
        backlog: Effect.succeed({ streams: 0, queued: 0 }),
      })
      const chip = RevisionChip.pipe(
        Component.provide([Layer.succeed(IslandParams, IslandParams.of({ value: '85224a3d', threadId: 'thread-1', scheme: 'code' }))]),
      )
      const mount = Effect.gen(function* () {
        const element = yield* Effect.acquireRelease(
          Effect.sync(() => document.body.appendChild(document.createElement('div'))),
          created => Effect.sync(() => created.remove()),
        )
        yield* BrowserHost.mountEffect(chip, {}, element, { head: false }).pipe(Effect.provideService(KernelClient, client))
        yield* Effect.suspend(() => (element.querySelector('[data-revision-chip="missing"]') === null ? Effect.fail('not yet') : Effect.void)).pipe(
          Effect.retry(Schedule.spaced('10 millis')),
          Effect.timeout('5 seconds'),
        )
      })
      yield* mount
      yield* mount
      assert.deepStrictEqual(calls, ['vcs.show'])
    }).pipe(Effect.scoped),
  )
})
