import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { contribute } from '@notrecode/kernel/contribution'
import { withInvocation } from '@notrecode/kernel/invocation'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin, type Plugin } from '@notrecode/kernel/plugin'
import { SqlitePlatform, withDatabaseFile } from '@notrecode/kernel-test/database'
import { runsPlugin } from '@notrecode/runs'
import { runsGet, runsList, runsRecover, RunStates, runsStart, runsWatch } from '@notrecode/runs/contracts'
import { awaitApproval, runKind } from '@notrecode/runs/authoring'
import { agentRun } from '@notrecode/agent-loop/contracts'
import { ModelsConfig } from '@notrecode/models'
import { messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { threadsPlugin } from '@notrecode/threads'
import { agentLoopPlugin } from '@notrecode/agent-loop'
import { modelsPlugin, scriptedModels } from '@notrecode/models'
import { ShellJobs, toolsCorePlugin, Workspace } from '@notrecode/tools-core'
import { Clock, Deferred, Effect, FileSystem, Layer, Path, Schema, Stream } from 'effect'
import {
  type LandingProject,
  workspacesCreate,
  workspacesForget,
  workspacesGet,
  workspacesLanding,
  workspacesList,
  workspacesRemove,
} from '../src/contracts.ts'
import { FolderRemoval } from '../src/folder-removal.ts'
import { workspacePlugin } from '../src/index.ts'
import { asThread, executable, initRepo, installationRoot, jjEnvironment } from './harness.ts'

/**
 * One server "process" over a database file: the runs engine beside the workspace plugin, so a removal is the durable run
 * a real installation makes of it. Two boots on one file are a restart, and a lifetime that ends is a server that stopped.
 */
// oxlint-disable-next-line typescript/no-explicit-any -- accepts the plugins a case builds, like makeKernelWithBus
const boot = (db: string, plugins: ReadonlyArray<Plugin<any>>, options: { readonly autoWorkspace?: string; readonly jj?: string } = {}) =>
  Effect.gen(function* () {
    const sql = yield* Layer.build(SqlitePlatform.node({ filename: db }))

    return yield* makeKernelWithBus([
      runsPlugin(),
      workspacePlugin({
        command: options.jj ?? (yield* executable('jj')),
        git: { command: yield* executable('git') },
        environment: jjEnvironment,
        autoWorkspace: options.autoWorkspace === undefined ? undefined : { projectRoot: options.autoWorkspace },
      }),
      toolsCorePlugin(),
      ...plugins,
    ]).pipe(Effect.provideContext(sql))
  })

const heldKind = 'fixture.held-work'

/** A run of the thread parked on an approval: live work in a workspace, which a removal may not delete under it. */
const heldWork = definePlugin({
  id: 'fixture-held-work',
  version: '1.0.0',
  setup: Effect.succeed(
    runKind({
      kind: heldKind,
      description: 'Parks on an approval until cancelled.',
      input: Schema.Struct({}),
      output: Schema.Struct({}),
      startOperation: null,
      run: () => Effect.as(awaitApproval('hold the workspace'), {}),
    }),
  ),
})

/**
 * The real jj behind a script that fails one read the way a held lock does: a failure that is not a workspace the
 * repository forgot, so the checks may not read it as "nobody else works here".
 */
const lockedJj = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const jj = yield* executable('jj')
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-locked-jj-' })
  const command = path.join(directory, 'jj')
  yield* fs.writeFileString(
    command,
    String.raw`#!/bin/sh
case " $* " in
  *working_copies*) printf 'Error: Failed to snapshot the working copy: another process holds the lock\n' >&2; exit 1 ;;
  *) exec "${jj}" "$@" ;;
esac
`,
  )
  yield* fs.chmod(command, 0o755)

  return command
})

/** What a test provides once: the platform, the installation's own workspace root and the shell jobs the tools read. */
const platform = Layer.mergeAll(NodeServices.layer, Workspace.layer(installationRoot), ShellJobs.layer)

/**
 * Holds the removal's first step open until a test releases it: the step a server is in when the person's call has
 * already been answered. Added as a plugin, so the removal under test is unchanged.
 */
const gateOnForget = Effect.gen(function* () {
  const reached = yield* Deferred.make<void>()
  const release = yield* Deferred.make<void>()
  const plugin = definePlugin({
    id: 'fixture-workspace-forget-gate',
    version: '1.0.0',
    setup: Effect.succeed([
      contribute(workspacesForget).around({
        name: 'gate',
        band: 'outermost',
        wrap: next => input => Effect.andThen(Effect.andThen(Deferred.succeed(reached, undefined), Deferred.await(release)), next(input)),
      }),
    ]),
  })

  return { plugin, reached: Deferred.await(reached), release: Deferred.succeed(release, undefined) }
})

/** The run once it ended: its last lifecycle event, read from its own journal. */
const settle = (kernel: KernelShape, runId: string) =>
  kernel.stream(runsWatch, { runId }).pipe(
    Stream.takeUntil(entry => entry.event._tag === 'Lifecycle' && RunStates.isTerminal(entry.event.state)),
    Stream.runDrain,
  )

/** The steps a removal journaled, in order. */
const steps = (kernel: KernelShape, runId: string) => Effect.map(kernel.invoke(runsGet, { runId }), run => run.activities.map(activity => activity.name))

/** The clock moved `millis` ahead: what the next server sees once a stopped one's lease lapsed, without waiting. */
const clockAhead = (millis: number) =>
  Effect.map(Clock.Clock, (base): Clock.Clock => ({
    currentTimeMillisUnsafe: () => base.currentTimeMillisUnsafe() + millis,
    currentTimeMillis: Effect.sync(() => base.currentTimeMillisUnsafe() + millis),
    currentTimeNanosUnsafe: () => base.currentTimeNanosUnsafe() + BigInt(millis) * 1_000_000n,
    currentTimeNanos: Effect.sync(() => base.currentTimeNanosUnsafe() + BigInt(millis) * 1_000_000n),
    monotonicTimeNanosUnsafe: () => base.monotonicTimeNanosUnsafe(),
    monotonicTimeNanos: base.monotonicTimeNanos,
    sleep: duration => base.sleep(duration),
  }))

/**
 * Where a removal happens: a real jj workspace in a scratch folder, a real `rm`, and the record the store keeps. Every
 * case makes its own repository with `initRepo`, so no test ever points at a checkout someone works in.
 */
describe('removing a workspace in the background', () => {
  it.live('a refused removal answers at once and removes nothing: no folder touched, no run started', () =>
    withDatabaseFile('removal-refused.db', db =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const { root } = yield* initRepo
        const kernel = yield* boot(db, [])
        const workspace = yield* kernel.invoke(workspacesCreate, { thread: 't1', project: root })
        yield* fs.writeFileString(path.join(workspace.path, 'work.txt'), 'work no landing covers\n')

        const refused = yield* Effect.flip(kernel.invoke(workspacesRemove, { thread: 't1', confirm: true }))
        assert.strictEqual(refused._tag, 'WorkspaceHasChanges')
        assert.isTrue(yield* fs.exists(path.join(workspace.path, 'work.txt')), 'the work is still there')
        assert.deepStrictEqual(yield* kernel.invoke(runsList, { kind: 'workspace.remove' }), [], 'nothing was started')
        assert.strictEqual((yield* kernel.invoke(workspacesGet, { thread: 't1' })).path, workspace.path)
      }),
    ).pipe(Effect.provide(platform)),
  )

  it.live('the answer comes before the files are gone, and the run says which step it is on', () =>
    withDatabaseFile('removal-answer-first.db', db =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const { root, jj } = yield* initRepo
        const gate = yield* gateOnForget
        const kernel = yield* boot(db, [gate.plugin])
        const workspace = yield* kernel.invoke(workspacesCreate, { thread: 't1', project: root })

        const removed = yield* kernel.invoke(workspacesRemove, { thread: 't1', confirm: true })
        assert.notStrictEqual(removed.runId, '', 'the call answers with the run that goes on without it')

        // The removal is parked in its first step: the person already has their answer, and the folder is untouched.
        yield* gate.reached
        assert.isTrue(yield* fs.exists(workspace.path), 'the folder came apart behind the answer')
        assert.strictEqual((yield* kernel.invoke(runsGet, { runId: removed.runId })).state, 'running')
        // And it reads as being deleted until the run drops its record.
        assert.deepStrictEqual(
          (yield* kernel.invoke(workspacesList, {})).map(entry => entry.removal?.runId),
          [removed.runId],
        )

        yield* gate.release
        yield* settle(kernel, removed.runId)
        assert.isFalse(yield* fs.exists(workspace.path), 'the folder is gone once the run ended')
        assert.strictEqual((yield* kernel.invoke(runsGet, { runId: removed.runId })).state, 'completed')
        assert.deepStrictEqual(yield* steps(kernel, removed.runId), ['forget the workspace', 'remove the files', 'drop the record'])
        assert.strictEqual((yield* Effect.flip(kernel.invoke(workspacesGet, { thread: 't1' })))._tag, 'WorkspaceNotFound')
        assert.notInclude(yield* jj.text(['workspace', 'list'], { cwd: root }), 'thread-t1', 'jj forgot the workspace too')
      }),
    ).pipe(Effect.provide(platform)),
  )

  it.live('a second request while it runs is refused with the run that is already removing it', () =>
    withDatabaseFile('removal-twice.db', db =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const { root } = yield* initRepo
        const gate = yield* gateOnForget
        const kernel = yield* boot(db, [gate.plugin])
        const workspace = yield* kernel.invoke(workspacesCreate, { thread: 't1', project: root })

        const first = yield* kernel.invoke(workspacesRemove, { thread: 't1', confirm: true })
        yield* gate.reached
        // `force` does not start a second removal either: one folder is deleted once.
        const second = yield* Effect.flip(kernel.invoke(workspacesRemove, { thread: 't1', confirm: true, force: true }))
        assert.strictEqual(second._tag, 'WorkspaceRemovalInProgress')
        if (second._tag === 'WorkspaceRemovalInProgress') {
          assert.strictEqual(second.runId, first.runId)
          assert.include(second.hint, 'notre runs follow')
        }
        assert.lengthOf(yield* kernel.invoke(runsList, { kind: 'workspace.remove' }), 1, 'one removal, not two')

        yield* gate.release
        yield* settle(kernel, first.runId)
        assert.isFalse(yield* fs.exists(workspace.path))
      }),
    ).pipe(Effect.provide(platform)),
  )

  it.live('a removal that fails in the middle keeps the record, says why, and can be asked for again', () =>
    withDatabaseFile('removal-fails.db', db =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const { root, jj } = yield* initRepo
        const kernel = yield* boot(db, [])
        const workspace = yield* kernel.invoke(workspacesCreate, { thread: 't1', project: root })
        // A folder nothing may write into: `rm` cannot empty it, and the file system service cannot either.
        yield* fs.writeFileString(path.join(workspace.path, 'inside.txt'), 'inside\n')
        yield* fs.chmod(workspace.path, 0o500)

        const failed = yield* Effect.flip(kernel.invoke(workspacesRemove, { thread: 't1', confirm: true, force: true, wait: true }))
        assert.strictEqual(failed._tag, 'WorkspaceRemovalFailed')
        if (failed._tag === 'WorkspaceRemovalFailed') {
          assert.include(failed.hint, 'notre runs get', 'the failure names the next step')
          assert.include(failed.hint, 'again')
        }
        assert.isTrue(yield* fs.exists(path.join(workspace.path, 'inside.txt')), 'the folder is still there')
        assert.strictEqual((yield* kernel.invoke(workspacesGet, { thread: 't1' })).path, workspace.path, 'the record stays')
        const [run] = yield* kernel.invoke(runsList, { kind: 'workspace.remove' })
        assert.strictEqual(run?.state, 'failed')
        assert.isNotNull(run?.reason ?? null)

        // Fixed, the same removal goes through: the jj workspace is already forgotten, and forgetting it again is no error.
        yield* fs.chmod(workspace.path, 0o700)
        const again = yield* kernel.invoke(workspacesRemove, { thread: 't1', confirm: true, force: true, wait: true })
        assert.notStrictEqual(again.runId, '')
        assert.isFalse(yield* fs.exists(workspace.path))
        assert.strictEqual((yield* Effect.flip(kernel.invoke(workspacesGet, { thread: 't1' })))._tag, 'WorkspaceNotFound')
        assert.notInclude(yield* jj.text(['workspace', 'list'], { cwd: root }), 'thread-t1')
      }),
    ).pipe(Effect.provide(platform)),
  )

  it.live('a server that stops in the middle finishes the removal after its restart, and never deletes a folder made anew', () =>
    withDatabaseFile('removal-restart.db', db =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const { root } = yield* initRepo
        const gate = yield* gateOnForget
        const plugins = [gate.plugin]

        // The first server answers, starts the removal, and stops in the middle of its first step.
        const stopped = yield* Effect.scoped(
          Effect.gen(function* () {
            const kernel = yield* boot(db, plugins)
            const workspace = yield* kernel.invoke(workspacesCreate, { thread: 't1', project: root })
            const removed = yield* kernel.invoke(workspacesRemove, { thread: 't1', confirm: true })
            yield* gate.reached
            assert.isTrue(yield* fs.exists(workspace.path))

            return { workspace, removed }
          }),
        )
        // Meanwhile the folder is deleted by hand and a different one is made at its place.
        const folder = stopped.workspace.path
        yield* fs.remove(folder, { recursive: true, force: true })
        yield* fs.makeDirectory(folder, { recursive: true })
        yield* fs.writeFileString(path.join(folder, 'someone-else.txt'), 'not the folder this removal set out to delete\n')
        yield* gate.release

        // The next server takes the run over and finds a folder this removal never set out to delete.
        const second = yield* boot(db, plugins)
        yield* second.invoke(runsRecover, {}).pipe(Effect.provideService(Clock.Clock, yield* clockAhead(60_000)))
        const finished = yield* second.invoke(runsGet, { runId: stopped.removed.runId })
        assert.strictEqual(finished.state, 'failed')
        assert.include(finished.reason ?? '', 'WorkspaceFolderChanged')
        assert.isTrue(yield* fs.exists(path.join(folder, 'someone-else.txt')), 'the folder made anew is still there')
        assert.strictEqual((yield* second.invoke(workspacesGet, { thread: 't1' })).path, folder, 'and the record waits for an answer')

        // Asked again, the checks that come first see a folder that is no longer a checkout holding a file no commit
        // carries: a refusal, and nothing there is deleted. The record waits for the person to take that folder.
        const again = yield* Effect.flip(second.invoke(workspacesRemove, { thread: 't1', confirm: true, force: true }))
        assert.strictEqual(again._tag, 'WorkspaceHasIgnoredFiles')
        if (again._tag === 'WorkspaceHasIgnoredFiles') assert.deepStrictEqual(again.files, ['someone-else.txt'])
        assert.isTrue(yield* fs.exists(path.join(folder, 'someone-else.txt')))
        assert.strictEqual((yield* second.invoke(workspacesGet, { thread: 't1' })).path, folder)
      }),
    ).pipe(Effect.provide(platform)),
  )

  it.live('a note written after the answer keeps the folder when the removal runs after a restart', () =>
    withDatabaseFile('removal-late-note.db', db =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const { root, jj } = yield* initRepo
        // `main` ignores `.tmp/`, where an agent keeps its notes: a note there is a file no commit carries, not a revision.
        yield* fs.writeFileString(path.join(root, '.gitignore'), '.tmp/\n')
        yield* jj.text(['describe', '-m', 'ignore notes'], { cwd: root })
        yield* jj.text(['bookmark', 'set', 'main', '-r', '@'], { cwd: root })
        yield* jj.text(['new'], { cwd: root })
        const { workspace, runId } = yield* Effect.scoped(
          Effect.gen(function* () {
            const server = yield* boot(db, [])
            const workspace = yield* server.invoke(workspacesCreate, { thread: 't1', project: root })
            const folder = yield* FolderRemoval.at(fs, workspace.path)
            const askedAt = yield* Clock.currentTimeMillis
            // The call answered and the server stopped before the run's first step: journaled, nothing deleted.
            const started = yield* server.invoke(runsStart, {
              kind: 'workspace.remove',
              input: { thread: 't1', name: workspace.name, path: workspace.path, folder, force: false, person: true, askedAt },
              threadId: 't1',
              deferDrive: true,
            })

            return { workspace, runId: started.runId }
          }),
        )
        // Meanwhile somebody writes a note no commit carries, which the person never agreed to lose.
        yield* fs.makeDirectory(path.join(workspace.path, '.tmp'), { recursive: true })
        yield* fs.writeFileString(path.join(workspace.path, '.tmp', 'notes.md'), 'only on this disk\n')

        const second = yield* boot(db, [])
        yield* second.invoke(runsRecover, {}).pipe(Effect.provideService(Clock.Clock, yield* clockAhead(60_000)))
        const ended = yield* second.invoke(runsGet, { runId })
        assert.strictEqual(ended.state, 'failed', 'the checks run again before anything is forgotten')
        assert.include(ended.reason ?? '', 'notes.md', 'and name the file the person never agreed to lose')
        assert.isTrue(yield* fs.exists(path.join(workspace.path, '.tmp', 'notes.md')), 'the note is still there')
        assert.strictEqual((yield* second.invoke(workspacesGet, { thread: 't1' })).path, workspace.path, 'and the record waits for an answer')
      }),
    ).pipe(Effect.provide(platform)),
  )

  it.live("a run that started after the answer refuses the removal, even with a person's force", () =>
    withDatabaseFile('removal-after-answer.db', db =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const { root } = yield* initRepo
        const { workspace, runId } = yield* Effect.scoped(
          Effect.gen(function* () {
            const server = yield* boot(db, [heldWork])
            const workspace = yield* server.invoke(workspacesCreate, { thread: 't1', project: root })
            const folder = yield* FolderRemoval.at(fs, workspace.path)
            const askedAt = yield* Clock.currentTimeMillis
            const started = yield* server.invoke(runsStart, {
              kind: 'workspace.remove',
              input: { thread: 't1', name: workspace.name, path: workspace.path, folder, force: true, person: true, askedAt },
              threadId: 't1',
              deferDrive: true,
            })

            return { workspace, runId: started.runId }
          }),
        )
        // A turn starts in the folder after the person answered: what they agreed to delete is no longer what is there.
        const second = yield* boot(db, [heldWork])
        // The held run parks on its approval: `runs.start` answers once it does, and it stays live in the folder.
        yield* second.invoke(runsStart, { kind: heldKind, input: {}, threadId: 't1' })
        yield* second.invoke(runsRecover, {}).pipe(Effect.provideService(Clock.Clock, yield* clockAhead(60_000)))
        const ended = yield* second.invoke(runsGet, { runId })
        assert.strictEqual(ended.state, 'failed')
        assert.include(ended.reason ?? '', 'run ', 'the refusal names the run that started after the answer')
        assert.isTrue(yield* fs.exists(workspace.path), 'nothing was deleted')
        assert.strictEqual((yield* second.invoke(workspacesGet, { thread: 't1' })).path, workspace.path)
      }),
    ).pipe(Effect.provide(platform)),
  )

  it.live('asked again without force after the files step failed, an agent finishes the removal', () =>
    withDatabaseFile('removal-agent-retry.db', db =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const { root, jj } = yield* initRepo
        const kernel = yield* boot(db, [])
        const workspace = yield* kernel.invoke(workspacesCreate, { thread: 't1', project: root })
        // A folder nothing may write into: `rm` cannot empty it, so the run stops in its second step, after jj forgot it.
        yield* fs.writeFileString(path.join(workspace.path, 'inside.txt'), 'inside\n')
        yield* fs.chmod(workspace.path, 0o500)
        // A person asks, and `force` discards the note inside: the run starts, forgets the workspace, then cannot empty it.
        const failed = yield* Effect.flip(
          kernel.invoke(workspacesRemove, { thread: 't1', confirm: true, wait: true, force: true }).pipe(withInvocation(asThread('t1'))),
        )
        assert.strictEqual(failed._tag, 'WorkspaceRemovalFailed')
        assert.notInclude(yield* jj.text(['workspace', 'list'], { cwd: root }), 'thread-t1', 'the first step forgot it before the second failed')

        // The obstacle is gone; what is left is a folder that is no longer a checkout. An agent asking again (no `force`, no
        // person) has to be able to finish what the person asked for.
        yield* fs.chmod(workspace.path, 0o700)
        yield* fs.remove(path.join(workspace.path, 'inside.txt'))
        const again = yield* kernel.invoke(workspacesRemove, { thread: 't1', confirm: true, wait: true })
        assert.notStrictEqual(again.runId, '')
        assert.isFalse(yield* fs.exists(workspace.path), 'the folder the person asked to delete is gone')
        assert.strictEqual((yield* Effect.flip(kernel.invoke(workspacesGet, { thread: 't1' })))._tag, 'WorkspaceNotFound')
      }),
    ).pipe(Effect.provide(platform)),
  )

  it.live('a turn sent while the removal runs is refused, and works once the folder is gone', () =>
    withDatabaseFile('removal-turn.db', db =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const { root } = yield* initRepo
        const gate = yield* gateOnForget
        // The agent's own kernel: a thread makes its workspace on its first turn, which is the wrap a removal has to stop.
        const kernel = yield* boot(
          db,
          [
            threadsPlugin,
            modelsPlugin({ usage: false }),
            scriptedModels({ turns: [{ text: ['Done.'] }, { text: ['Done again.'] }] }),
            agentLoopPlugin({ defaultModel: 'scripted/default' }),
            gate.plugin,
          ],
          { autoWorkspace: root },
        )
        const thread = yield* kernel.invoke(threadsCreate, { title: 'Being deleted', project: root })
        yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'Go.' }] })
        const first = yield* kernel.invoke(agentRun, { threadId: thread.id, wait: true })
        assert.strictEqual(first.state, 'completed')
        const workspace = yield* kernel.invoke(workspacesGet, { thread: thread.id })

        // The person removes it; the removal is held in its first step, so the record and the folder are still there.
        const removed = yield* kernel.invoke(workspacesRemove, { thread: thread.id, confirm: true })
        yield* gate.reached
        const refused = yield* Effect.flip(kernel.invoke(agentRun, { threadId: thread.id }))
        assert.strictEqual(refused._tag, 'AgentLoopFailure')
        if (refused._tag === 'AgentLoopFailure') {
          assert.include(refused.message, "This thread's workspace is being deleted")
          assert.include(refused.hint, 'Nothing of this message was sent')
        }
        // And another workspace beside it would be a second folder for one thread.
        const again = yield* Effect.flip(kernel.invoke(workspacesCreate, { thread: thread.id, project: root }))
        assert.strictEqual(again._tag, 'WorkspaceRemovalInProgress')
        assert.include(again.hint, 'being deleted')

        yield* gate.release
        yield* settle(kernel, removed.runId)
        assert.isFalse(yield* fs.exists(workspace.path), 'the folder is gone')

        // Afterwards the thread works again, in a workspace it makes for itself.
        yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'Again.' }] })
        const after = yield* kernel.invoke(agentRun, { threadId: thread.id, wait: true })
        assert.strictEqual(after.state, 'completed')
        const made = yield* kernel.invoke(workspacesGet, { thread: thread.id })
        assert.isTrue(yield* fs.exists(path.join(made.path, '.jj')), 'a fresh checkout under the same name')
        assert.notEqual(made.createdAt, workspace.createdAt, 'the record is the one the second turn made, not the deleted one')
      }).pipe(Effect.provide(Layer.mergeAll(platform, Layer.succeed(ModelsConfig, {})))),
    ),
  )

  it.live('its first step forgets the workspace in jj and leaves the folder where it is', () =>
    withDatabaseFile('removal-forget.db', db =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const { root, jj } = yield* initRepo
        const kernel = yield* boot(db, [])
        const workspace = yield* kernel.invoke(workspacesCreate, { thread: 't1', project: root })

        const forgotten = yield* kernel.invoke(workspacesForget, { thread: 't1' })
        assert.lengthOf(forgotten.forgotten, 1)
        assert.include(forgotten.forgotten[0] ?? '', 'thread-t1')
        assert.isTrue(yield* fs.exists(workspace.path), 'the folder is still there: only the next step deletes it')
        assert.notInclude(yield* jj.text(['workspace', 'list'], { cwd: root }), 'thread-t1')
        assert.strictEqual((yield* kernel.invoke(workspacesGet, { thread: 't1' })).path, workspace.path)
      }),
    ).pipe(Effect.provide(platform)),
  )

  it.live('a failure from the workspace the thread had before is not shown on the row of the one it has now', () =>
    withDatabaseFile('removal-old-failure.db', db =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const { root } = yield* initRepo
        // A second repository, so the workspace the thread gets afterwards sits at another path: a folder `rm` left behind
        // is a record of its own, and what this case is about is the row, not that.
        const other = yield* initRepo
        const kernel = yield* boot(db, [])
        const first = yield* kernel.invoke(workspacesCreate, { thread: 't1', project: root })
        // A folder nothing may write into: the removal forgets the workspace, then cannot empty the folder.
        yield* fs.writeFileString(path.join(first.path, 'inside.txt'), 'inside\n')
        yield* Effect.addFinalizer(() => fs.chmod(first.path, 0o700).pipe(Effect.ignore))
        yield* fs.chmod(first.path, 0o500)
        const failed = yield* Effect.flip(kernel.invoke(workspacesRemove, { thread: 't1', confirm: true, force: true, wait: true }))
        assert.strictEqual(failed._tag, 'WorkspaceRemovalFailed')
        // The board's own row for the thread, as `workspaces.landing` answers it: nothing here narrows the shape.
        const rowOf = (board: { readonly projects: ReadonlyArray<LandingProject> }) =>
          board.projects.flatMap(project => project.rows).find(row => row.thread === 't1')
        const afterFailure = rowOf(yield* kernel.invoke(workspacesLanding, {}))
        assert.strictEqual(afterFailure?.removalFailure?.runId, (yield* kernel.invoke(runsList, { kind: 'workspace.remove' }))[0]?.runId)

        // Fixed, the same removal goes through and the record is dropped; the thread then gets a workspace of its own again.
        yield* fs.chmod(first.path, 0o700)
        yield* kernel.invoke(workspacesRemove, { thread: 't1', confirm: true, force: true, wait: true })
        const second = yield* kernel.invoke(workspacesCreate, { thread: 't1', project: other.root })
        assert.notEqual(second.createdAt, first.createdAt, 'a record of its own, made after the failure')
        // Nothing of that old failure is about this workspace: its row shows the workspace, not a removal that is over.
        const row = rowOf(yield* kernel.invoke(workspacesLanding, {}))
        assert.strictEqual(row?.thread, 't1')
        assert.isUndefined(row?.removalFailure, 'the failed removal belongs to the record it kept, and that one is gone')
      }),
    ).pipe(Effect.provide(platform)),
  )

  it.live('a turn is refused in a folder being deleted even when the thread makes no workspace for itself', () =>
    withDatabaseFile('removal-turn-kept-by-hand.db', db =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const { root } = yield* initRepo
        const gate = yield* gateOnForget
        // No `autoWorkspace`: the kernel makes no workspace on its own, so the refusal may not ride on that wrap.
        const kernel = yield* boot(db, [
          threadsPlugin,
          modelsPlugin({ usage: false }),
          scriptedModels({ turns: [{ text: ['Done.'] }, { text: ['Done again.'] }] }),
          agentLoopPlugin({ defaultModel: 'scripted/default' }),
          gate.plugin,
        ])
        const thread = yield* kernel.invoke(threadsCreate, { title: 'Kept by hand', project: root })
        const workspace = yield* kernel.invoke(workspacesCreate, { thread: thread.id, project: root })
        yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'Go.' }] })

        const removed = yield* kernel.invoke(workspacesRemove, { thread: thread.id, confirm: true })
        yield* gate.reached
        const refused = yield* Effect.flip(kernel.invoke(agentRun, { threadId: thread.id }))
        assert.strictEqual(refused._tag, 'AgentLoopFailure')
        if (refused._tag === 'AgentLoopFailure') assert.include(refused.message, "This thread's workspace is being deleted")

        yield* gate.release
        yield* settle(kernel, removed.runId)
        assert.isFalse(yield* fs.exists(workspace.path), 'the folder is gone')
        // Afterwards the same turn works: the thread has no workspace, and nothing refused it.
        yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'Again.' }] })
        const after = yield* kernel.invoke(agentRun, { threadId: thread.id, wait: true })
        assert.strictEqual(after.state, 'completed')
        assert.strictEqual((yield* Effect.flip(kernel.invoke(workspacesGet, { thread: thread.id })))._tag, 'WorkspaceNotFound')
      }).pipe(Effect.provide(Layer.mergeAll(platform, Layer.succeed(ModelsConfig, {})))),
    ),
  )

  it.live('a jj read that failed for another cause refuses the removal instead of answering "nobody works here"', () =>
    withDatabaseFile('removal-lock.db', db =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const { root } = yield* initRepo
        const kernel = yield* boot(db, [], { jj: yield* lockedJj })
        const workspace = yield* kernel.invoke(workspacesCreate, { thread: 't1', project: root })

        const refused = yield* Effect.flip(kernel.invoke(workspacesRemove, { thread: 't1', confirm: true }))
        assert.strictEqual(refused._tag, 'JjCommandFailed', 'a lock is not a reason to delete a folder unseen')
        assert.isTrue(yield* fs.exists(workspace.path), 'nothing was forgotten or deleted')
        assert.deepStrictEqual(yield* kernel.invoke(runsList, { kind: 'workspace.remove' }), [], 'no removal was started')
      }),
    ).pipe(Effect.provide(platform)),
  )
})
