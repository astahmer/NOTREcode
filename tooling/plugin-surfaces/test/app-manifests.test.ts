import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Exit, FileSystem, Path } from 'effect'
import { readDistribution } from '../../composition/distribution.ts'
import { renderPluginSurfaces } from '../generate.ts'

/**
 * A host app that draws the commands of its own surface declares them in its `package.json` manifest: `apps/tui` ships
 * `notre tui`, the command that shows its screens. A distribution names those host apps under `apps`, and only a named
 * one is read — an app is not a plugin, and it may add `cli` rows only: everything else a plugin's manifest can say
 * belongs to a plugin.
 */

/** A command module as a package ships it: the syntax its own Schema produces. */
const commandModule = `const command = { syntax: () => ({ args: { type: 'object', properties: {}, required: [] }, flags: { help: { type: 'null' } } }) }\nexport default command\n`

const cliRow = (path: string, module: string) => ({
  path: [path],
  summary: `Run ${path}.`,
  module,
  operations: [`${path}.run`],
  json: 'null',
})

/** One package under `plugins/` or `apps/`: a manifest with its command module, and the export the row names. */
const writePackage = (
  root: string,
  group: 'plugins' | 'apps',
  directory: string,
  options: {
    readonly path: string
    /** A field written beside `cli`, for the tests that prove an app may not add one. */
    readonly extra?: { readonly cli?: ReadonlyArray<unknown>; readonly tui?: ReadonlyArray<unknown> }
  },
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path_ = yield* Path.Path
    const folder = path_.join(root, group, directory)
    yield* fs.makeDirectory(path_.join(folder, 'src', 'cli'), { recursive: true })
    yield* fs.writeFileString(path_.join(folder, 'src', 'cli', `${options.path}.ts`), commandModule)
    const manifest = {
      name: `@notrecode/${directory}`,
      exports: { [`./cli/${options.path}`]: `./src/cli/${options.path}.ts` },
      notrecode: { id: directory, cli: [cliRow(options.path, `./cli/${options.path}`)], ...options.extra },
    }
    yield* fs.writeFileString(path_.join(folder, 'package.json'), JSON.stringify(manifest))
  })

/**
 * A plugin and two apps: `tui` (named by the distribution) and `web` (not named). Each declares the same `./cli/run`
 * shape, so what the tables hold is decided by the `apps` list alone.
 */
const fixture = (apps: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const root = yield* fs.makeTempDirectoryScoped()
    yield* writePackage(root, 'plugins', 'a', { path: 'hello' })
    yield* writePackage(root, 'apps', 'tui', { path: 'tui' })
    yield* writePackage(root, 'apps', 'web', { path: 'web' })
    yield* fs.makeDirectory(path.join(root, 'packages', 'runtime', 'profiles'), { recursive: true })
    yield* fs.writeFileString(
      path.join(root, 'packages', 'runtime', 'distribution.json'),
      JSON.stringify({
        format: 'notrecode.distribution',
        version: 1,
        packages: ['@notrecode/a'],
        apps,
        profiles: { default: 'profiles/fixture.json' },
      }),
    )
    yield* fs.writeFileString(
      path.join(root, 'packages', 'runtime', 'profiles', 'fixture.json'),
      JSON.stringify({ format: 'notrecode.profile', version: 1, name: 'fixture', config: {} }),
    )

    return root
  })

const surfacesOf = (root: string) =>
  Effect.gen(function* () {
    const distribution = yield* readDistribution({ root })
    const [index, , loaders] = yield* renderPluginSurfaces({ root, distribution })

    return { index, loaders }
  })

describe('a host app’s manifest adds cli rows, and only for an app the distribution names', () => {
  it.effect('reads the rows of an app named under `apps`, beside the plugins the build ships', () =>
    Effect.gen(function* () {
      const root = yield* fixture(['@notrecode/tui'])
      const { index, loaders } = yield* surfacesOf(root)
      const distribution = yield* readDistribution({ root })

      assert.deepStrictEqual([...distribution.apps], ['@notrecode/tui'], 'the apps list is the distribution page')
      assert.include(index, '"plugin":"tui"', 'the app’s command is a row')
      assert.include(loaders, "['tui', () => import('@notrecode/tui/cli/tui')", 'and its module a lazy loader')
      assert.notInclude(loaders, '@notrecode/web', 'an app the distribution does not name has no row')
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('reads no row of an app the distribution does not name, even though it declares a manifest', () =>
    Effect.gen(function* () {
      const root = yield* fixture([])
      const { index, loaders } = yield* surfacesOf(root)

      assert.include(index, '"plugin":"a"', 'the plugin the distribution ships is still a row')
      assert.notInclude(index, '"tui"', 'an app outside the `apps` list contributes nothing')
      assert.notInclude(index, '"web"')
      assert.notInclude(loaders, '@notrecode/tui', 'and no loader that would import it')
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('refuses a route an app and a plugin both declare', () =>
    Effect.gen(function* () {
      const root = yield* fixture(['@notrecode/tui'])
      // The same route twice: `notre tui` from the plugin and from the app.
      yield* writePackage(root, 'plugins', 'a', { path: 'hello', extra: { cli: [cliRow('tui', './cli/hello')] } })

      const failed = yield* Effect.exit(surfacesOf(root))
      assert.isTrue(Exit.isFailure(failed), 'two packages declaring notre tui is refused')
      assert.include(Exit.isFailure(failed) ? String(failed.cause) : '', 'More than one plugin declares notre tui')
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('refuses any surface field but `cli` in an app’s manifest, naming the file', () =>
    Effect.gen(function* () {
      const root = yield* fixture(['@notrecode/tui'])
      // A screen is a surface a plugin may add; an app draws screens, it does not declare them.
      yield* writePackage(root, 'apps', 'tui', { path: 'tui', extra: { tui: [] } })

      const failed = yield* Effect.exit(surfacesOf(root))
      assert.isTrue(Exit.isFailure(failed), 'a screen row on an app is refused')
      assert.include(Exit.isFailure(failed) ? String(failed.cause) : '', 'apps/tui/package.json')
      assert.include(Exit.isFailure(failed) ? String(failed.cause) : '', 'tui')
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})
