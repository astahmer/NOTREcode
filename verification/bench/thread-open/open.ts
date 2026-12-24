/**
 * Opening a thread: what the first open puts on the wire, and what both ends pay to encode, decode and derive it.
 *
 *   node verification/bench/thread-open/open.ts [messages=2000] [tail=0]
 *
 * Seeds a scratch home in `/tmp` with one thread of `messages` messages, each an agent step holding a tool call and a
 * 4 KB tool result plus an attachment reference — the shape of a long real history. Then, over the local channel
 * (which is the kernel boundary the transport wraps), it opens `messages.watch` exactly as a client does and records:
 *
 * - `openBytes`: UTF-8 bytes of the open's elements, JSON-encoded the way the transport puts them in a frame. This is
 *   the 9 MB frame the tracker row is about.
 * - `firstDataMs`: from the stream start to the first element (the snapshot).
 * - `decodeMs`, `deriveMs`: the client side — decode the element with the operation's output codec, then build the
 *   timeline rows the thread view draws (`timelineItems`).
 * - `deltaEncodeFreshUs` against `deltaEncodeSharedUs`: one live delta encoded the way the boundary encodes it, with a
 *   codec built per element (the shape before one shared encoding) against one built once per operation.
 *
 * `tail` is passed as `messages.watch`'s `tail` (the newest N messages only); without it the watch opens on its default
 * newest page. JSON line, no timing assertion.
 */
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Console, Effect, Schema, Stream } from 'effect'
import { FileSystem, Path } from 'effect'
import { timelineItems } from '@notrecode/threads/timeline'
import { localConnection } from '../../../packages/sdk/src/local.ts'
import { messagesSend, messagesWatch } from '../../../plugins/threads/src/contracts.ts'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

const messageCount = Number(globalThis.process?.argv[2] ?? '2000')
const tail = Number(globalThis.process?.argv[3] ?? '0')

/** A tool result the way a real one reads: a file body of a few kilobytes, repeated per call. */
const toolOutput = (index: number) => `${'export const value = 1\n'.repeat(160)}// result ${index}\n`

const round = (value: number) => Math.round(value * 10) / 10

/** Median microseconds per call over `rounds` runs of `calls` calls, after a discarded warm-up. */
const microsPerCall = (run: () => void, calls: number, rounds: number) => {
  run()
  const samples: Array<number> = []
  for (let round = 0; round < rounds; round++) {
    const started = performance.now()
    for (let call = 0; call < calls; call++) run()
    samples.push(((performance.now() - started) * 1000) / calls)
  }
  return Math.round(samples.toSorted((left, right) => left - right)[Math.floor(samples.length / 2)] ?? Number.NaN)
}

const program = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const scratch = path.join('/tmp/notre-thread-open', `open-${WallClock.currentTimeMillis()}`)
  const home = path.join(scratch, 'home')
  yield* fs.makeDirectory(home, { recursive: true })
  yield* Effect.addFinalizer(() => Effect.ignore(fs.remove(scratch, { recursive: true })))

  const connection = localConnection({ home, project: null })
  yield* Effect.addFinalizer(() => Effect.ignore(connection.close))

  const created = yield* connection.invokeEncoded('threads.create', { title: 'Thread open bench', notifyCreator: false })
  // The encoded answer is the thread as it crossed the boundary: decode it here, once, at the caller's edge.
  const threadId = Schema.decodeUnknownSync(Schema.Struct({ id: Schema.String }))(created).id

  const seedStarted = performance.now()
  yield* Effect.forEach(
    Array.from({ length: messageCount }, (_, index) => index),
    index =>
      connection.invoke(messagesSend, {
        thread: threadId,
        parts:
          index % 8 === 0
            ? [
                { _tag: 'Text', text: `Please look at module ${index} and tell me what changed. `.repeat(3) },
                { _tag: 'AttachmentRef', uri: `artifact://bench/${index}`, mediaType: 'text/plain', name: `module-${index}.ts`, size: 4096 },
              ]
            : [
                { _tag: 'Text', text: `Reading module ${index}. `.repeat(4) },
                { _tag: 'ToolCall', callId: `call-${index}`, tool: 'fs.read', input: { path: `/src/module-${index}.ts` } },
                { _tag: 'ToolResult', callId: `call-${index}`, output: toolOutput(index), isError: false },
              ],
      }),
    { concurrency: 1 },
  )
  const seedMs = Math.round(performance.now() - seedStarted)

  const openInput: { readonly thread: string; readonly tail?: number } = tail > 0 ? { thread: threadId, tail } : { thread: threadId }

  /** One open: the first element as the transport sends it, plus the client's decode and derive. */
  const open = Effect.gen(function* () {
    const started = performance.now()
    const encoder = new TextEncoder()
    let bytes = 0
    let elements = 0
    let firstDataMs = Number.NaN
    const encoded: Array<unknown> = []
    yield* connection.streamEncoded('messages.watch', openInput).pipe(
      Stream.take(1),
      Stream.runForEach(element => {
        if (elements === 0) firstDataMs = performance.now() - started
        elements += 1
        bytes += encoder.encode(JSON.stringify(element)).length
        encoded.push(element)
        return Effect.void
      }),
    )
    const decodeOutput = Schema.decodeUnknownEffect(Schema.toCodecJson(messagesWatch.output))
    const decodeStarted = performance.now()
    const decoded = yield* Effect.forEach(encoded, element => decodeOutput(element), { concurrency: 1 })

    const decodeMs = performance.now() - decodeStarted
    const arrived = decoded.flatMap(event => (event._tag === 'Snapshot' ? event.messages : [event.message]))
    const deriveStarted = performance.now()
    const items = timelineItems({
      messages: arrived,
      live: { runId: '', step: 0, text: '', calls: [] },
      toolStatus: {},
      me: 'human:bench',
      defaultAuthor: 'agent:default',
      busy: false,
    })
    const deriveMs = performance.now() - deriveStarted
    return {
      elements,
      messages: arrived.length,
      rows: items.length,
      openBytes: bytes,
      firstDataMs: round(firstDataMs),
      decodeMs: round(decodeMs),
      deriveMs: round(deriveMs),
      arrived,
      encoded,
    }
  })

  // One discarded open: the runtime boots on the first call and the first read compiles its codecs.
  yield* open
  const measured = yield* open

  // One live delta, the way the boundary encodes it: a fresh codec per element against one per operation.
  const last = measured.arrived.at(-1)
  if (last === undefined) return yield* Effect.die(new Error('the open carried no message'))
  const delta = { _tag: 'Delta' as const, message: last, cursor: last.seq }
  const encodeFresh = () => Schema.encodeSync(Schema.toCodecJson(messagesWatch.output))(delta)
  const sharedCodec = Schema.toCodecJson(messagesWatch.output)
  const encodeShared = () => Schema.encodeSync(sharedCodec)(delta)
  const deltaEncodeFreshUs = microsPerCall(encodeFresh, 50, 5)
  const deltaEncodeSharedUs = microsPerCall(encodeShared, 50, 5)

  // The transport reads each element's resume cursor by decoding the element again with a fresh codec
  // (`protocol.ts` `Cursor.ofElement`). On the open's snapshot that is a second decode of the whole page.
  const encodedSnapshot = measured.encoded[0]
  const cursorDecodeStarted = performance.now()
  Schema.decodeUnknownSync(Schema.toCodecJson(messagesWatch.output))(encodedSnapshot)
  const cursorDecodeMs = round(performance.now() - cursorDecodeStarted)

  yield* Console.log(
    JSON.stringify({
      at: new Date().toISOString(),
      entry: 'thread open: messages.watch first element, encoded as the transport frames it',
      messages: messageCount,
      tail: tail > 0 ? tail : 'default',
      seedMs,
      elements: measured.elements,
      openedMessages: measured.messages,
      rows: measured.rows,
      openBytes: measured.openBytes,
      firstDataMs: measured.firstDataMs,
      decodeMs: measured.decodeMs,
      deriveMs: measured.deriveMs,
      deltaEncodeFreshUs,
      deltaEncodeSharedUs,
      cursorDecodeMs,
      hardware: 'AMD Ryzen 7 3800X 8-core (16 threads), WSL2 on Linux 6.18.58.1-microsoft-standard-WSL2, Node 24.22.3, effect 4.1.5',
    }),
  )
}).pipe(Effect.scoped, Effect.provide(NodeServices.layer))

await Effect.runPromise(program)
