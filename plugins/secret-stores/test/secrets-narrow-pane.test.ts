import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'

/**
 * Council 2026-12-17: in a 400 px pane the Secrets table kept its three-column header and gave each name 166 px, so
 * `CHAT_BRIDGE_RELAY_TOKEN` broke mid-word. The fold keyed on the viewport (`phone`) only; a pane is a container, so the
 * same fold also needs `paneNarrow`. YumCSS folds a `css.class` literal into the page's sheet, so the declarations are
 * read from the source rather than imported.
 *
 * Owner 2026-12-18: at ~600 px the row still wrapped column by column (name, used-by, value, then the actions alone on a
 * line), because the fold waited for 28rem. Under `paneTable` (52rem) the row is now Vercel's and 1Password's two lines.
 *
 * Owner 2026-12-19 (ask yx659apn): on a 390 px phone the three actions still took the name's line, so the alias wrapped
 * twice and the variable lost its tail. Under `paneNarrow` the name owns the first line and the actions sit over the value.
 * The sheet writes the 28rem rules before the 52rem ones, so a flat `paneNarrow` loses to `paneTable`: it nests inside it.
 */
describe('the Secrets table in a narrow pane', () => {
  it.layer(NodeServices.layer)(it => {
    it.effect('folds a row to two lines, name and actions over used-by and value, below the table width', () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const source = yield* fs.readFileString(path.join(import.meta.dirname, '../src/ui/secrets.ts'))
        const declaration = (name: string) => {
          const start = source.indexOf(`  ${name}: css.class(`)
          assert.isAtLeast(start, 0, `secrets.ts styles ${name}`)
          const line = source.slice(start, source.indexOf('\n', start))
          // A declaration the formatter spread over several lines ends at its own closing `}),`.
          return line.endsWith('({') ? source.slice(start, source.indexOf('\n  }),', start)) : line
        }
        assert.include(declaration('headerExtra'), "paneTable: { display: 'none' }")
        assert.include(declaration('row'), `gridTemplateAreas: '"name actions" "used value"'`)
        const row = declaration('row')
        const paneTable = row.slice(row.indexOf('paneTable: {'), row.indexOf('\n    },', row.indexOf('paneTable: {')))
        assert.include(paneTable, `paneNarrow: { gridTemplateAreas: '"name name" "used actions" "used value"' }`)
        assert.include(declaration('usedColumn'), "paneNarrow: { alignSelf: 'start' }")
        assert.include(declaration('nameColumn'), "paneTable: { gridArea: 'name' }")
        assert.include(declaration('usedColumn'), "paneTable: { gridArea: 'used' }")
        assert.include(declaration('valueColumn'), "paneTable: { gridArea: 'value'")
        assert.include(declaration('actionsColumn'), "paneTable: { gridArea: 'actions' }")
      }),
    )
  })
})
