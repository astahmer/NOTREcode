import * as NodeServices from '@effect/platform-node/NodeServices'
import type { Message, MessagePart, ThreadExport } from '../../../plugins/threads/src/contracts.ts'
import { threadExportFormat } from '../../../plugins/threads/src/contracts.ts'
import { Console, Effect, FileSystem, Path, Stdio } from 'effect'

/**
 * The threads the payload bench weighs, built from this checkout so every byte is a real one: tool results hold the
 * lines of real files (numbered as `fs.read` numbers them), prompts are typed by a person, and the model's text is the
 * shape a turn streams. A fixture is a `threads.export` document, so `threads.import` seeds a scratch home with it
 * instead of a model call.
 *
 * A thread is one `messages.watch` snapshot: the payload this bench exists for. Sizes follow a real thread's: most
 * messages are short, a read of a source file carries a few KB, a handful carry tens of KB.
 *
 *   node verification/bench/payload/transcripts.ts [--messages 10000] [--out verification/bench/payload/.cache/thread-10000.json] [--shape mixed|tools|text]
 */

type Shape = 'mixed' | 'tools' | 'text'

interface Options {
  readonly messages: number
  readonly out: string
  readonly shape: Shape
}

const parse = (args: ReadonlyArray<string>): Options => {
  const flag = (name: string) => {
    const index = args.indexOf(name)
    return index === -1 ? undefined : args[index + 1]
  }
  const shape = flag('--shape')
  return {
    messages: Number(flag('--messages') ?? 10_000),
    out: flag('--out') ?? 'verification/bench/payload/.cache/thread-10000.json',
    shape: shape === 'tools' || shape === 'text' ? shape : 'mixed',
  }
}

/** The files a turn reads, biggest first: a source file's lines are what a real tool result carries. */
const readingList = [
  'packages/transport/src/server.ts',
  'packages/transport/src/client.ts',
  'plugins/threads/src/contracts.ts',
  'apps/web/src/web/views/thread-view.ts',
  'AGENTS.md',
  'PRINCIPLES.md',
  'packages/sdk/src/client.ts',
  'plugins/threads/src/portable.ts',
  'packages/transport/src/protocol.ts',
  'apps/web/src/bundle-size.ts',
] as const

const prompts = [
  'Open the transport server and tell me how a WebSocket frame is decoded.',
  'Why does the client resubscribe after a lag?',
  'What does messages.watch send when the thread already has history?',
  'Summarise the thread contracts in one paragraph.',
  'Find every place that encodes a ServerFrame.',
  'ok',
  'Which file holds the connection limits?',
  'Looks good, now measure it.',
  'Add a test for the lagged stream.',
  'Can you check whether the snapshot is paged anywhere?',
] as const

const answers = [
  'The server decodes one frame per WebSocket message, so the whole history of a thread arrives as a single element of the snapshot stream and the browser has to parse it before it can draw anything.',
  'Because the server ends a stream whose consumer fell behind: the client resubscribes from the last cursor it received, which is cheaper than holding an unbounded buffer on the server.',
  'It sends every message after the input cursor in one Snapshot element, then one Delta per new message. Resuming with the last cursor replays nothing.',
  'Every thread operation is an Effect operation declared in the contracts module: reads are queries, writes are mutations, and messages.watch is the subscription the web UI opens.',
  'Encoding happens in the transport protocol module and in the client, both through the same Schema codec so a frame and its decoded value cannot drift apart.',
  'The limits live with the connection handshake: the server advertises what a client may send and the client refuses locally what the server would refuse.',
] as const

const narrative = [
  'Reading the file now.',
  'That matches what I saw in the contracts.',
  'Two places need the change.',
  'Let me check the other caller.',
  'Here is the diff I would make.',
  'Running the focused test next.',
  'That confirms it.',
  'I would keep the shape and change only the encoding.',
] as const

/** Deterministic: the same fixture, byte for byte, on every run and every machine. */
const random = (seed: number) => () => {
  seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648
  return seed / 2_147_483_648
}

const pick = <A>(values: ReadonlyArray<A>, next: () => number): A => values[Math.floor(next() * values.length)]!

/** A source file's lines, numbered the way `fs.read` prints them. */
const numbered = (lines: ReadonlyArray<string>, limit: number) =>
  lines
    .slice(0, limit)
    .map((line, index) => `${index + 1}: ${line}`)
    .join('\n')

const program = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const options = parse(yield* (yield* Stdio.Stdio).args)
  const repo = path.resolve(import.meta.dirname, '../../..')
  const sources = new Map<string, ReadonlyArray<string>>()
  for (const file of readingList) {
    const text = yield* fs.readFileString(path.join(repo, file)).pipe(Effect.orElseSucceed(() => ''))
    sources.set(file, text.split('\n'))
  }

  const next = random(7)
  const now = 1_795_900_000_000
  const participant = { id: 'local', kind: 'human' as const, installation: null }
  const agent = { id: 'agent:builder', kind: 'agent' as const, installation: null }
  const thread = {
    id: 'th-long',
    title: 'Long thread',
    project: repo,
    createdBy: participant,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    forkedFrom: null,
    importedFrom: null,
  }
  const messages: Array<Message> = []
  const post = (author: typeof participant | typeof agent, parts: ReadonlyArray<MessagePart>) => {
    const seq = messages.length + 1
    messages.push({
      id: `m${seq}`,
      thread: thread.id,
      seq,
      parts: [...parts],
      author,
      onBehalfOf: null,
      correlationId: `turn-${Math.ceil(seq / 4)}`,
      at: now + seq * 1_000,
    })
  }

  const toolShare = options.shape === 'text' ? 0 : options.shape === 'tools' ? 0.9 : 0.55
  while (messages.length < options.messages) {
    post(participant, [{ _tag: 'Text', text: pick(prompts, next) }])
    for (let step = 0; step < 3 && messages.length < options.messages; step++) {
      const tool = next() < toolShare
      if (tool && messages.length + 2 <= options.messages) {
        const file = pick(readingList, next)
        const lines = sources.get(file) ?? []
        const callId = `call-${messages.length}`
        post(agent, [{ _tag: 'ToolCall', callId, tool: 'read', input: { path: file } }])
        /** Long windows a few times per thousand, as a real transcript has: a whole file pasted back. */
        const long = next() < 0.01
        post(agent, [
          {
            _tag: 'ToolResult',
            callId,
            output: {
              path: file,
              content: numbered(lines, long ? lines.length : 10 + Math.floor(next() * 30)),
              startLine: 1,
              endLine: long ? lines.length : 80,
              totalLines: lines.length,
              note: null,
            },
            isError: false,
          },
        ])
        continue
      }
      const text = Array.from({ length: 1 + Math.floor(next() * 4) }, () => pick(answers, next)).join(' ')
      const reply = next() < 0.4 ? `${pick(narrative, next)} ${text}` : text
      post(agent, [{ _tag: 'Text', text: reply }])
    }
  }

  const document: ThreadExport = { format: threadExportFormat, version: 1, exportedAt: now, thread, messages: messages.slice(0, options.messages) }
  const text = JSON.stringify(document)
  yield* fs.makeDirectory(path.dirname(path.resolve(options.out)), { recursive: true })
  yield* fs.writeFileString(path.resolve(options.out), text)
  const sizes = messages.map(message => JSON.stringify(message).length).toSorted((left, right) => left - right)
  yield* Console.log(
    `${options.shape}: ${messages.length} messages, ${text.length} B export, median ${sizes[Math.floor(sizes.length / 2)]} B, largest ${sizes.at(-1)} B → ${options.out}`,
  )
})

await Effect.runPromise(program.pipe(Effect.provide(NodeServices.layer)))
