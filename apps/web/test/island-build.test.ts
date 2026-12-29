import { assert, describe, it } from '@effect/vitest'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { PluginUi } from '@notrecode/docklayout/sources'
import { IslandParams } from '@notrecode/web-plugin'
import { Highlight } from '@notrecode/web-plugin/highlight'
import { toneClasses } from '@notrecode/web-plugin/highlight-tones'
import { LentModules } from '@notrecode/web-plugin/shared-modules'
import { openSharedPanel } from '@notrecode/web-plugin/shared-panel'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { buildIslands, IslandBuild } from '../src/island-build.ts'

const { rewriteLentImports, unlent } = IslandBuild

/**
 * A plugin the page does not bundle ships its island prebuilt (`UiSource.Island` `path`, plans/09 "External plugins"):
 * the build leaves out what the page lends and the loaded island reads the page's own instances, so its `IslandParams`
 * is the tag the page provides and its `Schema` the page's Schema.
 */
const view = `import { css } from '@notrecode/design/css'
import { IslandParams } from '@notrecode/web-plugin'
import { Schema } from 'effect'
import { label } from './label.ts'

const box = css({ color: 'fg.muted', padding: '4' })

export default { component: () => label, events: Schema.Struct({}), params: IslandParams, Schema, box }
`

/** A view that colours code with the page's highlighter, as an external plugin's diff does. */
const codeView = `import { IslandParams } from '@notrecode/web-plugin'
import { Highlight } from '@notrecode/web-plugin/highlight'
import { toneClasses } from '@notrecode/web-plugin/highlight-tones'
import { Schema } from 'effect'

export default { component: () => 'code', events: Schema.Struct({}), params: IslandParams, Highlight, keyword: toneClasses.keyword }
`

/** A view that shares its values with every device, as an external plugin's board does. */
const sharedView = `import { IslandParams } from '@notrecode/web-plugin'
import { openSharedPanel } from '@notrecode/web-plugin/shared-panel'
import { Schema } from 'effect'

export default { component: () => 'shared', events: Schema.Struct({}), params: IslandParams, openSharedPanel }
`

/** What the page would lend these islands (`LentModules.lend` installs once, so every test hands it the same table). */
const pageModules = {
  effect: () => import('effect'),
  '@notrecode/web-plugin': () => import('@notrecode/web-plugin'),
  '@notrecode/web-plugin/highlight': () => import('@notrecode/web-plugin/highlight'),
  '@notrecode/web-plugin/highlight-tones': () => import('@notrecode/web-plugin/highlight-tones'),
  '@notrecode/web-plugin/shared-panel': () => import('@notrecode/web-plugin/shared-panel'),
}

describe('a prebuilt plugin island', () => {
  it('rewrites each shape of a lent import into a read from the page, and leaves the others', () => {
    const load = (specifier: string) => `(await globalThis.__notrecodeWebApi.load("${specifier}"))`
    assert.strictEqual(rewriteLentImports('import{Schema as e,Effect}from"effect";'), `const {Schema: e, Effect} = ${load('effect')};`)
    assert.strictEqual(rewriteLentImports('import * as h from "@effect/ui/html";'), `const h = ${load('@effect/ui/html')};`)
    assert.strictEqual(rewriteLentImports('import "@notrecode/web-plugin/panel";'), `${load('@notrecode/web-plugin/panel')};`)
    assert.strictEqual(rewriteLentImports('import("@notrecode/web-plugin/icons")'), 'globalThis.__notrecodeWebApi.load("@notrecode/web-plugin/icons")')
    assert.strictEqual(rewriteLentImports('import{a}from"three";'), 'import{a}from"three";', 'a module the page does not lend stays in the bundle')
  })

  it('names what a view imports that the page does not lend: a runtime module, a name, or a member', () => {
    assert.deepStrictEqual(unlent("import { Schema, Stream as S, type Scope } from 'effect'\nS.map(x)\nS.zip(y)\nSchema.Struct({})"), [
      'Stream.zip from effect',
    ])
    assert.deepStrictEqual(unlent("import { Context } from 'effect'"), ['Context from effect'])
    assert.deepStrictEqual(unlent("import * as Schema from 'effect/Schema'"), ['effect/Schema'], 'a second copy of the runtime is never bundled')
    assert.deepStrictEqual(
      unlent("import { defineOperation } from '@notrecode/kernel/operation'\nimport { panelClasses } from '@notrecode/web-plugin/panel'"),
      [],
    )
    assert.deepStrictEqual(unlent("import { a } from 'three'\nimport { b } from '@notrecode/tools-core/contracts'"), [], 'the rest is bundled')
    assert.deepStrictEqual(unlent("import type { Kernel } from '@notrecode/kernel/kernel-service'"), [])
  })

  it.effect(
    'builds into ui/ with its own atoms, and loads on the page instances',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const root = yield* fs.makeTempDirectoryScoped({ prefix: 'island-build-' })
        yield* fs.makeDirectory(path.join(root, 'src/ui'), { recursive: true })
        yield* fs.writeFileString(path.join(root, 'src/ui/panel.ts'), view)
        yield* fs.writeFileString(path.join(root, 'src/ui/label.ts'), "export const label = 'from the plugin'\n")

        const [built] = yield* buildIslands({ root, islands: [{ entry: 'src/ui/panel.ts', name: 'panel' }] })
        assert.isDefined(built)
        const code = yield* fs.readFileString(path.join(root, 'ui/panel.js'))
        assert.notInclude(code, 'TaggedEnum', 'effect is read from the page, not bundled')
        assert.notInclude(code, 'requires an explicit CSS unit', 'css() calls are folded at build time: no css runtime in the island')
        assert.include(code, 'from the plugin', 'the plugin’s own modules are bundled')
        const sheet = yield* fs.readFileString(path.join(root, 'ui/panel.css'))
        assert.include(sheet, 'padding', 'the island’s atoms are built beside it')
        assert.notInclude(sheet, ':root', 'the page’s tokens are not shipped again, so a theme the page switched to stands')

        LentModules.lend(pageModules)
        const island: unknown = yield* Effect.promise(() =>
          PluginUi.importPrebuiltIsland({ plugin: 'demo', name: 'demo/ui/panel.js', source: code, style: undefined }),
        )
        assert.isTrue(typeof island === 'object' && island !== null && 'params' in island && island.params === IslandParams, 'the page’s IslandParams tag')
        assert.isTrue(typeof island === 'object' && island !== null && 'Schema' in island && island.Schema === Schema, 'the page’s Schema')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // One Vite build of a two-file island.
    30_000,
  )

  it.effect(
    'colours code with the page’s highlighter, without a copy of shiki or a grammar in the island',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const root = yield* fs.makeTempDirectoryScoped({ prefix: 'island-build-' })
        yield* fs.makeDirectory(path.join(root, 'src/ui'), { recursive: true })
        yield* fs.writeFileString(path.join(root, 'src/ui/code.ts'), codeView)

        yield* buildIslands({ root, islands: [{ entry: 'src/ui/code.ts', name: 'code' }] })
        const code = yield* fs.readFileString(path.join(root, 'ui/code.js'))
        assert.notInclude(code, 'createHighlighterCore', 'shiki is the page’s, loaded behind its dynamic imports, not bundled')
        assert.notInclude(code, 'typescript', 'no grammar is bundled')

        LentModules.lend(pageModules)
        const island: unknown = yield* Effect.promise(() =>
          PluginUi.importPrebuiltIsland({ plugin: 'demo', name: 'demo/ui/code.js', source: code, style: undefined }),
        )
        assert.isTrue(typeof island === 'object' && island !== null && 'Highlight' in island && island.Highlight === Highlight, 'the page’s Highlight')
        assert.isTrue(
          typeof island === 'object' && island !== null && 'keyword' in island && island.keyword === toneClasses.keyword,
          'the page’s tone class names, whose atoms are in the page’s stylesheet',
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // One Vite build of a one-file island.
    30_000,
  )

  it.effect(
    'shares a panel through the page’s own connection, not through a second one of the plugin',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const root = yield* fs.makeTempDirectoryScoped({ prefix: 'island-build-' })
        yield* fs.makeDirectory(path.join(root, 'src/ui'), { recursive: true })
        yield* fs.writeFileString(path.join(root, 'src/ui/shared.ts'), sharedView)

        yield* buildIslands({ root, islands: [{ entry: 'src/ui/shared.ts', name: 'shared' }] })
        const code = yield* fs.readFileString(path.join(root, 'ui/shared.js'))
        assert.notInclude(code, 'sharedPanels.', 'no operation of the shared panels is bundled, so no session of its own')

        LentModules.lend(pageModules)
        const island: unknown = yield* Effect.promise(() =>
          PluginUi.importPrebuiltIsland({ plugin: 'demo', name: 'demo/ui/shared.js', source: code, style: undefined }),
        )
        assert.isTrue(
          typeof island === 'object' && island !== null && 'openSharedPanel' in island && island.openSharedPanel === openSharedPanel,
          'the page’s openSharedPanel',
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // One Vite build of a one-file island.
    30_000,
  )
})
