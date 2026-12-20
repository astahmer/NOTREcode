import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Effect, Option, Schema } from 'effect'
import { type ApprovalMode, approvalsGetMode, approvalsSetMode, fsEdit, fsRead, fsWrite, shellKill, shellRun } from '../src/contracts.ts'
import { approvalsPlugin } from '../src/index.ts'
import { agentIn, alice, workspace } from './harness.ts'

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
      assert.isTrue(denied._tag === 'ApprovalModeChangeDenied' && denied.hint.includes('user'))
      yield* kernel.invoke(approvalsSetMode, { level: 'thread', id: 't1', mode: 'ask' }).pipe(withInvocation(alice))
      assert.strictEqual((yield* Effect.flip(kernel.invoke(fsWrite, { path: 'd.txt', content: 'd' }).pipe(withInvocation(agent))))._tag, 'ApprovalRequired')
      yield* kernel.invoke(approvalsSetMode, { level: 'thread', id: 't1', mode: null }).pipe(withInvocation(alice))
      assert.deepStrictEqual(yield* kernel.invoke(approvalsGetMode, {}).pipe(withInvocation(agent)), { mode: 'auto-edit', source: 'project' })
      assert.isTrue((yield* kernel.invoke(fsWrite, { path: 'd.txt', content: 'd' }).pipe(withInvocation(agent))).created)
    }),
  )

  it.live("a thread's configured mode (threadMode) sits under approvals.setMode for the thread and over the project", () =>
    Effect.gen(function* () {
      const configured = (thread: string) => Effect.succeed(thread === 'yolo' ? Option.some<ApprovalMode>('full-access') : Option.none<ApprovalMode>())
      const { kernel } = yield* workspace({ approvals: { projects: { web: 'ask' }, threadMode: configured } })
      assert.isTrue((yield* kernel.invoke(fsWrite, { path: 'y.txt', content: 'y' }).pipe(withInvocation(agentIn('yolo', 'web')))).created)
      assert.deepStrictEqual(yield* kernel.invoke(approvalsGetMode, {}).pipe(withInvocation(agentIn('yolo', 'web'))), { mode: 'full-access', source: 'thread' })
      assert.strictEqual(
        (yield* Effect.flip(kernel.invoke(fsWrite, { path: 'z.txt', content: 'z' }).pipe(withInvocation(agentIn('other', 'web')))))._tag,
        'ApprovalRequired',
      )
      yield* kernel.invoke(approvalsSetMode, { level: 'thread', id: 'yolo', mode: 'ask' }).pipe(withInvocation(alice))
      assert.deepStrictEqual(yield* kernel.invoke(approvalsGetMode, {}).pipe(withInvocation(agentIn('yolo', 'web'))), { mode: 'ask', source: 'thread' })
    }),
  )

  it.live('every mutating tool says in its description that it runs only when the user asked', () =>
    Effect.gen(function* () {
      const { kernel } = yield* workspace({ approvals: {} })
      const operations = yield* kernel.operations
      const mutations = operations.filter(operation => operation.kind === 'mutation')
      assert.includeMembers(
        mutations.map(operation => operation.id),
        ['fs.write', 'fs.edit', 'fs.applyPatch', 'shell.run', 'shell.kill', 'approvals.setMode'],
      )
      // `shell.guard` is called by a launched session's own hook, never by an agent or on a person's request: no "asked" to state.
      for (const operation of mutations.filter(each => each.id !== 'shell.guard'))
        assert.include(operation.description ?? '', 'only when the user asked', operation.id)
    }),
  )
})
