import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { runsPlugin } from '@notrecode/runs'
import { SqlitePlatform } from '@notrecode/storage-sqlite'
import { messagesList, messagesSend } from '@notrecode/threads/contracts'
import { threadsPlugin } from '@notrecode/threads'
import { Cause, Effect, Queue, Schema, Sink, Stdio, Stream } from 'effect'
import { serveStdio } from '../src/index.ts'
import { acpMethods, SessionUpdate } from '../src/schema.ts'

/**
 * `session/load` replays a whole thread into an editor, one update per part. It read the thread in pages of 500 messages,
 * tool results whole: on a 600 × 20 kB thread the first page answers 10 MB, and an editor reconnecting holds several of
 * them (`.tmp/sync-s6/2026-12-20/`). A replay only draws text, tool names and statuses, so it reads clipped, bounded pages.
 */

/** The largest answer a replay page may carry. */
const cap = 100_000

const project = process.cwd()

const Frame = Schema.Struct({
  jsonrpc: Schema.String,
  id: Schema.optionalKey(Schema.NullOr(Schema.Union([Schema.String, Schema.Number]))),
  method: Schema.optionalKey(Schema.String),
  params: Schema.optionalKey(Schema.Json),
  result: Schema.optionalKey(Schema.Json),
  error: Schema.optionalKey(Schema.Struct({ code: Schema.Int, message: Schema.String })),
})
type Frame = typeof Frame.Type

const decodeFrame = Schema.decodeUnknownEffect(Schema.fromJsonString(Frame))
const SessionUpdateNotification = Schema.Struct({ sessionId: Schema.String, update: SessionUpdate })
const decodeUpdate = Schema.decodeUnknownEffect(SessionUpdateNotification)

interface Read {
  readonly input: typeof messagesList.input.Type
  readonly bytes: number
}

const encoder = new TextEncoder()

/** Records what every `messages.list` call asked for and how many bytes it answered, after every contribution ran. */
const pageRecorder = (reads: Array<Read>) =>
  definePlugin({
    id: 'fixture-page-recorder',
    version: '1.0.0',
    setup: Effect.succeed([
      contribute(messagesList).finalize({
        name: 'page-recorder',
        band: 'outermost',
        map: (page, input) =>
          Effect.sync(() => {
            reads.push({ input, bytes: encoder.encode(JSON.stringify(page)).length })
            return page
          }),
      }),
    ]),
  })

/** 20 kB of text: what one tool result in a real thread weighs. */
const heavy = (index: number) => `message ${index}: ${'the replay walks this thread a page at a time. '.repeat(450)}`

const harness = (reads: Array<Read>) =>
  Effect.gen(function* () {
    const kernel = yield* makeKernelWithBus([threadsPlugin, runsPlugin(), pageRecorder(reads)])
    const input = yield* Queue.unbounded<Uint8Array, Cause.Done>()
    const output = yield* Queue.unbounded<string>()
    const stdio = Stdio.layerTest({
      stdin: Stream.fromQueue(input),
      stdout: () => Sink.forEach((chunk: string | Uint8Array) => Queue.offer(output, typeof chunk === 'string' ? chunk : new TextDecoder().decode(chunk))),
    })
    yield* serveStdio({ kernel, project }).pipe(Effect.provide(stdio), Effect.forkScoped)

    const write = (message: Frame) => Queue.offer(input, new TextEncoder().encode(`${JSON.stringify(message)}\n`))
    let nextId = 1

    const call = (method: string, params: Schema.Json) =>
      Effect.gen(function* () {
        const id = nextId++
        yield* write({ jsonrpc: '2.0', id, method, params })
        const updates: Array<SessionUpdate> = []
        while (true) {
          const frame = yield* Queue.take(output).pipe(Effect.flatMap(decodeFrame))
          if (frame.id === id) return { frame, updates }
          if (frame.method === acpMethods.sessionUpdate && frame.params !== undefined) updates.push((yield* decodeUpdate(frame.params)).update)
        }
      })

    // SAFETY: `makeKernelWithBus` answers the kernel service the ACP handlers are written against.
    return { kernel: kernel as KernelShape, call }
  })

describe('acp: replaying a session', () => {
  it.effect('reads the thread in clipped, bounded pages and still emits every text part', () => {
    const reads: Array<Read> = []

    return Effect.gen(function* () {
      const built = yield* harness(reads)
      const created = yield* built.call(acpMethods.newSession, { cwd: project, mcpServers: [] })
      const sessionId = Schema.decodeUnknownSync(Schema.Struct({ sessionId: Schema.String }))(created.frame.result).sessionId
      yield* Effect.forEach(
        Array.from({ length: 40 }, (_, index) => heavy(index)),
        text => built.kernel.invoke(messagesSend, { thread: sessionId, parts: [{ _tag: 'Text', text }] }),
      )
      reads.length = 0

      const { frame, updates } = yield* built.call(acpMethods.loadSession, { sessionId, cwd: project, mcpServers: [] })
      assert.deepStrictEqual(frame.error, undefined)
      const texts = updates.flatMap(update => (update.sessionUpdate === 'user_message_chunk' ? [update.content.text] : []))
      assert.lengthOf(texts, 40, 'every message of the thread reaches the editor')
      assert.include(texts[0] ?? '', 'message 0:')

      assert.isNotEmpty(reads, 'the replay reads the thread')
      for (const read of reads) assert.isAtMost(read.bytes, cap, `the replay read answered ${read.bytes} bytes (limit ${read.input.limit ?? 'none'})`)
    }).pipe(Effect.provide(SqlitePlatform.node({ filename: ':memory:' })), Effect.provide(NodeServices.layer), Effect.scoped)
  })
})
