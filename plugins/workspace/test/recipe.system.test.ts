import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { workspacesCreate, workspacesGet, workspacesList, workspacesRecipe, workspacesRemove } from '../src/contracts.ts'
import { initGitRepo, initRepo, services, workspaceKernel } from './harness.ts'

const recipeFile = '.notrecode/workspace.json'
const ignoreEnv = '.env\n'

/** The marker a bounded command output leads with once it printed more than its bound: a truncated list must not read as "untracked". */
const listingMarker = '… ('

/** 300 tracked paths of ~240 bytes each, so a tracked-file listing prints past the default 64 KiB command bound. */
const longTrackedPaths = Array.from({ length: 300 }, (_, index) => `z-${String(index).padStart(3, '0')}-${'x'.repeat(230)}.txt`)

/** A project with a recipe, an ignored `.env` and whatever extra files a test needs. */
interface TestRecipe {
  readonly setup?: ReadonlyArray<string>
  readonly copy?: ReadonlyArray<string>
  readonly ports?: Readonly<Record<string, number>>
  readonly env?: Readonly<Record<string, string>>
  readonly allowSecrets?: boolean
}

const recipeRepo = (recipe: string | TestRecipe, extra: Readonly<Record<string, string>> = {}) =>
  Effect.gen(function* () {
    const { root, jj } = yield* initRepo
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const write = (file: string, content: string) =>
      Effect.gen(function* () {
        const target = path.join(root, file)
        yield* fs.makeDirectory(path.dirname(target), { recursive: true })
        yield* fs.writeFileString(target, content)
      })
    yield* write('.gitignore', ignoreEnv)
    yield* write('.env', 'DATABASE_URL=postgres://local\n')
    yield* write(recipeFile, typeof recipe === 'string' ? recipe : JSON.stringify(recipe))
    yield* Effect.forEach(Object.entries(extra), ([file, content]) => write(file, content), { discard: true })

    return { root, jj, fs, path }
  })

/**
 * A project whose tracked-file listing `jj` prints past the default command bound, with a tracked `README.md` the recipe
 * names in `copy` and edits in a fresh change: the README is the path a truncated listing would call untracked.
 */
const largeListingRepo = Effect.gen(function* () {
  const { root, jj, fs, path } = yield* recipeRepo({ setup: [], copy: ['README.md'] }, Object.fromEntries(longTrackedPaths.map(file => [file, `${file}\n`])))
  // Everything above landed in the empty change `initRepo` left: move `main` onto it, then edit the tracked README in a
  // fresh change, so the project root holds an untracked candidate and a tracked one the copy rule matches.
  yield* jj.text(['describe', '-m', 'large listing fixture'], { cwd: root })
  yield* jj.text(['bookmark', 'set', 'main', '-r', '@'], { cwd: root })
  yield* jj.text(['new'], { cwd: root })
  yield* fs.writeFileString(path.join(root, 'README.md'), 'edited in the project\n')

  return { root, jj, fs, path }
})

/** The same listing in a plain git project: `git ls-files` prints past the same bound. */
const largeListingGitRepo = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-git-large-listing-' })
  // A thread workspace defaults to the sibling `<root>-threads`, which the scoped temporary directory does not cover.
  yield* Effect.addFinalizer(() => fs.remove(`${root}-threads`, { recursive: true, force: true }).pipe(Effect.ignore))
  const { git } = yield* initGitRepo(root)
  yield* Effect.forEach(longTrackedPaths, file => fs.writeFileString(path.join(root, file), `${file}\n`), { concurrency: 8, discard: true })
  yield* fs.makeDirectory(path.join(root, '.notrecode'), { recursive: true })
  yield* fs.writeFileString(path.join(root, recipeFile), JSON.stringify({ setup: [], copy: ['README.md'] }))
  yield* git.text(['add', '-A'], { cwd: root })
  yield* git.text(['-c', 'commit.gpgsign=false', 'commit', '--no-verify', '-m', 'large listing fixture'], { cwd: root })
  yield* fs.writeFileString(path.join(root, 'README.md'), 'edited in the project\n')

  return { root, git, fs, path }
})

/**
 * These run real `jj` and real setup commands in a temporary repository: the claim is that a new workspace is actually
 * provisioned (files copied, environment exported, commands run) and that a failure leaves nothing behind.
 */
describe.concurrent('workspace recipes', () => {
  it.live(
    'create copies the untracked files, exports the port slot to setup, and a second workspace gets the next slot',
    () =>
      Effect.gen(function* () {
        const { root, fs, path } = yield* recipeRepo({
          setup: [
            'printf "%s" "$NOTRECODE_PORT_APP" > setup-port.txt',
            'printf "%s" "$NOTRECODE_WORKSPACE_SLOT" > setup-slot.txt',
            'printf "%s" "$PORT" > setup-port-env.txt',
          ],
          copy: ['.env'],
          ports: { app: 3000, api: 4100 },
          allowSecrets: true,
        })
        const kernel = yield* workspaceKernel()
        const first = yield* kernel.invoke(workspacesCreate, { thread: 't1', project: root })
        assert.isTrue(yield* fs.exists(path.join(first.path, '.env')))
        assert.strictEqual(yield* fs.readFileString(path.join(first.path, '.env')), 'DATABASE_URL=postgres://local\n')
        assert.strictEqual(yield* fs.readFileString(path.join(first.path, 'setup-port.txt')), '3000')
        assert.strictEqual(yield* fs.readFileString(path.join(first.path, 'setup-slot.txt')), '0')
        assert.strictEqual(yield* fs.readFileString(path.join(first.path, 'setup-port-env.txt')), '3000')

        const recipe = yield* kernel.invoke(workspacesRecipe, { thread: 't1' })
        assert.strictEqual(recipe.applied, true)
        assert.strictEqual(recipe.workspace, first.path)
        assert.strictEqual(recipe.slot, 0)
        assert.strictEqual(recipe.source, path.join(root, recipeFile))
        assert.deepStrictEqual(recipe.ports, { app: 3000, api: 4100 })
        assert.deepStrictEqual(recipe.files, ['.env'])
        assert.deepStrictEqual(recipe.withheld, [])
        assert.deepStrictEqual(recipe.copy, ['.env'])
        assert.strictEqual(recipe.environment.NOTRECODE_PORT_APP, '3000')
        assert.strictEqual(recipe.environment.NOTRECODE_PORT_API, '4100')
        assert.strictEqual(recipe.environment.PORT, '3000')
        assert.strictEqual(recipe.environment.NOTRECODE_WORKSPACE_SLOT, '0')
        assert.strictEqual(recipe.environment.NOTRECODE_WORKSPACE_PATH, first.path)

        const second = yield* kernel.invoke(workspacesCreate, { thread: 't2', project: root })
        assert.strictEqual(yield* fs.readFileString(path.join(second.path, 'setup-port.txt')), '3001')
        assert.strictEqual(yield* fs.readFileString(path.join(second.path, 'setup-slot.txt')), '1')
        assert.deepStrictEqual((yield* kernel.invoke(workspacesRecipe, { thread: 't2' })).ports, { app: 3001, api: 4101 })
      }).pipe(Effect.provide(services)),
    30_000,
  )

  it.live(
    'workspaces created at once in one project each get their own slot',
    () =>
      Effect.gen(function* () {
        const { root } = yield* recipeRepo({ setup: [], ports: { app: 3000 } })
        const kernel = yield* workspaceKernel()
        const threads = ['t-a', 't-b', 't-c']
        yield* Effect.forEach(threads, thread => kernel.invoke(workspacesCreate, { thread, project: root }), { concurrency: 'unbounded', discard: true })
        const slots = yield* Effect.forEach(threads, thread => Effect.map(kernel.invoke(workspacesRecipe, { thread }), recipe => recipe.slot))
        assert.deepStrictEqual(
          slots.toSorted((left, right) => left - right),
          [0, 1, 2],
        )
      }).pipe(Effect.provide(services)),
    30_000,
  )

  it.live(
    'a new workspace carries only the ignored files the recipe selects, and never `.env` or a key file',
    () =>
      Effect.gen(function* () {
        const { root, fs, path } = yield* recipeRepo(
          { setup: [], copy: ['.env', '.env.local', 'certs/*.pem', 'local-settings.json'] },
          {
            '.gitignore': '.env\n.env.local\ncerts/*.pem\nlocal-settings.json\n',
            '.env.local': 'LOCAL=1\n',
            'local-settings.json': '{"offline":true}\n',
            'certs/server.pem': 'pem\n',
          },
        )
        const kernel = yield* workspaceKernel()
        const created = yield* kernel.invoke(workspacesCreate, { thread: 't7', project: root })
        // The selected ignored file arrives; the secret-shaped matches stay behind, and the record says so.
        assert.isTrue(yield* fs.exists(path.join(created.path, 'local-settings.json')))
        assert.isFalse(yield* fs.exists(path.join(created.path, '.env')), 'a `.env` never rides into a workspace by default')
        assert.isFalse(yield* fs.exists(path.join(created.path, '.env.local')))
        assert.isFalse(yield* fs.exists(path.join(created.path, 'certs', 'server.pem')))
        const view = yield* kernel.invoke(workspacesRecipe, { thread: 't7' })
        assert.deepStrictEqual(view.files, ['local-settings.json'])
        assert.deepStrictEqual(view.withheld, ['.env', '.env.local', 'certs/server.pem'])
        assert.isFalse(view.allowSecrets)

        // The explicit opt-in is the only way past the deny-list, and it changes nothing else.
        yield* fs.writeFileString(
          path.join(root, recipeFile),
          JSON.stringify({ setup: [], copy: ['.env', '.env.local', 'certs/*.pem', 'local-settings.json'], allowSecrets: true }),
        )
        const opted = yield* kernel.invoke(workspacesCreate, { thread: 't8', project: root })
        assert.strictEqual(yield* fs.readFileString(path.join(opted.path, '.env')), 'DATABASE_URL=postgres://local\n')
        assert.isTrue(yield* fs.exists(path.join(opted.path, 'certs', 'server.pem')))
        const allowed = yield* kernel.invoke(workspacesRecipe, { thread: 't8' })
        assert.deepStrictEqual(allowed.withheld, [])
        assert.isTrue(allowed.allowSecrets)
      }).pipe(Effect.provide(services)),
    30_000,
  )

  it.live(
    'a failing setup command discards the workspace, its folder and its record',
    () =>
      Effect.gen(function* () {
        const { root, jj, fs, path } = yield* recipeRepo({ setup: ['echo failing >&2; exit 3'], copy: ['.env'], ports: { app: 3000 }, allowSecrets: true })
        const kernel = yield* workspaceKernel()
        const failed = yield* Effect.flip(kernel.invoke(workspacesCreate, { thread: 'bad', project: root }))
        assert.strictEqual(failed._tag, 'WorkspaceSetupFailed')
        if (failed._tag !== 'WorkspaceSetupFailed') return
        assert.strictEqual(failed.exitCode, 3)
        assert.include(failed.output, 'failing')
        assert.strictEqual(failed.thread, 'bad')
        assert.deepStrictEqual(yield* kernel.invoke(workspacesList, {}), [])
        assert.strictEqual((yield* Effect.flip(kernel.invoke(workspacesGet, { thread: 'bad' })))._tag, 'WorkspaceNotFound')
        assert.isFalse(yield* fs.exists(path.join(path.dirname(root), `${path.basename(root)}-threads`, 'thread-bad')))
        assert.notInclude(yield* jj.text(['workspace', 'list'], { cwd: root }), 'thread-bad')
      }).pipe(Effect.provide(services)),
    30_000,
  )

  it.live(
    'preview reports what create would do; a broken recipe fails before JJ runs; removal frees the slot',
    () =>
      Effect.gen(function* () {
        const { root, fs, path } = yield* recipeRepo(
          { setup: [], copy: ['.env'], ports: { app: 3000 }, allowSecrets: true },
          { '.gitignore': '.env\n*.pem\n', '.worktreeinclude': '# extra\n**/*.pem\n', 'certs/local.pem': 'pem\n' },
        )
        const kernel = yield* workspaceKernel()

        const preview = yield* kernel.invoke(workspacesRecipe, { thread: 't9', project: root })
        assert.strictEqual(preview.applied, false)
        assert.isNull(preview.workspace)
        assert.strictEqual(preview.slot, 0)
        assert.deepStrictEqual(preview.ports, { app: 3000 })
        assert.deepStrictEqual(preview.files, ['.env', 'certs/local.pem'])
        assert.deepStrictEqual(preview.copy, ['.env', '**/*.pem'])

        yield* fs.writeFileString(path.join(root, recipeFile), '{ broken')
        assert.strictEqual((yield* Effect.flip(kernel.invoke(workspacesCreate, { thread: 'bad', project: root })))._tag, 'WorkspaceRecipeInvalid')
        assert.isFalse(yield* fs.exists(path.join(path.dirname(root), `${path.basename(root)}-threads`, 'thread-bad')))
        assert.deepStrictEqual(yield* kernel.invoke(workspacesList, {}), [])

        yield* fs.writeFileString(path.join(root, recipeFile), JSON.stringify({ setup: [], copy: ['.env'], ports: { app: 3000 }, allowSecrets: true }))
        const created = yield* kernel.invoke(workspacesCreate, { thread: 't9', project: root })
        assert.isTrue(yield* fs.exists(path.join(created.path, 'certs/local.pem')))
        assert.deepStrictEqual((yield* kernel.invoke(workspacesRecipe, { thread: 't9' })).files, ['.env', 'certs/local.pem'])

        yield* kernel.invoke(workspacesRemove, { thread: 't9', confirm: true, force: true })
        const again = yield* kernel.invoke(workspacesCreate, { thread: 't10', project: root })
        assert.deepStrictEqual((yield* kernel.invoke(workspacesRecipe, { thread: 't10' })).slot, 0)
        assert.isTrue(yield* fs.exists(path.join(again.path, '.env')))
      }).pipe(Effect.provide(services)),
    30_000,
  )

  it.live(
    'creates a workspace when the tracked-file listing prints past 64 KiB, without copying over a tracked path',
    () =>
      Effect.gen(function* () {
        const { root, jj, fs, path } = yield* largeListingRepo
        // The default command bound cuts this listing short: the recipe must read it with a larger bound, and the tracked
        // README it names in `copy` must still read as tracked.
        const listing = yield* jj.files('@', { cwd: root })
        assert.isTrue(listing[0]?.startsWith(listingMarker) === true, 'expected `jj file list` to print past the default 64 KiB bound')

        const kernel = yield* workspaceKernel()
        const preview = yield* kernel.invoke(workspacesRecipe, { thread: 'large', project: root })
        assert.deepStrictEqual(preview.files, [])

        const created = yield* kernel.invoke(workspacesCreate, { thread: 'large', project: root })
        assert.strictEqual(yield* fs.readFileString(path.join(created.path, 'README.md')), 'base\n')
        assert.strictEqual(yield* fs.readFileString(path.join(root, 'README.md')), 'edited in the project\n')
      }).pipe(Effect.provide(services)),
    60_000,
  )

  it.live(
    'creates a workspace when `git ls-files` prints past 64 KiB, without copying over a tracked path',
    () =>
      Effect.gen(function* () {
        const { root, git, fs, path } = yield* largeListingGitRepo
        const listing = yield* git.text(['ls-files'], { cwd: root })
        assert.isTrue(listing.split('\n')[0]?.startsWith(listingMarker) === true, 'expected `git ls-files` to print past the default 64 KiB bound')

        const kernel = yield* workspaceKernel()
        const preview = yield* kernel.invoke(workspacesRecipe, { thread: 'largegit', project: root })
        assert.deepStrictEqual(preview.files, [])

        const created = yield* kernel.invoke(workspacesCreate, { thread: 'largegit', project: root })
        assert.notStrictEqual(yield* fs.readFileString(path.join(created.path, 'README.md')), 'edited in the project\n')
        assert.strictEqual(yield* fs.readFileString(path.join(root, 'README.md')), 'edited in the project\n')
      }).pipe(Effect.provide(services)),
    60_000,
  )
})
