import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { toolsExposed } from '@notrecode/runtime-contracts/exposure'
import { runsPlugin } from '@notrecode/runs'
import { SqlitePlatform } from '@notrecode/storage-sqlite'
import { workstreamBackendWrite, workstreamSync } from '@notrecode/workstream/contracts'
import type { Fields } from '@notrecode/outside-sync/contracts'
import { workstreamPlugin } from '@notrecode/workstream'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { workstreamGithubPlugin } from '../src/index.ts'

/**
 * B9 of plans/work/workstream-backends.md: the GitHub Issues backend. A phase owns a milestone, a plan an issue whose body
 * is its task list; a create carries the outbox's idempotency key as an HTML comment so a lost answer is found again, and
 * nothing here reaches the network: every call goes to a fake `gh` script through the backlog tracker's runner.
 */

const GhState = Schema.Struct({
  repo: Schema.String,
  seq: Schema.Int,
  issues: Schema.Array(Schema.Struct({ number: Schema.Int, title: Schema.String, body: Schema.String, state: Schema.String, updatedAt: Schema.String })),
  milestones: Schema.Array(Schema.Struct({ number: Schema.Int, title: Schema.String, state: Schema.String, updated_at: Schema.String })),
  calls: Schema.Array(Schema.Array(Schema.String)),
})
type GhState = typeof GhState.Type

const exposureBase = definePlugin({
  id: 'exposure-base',
  version: '1.0.0',
  operations: [toolsExposed],
  setup: Effect.succeed([contribute(toolsExposed).impl({ name: 'base', strength: 'default', run: () => Effect.succeed([]) })]),
})

const encode = Schema.encodeEffect(Schema.fromJsonString(GhState))
const decode = Schema.decodeUnknownEffect(Schema.fromJsonString(GhState))

/** The fake gh's state file, read and rewritten by the test as GitHub would change between syncs. */
const fakeGh = (initial: Omit<GhState, 'calls' | 'seq'>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const root = yield* fs.makeTempDirectoryScoped()
    const file = path.join(root, 'gh-state.json')
    yield* fs.writeFileString(file, yield* encode({ ...initial, seq: 0, calls: [] }))
    const script = yield* path.fromFileUrl(new URL('./fixtures/fake-gh.mjs', import.meta.url))
    const read = Effect.flatMap(fs.readFileString(file), decode)
    const edit = (change: (state: GhState) => GhState) =>
      Effect.flatMap(read, state => Effect.flatMap(encode(change(state)), text => fs.writeFileString(file, text)))

    return {
      file,
      read,
      edit,
      config: { repo: 'acme/app', command: globalThis.process.execPath, args: [script, '--state', file] },
    }
  })

/** The fixture's plans as work files: the sync reads a real scratch repository. */
const scratchRepository = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const root = yield* fs.makeTempDirectoryScoped()
  const config = path.join(root, '..', `${path.basename(root)}-jj.toml`)
  yield* fs.writeFileString(config, 'user.name = "Test"\nuser.email = "test@example.invalid"\n')
  const jj = (...args: ReadonlyArray<string>) =>
    Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(ChildProcess.make('jj', args, { cwd: root, stdin: 'ignore', env: { JJ_CONFIG: config }, extendEnv: true }))
        const exitCode = Number(yield* handle.exitCode)
        assert.strictEqual(exitCode, 0, `jj ${args.join(' ')}`)
      }),
    )
  const write = (name: string, lines: ReadonlyArray<string>) =>
    Effect.flatMap(fs.makeDirectory(path.join(root, 'plans', 'work'), { recursive: true }), () =>
      fs.writeFileString(path.join(root, 'plans', 'work', name), lines.join('\n')),
    )
  yield* jj('git', 'init')
  yield* write('web.md', ['---', 'work: workstream', 'id: ws000001', '---', '# Web parity'])
  yield* write('files.md', ['---', 'work: plan', 'id: pn000001', 'workstream: ws000001', '---', '# Files panel', '- [ ] Highlight ^aaaa0001'])
  yield* write('terminal.md', ['---', 'work: plan', 'id: pn000002', 'workstream: ws000001', '---', '# Terminal', '- [ ] Paste ^bbbb0001'])
  yield* jj('commit', '-m', 'docs(work): the files and terminal plans')
  yield* jj('bookmark', 'create', 'base', '-r', '@-')
  yield* write('files.md', [
    '---',
    'work: plan',
    'id: pn000001',
    'workstream: ws000001',
    '---',
    '# Files and search',
    '- [x] Highlight ^aaaa0001',
    '- [ ] Search ^aaaa0003',
  ])
  yield* jj('commit', '-m', 'feat(files): highlight and search\n\nWork-Done: aaaa0001\nChangelog: Files highlights and searches.')
  yield* jj('bookmark', 'create', 'main', '-r', '@-')

  return { root, database: path.join(yield* fs.makeTempDirectoryScoped(), 'workstream.db') }
})

const withGithub = <A, E>(
  body: (input: {
    readonly root: string
    readonly gh: Effect.Success<ReturnType<typeof fakeGh>>
    readonly sync: ReturnType<typeof makeSync>
    readonly write: ReturnType<typeof makeWrite>
  }) => Effect.Effect<A, E>,
) =>
  Effect.gen(function* () {
    const scratch = yield* scratchRepository
    const gh = yield* fakeGh({ repo: 'acme/app', issues: [], milestones: [] })
    return yield* Effect.gen(function* () {
      const kernel = yield* makeKernel([exposureBase, runsPlugin(), workstreamPlugin(), workstreamGithubPlugin(gh.config)])
      return yield* body({
        root: scratch.root,
        gh,
        sync: makeSync(kernel, scratch.root),
        write: makeWrite(kernel),
      })
    }).pipe(Effect.provide(SqlitePlatform.node({ filename: scratch.database })))
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))

const makeSync =
  (kernel: KernelShape, root: string) =>
  (options: { readonly dryRun?: boolean } = {}) =>
    kernel.invoke(workstreamSync, { root, from: 'base', to: 'main', backend: 'github:acme/app', ...options })

const makeWrite =
  (kernel: KernelShape) =>
  (request: { readonly op: 'create' | 'update' | 'archive'; readonly remoteId: string | null; readonly idempotencyKey: string; readonly patch: Fields }) =>
    kernel.invoke(workstreamBackendWrite, {
      backend: 'github:acme/app',
      kind: 'github',
      request,
    })

describe('workstream GitHub backend', () => {
  it.effect('previews one issue per plan, with the task list as the body, and writes nothing', () =>
    withGithub(({ gh, sync }) =>
      Effect.gen(function* () {
        const preview = yield* sync()
        assert.deepStrictEqual(
          preview.passes.map(pass => pass.plan.creates.map(create => [create.localId, create.patch.kind, create.patch.title])),
          [
            [
              ['pn000001', 'issue', 'Files and search'],
              ['pn000002', 'issue', 'Terminal'],
            ],
          ],
          'one issue per plan, titled as the work file reads',
        )
        const calls = (yield* gh.read).calls.map(call => call.slice(0, 2).join(' '))
        assert.deepStrictEqual(
          calls.filter(call => ['issue create', 'issue edit', 'issue close', 'issue reopen'].includes(call) || call.startsWith('api -X')),
          [],
          'a preview reads the tracker and writes nothing',
        )
        assert.include(calls, 'issue list', 'it reads the issues')
      }),
    ),
  )

  it.effect('creates the issues with their task list and the idempotency marker, then plans nothing', () =>
    withGithub(({ gh, sync }) =>
      Effect.gen(function* () {
        const written = yield* sync({ dryRun: false })
        assert.strictEqual(written.dryRun, false)
        const state = yield* gh.read
        assert.deepStrictEqual(
          state.issues.map(issue => issue.title),
          ['Files and search', 'Terminal'],
          'both plans became issues',
        )
        assert.include(state.issues[0]?.body ?? '', '- [x] Highlight ^aaaa0001', 'the body is the task list')
        assert.include(state.issues[0]?.body ?? '', '<!-- notre-sync:', 'a create carries its idempotency marker')
        const again = yield* sync()
        assert.deepStrictEqual(
          again.passes.map(pass => [pass.plan.creates.length, pass.plan.updates.length]),
          [[0, 0]],
          'the second preview plans nothing: the tracker echo is the agreed base',
        )
      }),
    ),
  )

  it.effect('finds a lost create by its marker instead of creating a second issue', () =>
    withGithub(({ gh, write }) =>
      Effect.gen(function* () {
        const request = {
          op: 'create' as const,
          remoteId: null,
          idempotencyKey: 'outbox-1',
          patch: { kind: 'issue', title: 'Files and search', checklist: '- [ ] A ^aaaa0001', status: 'open' },
        }
        const first = yield* write(request)
        const second = yield* write(request)
        assert.strictEqual(second.remoteId, first.remoteId, 'the same marker is the same issue')
        assert.lengthOf((yield* gh.read).issues, 1, 'one issue, not two')
      }),
    ),
  )

  it.effect('updates an issue title and closes it through the same seam', () =>
    withGithub(({ gh, write }) =>
      Effect.gen(function* () {
        const created = yield* write({
          op: 'create',
          remoteId: null,
          idempotencyKey: 'outbox-2',
          patch: { kind: 'issue', title: 'Old', checklist: '', status: 'open' },
        })
        const updated = yield* write({ op: 'update', remoteId: created.remoteId, idempotencyKey: 'outbox-2', patch: { title: 'New' } })
        assert.strictEqual(updated.fields.title, 'New')
        const archived = yield* write({ op: 'archive', remoteId: created.remoteId, idempotencyKey: 'outbox-2', patch: {} })
        assert.strictEqual(archived.fields.status, 'done', 'archive closes the issue')
        const calls = (yield* gh.read).calls.map(call => call.slice(0, 2).join(' '))
        assert.include(calls, 'issue edit')
        assert.include(calls, 'issue close')
      }),
    ),
  )

  it.effect('creates a milestone for a phase and reuses it by title', () =>
    withGithub(({ gh, write }) =>
      Effect.gen(function* () {
        const request = {
          op: 'create' as const,
          remoteId: null,
          idempotencyKey: 'phase-1',
          patch: { kind: 'milestone', title: 'Web parity', checklist: '', status: 'open' },
        }
        const first = yield* write(request)
        assert.strictEqual(first.remoteId.startsWith('milestone:'), true)
        const second = yield* write(request)
        assert.strictEqual(second.remoteId, first.remoteId, 'the open milestone of that title is reused')
        assert.lengthOf((yield* gh.read).milestones, 1)
      }),
    ),
  )
})
