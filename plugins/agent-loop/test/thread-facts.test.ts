import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { awaitApproval, awaitEvent, runKind, runsApprove, runsGet, runsList, runsSignal, runsStart, WaitOutcome } from '@notrecode/runs'
import { runsStatusLines } from '@notrecode/runs/contracts'
import { runsStatusItem } from '@notrecode/runs/ui-metadata'
import { StatusItems } from '@notrecode/runtime-contracts/status-items'
import { threadsAtWork } from '@notrecode/threads/at-work'
import { messagesList, messagesSend, threadsCreate, threadsLink, threadsList, ThreadsStorageFailure } from '@notrecode/threads/contracts'
import { type ThreadCounts, threadsCounts, threadsFacts, threadsMark, threadsPlacementFacts } from '@notrecode/threads/facts'
import { threadsSee } from '@notrecode/threads/seen'
import { ThreadTally } from '@notrecode/threads/thread-counts'
import { Context, Deferred, Effect, FileSystem, Queue, Ref, Schema, type Scope } from 'effect'
import { agentRun } from '../src/index.ts'
import { fixtureTools, scratch, session, settled } from './harness.ts'

const agent: Invocation = { participant: { id: 'agent:fixture', kind: 'agent' }, scope: {}, correlationId: 'corr-agent' }

/** A thread list row's facts, read for a page at once: the agent loop's state and activity, the caller's unread. */

/** `timeout` is 10 s unless a test makes hundreds of threads and runs; those name the longer one they need. */
const live = <A, E>(name: string, test: () => Effect.Effect<A, E, NodeServices.NodeServices | Scope.Scope>, timeout = 10_000) =>
  it.live(name, () => Effect.scoped(Effect.provide(test(), NodeServices.layer)), timeout)

describe('threads.facts', () => {
  live('a turn held back for its project never works: it waits for the person, or only for the next check of its settings', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const gates = { reached: yield* Deferred.make<void>(), release: yield* Deferred.make<void>() }
      const needsYou = yield* Ref.make(true)
      const holds = definePlugin({
        id: 'fixture-holds',
        version: '1.0.0',
        setup: Effect.succeed([
          contribute(runsList).finalize({
            name: 'held',
            map: runs =>
              Effect.map(Ref.get(needsYou), forPerson =>
                runs.map(run => ({ ...run, held: { needsYou: forPerson, why: 'Its approvals are ask.', command: 'c', project: null, untrusted: false } })),
              ),
          }),
        ]),
      })
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          agentLoop: { agents: [{ id: 'default', model: 'scripted/default', tools: ['fixture.wait'] }] },
          plugins: [fixtureTools(gates), holds],
          turns: [{ toolCalls: [{ name: 'fixture_wait', params: {} }] }, { text: ['released'] }],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'strict' })
          yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'go' }] })
          const run = yield* kernel.invoke(agentRun, { threadId: thread.id })
          yield* Deferred.await(gates.reached)
          const row = Effect.map(kernel.invoke(threadsFacts, { threads: [thread.id] }), ({ facts }) => facts[0])

          assert.deepInclude(yield* row, { state: 'waiting', waitingOn: 'held', wake: null })
          assert.deepInclude(yield* kernel.invoke(threadsCounts, {}), { attention: 1, working: 0 })

          yield* Ref.set(needsYou, false)
          assert.deepInclude(yield* row, { state: 'waiting', waitingOn: '', wake: { on: "its project's settings are checked again by itself", at: null } })
          assert.deepInclude(yield* kernel.invoke(threadsCounts, {}), { attention: 0, working: 0 })

          yield* Deferred.succeed(gates.release, undefined)
          yield* settled(run.runId)
        }),
      )
    }),
  )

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
          assert.strictEqual(byId.get(quick.id)?.model, 'scripted/default', 'the row names the model its last turn ran')
          assert.deepInclude(byId.get(held.id), { state: 'working', activity: 'Using fixture.wait' })
          assert.deepInclude(byId.get('no-such-thread'), { state: 'idle', unread: false }, 'a missing thread keeps the defaults')
          // The list's counts, over every thread: one works, both have news since their reader's place, only the finished one
          // is answered, and marks move them.
          assert.deepStrictEqual(yield* kernel.invoke(threadsCounts, {}), {
            all: 2,
            archived: 0,
            pinned: 0,
            done: 0,
            unread: 2,
            answered: 1,
            needsYou: 0,
            working: 1,
            inLine: 0,
            waiting: 0,
            elsewhere: [],
            attention: 0,
            settleAfter: 21_600_000,
            waitingAfter: 2 * 60_000,
            sections: { 'needs-you': 0, pinned: 0, active: 1, waiting: 0, failed: 0, idle: 1, done: 0 },
            activeSubagents: [],
            runningThreads: [{ thread: held.id, ancestors: [] }],
            subagents: [],
          })
          assert.strictEqual((yield* kernel.invoke(runsStatusLines, {})).working, 1, 'the bar says the number the Running filter says')
          // Reading the finished thread's reply clears it; the working one stays unread, never answered.
          const [reply] = (yield* kernel.invoke(messagesList, { thread: quick.id, order: 'desc', limit: 1 })).messages
          yield* kernel.invoke(threadsSee, { thread: quick.id, seq: reply?.seq ?? 0 })
          assert.deepInclude(yield* kernel.invoke(threadsCounts, {}), { unread: 1, answered: 0, working: 1 })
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
          // Every thread recorded the server's project; `''` is the threads with none.
          assert.deepInclude(yield* kernel.invoke(threadsCounts, { project: dirs.workspace }), { all: 3 })
          assert.deepInclude(yield* kernel.invoke(threadsCounts, { project: '' }), { all: 0 })
          yield* Deferred.succeed(gates.release, undefined)
          yield* settled(held.run.runId)
        }),
      )
    }),
  )

  live('a thread with a running run or an agent turn and no message is never an empty draft', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const gates = { reached: yield* Deferred.make<void>(), release: yield* Deferred.make<void>() }
      const runId = 'fixture-used-run'
      const used = definePlugin({
        id: 'fixture-used-run',
        version: '1.0.0',
        setup: Effect.succeed(
          runKind({
            kind: 'fixture.used',
            description: 'A fixture run that marks its thread used.',
            input: Schema.Struct({}),
            output: Schema.Struct({ ok: Schema.Boolean }),
            run: () =>
              Effect.gen(function* () {
                yield* Deferred.succeed(gates.reached, undefined)
                yield* Deferred.await(gates.release)

                return { ok: true }
              }),
          }),
        ),
      })
      yield* session(
        { home: dirs.home, workspace: dirs.workspace, turns: [], agentLoop: { defaultModel: 'scripted/default' }, plugins: [used] },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'Running work' })
          yield* kernel.invoke(runsStart, { kind: 'fixture.used', input: {}, threadId: thread.id, runId }).pipe(Effect.forkDetach)
          yield* Deferred.await(gates.reached)
          assert.notInclude((yield* kernel.invoke(threadsList, {})).empty, thread.id, 'a running run keeps a thread out of Empty drafts')
          assert.isFalse((yield* kernel.invoke(threadsFacts, { threads: [thread.id] })).facts[0]?.empty)
          yield* Deferred.succeed(gates.release, undefined)
          yield* settled(runId)
          assert.notInclude((yield* kernel.invoke(threadsList, {})).empty, thread.id, 'a finished run still keeps it out of Empty drafts')
          assert.isFalse((yield* kernel.invoke(threadsFacts, { threads: [thread.id] })).facts[0]?.empty, 'a thread with a turn on record is not empty')
        }),
      )
    }),
  )

  // Owner 2026-12-15: Idle 52 over 2 rows. Each section's count is the list's own placement over every thread: a subagent
  // under its parent and an empty draft are in no section, an open empty thread is a row.
  live('sections count every thread where the list draws it: subagents and empty drafts in none', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* session(
        { home: dirs.home, workspace: dirs.workspace, turns: [], agentLoop: { defaultModel: 'scripted/default' } },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const posted = (title: string) =>
            Effect.gen(function* () {
              const thread = yield* kernel.invoke(threadsCreate, { title })
              yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: title }] })

              return thread
            })
          const parent = yield* posted('parent')
          yield* posted('quiet')
          const done = yield* posted('done')
          const pinned = yield* posted('pinned')
          yield* kernel.invoke(threadsMark, { thread: done.id, done: true })
          yield* kernel.invoke(threadsMark, { thread: pinned.id, pinned: true })
          const child = yield* posted('child')
          yield* kernel.invoke(threadsLink, { threadId: child.id, parentId: parent.id, kind: 'delegation' })
          yield* kernel.invoke(threadsCreate, { title: 'draft' })
          const opened = yield* kernel.invoke(threadsCreate, { title: 'opened draft' })

          const counts = yield* kernel.invoke(threadsCounts, {})
          assert.strictEqual(counts.all, 7)
          assert.deepStrictEqual(counts.sections, { 'needs-you': 0, pinned: 1, active: 0, waiting: 0, failed: 0, idle: 2, done: 1 })
          assert.deepInclude((yield* kernel.invoke(threadsCounts, { open: [opened.id] })).sections, { idle: 3 }, 'an open empty thread is a row')
          assert.deepInclude((yield* kernel.invoke(threadsCounts, { project: '/no/such/project' })).sections, { idle: 0, pinned: 0, done: 0 })
        }),
      )
    }),
  )

  // Owner 2026-12-15: one reading of a thread's runs for the list and its counts. The list moves a row to Active live for
  // an external CLI's turn and for a run parked on work that still goes on; the facts and the counts read them so too.
  live('a thread an external CLI turn or a parked run works on reads as working, and is counted under Active', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const gates = { reached: yield* Deferred.make<void>(), release: yield* Deferred.make<void>() }
      const blocking = (kind: string) =>
        runKind({
          kind,
          description: 'A fixture run that holds until released.',
          input: Schema.Struct({}),
          output: Schema.Struct({ ok: Schema.Boolean }),
          run: () =>
            Effect.gen(function* () {
              yield* Deferred.succeed(gates.reached, undefined)
              yield* Deferred.await(gates.release)

              return { ok: true }
            }),
        })
      const fixtures = definePlugin({
        id: 'fixture-live-runs',
        version: '1.0.0',
        setup: Effect.succeed([
          ...blocking('agent.external.fixture'),
          ...runKind({
            kind: 'fixture.parked',
            description: 'A fixture run parked until its done event.',
            input: Schema.Struct({}),
            output: WaitOutcome,
            run: () => awaitEvent('done', { key: 'signal' }),
          }),
        ]),
      })
      yield* session(
        { home: dirs.home, workspace: dirs.workspace, turns: [], agentLoop: { defaultModel: 'scripted/default' }, plugins: [fixtures] },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const posted = (title: string) =>
            Effect.gen(function* () {
              const thread = yield* kernel.invoke(threadsCreate, { title })
              yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: title }] })

              return thread
            })
          const cli = yield* posted('cli turn')
          const parked = yield* posted('background work')
          const quiet = yield* posted('quiet')
          yield* kernel.invoke(runsStart, { kind: 'agent.external.fixture', input: {}, threadId: cli.id, runId: 'fixture-cli' }).pipe(Effect.forkDetach)
          yield* Deferred.await(gates.reached)
          yield* kernel.invoke(runsStart, { kind: 'fixture.parked', input: {}, threadId: parked.id, runId: 'fixture-parked' })

          const { facts } = yield* kernel.invoke(threadsFacts, { threads: [cli.id, parked.id, quiet.id] })
          assert.deepStrictEqual(
            facts.map(fact => fact.state),
            ['working', 'working', 'idle'],
          )
          // The counts' bulk read places each thread as its row's facts do.
          const placed = new Map((yield* kernel.invoke(threadsPlacementFacts, {})).facts.map(each => [each.thread, each.state]))
          assert.deepStrictEqual(
            facts.map(fact => placed.get(fact.thread)),
            facts.map(fact => fact.state),
          )
          const counts = yield* kernel.invoke(threadsCounts, {})
          assert.deepInclude(counts.sections, { active: 2, idle: 1 })
          assert.strictEqual(counts.working, 2)
          // Owner 2026-12-20: a subagent two levels down ran under a folded parent and drew nowhere.
          const lead = yield* posted('lead')
          const mid = yield* posted('mid')
          yield* kernel.invoke(threadsLink, { threadId: mid.id, parentId: lead.id, kind: 'delegation' })
          yield* kernel.invoke(threadsLink, { threadId: parked.id, parentId: mid.id, kind: 'delegation' })
          assert.deepStrictEqual((yield* kernel.invoke(threadsCounts, {})).activeSubagents, [{ thread: parked.id, ancestors: [lead.id, mid.id] }])
          yield* kernel.invoke(runsSignal, { event: 'done', runId: 'fixture-parked' })
          yield* Deferred.succeed(gates.release, undefined)
          yield* settled('fixture-cli')
          yield* settled('fixture-parked')
          assert.deepInclude((yield* kernel.invoke(threadsCounts, {})).sections, { active: 0, idle: 3 }, 'an ended run no longer moves the row')
        }),
      )
    }),
  )

  live('attention counts the threads blocked on the caller, in their project: a turn waiting for an approval', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const lists: Array<typeof runsList.input.Type> = []
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          agentLoop: { defaultModel: 'scripted/default' },
          approvals: { defaultMode: 'ask' },
          turns: [{ toolCalls: [{ name: 'fs_write', params: { path: 'new.txt', content: 'created' } }] }],
          plugins: [
            definePlugin({
              id: 'fixture-turn-in-line',
              version: '1.0.0',
              setup: Effect.succeed([
                ...runKind({
                  kind: 'agent.external.fixture',
                  description: 'A CLI turn that is journaled and never driven here: it waits in line.',
                  input: Schema.Struct({}),
                  output: Schema.Struct({}),
                  run: () => Effect.succeed({}),
                }),
                contribute(runsList).around({
                  name: 'lists',
                  wrap: next => input =>
                    Effect.andThen(
                      Effect.sync(() => lists.push(input)),
                      next(input),
                    ),
                }),
              ]),
            }),
          ],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'write', project: dirs.workspace })
          yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'create new.txt' }] })
          const parked = yield* kernel.invoke(agentRun, { threadId: thread.id, wait: true })
          assert.strictEqual(parked.state, 'waitingApproval')
          assert.deepInclude(yield* kernel.invoke(threadsCounts, {}), { attention: 1, working: 0 }, 'it waits on the caller: it is not at work')
          assert.deepInclude(yield* kernel.invoke(threadsCounts, { project: dirs.workspace }), { attention: 1 })
          // Run 3614fdc7, 2026-12-23: a wake run queued behind the turn that asks was the thread's newest, and hid the request.
          const queued = yield* kernel.invoke(runsStart, {
            kind: 'agent.external.fixture',
            input: {},
            threadId: thread.id,
            runId: 'wake-in-line',
            deferDrive: true,
          })
          assert.strictEqual(queued.state, 'queued')
          lists.length = 0
          const { facts } = yield* kernel.invoke(threadsFacts, { threads: [thread.id] })
          // The runs still going name the ones that wait on the person: those are not read a second time.
          assert.deepStrictEqual(
            lists.flatMap(input => input.states ?? []).filter(state => state === 'waitingApproval'),
            ['waitingApproval'],
          )
          assert.deepInclude(facts[0], { state: 'waiting', waitingOn: 'fs.write' }, 'a turn waiting in line does not hide the request')
          assert.deepInclude(yield* kernel.invoke(threadsCounts, {}), { attention: 1, working: 0 })
          assert.deepInclude(yield* kernel.invoke(threadsCounts, { project: '/no/such/project' }), { attention: 0 }, 'another project is not blocked')
          // Multiplayer M77: Started by narrows the counts the list shows beside it, these two as well.
          assert.deepInclude(yield* kernel.invoke(threadsCounts, { startedBy: [{ id: thread.createdBy.id }] }), { attention: 1, working: 0 })
          assert.deepInclude(
            yield* kernel.invoke(threadsCounts, { startedBy: [{ id: 'someone-else' }] }),
            { attention: 0, all: 0 },
            'a thread someone else started is not counted for them',
          )
        }),
      )
    }),
  )

  // Owner 2026-12-20: most rows ran on an external CLI (`agent.external.claude-code`), so they drew no model logo or name.
  live('a row whose last turn ran on an external CLI names that model', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const fixtures = definePlugin({
        id: 'fixture-external-model',
        version: '1.0.0',
        setup: Effect.succeed(
          runKind({
            kind: 'agent.external.fixture',
            description: 'A fixture CLI turn that ends at once.',
            input: Schema.Struct({ agent: Schema.String, model: Schema.String }),
            output: Schema.Struct({ ok: Schema.Boolean }),
            run: () => Effect.succeed({ ok: true }),
          }),
        ),
      })
      yield* session(
        { home: dirs.home, workspace: dirs.workspace, turns: [], agentLoop: { defaultModel: 'scripted/default' }, plugins: [fixtures] },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'cli turn' })
          yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'go' }] })
          yield* kernel.invoke(runsStart, {
            kind: 'agent.external.fixture',
            input: { agent: 'claude-code', model: 'claude-code/claude-opus' },
            threadId: thread.id,
            runId: 'fixture-cli-model',
          })
          yield* settled('fixture-cli-model')
          const { facts } = yield* kernel.invoke(threadsFacts, { threads: [thread.id] })
          assert.strictEqual(facts[0]?.model, 'claude-code/claude-opus')
        }),
      )
    }),
  )

  live('attention counts a thread whose external CLI turn waits for an approval', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const fixtures = definePlugin({
        id: 'fixture-external-asks',
        version: '1.0.0',
        setup: Effect.succeed(
          runKind({
            kind: 'agent.external.fixture',
            description: 'A fixture CLI turn that asks a person.',
            input: Schema.Struct({ agent: Schema.String, model: Schema.String }),
            output: Schema.Struct({ ok: Schema.Boolean }),
            run: () => Effect.as(awaitApproval('the agent wants to run Bash'), { ok: true }),
          }),
        ),
      })
      yield* session(
        { home: dirs.home, workspace: dirs.workspace, turns: [], agentLoop: { defaultModel: 'scripted/default' }, plugins: [fixtures] },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'cli turn' })
          yield* kernel.invoke(runsStart, {
            kind: 'agent.external.fixture',
            input: { agent: 'claude-code', model: 'claude-code/claude-opus' },
            threadId: thread.id,
            runId: 'fixture-cli-asks',
          })
          assert.deepInclude(yield* kernel.invoke(threadsCounts, {}), { attention: 1, working: 0 })
          yield* kernel.invoke(runsApprove, { runId: 'fixture-cli-asks' })
          yield* settled('fixture-cli-asks')
          assert.deepInclude(yield* kernel.invoke(threadsCounts, {}), { attention: 0 })
        }),
      )
    }),
  )

  // Owner 2026-12-20: 16 subagents whose Vibe turn failed read idle, so the list drew them done and folded them away.
  live('a row whose last turn failed on an external CLI reads as failed', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const fixtures = definePlugin({
        id: 'fixture-external-failed',
        version: '1.0.0',
        setup: Effect.succeed(
          runKind({
            kind: 'agent.external.fixture',
            description: 'A fixture CLI turn that fails at once.',
            input: Schema.Struct({ agent: Schema.String, model: Schema.String }),
            output: Schema.Struct({ ok: Schema.Boolean }),
            run: () => Effect.die('the CLI crashed'),
          }),
        ),
      })
      yield* session(
        { home: dirs.home, workspace: dirs.workspace, turns: [], agentLoop: { defaultModel: 'scripted/default' }, plugins: [fixtures] },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'cli turn' })
          yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'go' }] })
          yield* kernel.invoke(runsStart, {
            kind: 'agent.external.fixture',
            input: { agent: 'vibe', model: 'vibe/deepseek' },
            threadId: thread.id,
            runId: 'fixture-cli-failed',
          })
          yield* settled('fixture-cli-failed')
          const { facts } = yield* kernel.invoke(threadsFacts, { threads: [thread.id] })
          const { facts: placed } = yield* kernel.invoke(threadsPlacementFacts, {})
          assert.deepStrictEqual([facts[0]?.state, placed.find(each => each.thread === thread.id)?.state], ['failed', 'failed'])
        }),
      )
    }),
  )

  // 2026-12-16: the browser read threads.facts for a full page every second; each row then read its runs one by one.
  live('a page of rows reads runs in one bulk pass, never a few per row', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const counts = yield* Ref.make<{ runsList: number; fetched: ReadonlyArray<string> }>({ runsList: 0, fetched: [] })
      // Only the reads the page itself makes: the queue's own `runs.list` (one per kind and thread, when a run settles)
      // forks from its own fiber, and a counter of the whole process counted it as a fifth read of the page (m1, emi).
      const measuring = Context.Reference<boolean>('thread-facts-measuring', { defaultValue: () => false })
      // Counted in a prepare: it runs before the read it names, in the page's own fiber, so the counter is complete when
      // the page answers. An observer runs on a detached fiber of its own, which the page's answer need not wait for.
      const counter = definePlugin({
        id: 'fixture-fact-reads',
        version: '1.0.0',
        setup: Effect.succeed([
          contribute(runsList).prepare({
            name: 'count-runs-list',
            map: input =>
              Effect.as(
                Effect.flatMap(measuring, measuring =>
                  measuring ? Ref.update(counts, current => ({ ...current, runsList: current.runsList + 1 })) : Effect.void,
                ),
                input,
              ),
          }),
          contribute(runsGet).prepare({
            name: 'count-runs-get',
            map: input =>
              Effect.as(
                Ref.update(counts, current => ({ ...current, fetched: [...current.fetched, input.runId] })),
                input,
              ),
          }),
        ]),
      })
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          turns: Array.from({ length: 8 }, () => ({ text: ['ok'] })),
          agentLoop: { agents: [{ id: 'default', model: 'scripted/default', tools: [] }] },
          plugins: [counter],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const withTurn = Effect.forEach([1, 2, 3, 4, 5, 6], n =>
            Effect.gen(function* () {
              const thread = yield* kernel.invoke(threadsCreate, { title: `turn ${n}` })
              yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'go' }] })
              const run = yield* kernel.invoke(agentRun, { threadId: thread.id })
              yield* settled(run.runId)

              return { id: thread.id, runId: run.runId }
            }),
          )
          const drafts = yield* Effect.forEach([1, 2, 3, 4, 5, 6], n => Effect.map(kernel.invoke(threadsCreate, { title: `draft ${n}` }), thread => thread.id))
          const started = yield* withTurn
          yield* Ref.set(counts, { runsList: 0, fetched: [] })
          const { facts } = yield* kernel
            .invoke(threadsFacts, { threads: [...started.map(each => each.id), ...drafts] })
            .pipe(Effect.provideService(measuring, true))
          const read = yield* Ref.get(counts)
          assert.lengthOf(facts, 12)
          assert.isAbove(read.runsList, 0, 'the counter saw the page, not nothing')
          assert.isAtMost(read.runsList, 4, 'the page reads its runs in a fixed handful of bulk reads')
          assert.deepStrictEqual(
            // The last settled turn's finish notice still reads its own run in the background; the rows' reads are theirs.
            read.fetched.filter(runId => started.slice(0, 5).some(each => each.runId === runId)),
            [],
            `a row names its worker from the summary: ${JSON.stringify({ fetched: read.fetched, turns: started.map(each => each.runId) })}`,
          )
        }),
      )
    }),
  )

  // 2026-12-23: a page of 40 rows ranked every run the installation ever kept, twice, 810 times an hour.
  live('rows, counts and drafts read the newest runs of the threads they show, never of the whole history', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const named = yield* Ref.make<ReadonlyArray<ReadonlyArray<string> | undefined>>([])
      const recorder = definePlugin({
        id: 'fixture-newest-reads',
        version: '1.0.0',
        setup: Effect.succeed([
          contribute(runsList).prepare({
            name: 'record-newest-reads',
            map: input => Effect.as(input.perThread === undefined ? Effect.void : Ref.update(named, all => [...all, input.threadIds]), input),
          }),
        ]),
      })
      yield* session(
        { home: dirs.home, workspace: dirs.workspace, turns: [], agentLoop: { defaultModel: 'scripted/default' }, plugins: [recorder] },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const [shown, other] = yield* Effect.all([kernel.invoke(threadsCreate, { title: 'shown' }), kernel.invoke(threadsCreate, { title: 'other' })])
          const readsOf = <A, E, R>(read: Effect.Effect<A, E, R>) => Ref.set(named, []).pipe(Effect.andThen(read), Effect.andThen(Ref.get(named)))

          assert.deepStrictEqual(yield* readsOf(kernel.invoke(threadsFacts, { threads: [shown.id] })), [[shown.id], [shown.id]])
          const both = [shown.id, other.id].toSorted()
          const counted = yield* readsOf(kernel.invoke(threadsCounts, {}))
          const listed = yield* readsOf(kernel.invoke(threadsList, {}))
          for (const reads of [counted, listed]) {
            assert.isAbove(reads.length, 0, 'the read asks for the newest runs')
            for (const threads of reads) assert.deepStrictEqual(threads?.toSorted(), both)
          }
        }),
      )
    }),
  )

  // A coordinator with hundreds of subagents shows the ones that failed beside its newest page, however old they are.
  live(
    'threads.list with failed reads the subagents whose last turn failed, however old, and reads their facts only',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const reads = yield* Ref.make({ runsList: 0, placed: 0 })
        const measuring = Context.Reference<boolean>('thread-facts-failed-measuring', { defaultValue: () => false })
        const counter = definePlugin({
          id: 'fixture-failed-children-reads',
          version: '1.0.0',
          setup: Effect.succeed([
            contribute(runsList).prepare({
              name: 'count-failed-runs-list',
              map: input =>
                Effect.as(
                  Effect.flatMap(measuring, on => (on ? Ref.update(reads, current => ({ ...current, runsList: current.runsList + 1 })) : Effect.void)),
                  input,
                ),
            }),
            contribute(threadsPlacementFacts).prepare({
              name: 'count-failed-placements',
              map: input =>
                Effect.as(
                  Effect.flatMap(measuring, on =>
                    on ? Ref.update(reads, current => ({ ...current, placed: current.placed + (input.threads?.length ?? 0) })) : Effect.void,
                  ),
                  input,
                ),
            }),
          ]),
        })
        const runs = definePlugin({
          id: 'fixture-child-runs',
          version: '1.0.0',
          setup: Effect.succeed(
            runKind({
              kind: 'agent.external.fixture',
              description: 'A fixture CLI turn that fails or completes at once.',
              input: Schema.Struct({ agent: Schema.String, model: Schema.String, fail: Schema.Boolean }),
              output: Schema.Struct({ ok: Schema.Boolean }),
              run: input => (input.fail ? Effect.die('the CLI crashed') : Effect.succeed({ ok: true })),
            }),
          ),
        })
        yield* session(
          { home: dirs.home, workspace: dirs.workspace, turns: [], agentLoop: { defaultModel: 'scripted/default' }, plugins: [counter, runs] },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const parent = yield* kernel.invoke(threadsCreate, { title: 'coordinator' })
            const childOf = (title: string) =>
              Effect.gen(function* () {
                const child = yield* kernel.invoke(threadsCreate, { title })
                yield* kernel.invoke(threadsLink, { threadId: child.id, parentId: parent.id, kind: 'delegation' })

                return child.id
              })
            const turn = (threadId: string, runId: string, fail: boolean) =>
              kernel.invoke(runsStart, {
                kind: 'agent.external.fixture',
                input: { agent: 'vibe', model: 'vibe/deepseek', fail },
                threadId,
                runId,
              })
            // Five old subagents, created first: three whose last turn failed, one that failed and then completed, and one
            // that failed and that the person marked done.
            const failedA = yield* childOf('old 1')
            const failedB = yield* childOf('old 2')
            const failedC = yield* childOf('old 3')
            const failedThenDone = yield* childOf('old 4')
            const failedMarkedDone = yield* childOf('old 5')
            for (const threadId of [failedA, failedB, failedC, failedThenDone, failedMarkedDone]) {
              yield* turn(threadId, `${threadId}-failed`, true)
              yield* settled(`${threadId}-failed`)
            }
            yield* turn(failedThenDone, `${failedThenDone}-completed`, false)
            yield* settled(`${failedThenDone}-completed`)
            yield* kernel.invoke(threadsMark, { thread: failedMarkedDone, done: true })
            // Six hundred children in all: the rest completed, and they are the newest page.
            yield* Effect.forEach(
              Array.from({ length: 595 }, (_, index) => index),
              index =>
                Effect.gen(function* () {
                  const threadId = yield* childOf(`new ${index}`)
                  yield* turn(threadId, `${threadId}-completed`, false)
                }),
            )

            yield* Ref.set(reads, { runsList: 0, placed: 0 })
            const listed = yield* kernel.invoke(threadsList, { parent: parent.id, failed: true }).pipe(Effect.provideService(measuring, true))
            const counted = yield* Ref.get(reads)
            assert.sameMembers(
              listed.threads.map(thread => thread.id),
              [failedA, failedB, failedC],
              'the three old failed subagents, and neither the one that completed later nor the one marked done',
            )
            assert.isAtMost(counted.placed, 5, 'the placement facts are read for the failed subagents only, five at most')
            // Measured 5 on cachyos (2026-12-28) for 600 children: a fixed handful of bulk reads, not one per child.
            assert.isAtMost(counted.runsList, 5, 'the runs are read in a fixed handful of bulk reads, not one per child')
          }),
        )
      }),
    120_000,
  )

  live('threads.list with failed fails when the runs cannot be listed, instead of answering no subagents', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const broken = definePlugin({
        id: 'fixture-failed-runs-down',
        version: '1.0.0',
        setup: Effect.succeed([
          contribute(runsList).around({
            name: 'runs-down',
            band: 'outermost',
            wrap: () => () => Effect.fail({ _tag: 'RunsDown', message: 'the runs store is down' } as never),
          }),
        ]),
      })
      yield* session(
        { home: dirs.home, workspace: dirs.workspace, turns: [], agentLoop: { defaultModel: 'scripted/default' }, plugins: [broken] },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const parent = yield* kernel.invoke(threadsCreate, { title: 'coordinator' })
          const child = yield* kernel.invoke(threadsCreate, { title: 'child' })
          yield* kernel.invoke(threadsLink, { threadId: child.id, parentId: parent.id, kind: 'delegation' })
          const failure = yield* Effect.flip(kernel.invoke(threadsList, { parent: parent.id, failed: true }))
          assert.instanceOf(failure, ThreadsStorageFailure, 'a failed runs read fails the list with the threads storage failure')
          assert.include(failure.message, 'RunsDown', 'the failure names the runs read that failed')
        }),
      )
    }),
  )

  live('a thread whose turn ended with a named background wait reads as waiting on its background jobs', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const fixtures = definePlugin({
        id: 'fixture-background-wait',
        version: '1.0.0',
        setup: Effect.succeed([
          ...runKind({
            kind: 'agent.external.fixture',
            description: 'A fixture external turn that ends at once.',
            input: Schema.Struct({ agent: Schema.String, model: Schema.String }),
            output: Schema.Struct({ ok: Schema.Boolean }),
            run: () => Effect.succeed({ ok: true }),
          }),
          ...runKind({
            kind: 'agent.external.fixture.background',
            description: 'A fixture background wait on two tasks.',
            input: Schema.Struct({ tasks: Schema.Number }),
            output: WaitOutcome,
            run: () =>
              awaitEvent('agent.background:fixture:1', {
                key: 'background',
                reason: {
                  label: 'Run the unit tests and 1 more background job',
                  detail: 'fixture reports their end on this thread',
                  hint: null,
                  attempt: null,
                  attempts: null,
                  retryNow: null,
                },
              }),
          }),
        ]),
      })
      yield* session(
        { home: dirs.home, workspace: dirs.workspace, turns: [], agentLoop: { defaultModel: 'scripted/default' }, plugins: [fixtures] },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'background work' })
          yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'go' }] })
          yield* kernel.invoke(runsStart, {
            kind: 'agent.external.fixture',
            input: { agent: 'fixture', model: 'fixture/model' },
            threadId: thread.id,
            runId: 'fixture-bg-turn',
          })
          yield* settled('fixture-bg-turn')
          yield* kernel.invoke(runsStart, {
            kind: 'agent.external.fixture.background',
            input: { tasks: 2 },
            threadId: thread.id,
            runId: 'fixture-bg-wait',
          })
          const { facts } = yield* kernel.invoke(threadsFacts, { threads: [thread.id] })
          assert.deepInclude(facts[0], {
            state: 'waiting',
            backgroundJobs: 2,
            waitReason: 'Run the unit tests and 1 more background job',
            waitingOn: '',
            activity: 'Waiting',
          })
          const placed = (yield* kernel.invoke(threadsPlacementFacts, {})).facts.find(each => each.thread === thread.id)
          assert.deepInclude(placed, { state: 'waiting', waitReason: 'Run the unit tests and 1 more background job' })
          assert.deepStrictEqual(
            (yield* kernel.invoke(threadsAtWork, {})).groups.map(group => [group.title, group.rows.map(row => row.detail)]),
            [['Waiting', ['Waits for: Run the unit tests and 1 more background job']]],
            'the job alone would read as what the thread does now',
          )
          // Owner 2026-12-25: the background run is written last and hid the turn, so the row had no time of its own.
          const turn = yield* kernel.invoke(runsGet, { runId: 'fixture-bg-turn' })
          for (const read of [facts[0], placed]) assert.deepInclude(read, { startedAt: turn.createdAt, endedAt: turn.updatedAt })
          const counts = yield* kernel.invoke(threadsCounts, {})
          assert.deepInclude(counts.sections, { active: 1 })
          assert.strictEqual(counts.working, 0, 'its row says it waits, so the Working filter leaves it out')
          assert.notProperty(yield* kernel.invoke(runsStatusLines, {}), 'working', 'and so does the bar')
          yield* kernel.invoke(runsSignal, { event: 'agent.background:fixture:1', runId: 'fixture-bg-wait' })
          yield* settled('fixture-bg-wait')
          const after = (yield* kernel.invoke(threadsFacts, { threads: [thread.id] })).facts[0]
          assert.deepInclude(after, { state: 'idle', backgroundJobs: 0, waitReason: '' })
        }),
      )
    }),
  )

  /**
   * Orchestrator 2026-12-23: one count, one place. The bar, the list's numbers and a folded parent's words read the same
   * scene: 2 running, 3 in line for a slot, 4 waiting on their children, a timer or a person, and 1 on a paired server.
   */
  live('the bar, the list and a folded parent say the same numbers: running, in line, waiting, and a paired server apart', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const fs = yield* FileSystem.FileSystem
      const config = { sharing: true, plugins: { builtin: { runs: { config: { maxRunningTurns: 2 } } } } }
      yield* fs.writeFileString(`${dirs.home}/config.json`, JSON.stringify(config))
      const release = yield* Deferred.make<void>()
      const started = yield* Queue.unbounded<void>()
      const fixtures = definePlugin({
        id: 'fixture-one-scene',
        version: '1.0.0',
        setup: Effect.succeed([
          ...runKind({
            kind: 'agent.external.fixture',
            description: 'A fixture turn that works until the test releases it.',
            startOperation: 'agent.run',
            input: Schema.Struct({}),
            output: Schema.Struct({ ok: Schema.Boolean }),
            run: () => Effect.as(Effect.andThen(Queue.offer(started, undefined), Deferred.await(release)), { ok: true }),
          }),
          ...runKind({
            kind: 'agent.external.fixture.background',
            description: 'A fixture wait on background work.',
            input: Schema.Struct({}),
            output: WaitOutcome,
            run: () => awaitEvent('never', { key: 'background' }),
          }),
          contribute(threadsCounts).finalize({
            name: 'fixture-paired-server',
            map: own =>
              Effect.succeed(
                ThreadTally.merge(own, [
                  {
                    name: 'build-box',
                    counts: { ...ThreadTally.ofShared({ threads: [], facts: [], open: [], now: 0, settleAfter: 0, waitingAfter: 0 }), all: 1, working: 1 },
                  },
                ]),
              ),
          }),
        ]),
      })
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          agentLoop: { defaultModel: 'scripted/default' },
          approvals: { defaultMode: 'ask' },
          turns: [{ toolCalls: [{ name: 'fs_write', params: { path: 'new.txt', content: 'created' } }] }],
          plugins: [fixtures],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = (title: string, parentId?: string) =>
            Effect.gen(function* () {
              const { id } = yield* kernel.invoke(threadsCreate, { title, project: dirs.workspace })
              yield* kernel.invoke(messagesSend, { thread: id, parts: [{ _tag: 'Text', text: title }] })
              if (parentId !== undefined) yield* kernel.invoke(threadsLink, { threadId: id, parentId, kind: 'delegation' })

              return id
            })
          const turn = (threadId: string) =>
            kernel
              .invoke(runsStart, { kind: 'agent.external.fixture', input: {}, threadId, runId: `turn-${threadId}` })
              .pipe(withInvocation(agent), Effect.forkDetach)
          const wait = (threadId: string) =>
            kernel.invoke(runsStart, { kind: 'agent.external.fixture.background', input: {}, threadId, runId: `wait-${threadId}` })

          const lead = yield* thread('lead')
          const asking = yield* thread('asks for an approval', lead)
          assert.strictEqual((yield* kernel.invoke(agentRun, { threadId: asking, wait: true })).state, 'waitingApproval')
          yield* wait(lead)
          yield* wait(yield* thread('waits under the lead', lead))
          yield* wait(yield* thread('waits alone'))
          yield* turn(yield* thread('works under the lead', lead))
          yield* turn(yield* thread('works alone'))
          yield* Queue.takeN(started, 2)
          const inLine = [yield* thread('first in line', lead), yield* thread('second in line', lead), yield* thread('third in line')]
          yield* Effect.forEach(inLine, turn)
          const settledCounts: Effect.Effect<ThreadCounts, unknown> = Effect.suspend(() =>
            Effect.flatMap(kernel.invoke(threadsCounts, {}), counts =>
              counts.inLine === 3 ? Effect.succeed(counts) : Effect.andThen(Effect.yieldNow, settledCounts),
            ),
          )

          const counts = yield* settledCounts
          assert.deepInclude(counts, { working: 2, inLine: 3, waiting: 4, elsewhere: [{ name: 'build-box', working: 1, inLine: 0, waiting: 0 }] })
          assert.deepStrictEqual(counts.subagents, [{ thread: lead, working: 1, inLine: 2, waiting: 1, asks: 1 }])
          const bar = yield* kernel.invoke(runsStatusLines, {})
          assert.deepInclude(bar, { working: 2, inLine: 3 })
          assert.strictEqual(StatusItems.text({ item: runsStatusItem, answer: bar }), '2 running · 3 in line')
          const { facts } = yield* kernel.invoke(threadsFacts, { threads: inLine })
          assert.deepStrictEqual(
            facts.map(fact => [fact.state, fact.inLine]),
            inLine.map(() => ['waiting', true]),
          )
          assert.sameMembers(
            facts.map(fact => fact.activity),
            ['Waiting to start, next', 'Waiting to start, 1 ahead', 'Waiting to start, 2 ahead'],
            'each row says its place',
          )
          // The list behind the bar's number: the same threads by name, a subagent under its parent when both are in the group.
          const list = yield* kernel.invoke(threadsAtWork, {})
          assert.deepStrictEqual(
            list.groups.map(group => [group.title, group.rows.length]),
            [
              ['Needs you', 1],
              ['Working', 2],
              ['In line', 3],
              ['Waiting', 3],
            ],
          )
          const rowsOf = (id: string) => list.groups.find(group => group.id === id)?.rows ?? []
          assert.deepStrictEqual(
            rowsOf('asks').map(row => [row.title, row.detail, row.parent, row.command?.input]),
            [['asks for an approval', 'Asks to write a file', 'lead', { threadId: asking, title: 'asks for an approval' }]],
          )
          assert.sameMembers(
            rowsOf('working').map(row => row.title),
            ['works under the lead', 'works alone'],
          )
          assert.deepStrictEqual(
            rowsOf('inLine').map(row => [row.title, row.detail]),
            [
              ['first in line', 'Next to start'],
              ['second in line', '1 ahead'],
              ['third in line', '2 ahead'],
            ],
          )
          const waiting = rowsOf('waiting').map(row => [row.title, row.depth] as const)
          assert.sameDeepMembers(
            [...waiting],
            [
              ['lead', 0],
              ['waits under the lead', 1],
              ['waits alone', 0],
            ],
          )
          assert.strictEqual(
            waiting.findIndex(([title]) => title === 'waits under the lead'),
            waiting.findIndex(([title]) => title === 'lead') + 1,
          )
          yield* Deferred.succeed(release, undefined)
          yield* Effect.forEach(inLine, id => settled(`turn-${id}`))
          assert.deepInclude(yield* kernel.invoke(threadsCounts, {}), { working: 0, inLine: 0, waiting: 4 })
        }),
      )
    }),
  )
})
