import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { assert, describe, it } from '@effect/vitest'
import { temporaryDatabase } from '@notrecode/kernel-test/database'
import { human } from '@notrecode/kernel-test/invocation'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import type { KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { threadsCreate, threadsList } from '@notrecode/threads/contracts'
import { threadsPlugin } from '@notrecode/threads'
import type { TransportClient } from '@notrecode/transport/client'
import { Effect, Layer, Schema, Stream } from 'effect'
import type { LastKnown } from '../src/server-rows-store.ts'
import { serverThreadContributions } from '../src/server-threads.ts'

/** The owner, signed in on both machines with a token: no installation, so each side's rows name them with `null`. */
const owner = human('josselin')
const claudeCode: Invocation = { participant: { id: 'mcp:claude-code', kind: 'agent' }, scope: {}, correlationId: 'corr-mcp' }

const buildBox = { name: 'build-box', url: 'http://build-box.test:7340', token: 'secret:SERVER_BuildBox' }

const decodeInput = Schema.decodeUnknownEffect(Schema.toCodecJson(threadsList.input))
const encodeOutput = Schema.encodeEffect(Schema.toCodecJson(threadsList.output))

/** The paired server's socket: each `threads.list` runs on that machine's own kernel, as its owner, and is recorded. */
const pairedClient = (box: KernelShape) => {
  const asked: Array<typeof threadsList.input.Type> = []
  const client: TransportClient = {
    participant: owner.participant,
    invoke: () => Effect.die('only invokeById reaches a paired server here'),
    invokeById: (_operation, input) =>
      Effect.gen(function* () {
        const decoded = yield* decodeInput(input)
        asked.push(decoded)
        return yield* encodeOutput(yield* box.invoke(threadsList, decoded).pipe(withInvocation(owner)))
      }).pipe(Effect.orDie),
    stream: () => Stream.empty,
    generations: Stream.empty,
    status: Stream.empty,
    nextAttempt: Stream.empty,
    retryNow: Effect.void,
    protocol: Effect.succeed(2),
    backlog: Effect.succeed({ streams: 0, queued: 0 }),
  }
  return { client, asked }
}

const titles = (page: { readonly threads: ReadonlyArray<{ readonly title: string }> }) => page.threads.map(thread => thread.title).sort()

describe("threads.list startedBy over the owner's paired servers (multiplayer M77)", () => {
  it.effect('asks each paired server for the same creators and keeps only theirs; a narrowed page never replaces the last full one', () =>
    Effect.gen(function* () {
      const box = yield* makeKernelWithBus([threadsPlugin]).pipe(Effect.provide(yield* Layer.build(temporaryDatabase('box.db'))))
      yield* box.invoke(threadsCreate, { title: 'box: mine' }).pipe(withInvocation(owner))
      yield* box.invoke(threadsCreate, { title: 'box: claude code' }).pipe(withInvocation(claudeCode))

      const { client, asked } = pairedClient(box)
      const saved: Array<LastKnown> = []
      const fleet = definePlugin({
        id: 'fixture-fleet',
        version: '1.0.0',
        setup: Effect.succeed(
          serverThreadContributions({
            servers: [buildBox],
            links: { client: () => Effect.succeed(client), status: () => Effect.succeed({ status: 'online', lastSeenAt: null }) },
            store: { load: Effect.succeed(new Map()), save: (_server, known) => Effect.sync(() => void saved.push(known)) },
            initial: new Map(),
          }),
        ),
      })
      const here = yield* makeKernelWithBus([threadsPlugin, fleet])
      yield* here.invoke(threadsCreate, { title: 'here: mine' }).pipe(withInvocation(owner))
      const list = (input: typeof threadsList.input.Type) => Effect.map(here.invoke(threadsList, input).pipe(withInvocation(owner)), titles)

      assert.deepStrictEqual(yield* list({}), ['box: claude code', 'box: mine', 'here: mine'])
      assert.strictEqual(saved.length, 1)

      assert.deepStrictEqual(yield* list({ startedBy: [{ id: 'josselin' }] }), ['box: mine', 'here: mine'], 'Me is the owner on each of their machines')
      assert.deepStrictEqual(asked.at(-1)?.startedBy, [{ id: 'josselin' }], 'the paired server narrows its own page, so its cursor follows kept rows')
      assert.deepStrictEqual(yield* list({ startedBy: [{ id: 'mcp:claude-code' }] }), ['box: claude code'])
      assert.deepStrictEqual(yield* list({ startedBy: [] }), [])
      assert.strictEqual(saved.length, 1, 'only an unnarrowed first page stands for the server when it goes quiet')
    }).pipe(Effect.provide(temporaryDatabase('here.db'))),
  )
})
