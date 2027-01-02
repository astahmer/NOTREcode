import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'

/**
 * DSH's Geist pair, self-hosted (owner round 40: "maybe a better font?"; council 2026-12-06): the page preloads the UI
 * face it declares, both faces are `optional` so a late file never reflows a row, and the two files stay inside their
 * byte budget — every first visit downloads Geist before the first frame.
 */

/**
 * Bytes per face, measured 2026-12-06: Geist 29 400, Geist Mono 23 128 (latin variable woff2, already compressed);
 * Inter 48 256 (2026-12-31), downloaded only by a theme that names it.
 */
const fontBudgets = {
  'geist-latin-wght-normal.woff2': 30_000,
  'geist-mono-latin-wght-normal.woff2': 24_000,
  'inter-latin-wght-normal.woff2': 49_000,
} as const

describe('the web fonts', () => {
  it.layer(NodeServices.layer)(it =>
    it.effect('preloads the UI face it declares, never reflows on a late file, and stays inside the byte budget', () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const app = path.resolve(import.meta.dirname, '..')
        const html = yield* fs.readFileString(path.join(app, 'index.html'))
        const css = yield* fs.readFileString(path.join(app, 'src/web/base.css'))
        const faces = [...css.matchAll(/@font-face\s*\{([^}]*)\}/gu)].map(match => match[1] ?? '')
        assert.deepStrictEqual(
          faces.map(face => /font-family:\s*'([^']+)'/u.exec(face)?.[1]),
          ['Geist', 'Geist Mono', 'Inter Variable'],
        )
        const [geist, geistMono, inter] = faces
        for (const face of [geist, geistMono])
          assert.match(face ?? '', /font-display:\s*optional/u, 'a late house font keeps the fallback for the visit instead of reflowing the page')
        // Inter is never preloaded: `optional` would keep a theme that names it on the fallback for the whole first visit.
        assert.match(inter ?? '', /font-display:\s*swap/u, 'a theme face swaps in once it arrives')
        assert.include(css, "src: url('./fonts/geist-latin-wght-normal.woff2')")
        assert.match(html, /<link rel="preload" href="\/src\/web\/fonts\/geist-latin-wght-normal\.woff2" as="font" type="font\/woff2" crossorigin \/>/u)
        assert.notInclude(html, 'inter-latin', 'only a theme that names Inter downloads it')
        for (const [file, budget] of Object.entries(fontBudgets)) {
          const info = yield* fs.stat(path.join(app, 'src/web/fonts', file))
          assert.isAtMost(Number(info.size), budget, `${file} grew past its budget`)
        }
      }),
    ),
  )
})
