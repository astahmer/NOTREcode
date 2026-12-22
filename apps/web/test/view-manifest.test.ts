import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { type ManifestChunk, type ViewTable, ViewManifests } from '../src/view-manifest.ts'

/**
 * The served build's manifest (`src/view-manifest.ts`): which views a page may swap in place and when only a reload
 * brings the new code. Content hashes only, so two builds of one tree agree.
 */

const hash = async (text: string) => text

const chunk = (fileName: string, entry = false): ManifestChunk => ({ fileName, isEntry: entry })

/** An entry with a vendor chunk and a lazy shell part, one table with two views sharing a chunk. */
const build = (options: { readonly health: string; readonly vendor: string; readonly palette: string; readonly rows?: string }) => {
  const rows = options.rows ?? 'assets/rows-R.js'
  // The entry imports the vendor chunk and loads the palette and the table lazily; both views import `rows`.
  const chunks = [
    chunk('assets/index-E.js', true),
    chunk(options.vendor),
    chunk(options.palette),
    chunk('views/plugin-islands.js'),
    chunk(options.health),
    chunk('assets/discover-D.js'),
    chunk(rows),
  ]
  const tables: ReadonlyArray<ViewTable> = [
    {
      kind: 'plugin',
      fileName: 'views/plugin-islands.js',
      views: [
        { key: 'health', fileName: options.health },
        { key: 'discover', fileName: 'assets/discover-D.js' },
      ],
    },
  ]
  return ViewManifests.of({ chunks, tables, stylesheet: 'assets/style-S.css', hash })
}

describe('the view manifest', () => {
  it.effect('a changed view moves its own hash only; the shell and the other views stay', () =>
    Effect.promise(async () => {
      const before = await build({ health: 'assets/health-A.js', vendor: 'assets/vendor-V.js', palette: 'assets/palette-P.js' })
      const after = await build({ health: 'assets/health-B.js', vendor: 'assets/vendor-V.js', palette: 'assets/palette-P.js' })
      assert.strictEqual(after.shell, before.shell, 'the shell never goes through the table')
      assert.notStrictEqual(after.views['plugin:health'], before.views['plugin:health'])
      assert.strictEqual(after.views['plugin:discover'], before.views['plugin:discover'])
      assert.notStrictEqual(after.build, before.build)
      assert.deepStrictEqual(
        await build({ health: 'assets/health-A.js', vendor: 'assets/vendor-V.js', palette: 'assets/palette-P.js' }),
        before,
        'one tree, one manifest',
      )
    }),
  )

  it.effect('a change the shell reaches, lazily too, moves the shell, and a view hash is its own chunk only', () =>
    Effect.promise(async () => {
      const before = await build({ health: 'assets/health-A.js', vendor: 'assets/vendor-V.js', palette: 'assets/palette-P.js' })
      const palette = await build({ health: 'assets/health-A.js', vendor: 'assets/vendor-V.js', palette: 'assets/palette-Q.js' })
      assert.notStrictEqual(palette.shell, before.shell, 'a lazy shell part is shell code')
      assert.strictEqual(palette.views['plugin:health'], before.views['plugin:health'])
      assert.strictEqual(before.views['plugin:health'], 'assets/health-A.js')
    }),
  )

  it.effect('a chunk only views share is shell: two views must never hold two copies of one module', () =>
    Effect.promise(async () => {
      const before = await build({ health: 'assets/health-A.js', vendor: 'assets/vendor-V.js', palette: 'assets/palette-P.js' })
      const shared = await build({ health: 'assets/health-A.js', vendor: 'assets/vendor-V.js', palette: 'assets/palette-P.js', rows: 'assets/rows-S.js' })
      assert.notStrictEqual(shared.shell, before.shell, 'the chunk both views import changed, so the page cannot swap either')
    }),
  )

  it('reads each key and chunk out of a table chunk, minified or not', () => {
    const minified =
      'const t={health:()=>e(()=>import("../assets/health-component-Ab12Cd34.js"),__vite__mapDeps([0,1])).then(o=>({component:o.Health})),"@notrecode/threads/ui/thread-list":()=>e(()=>import("../assets/thread-list-Zz99Yy88.js"),__vite__mapDeps([2]))};'
    assert.deepStrictEqual(ViewManifests.tableViewsOf({ code: minified, fileName: 'views/plugin-islands.js' }), [
      { key: 'health', fileName: 'assets/health-component-Ab12Cd34.js' },
      { key: '@notrecode/threads/ui/thread-list', fileName: 'assets/thread-list-Zz99Yy88.js' },
    ])
    const plain = "export const pluginIslands = {\n  '@notrecode/x/ui/a': () => import('./a-11111111.js'),\n}"
    assert.deepStrictEqual(ViewManifests.tableViewsOf({ code: plain, fileName: 'views/plugin-islands.js' }), [
      { key: '@notrecode/x/ui/a', fileName: 'views/a-11111111.js' },
    ])
  })
})
