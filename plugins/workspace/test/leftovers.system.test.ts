import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { leftoversPlugin } from '@notrecode/leftovers'
import {
  leftoversAbandonWork,
  leftoversInspect,
  leftoversList,
  leftoversPreview,
  leftoversReap,
  leftoversRemove,
  leftoversKeepCopy,
} from '@notrecode/leftovers/contracts'
import { messagesSend, threadsAdopt, threadsArchive, threadsCreate, threadsExport, threadsDelete } from '@notrecode/threads/contracts'
import { makeThreadsPlugin, threadsPlugin } from '@notrecode/threads'
import { definePlugin, type Plugin } from '@notrecode/kernel/plugin'
import { runsPlugin } from '@notrecode/runs'
import { awaitApproval, runKind } from '@notrecode/runs/authoring'
import { runsStart } from '@notrecode/runs/contracts'
import { toolsCorePlugin } from '@notrecode/tools-core'
import { Clock, Deferred, type Duration, Effect, FileSystem, Logger, Path, Queue, Schema } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { SqlClient } from 'effect/sql'
import { workspacesCreate, workspacesGet } from '../src/contracts.ts'
import { workspacePlugin } from '../src/index.ts'
import { makePoolStore } from '../src/pool-store.ts'
import { asThread, initGitRepo, initRepo, overLimitJj, publishOrigin, services } from './harness.ts'

/** The absolute path of an installed binary, found on `PATH` without spawning a shell (`test/harness.ts` does the same). */
const executable = (name: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    for (const directory of (globalThis.process.env.PATH ?? '').split(':')) {
      if (directory.length === 0) continue
      const candidate = path.join(directory, name)
      if (yield* fs.exists(candidate).pipe(Effect.orElseSucceed(() => false))) return candidate
    }
    return yield* Effect.die(new Error(`${name} is not installed on PATH`))
  }).pipe(Effect.provide(services))

/** JJ has no identity on a fresh machine: the children get one explicitly instead of touching the user's config. */
const environment = { JJ_USER: 'Notrecode Test', JJ_EMAIL: 'test@notrecode.local' }

const scratchHome = Effect.flatMap(FileSystem.FileSystem, fs => fs.makeTempDirectoryScoped({ prefix: 'notre-leftovers-' }))

/** Threads and workspaces in one kernel, plus the leftovers plugin that fans out over kind `workspace`. */
const kernelWith = (
  options: {
    readonly jj?: string
    readonly home?: string
    readonly kinds?: ReadonlyArray<string>
    readonly settleAfter?: Duration.Input
    readonly sweepMinutes?: number
    readonly plugins?: ReadonlyArray<Plugin | Plugin<SqlClient.SqlClient>>
  } = {},
) =>
  Effect.gen(function* () {
    const jj = options.jj ?? (yield* executable('jj'))
    const git = yield* executable('git')
    // A sweep writes when it finished under its home: never the home of whoever runs the test.
    const home = options.home ?? (options.sweepMinutes === undefined ? undefined : yield* scratchHome)
    return yield* makeKernelWithBus([
      options.settleAfter === undefined ? threadsPlugin : makeThreadsPlugin({ settleAfter: options.settleAfter }),
      workspacePlugin({ command: jj, git: { command: git }, environment, home: options.home }),
      toolsCorePlugin(),
      leftoversPlugin({
        kinds: options.kinds ?? ['workspace', 'jj-workspace'],
        ...(home === undefined ? {} : { home }),
        ...(options.sweepMinutes === undefined ? {} : { autoReap: true, autoScanIntervalMinutes: options.sweepMinutes }),
      }),
      ...(options.plugins ?? []),
    ])
  }).pipe(Effect.provide(services))

/** Creates the thread, provisions its workspace and archives it, so the workspace is a leftover. */
const archivedWorkspace = (kernel: KernelShape, project: string, title: string) =>
  Effect.gen(function* () {
    const thread = yield* kernel.invoke(threadsCreate, { title, project })
    const workspace = yield* kernel.invoke(workspacesCreate, { thread: thread.id, project }).pipe(withInvocation(asThread(thread.id)))
    yield* kernel.invoke(threadsArchive, { thread: thread.id })

    return { thread, workspace }
  })

/** An agent's notes in a folder the project ignores: no commit carries them. */
const writeNotes = (folder: string, text: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    yield* fs.makeDirectory(`${folder}/.tmp`, { recursive: true })
    yield* fs.writeFileString(`${folder}/.tmp/report.md`, text)
  })

/** What an unattended sweep's one log line says it removed. */
const Swept = Schema.Struct({
  removed: Schema.Array(Schema.String),
  refused: Schema.Array(Schema.Struct({ id: Schema.String, message: Schema.String })),
})

/** A turn parked on an approval: live, so its thread's session still works in the folder. */
const heldTurn = definePlugin({
  id: 'fixture-held-turn',
  version: '1.0.0',
  setup: Effect.succeed(
    runKind({
      kind: 'fixture.held-turn',
      description: 'Parks on an approval until cancelled.',
      input: Schema.Struct({}),
      output: Schema.Struct({}),
      startOperation: null,
      run: () => Effect.as(awaitApproval('hold the workspace'), {}),
    }),
  ),
})

/** What agents leave under `.tmp`, one file of each kind a person may still want: no commit carries any of them. */
const evidence = ['after.png', 'page.html', 'report.md', 'fix.patch', 'numbers.json']

/** An archived thread with a workspace whose last message and archive happened that many days ago: exported, purged and adopted back with those dates. A `silent` one has no message: it was created then. */
const agedWorkspace = <E = never, R = never>(
  kernel: KernelShape,
  project: string,
  input: { readonly title: string; readonly messageDaysAgo: number; readonly archivedDaysAgo: number; readonly base?: string; readonly silent?: boolean },
  prepare: (folder: string, thread: string) => Effect.Effect<unknown, E, R> = () => Effect.void,
) =>
  Effect.gen(function* () {
    const thread = yield* kernel.invoke(threadsCreate, { title: input.title, project })
    const workspace = yield* kernel
      .invoke(workspacesCreate, { thread: thread.id, project, ...(input.base === undefined ? {} : { base: input.base }) })
      .pipe(withInvocation(asThread(thread.id)))
    // While the thread is still open, so no sweep can meet the archived copy without what this adds.
    yield* prepare(workspace.path, thread.id)
    if (input.silent !== true) yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'done' }] })
    yield* kernel.invoke(threadsArchive, { thread: thread.id })
    const document = yield* kernel.invoke(threadsExport, { threadId: thread.id })
    yield* kernel.invoke(threadsDelete, { threads: [thread.id], confirm: true })
    const now = yield* Clock.currentTimeMillis
    const messageAt = now - input.messageDaysAgo * 86_400_000
    const archivedAt = now - input.archivedDaysAgo * 86_400_000
    yield* kernel.invoke(threadsAdopt, {
      document: {
        ...document,
        thread: { ...document.thread, createdAt: messageAt, updatedAt: archivedAt, archivedAt },
        messages: document.messages.map(message => ({ ...message, at: messageAt })),
      },
    })

    return `workspace:${thread.id}`
  })

/** Describes the copy's work, pushes it to `origin` under `bookmark`, then deletes the local bookmark: only the remote one keeps it. */
const pushOnly = (jj: Effect.Success<typeof initRepo>['jj'], cwd: string, bookmark: string) =>
  Effect.gen(function* () {
    yield* jj.text(['describe', '-m', 'pushed work'], { cwd })
    yield* jj.text(['bookmark', 'create', bookmark, '-r', '@'], { cwd })
    yield* jj.text(['git', 'push', '--bookmark', bookmark], { cwd })
    yield* jj.text(['bookmark', 'forget', bookmark], { cwd })
  })

describe.concurrent('leftovers kind workspace', () => {
  it.live(
    'lists the workspace of an archived thread past the grace period, removes it through workspaces.remove, and lists a purged thread’s at once',
    () =>
      Effect.gen(function* () {
        const { root } = yield* initRepo
        const kernel = yield* kernelWith()
        const fs = yield* FileSystem.FileSystem

        const archived = yield* archivedWorkspace(kernel, root, 'archived thread')
        // Archived just now: inside the 7-day grace period, so not a leftover yet.
        assert.deepStrictEqual((yield* kernel.invoke(leftoversList, { kinds: ['workspace'] })).items, [])

        const purged = yield* archivedWorkspace(kernel, root, 'purged thread')
        yield* kernel.invoke(threadsDelete, { threads: [purged.thread.id], confirm: true })

        const active = yield* kernel.invoke(threadsCreate, { title: 'active thread', project: root })
        yield* kernel.invoke(workspacesCreate, { thread: active.id, project: root }).pipe(withInvocation(asThread(active.id)))

        // A purged thread has no archivedAt: it is a leftover regardless of age. An active thread never is.
        const byAge = yield* kernel.invoke(leftoversList, { kinds: ['workspace'] })
        assert.deepStrictEqual(
          byAge.items.map(entry => [entry.id, entry.removable]),
          [[`workspace:${purged.thread.id}`, true]],
        )

        const all = yield* kernel.invoke(leftoversList, { kinds: ['workspace'], olderThanDays: 0 })
        assert.deepStrictEqual(
          all.items.map(entry => entry.id),
          [`workspace:${archived.thread.id}`, `workspace:${purged.thread.id}`],
        )

        const removed = yield* kernel.invoke(leftoversRemove, {
          ids: all.items.map(entry => entry.id),
          confirm: true,
          olderThanDays: 0,
        })
        assert.deepStrictEqual(removed.outcomes, [
          { id: `workspace:${archived.thread.id}`, removed: true, message: 'Workspace forgotten and its folder deleted.' },
          { id: `workspace:${purged.thread.id}`, removed: true, message: 'Workspace forgotten and its folder deleted.' },
        ])
        assert.isFalse(yield* fs.exists(archived.workspace.path))
        assert.isFalse(yield* fs.exists(purged.workspace.path))
        assert.deepStrictEqual((yield* kernel.invoke(leftoversList, { kinds: ['workspace'], olderThanDays: 0 })).items, [])
      }).pipe(Effect.provide(services)),
    30_000,
  )

  it.live(
    'a copy jj forgot is listed as blocked with the reason, and every other leftover is still listed and removable',
    () =>
      Effect.gen(function* () {
        const { root, jj } = yield* initRepo
        const kernel = yield* kernelWith()
        const fs = yield* FileSystem.FileSystem

        const forgotten = yield* archivedWorkspace(kernel, root, 'forgotten by jj')
        const healthy = yield* archivedWorkspace(kernel, root, 'healthy')
        yield* jj.text(['workspace', 'forget', forgotten.workspace.name], { cwd: root })

        const listed = yield* kernel.invoke(leftoversList, { kinds: ['workspace'], olderThanDays: 0, refresh: true })
        assert.deepStrictEqual(
          listed.kinds.map(kind => [kind.kind, kind.state]),
          [['workspace', 'ok']],
        )
        assert.deepStrictEqual(
          new Map(listed.items.map(item => [item.id, item.removable])),
          new Map([
            [`workspace:${forgotten.thread.id}`, false],
            [`workspace:${healthy.thread.id}`, true],
          ]),
        )
        assert.include(listed.items.find(item => !item.removable)?.blocker ?? '', 'could not be read')

        const removed = yield* kernel.invoke(leftoversRemove, { ids: listed.items.map(item => item.id), confirm: true, olderThanDays: 0 })
        assert.deepStrictEqual(
          new Map(removed.outcomes.map(outcome => [outcome.id, outcome.removed])),
          new Map([
            [`workspace:${forgotten.thread.id}`, false],
            [`workspace:${healthy.thread.id}`, true],
          ]),
        )
        assert.isTrue(yield* fs.exists(forgotten.workspace.path))
      }).pipe(Effect.provide(services)),
    30_000,
  )

  it.live(
    'counts the grace period from the last message, so an auto-archived thread’s workspace does not wait it out twice',
    () =>
      Effect.gen(function* () {
        const { root } = yield* initRepo
        const kernel = yield* kernelWith()

        const idle = yield* agedWorkspace(kernel, root, { title: 'idle for 9 days, archived 2 days ago', messageDaysAgo: 9, archivedDaysAgo: 2 })
        // Still inside its grace: its last message is younger than 7 days.
        yield* agedWorkspace(kernel, root, { title: 'written 3 days ago', messageDaysAgo: 3, archivedDaysAgo: 2 })
        // Archived within the last day: an archive made by mistake can still be undone.
        yield* agedWorkspace(kernel, root, { title: 'archived just now', messageDaysAgo: 30, archivedDaysAgo: 0 })

        const listed = yield* kernel.invoke(leftoversList, { kinds: ['workspace'], refresh: true })
        assert.deepStrictEqual(
          listed.items.map(item => item.id),
          [idle],
        )
      }).pipe(Effect.provide(services)),
    30_000,
  )

  it.live(
    'an archived thread’s copy that holds unlanded work counts it, so it is never safe and its removal preview blocks it',
    () =>
      Effect.gen(function* () {
        const { root, jj } = yield* initRepo
        const kernel = yield* kernelWith()
        const fs = yield* FileSystem.FileSystem

        const archived = yield* archivedWorkspace(kernel, root, 'holds work')
        yield* fs.writeFileString(`${archived.workspace.path}/work.txt`, 'work\n')
        yield* jj.text(['describe', '-m', 'unlanded work'], { cwd: archived.workspace.path })

        const id = `workspace:${archived.thread.id}`
        const listed = yield* kernel.invoke(leftoversList, { kinds: ['workspace'], olderThanDays: 0, refresh: true })
        assert.deepStrictEqual(
          listed.items.map(item => [item.id, item.commits]),
          [[id, 1]],
        )
        const preview = yield* kernel.invoke(leftoversPreview, { action: 'remove', ids: [id], olderThanDays: 0 })
        assert.deepStrictEqual(preview.counts, { will: 0, blocked: 1, skipped: 0 })
      }).pipe(Effect.provide(services)),
    30_000,
  )

  it.live(
    'an archived thread’s copy that holds ignored files is blocked with their names, a sweep’s removal keeps it, and it goes once they are gone',
    () =>
      Effect.gen(function* () {
        const { root, jj } = yield* initRepo
        const kernel = yield* kernelWith()
        const fs = yield* FileSystem.FileSystem
        yield* ignoreInBase(jj, root, ['.tmp/', 'node_modules/'])

        const archived = yield* archivedWorkspace(kernel, root, 'holds notes')
        const folder = archived.workspace.path
        yield* fs.makeDirectory(`${folder}/.tmp/notes`, { recursive: true })
        yield* fs.writeFileString(`${folder}/.tmp/notes/report.md`, 'found it\n')
        yield* fs.makeDirectory(`${folder}/node_modules/x`, { recursive: true })
        yield* fs.writeFileString(`${folder}/node_modules/x/index.js`, 'installed\n')

        const id = `workspace:${archived.thread.id}`
        const listed = yield* kernel.invoke(leftoversList, { kinds: ['workspace'], olderThanDays: 0, refresh: true })
        assert.deepStrictEqual(
          listed.items.map(item => [item.id, item.removable, item.ignoredFiles, item.reasons]),
          [[id, false, 1, ['ignored-files']]],
        )
        assert.include(listed.items[0]?.blocker ?? '', '.tmp/notes/report.md')
        const preview = yield* kernel.invoke(leftoversPreview, { action: 'remove', ids: [id], olderThanDays: 0 })
        assert.deepStrictEqual(preview.counts, { will: 0, blocked: 1, skipped: 0 })

        // The owner's own reap checks again just before it deletes, whatever a caller read earlier.
        const [refused] = yield* kernel.invoke(leftoversReap, { kind: 'workspace', ids: [id], olderThanDays: 0, project: null })
        assert.isFalse(refused?.removed)
        assert.include(refused?.message ?? '', '.tmp/notes/report.md')
        assert.strictEqual(yield* fs.readFileString(`${folder}/.tmp/notes/report.md`), 'found it\n')

        yield* fs.remove(`${folder}/.tmp`, { recursive: true })
        const removed = yield* kernel.invoke(leftoversRemove, { ids: [id], confirm: true, olderThanDays: 0 })
        assert.deepStrictEqual(
          removed.outcomes.map(outcome => outcome.removed),
          [true],
        )
        assert.isFalse(yield* fs.exists(folder))
      }).pipe(Effect.provide(services)),
    30_000,
  )

  it.live(
    'the unattended sweep removes a finished thread’s clean copy and keeps the one whose ignored files no commit carries',
    () =>
      Effect.gen(function* () {
        const { root, jj } = yield* initRepo
        const fs = yield* FileSystem.FileSystem
        yield* ignoreInBase(jj, root, ['.tmp/'])
        const sweeps = yield* Queue.unbounded<unknown>()
        const collector = Logger.make(entry => {
          const message = Array.isArray(entry.message) ? entry.message : [entry.message]
          if (message[0] === 'leftovers: auto-reap swept') Queue.offerUnsafe(sweeps, message[1])
        })
        // A sweep every 0.3 s of real time: the copies are real jj workspaces, so a test clock cannot drive them.
        const kernel = yield* kernelWith({ sweepMinutes: 0.005 }).pipe(Effect.provide(Logger.layer([collector], { mergeWithExisting: true })))

        let noted = ''
        yield* agedWorkspace(kernel, root, { title: 'holds notes', messageDaysAgo: 30, archivedDaysAgo: 20 }, folder => {
          noted = folder
          return writeNotes(folder, 'found it\n')
        })
        const clean = yield* agedWorkspace(kernel, root, { title: 'clean', messageDaysAgo: 30, archivedDaysAgo: 20 })

        // The notes were there first, so the sweep that takes the clean copy has met them too.
        const removed: Array<string> = []
        while (!removed.includes(clean)) removed.push(...(yield* Schema.decodeUnknownEffect(Swept)(yield* Queue.take(sweeps))).removed)
        assert.isTrue(yield* fs.exists(`${noted}/.tmp/report.md`), 'the sweep deleted notes no commit carries')
        assert.deepStrictEqual(removed, [clean])
      }).pipe(Effect.provide(services)),
    30_000,
  )

  it.live(
    'the unattended sweep takes the empty copy of a thread nobody wrote in once its creation is past the grace period, and keeps a younger one',
    () =>
      Effect.gen(function* () {
        const repo = yield* initRepo
        const { root } = repo
        const fs = yield* FileSystem.FileSystem
        yield* publishOrigin(repo)
        const sweeps = yield* Queue.unbounded<unknown>()
        const collector = Logger.make(entry => {
          const message = Array.isArray(entry.message) ? entry.message : [entry.message]
          if (message[0] === 'leftovers: auto-reap swept') Queue.offerUnsafe(sweeps, message[1])
        })
        const kernel = yield* kernelWith({ sweepMinutes: 0.005 }).pipe(Effect.provide(Logger.layer([collector], { mergeWithExisting: true })))
        const silent = { base: 'main@origin', silent: true, archivedDaysAgo: 2 }

        let young = ''
        yield* agedWorkspace(kernel, root, { ...silent, title: 'created 3 days ago', messageDaysAgo: 3 }, folder => {
          young = folder
          return Effect.void
        })
        const old = yield* agedWorkspace(kernel, root, { ...silent, title: 'created 9 days ago', messageDaysAgo: 9 })

        // The young one was there first, so the sweep that takes the old one has met it too.
        const removed: Array<string> = []
        while (!removed.includes(old)) removed.push(...(yield* Schema.decodeUnknownEffect(Swept)(yield* Queue.take(sweeps))).removed)
        assert.deepStrictEqual(removed, [old])
        assert.isTrue(yield* fs.exists(young))
      }).pipe(Effect.provide(services)),
    30_000,
  )

  it.live(
    'the unattended sweep takes only the clean copy of an archived thread: work, files, a session, a process in the folder and an open thread keep theirs',
    () =>
      Effect.gen(function* () {
        const { root, jj } = yield* initRepo
        const fs = yield* FileSystem.FileSystem
        yield* ignoreInBase(jj, root, ['.tmp/', 'build/'])
        const sweeps = yield* Queue.unbounded<unknown>()
        const collector = Logger.make(entry => {
          const message = Array.isArray(entry.message) ? entry.message : [entry.message]
          if (message[0] === 'leftovers: auto-reap swept') Queue.offerUnsafe(sweeps, message[1])
        })
        const kernel = yield* kernelWith({ sweepMinutes: 0.005, plugins: [runsPlugin(), heldTurn] }).pipe(
          Effect.provide(Logger.layer([collector], { mergeWithExisting: true })),
        )
        const long = { messageDaysAgo: 30, archivedDaysAgo: 20 }
        const folders = new Map<string, string>()
        /** An archived thread's copy that something keeps; its folder is remembered to look at afterwards. */
        const kept = <E, R>(title: string, prepare: (folder: string, thread: string) => Effect.Effect<unknown, E, R>) =>
          agedWorkspace(kernel, root, { title, ...long }, (folder, thread) => {
            folders.set(title, folder)
            return prepare(folder, thread)
          })

        yield* kept('unlanded work', folder => fs.writeFileString(`${folder}/work.txt`, 'not on main\n'))
        yield* kept('files in .tmp', folder =>
          Effect.andThen(
            fs.makeDirectory(`${folder}/.tmp/proof`, { recursive: true }),
            Effect.forEach(evidence, name => fs.writeFileString(`${folder}/.tmp/proof/${name}`, name)),
          ),
        )
        // No picture, page or report among them: a measurement and a council round often are just these.
        yield* kept('only data in .tmp', folder =>
          Effect.andThen(
            fs.makeDirectory(`${folder}/.tmp/build`, { recursive: true }),
            Effect.forEach(['numbers.json', 'round.txt', 'run.log'], name => fs.writeFileString(`${folder}/.tmp/build/${name}`, name)),
          ),
        )
        yield* kept('a page in build', folder =>
          Effect.andThen(fs.makeDirectory(`${folder}/build`), fs.writeFileString(`${folder}/build/page.html`, '<p>look at me</p>')),
        )
        const session = yield* kept('a running session', (_folder, thread) =>
          kernel.invoke(runsStart, { kind: 'fixture.held-turn', input: {}, threadId: thread }),
        )
        // Started by nobody NOTREcode knows, as from a person's own terminal; the scope stops it.
        const worked = yield* kept('a process in it', folder =>
          ChildProcess.make(globalThis.process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
            cwd: folder,
            stdin: 'ignore',
            stdout: 'ignore',
            stderr: 'ignore',
          }),
        )

        const open = yield* kernel.invoke(threadsCreate, { title: 'open', project: root })
        const openFolder = yield* kernel.invoke(workspacesCreate, { thread: open.id, project: root }).pipe(withInvocation(asThread(open.id)))
        const emptied = yield* kernel.invoke(threadsCreate, { title: 'open, its folder is gone', project: root })
        const emptiedFolder = yield* kernel.invoke(workspacesCreate, { thread: emptied.id, project: root }).pipe(withInvocation(asThread(emptied.id)))
        yield* fs.remove(emptiedFolder.path, { recursive: true })
        const clean = yield* agedWorkspace(kernel, root, { title: 'clean', ...long })

        // Everything else was there first, so the sweep that takes the clean copy has met it too.
        const removed: Array<string> = []
        const refused = new Map<string, string>()
        while (!removed.includes(clean)) {
          const event = yield* Schema.decodeUnknownEffect(Swept)(yield* Queue.take(sweeps))
          removed.push(...event.removed)
          for (const { id, message } of event.refused) refused.set(id, message)
        }

        assert.deepStrictEqual(removed, [clean])
        for (const [title, folder] of folders) assert.isTrue(yield* fs.exists(folder), `the folder with ${title} is gone`)
        assert.deepStrictEqual((yield* fs.readDirectory(`${folders.get('files in .tmp')}/.tmp/proof`)).toSorted(), evidence.toSorted())
        assert.isTrue(yield* fs.exists(openFolder.path))
        assert.strictEqual((yield* kernel.invoke(workspacesGet, { thread: emptied.id })).path, emptiedFolder.path, 'an open thread keeps its record')
        assert.match(refused.get(session) ?? '', /still in use: run /u)
        assert.match(refused.get(worked) ?? '', /still in use: .*process \d+/u)
      }).pipe(Effect.provide(services)),
    // Eight real jj workspaces are made before the sweep that decides.
    60_000,
  )

  it.live(
    'leftovers.remove keeps ignored files no commit carries, whether a person, an agent or an automation calls it',
    () =>
      Effect.gen(function* () {
        const { root, jj } = yield* initRepo
        const kernel = yield* kernelWith()
        const fs = yield* FileSystem.FileSystem
        yield* ignoreInBase(jj, root, ['.tmp/'])

        yield* Effect.forEach(['human', 'agent', 'automation'] as const, kind =>
          Effect.gen(function* () {
            const { thread, workspace } = yield* archivedWorkspace(kernel, root, `asked by ${kind}`)
            yield* writeNotes(workspace.path, 'found it\n')
            const id = `workspace:${thread.id}`
            const caller = withInvocation({ participant: { id: `test-${kind}`, kind }, scope: {}, correlationId: `remove-${kind}` })
            const removed = yield* kernel.invoke(leftoversRemove, { ids: [id], confirm: true, olderThanDays: 0 }).pipe(caller)
            assert.isTrue(yield* fs.exists(`${workspace.path}/.tmp/report.md`), `${kind}: the notes are gone`)
            assert.deepStrictEqual(
              removed.outcomes.map(outcome => outcome.removed),
              [false],
            )
            // An agent's removal is refused for being an agent's; the receipt it reads still says what the copy holds.
            const preview = yield* kernel.invoke(leftoversPreview, { action: 'remove', ids: [id], olderThanDays: 0 }).pipe(caller)
            assert.deepStrictEqual(preview.counts, { will: 0, blocked: 1, skipped: 0 }, kind)
            assert.include(preview.items[0]?.note ?? '', '1 ignored file')
          }),
        )
      }).pipe(Effect.provide(services)),
    30_000,
  )

  it.live(
    'one thread’s clean-up keeps a workspace with files no commit carries, open or archived, and reads an open one without recording it',
    () =>
      Effect.gen(function* () {
        const { root, jj } = yield* initRepo
        const kernel = yield* kernelWith()
        const fs = yield* FileSystem.FileSystem
        yield* ignoreInBase(jj, root, ['.tmp/'])
        const thread = yield* kernel.invoke(threadsCreate, { title: 'notes', project: root })
        const workspace = yield* kernel.invoke(workspacesCreate, { thread: thread.id, project: root }).pipe(withInvocation(asThread(thread.id)))
        yield* fs.makeDirectory(`${workspace.path}/.tmp`, { recursive: true })
        yield* fs.writeFileString(`${workspace.path}/.tmp/notes.md`, 'found it\n')
        const id = `workspace:${thread.id}`
        const head = jj.text(['op', 'log', '--no-graph', '-n', '1', '-T', 'id'], { cwd: workspace.path, ignoreWorkingCopy: true })

        // An edit no `jj` command recorded yet: a read that snapshots would add an operation for it.
        yield* fs.writeFileString(`${workspace.path}/draft.txt`, 'draft\n')
        const before = yield* head
        const open = yield* kernel.invoke(leftoversList, { kinds: ['workspace'], thread: thread.id })
        assert.deepStrictEqual(
          open.items.map(item => [item.id, item.removable, item.plan?.verb, item.plan?.why]),
          [[id, false, 'keep', '2 unsaved files: notes.md, draft.txt. Save them and the folder can be deleted']],
        )
        assert.strictEqual(yield* head, before, 'the card beside a working agent records nothing')
        yield* fs.remove(`${workspace.path}/draft.txt`)

        yield* kernel.invoke(threadsArchive, { thread: thread.id })
        const archived = yield* kernel.invoke(leftoversList, { kinds: ['workspace'], thread: thread.id })
        assert.deepStrictEqual(
          archived.items.map(item => [item.id, item.removable, item.plan?.verb, item.plan?.why]),
          [[id, false, 'keep', '1 unsaved file: notes.md. Save it and the folder can be deleted']],
        )
        assert.strictEqual(archived.plan?.ready, false, 'nothing here to confirm')
        const [outcome] = yield* kernel.invoke(leftoversReap, { kind: 'workspace', ids: [id], olderThanDays: 0, project: null, thread: thread.id })
        assert.strictEqual(outcome?.removed, false)
        assert.strictEqual(yield* fs.readFileString(`${workspace.path}/.tmp/notes.md`), 'found it\n')
      }).pipe(Effect.provide(services)),
    30_000,
  )

  it.live(
    'a thread open again when its clean-up reaches the workspace keeps it, though nothing in the folder would be lost',
    () =>
      Effect.gen(function* () {
        const { root } = yield* initRepo
        const kernel = yield* kernelWith()
        const fs = yield* FileSystem.FileSystem
        const thread = yield* kernel.invoke(threadsCreate, { title: 'reopened', project: root })
        const workspace = yield* kernel.invoke(workspacesCreate, { thread: thread.id, project: root }).pipe(withInvocation(asThread(thread.id)))

        const [outcome] = yield* kernel.invoke(leftoversReap, {
          kind: 'workspace',
          ids: [`workspace:${thread.id}`],
          olderThanDays: 0,
          project: null,
          thread: thread.id,
        })
        assert.strictEqual(outcome?.removed, false)
        assert.include(outcome?.message, 'still open')
        assert.isTrue(yield* fs.exists(workspace.path))
      }).pipe(Effect.provide(services)),
    30_000,
  )

  it.live(
    'an archived thread’s git copy that holds ignored files is blocked, and its detail names them',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        // The workspaces land next to the repository, so both sit inside the folder the scope removes.
        const root = `${yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-leftovers-git-' })}/repo`
        const { git } = yield* initGitRepo(root)
        yield* fs.writeFileString(`${root}/.gitignore`, '.tmp/\n')
        yield* git.text(['add', '-A'], { cwd: root })
        yield* git.text(['-c', 'commit.gpgsign=false', 'commit', '--no-verify', '-m', 'ignore notes'], { cwd: root })
        const kernel = yield* kernelWith()

        const archived = yield* archivedWorkspace(kernel, root, 'git notes')
        yield* fs.makeDirectory(`${archived.workspace.path}/.tmp`, { recursive: true })
        yield* fs.writeFileString(`${archived.workspace.path}/.tmp/é.md`, 'found it\n')

        const id = `workspace:${archived.thread.id}`
        const listed = yield* kernel.invoke(leftoversList, { kinds: ['workspace'], olderThanDays: 0, refresh: true })
        assert.deepStrictEqual(
          listed.items.map(item => [item.id, item.removable, item.ignoredFiles]),
          [[id, false, 1]],
        )
        const inspected = yield* kernel.invoke(leftoversInspect, { ids: [id], olderThanDays: 0 })
        assert.deepStrictEqual(
          inspected.details.map(item => [item.error, item.files.map(file => file.path)]),
          [[null, ['.tmp/é.md']]],
        )
      }).pipe(Effect.scoped, Effect.provide(services)),
    30_000,
  )

  it.live(
    'an archived thread’s git copy whose edits were never committed counts them as unlanded, and a removal without force keeps the folder',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        // The workspaces land next to the repository, so both sit inside the folder the scope removes.
        const root = `${yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-leftovers-git-' })}/repo`
        yield* initGitRepo(root)
        const kernel = yield* kernelWith()
        const archived = yield* archivedWorkspace(kernel, root, 'never committed')
        yield* fs.writeFileString(`${archived.workspace.path}/draft.txt`, 'draft\n')

        const id = `workspace:${archived.thread.id}`
        const listed = yield* kernel.invoke(leftoversList, { kinds: ['workspace'], olderThanDays: 0, refresh: true })
        assert.deepStrictEqual(
          listed.items.map(item => [item.id, item.commits]),
          [[id, 1]],
        )
        const [outcome] = yield* kernel.invoke(leftoversReap, { kind: 'workspace', ids: [id], olderThanDays: 0, project: null })
        assert.strictEqual(outcome?.removed, false)
        assert.strictEqual(yield* fs.readFileString(`${archived.workspace.path}/draft.txt`), 'draft\n')
      }).pipe(Effect.scoped, Effect.provide(services)),
    30_000,
  )

  it.live(
    'abandoning a copy whose only commit a pushed bookmark keeps answers that nothing was abandoned, and the commit stays',
    () =>
      Effect.gen(function* () {
        const repo = yield* initRepo
        yield* publishOrigin(repo)
        const kernel = yield* kernelWith()
        const fs = yield* FileSystem.FileSystem

        const archived = yield* archivedWorkspace(kernel, repo.root, 'pushed work')
        yield* fs.writeFileString(`${archived.workspace.path}/work.txt`, 'work\n')
        yield* pushOnly(repo.jj, archived.workspace.path, 'pushed-work')

        const id = `workspace:${archived.thread.id}`
        const results = yield* kernel.invoke(leftoversAbandonWork, { ids: [id], olderThanDays: 0 })
        assert.deepStrictEqual(results, [{ id, done: false, message: 'It holds no change to abandon.' }])
        assert.strictEqual(yield* repo.jj.text(['log', '--no-graph', '-r', 'pushed-work@origin', '-T', 'description'], { cwd: repo.root }), 'pushed work')
      }).pipe(Effect.provide(services)),
    30_000,
  )

  it.live(
    'a copy whose only commit a pushed bookmark keeps holds nothing unlanded, so its removal goes through and the commit stays',
    () =>
      Effect.gen(function* () {
        const repo = yield* initRepo
        yield* publishOrigin(repo)
        const kernel = yield* kernelWith()
        const fs = yield* FileSystem.FileSystem

        const archived = yield* archivedWorkspace(kernel, repo.root, 'pushed work')
        yield* fs.writeFileString(`${archived.workspace.path}/work.txt`, 'work\n')
        yield* pushOnly(repo.jj, archived.workspace.path, 'pushed-work')

        const id = `workspace:${archived.thread.id}`
        const listed = yield* kernel.invoke(leftoversList, { kinds: ['workspace'], olderThanDays: 0, refresh: true })
        assert.deepStrictEqual(
          listed.items.map(item => [item.id, item.commits]),
          [[id, 0]],
        )
        const removed = yield* kernel.invoke(leftoversRemove, { ids: [id], confirm: true, olderThanDays: 0 })
        assert.deepStrictEqual(removed.outcomes, [{ id, removed: true, message: 'Workspace forgotten and its folder deleted.' }])
        assert.strictEqual(yield* repo.jj.text(['log', '--no-graph', '-r', 'pushed-work@origin', '-T', 'description'], { cwd: repo.root }), 'pushed work')
      }).pipe(Effect.provide(services)),
    30_000,
  )

  it.live(
    'lists a record whose checkout is gone at any age, under its thread title, and forgets it',
    () =>
      Effect.gen(function* () {
        const { root } = yield* initRepo
        const kernel = yield* kernelWith()
        const fs = yield* FileSystem.FileSystem

        const thread = yield* kernel.invoke(threadsCreate, { title: 'lost checkout', project: root })
        const workspace = yield* kernel.invoke(workspacesCreate, { thread: thread.id, project: root }).pipe(withInvocation(asThread(thread.id)))
        // A tool that was about to write into the deleted folder recreates it without its checkout.
        yield* fs.remove(workspace.path, { recursive: true })
        yield* fs.makeDirectory(`${workspace.path}/.tmp`, { recursive: true })

        const listed = yield* kernel.invoke(leftoversList, { kinds: ['workspace'] })
        assert.deepStrictEqual(
          listed.items.map(entry => [entry.id, entry.title, entry.removable, entry.gone, entry.ownerGone]),
          [[`workspace:${thread.id}`, 'lost checkout', true, true, false]],
        )

        const removed = yield* kernel.invoke(leftoversRemove, { ids: [`workspace:${thread.id}`], confirm: true })
        assert.deepStrictEqual(removed.outcomes, [{ id: `workspace:${thread.id}`, removed: true, message: 'Record forgotten; its checkout was already gone.' }])
        assert.deepStrictEqual((yield* kernel.invoke(leftoversList, { kinds: ['workspace'], olderThanDays: 0 })).items, [])
      }).pipe(Effect.provide(services)),
    30_000,
  )

  it.live(
    'a record whose checkout is gone but whose folder still holds files is kept, with its pictures, pages and reports counted',
    () =>
      Effect.gen(function* () {
        const { root } = yield* initRepo
        const kernel = yield* kernelWith()
        const fs = yield* FileSystem.FileSystem

        const thread = yield* kernel.invoke(threadsCreate, { title: 'lost checkout', project: root })
        const workspace = yield* kernel.invoke(workspacesCreate, { thread: thread.id, project: root }).pipe(withInvocation(asThread(thread.id)))
        yield* fs.remove(workspace.path, { recursive: true })
        yield* fs.makeDirectory(`${workspace.path}/build`, { recursive: true })
        const files = ['build/page.html', 'report.md', 'shot.png']
        yield* Effect.forEach(files, file => fs.writeFileString(`${workspace.path}/${file}`, file))

        const id = `workspace:${thread.id}`
        const [listed] = (yield* kernel.invoke(leftoversList, { kinds: ['workspace'] })).items
        assert.deepStrictEqual(
          [listed?.id, listed?.removable, listed?.gone, listed?.ignoredFiles, listed?.reasons],
          [id, false, undefined, 3, ['ignored-files']],
        )
        assert.strictEqual(listed?.brief, 'page.html, report.md, shot.png')
        const [detail] = (yield* kernel.invoke(leftoversInspect, { ids: [id] })).details
        assert.deepStrictEqual([detail?.error, detail?.files.map(file => file.path)], [null, files], 'what "Save files" copies')

        // What a click on Remove calls, as the person who clicked.
        const person = withInvocation({ participant: { id: 'test-person', kind: 'human' }, scope: {}, correlationId: 'click' })
        const removed = yield* kernel.invoke(leftoversRemove, { ids: [id], confirm: true }).pipe(person)
        assert.isFalse(removed.outcomes[0]?.removed)
        const [reaped] = yield* kernel.invoke(leftoversReap, { kind: 'workspace', ids: [id], olderThanDays: 0, project: null }).pipe(person)
        assert.include(reaped?.message ?? '', '3 files (1 picture, 1 page, 1 report)')
        assert.include(reaped?.message ?? '', 'build/page.html, report.md, shot.png')
        for (const file of files) assert.strictEqual(yield* fs.readFileString(`${workspace.path}/${file}`), file)
      }).pipe(Effect.provide(services)),
    30_000,
  )
})

/**
 * The real `jj` behind a shell script that injects one fault while `<dir>/mode` names it: `fail-log` makes every
 * `jj log` fail (the read of what a workspace holds), `bad-date` replaces the `@` timestamp `jj workspace list` prints,
 * `fail-file-list` makes every `jj file list` fail, and `truncate-file-list` answers with the marker `makeJj` prints for
 * output past its bound (the comparison of visible files then cannot be trusted).
 */
const faultyJj = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const real = yield* executable('jj')
  const sh = yield* executable('sh')
  const sed = yield* executable('sed')
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-faulty-jj-' })
  const command = path.join(directory, 'jj')
  const mode = path.join(directory, 'mode')
  yield* fs.writeFileString(
    command,
    [
      `#!${sh}`,
      `mode=$(cat '${mode}' 2>/dev/null)`,
      // The subcommand is the first argument that is not a global option: every call carries `--no-pager --color=never`
      // and the reads that skip the snapshot carry `--ignore-working-copy`, so `$1` is an option, not `log`.
      `sub=`,
      `sub2=`,
      `for argument in "$@"; do`,
      `  case "$argument" in -*) continue ;; esac`,
      `  if [ -z "$sub" ]; then sub=$argument; elif [ -z "$sub2" ]; then sub2=$argument; fi`,
      `  if [ -n "$sub2" ]; then break; fi`,
      `done`,
      `if [ "$mode" = fail-log ] && [ "$sub" = log ]; then echo 'injected: jj log failed' >&2; exit 1; fi`,
      `if [ "$mode" = fail-file-list ] && [ "$sub" = file ]; then echo 'injected: jj file list failed' >&2; exit 1; fi`,
      `if [ "$mode" = truncate-file-list ] && [ "$sub" = file ]; then printf '… (9 bytes dropped)\\nREADME.md\\n'; exit 0; fi`,
      `if [ "$mode" = bad-date ] && [ "$sub" = workspace ] && [ "$sub2" = list ]; then '${real}' "$@" | '${sed}' 's/\x1f[^\x1f]*$/\x1fnot-a-date/'; exit 0; fi`,
      `exec '${real}' "$@"`,
      '',
    ].join('\n'),
  )
  yield* fs.chmod(command, 0o755)

  return { command, inject: (fault: 'fail-log' | 'bad-date' | 'fail-file-list' | 'truncate-file-list') => fs.writeFileString(mode, fault) }
})

/** An agent workspace as `tooling/agent-workspace` creates it: a worktree beside the project, off `main`. */
const addAgentWorkspace = (jj: Effect.Success<typeof initRepo>['jj'], root: string, name: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const owner = path.join(root, '..', `${path.basename(root)}-threads`)
    yield* fs.makeDirectory(owner, { recursive: true })
    const directory = path.join(owner, name)
    yield* jj.text(['workspace', 'add', '--name', name, '--revision', 'main', directory], { cwd: root })

    return directory
  })

/**
 * Moves `main` onto a commit whose `.gitignore` holds `patterns`, then hands the repository back on a fresh working copy:
 * a workspace created off `main` then carries those rules, exactly like a project's copied-out `.env`.
 */
const ignoreInBase = (jj: Effect.Success<typeof initRepo>['jj'], root: string, patterns: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    yield* fs.writeFileString(path.join(root, '.gitignore'), `${patterns.join('\n')}\n`)
    yield* jj.text(['describe', '-m', 'ignore the copied files'], { cwd: root })
    yield* jj.text(['bookmark', 'set', 'main', '-r', '@'], { cwd: root })
    yield* jj.text(['new'], { cwd: root })
  })

describe.concurrent('leftovers kind jj-workspace fails closed', () => {
  it.live(
    'inspection counts lines against each held commit’s own parent',
    () =>
      Effect.gen(function* () {
        const { root, jj } = yield* initRepo
        const kernel = yield* kernelWith()
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        yield* kernel.invoke(workspacesCreate, { thread: 't-known', project: root })
        const cwd = yield* addAgentWorkspace(jj, root, 'agent-counts')
        const file = path.join(cwd, 'work.txt')
        yield* fs.writeFileString(file, 'keep\nold\n')
        yield* jj.text(['commit', '-m', 'first'], { cwd })
        yield* fs.writeFileString(file, 'keep\nnew\nmore\nlast\n')
        yield* jj.text(['describe', '-m', 'second'], { cwd })

        const listed = yield* kernel.invoke(leftoversList, { kinds: ['jj-workspace'], olderThanDays: 0 })
        const ids = listed.items.filter(item => item.title === 'agent-counts').map(item => item.id)
        const [detail] = (yield* kernel.invoke(leftoversInspect, { ids, olderThanDays: 0 })).details
        assert.deepStrictEqual(
          detail?.commits.map(commit => [commit.description, commit.filesChanged, commit.insertions, commit.deletions]),
          [
            ['second', 1, 3, 1],
            ['first', 1, 2, 0],
          ],
        )
      }).pipe(Effect.provide(services)),
    30_000,
  )

  it.live(
    'a folder waiting for a thread is no leftover, and with its record unreadable the scan answers nothing to remove',
    () =>
      Effect.gen(function* () {
        const { root, jj } = yield* initRepo
        const database = yield* Deferred.make<SqlClient.SqlClient>()
        const shareDatabase = definePlugin({
          id: 'fixture-database',
          version: '1.0.0',
          setup: Effect.flatMap(SqlClient.SqlClient, sql => Deferred.succeed(database, sql)).pipe(Effect.as([])),
        })
        const kernel = yield* kernelWith({ plugins: [shareDatabase] })
        const fs = yield* FileSystem.FileSystem
        const sql = yield* Deferred.await(database)
        yield* kernel.invoke(workspacesCreate, { thread: 't-known', project: root })
        const waiting = yield* addAgentWorkspace(jj, root, 'thread-pool-waiting')
        yield* addAgentWorkspace(jj, root, 'agent-old')
        yield* makePoolStore(sql).begin({ name: 'thread-pool-waiting', project: root, path: waiting, commit: 'c0', createdAt: 1 }, 1)

        const listed = yield* kernel.invoke(leftoversList, { kinds: ['jj-workspace'], olderThanDays: 0 })
        assert.deepStrictEqual(
          listed.items.map(entry => entry.title),
          ['agent-old'],
        )
        const ids = [`jj-workspace:${root}|thread-pool-waiting`]
        const refused = yield* kernel.invoke(leftoversRemove, { ids, confirm: true, olderThanDays: 0 })
        assert.isFalse(refused.outcomes[0]?.removed)

        yield* sql`DROP TABLE jj_workspace_pool`
        yield* Effect.exit(kernel.invoke(leftoversRemove, { ids, confirm: true, olderThanDays: 0 }))
        assert.isTrue(yield* fs.exists(waiting))
      }).pipe(Effect.provide(services)),
    30_000,
  )

  it.live(
    'a workspace whose folder holds an edit jj has not recorded yet is not removable, and removal leaves the edit in place',
    () =>
      Effect.gen(function* () {
        const { root, jj } = yield* initRepo
        const kernel = yield* kernelWith()
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        yield* kernel.invoke(workspacesCreate, { thread: 't-known', project: root })
        const unsaved = yield* addAgentWorkspace(jj, root, 'agent-unsaved')
        // Written by an editor, never seen by `jj`: the workspace's `@` is still recorded as empty.
        yield* fs.writeFileString(path.join(unsaved, 'draft.txt'), 'unsaved work\n')

        const listed = yield* kernel.invoke(leftoversList, { kinds: ['jj-workspace'], olderThanDays: 0 })
        assert.deepStrictEqual(
          listed.items.map(entry => [entry.title, entry.removable]),
          [['agent-unsaved', false]],
        )
        const removed = yield* kernel.invoke(leftoversRemove, { ids: listed.items.map(entry => entry.id), confirm: true, olderThanDays: 0 })
        assert.isFalse(removed.outcomes[0]?.removed)
        assert.strictEqual(yield* fs.readFileString(path.join(unsaved, 'draft.txt')), 'unsaved work\n')
      }).pipe(Effect.provide(services)),
    30_000,
  )

  it.live(
    'a workspace whose name the revset parser would reject unquoted still has its held work read, so it is blocked',
    () =>
      Effect.gen(function* () {
        const { root, jj } = yield* initRepo
        const kernel = yield* kernelWith()
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        yield* kernel.invoke(workspacesCreate, { thread: 't-known', project: root })
        const odd = yield* addAgentWorkspace(jj, root, 'agent old')
        yield* fs.writeFileString(path.join(odd, 'work.txt'), 'unlanded\n')
        yield* jj.text(['describe', '-m', 'unlanded work'], { cwd: odd })

        const listed = yield* kernel.invoke(leftoversList, { kinds: ['jj-workspace'], olderThanDays: 0 })
        assert.deepStrictEqual(
          listed.items.map(entry => [entry.title, entry.removable]),
          [['agent old', false]],
        )
        assert.include(listed.items[0]?.detail ?? '', 'unlanded work')
        yield* kernel.invoke(leftoversRemove, { ids: listed.items.map(entry => entry.id), confirm: true, olderThanDays: 0 })
        assert.isTrue(yield* fs.exists(path.join(odd, 'work.txt')))
      }).pipe(Effect.provide(services)),
    30_000,
  )

  it.live(
    'held commits whose content trunk already carries under a rewritten commit are landed, so the workspace is removable',
    () =>
      Effect.gen(function* () {
        const { root, jj } = yield* initRepo
        const kernel = yield* kernelWith()
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        yield* jj.text(['config', 'set', '--repo', 'revset-aliases."trunk()"', 'main'], { cwd: root })
        yield* kernel.invoke(workspacesCreate, { thread: 't-known', project: root })
        const landed = yield* addAgentWorkspace(jj, root, 'agent-landed')
        yield* fs.writeFileString(path.join(landed, 'work.txt'), 'landed\n')
        yield* jj.text(['describe', '-m', 'landed work'], { cwd: landed })
        const pending = yield* addAgentWorkspace(jj, root, 'agent-pending')
        yield* fs.writeFileString(path.join(pending, 'other.txt'), 'pending\n')
        yield* jj.text(['describe', '-m', 'pending work'], { cwd: pending })
        // The land queue's squash: the same content on main under a new commit id.
        yield* jj.text(['new', 'main'], { cwd: root })
        yield* fs.writeFileString(path.join(root, 'work.txt'), 'landed\n')
        yield* jj.text(['describe', '-m', 'feat: landed work (#1)'], { cwd: root })
        yield* jj.text(['bookmark', 'set', 'main', '-r', '@'], { cwd: root })
        yield* jj.text(['new'], { cwd: root })

        const listed = yield* kernel.invoke(leftoversList, { kinds: ['jj-workspace'], olderThanDays: 0 })
        assert.deepStrictEqual(
          listed.items.map(entry => [entry.title, entry.removable]).toSorted(([left], [right]) => String(left).localeCompare(String(right))),
          [
            ['agent-landed', true],
            ['agent-pending', false],
          ],
        )
      }).pipe(Effect.provide(services)),
    30_000,
  )

  it.live(
    'a content check longer than a read keeps proves nothing landed, so the workspace keeps its commits',
    () =>
      Effect.gen(function* () {
        const { root, jj } = yield* initRepo
        const long = yield* overLimitJj
        const kernel = yield* kernelWith({ jj: long.command })
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        yield* jj.text(['config', 'set', '--repo', 'revset-aliases."trunk()"', 'main'], { cwd: root })
        yield* kernel.invoke(workspacesCreate, { thread: 't-known', project: root })
        // `a-only-here.txt` is listed first, so a list that lost its start names only the file main already has.
        const half = yield* addAgentWorkspace(jj, root, 'agent-half-landed')
        yield* fs.writeFileString(path.join(half, 'a-only-here.txt'), 'not on main\n')
        yield* fs.writeFileString(path.join(half, 'work.txt'), 'landed\n')
        yield* jj.text(['describe', '-m', 'half landed work'], { cwd: half })
        yield* jj.text(['new', 'main'], { cwd: root })
        yield* fs.writeFileString(path.join(root, 'work.txt'), 'landed\n')
        yield* jj.text(['describe', '-m', 'feat: half of it (#1)'], { cwd: root })
        yield* jj.text(['bookmark', 'set', 'main', '-r', '@'], { cwd: root })
        yield* jj.text(['new'], { cwd: root })

        yield* long.arm('diff --summary --from fork_point(')
        const listed = yield* kernel.invoke(leftoversList, { kinds: ['jj-workspace'], olderThanDays: 0 })
        assert.deepStrictEqual(
          listed.items.map(entry => [entry.title, entry.removable]),
          [['agent-half-landed', false]],
        )
      }).pipe(Effect.scoped, Effect.provide(services)),
    30_000,
  )

  it.live(
    'a failed read of what a workspace holds is a blocker with the reason, and removal deletes nothing',
    () =>
      Effect.gen(function* () {
        const { root, jj } = yield* initRepo
        const faulty = yield* faultyJj
        const kernel = yield* kernelWith({ jj: faulty.command })
        const fs = yield* FileSystem.FileSystem
        yield* kernel.invoke(workspacesCreate, { thread: 't-known', project: root })
        const clean = yield* addAgentWorkspace(jj, root, 'agent-clean')
        yield* faulty.inject('fail-log')

        const listed = yield* kernel.invoke(leftoversList, { kinds: ['jj-workspace'], olderThanDays: 0 })
        assert.deepStrictEqual(
          listed.items.map(entry => [entry.title, entry.removable]),
          [['agent-clean', false]],
        )
        assert.include(listed.items[0]?.blocker ?? '', 'injected: jj log failed')
        const removed = yield* kernel.invoke(leftoversRemove, { ids: listed.items.map(entry => entry.id), confirm: true, olderThanDays: 0 })
        assert.isFalse(removed.outcomes[0]?.removed)
        assert.isTrue(yield* fs.exists(clean))
      }).pipe(Effect.provide(services)),
    30_000,
  )

  it.live(
    'a workspace whose `@` time cannot be parsed is not stale',
    () =>
      Effect.gen(function* () {
        const { root, jj } = yield* initRepo
        const faulty = yield* faultyJj
        const kernel = yield* kernelWith({ jj: faulty.command })
        yield* kernel.invoke(workspacesCreate, { thread: 't-known', project: root })
        yield* addAgentWorkspace(jj, root, 'agent-fresh')
        yield* faulty.inject('bad-date')

        assert.deepStrictEqual((yield* kernel.invoke(leftoversList, { kinds: ['jj-workspace'] })).items, [])
      }).pipe(Effect.provide(services)),
    30_000,
  )
})

describe.concurrent('leftovers kind jj-workspace', () => {
  it.live(
    'lists a clean agent workspace older than the threshold and removes it, while one holding an undescribed change is listed with a blocker and survives',
    () =>
      Effect.gen(function* () {
        const { root, jj } = yield* initRepo
        const kernel = yield* kernelWith()
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        // The kind only scans projects this installation already knows, so record one thread workspace in the repository.
        yield* kernel.invoke(workspacesCreate, { thread: 't-known', project: root })

        /** An agent workspace as `tooling/agent-workspace` creates it: a worktree beside the project, off `main`. */
        const agentWorkspace = (name: string) =>
          Effect.gen(function* () {
            const owner = path.join(root, '..', `${path.basename(root)}-threads`)
            yield* fs.makeDirectory(owner, { recursive: true })
            const directory = path.join(owner, name)
            yield* jj.text(['workspace', 'add', '--name', name, '--revision', 'main', directory], { cwd: root })

            return directory
          })

        const clean = yield* agentWorkspace('agent-clean')
        const holding = yield* agentWorkspace('agent-holding')
        // One described, non-empty change in the workspace: nothing but its `@` keeps it, so forgetting it would lose work.
        yield* fs.writeFileString(path.join(holding, 'work.txt'), 'unlanded\n')
        yield* jj.text(['describe', '-m', 'unlanded work'], { cwd: holding })

        // Both are fresh, so the default grace period keeps them out of the list.
        assert.deepStrictEqual((yield* kernel.invoke(leftoversList, { kinds: ['jj-workspace'] })).items, [])

        // The clean workspace's folder is gone; the holding one is older than the threshold once the grace period is 0.
        yield* fs.remove(clean, { recursive: true, force: true })
        const listed = yield* kernel.invoke(leftoversList, { kinds: ['jj-workspace'], olderThanDays: 0 })
        assert.deepStrictEqual(
          listed.items.map(entry => [entry.title, entry.removable]),
          [
            ['agent-clean', true],
            ['agent-holding', false],
          ],
        )
        const blocked = listed.items.find(entry => entry.title === 'agent-holding')
        assert.include(blocked?.blocker ?? '', 'Land those changes')
        assert.include(blocked?.detail ?? '', 'unlanded work')

        const removed = yield* kernel.invoke(leftoversRemove, {
          ids: listed.items.map(entry => entry.id),
          confirm: true,
          olderThanDays: 0,
        })
        assert.deepStrictEqual(
          removed.outcomes.map(outcome => [outcome.id.includes('agent-clean'), outcome.removed]),
          [
            [true, true],
            [false, false],
          ],
        )
        assert.include(removed.outcomes[1]?.message ?? '', 'nothing durable keeps')
        // Its folder was deleted by the test, so the reap forgot the workspace and had no folder left to delete.
        assert.strictEqual(removed.outcomes[0]?.message, 'Workspace forgotten.')
        assert.isTrue(yield* fs.exists(holding), 'a workspace holding unlanded work is never removed')
        // The clean workspace was forgotten, so `jj workspace list` no longer knows it.
        assert.notInclude(yield* jj.text(['workspace', 'list'], { cwd: root }), 'agent-clean')
      }).pipe(Effect.provide(services)),
    30_000,
  )

  it.live(
    'a workspace whose folder is gone is listed and forgotten within the grace period, while a fresh present one is not listed',
    () =>
      Effect.gen(function* () {
        const { root, jj } = yield* initRepo
        const kernel = yield* kernelWith()
        const fs = yield* FileSystem.FileSystem
        yield* kernel.invoke(workspacesCreate, { thread: 't-known', project: root })
        const gone = yield* addAgentWorkspace(jj, root, 'agent-gone')
        yield* addAgentWorkspace(jj, root, 'agent-fresh')
        yield* fs.remove(gone, { recursive: true, force: true })

        const listed = yield* kernel.invoke(leftoversList, { kinds: ['jj-workspace'] })
        assert.deepStrictEqual(
          listed.items.map(entry => [entry.title, entry.removable]),
          [['agent-gone', true]],
        )
        const removed = yield* kernel.invoke(leftoversRemove, { ids: listed.items.map(entry => entry.id), confirm: true })
        assert.strictEqual(removed.outcomes[0]?.message, 'Workspace forgotten.')
        assert.notInclude(yield* jj.text(['workspace', 'list'], { cwd: root }), 'agent-gone')
      }).pipe(Effect.provide(services)),
    30_000,
  )
})

// Owner 2026-12-15: threads auto-archive keeps for their unlanded work sat in the thread list with no way to act on them.
describe.concurrent('leftovers kind unlanded-thread', () => {
  it.live(
    'agrees with auto-archive: work the base already holds under another commit is not unlanded',
    () =>
      Effect.gen(function* () {
        const { root, jj } = yield* initRepo
        const kernel = yield* kernelWith({ kinds: ['unlanded-thread'], settleAfter: '0 millis' })
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const thread = yield* kernel.invoke(threadsCreate, { title: 'squash-landed', project: root })
        const workspace = yield* kernel.invoke(workspacesCreate, { thread: thread.id, project: root }).pipe(withInvocation(asThread(thread.id)))
        yield* fs.writeFileString(path.join(workspace.path, 'work.txt'), 'landed\n')
        yield* jj.text(['describe', '-m', 'thread work'], { cwd: workspace.path })
        // The land queue squashed it into a batch: the same content on main, under its own description and commit id.
        yield* jj.text(['new', 'main', '-m', 'batch of 1'], { cwd: root })
        yield* fs.writeFileString(path.join(root, 'work.txt'), 'landed\n')
        yield* jj.text(['bookmark', 'set', 'main', '-r', '@'], { cwd: root })
        yield* jj.text(['new', 'main'], { cwd: root })

        assert.deepStrictEqual((yield* kernel.invoke(leftoversList, { kinds: ['unlanded-thread'], olderThanDays: 0 })).items, [])
      }).pipe(Effect.provide(services)),
    30_000,
  )

  // Owner, 2026-12-20: the list of settled threads holding work took 75 s on a home with 74 workspaces, because every
  // workspace's `jj log` snapshotted its whole working copy. The count is a listing nobody deletes on, so it reads what
  // commands already recorded: 0.07–0.27 s per workspace instead of 3.5–7.8 s, for the same revisions.
  it.live(
    'counts the recorded revisions without a working-copy snapshot',
    () =>
      Effect.gen(function* () {
        const { root, jj } = yield* initRepo
        const kernel = yield* kernelWith({ kinds: ['unlanded-thread'], settleAfter: '0 millis' })
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const thread = yield* kernel.invoke(threadsCreate, { title: 'holds work', project: root })
        const workspace = yield* kernel.invoke(workspacesCreate, { thread: thread.id, project: root }).pipe(withInvocation(asThread(thread.id)))
        yield* fs.writeFileString(path.join(workspace.path, 'work.txt'), 'work\n')
        yield* jj.text(['describe', '-m', 'thread work'], { cwd: workspace.path })
        // An edit no command recorded yet: only a snapshot sees it, and the count must not pay for one.
        yield* fs.writeFileString(path.join(workspace.path, 'later.txt'), 'later\n')
        const operations = (cwd: string) =>
          Effect.map(
            jj.text(['op', 'log', '--no-graph', '-T', 'id ++ "\\n"'], { cwd, ignoreWorkingCopy: true }),
            output => output.split('\n').filter(line => line.trim().length > 0).length,
          )

        const before = yield* operations(workspace.path)
        const listed = yield* kernel.invoke(leftoversList, { kinds: ['unlanded-thread'], olderThanDays: 0 })
        const after = yield* operations(workspace.path)

        assert.strictEqual(after - before, 0, 'the count records no operation: it reads what the commands before it recorded')
        assert.deepStrictEqual(
          listed.items.map(item => [item.commits, item.reasons]),
          [[1, ['unlanded']]],
          'and still counts the revision above the base',
        )
      }).pipe(Effect.provide(services)),
    30_000,
  )

  // Owner, 2026-12-20: cards-share restarts this list as soon as it finished, so a settled home paid ~250 `jj` processes
  // per read, over and over. A repository whose operation heads did not move holds the same work: the second read starts
  // no process, and a command that records something moves the heads and makes it read again.
  it.live(
    'answers a settled workspace again without starting a process, and reads it once a command records something',
    () =>
      Effect.gen(function* () {
        const { root, jj } = yield* initRepo
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        // A `jj` that records each start: what a read costs, counted the way the plugin spawns it.
        const countingDir = yield* fs.makeTempDirectory()
        const starts = path.join(countingDir, 'jj-starts.log')
        const counting = path.join(countingDir, 'jj-counting.sh')
        yield* fs.writeFileString(counting, `#!/bin/sh\necho start >> ${starts}\nexec ${yield* executable('jj')} "$@"\n`)
        yield* fs.chmod(counting, 0o755)
        const spawned = Effect.map(
          fs.readFileString(starts).pipe(Effect.orElseSucceed(() => '')),
          log => log.split('\n').filter(line => line.length > 0).length,
        )
        const kernel = yield* kernelWith({ jj: counting, kinds: ['unlanded-thread'], settleAfter: '0 millis' })
        const thread = yield* kernel.invoke(threadsCreate, { title: 'holds work', project: root })
        const workspace = yield* kernel.invoke(workspacesCreate, { thread: thread.id, project: root }).pipe(withInvocation(asThread(thread.id)))
        yield* fs.writeFileString(path.join(workspace.path, 'work.txt'), 'work\n')
        yield* jj.text(['describe', '-m', 'thread work'], { cwd: workspace.path })

        const first = yield* kernel.invoke(leftoversList, { kinds: ['unlanded-thread'], olderThanDays: 0 })
        assert.isAtLeast(yield* spawned, 1, 'the first read asks every repository')
        assert.deepStrictEqual(
          first.items.map(item => [item.id, item.commits]),
          [[`unlanded-thread:${thread.id}`, 1]],
        )

        const before = yield* spawned
        const second = yield* kernel.invoke(leftoversList, { kinds: ['unlanded-thread'], olderThanDays: 0 })
        assert.strictEqual(yield* spawned, before, 'no head moved, so no process starts and the last count stands')
        assert.deepStrictEqual(second.items, first.items, 'and the row is the same one')

        // A command that records work moves the heads: the count is read again rather than answered stale.
        yield* fs.writeFileString(path.join(workspace.path, 'more.txt'), 'more\n')
        yield* jj.text(['describe', '-m', 'more work'], { cwd: workspace.path })
        const third = yield* kernel.invoke(leftoversList, { kinds: ['unlanded-thread'], olderThanDays: 0 })
        assert.isAbove(yield* spawned, before, 'the recorded command moved the heads')
        assert.deepStrictEqual(
          third.items.map(item => item.commits),
          [1],
          'and the same revision is still the one above the base',
        )
      }).pipe(Effect.provide(services)),
    30_000,
  )

  // Owner 2026-12-15 (council, option a): an idle thread is a settled one, `threads.settleAfterHours` (24 h by default).
  it.live(
    'waits for the thread to settle before listing it, whatever the grace period',
    () =>
      Effect.gen(function* () {
        const { root, jj } = yield* initRepo
        const kernel = yield* kernelWith({ kinds: ['unlanded-thread'] })
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const thread = yield* kernel.invoke(threadsCreate, { title: 'fresh work', project: root })
        const workspace = yield* kernel.invoke(workspacesCreate, { thread: thread.id, project: root }).pipe(withInvocation(asThread(thread.id)))
        yield* fs.writeFileString(path.join(workspace.path, 'work.txt'), 'unlanded\n')
        yield* jj.text(['describe', '-m', 'fresh work'], { cwd: workspace.path })

        assert.deepStrictEqual((yield* kernel.invoke(leftoversList, { kinds: ['unlanded-thread'], olderThanDays: 0 })).items, [])
      }).pipe(Effect.provide(services)),
    30_000,
  )
})

describe.concurrent('leftovers kind jj-workspace sees ignored files', () => {
  it.live(
    'a stale workspace holding only a regenerable cache folder stays removable',
    () =>
      Effect.gen(function* () {
        const { root, jj } = yield* initRepo
        const kernel = yield* kernelWith()
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        yield* ignoreInBase(jj, root, ['node_modules/'])
        yield* kernel.invoke(workspacesCreate, { thread: 't-known', project: root })
        const cacheOnly = yield* addAgentWorkspace(jj, root, 'agent-cache-only')
        // Ignored by `main`'s `.gitignore`, so `jj` never tracked it and the walk must skip it rather than report it.
        yield* fs.makeDirectory(path.join(cacheOnly, 'node_modules', 'x'), { recursive: true })
        yield* fs.writeFileString(path.join(cacheOnly, 'node_modules', 'x', 'index.js'), 'installed\n')

        const listed = yield* kernel.invoke(leftoversList, { kinds: ['jj-workspace'], olderThanDays: 0 })
        assert.deepStrictEqual(
          listed.items.map(entry => [entry.title, entry.removable]),
          [['agent-cache-only', true]],
        )

        const removed = yield* kernel.invoke(leftoversRemove, {
          ids: listed.items.map(entry => entry.id),
          confirm: true,
          olderThanDays: 0,
        })
        assert.deepStrictEqual(
          removed.outcomes.map(outcome => outcome.removed),
          [true],
        )
        assert.isFalse(yield* fs.exists(cacheOnly))
      }).pipe(Effect.provide(services)),
    30_000,
  )

  it.live(
    'a stale workspace holding ignored files is blocked, names up to five of them, survives removal, and goes once they are saved',
    () =>
      Effect.gen(function* () {
        const { root, jj } = yield* initRepo
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-saved-home-' })
        const kernel = yield* kernelWith({ home })
        const path = yield* Path.Path
        yield* ignoreInBase(jj, root, ['node_modules/', '.env', '.env.*', 'config/', 'data/', 'local.json'])
        yield* kernel.invoke(workspacesCreate, { thread: 't-known', project: root })
        const holding = yield* addAgentWorkspace(jj, root, 'agent-holding-env')
        // Seven files `jj status` never sees: a recipe copies exactly these into a workspace.
        const copied = ['.env', '.env.local', '.env.production', 'local.json', 'config/local.json', 'config/secrets.json', 'data/local.db']
        for (const file of copied) {
          yield* fs.makeDirectory(path.join(holding, path.dirname(file)), { recursive: true })
          yield* fs.writeFileString(path.join(holding, file), 'copied\n')
        }

        const listed = yield* kernel.invoke(leftoversList, { kinds: ['jj-workspace'], olderThanDays: 0 })
        assert.deepStrictEqual(
          listed.items.map(entry => [entry.title, entry.removable]),
          [['agent-holding-env', false]],
        )
        const blocker = listed.items[0]?.blocker ?? ''
        assert.include(blocker, '.env')
        assert.include(blocker, 'and 2 more')
        assert.include(blocker, 'Move or delete them first')

        const removed = yield* kernel.invoke(leftoversRemove, {
          ids: listed.items.map(entry => entry.id),
          confirm: true,
          olderThanDays: 0,
        })
        assert.isFalse(removed.outcomes[0]?.removed)
        assert.include(removed.outcomes[0]?.message ?? '', 'save them first')
        assert.isTrue(yield* fs.exists(holding), 'a workspace holding ignored files is never removed')
        assert.strictEqual(yield* fs.readFileString(path.join(holding, '.env')), 'copied\n')

        // "Save files" reads the copy's own folder, not the project it came from; then the copy may go.
        const id = listed.items[0]?.id ?? ''
        const [detail] = (yield* kernel.invoke(leftoversInspect, { ids: [id], olderThanDays: 0 })).details
        assert.strictEqual(detail?.path, yield* fs.realPath(holding))
        assert.deepStrictEqual(detail?.files.map(file => file.path).toSorted(), copied.toSorted())
        const person = withInvocation({ participant: { id: 'test-person', kind: 'human' }, scope: {}, correlationId: 'click' })
        const rescued = yield* kernel.invoke(leftoversKeepCopy, { ids: [id], confirm: true, olderThanDays: 0 }).pipe(person)
        assert.lengthOf(rescued.saved, copied.length, rescued.results[0]?.message)
        const [after] = (yield* kernel.invoke(leftoversList, { kinds: ['jj-workspace'], olderThanDays: 0 })).items
        assert.deepStrictEqual([after?.removable, after?.blocker], [true, null])
        assert.include(after?.detail ?? '', `7 files no commit carries are also in ${rescued.results[0]?.savedTo ?? 'nowhere'}`)
        assert.deepStrictEqual(after?.saved, { count: 7, places: [rescued.results[0]?.savedTo ?? 'nowhere'] })
        // The save loses a file after the list was read: the removal looks again and refuses.
        const lost = rescued.saved.find(copy => copy.to.endsWith('local.db'))?.to ?? ''
        yield* fs.remove(lost)
        const refused = yield* kernel.invoke(leftoversRemove, { ids: [id], confirm: true, olderThanDays: 0 }).pipe(person)
        assert.isFalse(refused.outcomes[0]?.removed)
        assert.strictEqual(yield* fs.readFileString(path.join(holding, 'data/local.db')), 'copied\n')
        yield* fs.writeFileString(lost, 'copied\n')
        const gone = yield* kernel.invoke(leftoversRemove, { ids: [id], confirm: true, olderThanDays: 0 }).pipe(person)
        assert.isTrue(gone.outcomes[0]?.removed, gone.outcomes[0]?.message)
        assert.isFalse(yield* fs.exists(holding))
        for (const copy of rescued.saved) assert.strictEqual(yield* fs.readFileString(copy.to), 'copied\n')
      }).pipe(Effect.provide(services)),
    30_000,
  )

  it.live(
    'a workspace folder the walk cannot read is a blocker with the reason, and removal deletes nothing',
    () =>
      Effect.gen(function* () {
        const { root, jj } = yield* initRepo
        const kernel = yield* kernelWith()
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        // Ignored by `main`, so `jj status` skips it and only the walk meets the unreadable folder.
        yield* ignoreInBase(jj, root, ['secrets/'])
        yield* kernel.invoke(workspacesCreate, { thread: 't-known', project: root })
        const blocked = yield* addAgentWorkspace(jj, root, 'agent-unreadable')
        const secrets = path.join(blocked, 'secrets')
        yield* fs.makeDirectory(secrets, { recursive: true })
        yield* fs.writeFileString(path.join(secrets, 'note.txt'), 'private\n')
        yield* fs.chmod(secrets, 0o000)

        yield* Effect.gen(function* () {
          const listed = yield* kernel.invoke(leftoversList, { kinds: ['jj-workspace'], olderThanDays: 0 })
          assert.deepStrictEqual(
            listed.items.map(entry => [entry.title, entry.removable]),
            [['agent-unreadable', false]],
          )
          const blocker = listed.items[0]?.blocker ?? ''
          assert.include(blocker, 'Could not read the folder')
          assert.include(blocker, 'secrets')

          const removed = yield* kernel.invoke(leftoversRemove, {
            ids: listed.items.map(entry => entry.id),
            confirm: true,
            olderThanDays: 0,
          })
          assert.isFalse(removed.outcomes[0]?.removed)
          assert.isTrue(yield* fs.exists(blocked), 'a workspace the walk cannot read is never removed')
        }).pipe(Effect.ensuring(fs.chmod(secrets, 0o755).pipe(Effect.orDie)))
      }).pipe(Effect.provide(services)),
    30_000,
  )

  it.live(
    'a `jj file list` that fails is a blocker with the reason, and removal deletes nothing',
    () =>
      Effect.gen(function* () {
        const { root, jj } = yield* initRepo
        const faulty = yield* faultyJj
        const kernel = yield* kernelWith({ jj: faulty.command })
        const fs = yield* FileSystem.FileSystem
        yield* kernel.invoke(workspacesCreate, { thread: 't-known', project: root })
        const blocked = yield* addAgentWorkspace(jj, root, 'agent-file-list')
        yield* faulty.inject('fail-file-list')

        const listed = yield* kernel.invoke(leftoversList, { kinds: ['jj-workspace'], olderThanDays: 0 })
        assert.deepStrictEqual(
          listed.items.map(entry => [entry.title, entry.removable]),
          [['agent-file-list', false]],
        )
        assert.include(listed.items[0]?.blocker ?? '', 'injected: jj file list failed')
        const removed = yield* kernel.invoke(leftoversRemove, { ids: listed.items.map(entry => entry.id), confirm: true, olderThanDays: 0 })
        assert.isFalse(removed.outcomes[0]?.removed)
        assert.isTrue(yield* fs.exists(blocked))
      }).pipe(Effect.provide(services)),
    30_000,
  )

  it.live(
    'a `jj file list` too long to compare is a blocker rather than a removable workspace',
    () =>
      Effect.gen(function* () {
        const { root, jj } = yield* initRepo
        const faulty = yield* faultyJj
        const kernel = yield* kernelWith({ jj: faulty.command })
        const fs = yield* FileSystem.FileSystem
        yield* kernel.invoke(workspacesCreate, { thread: 't-known', project: root })
        const blocked = yield* addAgentWorkspace(jj, root, 'agent-truncated')
        yield* faulty.inject('truncate-file-list')

        const listed = yield* kernel.invoke(leftoversList, { kinds: ['jj-workspace'], olderThanDays: 0 })
        assert.deepStrictEqual(
          listed.items.map(entry => [entry.title, entry.removable]),
          [['agent-truncated', false]],
        )
        assert.include(listed.items[0]?.blocker ?? '', 'cannot tell which files there are ignored')
        const removed = yield* kernel.invoke(leftoversRemove, { ids: listed.items.map(entry => entry.id), confirm: true, olderThanDays: 0 })
        assert.isFalse(removed.outcomes[0]?.removed)
        assert.isTrue(yield* fs.exists(blocked))
      }).pipe(Effect.provide(services)),
    30_000,
  )
})

/**
 * The real jj, with one change of its own: at the second file listing of a run (the scan's is the first, the recheck
 * before the forget is the second), it first does what `arm` asked: writes an ignored file into the folder, or starts a
 * process working in it. `listings()` says how many listings ran since the last `arm`.
 */
const recheckedJj = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const jj = yield* executable('jj')
  const sleep = yield* executable('sleep')
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-recheck-' })
  const command = path.join(directory, 'jj')
  const armed = path.join(directory, 'armed')
  const counter = path.join(directory, 'listings')
  const pidFile = path.join(directory, 'pid')
  const calls = path.join(directory, 'calls')
  yield* fs.writeFileString(
    command,
    String.raw`#!/bin/sh
here=$(pwd -P)
printf '%s %s\n' "$here" "$*" >> "${calls}"
case " $* " in
  *" file list "*)
    [ -s "${armed}" ] || exec "${jj}" "$@"
    { read -r mode; read -r folder; } < "${armed}"
    # Only the armed folder's own listings count: the second one is the recheck, after the scan's.
    [ "$here" = "$(cd "$folder" 2>/dev/null && pwd -P)" ] || exec "${jj}" "$@"
    count=$(cat "${counter}" 2>/dev/null || echo 0)
    count=$((count + 1))
    printf '%s' "$count" > "${counter}"
    if [ "$count" = 2 ]; then
      if [ "$mode" = file ]; then
        mkdir -p "$folder/.tmp" && printf 'late\n' > "$folder/.tmp/late.md"
      else
        # Own process group (job control), so the spawner that ends this wrapper cannot take the sleep down with it.
        set -m
        (cd "$folder" && exec "${sleep}" 30) >/dev/null 2>&1 &
        printf '%s' "$!" > "${pidFile}"
      fi
    fi
    ;;
esac
exec "${jj}" "$@"
`,
  )
  yield* fs.chmod(command, 0o755)

  const arm = (mode: 'file' | 'process', folder: string) =>
    fs.writeFileString(counter, '0').pipe(Effect.andThen(fs.writeFileString(armed, `${mode}\n${folder}\n`)))
  const listings = fs.readFileString(counter).pipe(Effect.orElseSucceed(() => '0'))
  const pid = fs.readFileString(pidFile).pipe(Effect.orElseSucceed(() => ''))
  /** Every jj the wrapper ran, one line each, for a failure message. */
  const log = fs.readFileString(calls).pipe(
    Effect.map(text => text.trim().split('\n').join(' | ')),
    Effect.orElseSucceed(() => '(no jj call)'),
  )

  return { command, arm, listings, pid, log }
})

describe('leftovers kind jj-workspace rechecks a workspace before it forgets it', () => {
  it.live(
    'a file jj ignores that appears between the scan and the recheck keeps the workspace, and the message names the file',
    () =>
      Effect.gen(function* () {
        const { root, jj } = yield* initRepo
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        yield* fs.writeFileString(path.join(root, '.gitignore'), '.tmp/\n')
        yield* jj.text(['describe', '-m', 'ignore notes'], { cwd: root })
        yield* jj.text(['bookmark', 'set', 'main', '-r', '@'], { cwd: root })
        yield* jj.text(['new'], { cwd: root })
        const recheck = yield* recheckedJj
        const kernel = yield* kernelWith({ jj: recheck.command })
        // The scan reads the projects a thread workspace was recorded in: one makes this repository one of them.
        yield* kernel.invoke(workspacesCreate, { thread: 't-known', project: root })
        const folder = yield* addAgentWorkspace(jj, root, 'agent-late')
        yield* recheck.arm('file', folder)

        const removed = yield* kernel.invoke(leftoversRemove, { ids: [`jj-workspace:${root}|agent-late`], confirm: true, olderThanDays: 0 })
        const context = `outcomes ${JSON.stringify(removed.outcomes)}; jj calls: ${yield* recheck.log}`
        assert.isAtLeast(Number(yield* recheck.listings), 2, `the recheck listed the folder after the scan; ${context}`)
        assert.isFalse(removed.outcomes[0]?.removed, context)
        assert.include(removed.outcomes[0]?.message ?? '', 'late.md')
        assert.isTrue(yield* fs.exists(folder))
        assert.include(yield* jj.text(['workspace', 'list'], { cwd: root }), 'agent-late')
      }).pipe(Effect.scoped, Effect.provide(services)),
    30_000,
  )

  it.live('a process that works in the folder between the scan and the recheck keeps the workspace', () =>
    Effect.gen(function* () {
      const { root, jj } = yield* initRepo
      const fs = yield* FileSystem.FileSystem
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const kill = yield* executable('kill')
      const recheck = yield* recheckedJj
      const kernel = yield* kernelWith({ jj: recheck.command })
      yield* kernel.invoke(workspacesCreate, { thread: 't-known', project: root })
      const folder = yield* addAgentWorkspace(jj, root, 'agent-busy')
      yield* recheck.arm('process', folder)

      yield* Effect.gen(function* () {
        const removed = yield* kernel.invoke(leftoversRemove, { ids: [`jj-workspace:${root}|agent-busy`], confirm: true, olderThanDays: 0 })
        const pid = yield* recheck.pid
        const alive =
          pid === ''
            ? 'no pid'
            : yield* spawner.exitCode(ChildProcess.make(kill, ['-0', pid], {})).pipe(
                Effect.map(code => `kill -0 exit ${code}`),
                Effect.orElseSucceed(() => 'kill -0 failed'),
              )
        const context = `outcomes ${JSON.stringify(removed.outcomes)}; pid ${pid} ${alive}; jj calls: ${yield* recheck.log}`
        assert.isAtLeast(Number(yield* recheck.listings), 2, `the recheck listed the folder after the scan; ${context}`)
        assert.isFalse(removed.outcomes[0]?.removed, context)
        assert.include(removed.outcomes[0]?.message ?? '', 'in use')
        assert.include(removed.outcomes[0]?.message ?? '', 'sleep')
        assert.isTrue(yield* fs.exists(folder))
        assert.include(yield* jj.text(['workspace', 'list'], { cwd: root }), 'agent-busy')
      }).pipe(
        // The process this test started ends with the test, whatever the assertions said.
        Effect.ensuring(
          recheck.pid.pipe(Effect.flatMap(pid => (pid === '' ? Effect.void : spawner.exitCode(ChildProcess.make(kill, [pid], {})).pipe(Effect.ignore)))),
        ),
      )
    }).pipe(Effect.scoped, Effect.provide(services)),
  )
})
