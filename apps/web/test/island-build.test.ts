import { assert, describe, it } from '@effect/vitest'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { PluginUi } from '@maocode/docklayout/sources'
import { IslandParams } from '@maocode/web-plugin'
import { LentModules } from '@maocode/web-plugin/shared-modules'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { buildIslands, IslandBuild } from '../src/island-build.ts'

const { rewriteLentImports, unlent } = IslandBuild

/**
 * A plugin the page does not bundle ships its island prebuilt (`UiSource.Island` `path`, plans/09 "External plugins"):
 * the build leaves out what the page lends and the loaded island reads the page's own instances, so its `IslandParams`
 * is the tag the page provides and its `Schema` the page's Schema.
 */
const view = `import { css } from '@maocode/design/css'
import { IslandParams } from '@maocode/web-plugin'
import { Schema } from 'effect'
import { label } from './label.ts'

const box = css({ color: 'fg.muted', padding: '4' })

export default { component: () => label, events: Schema.Struct({}), params: IslandParams, Schema, box }
`

describe('a prebuilt plugin island', () => {
  it('rewrites each shape of a lent import into a read from the page, and leaves the others', () => {
    const load = (specifier: string) => `(await globalThis.__maocodeWebApi.load("${specifier}"))`
    assert.strictEqual(rewriteLentImports('import{Schema as e,Effect}from"effect";'), `const {Schema: e, Effect} = ${load('effect')};`)
    assert.strictEqual(rewriteLentImports('import * as h from "@effect/ui/html";'), `const h = ${load('@effect/ui/html')};`)
    assert.strictEqual(rewriteLentImports('import "@maocode/web-plugin/panel";'), `${load('@maocode/web-plugin/panel')};`)
    assert.strictEqual(rewriteLentImports('import("@maocode/web-plugin/icons")'), 'globalThis.__maocodeWebApi.load("@maocode/web-plugin/icons")')
    assert.strictEqual(rewriteLentImports('import{a}from"three";'), 'import{a}from"three";', 'a module the page does not lend stays in the bundle')
  })

  it('names what a view imports that the page does not lend: a runtime module, a name, or a member', () => {
    assert.deepStrictEqual(unlent("import { Schema, Stream as S, type Scope } from 'effect'\nS.map(x)\nS.zip(y)\nSchema.Struct({})"), [
      'Stream.zip from effect',
    ])
    assert.deepStrictEqual(unlent("import { Context } from 'effect'"), ['Context from effect'])
    assert.deepStrictEqual(unlent("import * as Schema from 'effect/Schema'"), ['effect/Schema'], 'a second copy of the runtime is never bundled')
    assert.deepStrictEqual(unlent("import { defineOperation } from '@maocode/kernel'\nimport { panelClasses } from '@maocode/web-plugin/panel'"), [])
    assert.deepStrictEqual(unlent("import { a } from 'three'\nimport { b } from '@maocode/tools-core/contracts'"), [], 'the rest is bundled')
    assert.deepStrictEqual(unlent("import type { Kernel } from '@maocode/kernel'"), [])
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

        LentModules.lend({
          effect: () => import('effect'),
          '@maocode/web-plugin': () => import('@maocode/web-plugin'),
        })
        const island: unknown = yield* Effect.promise(() =>
          PluginUi.importPrebuiltIsland({ plugin: 'demo', name: 'demo/ui/panel.js', source: code, style: undefined }),
        )
        assert.isTrue(typeof island === 'object' && island !== null && 'params' in island && island.params === IslandParams, 'the page’s IslandParams tag')
        assert.isTrue(typeof island === 'object' && island !== null && 'Schema' in island && island.Schema === Schema, 'the page’s Schema')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // One Vite build of a two-file island.
    30_000,
  )
})
