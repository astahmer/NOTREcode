import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'

/**
 * Z20: the phone New page, the composer's quiet controls and the thread's tool line read from their recipes. A
 * rendered check cannot stand in for layout (happy-dom computes none), so the source pins each measured rule; the
 * real browser is `thread-list-phone.system.test.ts` for the chooser row.
 */
const recipe = (source: string, name: string) => {
  const start = source.indexOf(`  ${name}: css.class({`)
  assert.isAtLeast(start, 0, `the ${name} recipe exists`)
  return source.slice(start, source.indexOf('\n  }),', start))
}

describe('the phone compositor’s quiet controls (Z20)', () => {
  it.effect('the New page’s heading sits 20 px above its picture and the chooser row 14 px under the card', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const panel = yield* fs.readFileString(path.resolve(import.meta.dirname, '../src/ui/thread-panel-part.ts'))
      const heading = recipe(panel, 'newPageHeading')
      assert.match(heading, /gap: 2\.5,/u, 'the project picture and the headline are 20 px apart')
      assert.match(panel, /startBarNewPage: css\.class\(startBarNewPageBase, /u)
      assert.match(panel, /const startBarNewPageBase = \{[^}]*paddingTop: 1\.75[^}]*\}/u, 'the two choosers sit 14 px under the composer card')
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('the New page’s composer field holds two lines and its placeholder is the one quiet sentence', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const composer = yield* fs.readFileString(path.resolve(import.meta.dirname, '../src/ui/composer-component.ts'))
      const input = recipe(composer, 'input')
      assert.match(input, /\[data-new-page-choosers\] &/u)
      assert.match(input, /minHeight: 'calc\(2lh \+ 16px\)'/u)
      assert.include(input, ':is([data-phone-header="project"], [data-new-page-choosers]) &')
      assert.match(input, /&\[data-quiet-placeholder\]\[data-empty="true"\]::before/u)
      assert.match(input, /content: 'attr\(data-quiet-placeholder\)'/u)
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('the send and stop seats draw a 36 px square in their 44 px target under both settings', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const bar = yield* fs.readFileString(path.resolve(import.meta.dirname, '../src/ui/composer-bar.ts'))
      const start = bar.indexOf('const roundBase = {')
      assert.isAtLeast(start, 0, 'the round seat base exists')
      const base = bar.slice(start, bar.indexOf('} as const', start))
      assert.include(base, ':is([data-phone-header="project"], [data-new-page-choosers]) &')
      assert.match(base, /\[id\^="send"\]/u)
      assert.match(base, /\[id\^="interrupt"\]/u)
      assert.match(base, /width: '36px'/u)
      assert.match(base, /height: '36px'/u)
      assert.match(base, /borderRadius: 'md'/u)
      assert.match(base, /margin: 0\.5/u)
      assert.match(base, /inset: '-4px'/u, 'the hit area still reaches 44 px')
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect(
    'the tool line’s chevron is 16 px and replaces the checklist glyph under the project header, and its words underline only on hover or keyboard focus',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const timeline = yield* fs.readFileString(path.resolve(import.meta.dirname, '../src/ui/timeline-component.ts'))
        const label = recipe(timeline, 'callsLabel')
        assert.match(label, /\[data-phone-header="project"\] &': \{ textDecoration: 'none' \}/u)
        assert.match(label, /textDecoration: 'underline'/u)
        const chevron = recipe(timeline, 'callsChevron')
        assert.match(chevron, /width: '16px'/u)
        assert.match(chevron, /height: '16px'/u)
        assert.match(chevron, /\[data-phone-header="project"\] &': \{ display: 'inline-flex'/u)
        const head = recipe(timeline, 'callsHead')
        assert.match(head, /calls-chevron/u)
        assert.match(head, /_hover: \{[^}]*'& > \[data-part="calls-label"\]': \{ textDecoration: 'underline' \}/u)
        assert.match(head, /&:focus-visible > \[data-part="calls-label"\]/u)
        assert.match(timeline, /&\[aria-expanded="true"\] > \[data-part="calls-chevron"\]/u)
      }).pipe(Effect.provide(NodeServices.layer)),
  )
})
