import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { definePlugin } from '@notrecode/kernel/plugin'
import { builtin } from '@notrecode/runtime'
import { messagesList, messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { Effect, Schema } from 'effect'
import { agentsRemoteRun, agentsShare, peersDiscover } from '../src/contracts.ts'
import { nodeFederationLayer } from '../src/platform.ts'
import { ResourceIds } from '../src/resources.ts'
import { startAgentInstallation } from './agent-installation.ts'
import { as, text } from './harness.ts'

/**
 * The reply a shared run answers with is the thread's last agent text. That read walked the whole thread the two
 * installations share — every page of it, tool results and all — to keep one message; on a 600 × 20 kB thread it is
 * 12 MB for one answer (`.tmp/sync-s6/2026-12-20/`). The tail of the thread, clipped to text, is all it needs.
 */

/** The largest answer the reply read may carry. */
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

/** 20 kB of text, the size of one real tool result. */
const heavy = (index: number) => `message ${index}: ${'the reader under test walks this thread once per turn. '.repeat(430)}`

describe('federation: the reply a shared run answers with', () => {
  it.live(
    'reads the tail of the shared thread, clipped to text, not its whole history',
    () => {
      const reads: Array<Read> = []
      const recorder = builtin({
        id: 'fixture-page-recorder',
        description: 'Records what every messages.list call asked for and answered, in tests.',
        enabledByDefault: true,
        config: Schema.Struct({}),
        plugins: () => [pageRecorder(reads)],
      })

      return Effect.gen(function* () {
        const b = yield* startAgentInstallation({ name: 'b', turns: [{ text: ['Reviewed.'] }], builtins: [recorder] })
        const a = yield* startAgentInstallation({ name: 'a', turns: [{ text: ['Reviewed.'] }] })
        const alice = yield* a.participant('alice')
        const shared = yield* b.kernel.invoke(agentsShare, { agent: 'default', with: alice.id, scope: 'invoke' })
        yield* a.kernel.invoke(peersDiscover, { url: b.url, accept: true }).pipe(as(alice))

        const thread = yield* a.kernel.invoke(threadsCreate, { title: 'a long shared thread' }).pipe(as(alice))
        const resource = ResourceIds.of({ owner: a.did, thread: thread.id })
        yield* Effect.forEach(
          Array.from({ length: 40 }, (_, index) => heavy(index)),
          body => a.kernel.invoke(messagesSend, { thread: resource, parts: [text(body)] }).pipe(as(alice)),
        )
        yield* a.kernel.invoke(messagesSend, { thread: resource, parts: [text('review the schema change')] }).pipe(as(alice))
        reads.length = 0

        const run = yield* a.kernel.invoke(agentsRemoteRun, { agent: shared.resource, thread: resource }).pipe(as(alice))
        assert.strictEqual(run.state, 'completed')
        assert.strictEqual(run.reply, 'Reviewed.', "the answer is the thread's newest agent text")

        const replyReads = reads.filter(read => read.input.view === 'text')
        assert.isNotEmpty(replyReads, 'the reply is read from the tail of the thread, clipped to text')
        for (const read of replyReads) assert.isAtMost(read.bytes, cap, `the reply read answered ${read.bytes} bytes (limit ${read.input.limit ?? 'none'})`)
      }).pipe(Effect.scoped, Effect.provide(nodeFederationLayer))
    },
    30_000,
  )
})
