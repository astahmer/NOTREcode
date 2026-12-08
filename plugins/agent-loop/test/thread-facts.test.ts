import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Kernel } from '@maocode/kernel'
import { messagesSend, threadsCreate, threadsLink } from '@maocode/threads/contracts'
import { threadsCounts, threadsFacts, threadsMark } from '@maocode/threads/facts'
import { threadsSee } from '@maocode/threads/seen'
import { Deferred, Effect, type Scope } from 'effect'
import { agentRun } from '../src/index.ts'
import { fixtureTools, scratch, session, settled } from './harness.ts'

/** A thread list row's facts, read for a page at once: the agent loop's state and activity, the caller's unread. */

const live = <A, E>(name: string, test: () => Effect.Effect<A, E, NodeServices.NodeServices | Scope.Scope>) =>
  it.live(name, () => Effect.scoped(Effect.provide(test(), NodeServices.layer)), 10_000)

describe('threads.facts', () => {
  live('says which thread works and on what, which one is idle, and what the caller has not read', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const gates = { reached: yield* Deferred.make<void>(), release: yield* Deferred.make<void>() }
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          agentLoop: { agents: [{ id: 'default', model: 'scripted/default', tools: ['fixture.wait'] }] },
          plugins: [fixtureTools(gates)],
          turns: [{ text: ['done quickly'] }, { toolCalls: [{ name: 'fixture_wait', params: {} }] }, { text: ['released'] }],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const start = (title: string) =>
            Effect.gen(function* () {
              const thread = yield* kernel.invoke(threadsCreate, { title })
              const sent = yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: title }] })
              yield* kernel.invoke(threadsSee, { thread: thread.id, seq: sent.seq })
              return { id: thread.id, run: yield* kernel.invoke(agentRun, { threadId: thread.id }) }
            })
          const quick = yield* start('quick')
          yield* settled(quick.run.runId)
          const held = yield* start('held')
          yield* Deferred.await(gates.reached)

          const { facts } = yield* kernel.invoke(threadsFacts, { threads: [quick.id, held.id, 'no-such-thread'] })
          const byId = new Map(facts.map(fact => [fact.thread, fact]))
          assert.deepInclude(byId.get(quick.id), { state: 'idle', activity: '', unread: true, jobs: 0, subagents: 0 }, 'the answer came after the caller read')
          assert.deepInclude(byId.get(held.id), { state: 'working', activity: 'Using fixture.wait' })
          assert.deepInclude(byId.get('no-such-thread'), { state: 'idle', unread: false }, 'a missing thread keeps the defaults')
          // The list's counts, over every thread: one works, both have news since their reader's place, and marks move them.
          assert.deepStrictEqual(yield* kernel.invoke(threadsCounts, {}), { all: 2, archived: 0, pinned: 0, done: 0, unread: 2, working: 1, attention: 0 })
          yield* kernel.invoke(threadsMark, { thread: quick.id, done: true })
          yield* kernel.invoke(threadsMark, { thread: held.id, pinned: true })
          assert.deepInclude(yield* kernel.invoke(threadsCounts, {}), { pinned: 1, done: 1 })
          assert.deepInclude(yield* kernel.invoke(threadsCounts, { project: '/no/such/project' }), { all: 0, working: 0 })
          // A subagent's thread names its parent and, before its first message, reads as an empty draft.
          const child = yield* kernel.invoke(threadsCreate, { title: 'child' })
          yield* kernel.invoke(threadsLink, { threadId: child.id, parentId: quick.id, kind: 'delegation' })
          const [childFacts, quickFacts] = (yield* kernel.invoke(threadsFacts, { threads: [child.id, quick.id] })).facts
          assert.deepInclude(childFacts, { parent: quick.id, empty: true, host: '' })
          assert.deepInclude(quickFacts, { parent: null, empty: false })
          // `''` is the threads with no project: all three here.
          assert.deepInclude(yield* kernel.invoke(threadsCounts, { project: '' }), { all: 3 })
          yield* Deferred.succeed(gates.release, undefined)
          yield* settled(held.run.runId)
        }),
      )
    }),
  )

  live('attention counts the threads blocked on the caller, in their project: a turn waiting for an approval', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          agentLoop: { defaultModel: 'scripted/default' },
          approvals: { defaultMode: 'ask' },
          turns: [{ toolCalls: [{ name: 'fs_write', params: { path: 'new.txt', content: 'created' } }] }],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'write', project: dirs.workspace })
          yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'create new.txt' }] })
          const parked = yield* kernel.invoke(agentRun, { threadId: thread.id, wait: true })
          assert.strictEqual(parked.state, 'waitingApproval')
          assert.deepInclude(yield* kernel.invoke(threadsCounts, {}), { attention: 1, working: 1 })
          assert.deepInclude(yield* kernel.invoke(threadsCounts, { project: dirs.workspace }), { attention: 1 })
          assert.deepInclude(yield* kernel.invoke(threadsCounts, { project: '/no/such/project' }), { attention: 0 }, 'another project is not blocked')
        }),
      )
    }),
  )
})
