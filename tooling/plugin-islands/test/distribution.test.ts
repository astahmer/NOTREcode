import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { readDistribution } from '../../composition/distribution.ts'
import { generated } from '../../regen/generated.ts'
import { pluginIslandsFile, renderKitSources, renderPageRoutes, renderPluginIslands, renderThemeDecorations } from '../generate.ts'

/**
 * The island tables name modules the web build imports, so they are scoped by the plugin packages the distribution
 * ships: a build that leaves a plugin out must have no row for it, instead of a specifier its bundle cannot resolve.
 * The fixture is two plugins of the same shape and a distribution naming one of them, which is the smallest tree where
 * scoping shows; a package's own `kit-entries` and `page` rows stay, since a package is not a plugin.
 */

/** Every export kind the four tables read, so one manifest covers the islands, the themes, the kit and a page. */
const exportsOf = (directory: string) => ({
  name: `@notrecode/${directory}`,
  exports: {
    [`./ui/${directory}-view`]: `./src/ui/${directory}-view.ts`,
    [`./theme/${directory}-theme`]: `./src/theme/${directory}-theme.ts`,
    './kit-entries': './src/kit-entries.ts',
    [`./page/${directory}-page`]: `./src/page/${directory}-page.ts`,
  },
})

/** Writes `plugins/<directory>` with its manifest and one module per export kind. */
const writePlugin = (options: { readonly root: string; readonly directory: string }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const folder = path.join(options.root, 'plugins', options.directory)
    const manifest = exportsOf(options.directory)
    yield* Effect.forEach(Object.values(manifest.exports), target =>
      Effect.gen(function* () {
        const file = path.join(folder, target)
        yield* fs.makeDirectory(path.dirname(file), { recursive: true })
        // A module a build must never import: any generator that imports it fails the test with this sentence.
        yield* fs.writeFileString(file, `throw new Error('@notrecode/${options.directory} is not in the distribution')\n`)
      }),
    )
    yield* fs.writeFileString(path.join(folder, 'package.json'), JSON.stringify(manifest))
  })

const writePackage = (options: { readonly root: string; readonly directory: string }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const folder = path.join(options.root, 'packages', options.directory)
    yield* fs.makeDirectory(path.join(folder, 'src', 'ui'), { recursive: true })
    yield* fs.writeFileString(path.join(folder, 'src', 'kit-entries.ts'), 'export default {}\n')
    yield* fs.writeFileString(path.join(folder, 'src', 'page.ts'), 'export default {}\n')
    yield* fs.writeFileString(
      path.join(folder, 'package.json'),
      JSON.stringify({ name: `@notrecode/${options.directory}`, exports: { './kit-entries': './src/kit-entries.ts', './page/login': './src/page.ts' } }),
    )
  })

/**
 * Two plugins the web bundle could import, and a distribution naming only `a`; `packages/web-plugin` stands in for a
 * library package whose kit entries and page routes every build carries.
 */
const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped()
  yield* writePlugin({ root, directory: 'a' })
  yield* writePlugin({ root, directory: 'b' })
  yield* writePackage({ root, directory: 'web-plugin' })
  yield* fs.makeDirectory(path.join(root, 'packages', 'runtime'), { recursive: true })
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

describe('a distribution scopes the island tables', () => {
  it.effect('leaves a plugin it does not ship out of the island table', () =>
    Effect.gen(function* () {
      const root = yield* fixture
      const distribution = yield* readDistribution({ root })
      const rendered = yield* renderPluginIslands({ root, distribution })
      assert.include(rendered, "'@notrecode/a/ui/a-view': () => import('@notrecode/a/ui/a-view')", 'a shipped plugin is a row')
      assert.notInclude(rendered, '@notrecode/b/ui/b-view', 'a plugin the distribution leaves out has no island')
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('leaves it out of the theme decorations, the kit sources and the page routes too', () =>
    Effect.gen(function* () {
      const root = yield* fixture
      const distribution = yield* readDistribution({ root })
      const [themes, kit, pages] = yield* Effect.all([
        renderThemeDecorations({ root, distribution }),
        renderKitSources({ root, distribution }),
        renderPageRoutes({ root, distribution }),
      ])
      assert.include(themes, '@notrecode/a/theme/a-theme')
      assert.notInclude(themes, '@notrecode/b/theme/b-theme', 'no theme row for a plugin the build cannot import')
      assert.include(kit, '@notrecode/web-plugin/kit-entries', 'a package’s kit entries are not a plugin’s business')
      assert.notInclude(kit, '@notrecode/b/kit-entries')
      assert.include(pages, '@notrecode/web-plugin/page/login')
      assert.notInclude(pages, '@notrecode/b/page/b-page', 'no page route for a plugin the build cannot import')
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it('declares the distribution as an input, so `regen --check` reruns the tables when a build ships a different set', () => {
    const inputs = generated.find(entry => entry.name === 'plugin-islands')?.inputs ?? []
    assert.include(inputs, 'packages/runtime/distribution.json')
  })

  it.effect('commits the table the repository ships', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const root = yield* path.fromFileUrl(new URL('../../../', import.meta.url))
      const current = yield* fs.readFileString(path.join(root, pluginIslandsFile))
      assert.equal(current, yield* renderPluginIslands({ root, distribution: yield* readDistribution({ root }) }))
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})
