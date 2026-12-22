import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { agent } from '@notrecode/kernel-test/invocation'
import { Clock, Effect, FileSystem, Path, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { SqlClient } from 'effect/sql'
import { memoryApply, memoryDistill, memoryHistory, memoryList, memoryPin, memoryReconcile, memorySearch } from '../src/contracts.ts'
import { memoryPlugin } from '../src/index.ts'
import { addNote, alice, database } from './harness.ts'

/** What the test's git adapters return for a started thread workspace. */
const StartThread = defineOperation({
  id: 'workspaces.startThread',
  kind: 'mutation',
  description: 'Test adapter: starts a thread workspace as a real git worktree on a new branch.',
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

/** Describes a workspace's current change as one git commit, as the real workspaces.snapshot does. */
const Snapshot = defineOperation({
  id: 'workspaces.snapshot',
  kind: 'mutation',
  description: 'Test adapter: commits the worktree changes with the message.',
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

/** A real git-worktree adapter for `workspaces.startThread` and `workspaces.snapshot`, with no mocks of our own code. */
const workspaceTestPlugin = () =>
  definePlugin({
    id: 'memory-test-workspaces',
    version: '0.0.0',
    operations: [StartThread, Snapshot],
    setup: Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const made = new Map<string, { readonly branch: string; readonly path: string }>()
      let counter = 0

      return [
        contribute(StartThread).impl({
          name: 'test-git-worktree',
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
              yield* runGit(spawner, input.project, ['worktree', 'add', '-b', name, directory, base])
              made.set(threadId, { branch: name, path: directory })
              const createdAt = yield* Clock.currentTimeMillis

              return {
                thread: { id: threadId, title: input.title },
                workspace: {
                  thread: threadId,
                  project: input.project,
                  name,
                  path: directory,
                  base,
                  vcs: 'git' as const,
                  createdAt,
                  repos: [],
                },
              }
            }),
        }),
        contribute(Snapshot).impl({
          name: 'test-git-commit',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const found = made.get(input.thread)
              if (found === undefined) return yield* Effect.die(new Error(`unknown test workspace ${input.thread}`))
              yield* runGit(spawner, found.path, ['add', '-A'])
              const status = yield* runGit(spawner, found.path, ['status', '--porcelain'])
              if (status.trim() !== '') yield* runGit(spawner, found.path, ['commit', '--quiet', '-m', input.message])
              const head = (yield* runGit(spawner, found.path, ['rev-parse', 'HEAD'])).trim()

              return { changeId: head, description: input.message, repos: [] }
            }),
        }),
      ]
    }),
  })

const commit = (cwd: string, args: ReadonlyArray<string>) => Effect.asVoid(gitText({ cwd, args }))

/** A real temporary git repository with `main` at its first commit; removed with the test scope. */
const makeRepository = () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    // The repository sits in a folder of its own so its `<name>-threads` sibling stays inside the test's temp scope.
    const base = yield* fs.makeTempDirectoryScoped({ prefix: 'memory-distill-' })
    const root = path.join(base, 'repo')
    yield* fs.makeDirectory(root, { recursive: true })
    yield* fs.writeFileString(path.join(root, 'README.md'), '# Repository\n')
    yield* commit(root, ['init', '--quiet', '--initial-branch=main'])
    yield* commit(root, ['add', '.'])
    yield* commit(root, ['commit', '--quiet', '-m', 'start'])

    return root
  }).pipe(Effect.orDie)

const repository = makeRepository()

/** The extra git worktree a started thread workspace lives in (the repository root stays the only other one). */
const threadWorktree = (root: string) =>
  Effect.gen(function* () {
    const listed = yield* gitText({ cwd: root, args: ['worktree', 'list', '--porcelain'] })
    const blocks = listed.split('\n\n').map(block => block.split('\n'))
    for (const block of blocks) {
      const worktree = block.find(line => line.startsWith('worktree '))?.slice('worktree '.length)
      if (worktree === undefined || worktree === root) continue
      const branch = block.find(line => line.startsWith('branch '))?.slice('branch refs/heads/'.length) ?? ''
      return { path: worktree, branch }
    }
    return yield* Effect.die(new Error(`no thread worktree beside ${root}: ${listed}`))
  })

const destinations = ['agents-rule', 'docs', 'skill', 'test', 'lint-rule', 'keep', 'drop'] as const

const draftOf = (note: string, over: Partial<{ destination: (typeof destinations)[number]; path: string; text: string; reason: string }> = {}) => ({
  note,
  destination: 'docs' as const,
  path: 'docs/deploy.md',
  text: 'Deploy through the blue gateway.',
  reason: 'Belongs in the deploy docs.',
  ...over,
})

describe('memory.distill', () => {
  it.live('inventory lists only project, reference and feedback notes of the repository, a personal one widens', () =>
    Effect.gen(function* () {
      const root = yield* repository
      const kernel = yield* makeKernel([memoryPlugin()])
      const as = alice(root)
      const feedback = yield* addNote(kernel, { scope: 'personal', kind: 'feedback', text: 'Run the checks in docs/checks.md first.' }, as)
      const reference = yield* addNote(kernel, { scope: 'project', kind: 'reference', text: 'Grafana dashboards live at grafana.example.' }, as)
      const project = yield* addNote(kernel, { scope: 'project', kind: 'project', text: 'Deploys go through the blue gateway.' }, as)
      const user = yield* addNote(kernel, { scope: 'personal', kind: 'user', text: 'Alice prefers short, evidence-first answers.' }, as)
      const other = yield* addNote(kernel, { scope: 'project', kind: 'project', text: 'Belongs to another repository.' }, alice(`${root}-other`))
      const pinned = yield* addNote(kernel, { scope: 'project', kind: 'reference', text: 'Pinned reference.' }, as)
      yield* kernel.invoke(memoryPin, { id: pinned.id, pinned: true })

      const { inventory, proposal } = yield* kernel.invoke(memoryDistill, { project: root }).pipe(withInvocation(as))
      assert.isNull(proposal, 'the inventory alone stores nothing')
      const byId = new Map(inventory.map(entry => [entry.id, entry] as const))
      assert.includeMembers(
        inventory.map(entry => entry.id),
        [feedback.id, reference.id, project.id],
      )
      assert.notInclude(
        inventory.map(entry => entry.id),
        user.id,
        'user notes are not distilled',
      )
      assert.notInclude(
        inventory.map(entry => entry.id),
        other.id,
        'another repository stays out',
      )
      assert.notInclude(
        inventory.map(entry => entry.id),
        pinned.id,
        'a pinned note is skipped',
      )
      assert.isTrue(byId.get(feedback.id)?.widens, 'a personal note widens its audience when moved into the repository')
      assert.isFalse(byId.get(project.id)?.widens)
      assert.match(byId.get(project.id)?.hash ?? '', /^[0-9a-f]{64}$/)
    }).pipe(Effect.scoped, Effect.provide(database), Effect.provide(NodeServices.layer)),
  )

  it.live('an agent caller can distill but is refused on apply of a distill item', () =>
    Effect.gen(function* () {
      const root = yield* repository
      const kernel = yield* makeKernel([memoryPlugin(), workspaceTestPlugin()])
      const as = alice(root)
      const note = yield* addNote(kernel, { scope: 'project', kind: 'project', text: 'Deploys go through the blue gateway.' }, as)
      const asAgent = agent('agent:memory-helper', { scope: { project: root } })

      const { proposal } = yield* kernel.invoke(memoryDistill, { project: root, drafts: [draftOf(note.id)] }).pipe(withInvocation(asAgent))
      if (proposal === null) return assert.fail('an agent may draft a distill proposal')
      assert.strictEqual(proposal.source, 'distill')
      assert.strictEqual(proposal.items[0]?.action, 'distill')
      assert.strictEqual(proposal.items[0]?.path, 'docs/deploy.md')
      assert.strictEqual(proposal.items[0]?.before[0]?.text, note.text, 'the item keeps the note text at proposal time')
      assert.match(proposal.items[0]?.before[0]?.hash ?? '', /^[0-9a-f]{64}$/, 'the item keeps the note hash at proposal time')

      const refused = yield* Effect.flip(kernel.invoke(memoryApply, { proposal: proposal.id, all: true }).pipe(withInvocation(asAgent)))
      assert.strictEqual(refused._tag, 'MemoryApplyRefused', 'only a person applies a distill item')
      assert.deepStrictEqual(
        (yield* kernel.invoke(memoryList, {})).map(listed => listed.id),
        [note.id],
        'a refused apply changes nothing',
      )
    }).pipe(Effect.scoped, Effect.provide(database), Effect.provide(NodeServices.layer)),
  )

  it.live('apply writes the text into the new worktree file as a commit, never into the main checkout, and marks the note moving', () =>
    Effect.gen(function* () {
      const root = yield* repository
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const kernel = yield* makeKernel([memoryPlugin(), workspaceTestPlugin()])
      const as = alice(root)
      const note = yield* addNote(kernel, { scope: 'project', kind: 'project', text: 'Deploys go through the blue gateway.' }, as)
      const { proposal } = yield* kernel.invoke(memoryDistill, { project: root, drafts: [draftOf(note.id)] }).pipe(withInvocation(as))
      if (proposal === null) return assert.fail('a proposal')

      const applied = yield* kernel.invoke(memoryApply, { proposal: proposal.id, all: true }).pipe(withInvocation(as))
      assert.strictEqual(applied.applied, 1)
      assert.strictEqual(applied.proposal.items[0]?.state, 'applied')

      const worktree = yield* threadWorktree(root)
      const movedFile = path.join(worktree.path, 'docs/deploy.md')
      assert.include(yield* fs.readFileString(movedFile), 'Deploy through the blue gateway.')
      assert.isFalse(yield* fs.exists(path.join(root, 'docs/deploy.md')), 'nothing is written to the main checkout')
      const message = yield* gitText({ cwd: worktree.path, args: ['log', '-1', '--format=%s%n%b'] })
      assert.include(message, 'docs(memory): move 1 notes into the repository')
      assert.include(message, note.id, 'the note id is in the commit body')

      const listed = yield* kernel.invoke(memoryList, {})
      assert.strictEqual(listed.length, 1)
      assert.isUndefined(listed[0]?.archivedAt, 'a moving note is not archived yet')
      const hits = yield* kernel.invoke(memorySearch, { query: 'gateway' })
      assert.deepStrictEqual(
        hits.map(hit => hit.note.id),
        [note.id],
        'a moving note stays in search',
      )
      const history = yield* kernel.invoke(memoryHistory, { id: note.id })
      assert.include(
        history.entries.map(entry => entry.action),
        'distill-apply',
      )
    }).pipe(Effect.scoped, Effect.provide(database), Effect.provide(NodeServices.layer)),
  )

  it.live('archived only when the drafted content is on main, even after its commit identity changed', () =>
    Effect.gen(function* () {
      const root = yield* repository
      const kernel = yield* makeKernel([memoryPlugin(), workspaceTestPlugin()])
      const as = alice(root)
      const note = yield* addNote(kernel, { scope: 'project', kind: 'project', text: 'Deploys go through the blue gateway.' }, as)
      const { proposal } = yield* kernel.invoke(memoryDistill, { project: root, drafts: [draftOf(note.id)] }).pipe(withInvocation(as))
      if (proposal === null) return assert.fail('a proposal')
      yield* kernel.invoke(memoryApply, { proposal: proposal.id, all: true }).pipe(withInvocation(as))
      const worktree = yield* threadWorktree(root)

      const beforeMerge = yield* kernel.invoke(memoryReconcile, {}).pipe(withInvocation(as))
      assert.deepStrictEqual(beforeMerge.archived, [], 'not on main yet')
      assert.deepStrictEqual(beforeMerge.moving, [note.id], 'still moving')

      // A squash merge rewrites the change into a different commit id: the content is what matters.
      yield* commit(root, ['merge', '--squash', worktree.branch])
      yield* commit(root, ['commit', '--quiet', '-m', 'squash memory distills'])
      const afterMerge = yield* kernel.invoke(memoryReconcile, {}).pipe(withInvocation(as))
      assert.deepStrictEqual(afterMerge.archived, [note.id])
      assert.deepStrictEqual(afterMerge.returned, [])
      assert.deepStrictEqual(afterMerge.moving, [])

      const archived = yield* kernel.invoke(memoryList, { status: 'archived' })
      assert.strictEqual(archived.length, 1)
      assert.strictEqual(archived[0]?.id, note.id)
      assert.strictEqual(archived[0]?.archiveReason, 'moved to docs/deploy.md')
      const history = yield* kernel.invoke(memoryHistory, { id: note.id })
      assert.include(
        history.entries.map(entry => entry.action),
        'moved',
      )
      assert.deepStrictEqual(yield* kernel.invoke(memorySearch, { query: 'gateway' }), [], 'an archived note leaves search')
    }).pipe(Effect.scoped, Effect.provide(database), Effect.provide(NodeServices.layer)),
  )

  it.live('an abandoned revision returns the note to active with a returned history row', () =>
    Effect.gen(function* () {
      const root = yield* repository
      const kernel = yield* makeKernel([memoryPlugin(), workspaceTestPlugin()])
      const as = alice(root)
      const note = yield* addNote(kernel, { scope: 'project', kind: 'project', text: 'Deploys go through the blue gateway.' }, as)
      const { proposal } = yield* kernel.invoke(memoryDistill, { project: root, drafts: [draftOf(note.id)] }).pipe(withInvocation(as))
      if (proposal === null) return assert.fail('a proposal')
      yield* kernel.invoke(memoryApply, { proposal: proposal.id, all: true }).pipe(withInvocation(as))
      const worktree = yield* threadWorktree(root)
      yield* commit(root, ['worktree', 'remove', '--force', worktree.path])
      yield* commit(root, ['branch', '-D', worktree.branch])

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

  it.live('a moving note whose lease passed returns to active', () =>
    Effect.gen(function* () {
      const root = yield* repository
      const kernel = yield* makeKernel([memoryPlugin(), workspaceTestPlugin()])
      const as = alice(root)
      const note = yield* addNote(kernel, { scope: 'project', kind: 'project', text: 'Deploys go through the blue gateway.' }, as)
      const { proposal } = yield* kernel.invoke(memoryDistill, { project: root, drafts: [draftOf(note.id)] }).pipe(withInvocation(as))
      if (proposal === null) return assert.fail('a proposal')
      yield* kernel.invoke(memoryApply, { proposal: proposal.id, all: true }).pipe(withInvocation(as))
      const sql = yield* SqlClient.SqlClient
      yield* sql`UPDATE memory_moving SET lease_until = 0 WHERE note_id = ${note.id}`

      const reconciled = yield* kernel.invoke(memoryReconcile, {}).pipe(withInvocation(as))
      assert.deepStrictEqual(reconciled.returned, [note.id], 'a lease past returns the note')
      assert.deepStrictEqual(reconciled.moving, [])
      const history = yield* kernel.invoke(memoryHistory, { id: note.id })
      assert.include(
        history.entries.map(entry => entry.action),
        'returned',
      )
    }).pipe(Effect.scoped, Effect.provide(database), Effect.provide(NodeServices.layer)),
  )

  it.live('a moving note is not offered by a second distill inventory', () =>
    Effect.gen(function* () {
      const root = yield* repository
      const kernel = yield* makeKernel([memoryPlugin(), workspaceTestPlugin()])
      const as = alice(root)
      const note = yield* addNote(kernel, { scope: 'project', kind: 'project', text: 'Deploys go through the blue gateway.' }, as)
      const { proposal } = yield* kernel.invoke(memoryDistill, { project: root, drafts: [draftOf(note.id)] }).pipe(withInvocation(as))
      if (proposal === null) return assert.fail('a proposal')
      yield* kernel.invoke(memoryApply, { proposal: proposal.id, all: true }).pipe(withInvocation(as))

      const again = yield* kernel.invoke(memoryDistill, { project: root }).pipe(withInvocation(as))
      assert.isNull(again.proposal)
      assert.deepStrictEqual(again.inventory, [], 'a moving note is out of new distill inventory')
    }).pipe(Effect.scoped, Effect.provide(database), Effect.provide(NodeServices.layer)),
  )
})
