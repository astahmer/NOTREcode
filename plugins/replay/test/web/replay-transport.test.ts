import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { agentEvents, agentsList } from '@notrecode/agent-loop/contracts'
import { ResolutionError } from '@notrecode/kernel/errors'
import { Codec, type ReplayRecord, replayConnection } from '@notrecode/replay'
import { runsList } from '@notrecode/runs/contracts'
import { messagesWatch } from '@notrecode/threads/contracts'
import { Effect, FileSystem, Path, Ref, Stream } from 'effect'
import { replayParticipant, replayTransport } from '../../src/web/transport.ts'

/**
 * The page's connection under playback (`src/web/transport.ts`). These cases hold the claim that the replay
 * serves the real `TransportClient` the shell provides as `KernelClient`: recorded answers decode through each
 * operation's own Schema, a recording that no longer matches this build fails with a nameable error instead of live
 * data, two streams keep their own deliveries, and nothing a page can call reaches a socket.
 */

const operations = [agentsList, messagesWatch, agentEvents, runsList]

const archiveOf = (name: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    return yield* fs.readFileString(path.join(import.meta.dirname, 'fixtures', 'replay', name))
  }).pipe(Effect.provide(NodeServices.layer))

const connectionFor = (archive: string) =>
  Effect.gen(function* () {
    const lines = yield* Codec.decodeArchive(archive)
    const records = lines.filter((line): line is ReplayRecord => line.kind !== 'manifest' && line.kind !== 'footer')
    return yield* replayConnection({ records, operations, participant: replayParticipant })
  })

describe('the page under playback: its connection is the recording', () => {
  it.effect('a call decodes through its own Schema, as the live client does', () =>
    Effect.gen(function* () {
      const archive = yield* archiveOf('thread-turn.notrereplay')
      const replay = yield* connectionFor(archive)
      const client = replayTransport({ connection: replay.connection })
      const agents = yield* client.invoke(agentsList, {})
      assert.deepStrictEqual(
        agents.map(agent => ({ id: agent.id, model: agent.model, isDefault: agent.isDefault })),
        [{ id: 'default', model: 'scripted/test', isDefault: true }],
      )
    }),
  )

  it.effect('it reports no live connection at all, instead of inventing one', () =>
    Effect.gen(function* () {
      const archive = yield* archiveOf('thread-turn.notrereplay')
      const replay = yield* connectionFor(archive)
      const client = replayTransport({ connection: replay.connection })
      assert.strictEqual(client.participant.id, replayParticipant.id, 'an archive records no identity: a replay is a viewer')
      assert.strictEqual(yield* client.protocol, 0, 'there is no protocol to negotiate')
      assert.deepStrictEqual(yield* client.backlog, { streams: 0, queued: 0 }, 'there is no window to fill')
      assert.deepStrictEqual(yield* Stream.runCollect(client.status), [], 'no connection status is streamed')
      assert.deepStrictEqual(yield* Stream.runCollect(client.generations), [], 'no generation is followed')
    }),
  )

  it.effect('two streams run at once on their own call ids: neither sees the other deliveries', () =>
    Effect.gen(function* () {
      const archive = yield* archiveOf('thread-turn.notrereplay')
      const replay = yield* connectionFor(archive)
      const client = replayTransport({ connection: replay.connection })
      // The archive opens with the page's context read, then the two Subscriptions: claims follow the recorded order.
      yield* client.invoke(agentsList, {})
      yield* Effect.scoped(
        Effect.gen(function* () {
          // Both open before either reads, which is the page's own shape: two Subscriptions, one thread, interleaved.
          const watches = yield* Stream.toPull(client.stream(messagesWatch, { thread: 't1' }))
          const events = yield* Stream.toPull(client.stream(agentEvents, { threadId: 't1' }))
          const tags = (chunk: ReadonlyArray<{ readonly _tag: string }>) => chunk.map(event => event._tag)
          // An agent event arrives as a delivery: the recorded event and the cursor it came from.
          const progress = (chunk: ReadonlyArray<{ readonly _tag: string; readonly event?: { readonly _tag: string } }>) =>
            chunk.map(delivery => delivery.event?._tag ?? delivery._tag)
          assert.deepStrictEqual(tags(yield* watches), ['Snapshot'], 'the replay is the only source of the thread')
          assert.deepStrictEqual(progress(yield* events), ['StepStarted'])
          assert.deepStrictEqual(tags(yield* watches), ['Delta'], 'the posted answer arrives on its own stream')
          assert.deepStrictEqual(progress(yield* events), ['TextDelta'], 'the live preview keeps its deltas')
          assert.deepStrictEqual(progress(yield* events), ['TextDelta'])
          assert.deepStrictEqual(progress(yield* events), ['TurnFinished'])
        }),
      )
    }),
  )

  it.effect('a call this recording does not answer fails with the divergence, not live data', () =>
    Effect.gen(function* () {
      const archive = yield* archiveOf('thread-turn.notrereplay')
      const replay = yield* connectionFor(archive)
      const client = replayTransport({ connection: replay.connection })
      yield* client.invoke(agentsList, {})
      // `runs.list` was recorded, but not here: the next record is the messages.watch call, so the replay names the drift.
      const failure = yield* client.invoke(runsList, { threadId: 't1', limit: 1 }).pipe(Effect.flip)
      assert.instanceOf(failure, ResolutionError)
      assert.include(failure.message, 'the replay diverged at operation (mismatch')
      assert.include(failure.hint, 'make the same action as the recording')
      assert.notInclude(failure.message, 't1', 'the error names shapes, never payload values')
    }),
  )

  it.effect('playback never opens a socket or a fetch', () =>
    Effect.gen(function* () {
      const archive = yield* archiveOf('thread-turn.notrereplay')
      const replay = yield* connectionFor(archive)
      const client = replayTransport({ connection: replay.connection })
      const touched = yield* Ref.make<ReadonlyArray<string>>([])
      const original = { fetch: globalThis.fetch, WebSocket: globalThis.WebSocket }
      // A live transport would construct one of these; a stub that records and throws proves none is reached.
      Object.defineProperty(globalThis, 'fetch', {
        configurable: true,
        value: () => {
          Effect.runSync(Ref.update(touched, seen => [...seen, 'fetch']))
          throw new Error('a replay reached the network')
        },
      })
      Object.defineProperty(globalThis, 'WebSocket', {
        configurable: true,
        value: class {
          constructor() {
            Effect.runSync(Ref.update(touched, seen => [...seen, 'WebSocket']))
            throw new Error('a replay opened a socket')
          }
        },
      })
      yield* Effect.ensuring(
        Effect.gen(function* () {
          yield* client.invoke(agentsList, {})
          yield* client.stream(messagesWatch, { thread: 't1' }).pipe(Stream.take(2), Stream.runCollect)
          yield* client.stream(agentEvents, { threadId: 't1' }).pipe(Stream.take(4), Stream.runCollect)
        }),
        Effect.sync(() => {
          Object.defineProperty(globalThis, 'fetch', { configurable: true, value: original.fetch })
          Object.defineProperty(globalThis, 'WebSocket', { configurable: true, value: original.WebSocket })
        }),
      )
      assert.deepStrictEqual(yield* Ref.get(touched), [])
    }),
  )
})
