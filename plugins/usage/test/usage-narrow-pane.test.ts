import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'

/**
 * Council 2026-12-18: in a 400 px pane `#usage-table` drew 541 px and `#usage-cache-table` 689 px inside a 342 px scroll
 * box, so Cost, Share and Cache hit sat off-screen. A narrow pane now drops the secondary counts and lets the name cell
 * ellipsize. YumCSS folds a `css.class` literal into the page's sheet, so the declarations are read from the source.
 */
describe('the Usage tables in a narrow pane', () => {
  it.layer(NodeServices.layer)(it => {
    it.effect('drop the secondary columns and let the name shrink', () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const source = yield* fs.readFileString(path.join(import.meta.dirname, '../src/ui/usage-overview.ts'))
        const parts = yield* fs.readFileString(path.join(import.meta.dirname, '../src/ui/usage-parts.ts'))
        const declaration = (text: string, name: string) => {
          const start = text.indexOf(`  ${name}: css.class(`)
          assert.isAtLeast(start, 0, `styles ${name}`)
          return text.slice(start, text.indexOf('\n', start))
        }
        assert.include(declaration(source, 'wide'), "paneNarrow: { display: 'none' }")
        assert.include(declaration(source, 'nameCell'), "paneNarrow: { width: '100%', maxWidth: '0px' }")
        assert.include(declaration(parts, 'named'), "maxWidth: '100%'")
        for (const label of ['Threads', 'Tokens', 'Requests', 'Prompt', 'Cache write']) assert.include(source, `head('${label}', { wide: true })`)
        assert.include(source, 'cell(UsageFormat.count(row.threads), true)')
        assert.include(source, 'cell(UsageFormat.tokens(row.cacheWriteTokens), true)')
      }),
    )
  })
})
