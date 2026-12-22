import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Clock, Effect, FileSystem, Path, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { SqlClient } from 'effect/sql'
import { memoryApply, memoryDistill, memoryHistory, memoryList, memoryReconcile } from '../src/contracts.ts'
import { memoryPlugin } from '../src/index.ts'
import { addNote, alice, database } from './harness.ts'

/** What the test's jj adapters return for a started thread workspace. */
const StartThread = defineOperation({
  id: 'workspaces.startThread',
  kind: 'mutation',
  description: 'Test adapter: starts a thread workspace as a real jj workspace on a new change.',
  input: Schema.Struct({
    title: Schema.String,
    project: Schema.optionalKey(Schema.String),
    base: Schema.optionalKey(Schema.String),
    parent: Schema.optionalKey(Schema.String),
  }),
  output: Schema.Struct({
    thread: Schema.Struct({ id: Schema.String, title: Schema.String }),
    workspace: Schema.Struct({
      thread: Schema.String,
      project: Schema.String,
      name: Schema.String,
      path: Schema.String,
      base: Schema.String,
      vcs: Schema.Literals(['jj', 'git']),
      createdAt: Schema.Number,
      repos: Schema.Array(Schema.Unknown),
    }),
  }),
})

/** Describes a workspace's current change, as the real workspaces.snapshot does, and answers its change id. */
const Snapshot = defineOperation({
  id: 'workspaces.snapshot',
  kind: 'mutation',
  description: 'Test adapter: describes the current jj change with the message.',
  input: Schema.Struct({ thread: Schema.String, message: Schema.String }),
  output: Schema.Struct({ changeId: Schema.String, description: Schema.String, repos: Schema.Array(Schema.Unknown) }),
})

const gitArgs = ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false'] as const

/** Runs git in `cwd` through the real process service, dying with git's stderr on failure. */
const runGit = (spawner: ChildProcessSpawner.ChildProcessSpawner['Service'], cwd: string, args: ReadonlyArray<string>) =>
  Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(ChildProcess.make('git', [...gitArgs, ...args], { cwd, extendEnv: true, stdin: 'ignore' }))
      const [exitCode, stdout, stderr] = yield* Effect.all(
        [handle.exitCode, Stream.mkString(Stream.decodeText(handle.stdout)), Stream.mkString(Stream.decodeText(handle.stderr))],
        { concurrency: 'unbounded' },
      )
      if (Number(exitCode) !== 0) return yield* Effect.die(new Error(`git ${args.join(' ')} exited ${exitCode}: ${stderr}`))

      return stdout
    }),
  ).pipe(Effect.orDie)

/** Runs git in the test effect, with the Node process service. */
const gitText = (options: { readonly cwd: string; readonly args: ReadonlyArray<string> }) =>
  Effect.flatMap(ChildProcessSpawner.ChildProcessSpawner, spawner => runGit(spawner, options.cwd, options.args))

/** Runs jj in `cwd` through the real process service, dying with jj's stderr on failure. */
const runJj = (spawner: ChildProcessSpawner.ChildProcessSpawner['Service'], cwd: string, args: ReadonlyArray<string>) =>
  Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(
        ChildProcess.make('jj', ['--no-pager', '--color=never', ...args], {
          cwd,
          env: { JJ_USER: 'Test', JJ_EMAIL: 'test@example.invalid' },
          extendEnv: true,
          stdin: 'ignore',
        }),
      )
      const [exitCode, stdout, stderr] = yield* Effect.all(
        [handle.exitCode, Stream.mkString(Stream.decodeText(handle.stdout)), Stream.mkString(Stream.decodeText(handle.stderr))],
        { concurrency: 'unbounded' },
      )
      if (Number(exitCode) !== 0) return yield* Effect.die(new Error(`jj ${args.join(' ')} exited ${exitCode}: ${stderr}`))

      return stdout
    }),
  ).pipe(Effect.orDie)

/** Runs jj in the test effect, with the Node process service. */
const jjText = (options: { readonly cwd: string; readonly args: ReadonlyArray<string> }) =>
  Effect.flatMap(ChildProcessSpawner.ChildProcessSpawner, spawner => runJj(spawner, options.cwd, options.args))

const jj = (cwd: string, args: ReadonlyArray<string>) => jjText({ cwd, args })

/** A real jj-workspace adapter for `workspaces.startThread` and `workspaces.snapshot`, with no mocks of our own code. */
const jjWorkspaceTestPlugin = () =>
  definePlugin({
    id: 'memory-test-jj-workspaces',
    version: '0.0.0',
    operations: [StartThread, Snapshot],
    setup: Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const made = new Map<string, { readonly name: string; readonly path: string }>()
      let counter = 0

      return [
        contribute(StartThread).impl({
          name: 'test-jj-workspace',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              if (input.project === undefined) return yield* Effect.die(new Error('the test adapter needs project'))
              counter += 1
              const name = `thread-memory-${counter}`
              const threadId = `thread-test-${counter}`
              const directory = path.join(path.dirname(input.project), `${path.basename(input.project)}-threads`, name)
              const base = input.base ?? 'main'
              yield* fs.makeDirectory(path.dirname(directory), { recursive: true }).pipe(Effect.orDie)
              yield* runJj(spawner, input.project, ['workspace', 'add', directory, '--name', name, '-r', base])
              made.set(threadId, { name, path: directory })
              const createdAt = yield* Clock.currentTimeMillis

              return {
                thread: { id: threadId, title: input.title },
                workspace: {
                  thread: threadId,
                  project: input.project,
                  name,
                  path: directory,
                  base,
                  vcs: 'jj' as const,
                  createdAt,
                  repos: [],
                },
              }
            }),
        }),
        contribute(Snapshot).impl({
          name: 'test-jj-describe',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const found = made.get(input.thread)
              if (found === undefined) return yield* Effect.die(new Error(`unknown test workspace ${input.thread}`))
              // The change stays checked out in its workspace, so the test can rewrite or abandon it in place.
              yield* runJj(spawner, found.path, ['describe', '-m', input.message])
              const changeId = (yield* runJj(spawner, found.path, ['log', '--no-graph', '-r', '@', '-T', 'change_id'])).trim()

              return { changeId, description: input.message, repos: [] }
            }),
        }),
      ]
    }),
  })

/** A real temporary jj repository with `main` at its first commit; removed with the test scope. */
const makeJjRepository = () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    // The repository sits in a folder of its own so its `<name>-threads` sibling stays inside the test's temp scope.
    const base = yield* fs.makeTempDirectoryScoped({ prefix: 'memory-distill-jj-' })
    const root = path.join(base, 'repo')
    yield* fs.makeDirectory(root, { recursive: true })
    yield* jj(root, ['git', 'init'])
    yield* fs.writeFileString(path.join(root, 'README.md'), '# Repository\n')
    yield* jj(root, ['config', 'set', '--repo', 'user.name', 'Test'])
    yield* jj(root, ['config', 'set', '--repo', 'user.email', 'test@example.invalid'])
    yield* jj(root, ['describe', '-m', 'start'])
    yield* jj(root, ['bookmark', 'create', 'main', '-r', '@'])
    yield* jj(root, ['new', 'main'])

    return root
  }).pipe(Effect.orDie)

const jjRepository = makeJjRepository()

interface MovingRow {
  readonly revision: string
  readonly commit_id: string | null
  readonly lease_until: number
  readonly vcs: string
}

/** The stored moving row of a note, read straight from the test database. */
const movingRow = (noteId: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const rows = yield* sql<MovingRow>`SELECT revision, commit_id, lease_until, vcs FROM memory_moving WHERE note_id = ${noteId}`
    const [row] = rows
    if (row === undefined) return yield* Effect.die(new Error(`no moving row for ${noteId}`))

    return row
  })

const draftOf = (note: string) => ({
  note,
  destination: 'docs' as const,
  path: 'docs/deploy.md',
  text: 'Deploy through the blue gateway.',
  reason: 'Belongs in the deploy docs.',
})

describe('memory.distill jj reconcile', () => {
  it.live('archives a jj note whose text landed on main even after a squash changed its commit id', () =>
    Effect.gen(function* () {
      const root = yield* jjRepository
      const kernel = yield* makeKernel([memoryPlugin(), jjWorkspaceTestPlugin()])
      const as = alice(root)
      const note = yield* addNote(kernel, { scope: 'project', kind: 'project', text: 'Deploys go through the blue gateway.' }, as)
      const { proposal } = yield* kernel.invoke(memoryDistill, { project: root, drafts: [draftOf(note.id)] }).pipe(withInvocation(as))
      if (proposal === null) return assert.fail('a proposal')
      yield* kernel.invoke(memoryApply, { proposal: proposal.id, all: true }).pipe(withInvocation(as))

      const beforeLanding = yield* kernel.invoke(memoryReconcile, {}).pipe(withInvocation(as))
      assert.deepStrictEqual(beforeLanding.moving, [note.id], 'not on main yet')
      const row = yield* movingRow(note.id)
      assert.strictEqual(row.vcs, 'jj')
      assert.match(row.commit_id ?? '', /^[0-9a-f]{40}$/)

      // Squashing the moving change into main rewrites the content under a different commit id.
      yield* jj(root, ['squash', '--from', row.revision, '--into', 'main', '-u'])
      const mainCommit = (yield* jj(root, ['log', '--no-graph', '-r', 'main', '-T', 'commit_id'])).trim()
      assert.notStrictEqual(mainCommit, row.commit_id, 'the squash landed the text under a new commit id')

      const afterLanding = yield* kernel.invoke(memoryReconcile, {}).pipe(withInvocation(as))
      assert.deepStrictEqual(afterLanding.archived, [note.id])
      assert.deepStrictEqual(afterLanding.returned, [])
      assert.deepStrictEqual(afterLanding.moving, [])
      const archived = yield* kernel.invoke(memoryList, { status: 'archived' })
      assert.lengthOf(archived, 1)
      assert.strictEqual(archived[0]?.id, note.id)
      assert.strictEqual(archived[0]?.archiveReason, 'moved to docs/deploy.md')
    }).pipe(Effect.scoped, Effect.provide(database), Effect.provide(NodeServices.layer)),
  )

  it.live('reads main@origin through trunk() when no local main bookmark exists and archives the note', () =>
    Effect.gen(function* () {
      const root = yield* jjRepository
      const path = yield* Path.Path
      const remote = path.join(path.dirname(root), 'remote.git')
      yield* gitText({ cwd: path.dirname(root), args: ['init', '--bare', '--quiet', remote] })
      yield* jj(root, ['git', 'remote', 'add', 'origin', remote])
      const kernel = yield* makeKernel([memoryPlugin(), jjWorkspaceTestPlugin()])
      const as = alice(root)
      const note = yield* addNote(kernel, { scope: 'project', kind: 'project', text: 'Deploys go through the blue gateway.' }, as)
      const { proposal } = yield* kernel.invoke(memoryDistill, { project: root, drafts: [draftOf(note.id)] }).pipe(withInvocation(as))
      if (proposal === null) return assert.fail('a proposal')
      yield* kernel.invoke(memoryApply, { proposal: proposal.id, all: true }).pipe(withInvocation(as))
      const row = yield* movingRow(note.id)

      yield* jj(root, ['bookmark', 'set', 'main', '-r', row.revision])
      yield* jj(root, ['git', 'push', '--remote', 'origin', '--bookmark', 'main'])
      yield* jj(root, ['bookmark', 'untrack', 'main@origin'])
      yield* jj(root, ['bookmark', 'delete', 'main'])
      const bookmarks = yield* jj(root, ['bookmark', 'list', '--all-remotes'])
      assert.include(bookmarks, 'main@origin')
      assert.notMatch(bookmarks, /^main:/m, 'no local main bookmark remains')

      const reconciled = yield* kernel.invoke(memoryReconcile, {}).pipe(withInvocation(as))
      assert.deepStrictEqual(reconciled.archived, [note.id])
      assert.deepStrictEqual(reconciled.returned, [])
      assert.deepStrictEqual(reconciled.moving, [])
    }).pipe(Effect.scoped, Effect.provide(database), Effect.provide(NodeServices.layer)),
  )

  it.live('keeps a moving note moving while its jj change is unchanged', () =>
    Effect.gen(function* () {
      const root = yield* jjRepository
      const kernel = yield* makeKernel([memoryPlugin(), jjWorkspaceTestPlugin()])
      const as = alice(root)
      const note = yield* addNote(kernel, { scope: 'project', kind: 'project', text: 'Deploys go through the blue gateway.' }, as)
      const { proposal } = yield* kernel.invoke(memoryDistill, { project: root, drafts: [draftOf(note.id)] }).pipe(withInvocation(as))
      if (proposal === null) return assert.fail('a proposal')
      yield* kernel.invoke(memoryApply, { proposal: proposal.id, all: true }).pipe(withInvocation(as))

      const reconciled = yield* kernel.invoke(memoryReconcile, {}).pipe(withInvocation(as))
      assert.deepStrictEqual(reconciled.moving, [note.id])
      assert.deepStrictEqual(reconciled.archived, [])
      assert.deepStrictEqual(reconciled.returned, [])
    }).pipe(Effect.scoped, Effect.provide(database), Effect.provide(NodeServices.layer)),
  )

  it.live('updates the stored commit id and extends the lease when its jj change is rewritten', () =>
    Effect.gen(function* () {
      const root = yield* jjRepository
      const kernel = yield* makeKernel([memoryPlugin(), jjWorkspaceTestPlugin()])
      const as = alice(root)
      const note = yield* addNote(kernel, { scope: 'project', kind: 'project', text: 'Deploys go through the blue gateway.' }, as)
      const { proposal } = yield* kernel.invoke(memoryDistill, { project: root, drafts: [draftOf(note.id)] }).pipe(withInvocation(as))
      if (proposal === null) return assert.fail('a proposal')
      yield* kernel.invoke(memoryApply, { proposal: proposal.id, all: true }).pipe(withInvocation(as))
      const row = yield* movingRow(note.id)
      const oldCommit = row.commit_id ?? ''
      assert.match(oldCommit, /^[0-9a-f]{40}$/)

      const sql = yield* SqlClient.SqlClient
      yield* sql`UPDATE memory_moving SET lease_until = 1 WHERE note_id = ${note.id}`
      yield* jj(root, ['describe', '-r', row.revision, '-m', 'docs(memory): revised'])
      const newCommit = (yield* jj(root, ['log', '--no-graph', '-r', row.revision, '-T', 'commit_id'])).trim()
      assert.notStrictEqual(newCommit, oldCommit, 'the rewrite changed the commit id')

      const reconciled = yield* kernel.invoke(memoryReconcile, {}).pipe(withInvocation(as))
      assert.deepStrictEqual(reconciled.moving, [note.id], 'the rewrite extends the lease past its old expiry')
      assert.deepStrictEqual(reconciled.archived, [])
      assert.deepStrictEqual(reconciled.returned, [])
      const rowAfter = yield* movingRow(note.id)
      assert.strictEqual(rowAfter.commit_id, newCommit)
      const now = yield* Clock.currentTimeMillis
      assert.isAbove(rowAfter.lease_until, now, 'the lease was extended')
    }).pipe(Effect.scoped, Effect.provide(database), Effect.provide(NodeServices.layer)),
  )

  it.live('returns the note to active when its jj change is abandoned', () =>
    Effect.gen(function* () {
      const root = yield* jjRepository
      const kernel = yield* makeKernel([memoryPlugin(), jjWorkspaceTestPlugin()])
      const as = alice(root)
      const note = yield* addNote(kernel, { scope: 'project', kind: 'project', text: 'Deploys go through the blue gateway.' }, as)
      const { proposal } = yield* kernel.invoke(memoryDistill, { project: root, drafts: [draftOf(note.id)] }).pipe(withInvocation(as))
      if (proposal === null) return assert.fail('a proposal')
      yield* kernel.invoke(memoryApply, { proposal: proposal.id, all: true }).pipe(withInvocation(as))
      const row = yield* movingRow(note.id)

      yield* jj(root, ['abandon', row.revision])
      const reconciled = yield* kernel.invoke(memoryReconcile, {}).pipe(withInvocation(as))
      assert.deepStrictEqual(reconciled.returned, [note.id])
      assert.deepStrictEqual(reconciled.archived, [])
      assert.deepStrictEqual(reconciled.moving, [])
      const active = yield* kernel.invoke(memoryList, {})
      assert.deepStrictEqual(
        active.map(listed => listed.id),
        [note.id],
        'the note is active again',
      )
      const history = yield* kernel.invoke(memoryHistory, { id: note.id })
      assert.include(
        history.entries.map(entry => entry.action),
        'returned',
      )
    }).pipe(Effect.scoped, Effect.provide(database), Effect.provide(NodeServices.layer)),
  )

  it.live('keeps a divergent jj change moving and stores one commit id, never two concatenated', () =>
    Effect.gen(function* () {
      const root = yield* jjRepository
      const kernel = yield* makeKernel([memoryPlugin(), jjWorkspaceTestPlugin()])
      const as = alice(root)
      const note = yield* addNote(kernel, { scope: 'project', kind: 'project', text: 'Deploys go through the blue gateway.' }, as)
      const { proposal } = yield* kernel.invoke(memoryDistill, { project: root, drafts: [draftOf(note.id)] }).pipe(withInvocation(as))
      if (proposal === null) return assert.fail('a proposal')
      yield* kernel.invoke(memoryApply, { proposal: proposal.id, all: true }).pipe(withInvocation(as))
      const row = yield* movingRow(note.id)

      // Two rewrites from the same operation leave one change id with two visible revisions.
      const opId = (yield* jj(root, ['op', 'log', '--no-graph', '-n', '1', '-T', 'id'])).trim()
      yield* jj(root, ['describe', '-r', row.revision, '-m', 'rewrite one'])
      yield* jj(root, ['--at-op', opId, 'describe', '-r', row.revision, '-m', 'rewrite two'])
      const commitIds = (yield* jj(root, ['log', '--no-graph', '-r', `change_id(${row.revision})`, '-T', 'commit_id ++ "|"']))
        .split('|')
        .map(id => id.trim())
        .filter(id => id.length > 0)
      assert.lengthOf(commitIds, 2, 'the change id is divergent with two commit ids')

      const reconciled = yield* kernel.invoke(memoryReconcile, {}).pipe(withInvocation(as))
      assert.deepStrictEqual(reconciled.returned, [], 'a divergent change is still there, not abandoned')
      assert.deepStrictEqual(reconciled.archived, [])
      assert.deepStrictEqual(reconciled.moving, [note.id])
      const rowAfter = yield* movingRow(note.id)
      const stored = rowAfter.commit_id ?? ''
      assert.notInclude(stored, '\n', 'one commit id, never two concatenated')
      assert.match(stored, /^[0-9a-f]{40}$/)
      assert.include(commitIds, stored)
    }).pipe(Effect.scoped, Effect.provide(database), Effect.provide(NodeServices.layer)),
  )
})
