import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { configSet } from '@notrecode/config'
import { contribute } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { runsApprove } from '@notrecode/runs'
import { type Message, messagesList, messagesSend, threadsCreate, threadsFork, threadsLink } from '@notrecode/threads/contracts'
import { Effect, Ref } from 'effect'
import { agentMode, agentOnlyReads, agentRun } from '../src/index.ts'
import { type AgentWriter, agentWriters } from '../src/only-reads-contracts.ts'
import { fixtureApproval, type RecordedCall, scratch, session } from './harness.ts'

const model = 'scripted/default'
const kernelBoot = 15_000

const say = (thread: string, text: string) =>
  Effect.flatMap(Effect.service(Kernel), kernel => kernel.invoke(messagesSend, { thread, parts: [{ _tag: 'Text', text }] }))

const hold = (threadId: string, value: boolean) =>
  Effect.flatMap(Effect.service(Kernel), kernel => kernel.invoke(configSet, { key: 'approvals.onlyReads', value, scope: 'thread', thread: threadId }))

const resultsOf = (messages: ReadonlyArray<Message>) =>
  new Map(
    messages.flatMap(message =>
      message.parts.flatMap(part =>
        part._tag === 'ToolResult' ? [[part.callId, { output: JSON.stringify(part.output), isError: part.isError }] as const] : [],
      ),
    ),
  )

const resultsIn = (threadId: string) =>
  Effect.flatMap(Effect.service(Kernel), kernel => Effect.map(kernel.invoke(messagesList, { thread: threadId, limit: 500 }), page => resultsOf(page.messages)))

/** A runtime whose CLIs started without the lock: it lists what `rows` holds. */
const fixtureWriters = (rows: Ref.Ref<ReadonlyArray<AgentWriter>>) =>
  definePlugin({
    id: 'fixture-writers',
    version: '1.0.0',
    operations: [],
    setup: Effect.succeed([contribute(agentWriters).finalize({ name: 'fixture', map: others => Effect.map(Ref.get(rows), own => [...others, ...own]) })]),
  })

describe('a thread that only reads', () => {
  it.live(
    'in full access: every change is refused before it runs, a command cannot write, and reading works',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* dirs.write('a.txt', 'alpha\n')
        const changes = [
          { id: 'write', name: 'fs_write', params: { path: 'new.txt', content: 'x' } },
          { id: 'edit', name: 'fs_edit', params: { path: 'a.txt', edits: [{ old: 'alpha', new: 'beta' }] } },
        ]
        const shell = { id: 'shell', name: 'shell_run', params: { command: 'echo beta > a.txt' } }
        yield* session(
          {
            home: dirs.home,
            workspace: dirs.workspace,
            config: true,
            approvals: { defaultMode: 'full-access' },
            agentLoop: { defaultModel: model },
            turns: [{ toolCalls: [{ id: 'read', name: 'fs_read', params: { path: 'a.txt' } }, ...changes, shell] }, { text: ['done'] }],
          },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const thread = yield* kernel.invoke(threadsCreate, { title: 'side' })
            yield* say(thread.id, 'try everything')
            yield* hold(thread.id, true)
            assert.strictEqual((yield* kernel.invoke(agentRun, { threadId: thread.id, wait: true })).state, 'completed')
            const results = yield* resultsIn(thread.id)
            assert.isFalse(results.get('read')?.isError)
            for (const change of changes) {
              assert.isTrue(results.get(change.id)?.isError, `${change.name} is refused`)
              assert.include(results.get(change.id)?.output ?? '', 'this thread only reads')
              assert.include(results.get(change.id)?.output ?? '', '"refused":true')
            }
            // A command runs in the sandbox where the machine has one, and is refused where it has none: neither succeeds.
            assert.isDefined(results.get('shell'))
            assert.notInclude(results.get('shell')?.output ?? '', '"exitCode":0')
            assert.strictEqual(yield* dirs.read('a.txt'), 'alpha\n')
            assert.isFalse(yield* dirs.exists('new.txt'))
          }),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    kernelBoot,
  )

  it.live(
    'an agent that asks before every change is refused at once: nobody is asked to approve what cannot run',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* session(
          {
            home: dirs.home,
            workspace: dirs.workspace,
            config: true,
            agentLoop: { defaultModel: model, agents: [{ id: 'default', approvalMode: 'ask' }] },
            turns: [{ toolCalls: [{ id: 'write', name: 'fs_write', params: { path: 'new.txt', content: 'x' } }] }, { text: ['done'] }],
          },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const thread = yield* kernel.invoke(threadsCreate, { title: 'side' })
            yield* say(thread.id, 'write it')
            yield* hold(thread.id, true)
            assert.strictEqual((yield* kernel.invoke(agentRun, { threadId: thread.id, wait: true })).state, 'completed')
            assert.include((yield* resultsIn(thread.id)).get('write')?.output ?? '', 'this thread only reads')
            assert.isFalse(yield* dirs.exists('new.txt'))
          }),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    kernelBoot,
  )

  it.live(
    'a subagent already in its turn is refused its next change once the thread above it only reads',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const calls = yield* Ref.make<ReadonlyArray<RecordedCall>>([])
        const record = (id: string) => ({ toolCalls: [{ id, name: 'fixture_record', params: { note: id, count: 1 } }] })
        yield* session(
          {
            home: dirs.home,
            workspace: dirs.workspace,
            config: true,
            plugins: [fixtureApproval(calls)],
            agentLoop: { defaultModel: model, agents: [{ id: 'default', model, tools: ['fixture.record'], approvalMode: 'inherit' }] },
            turns: [record('before'), record('after'), { text: ['done'] }],
          },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const lead = yield* kernel.invoke(threadsCreate, { title: 'lead' })
            const sub = yield* kernel.invoke(threadsCreate, { title: 'sub' })
            const below = yield* kernel.invoke(threadsCreate, { title: 'below' })
            yield* kernel.invoke(threadsLink, { threadId: sub.id, parentId: lead.id, kind: 'delegation' })
            yield* kernel.invoke(threadsLink, { threadId: below.id, parentId: sub.id, kind: 'delegation' })
            yield* say(below.id, 'write twice')
            // The turn is under way, parked on its first change, when the person switches the thread at the top.
            const parked = yield* kernel.invoke(agentRun, { threadId: below.id, wait: true })
            assert.strictEqual(parked.state, 'waitingApproval')
            yield* hold(lead.id, true)
            yield* kernel.invoke(runsApprove, { runId: parked.runId, remember: 'thread' })
            const results = yield* resultsIn(below.id)
            for (const id of ['before', 'after']) {
              assert.include(results.get(id)?.output ?? '', 'this thread only reads')
              assert.include(results.get(id)?.output ?? '', lead.id)
            }
            assert.lengthOf(yield* Ref.get(calls), 0)
          }),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    kernelBoot,
  )

  it.live(
    'it wins over an approval given for the whole thread, and over one given after the switch',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const calls = yield* Ref.make<ReadonlyArray<RecordedCall>>([])
        const record = (id: string) => ({ toolCalls: [{ id, name: 'fixture_record', params: { note: id, count: 1 } }] })
        yield* session(
          {
            home: dirs.home,
            workspace: dirs.workspace,
            config: true,
            plugins: [fixtureApproval(calls)],
            agentLoop: { defaultModel: model, agents: [{ id: 'default', model, tools: ['fixture.record'], approvalMode: 'inherit' }] },
            turns: [record('late'), { text: ['one'] }, record('first'), { text: ['two'] }, record('remembered'), { text: ['three'] }],
          },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const thread = yield* kernel.invoke(threadsCreate, { title: 'side' })
            // Parked, switched to reading, then approved by a person who had the old question open.
            yield* say(thread.id, 'one')
            const parked = yield* kernel.invoke(agentRun, { threadId: thread.id, wait: true })
            assert.strictEqual(parked.state, 'waitingApproval')
            yield* hold(thread.id, true)
            yield* kernel.invoke(runsApprove, { runId: parked.runId })
            assert.include((yield* resultsIn(thread.id)).get('late')?.output ?? '', 'this thread only reads')
            assert.lengthOf(yield* Ref.get(calls), 0)
            // Allowed for the whole thread while it may write …
            yield* hold(thread.id, false)
            yield* say(thread.id, 'two')
            const asked = yield* kernel.invoke(agentRun, { threadId: thread.id, wait: true })
            yield* kernel.invoke(runsApprove, { runId: asked.runId, remember: 'thread' })
            assert.lengthOf(yield* Ref.get(calls), 1)
            // … and refused once it only reads.
            yield* hold(thread.id, true)
            yield* say(thread.id, 'three')
            assert.strictEqual((yield* kernel.invoke(agentRun, { threadId: thread.id, wait: true })).state, 'completed')
            assert.include((yield* resultsIn(thread.id)).get('remembered')?.output ?? '', 'this thread only reads')
            assert.lengthOf(yield* Ref.get(calls), 1)
          }),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    kernelBoot,
  )

  it.live(
    'lists who can still change files, in it and below it at any depth, and is on only once nobody can',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const rows = yield* Ref.make<ReadonlyArray<AgentWriter>>([])
        yield* session(
          {
            home: dirs.home,
            workspace: dirs.workspace,
            config: true,
            plugins: [fixtureWriters(rows)],
            agentLoop: { defaultModel: model },
            turns: [],
          },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const [lead, sub, below, other] = yield* Effect.forEach(['lead', 'sub', 'below', 'other'] as const, title =>
              kernel.invoke(threadsCreate, { title }),
            )
            if (lead === undefined || sub === undefined || below === undefined || other === undefined) return assert.fail('four threads')
            yield* kernel.invoke(threadsLink, { threadId: sub.id, parentId: lead.id, kind: 'delegation' })
            yield* kernel.invoke(threadsLink, { threadId: below.id, parentId: sub.id, kind: 'delegation' })
            const row = (threadId: string, startedAt: number): AgentWriter => ({
              runId: `run-${threadId}`,
              threadId,
              agent: 'cli',
              kind: 'turn',
              startedAt,
              label: null,
            })
            const report = (threadId: string) => kernel.invoke(agentOnlyReads, { threadId })
            yield* Ref.set(rows, [row(below.id, 2), row(lead.id, 1), row(other.id, 3)])
            assert.deepInclude(yield* report(lead.id), { state: 'off', writers: [] })
            yield* hold(lead.id, true)
            const pending = yield* report(lead.id)
            assert.strictEqual(pending.state, 'pending')
            assert.deepStrictEqual(
              pending.writers.map(each => each.title),
              ['lead', 'below'],
              'the oldest first, and never a thread that may write',
            )
            // A subagent held by the thread above says so in its own thread, and lists only what is there or below it.
            const middle = yield* report(sub.id)
            assert.deepStrictEqual([middle.state, middle.by, middle.writers.map(each => each.title)], ['pending', lead.id, ['below']])
            assert.strictEqual((yield* report(other.id)).state, 'off')
            yield* Ref.set(rows, [row(other.id, 3)])
            assert.deepInclude(yield* report(lead.id), { state: 'on', why: 'setting', writers: [] })
            // Plan mode holds the thread itself, not the ones it started.
            yield* hold(lead.id, false)
            yield* kernel.invoke(agentMode, { threadId: lead.id, mode: 'plan' })
            yield* Ref.set(rows, [row(lead.id, 1), row(below.id, 2)])
            const planning = yield* report(lead.id)
            assert.deepStrictEqual([planning.state, planning.why, planning.writers.map(each => each.title)], ['pending', 'plan', ['lead']])
            assert.strictEqual((yield* report(sub.id)).state, 'off')
            // Its fork starts in its own mode, and is not left only reading.
            const fork = yield* kernel.invoke(threadsFork, { threadId: lead.id })
            assert.strictEqual((yield* report(fork.id)).state, 'off')
          }),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    kernelBoot,
  )
})
