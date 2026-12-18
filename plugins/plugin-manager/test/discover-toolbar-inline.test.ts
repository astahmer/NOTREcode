import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'

/**
 * Owner 2026-12-18: on a wide desktop Discover drew its View, Card size and Grouping controls as a 320 px popover box in
 * the middle of the toolbar, each segmented control wrapped onto its own lines, and the search stopped at 420 px. The
 * popover chrome belongs to the narrow pane only; wide, the options are plain toolbar controls and the search takes the
 * free width. YumCSS folds a `css.class` literal into the page's sheet, so the declarations are read from the source.
 */
describe("Discover's toolbar on a wide pane", () => {
  it.layer(NodeServices.layer)(it => {
    it.effect('keeps the display options inline and lets the search fill the row', () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const source = yield* fs.readFileString(path.join(import.meta.dirname, '../src/ui/discover/discover.ts'))
        const start = source.indexOf('  displayMenu: css.class({')
        assert.isAtLeast(start, 0, 'discover.ts styles displayMenu')
        const wide = source.slice(start, source.indexOf("'@container (inline-size < 60rem)'", start))
        for (const popover of ['width:', 'boxShadow:', 'borderWidth:', 'backgroundColor:', 'padding:']) assert.notInclude(wide, popover)
        assert.include(source, "  search: css.class({ maxWidth: 'none' }),")
        assert.include(source, '.class(panelClasses.search, styles.search)')
      }),
    )
  })
})
