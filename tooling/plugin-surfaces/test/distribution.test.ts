import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { readDistribution } from '../../composition/distribution.ts'
import { renderPluginLoaders } from '../../composition/loaders.ts'
import { generated } from '../../regen/generated.ts'
import { renderPluginSurfaces } from '../generate.ts'

/**
 * A distribution decides what a build contains: the generators read it, so a plugin package it does not ship is not in
 * the tables a build is assembled from. The fixture is two plugins and a distribution that names one of them, which is
 * the smallest tree where scoping shows.
 */

/** A command module as a plugin ships it: the syntax its own Schema produces. */
const commandModule = `const command = { syntax: () => ({ args: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] }, flags: { not: { type: 'null' } } }) }
export default command
`

/** What a shim would look like: a plugin the build leaves out whose module *throws* if anything imports it. */
const unshippedModule = `throw new Error('@notrecode/b is not in the distribution and must not be imported')
`

const cliRow = (path: string, module: string) => ({
  path: [path],
  summary: `Run ${path}.`,
  module,
  operations: [`${path}.run`],
  json: 'null',
})

/** One plugin package: a manifest under `plugins/<directory>` with its command module. */
const writePlugin = (root: string, directory: string, path: string, moduleText: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path_ = yield* Path.Path
    const folder = path_.join(root, 'plugins', directory)
    yield* fs.makeDirectory(path_.join(folder, 'src', 'cli'), { recursive: true })
    yield* fs.writeFileString(path_.join(folder, 'src', 'cli', `${path}.ts`), moduleText)
    const manifest = {
      name: `@notrecode/${directory}`,
      exports: { [`./cli/${path}`]: `./src/cli/${path}.ts` },
      notrecode: { id: directory, cli: [cliRow(path, `./cli/${path}`)] },
    }
    yield* fs.writeFileString(path_.join(folder, 'package.json'), JSON.stringify(manifest))
  })

/**
 * Two plugins the core loads, and a distribution naming only `a`: `b`'s command module throws when imported, and the
 * core names both packages in its own source, so an unscoped generator either lists `b` or loads it.
 */
const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped()
  yield* writePlugin(root, 'a', 'hello', commandModule)
  yield* writePlugin(root, 'b', 'bye', unshippedModule)
  yield* fs.makeDirectory(path.join(root, 'packages', 'runtime', 'src'), { recursive: true })
  yield* fs.writeFileString(
    path.join(root, 'packages', 'runtime', 'src', 'builtins.ts'),
    "export const loadA = () => loadPlugin('@notrecode/a')\nexport const loadB = () => loadPlugin('@notrecode/b')\n",
  )
  // The loader table reads the workspace, which classifies `apps/cli`'s dev dependencies as its test kit.
  yield* fs.makeDirectory(path.join(root, 'apps', 'cli'), { recursive: true })
  yield* fs.writeFileString(path.join(root, 'apps', 'cli', 'package.json'), JSON.stringify({ name: '@notrecode/cli', devDependencies: {} }))
  yield* fs.writeFileString(
    path.join(root, 'packages', 'runtime', 'distribution.json'),
    JSON.stringify({
      format: 'notrecode.distribution',
      version: 1,
      packages: ['@notrecode/a'],
      profiles: { default: 'profiles/fixture.json' },
    }),
  )
  yield* fs.makeDirectory(path.join(root, 'packages', 'runtime', 'profiles'))
  yield* fs.writeFileString(
    path.join(root, 'packages', 'runtime', 'profiles', 'fixture.json'),
    JSON.stringify({ format: 'notrecode.profile', version: 1, name: 'fixture', config: {} }),
  )

  return root
})

describe('a distribution scopes the generated tables', () => {
  it.effect('reads the shipped plugin packages from the distribution the build names, by default the release one', () =>
    Effect.gen(function* () {
      const root = yield* fixture
      const distribution = yield* readDistribution({ root })
      assert.deepStrictEqual([...distribution.packages], ['@notrecode/a'], 'the shipped packages are the distribution page')
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('leaves a plugin the distribution does not ship out of the command index, its syntax and its loaders', () =>
    Effect.gen(function* () {
      const root = yield* fixture
      const distribution = yield* readDistribution({ root })
      const [index, syntax, loaders] = yield* renderPluginSurfaces({ root, distribution })
      assert.include(index, '"plugin":"a"', 'a shipped plugin is in the index')
      assert.notInclude(index, '"plugin":"b"', 'a plugin the distribution leaves out has no command row')
      assert.include(syntax, '["hello",', 'so no flag syntax either')
      assert.notInclude(syntax, '["bye",')
      assert.include(loaders, "['hello', () => import('@notrecode/a/cli/hello')")
      assert.notInclude(loaders, 'bye', 'and no lazy loader that would import it')
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('leaves it out of the core loader table instead of failing on a package the build does not carry', () =>
    Effect.gen(function* () {
      const root = yield* fixture
      const distribution = yield* readDistribution({ root })
      const { text, packages } = yield* renderPluginLoaders({ root, distribution })
      assert.deepStrictEqual(packages, ['@notrecode/a'], 'a shipped package the core loads is a row')
      assert.include(text, "'@notrecode/a': () => import('@notrecode/a'),")
      assert.notInclude(text, '@notrecode/b', 'an omitted package is not a row, and naming it here is not an error')
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})

describe('the generators that read the distribution', () => {
  it('declare it as an input, so `regen --check` reruns them when a build ships a different set', () => {
    const inputsOf = (name: string) => generated.find(entry => entry.name === name)?.inputs ?? []
    assert.include(inputsOf('plugin-surfaces'), 'packages/runtime/distribution.json', 'the surface tables are scoped by it')
    assert.include(inputsOf('distribution-loaders'), 'packages/runtime/distribution.json', 'and so is the loader table')
  })
})
