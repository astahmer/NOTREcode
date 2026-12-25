import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { CurrentInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { human } from '@notrecode/kernel-test/invocation'
import { type Message, messagesList } from '@notrecode/threads/contracts'
import { Effect } from 'effect'
import { BackgroundJobs, finishedLingerMs } from '../src/background-jobs.ts'

const agent = { kind: 'agent', id: 'agent:claude-code', installation: null } as const

/** The same numbers on every run (mulberry32), so a failure names its seed. */
const randomOf = (seed: number) => {
  let state = seed
  return (below: number) => {
    state = (state + 0x6d2b79f5) | 0
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state)
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed
    return ((mixed ^ (mixed >>> 14)) >>> 0) % below
  }
}

/** Every call has its own id, as a CLI gives it; a result answers a recent call, and an end may come for any earlier one. */
const partsOf = (random: (below: number) => number, seq: number, earlier: ReadonlyArray<Message>): Message['parts'] => {
  const callsOf = (messages: ReadonlyArray<Message>) =>
    messages.flatMap(message => message.parts.flatMap(part => (part._tag === 'ToolCall' ? [part.callId] : [])))
  const recent = callsOf(earlier.slice(-60))
  const every = callsOf(earlier)

  return Array.from({ length: 1 + random(3) }, (_, index): Message['parts'][number] => {
    const callId = `call-${String(seq)}-${String(index)}`
    const answered = recent[random(Math.max(1, recent.length))] ?? 'call-nobody-made'
    const ended = every[random(Math.max(1, every.length))] ?? 'call-nobody-made'
    const described = random(2) === 0 ? {} : { description: `what ${callId} does\nand more` }
    const kinds: ReadonlyArray<Message['parts'][number]> = [
      {
        _tag: 'ToolCall',
        callId,
        tool: 'Bash',
        input: { command: `run ${callId} ${'x'.repeat(random(200))}`, ...described, run_in_background: random(2) === 0 },
      },
      { _tag: 'ToolCall', callId, tool: 'Monitor', input: { command: `watch ${callId}`, ...described } },
      { _tag: 'ToolCall', callId, tool: 'Read', input: { path: 'a.ts' } },
      { _tag: 'ToolResult', callId: answered, output: { text: 'so far\nCommand moved to the background (ID: b1)' }, isError: false },
      {
        _tag: 'ToolResult',
        callId: ended,
        output: { status: random(2) === 0 ? 'completed' : 'failed', summary: `ended with exit code ${String(random(3))}` },
        isError: false,
      },
      { _tag: 'ToolResult', callId: ended, output: { status: 'stopped' }, isError: false },
      { _tag: 'ToolResult', callId: answered, output: 'ok', isError: false },
    ]

    return kinds[random(kinds.length)] ?? { _tag: 'Text', text: 'words' }
  })
}

interface Held {
  messages: ReadonlyArray<Message>
}

/** The thread's messages from memory: the paging `messages.list` promises, over a list the test grows. */
const listing = (held: Held) =>
  definePlugin({
    id: 'fixture-messages',
    version: '1.0.0',
    operations: [messagesList],
    setup: Effect.succeed([
      contribute(messagesList).impl({
        name: 'memory',
        run: input =>
          Effect.sync(() => {
            const cursor = input.cursor
            const ordered = input.order === 'desc' ? held.messages.toReversed() : held.messages
            const after = cursor === undefined ? ordered : ordered.filter(message => (input.order === 'desc' ? message.seq < cursor : message.seq > cursor))
            const messages = after.slice(0, input.limit ?? 100)

            return { messages, next: after.length > messages.length ? (messages.at(-1)?.seq ?? null) : null }
          }),
      }),
    ]),
  })

describe('background jobs read as a thread grows', () => {
  it.effect('answer what a read of the whole thread answers, after any growth', () =>
    Effect.forEach(
      Array.from({ length: 12 }, (_, seed) => seed),
      seed =>
        Effect.gen(function* () {
          const random = randomOf(seed)
          const held: Held = { messages: [] }
          const kernel = yield* makeKernel([listing(held)])
          const reader = BackgroundJobs.make()
          let at = 1_000
          let life = 0
          for (let round = 0; round < 40; round += 1) {
            // Mostly a message or two, at times more than one short page, and once a new thread under the same id.
            if (round === 30) {
              held.messages = held.messages.slice(0, 5)
              life += 1
            }
            const added = random(8) === 0 ? 101 + random(60) : random(4)
            for (let index = 0; index < added; index += 1) {
              const seq = (held.messages.at(-1)?.seq ?? 0) + 1
              at += random(20_000)
              const id = `m-${String(life)}-${String(seq)}`
              held.messages = [
                ...held.messages,
                { id, thread: 't', seq, author: agent, parts: partsOf(random, seq, held.messages), onBehalfOf: null, correlationId: id, at },
              ]
            }
            const rowsAt = yield* reader.read('t').pipe(Effect.provideService(Kernel, kernel), Effect.provideService(CurrentInvocation, human('alice')))
            for (const followed of [true, false])
              assert.deepStrictEqual(rowsAt(at, followed), BackgroundJobs.of(held.messages, at, followed), `seed ${String(seed)}, round ${String(round)}`)
          }
        }).pipe(Effect.scoped),
      { discard: true },
    ),
  )

  it.effect('a dev server stays listed after 300 later messages, and leaves the list once it ended', () =>
    Effect.gen(function* () {
      const held: Held = { messages: [] }
      const kernel = yield* makeKernel([listing(held)])
      const reader = BackgroundJobs.make()
      const add = (at: number, parts: Message['parts']) => {
        const seq = held.messages.length + 1
        const id = `m-${String(seq)}`
        held.messages = [...held.messages, { id, thread: 't', seq, author: agent, parts, onBehalfOf: null, correlationId: id, at }]
      }
      const listed = (now: number) =>
        reader.read('t').pipe(
          Effect.provideService(Kernel, kernel),
          Effect.provideService(CurrentInvocation, human('alice')),
          Effect.map(rowsAt => rowsAt(now, true).map(row => [row.id, row.mark])),
        )
      const started = (callId: string): Message['parts'][number] => ({
        _tag: 'ToolCall',
        callId,
        tool: 'Bash',
        input: { command: callId, run_in_background: true },
      })
      const ended = (callId: string): Message['parts'][number] => ({ _tag: 'ToolResult', callId, output: { status: 'completed', summary: '' }, isError: false })
      // Started by one message; the build ends and leaves the list long before the dev server does.
      add(1_000, [started('dev'), started('build')])
      add(1_000, [ended('build')])
      const later = 1_000 + finishedLingerMs + 1
      assert.deepStrictEqual(yield* listed(1_000), [
        ['dev', 'running'],
        ['build', 'passed'],
      ])
      for (const batch of [90, 90, 90, 150, 90]) {
        for (let index = 0; index < batch; index += 1) add(later, [{ _tag: 'Text', text: 'a busy thread' }])
        assert.deepStrictEqual(yield* listed(later), [['dev', 'running']])
      }
      add(later, [ended('dev')])
      assert.deepStrictEqual(yield* listed(later), [['dev', 'passed']])
      assert.deepStrictEqual(yield* listed(later + finishedLingerMs + 1), [])
    }).pipe(Effect.scoped),
  )
})
