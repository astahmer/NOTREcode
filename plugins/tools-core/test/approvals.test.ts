import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { type Participant, withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { exposeTools, toolsExposed } from '@notrecode/runtime-contracts/exposure'
import { AskedAddress } from '@notrecode/runtime-contracts/asked-address'
import { StartedKind } from '@notrecode/runtime-contracts/started-kind'
import { callersBesides } from '@notrecode/kernel-test/invocation'
import { Effect, Option, Result, Schema } from 'effect'
import {
  type ApprovalMode,
  approvalsGetMode,
  approvalsSetMode,
  fsEdit,
  fsRead,
  fsWrite,
  GuardedCall,
  shellKill,
  shellRun,
  workspaceRoot,
} from '../src/contracts.ts'
import { approvalsPlugin } from '../src/index.ts'
import { ModeNotSaved } from '../src/mode-not-saved.ts'
import { agentIn, alice, workspace as scratch } from './harness.ts'

/** Stands in for the processes plugin's operation: the approval policy guards it by id. */
const processesStart = defineOperation({
  id: 'processes.start',
  kind: 'mutation',
  input: Schema.Struct({ command: Schema.String }),
  output: Schema.Struct({ started: Schema.Boolean }),
})
const processes = definePlugin({
  id: 'fixture-processes',
  version: '1.0.0',
  operations: [processesStart],
  setup: Effect.succeed([contribute(processesStart).impl({ name: 'fake', run: () => Effect.succeed({ started: true }) })]),
})

/** A tool of another plugin that says itself that it writes files, and which input field names the place. */
const exportNotes = defineOperation({
  id: 'notes.export',
  kind: 'mutation',
  changesFiles: 'folder',
  input: Schema.Struct({ from: Schema.String, folder: Schema.optionalKey(Schema.String) }),
  output: Schema.Struct({ files: Schema.Number }),
})
/** One that writes a file only where the call names a place for it. */
const summarizeNotes = defineOperation({
  id: 'notes.summarize',
  kind: 'mutation',
  changesFiles: { field: 'writeTo', onlyWhenNamed: true },
  input: Schema.Struct({ writeTo: Schema.optionalKey(Schema.String) }),
  output: Schema.Struct({ words: Schema.Number }),
})
/** One that says what else it does. */
const publishNotes = defineOperation({
  id: 'notes.publish',
  kind: 'mutation',
  asksAs: 'publishes notes',
  input: Schema.Struct({ site: Schema.String }),
  output: Schema.Struct({ pages: Schema.Number }),
})
/** One that only shows what it would do until it is told to. */
const cleanNotes = defineOperation({
  id: 'notes.clean',
  kind: 'mutation',
  asksAs: { does: 'cleans notes', onlyWith: ['apply', 'force'] },
  input: Schema.Struct({ apply: Schema.optionalKey(Schema.Boolean), force: Schema.optionalKey(Schema.Boolean) }),
  output: Schema.Struct({ removed: Schema.Number }),
})
/** One that does it unless it is told only to show it. */
const syncNotes = defineOperation({
  id: 'notes.sync',
  kind: 'mutation',
  asksAs: { does: 'syncs notes', unless: 'dryRun' },
  input: Schema.Struct({ dryRun: Schema.optionalKey(Schema.Boolean) }),
  output: Schema.Struct({ synced: Schema.Number }),
})
/** One that asks only where a field names an address of another installation. */
const shareNotes = defineOperation({
  id: 'notes.share',
  kind: 'mutation',
  asksAs: { does: 'sends notes to another installation', elsewhere: 'to' },
  input: Schema.Struct({ to: Schema.optionalKey(Schema.String) }),
  output: Schema.Struct({ shared: Schema.Number }),
})
class RunNotFound extends Schema.TaggedError<RunNotFound>()('RunNotFound', { runId: Schema.String }) {}
class StoreClosed extends Schema.TaggedError<StoreClosed>()('StoreClosed', { message: Schema.String }) {}

/** Two that write into a thread: one names the thread, one a run that works in it. */
const postNote = defineOperation({
  id: 'notes.post',
  kind: 'mutation',
  asksAs: { does: 'posts a note in another installation', elsewhere: 'thread' },
  input: Schema.Struct({
    thread: Schema.String,
    parts: Schema.Array(Schema.Struct({ _tag: Schema.String })),
    attachments: Schema.optionalKey(Schema.Array(Schema.Struct({ path: Schema.String }))),
    annotations: Schema.optionalKey(Schema.Array(Schema.String)),
    agent: Schema.optionalKey(Schema.String),
  }),
  output: Schema.Struct({ posted: Schema.Number }),
})
const nudgeRun = defineOperation({
  id: 'notes.nudge',
  kind: 'mutation',
  asksAs: { does: 'writes to a run in another installation', elsewhere: 'runId' },
  input: Schema.Struct({ runId: Schema.String, text: Schema.String }),
  output: Schema.Struct({ posted: Schema.Number }),
})
/** One that goes on writing into a thread afterwards: its field left out means the calling thread. */
const watchThread = defineOperation({
  id: 'notes.watch',
  kind: 'mutation',
  asksAs: { does: 'watches a thread in another installation', elsewhere: 'thread', standing: true },
  input: Schema.Struct({ thread: Schema.optionalKey(Schema.String) }),
  output: Schema.Struct({ watching: Schema.Boolean }),
})
/** Stands in for the runs plugin's operation, which says in which thread a run works. */
const runsGet = defineOperation({
  id: 'runs.get',
  kind: 'query',
  input: Schema.Struct({ runId: Schema.String }),
  output: Schema.Struct({ threadId: Schema.NullOr(Schema.String) }),
  error: Schema.Union([RunNotFound, StoreClosed]),
})
const postsOnly = definePlugin({
  id: 'fixture-post',
  version: '1.0.0',
  operations: [postNote],
  setup: Effect.succeed([contribute(postNote).impl({ name: 'fake', run: () => Effect.succeed({ posted: 1 }) })]),
})
const posts = definePlugin({
  id: 'fixture-posts',
  version: '1.0.0',
  operations: [postNote, nudgeRun, watchThread, runsGet],
  setup: Effect.succeed([
    contribute(postNote).impl({ name: 'fake', run: () => Effect.succeed({ posted: 1 }) }),
    contribute(nudgeRun).impl({ name: 'fake', run: () => Effect.succeed({ posted: 1 }) }),
    contribute(watchThread).impl({ name: 'fake', run: () => Effect.succeed({ watching: true }) }),
    contribute(runsGet).impl({
      name: 'fake',
      run: ({ runId }) => {
        if (runId === 'run_gone') return Effect.fail(new RunNotFound({ runId }))
        if (runId === 'run_unread') return Effect.fail(new StoreClosed({ message: 'the store is closed' }))

        return Effect.succeed({ threadId: runId === 'run_there' ? 'notre://zThere/thread/t9' : 't2' })
      },
    }),
  ]),
})
/** Stands in for the federation plugin's operation, which says who this installation is. */
const installationInfo = defineOperation({
  id: 'federation.installation.info',
  kind: 'query',
  input: Schema.Struct({}),
  output: Schema.Struct({ did: Schema.String }),
})
const here = definePlugin({
  id: 'fixture-federation',
  version: '1.0.0',
  operations: [installationInfo],
  setup: Effect.succeed([contribute(installationInfo).impl({ name: 'fake', run: () => Effect.succeed({ did: 'did:key:zHere' }) })]),
})
const notes = definePlugin({
  id: 'fixture-notes',
  version: '1.0.0',
  operations: [exportNotes, summarizeNotes, publishNotes, cleanNotes, syncNotes, shareNotes],
  setup: Effect.succeed([
    contribute(exportNotes).impl({ name: 'fake', run: () => Effect.succeed({ files: 3 }) }),
    contribute(summarizeNotes).impl({ name: 'fake', run: () => Effect.succeed({ words: 9 }) }),
    contribute(publishNotes).impl({ name: 'fake', run: () => Effect.succeed({ pages: 2 }) }),
    contribute(cleanNotes).impl({ name: 'fake', run: () => Effect.succeed({ removed: 1 }) }),
    contribute(syncNotes).impl({ name: 'fake', run: () => Effect.succeed({ synced: 4 }) }),
    contribute(shareNotes).impl({ name: 'fake', run: () => Effect.succeed({ shared: 5 }) }),
  ]),
})

/** Stands in for the runs plugin: kinds of runs, each with the operation that normally starts it. */
const runsStart = defineOperation({
  id: 'runs.start',
  kind: 'mutation',
  input: Schema.Struct({
    kind: Schema.String,
    threadId: Schema.optionalKey(Schema.String),
    input: Schema.optionalKey(Schema.Struct({ thread: Schema.String, agent: Schema.optionalKey(Schema.String) })),
  }),
  output: Schema.Struct({ started: Schema.Boolean }),
})
const runsKinds = defineOperation({
  id: 'runs.kinds',
  kind: 'query',
  input: Schema.Struct({}),
  output: Schema.Array(Schema.Struct({ kind: Schema.String, startOperation: Schema.optionalKey(Schema.NullOr(Schema.String)) })),
})
const again = <const Id extends string>(id: Id) =>
  defineOperation({ id, kind: 'mutation', input: Schema.Struct({ runId: Schema.String }), output: Schema.Struct({ started: Schema.Boolean }) })
const goesOn = [again('runs.fork'), again('runs.resume'), again('runs.retry')]
/** The runs there are: `<kind>@<thread>`, one with no thread, and one a turn started. */
const runGet = defineOperation({
  id: 'runs.get',
  kind: 'query',
  input: Schema.Struct({ runId: Schema.String }),
  output: Schema.Struct({
    runId: Schema.String,
    kind: Schema.String,
    threadId: Schema.NullOr(Schema.String),
    parentRunId: Schema.optionalKey(Schema.String),
    input: Schema.Struct({}),
  }),
  error: RunNotFound,
})
const runsToContinue = definePlugin({
  id: 'fixture-runs-to-continue',
  version: '1.0.0',
  operations: [...goesOn, runGet],
  setup: Effect.succeed([
    ...goesOn.map(operation => contribute(operation).impl({ name: 'fake', run: () => Effect.succeed({ started: true }) })),
    contribute(runGet).impl({
      name: 'fake',
      run: ({ runId }) => {
        const [kind = '', thread = '', parent] = runId.split('@')
        if (kind === 'gone') return Effect.fail(new RunNotFound({ runId }))

        return Effect.succeed({ runId, kind, threadId: thread === '' ? null : thread, input: {}, ...(parent === undefined ? {} : { parentRunId: parent }) })
      },
    }),
  ]),
})
const runs = definePlugin({
  id: 'fixture-runs',
  version: '1.0.0',
  operations: [runsStart, runsKinds],
  setup: Effect.succeed([
    contribute(runsStart).impl({ name: 'fake', run: () => Effect.succeed({ started: true }) }),
    contribute(runsKinds).impl({
      name: 'fake',
      run: () =>
        Effect.succeed([
          { kind: 'publishing', startOperation: 'notes.publish' },
          { kind: 'cleaning', startOperation: 'notes.clean' },
          { kind: 'labelling', startOperation: 'labels.add' },
          { kind: 'planning', startOperation: 'todos.write' },
          { kind: 'posting', startOperation: 'notes.post' },
          { kind: 'waiting', startOperation: null },
          { kind: 'unsaid' },
        ]),
    }),
  ]),
})

/** Tools of a plugin that says nothing of what they change; `labels.sort` is offered to nobody. */
const labelTool = <const Id extends string>(id: Id) =>
  defineOperation({
    id,
    kind: 'mutation',
    input: Schema.Struct({ name: Schema.String, hook: Schema.optionalKey(Schema.Struct({ command: Schema.String, key: Schema.String })) }),
    output: Schema.Struct({ done: Schema.Boolean }),
  })
const addLabel = labelTool('labels.add')
const countLabels = labelTool('labels.count')
const sortLabels = labelTool('labels.sort')
const writeTodos = labelTool('todos.write')
const labels = definePlugin({
  id: 'fixture-labels',
  version: '1.0.0',
  operations: [toolsExposed, addLabel, countLabels, sortLabels, writeTodos],
  setup: Effect.succeed([
    contribute(toolsExposed).impl({ name: 'base', strength: 'default', run: () => Effect.succeed([]) }),
    exposeTools({
      name: 'labels',
      entries: [
        { _tag: 'Tool', operation: 'labels.add' },
        { _tag: 'Tool', operation: 'labels.count', readOnly: true },
        { _tag: 'Tool', operation: 'todos.write' },
      ],
    }),
    ...[addLabel, countLabels, sortLabels, writeTodos].map(operation =>
      contribute(operation).impl({ name: 'fake', run: () => Effect.succeed({ done: true }) }),
    ),
  ]),
})

// The policy tests use project labels. Give those threads a real workspace independently of their approval mode.
const workspace = (options: Parameters<typeof scratch>[0]) =>
  Effect.gen(function* () {
    const { root } = yield* scratch()
    const folders = definePlugin({
      id: 'approval-test-workspace',
      version: '1.0.0',
      setup: Effect.succeed([contribute(workspaceRoot).impl({ name: 'thread-folder', strength: 'normal', run: () => Effect.succeed({ root }) })]),
    })
    return yield* scratch({ ...options, root, plugins: [folders] })
  })

describe('approvals', () => {
  it.live('ask: every workspace change by an agent asks; reads never ask; a human caller is the approver', () =>
    Effect.gen(function* () {
      const { kernel } = yield* workspace({ approvals: {}, files: { 'a.txt': 'a\n' } })
      const agent = agentIn('t1')
      const asked = yield* Effect.flip(kernel.invoke(fsWrite, { path: 'b.txt', content: 'b' }).pipe(withInvocation(agent)))
      assert.isTrue(asked._tag === 'ApprovalRequired' && asked.reason.includes('fs.write writes b.txt'))
      assert.isTrue(asked._tag === 'ApprovalRequired' && asked.reason.includes('approval mode ask'))
      assert.strictEqual((yield* kernel.invoke(fsRead, { path: 'a.txt' }).pipe(withInvocation(agent))).content, '1: a')
      assert.isTrue((yield* kernel.invoke(fsWrite, { path: 'b.txt', content: 'b' }).pipe(withInvocation(alice))).created)
    }),
  )

  it.live('a tool of another plugin that declares it changes files is asked for like a file edit', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([approvalsPlugin({ projects: { web: 'auto-edit' } }), notes])
      const run = (input: typeof exportNotes.input.Type, who: typeof alice) => kernel.invoke(exportNotes, input).pipe(withInvocation(who))
      const asked = yield* Effect.flip(run({ from: 'a', folder: 'out' }, agentIn('t1')))
      assert.isTrue(asked._tag === 'ApprovalRequired')
      if (asked._tag === 'ApprovalRequired') assert.strictEqual(asked.reason, 'notes.export writes files in out (from: a) (approval mode ask)')
      const unnamed = yield* Effect.flip(run({ from: 'a' }, agentIn('t1')))
      if (unnamed._tag === 'ApprovalRequired') assert.include(unnamed.reason, 'notes.export writes files in the workspace (from: a)')
      const editor = agentIn('t1', 'web')
      assert.strictEqual((yield* run({ from: 'a', folder: 'out' }, editor)).files, 3, 'auto-edit lets it run')
      const settings = yield* Effect.flip(run({ from: 'a', folder: '.notrecode/plugins/a' }, editor))
      assert.strictEqual(settings._tag, 'ApprovalRequired', 'the project settings folder still asks')
      assert.strictEqual((yield* run({ from: 'a' }, alice)).files, 3, 'a person is the approver')
    }),
  )

  it.live('a tool that writes only where it is told to asks when the call names a place', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([approvalsPlugin(), notes])
      const run = (input: typeof summarizeNotes.input.Type) => kernel.invoke(summarizeNotes, input).pipe(withInvocation(agentIn('t1')))
      assert.strictEqual((yield* run({})).words, 9)
      const asked = yield* Effect.flip(run({ writeTo: 'out.md' }))
      assert.isTrue(asked._tag === 'ApprovalRequired')
      if (asked._tag === 'ApprovalRequired') assert.strictEqual(asked.reason, 'notes.summarize writes files in out.md (approval mode ask)')
    }),
  )

  it.live('a tool that says what it asks as is asked for like a command, and the question says it', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([approvalsPlugin({ projects: { web: 'auto-edit' }, threads: { yolo: 'full-access' } }), notes])
      const run = (who: typeof alice) => kernel.invoke(publishNotes, { site: 'blog' }).pipe(withInvocation(who))
      const asked = yield* Effect.flip(run(agentIn('t1')))
      assert.isTrue(asked._tag === 'ApprovalRequired')
      if (asked._tag === 'ApprovalRequired') assert.strictEqual(asked.reason, 'notes.publish publishes notes (site: blog) (approval mode ask)')
      assert.strictEqual((yield* Effect.flip(run(agentIn('t1', 'web'))))._tag, 'ApprovalRequired', 'auto-edit covers file edits only')
      assert.strictEqual((yield* run(agentIn('yolo'))).pages, 2, 'full access asks for nothing')
      assert.strictEqual((yield* run(alice)).pages, 2, 'a person is the approver')
    }),
  )

  it.live('a call that shows what it would do asks nothing, the one that does it asks', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([approvalsPlugin(), notes])
      const agent = withInvocation(agentIn('t1'))
      assert.strictEqual((yield* kernel.invoke(cleanNotes, {}).pipe(agent)).removed, 1)
      assert.strictEqual((yield* kernel.invoke(cleanNotes, { apply: false }).pipe(agent)).removed, 1)
      assert.strictEqual((yield* kernel.invoke(syncNotes, { dryRun: true }).pipe(agent)).synced, 4)

      for (const asked of [
        yield* Effect.flip(kernel.invoke(cleanNotes, { force: true }).pipe(agent)),
        yield* Effect.flip(kernel.invoke(syncNotes, {}).pipe(agent)),
        yield* Effect.flip(kernel.invoke(syncNotes, { dryRun: false }).pipe(agent)),
      ])
        assert.strictEqual(asked._tag, 'ApprovalRequired')
    }),
  )

  it.live('a tool that says nothing of what it changes is asked for in general words', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([approvalsPlugin({ projects: { web: 'auto-edit' }, threads: { yolo: 'full-access' } }), labels])
      const add = (who: typeof alice) => kernel.invoke(addLabel, { name: 'red', hook: { command: 'say hi', key: 'k-1' } }).pipe(withInvocation(who))
      const asked = yield* Effect.flip(add(agentIn('t1')))
      assert.isTrue(asked._tag === 'ApprovalRequired')
      if (asked._tag === 'ApprovalRequired')
        assert.strictEqual(
          asked.reason,
          'labels.add changes something (name: red, hook: say hi) (approval mode ask)',
          'it shows the command and says no other nested value',
        )
      assert.strictEqual((yield* Effect.flip(add(agentIn('t1', 'web'))))._tag, 'ApprovalRequired', 'auto-edit covers file edits only')
      assert.isTrue((yield* add(agentIn('yolo'))).done, 'full access asks for nothing')
      assert.isTrue((yield* add(alice)).done, 'a person is the approver')
      for (const participant of [
        { id: 'landing', kind: 'service' },
        { id: 'trigger:t', kind: 'automation', onBehalfOf: alice.participant },
      ] satisfies ReadonlyArray<Participant>)
        assert.isTrue((yield* add({ participant, scope: { thread: 't1' }, correlationId: 'job' })).done, participant.id)
    }),
  )

  it.live('a tool that only reads, one offered to nobody and one the list names ask nothing', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([approvalsPlugin(), labels])
      for (const operation of [countLabels, sortLabels, writeTodos])
        assert.isTrue((yield* kernel.invoke(operation, { name: 'red' }).pipe(withInvocation(agentIn('t1')))).done, operation.id)
    }),
  )

  it.live('it asks agents: a job of the server and a trigger a person made go on, any other trigger follows the mode', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([approvalsPlugin(), notes])
      const run = (participant: Participant) =>
        kernel.invoke(publishNotes, { site: 'blog' }).pipe(withInvocation({ participant, scope: { thread: 't1' }, correlationId: 'job' }))
      const person: Participant = { id: 'alice', kind: 'human' }
      const agent: Participant = { id: 'agent:build', kind: 'agent', onBehalfOf: person }
      assert.strictEqual((yield* run({ id: 'landing', kind: 'service' })).pages, 2, 'nobody is there to answer')
      assert.strictEqual((yield* run({ id: 'landing', kind: 'service', onBehalfOf: agent })).pages, 2, 'the action the agent called is what asks')
      assert.strictEqual((yield* run({ id: 'trigger:t', kind: 'automation', onBehalfOf: person })).pages, 2)
      for (const participant of [
        agent,
        { id: 'mcp:cli', kind: 'mcp' },
        { id: 'trigger:t', kind: 'automation', onBehalfOf: agent },
        { id: 'trigger:t', kind: 'automation' },
      ] satisfies ReadonlyArray<Participant>)
        assert.strictEqual((yield* Effect.flip(run(participant)))._tag, 'ApprovalRequired', participant.id)
    }),
  )

  it.live('auto-edit lets file changes run and asks for commands; full-auto asks for nothing; the thread wins over the project', () =>
    Effect.gen(function* () {
      const { kernel } = yield* workspace({ approvals: { projects: { web: 'auto-edit' }, threads: { yolo: 'full-auto' } } })
      const editor = agentIn('t1', 'web')
      assert.isTrue((yield* kernel.invoke(fsWrite, { path: 'c.txt', content: 'c' }).pipe(withInvocation(editor))).created)
      // shell.kill shares the command policy; asking happens before the job lookup.
      assert.strictEqual((yield* Effect.flip(kernel.invoke(shellKill, { jobId: 'job-x' }).pipe(withInvocation(editor))))._tag, 'ApprovalRequired')
      const yolo = agentIn('yolo', 'web')
      assert.strictEqual((yield* Effect.flip(kernel.invoke(shellKill, { jobId: 'job-x' }).pipe(withInvocation(yolo))))._tag, 'JobNotFound')
      assert.deepStrictEqual(yield* kernel.invoke(approvalsGetMode, {}).pipe(withInvocation(yolo)), { mode: 'full-auto', source: 'thread' })
      assert.deepStrictEqual(yield* kernel.invoke(approvalsGetMode, { project: 'web' }), { mode: 'auto-edit', source: 'project' })
      assert.deepStrictEqual(yield* kernel.invoke(approvalsGetMode, { project: 'other' }), { mode: 'ask', source: 'default' })
    }),
  )

  it.live('full-access lets every guarded call through: file edits, shell commands and processes; ask guards processes too', () =>
    Effect.gen(function* () {
      const { kernel } = yield* workspace({ approvals: { defaultMode: 'full-access' } })
      const agent = agentIn('t1')
      assert.isTrue((yield* kernel.invoke(fsWrite, { path: 'e.txt', content: 'e' }).pipe(withInvocation(agent))).created)
      assert.strictEqual((yield* Effect.flip(kernel.invoke(shellKill, { jobId: 'job-x' }).pipe(withInvocation(agent))))._tag, 'JobNotFound')
      assert.deepStrictEqual(yield* kernel.invoke(approvalsGetMode, {}).pipe(withInvocation(agent)), { mode: 'full-access', source: 'default' })

      const open = yield* makeKernel([processes, approvalsPlugin({ defaultMode: 'full-access' })])
      assert.isTrue((yield* open.invoke(processesStart, { command: 'serve' }).pipe(withInvocation(agent))).started)
      const guarded = yield* makeKernel([processes, approvalsPlugin({ projects: { web: 'auto-edit' } })])
      const asked = yield* Effect.flip(guarded.invoke(processesStart, { command: 'serve' }).pipe(withInvocation(agentIn('t1', 'web'))))
      assert.isTrue(asked._tag === 'ApprovalRequired' && asked.reason.includes('processes.start runs: serve'), 'starting a process is a command, not an edit')
      assert.isTrue(asked._tag === 'ApprovalRequired' && asked.reason.includes('approval mode auto-edit'))
    }),
  )

  it.live('a tool that can reach another installation asks where the call names one, and says which', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([approvalsPlugin({ projects: { edits: 'auto-edit', full: 'full-access' } }), notes, here])
      const run = (to: string | undefined, who: typeof alice) => kernel.invoke(shareNotes, to === undefined ? {} : { to }).pipe(withInvocation(who))
      const there = 'notre://zThere/agent/reviewer'
      for (const project of [undefined, 'edits']) {
        const asked = yield* Effect.flip(run(there, agentIn('t1', project)))
        assert.isTrue(asked._tag === 'ApprovalRequired' && asked.reason.includes(`notes.share sends notes to another installation (to: ${there})`), project)
      }
      assert.strictEqual((yield* Effect.flip(run(`thread:${there}`, agentIn('t1'))))._tag, 'ApprovalRequired', 'an address inside another one counts')
      for (const to of [undefined, 'thread:t2', 'agent:beta', 'notre://zHere/agent/beta']) assert.strictEqual((yield* run(to, agentIn('t1'))).shared, 5, to)
      assert.strictEqual((yield* run(there, agentIn('t1', 'full'))).shared, 5, 'full access asks nothing')
      assert.strictEqual((yield* run(there, alice)).shared, 5, 'a person is the approver')

      // Where this installation can not say who it is, no address counts as its own.
      const alone = yield* makeKernel([approvalsPlugin(), notes])
      const unknown = yield* Effect.flip(alone.invoke(shareNotes, { to: 'notre://zHere/agent/beta' }).pipe(withInvocation(agentIn('t1'))))
      assert.strictEqual(unknown._tag, 'ApprovalRequired')
    }),
  )

  it.live('a message into the thread of another installation asks, but for the plain text of a turn that works in it', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([approvalsPlugin({ projects: { full: 'full-access' } }), posts, here])
      const there = 'notre://zThere/thread/t9'
      const text = [{ _tag: 'Text' }]
      const post = (input: Partial<typeof postNote.input.Type>, who: typeof alice) =>
        kernel.invoke(postNote, { thread: there, parts: text, ...input }).pipe(withInvocation(who), Effect.result, Effect.map(Result.isSuccess))
      const nudge = (runId: string, who: typeof alice) => kernel.invoke(nudgeRun, { runId, text: 'go on' }).pipe(withInvocation(who))

      assert.isFalse(yield* post({}, agentIn('t1')))
      assert.isTrue(yield* post({}, agentIn('t1', 'full')), 'full access asks nothing')
      assert.isTrue(yield* post({}, alice), 'a person is the approver')
      assert.isTrue(yield* post({ thread: 't2', attachments: [{ path: 'a.png' }] }, agentIn('t1')), 'a thread of this installation')

      const within = agentIn(there)
      assert.isTrue(yield* post({}, within), 'its own thread, and only text')
      assert.isFalse(yield* post({ thread: 'notre://zThere/thread/t8' }, within), 'another thread there')
      for (const more of [
        { attachments: [{ path: 'a.png' }] },
        { annotations: ['note_1'] },
        { parts: [...text, { _tag: 'AttachmentRef' }] },
        { parts: [...text, { _tag: 'Extension' }] },
        { parts: [{ _tag: 'ToolResult' }] },
        { agent: 'notre://zThird/agent/reviewer' },
      ])
        assert.isFalse(yield* post(more, within), JSON.stringify(more))

      // An agent of another installation is a second address, wherever the thread is.
      const reviewer = { agent: 'notre://zThird/agent/reviewer' }
      for (const thread of ['t2', 'notre://zHere/thread/t2']) assert.isFalse(yield* post({ thread, ...reviewer }, agentIn('t1')), thread)
      for (const agent of ['reviewer', 'notre://zHere/agent/reviewer']) assert.isTrue(yield* post({ thread: 't2', agent }, agentIn('t1')), agent)

      // A standing call writes into the thread again afterwards: it asks each time, also from a turn working in it,
      // and a call that leaves its field out means the calling thread.
      const watch = (input: Partial<typeof watchThread.input.Type>, who: typeof alice) =>
        kernel.invoke(watchThread, input).pipe(withInvocation(who), Effect.result, Effect.map(Result.isSuccess))
      assert.isFalse(yield* watch({ thread: there }, agentIn('t1')), 'named from outside')
      assert.isFalse(yield* watch({ thread: there }, within), 'named from a turn working in it')
      assert.isFalse(yield* watch({}, within), 'left out means the thread the turn works in')
      assert.isTrue(yield* watch({}, agentIn('t1')), 'left out in a thread of this installation')
      assert.isTrue(yield* watch({ thread: there }, agentIn('t1', 'full')), 'full access asks nothing')
      assert.isTrue(yield* watch({ thread: there }, alice), 'a person is the approver')

      // Part of an operation that asked about this thread: this one operation, on this one thread.
      const part = (operation: string, thread: string) =>
        kernel
          .invoke(postNote, { thread: there, parts: text })
          .pipe(AskedAddress.partOf(operation, thread), withInvocation(agentIn('t1')), Effect.result, Effect.map(Result.isSuccess))
      assert.deepEqual(
        [yield* part(postNote.id, there), yield* part(nudgeRun.id, there), yield* part(postNote.id, 'notre://zThere/thread/t8')],
        [true, false, false],
      )

      // A row the server writes for a turn: into the thread that turn works in, and no other.
      const row = (who: typeof alice) =>
        kernel
          .invoke(postNote, { thread: there, parts: [{ _tag: 'Extension' }] })
          .pipe(AskedAddress.ownRow(postNote.id, there), withInvocation(who), Effect.result, Effect.map(Result.isSuccess))
      assert.deepEqual([yield* row(within), yield* row(agentIn('t1'))], [true, false])

      // A run says itself where it works, or is looked up; the question shows the thread either way.
      for (const run of [`${there}/run/r1`, 'run_there']) {
        const asked = yield* Effect.flip(nudge(run, agentIn('t1')))
        assert.isTrue(asked._tag === 'ApprovalRequired' && asked.reason.includes(there), run)
        assert.strictEqual((yield* nudge(run, within)).posted, 1, run)
      }
      for (const run of ['run_here', 'run_gone']) assert.strictEqual((yield* nudge(run, agentIn('t1'))).posted, 1, run)
      for (const who of [agentIn('t1'), within]) assert.strictEqual((yield* Effect.flip(nudge('run_unread', who)))._tag, 'ApprovalRequired')
      assert.strictEqual((yield* nudge('run_unread', alice)).posted, 1, 'a person is the approver')
      assert.strictEqual((yield* Effect.flip(nudge('server:work/r1', agentIn('t1'))))._tag, 'ApprovalRequired', 'a run of a paired server')
    }),
  )

  it.live('a run an agent starts asks like the operation that starts its kind', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([approvalsPlugin({ threads: { yolo: 'full-access' } }), notes, labels, runs])
      const start = (kind: string, who: typeof alice) => kernel.invoke(runsStart, { kind }).pipe(withInvocation(who))
      for (const kind of ['publishing', 'cleaning', 'labelling', 'unsaid']) {
        const asked = yield* Effect.flip(start(kind, agentIn('t1')))
        assert.isTrue(asked._tag === 'ApprovalRequired' && asked.reason.includes(`(kind: ${kind})`), kind)
        assert.isTrue((yield* start(kind, agentIn('yolo'))).started, `${kind} with full access`)
        assert.isTrue((yield* start(kind, alice)).started, `${kind} by a person`)
      }
      for (const kind of ['planning', 'waiting', 'nobody-registered']) assert.isTrue((yield* start(kind, agentIn('t1'))).started, kind)

      const within = yield* start('publishing', agentIn('t1')).pipe(StartedKind.startedBy('notes.publish'))
      assert.isTrue(within.started, 'the operation that starts the kind asked already')
      const other = yield* Effect.flip(start('publishing', agentIn('t1')).pipe(StartedKind.startedBy('todos.write')))
      assert.strictEqual(other._tag, 'ApprovalRequired', 'another operation asked for something else')
    }),
  )

  it.live('a run an agent forks, resumes or retries asks like the start of its kind, but for its own and its thread’s', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([approvalsPlugin({ threads: { yolo: 'full-access' } }), notes, postsOnly, labels, runs, runsToContinue])
      for (const operation of goesOn) {
        const go = (runId: string, who: typeof alice) => kernel.invoke(operation, { runId }).pipe(withInvocation(who))
        const mine = agentIn('t1')
        for (const run of ['publishing@t2', 'publishing@', 'unsaid@t2', 'posting@notre://zThere/thread/t9']) {
          const asked = yield* Effect.flip(go(run, mine))
          assert.isTrue(asked._tag === 'ApprovalRequired' && asked.reason.includes(operation.id), `${operation.id} ${run}`)
          assert.isTrue((yield* go(run, agentIn('yolo'))).started, `${run} with full access`)
          assert.isTrue((yield* go(run, alice)).started, `${run} by a person`)
        }
        for (const run of ['publishing@t1', `publishing@t2@${mine.correlationId}`, 'planning@t2', 'waiting@t2', 'posting@t2', 'gone@t2'])
          assert.isTrue((yield* go(run, mine)).started, `${operation.id} ${run}`)
      }
    }),
  )

  it.live('a run whose kind asks only for another installation asks by the thread it works in', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([approvalsPlugin(), posts, here, runs])
      const start = (input: Omit<typeof runsStart.input.Type, 'kind'>) =>
        kernel.invoke(runsStart, { kind: 'posting', ...input }).pipe(withInvocation(agentIn('t1')))
      const there = 'notre://zThere/thread/t9'
      for (const input of [{}, { threadId: 't2' }, { threadId: 'notre://zHere/thread/t2', input: { thread: 't2' } }])
        assert.isTrue((yield* start(input)).started, JSON.stringify(input))
      const reviewer = { threadId: 't2', input: { thread: 't2', agent: 'notre://zThird/agent/reviewer' } }
      assert.isTrue((yield* start(reviewer).pipe(AskedAddress.partOf(runsStart.id, 't2'))).started, 'the operation that starts the kind asked about its agent')
      for (const input of [{ threadId: there }, { threadId: 't2', input: { thread: there } }, reviewer])
        assert.strictEqual((yield* Effect.flip(start(input)))._tag, 'ApprovalRequired', JSON.stringify(input))

      const part = (thread: string) => start({ threadId: there }).pipe(AskedAddress.partOf(runsStart.id, thread))
      assert.isTrue((yield* part(there)).started, 'the operation that starts the kind asked about this thread')
      assert.strictEqual((yield* Effect.flip(part('notre://zThere/thread/t8')))._tag, 'ApprovalRequired')
    }),
  )

  it.live('an approval names what the call would do: the command line or the edit, never "changes the workspace"', () =>
    Effect.gen(function* () {
      const { kernel } = yield* workspace({ approvals: {}, files: { 'a.txt': 'a\n' } })
      const agent = agentIn('t1')

      const shell = yield* Effect.flip(kernel.invoke(shellRun, { command: 'node add.test.js' }).pipe(withInvocation(agent)))
      assert.isTrue(shell._tag === 'ApprovalRequired')
      if (shell._tag !== 'ApprovalRequired') return
      assert.include(shell.reason, 'node add.test.js')
      assert.include(shell.reason, 'approval mode ask')
      assert.notInclude(shell.reason, 'changes the workspace')

      const edited = yield* Effect.flip(kernel.invoke(fsEdit, { path: 'a.txt', edits: [{ old: 'a', new: 'b' }] }).pipe(withInvocation(agent)))
      assert.isTrue(edited._tag === 'ApprovalRequired')
      if (edited._tag !== 'ApprovalRequired') return
      assert.include(edited.reason, 'fs.edit a.txt: - a → + b')
      assert.notInclude(edited.reason, 'changes the workspace')
    }),
  )

  it.live('only a human changes a mode, so an agent cannot widen its own permissions; clearing falls back', () =>
    Effect.gen(function* () {
      const { kernel } = yield* workspace({ approvals: { projects: { web: 'auto-edit' } } })
      const agent = agentIn('t1', 'web')
      const denied = yield* Effect.flip(kernel.invoke(approvalsSetMode, { level: 'thread', id: 't1', mode: 'full-auto' }).pipe(withInvocation(agent)))
      assert.isTrue(denied._tag === 'OperationDenied' && denied.reason.includes('Ask the person'))
      yield* kernel.invoke(approvalsSetMode, { level: 'thread', id: 't1', mode: 'ask' }).pipe(withInvocation(alice))
      assert.strictEqual((yield* Effect.flip(kernel.invoke(fsWrite, { path: 'd.txt', content: 'd' }).pipe(withInvocation(agent))))._tag, 'ApprovalRequired')
      yield* kernel.invoke(approvalsSetMode, { level: 'thread', id: 't1', mode: null }).pipe(withInvocation(alice))
      assert.deepStrictEqual(yield* kernel.invoke(approvalsGetMode, {}).pipe(withInvocation(agent)), { mode: 'auto-edit', source: 'project' })
      assert.isTrue((yield* kernel.invoke(fsWrite, { path: 'd.txt', content: 'd' }).pipe(withInvocation(agent))).created)
    }),
  )

  it.live('a client over MCP, a plan’s step, a trigger and a plugin are refused it as well, and the mode never moves', () =>
    Effect.gen(function* () {
      const { kernel } = yield* workspace({ approvals: { projects: { web: 'ask' } } })
      // A guest is a person to the kernel, so the person mark alone admits it: `approvals.setMode` is also owner-only, and the
      // door refuses a guest or a paired device whatever it exposes (`packages/runtime/test/guest-exposure.test.ts`,
      // `packages/transport/src/exposure.ts`). Every other kind of caller is refused here, on the call itself.
      for (const participant of callersBesides('alice').filter(caller => caller.kind !== 'human')) {
        const denied = yield* Effect.flip(
          kernel
            .invoke(approvalsSetMode, { level: 'thread', id: 't1', mode: 'full-access' })
            .pipe(withInvocation({ participant, scope: { thread: 't1', project: 'web' }, correlationId: 'not-a-person' })),
        )
        assert.isTrue(denied._tag === 'OperationDenied' && denied.reason.includes('only a person may'), participant.id)
      }
      assert.strictEqual((yield* kernel.invoke(approvalsGetMode, { thread: 't1' })).mode, 'ask', 'a refused call changed no mode')
      yield* kernel.invoke(approvalsSetMode, { level: 'thread', id: 't1', mode: 'auto-edit' }).pipe(withInvocation(alice))
      assert.deepStrictEqual(yield* kernel.invoke(approvalsGetMode, { thread: 't1' }), { mode: 'auto-edit', source: 'thread' })
    }),
  )

  it.live('a thread’s kept mode wins over its project, and one that could not be written changes nothing', () =>
    Effect.gen(function* () {
      const threadModes = {
        of: (thread: string) => Effect.succeed(thread === 'yolo' ? Option.some<ApprovalMode>('full-access') : Option.none<ApprovalMode>()),
        save: () => Effect.fail(ModeNotSaved.from({ message: 'the disk is full' })),
      }
      const { kernel } = yield* workspace({ approvals: { projects: { web: 'ask' }, threadModes } })
      assert.isTrue((yield* kernel.invoke(fsWrite, { path: 'y.txt', content: 'y' }).pipe(withInvocation(agentIn('yolo', 'web')))).created)
      assert.strictEqual(
        (yield* Effect.flip(kernel.invoke(fsWrite, { path: 'z.txt', content: 'z' }).pipe(withInvocation(agentIn('other', 'web')))))._tag,
        'ApprovalRequired',
      )
      const refused = yield* Effect.flip(kernel.invoke(approvalsSetMode, { level: 'thread', id: 'yolo', mode: 'ask' }).pipe(withInvocation(alice)))
      assert.strictEqual(refused._tag, 'ApprovalModeNotSaved')
      assert.include(refused.message, 'the one before still holds')
      assert.deepStrictEqual(yield* kernel.invoke(approvalsGetMode, {}).pipe(withInvocation(agentIn('yolo', 'web'))), { mode: 'full-access', source: 'thread' })
    }),
  )

  it.live('every mutating tool says in its description that it runs only when the person asked', () =>
    Effect.gen(function* () {
      const { kernel } = yield* workspace({ approvals: {} })
      const operations = yield* kernel.operations
      const mutations = operations.filter(operation => operation.kind === 'mutation')
      assert.includeMembers(
        mutations.map(operation => operation.id),
        ['fs.write', 'fs.edit', 'fs.applyPatch', 'shell.run', 'shell.kill', 'approvals.setMode'],
      )
      // `shell.guard` is called by a launched session's own hook and `shell.readingProgram` by the plugin that launches it,
      // never by an agent or on a person's request: no "asked" to state.
      for (const operation of mutations.filter(each => each.id !== 'shell.guard' && each.id !== 'shell.readingProgram'))
        assert.include(operation.description ?? '', 'only when the person asked', operation.id)
    }),
  )
})

describe('one answer for several calls of an operation', () => {
  it('is offered where the mode, or the operation itself, makes every call ask', () => {
    const asks = { ...fsRead, asksAs: 'adds a note' }
    const sometimes = { ...fsRead, asksAs: { does: 'removes a note', onlyWith: ['confirm'] } }
    const table = (['ask', 'auto-edit', 'full-access'] as const).map(mode =>
      [shellRun, fsWrite, fsRead, asks, sometimes].map(operation => GuardedCall.asksEach(operation, mode)),
    )
    assert.deepStrictEqual(table, [
      [true, true, false, true, false],
      [true, false, false, true, false],
      [false, false, false, true, false],
    ])
  })
})
