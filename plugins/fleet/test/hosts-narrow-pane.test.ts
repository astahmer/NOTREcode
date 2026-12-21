import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'

/**
 * Owner 2026-12-20 (the Fleet panel screenshot): in a dock pane about 600 px wide the table's five meter columns were
 * squeezed beside a 15rem host column, so `CPU Memory Load Disk Slots` printed over itself, `15.10` ran into `88%` and
 * the Slots value slid under Pause. The stacked layout keyed on the viewport (`phone`, a max-width media query) alone, so
 * a narrow pane on a wide window kept the wide table; it now asks the list's own inline-size container with the preset's
 * `paneTable` (52rem) and `paneNarrow` (28rem) conditions.
 *
 * YumCSS folds a `css.class` literal into the page's sheet, so the declarations are read from the source rather than
 * imported — the same source pins `plugins/secret-stores/test/secrets-narrow-pane.test.ts` uses for the same bug. A
 * rendered check cannot stand in for it: jsdom computes no layout, so an overlap is only visible where the sheet meets a
 * real box, which the panel's Playwright scenes cover.
 */
describe('the Fleet panel in a narrow pane', () => {
  it.layer(NodeServices.layer)(it => {
    it.effect('folds the meters under each host and labels them in their cells, asking the list container and not the window', () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const source = yield* fs.readFileString(path.join(import.meta.dirname, '../src/ui/hosts-panel.ts'))
        const declaration = (name: string) => {
          const start = source.indexOf(`  ${name}: css.class(`)
          assert.isAtLeast(start, 0, `hosts-panel.ts styles ${name}`)
          const line = source.slice(start, source.indexOf('\n', start))
          // A declaration the formatter spread over several lines ends at its own closing `}),`.
          return line.endsWith('({') ? source.slice(start, source.indexOf('\n  }),', start)) : line
        }

        // The queries need a container to ask: the roster list, never the window.
        assert.include(declaration('list'), "containerType: 'inline-size'")
        // The header row carries every meter's label once; a narrow pane labels each cell instead.
        assert.include(declaration('columnsRow'), "paneTable: { display: 'none' }")
        assert.include(declaration('meterCellLabel'), "display: 'none'")
        assert.include(declaration('meterCellLabel'), "paneTable: { display: 'block' }")
        // The host's own column collapses, so the meters take the whole row under it.
        assert.include(declaration('row'), "paneTable: { gridTemplateColumns: '10px minmax(0, 1fr)' }")
        assert.include(declaration('meters'), "paneTable: { gridColumn: '2 / -1' }")
        // Five columns cannot hold five labels at 360 px: three, so the row wraps under itself instead of shrinking.
        assert.include(declaration('meters'), "paneNarrow: { gridTemplateColumns: 'repeat(3, minmax(0, 1fr))' }")
        // A value too wide for its cell ends in an ellipsis; it never runs into the next column.
        const value = declaration('meterValue')
        for (const property of ["whiteSpace: 'nowrap'", "overflow: 'hidden'", "textOverflow: 'ellipsis'"]) assert.include(value, property)
        // Pause and Resume take a row of their own rather than squeezing the meters into a third of one.
        assert.include(declaration('item'), "paneNarrow: { gridTemplateColumns: 'minmax(0, 1fr)' }")
        assert.include(declaration('quick'), "paneNarrow: { position: 'absolute', top: 0, right: 0 }")

        /**
         * The bug itself: a fold that only the phone viewport had. Each of these is on the host row — `columnsHost` is
         * not, it sits in the header row `columnsRow` hides — so a `phone` rule here needs its pane sibling.
         */
        const folded = ['item', 'quick', 'row', 'dot', 'nameRow', 'meters', 'columnsRow', 'meterCellLabel'] as const
        const viewportOnly = folded.flatMap(name => {
          const body = declaration(name)
          if (!body.includes('phone:')) return []
          return /paneNarrow:|paneTable:/.test(body) ? [] : [`${name} folds on the phone viewport alone`]
        })
        assert.deepEqual(viewportOnly, [])
      }),
    )
  })
})
