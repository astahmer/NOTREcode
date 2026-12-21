import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { readDistribution } from '../distribution.ts'
import { CompositionImports } from '../imports.ts'
import { CompositionWorkspace } from '../workspace.ts'

/** One package manifest of the workspace, as this check needs it: the name its imports and declarations are written with. */
const WorkspaceManifest = Schema.fromJsonString(Schema.Struct({ name: Schema.String }))

/**
 * Every package the workspace holds — `apps/*`, `packages/*` and `plugins/*` — by manifest name. A distribution names its
 * core from this set, and a library of it (`@notrecode/cli-plugin`) is as legitimate a core entry as a plugin.
 */
const workspacePackageNames = (root: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const names: Array<string> = []
    for (const group of ['apps', 'packages', 'plugins']) {
      for (const directory of yield* fs.readDirectory(path.join(root, group))) {
        const file = path.join(root, group, directory, 'package.json')
        if (!(yield* fs.exists(file))) continue
        names.push((yield* fs.readFileString(file).pipe(Effect.flatMap(Schema.decodeUnknownEffect(WorkspaceManifest)))).name)
      }
    }

    return new Set(names)
  })

describe('the plugin set the CLI core names by hand', () => {
  // reason: reads every workspace manifest (apps, packages, plugins) and the distribution once
  it.effect(
    'the distribution declares the core packages, each one a package this workspace holds',
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path
        const root = path.resolve(yield* path.fromFileUrl(new URL('../../../', import.meta.url)))
        const context = yield* CompositionWorkspace.context(root)
        const distribution = yield* readDistribution({ root })
        // The core: the plugin packages the `notre` core still names itself (`packages/runtime/profiles/core.json`). It is
        // required and non-empty, each name is a package this workspace holds, and a plugin among them is one the release
        // ships — otherwise the client would name a package the distribution does not install.
        const workspace = yield* workspacePackageNames(root)
        const plugins = new Set(context.plugins.map(plugin => plugin.name))
        assert.isNotEmpty(distribution.core, 'a release that names no core ships a client whose own boot cannot run')
        assert.strictEqual(new Set(distribution.core).size, distribution.core.length, 'a core package appears once')
        assert.deepStrictEqual(
          distribution.core.filter(name => !workspace.has(name)),
          [],
          'the core names packages this workspace holds',
        )
        assert.deepStrictEqual(
          distribution.core.filter(name => plugins.has(name) && !distribution.packages.has(name)),
          [],
          'a plugin the core names is one the distribution ships',
        )
      }).pipe(Effect.provide(NodeServices.layer)),
    30_000,
  )

  // reason: reads and parses every CLI source once more (124 files) and reads the distribution's core
  it.effect(
    'the CLI reaches a plugin through a generated table, or from a package the distribution calls core',
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path
        const root = path.resolve(yield* path.fromFileUrl(new URL('../../../', import.meta.url)))
        const context = yield* CompositionWorkspace.context(root)
        const files = yield* CompositionWorkspace.sources(root)
        const distribution = yield* readDistribution({ root })
        // A `*.gen.ts` table is the one place a plugin module may be named: a build writes it from the distribution, so a
        // release with another plugin set has another table and this client is unchanged. Every other file that reaches a
        // plugin's runtime code names a package the distribution must call core — the plugins a boot cannot defer.
        const handWritten = files.filter(file => !file.path.endsWith('.gen.ts'))
        assert.isAbove(handWritten.length, 100, 'the scan reads every hand-written CLI source')
        assert.deepStrictEqual(
          CompositionImports.cross({ files: handWritten, context })
            .filter(crossing => !distribution.core.includes(crossing.packageName))
            .map(CompositionImports.describe),
          [],
          'a hand-written file names a plugin package the distribution does not call core: move the command to the owning plugin (its `notrecode.cli` rows and a `./cli/*` module) so a generated table loads it, or add it to packages/runtime/profiles/core.json with why the core itself must name it',
        )
      }).pipe(Effect.provide(NodeServices.layer)),
    30_000,
  )
})
