import * as NodeServices from '@effect/platform-node/NodeServices'
import { notrecodePreset } from '@notrecode/design/preset'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import type { StyleObject, StyleValue } from 'yumcss/types/typings'
import { createCssExtractionService } from 'yumcss/vite/css-extract'

/**
 * The phone Search page and bottom bar measures the lead read off the approved mockups. They are data in the YumCSS
 * recipes of the files that draw them, so the check reads the declarations the extractor emits: the 48 px tiles and
 * their 22 px glyphs, the category tones and 15 px headings, one 16 px left edge, the chips' hairline, the 44 px folded Open
 * row, the red attention pill, and the app's bar stepping aside under a panel that brings its own.
 */

type Style = Readonly<Record<string, StyleValue>>

const stylesOf = (file: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const source = yield* fs.readFileString(path.resolve(import.meta.dirname, file))
    const extractor = createCssExtractionService({ preset: notrecodePreset, matchers: ['@notrecode/design/css'] })
    const styles = extractor.extractStyles(source, file, new Set(['css']))

    return styles
  }).pipe(Effect.provide(NodeServices.layer), Effect.runPromise)

const styleOf = (value: StyleValue | undefined): Style | undefined => {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  // SAFETY: a `StyleValue` that is an object and not an array is the recursive style object itself.
  return value as Style
}

const objectsIn = (value: StyleValue | ReadonlyArray<StyleValue> | ReadonlyArray<Style>): ReadonlyArray<Style> => {
  const found: Array<Style> = []
  const walk = (current: StyleValue | ReadonlyArray<StyleValue> | ReadonlyArray<Style>) => {
    if (typeof current !== 'object' || current === null) return
    if (Array.isArray(current)) {
      for (const child of current) walk(child)
      return
    }
    // SAFETY: an object that is not an array in a `StyleValue` is the recursive style object itself.
    const record = current as StyleObject
    found.push(record)
    for (const child of Object.values(record)) walk(child)
  }
  walk(value)
  return found
}

/** Whether some style object holds `key` whose own object matches every property in `body`. */
const hasEntry = (styles: ReadonlyArray<Style>, key: string | ((key: string) => boolean), body: Style) =>
  objectsIn(styles).some(style => {
    for (const [name, value] of Object.entries(style)) {
      const matches = typeof key === 'string' ? name === key : key(name)
      const entry = matches ? styleOf(value) : undefined
      if (entry !== undefined && Object.entries(body).every(([property, expected]) => JSON.stringify(entry[property]) === JSON.stringify(expected))) return true
    }
    return false
  })

describe('the phone Search page measures', () => {
  it('draws 48 px tiles with 22 px glyphs, a two-line label, five per row and 24 px between rows, 8 px from the edge', async () => {
    const styles = await stylesOf('../../../plugins/docklayout/src/ui/rail-popovers.ts')
    const holds = (body: Style) =>
      objectsIn(styles).some(style => Object.entries(body).every(([property, expected]) => JSON.stringify(style[property]) === JSON.stringify(expected)))
    assert.isTrue(holds({ width: '48px', height: '48px', borderRadius: 'md' }), 'the tile mark is a 48 px square')
    assert.isTrue(hasEntry(styles, '& > span', { width: '22px', height: '22px' }), 'the glyph inside it is 22 px')
    assert.isTrue(holds({ WebkitLineClamp: '2', WebkitBoxOrient: 'vertical' }), 'the label stops at two lines')
    assert.isTrue(holds({ gridTemplateColumns: 'repeat(5, minmax(0, 1fr))', rowGap: 3 }), 'five tiles a row, 24 px apart')
    assert.isTrue(
      holds({ flexDirection: 'column', gap: 3, paddingTop: 3, paddingInline: 1 }),
      'the tile column stands 8 px from the edge and every section title has the row gap above it',
    )
    assert.isTrue(holds({ minHeight: '44px', justifyContent: 'space-between', paddingInline: 2 }), 'the folded Open row is 44 px on that edge')
    assert.isTrue(
      objectsIn(styles).some(style => style['minHeight'] === '72px' && style['gap'] === 1),
      'a one-line tile is 48 icon + 8 gap + 16 line: 72 px high, so two rows stand 96 px apart',
    )
    assert.isTrue(
      objectsIn(styles).some(style => style['minHeight'] === '72px' && style['minWidth'] === '44px'),
      'the tile stays at least 44 px wide on a phone',
    )
  })

  it('keeps the field and the typed rows on that edge', async () => {
    const styles = await stylesOf('../src/web/views/palette-component.ts')
    assert.isTrue(
      objectsIn(styles).some(style => style['position'] === 'relative' && style['paddingInline'] === 2 && style['paddingBlock'] === 1),
      'the search field keeps the same 16 px edge',
    )
    // The row's other end holds its pin button, so the edge is the left one.
    assert.isTrue(hasEntry(styles, '& > div > button[role="option"]', { paddingLeft: 2 }), 'typed rows keep the same 16 px edge')
    assert.isTrue(hasEntry(styles, '& > div > [data-pin-row] > button[role="option"]', { paddingLeft: 2 }), 'a typed row with a pin button keeps it too')
    assert.isTrue(hasEntry(styles, '& > p[id^="palette-section"]', { paddingInline: 2 }), 'result headings keep the same 16 px edge')
  })

  it('keeps the filter chips on the same 16 px edge, and marks them on the side that touches the list', async () => {
    const styles = await stylesOf('../src/web/views/search-chips.ts')
    assert.isTrue(
      objectsIn(styles).some(style => style['paddingInline'] === 2 && style['overflowX'] === 'auto' && style['display'] === 'flex'),
      'the scrollable chips keep the same 16 px edge',
    )
    assert.isTrue(
      objectsIn(styles).some(style => style['borderTopWidth'] === '1px' && style['borderTopColor'] === 'border'),
      'a hairline parts the phone’s chips from the list over them',
    )
    assert.isTrue(
      objectsIn(styles).some(style => style['minHeight'] === '44px'),
      'a chip is a 44 px target',
    )
  })

  it('fades the last row of tiles over 16 px into the ground above the search field', async () => {
    const styles = await stylesOf('../src/web/shell/search-screen.ts')
    assert.isTrue(
      objectsIn(styles).some(style => {
        const mask = style['maskImage']
        return style['paddingBottom'] === 2 && typeof mask === 'string' && mask.includes('linear-gradient(to bottom, black calc(100% - 16px), transparent)')
      }),
      'the tile scroll clears its last row by 16 px and fades the edge over the same 16 px',
    )
  })
})

describe('the phone bar and the attention pill measures', () => {
  it('paints the attention count in full red with white digits', async () => {
    const styles = await stylesOf('../../../packages/web-plugin/src/count-badge.ts')
    assert.isTrue(
      hasEntry(styles, '&[data-tone="attention"]', { backgroundColor: 'attention', color: 'attention-fg' }),
      'attention is its own red with white digits',
    )
  })

  it('places the count badge 3 px right and 2 px up, still inside the bar height', async () => {
    const styles = await stylesOf('../src/web/shell/phone-nav.ts')
    assert.isTrue(
      objectsIn(styles).some(style => style['position'] === 'absolute' && style['top'] === '-8px' && style['left'] === '15px'),
      'the badge sits 15 px from the icon left and 8 px above its top edge',
    )
  })

  it('steps a configured app bar aside under a panel that brings its own bottom bar, and back when it closes', async () => {
    const styles = await stylesOf('../src/web/shell/phone-nav.ts')
    assert.isTrue(
      objectsIn(styles).some(style => {
        const ownBar = styleOf(style['body:has(nav[data-panel-bottom-bar]:not(:empty)) &'])
        return styleOf(ownBar?.['&[data-phone-bar-set]'])?.['display'] === 'none'
      }),
      'a configured bar hides only under a panel bar that has content (its phone bar setting is non-empty)',
    )
  })
})
