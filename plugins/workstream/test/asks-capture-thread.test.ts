import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { temporaryDatabase } from '@notrecode/kernel-test/database'
import { human } from '@notrecode/kernel-test/invocation'
import { makeThreadsPlugin, threadsPlugin } from '@notrecode/threads'
import { type MessagePart, messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { Effect, Fiber, FileSystem, Path } from 'effect'
import { SqlClient } from 'effect/sql'
import { TestClock } from 'effect/testing'
import { workstreamAsksCapture, workstreamThread } from '../src/contracts.ts'
import { workstreamPlugin } from '../src/plugin.ts'

/**
 * `workstream.asks.capture` without `messages` reads the thread itself, against the real threads plugin: the words and
 * the comments a person sent, never an agent's mail or the passage they quoted, and whether each message was answered.
 */

const database = temporaryDatabase('capture-thread.db')
const alice = human('alice')
const agent: Invocation = {
  participant: { id: 'claude', kind: 'agent', onBehalfOf: { id: 'alice', kind: 'human' } },
  scope: {},
  correlationId: 'corr-run',
}
const asks = ['---', 'work: workstream', 'id: ws102030', '---', '# Asks', ''].join('\n')
const said = (text: string): MessagePart => ({ _tag: 'Text', text })

/** After one message of a person, thousands of an agent's, so the thread's older messages are not worked out at its first read. */
const longAnswer = (thread: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    yield* sql`WITH RECURSIVE n(seq) AS (SELECT 2 UNION ALL SELECT seq + 1 FROM n WHERE seq < 3000)
      INSERT INTO messages (id, thread_id, seq, parts, author, on_behalf_of, chain, correlation_id, at)
      SELECT ${thread} || '-m' || seq, ${thread}, seq, json_array(json_object('_tag', 'Text', 'text', 'Working')),
        ${JSON.stringify({ id: 'claude', kind: 'agent', installation: null })}, NULL, NULL, 'c' || seq, seq FROM n`
  })

const makeSetup = (threads: typeof threadsPlugin) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const root = yield* fs.makeTempDirectoryScoped()
    const file = path.join(root, 'plans', 'work', 'asks.md')
    yield* fs.makeDirectory(path.dirname(file), { recursive: true })
    yield* fs.writeFileString(file, asks)
    const kernel = yield* makeKernelWithBus([threads, workstreamPlugin()])
    const thread = yield* kernel.invoke(threadsCreate, { title: 'Asks' }).pipe(withInvocation(alice))
    const post = (parts: ReadonlyArray<MessagePart>, as: Invocation) => kernel.invoke(messagesSend, { thread: thread.id, parts }).pipe(withInvocation(as))

    return { kernel, root, file, thread: thread.id, post }
  })
const setup = makeSetup(threadsPlugin)

describe('workstream.asks.capture from a thread', () => {
  it.effect('records the newest message of a person in one call from inside the thread', () =>
    Effect.gen(function* () {
      const { kernel, root, file, thread, post } = yield* setup
      yield* post([said('Rename the save button to Keep')], alice)
      yield* post([said('Renamed it.')], agent)
      const newest = yield* post(
        [
          said('Show the landing queue in the sidebar'),
          { _tag: 'Text', audience: 'agent', text: 'Context a plugin added for the agent' },
          { _tag: 'Extension', kind: 'quote', data: { text: 'The passage they selected', comment: 'This border is too heavy', messageId: '' } },
        ],
        alice,
      )
      yield* post([said('Please review my change when you can')], { ...agent, participant: { id: 'lead', kind: 'mcp' } })

      const view = yield* kernel.invoke(workstreamAsksCapture, { root, apply: true }).pipe(withInvocation({ ...agent, scope: { thread } }))
      const seen = `#${String(newest.seq)}`
      assert.deepStrictEqual(
        view.proposed.map(proposal => [proposal.text, proposal.seen]),
        [
          ['This border is too heavy', seen],
          ['Show the landing queue in the sidebar', seen],
        ],
      )
      assert.strictEqual(view.written.length, 2)
      const fs = yield* FileSystem.FileSystem
      assert.include(yield* fs.readFileString(file), 'Show the landing queue in the sidebar')
      assert.deepStrictEqual([...view.linked].sort(), view.written.map(entry => entry.id).sort(), 'the calling thread works on them')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.provide(database)),
  )

  it.effect('keeps only the words a person added to a question card, never the question or a plain choice', () =>
    Effect.gen(function* () {
      const { kernel, root, thread, post } = yield* setup
      const remark = 'ok, is there a way to keep it open for "us" only? .. that would be nice. megacook this.'
      const cards = [
        '3 answers, sent together:',
        '[answer] Question q-1 (“The clean-up is off. It would remove old folders. May I switch it on (once proven)?”): Yes, once that is proven.',
        `[answer] Question q-2 (“Your vault can now lock itself. How long should it stay open?”): Do not change it, “${remark}”.`,
        '[late answer] Question q-3 (“The change belongs in a public repository. May it be published?”) expired before the user answered: “- Publish the change today\n- Make the time a setting”.',
      ].join('\n\n')
      yield* post([said(cards)], alice)
      const texts = (view: { readonly proposed: ReadonlyArray<{ readonly text: string }> }) => view.proposed.map(proposal => proposal.text)
      const wanted = [remark, 'Publish the change today', 'Make the time a setting']
      assert.deepStrictEqual(texts(yield* kernel.invoke(workstreamAsksCapture, { root, thread }).pipe(withInvocation(alice))), wanted)
      const passed = kernel.invoke(workstreamAsksCapture, { root, messages: [{ seq: 9, text: cards }] }).pipe(withInvocation(alice))
      assert.deepStrictEqual(texts(yield* passed), wanted, 'the same for a message handed over as text')

      yield* post([said('[answer] Question q-4 (“Which colour should the border have?”): The lighter grey one.')], alice)
      assert.deepStrictEqual(texts(yield* kernel.invoke(workstreamAsksCapture, { root, thread }).pipe(withInvocation(alice))), [])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.provide(database)),
  )

  it.effect('reads every message after the cursor and says which were answered', () =>
    Effect.gen(function* () {
      const { kernel, root, thread, post } = yield* setup
      const first = yield* post([said('Rename the save button to Keep')], alice)
      const second = yield* post([said('Make the thread list denser')], alice)
      yield* post([said('The list is denser now.')], agent)
      const third = yield* post([said('Add a filter for archived threads')], alice)

      const view = yield* kernel.invoke(workstreamAsksCapture, { root, thread, cursor: first.seq }).pipe(withInvocation(alice))
      assert.strictEqual(view.applied, false)
      assert.deepStrictEqual(
        view.read?.messages.map(message => [message.seq, message.answered]),
        [
          [second.seq, true],
          [third.seq, false],
        ],
      )
      assert.strictEqual(view.read?.more, 0)
      assert.deepStrictEqual(
        view.proposed.map(proposal => proposal.text),
        ['Make the thread list denser', 'Add a filter for archived threads'],
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.provide(database)),
  )

  it.effect('links the asks to the thread it read, not to the thread that called', () =>
    Effect.gen(function* () {
      const { kernel, root, thread, post } = yield* setup
      yield* post([said('Add a filter for archived threads')], alice)
      const caller = yield* kernel.invoke(threadsCreate, { title: 'Triage' }).pipe(withInvocation(alice))
      const capture = kernel.invoke(workstreamAsksCapture, { root, thread, apply: true }).pipe(withInvocation({ ...agent, scope: { thread: caller.id } }))
      const nodesOf = (threadId: string) => Effect.map(kernel.invoke(workstreamThread, { threadId }), view => view.nodes.map(node => node.id))

      const first = yield* capture
      const ids = first.written.map(entry => entry.id)
      assert.strictEqual(ids.length, 1)
      assert.deepStrictEqual(first.linked, ids)
      assert.strictEqual(first.read?.thread, thread)
      assert.deepStrictEqual(yield* nodesOf(thread), ids)
      assert.deepStrictEqual(yield* nodesOf(caller.id), [])

      const again = yield* capture
      assert.deepStrictEqual([again.written, again.linked, again.read?.thread], [[], [], thread], 'a second read adds nothing and still says what it read')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.provide(database)),
  )

  // Real time: the filling and the next try take turns.
  it.live('waits for a long thread that is still worked out, instead of finding nothing', () =>
    Effect.gen(function* () {
      const { kernel, root, thread, post } = yield* makeSetup(makeThreadsPlugin({ turnFill: { pause: 0, calm: 0, resumeAfter: 0 } }))
      yield* post([said('Show the landing queue in the sidebar')], alice)
      yield* longAnswer(thread)
      const view = yield* kernel.invoke(workstreamAsksCapture, { root, thread }).pipe(withInvocation(alice))
      assert.deepStrictEqual(
        view.read?.messages.map(message => [message.seq, message.answered]),
        [[1, true]],
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.provide(database)),
  )

  it.effect('says that older messages are still being added when that takes too long', () =>
    Effect.gen(function* () {
      const { kernel, root, thread, post } = yield* makeSetup(makeThreadsPlugin({ turnFill: { pause: '1 hour', calm: 0, resumeAfter: '1 hour' } }))
      yield* post([said('Show the landing queue in the sidebar')], alice)
      yield* longAnswer(thread)
      const asked = yield* Effect.forkChild(Effect.flip(kernel.invoke(workstreamAsksCapture, { root, thread }).pipe(withInvocation(alice))))
      while (asked.pollUnsafe() === undefined) {
        yield* TestClock.adjust('500 millis')
        yield* Effect.yieldNow
      }
      assert.include(String((yield* Fiber.join(asked)).message), 'still being added')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.provide(database)),
  )

  it.effect('names the way out when no thread can be read', () =>
    Effect.gen(function* () {
      const { kernel, root } = yield* setup
      const outside = yield* Effect.flip(kernel.invoke(workstreamAsksCapture, { root }).pipe(withInvocation(alice)))
      assert.include(String(outside.message), 'no thread given')
      const unknown = yield* Effect.flip(kernel.invoke(workstreamAsksCapture, { root, thread: 'missing' }).pipe(withInvocation(alice)))
      assert.include(String(unknown.message), 'could not be read')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.provide(database)),
  )
})
