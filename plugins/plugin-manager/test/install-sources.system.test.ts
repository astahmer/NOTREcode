import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { registerPluginApiModules } from '@notrecode/runtime/plugin-api-registry'
import { Effect, FileSystem, Path, Schema } from 'effect'
import type { PlatformError } from 'effect'
import { pluginsInstall } from '../src/contracts.ts'
import { Sources } from '../src/sources.ts'
import { allowUnenforcedNetwork, session, writeGreeter } from './harness.ts'

/**
 * [plans/17-verification-debt.md](../../../../plans/17-verification-debt.md) P2 and P5: an installed plugin resolves the
 * package it depends on from its own root (`<home>/plugins/<id>/node_modules`), and the pack fetchers reach a git
 * subdirectory of a bare repository and a local npm tarball.
 *
 * Every home here is a temporary directory outside this package, unlike the other tests' `scratch`: nothing resolves
 * from the repository's `node_modules`, which is what makes the plugin root the only place left to find the package.
 * No registry is involved: `npm pack` packs a directory and a tarball alike.
 */

// The shims a host writes beside a plugin file, as `notre` and the local SDK register them (apps/cli/test/harness.ts
// does the same): without them a plugin home outside this package resolves no import at all.
registerPluginApiModules(() => import('@notrecode/runtime/plugin-api-modules').then(modules => modules.pluginApiModules))

const fixtures = (path: Path.Path) => path.join(import.meta.dirname, 'fixtures', 'private-dep')

const git = (cwd: string, ...args: ReadonlyArray<string>) =>
  Sources.runCommand({
    command: 'git',
    args: ['-c', 'user.name=notrecode', '-c', 'user.email=notrecode@example.invalid', '-c', 'commit.gpgsign=false', ...args],
    cwd,
    hint: 'git is required for this test',
  })

const invoke = <A, E>(use: (kernel: typeof Kernel.Service) => Effect.Effect<A, E>) => Effect.flatMap(Effect.service(Kernel), use)

const say = (operation: string, name: string) => invoke(kernel => kernel.invokeEncoded(operation, { name }))

/** A root on this machine, outside the package: `home` for a runtime, `sources` for what it installs. */
const outside = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-install-sources-' })
  const home = path.join(root, 'home')
  const sources = path.join(root, 'sources')
  yield* fs.makeDirectory(home, { recursive: true })
  yield* fs.makeDirectory(sources, { recursive: true })

  return { root, home, sources }
})

/** Every file under `root`, as relative POSIX paths: what a copy has to write. */
const filesUnder = (root: string, relative = ''): Effect.Effect<ReadonlyArray<string>, PlatformError.PlatformError, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const entries = yield* fs.readDirectoryEntries(path.join(root, relative))
    const nested = yield* Effect.forEach(
      entries,
      entry => {
        const child = relative === '' ? entry.name : `${relative}/${entry.name}`
        return entry.type === 'Directory' ? filesUnder(root, child) : Effect.succeed(entry.type === 'File' ? [child] : [])
      },
      { concurrency: 'unbounded' },
    )

    return nested.flat()
  })

/** Copies a fixture tree into place; a `.tmpl` suffix is dropped, since the fixture's code is data the test writes. */
const copyTree = (options: { readonly from: string; readonly to: string }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    for (const file of yield* filesUnder(options.from)) {
      const target = path.join(options.to, file.endsWith('.tmpl') ? file.slice(0, -'.tmpl'.length) : file)
      yield* fs.makeDirectory(path.dirname(target), { recursive: true })
      yield* fs.copyFile(path.join(options.from, file), target)
    }
  })

describe('plugin manager, install sources', () => {
  it.live(
    'a plugin installed from a local pack imports a private package placed at its own root, not at the installation root',
    () =>
      Effect.gen(function* () {
        const dirs = yield* outside
        yield* allowUnenforcedNetwork(dirs.home)
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const pack = path.join(dirs.sources, 'private-greeter-pack')
        yield* copyTree({ from: path.join(fixtures(path), 'plugin'), to: pack })
        // The plugin root a user's `npm install` fills: `<home>/plugins/private-greeter/node_modules`.
        yield* copyTree({
          from: path.join(fixtures(path), 'greeting'),
          to: path.join(dirs.home, 'plugins', 'private-greeter', 'node_modules', 'notrecode-private-greeting'),
        })

        const installed = yield* session({
          home: dirs.home,
          use: Effect.gen(function* () {
            const result = yield* invoke(kernel => kernel.invoke(pluginsInstall, { source: pack }))

            return { result, said: yield* say('private-greeter.greet', 'ada') }
          }),
        })
        assert.strictEqual(installed.said, 'howdy ada', 'the plugin served what the package it depends on exports')
        assert.strictEqual(installed.result.version, '3.1.0')
        assert.deepStrictEqual(installed.result.lock.source, { _tag: 'Local', path: pack })
        // The package was installed beside the plugin, and the plugin loaded: the installation root holds no node_modules.
        assert.isFalse(
          yield* fs.exists(path.join(dirs.home, 'node_modules')),
          'nothing in the installation root provides the package, so the plugin root is where it resolved',
        )
        // The copied content carries no dependency tree: the plugin resolves the one at its root.
        const content = (yield* fs.readDirectoryEntries(path.join(dirs.home, 'plugins', 'private-greeter'))).map(entry => entry.name)
        assert.includeMembers(content, ['node_modules', 'private-greeter.plugin.ts'])
        for (const each of content.filter(name => name.startsWith('sha256-'))) {
          assert.isFalse(
            yield* fs.exists(path.join(dirs.home, 'plugins', 'private-greeter', each, 'node_modules', 'notrecode-private-greeting')),
            'the content copy of the plugin has no dependency tree',
          )
        }
      }).pipe(Effect.provide(NodeServices.layer)),
    // Spawns no program, but boots a runtime that starts one isolated child for the plugin.
    30_000,
  )

  it.live(
    'a git URL with a subdirectory of a bare repository and a local npm tarball resolve their version and serve',
    () =>
      Effect.gen(function* () {
        const dirs = yield* outside
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        // One bare repository, cloned from a scratch working tree: no network and no hosting service.
        const working = path.join(dirs.sources, 'greeter-repo')
        yield* writeGreeter({ directory: path.join(working, 'packages', 'greeter'), version: '2.0.0', greeting: 'hi' })
        yield* git(working, 'init', '--quiet', '--initial-branch=main')
        yield* git(working, 'add', '.')
        yield* git(working, 'commit', '--quiet', '-m', 'v2')
        const commit = yield* git(working, 'rev-parse', 'HEAD')
        const bare = path.join(dirs.sources, 'greeter.git')
        yield* git(dirs.sources, 'clone', '--quiet', '--bare', working, bare)

        const gitHome = path.join(dirs.root, 'home-git')
        yield* allowUnenforcedNetwork(gitHome)
        const fromGit = yield* session({
          home: gitHome,
          use: Effect.gen(function* () {
            const result = yield* invoke(kernel => kernel.invoke(pluginsInstall, { source: `git+file://${bare}#main`, path: 'packages/greeter' }))

            return { result, said: yield* say('greet.say', 'ada') }
          }),
        })
        assert.strictEqual(fromGit.said, 'hi ada')
        assert.strictEqual(fromGit.result.version, '2.0.0')
        assert.deepStrictEqual(fromGit.result.lock.source, { _tag: 'Git', url: `file://${bare}`, ref: 'main', path: 'packages/greeter' })
        assert.deepStrictEqual(fromGit.result.lock.resolved, { commit })

        // A directory packed into a tarball: the same fetch path a published name takes, without a registry.
        const packageDirectory = path.join(dirs.sources, 'greeter-package')
        yield* writeGreeter({ directory: packageDirectory, version: '1.4.2' })
        yield* fs.writeFileString(
          path.join(packageDirectory, 'package.json'),
          JSON.stringify({ name: 'notrecode-greeter', version: '1.4.2', notrecode: { id: 'greeter', entry: 'src/greeter.ts' } }, null, 2),
        )
        const packed = yield* Sources.runCommand({
          command: 'npm',
          args: ['pack', packageDirectory, '--json', '--pack-destination', dirs.sources],
          cwd: dirs.sources,
          hint: 'npm is required for this test',
        })
        const [archive] = yield* Schema.decodeUnknownEffect(
          Schema.fromJsonString(Schema.Array(Schema.Struct({ filename: Schema.String, version: Schema.String }))),
        )(packed)
        assert.isDefined(archive, 'npm pack named the tarball')
        assert.strictEqual(archive?.version, '1.4.2')
        const tarball = path.join(dirs.sources, archive?.filename ?? '')

        const npmHome = path.join(dirs.root, 'home-npm')
        yield* allowUnenforcedNetwork(npmHome)
        const fromTarball = yield* session({
          home: npmHome,
          use: Effect.gen(function* () {
            const result = yield* invoke(kernel => kernel.invoke(pluginsInstall, { source: `npm:${tarball}` }))

            return { result, said: yield* say('greet.say', 'ada') }
          }),
        })
        assert.strictEqual(fromTarball.said, 'hello ada')
        assert.strictEqual(fromTarball.result.version, '1.4.2')
        assert.deepStrictEqual(fromTarball.result.lock.source, { _tag: 'Npm', spec: tarball })
        assert.deepStrictEqual(fromTarball.result.lock.resolved, { version: '1.4.2' })
      }).pipe(Effect.provide(NodeServices.layer)),
    // Spawns git five times and npm twice, and boots three runtimes.
    60_000,
  )

  it.live(
    'reading an npm package runs none of its scripts: nobody has agreed to the plugin yet',
    () =>
      Effect.gen(function* () {
        const dirs = yield* outside
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const directory = path.join(dirs.sources, 'scripted')
        const ran = path.join(dirs.root, 'ran')
        yield* fs.makeDirectory(directory)
        yield* fs.writeFileString(
          path.join(directory, 'package.json'),
          JSON.stringify({ name: 'scripted', version: '1.0.0', scripts: { prepack: `echo ran > ${JSON.stringify(ran)}` } }),
        )

        const fetched = yield* Sources.fetchSource({ source: { _tag: 'Npm', spec: directory }, stage: dirs.home })

        assert.deepStrictEqual(fetched.resolved, { version: '1.0.0' })
        assert.isFalse(yield* fs.exists(ran))
      }).pipe(Effect.provide(NodeServices.layer)),
    // Spawns npm once.
    30_000,
  )
})
