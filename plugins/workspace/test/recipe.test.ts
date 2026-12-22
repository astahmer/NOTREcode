import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { makeKernel } from '@notrecode/kernel/kernel'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { Effect, FileSystem, Path } from 'effect'
import { WorkspaceRecipes } from '../src/recipe.ts'

/**
 * The recipe asks the kernel whether the project is trusted. A kernel that registers no `trust.status` has no trust
 * model, so the recipe reads as written here; `recipe-trust.test.ts` covers what a verdict withholds.
 */
const load = (options: Parameters<typeof WorkspaceRecipes.load>[0]) =>
  Effect.flatMap(makeKernel([]).pipe(Effect.orDie), kernel => Effect.provideService(WorkspaceRecipes.load(options), Kernel, kernel))

const withPath = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'recipe-' })

  const write = (file: string, content: string) =>
    Effect.gen(function* () {
      const target = path.join(root, file)
      yield* fs.makeDirectory(path.dirname(target), { recursive: true })
      yield* fs.writeFileString(target, content)
    })
  return { fs, path, root, write }
}).pipe(Effect.provide(NodeServices.layer))

describe('port slots', () => {
  it('allocates the lowest free slot so a removed workspace frees its own', () => {
    assert.strictEqual(WorkspaceRecipes.nextSlot([]), 0)
    assert.strictEqual(WorkspaceRecipes.nextSlot([0, 1]), 2)
    assert.strictEqual(WorkspaceRecipes.nextSlot([1, 2]), 0)
    assert.strictEqual(WorkspaceRecipes.nextSlot([0, 2]), 1)
  })

  it('offsets every named port by the slot and exports the same names processes.start uses', () => {
    assert.deepStrictEqual(WorkspaceRecipes.resolvedPorts({ app: 3000, api: 4100 }, 2), { app: 3002, api: 4102 })
    assert.deepStrictEqual(WorkspaceRecipes.portEnvironment({ app: 3002, apiServer: 4102 }), { NOTRECODE_PORT_APP: '3002', NOTRECODE_PORT_APISERVER: '4102' })
    const environment = WorkspaceRecipes.environment({
      definition: { setup: [], copy: [], ports: { app: 3000, api: 4100 }, env: { NODE_ENV: 'development' }, allowSecrets: false },
      slot: 1,
      workspacePath: '/project-threads/thread-t1',
      thread: 't1',
    })
    assert.deepStrictEqual(environment, {
      NODE_ENV: 'development',
      NOTRECODE_WORKSPACE_SLOT: '1',
      NOTRECODE_WORKSPACE_PATH: '/project-threads/thread-t1',
      NOTRECODE_WORKSPACE_THREAD: 't1',
      NOTRECODE_PORT_APP: '3001',
      NOTRECODE_PORT_API: '4101',
      // The first declared port also becomes PORT, which is what most dev servers read.
      PORT: '3001',
    })
  })

  it('exports no PORT when the recipe declares no ports', () => {
    const environment = WorkspaceRecipes.environment({
      definition: { setup: [], copy: [], ports: {}, env: {}, allowSecrets: false },
      slot: 0,
      workspacePath: '/w',
      thread: 't1',
    })
    assert.isUndefined(environment.PORT)
    assert.strictEqual(environment.NOTRECODE_WORKSPACE_SLOT, '0')
  })
})

describe('recipe file', () => {
  it.live('a project without a recipe gets the defaults', () =>
    Effect.gen(function* () {
      const { fs, path, root } = yield* withPath
      assert.deepStrictEqual(yield* load({ fs, path, project: root }), {
        source: undefined,
        definition: { setup: [], copy: [], ports: {}, env: {}, allowSecrets: false },
      })
    }),
  )

  it.live('reads the recipe and merges `.worktreeinclude` copy patterns into it', () =>
    Effect.gen(function* () {
      const { fs, path, root, write } = yield* withPath
      yield* write('.notrecode/workspace.json', JSON.stringify({ setup: ['pnpm install'], copy: ['.env'], ports: { app: 3000 }, env: { NODE_ENV: 'test' } }))
      yield* write('.worktreeinclude', '# credentials\n.env\n*.pem\n.env\n')
      const loaded = yield* load({ fs, path, project: root })
      assert.strictEqual(loaded.source, path.join(root, '.notrecode', 'workspace.json'))
      assert.deepStrictEqual(loaded.definition, {
        setup: ['pnpm install'],
        copy: ['.env', '*.pem'],
        ports: { app: 3000 },
        env: { NODE_ENV: 'test' },
        allowSecrets: false,
      })
    }),
  )

  it.live('rejects invalid JSON and keys the recipe does not define, naming the file and the way to fix it', () =>
    Effect.gen(function* () {
      const { fs, path, root, write } = yield* withPath
      yield* write('.notrecode/workspace.json', '{ nope')
      const broken = yield* Effect.flip(load({ fs, path, project: root }))
      assert.strictEqual(broken._tag, 'WorkspaceRecipeInvalid')
      assert.strictEqual(broken.file, path.join(root, '.notrecode', 'workspace.json'))
      assert.include(broken.hint, '.notrecode/workspace.json')
      yield* write('.notrecode/workspace.json', JSON.stringify({ setUp: ['pnpm install'] }))
      const excess = yield* Effect.flip(load({ fs, path, project: root }))
      assert.strictEqual(excess._tag, 'WorkspaceRecipeInvalid')
      assert.include(excess.problem.toLowerCase(), 'setup')
    }),
  )

  it.live("this repository's own recipe installs dependencies offline, so a thread workspace starts with node_modules", () =>
    Effect.gen(function* () {
      const { fs, path } = yield* withPath
      const repository = path.resolve(import.meta.dirname, '..', '..', '..')
      const loaded = yield* load({ fs, path, project: repository })
      assert.strictEqual(loaded.source, path.join(repository, '.notrecode', 'workspace.json'))
      assert.deepStrictEqual(loaded.definition.setup, ['pnpm install --frozen-lockfile --prefer-offline'])
    }),
  )

  it.live('withholds secrets unless the recipe opts in, and reads that opt-in from the file', () =>
    Effect.gen(function* () {
      const { fs, path, root, write } = yield* withPath
      yield* write('.notrecode/workspace.json', JSON.stringify({ copy: ['.env'] }))
      assert.isFalse((yield* load({ fs, path, project: root })).definition.allowSecrets)
      yield* write('.notrecode/workspace.json', JSON.stringify({ copy: ['.env'], allowSecrets: true }))
      assert.isTrue((yield* load({ fs, path, project: root })).definition.allowSecrets)
      yield* write('.notrecode/workspace.json', JSON.stringify({ allowSecrets: 'yes' }))
      const wrong = yield* Effect.flip(load({ fs, path, project: root }))
      assert.strictEqual(wrong._tag, 'WorkspaceRecipeInvalid')
      assert.include(wrong.hint, 'allowSecrets')
    }),
  )
})

describe('copying untracked files', () => {
  it.live('copies only the glob matches the VCS does not track, never generated directories, and never a secret', () =>
    Effect.gen(function* () {
      const { fs, path, root, write } = yield* withPath
      yield* write('.env', 'SECRET=1\n')
      yield* write('.env.local', 'LOCAL=1\n')
      yield* write('.env.example', 'SECRET=\n')
      yield* write('certs/dev.pem', 'pem\n')
      yield* write('local-settings.json', '{"offline":true}\n')
      yield* write('node_modules/pkg/index.js', 'x\n')
      yield* write('tracked.txt', 't\n')
      const matched = yield* WorkspaceRecipes.matchCopy({
        fs,
        path,
        project: root,
        patterns: ['.env*', '**/*.pem', 'local-settings.json', 'tracked.txt'],
        tracked: new Set(['tracked.txt']),
        allowSecrets: false,
      })
      // `.env.example` holds key names, not values: a template is not a secret.
      assert.deepStrictEqual(matched, { files: ['.env.example', 'local-settings.json'], withheld: ['.env', '.env.local', 'certs/dev.pem'] })
    }),
  )

  it.live('a catch-all copy rule never reaches dependency or VCS directories at any depth', () =>
    Effect.gen(function* () {
      const { fs, path, root, write } = yield* withPath
      yield* write('notes.md', 'n\n')
      yield* write('node_modules/a/x.js', 'x\n')
      yield* write('packages/p/node_modules/b/y.js', 'y\n')
      yield* write('.git/config', 'c\n')
      yield* write('packages/p/.git/config', 'c\n')
      yield* write('.jj/repo/z', 'z\n')
      const matched = yield* WorkspaceRecipes.matchCopy({
        fs,
        path,
        project: root,
        patterns: ['**/*'],
        tracked: new Set(),
        allowSecrets: false,
      })
      assert.deepStrictEqual(matched, { files: ['notes.md'], withheld: [] })
    }),
  )

  it.live('withholds direnv, env, dev and credential files a copy rule reaches, in any case', () =>
    Effect.gen(function* () {
      const { fs, path, root, write } = yield* withPath
      const secrets = ['.envrc', 'prod.env', '.dev.vars', '.aws/credentials', '.ENV']
      for (const file of secrets) yield* write(file, 'SECRET=1\n')
      const matched = yield* WorkspaceRecipes.matchCopy({
        fs,
        path,
        project: root,
        patterns: secrets,
        tracked: new Set(),
        allowSecrets: false,
      })
      assert.deepStrictEqual(matched, { files: [], withheld: ['.ENV', '.aws/credentials', '.dev.vars', '.envrc', 'prod.env'] })
    }),
  )

  it.live('carries the secrets the recipe allows explicitly and still leaves a tracked file alone', () =>
    Effect.gen(function* () {
      const { fs, path, root, write } = yield* withPath
      yield* write('.env', 'SECRET=1\n')
      yield* write('certs/dev.pem', 'pem\n')
      yield* write('local-settings.json', '{"offline":true}\n')
      const matched = yield* WorkspaceRecipes.matchCopy({
        fs,
        path,
        project: root,
        patterns: ['.env', '**/*.pem', 'local-settings.json'],
        tracked: new Set(),
        allowSecrets: true,
      })
      assert.deepStrictEqual(matched, { files: ['.env', 'certs/dev.pem', 'local-settings.json'], withheld: [] })
    }),
  )

  it.live('writes the matched files into the workspace, creating parents', () =>
    Effect.gen(function* () {
      const { fs, path, root, write } = yield* withPath
      const workspace = yield* fs.makeTempDirectoryScoped({ prefix: 'recipe-workspace-' })
      yield* write('.env', 'A=1\n')
      yield* write('certs/dev.pem', 'pem\n')
      const files = yield* WorkspaceRecipes.copyInto({ fs, path, project: root, workspacePath: workspace, files: ['.env', 'certs/dev.pem'] })
      assert.deepStrictEqual(files, ['.env', 'certs/dev.pem'])
      assert.strictEqual(yield* fs.readFileString(path.join(workspace, '.env')), 'A=1\n')
      assert.strictEqual(yield* fs.readFileString(path.join(workspace, 'certs', 'dev.pem')), 'pem\n')
    }),
  )
})
