import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { messagesList, messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { Effect } from 'effect'
import { agentRun } from '../src/index.ts'
import { scratch, session } from './harness.ts'

/**
 * A turn's own work reads the thread's end: the model it last ran on, its newest answer. Every message of a busy thread
 * weighs about 20 kB, so a page of 500 of them answers 10 MB — measured on a scratch home as `messages.list` p95 of
 * 461 kB for these reads (`.tmp/sync-s6/2026-12-20/`). Reading the end of a thread means a small page from its end.
 */

/** The largest answer one of a turn's reads from the thread's end may carry. */
const cap = 100_000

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

/** 20 kB of text, the size of one real tool result or a long answer. */
const heavy = (index: number) => `message ${index}: ${'the reader under test walks this thread once per turn. '.repeat(430)}`

const turn = () =>
  it.live(
    "an established turn reads the thread's end in pages under 100 kB, never a whole history",
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const reads: Array<Read> = []
        yield* session(
          {
            home: dirs.home,
            workspace: dirs.workspace,
            agentLoop: { defaultModel: 'scripted/default' },
            turns: [{ text: ['done'] }, { text: ['done again'] }],
            plugins: [pageRecorder(reads)],
          },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const thread = (yield* kernel.invoke(threadsCreate, { title: 'a long thread' })).id
            yield* Effect.forEach(
              Array.from({ length: 40 }, (_, index) => heavy(index)),
              text => kernel.invoke(messagesSend, { thread, parts: [{ _tag: 'Text', text }] }),
            )
            const answer = (text: string) =>
              Effect.gen(function* () {
                yield* kernel.invoke(messagesSend, { thread, parts: [{ _tag: 'Text', text }] })
                yield* kernel.invoke(agentRun, { threadId: thread, wait: true })
              })
            // The thread's first turn has no earlier answer to find, so its scan is the whole thread; from then on the
            // answer it looks for sits at the end.
            yield* answer('answer me')
            reads.length = 0

            yield* answer('and again')

            const fromTheEnd = reads.filter(read => read.input.order === 'desc')
            // The model the thread last ran on: only the messages that carry a change are read, so the page is the part.
            const modelRead = fromTheEnd.filter(read => read.input.extension !== undefined)
            assert.isNotEmpty(modelRead, 'a turn reads the model the thread last ran on')
            for (const read of modelRead) assert.isAtMost(read.bytes, 5_000, `the model change read answered ${read.bytes} bytes`)
            // The agent's newest own answer, which sits at the thread's end: a page of a few messages, never a scan.
            const newestOwn = fromTheEnd.filter(read => read.input.extension === undefined && (read.input.limit ?? Number.POSITIVE_INFINITY) <= 4)
            assert.isNotEmpty(newestOwn, "a turn reads its newest own answer from the thread's end")
            for (const read of newestOwn)
              assert.isAtMost(read.bytes, cap, `the newest-own-answer read answered ${read.bytes} bytes (limit ${read.input.limit})`)
          }),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000,
  )

describe("a turn's reads from the thread's end", () => {
  turn()
})
