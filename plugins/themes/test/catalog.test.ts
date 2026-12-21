import { describe, expect, it } from '@effect/vitest'
import { ThemeColors } from '@notrecode/design/theme'
import { selectionColors, themeNames } from '@notrecode/design/tokens'
import { UiContribution } from '@notrecode/runtime-contracts/ui-contribution'
import { Schema } from 'effect'
import manifest from '../package.json' with { type: 'json' }
import { themeCatalog } from '../src/index.ts'

const schemes = ['light', 'dark'] as const

describe('the themes catalog', () => {
  it('ports every dshfiles theme notrecode has no built-in for (four presets, Dracula, the seventeen gallery themes) and adds Glyph Reef', () => {
    expect(themeCatalog.map(theme => theme.id)).toEqual([
      'neutral',
      'warm-contrast',
      'slate-blue',
      'moss',
      'dracula',
      'honu-lagoon',
      'koi-mosaic',
      'koi-pond',
      'halftone',
      'plotter-tide',
      'dither-dunes',
      'paper-garden',
      'night-reef',
      'glyph-reef',
      'snow-pines',
      'braille-stars',
      'teletext-clouds',
      'vector-range',
      'departure-board',
      'blueprint',
      'deep-water',
      'aurora',
      'ember',
    ])
  })

  it('every theme is a UI contribution any client decodes, under an id no built-in theme takes', () => {
    for (const theme of themeCatalog) expect(Schema.decodeUnknownSync(UiContribution)(theme)).toEqual(theme)
    const builtIn = new Set<string>(themeNames)
    expect(themeCatalog.filter(theme => builtIn.has(theme.id))).toEqual([])
  })

  it('every text role keeps 4.5:1, and rings and field edges 3:1, in every scheme of every theme', () => {
    const low = themeCatalog.flatMap(theme =>
      schemes.flatMap(scheme => {
        const colors = theme[scheme]?.colors
        if (colors === undefined) return []
        return ThemeColors.contrastReport(ThemeColors.semantic({ scheme, roles: colors })).map(pair => `${theme.id} ${scheme}: ${pair}`)
      }),
    )
    expect(low).toEqual([])
  })

  // Issue #40: selected text vanished on a dark navy theme's composer (a 12 % accent wash at 1.0:1). The page paints
  // `selectionColors` under `::selection`, so each theme's own values for that pair are what a reader sees.
  it('selected text stands 3:1 off every surface and keeps its text at 4.5:1, in every scheme of every theme', () => {
    const surfaces = ['bg', 'bg-sidebar', 'bg-raised', 'bg-muted', 'bg-code'] as const
    const low = themeCatalog.flatMap(theme =>
      schemes.flatMap(scheme => {
        const colors = theme[scheme]?.colors
        if (colors === undefined) return []
        const paint: Readonly<Record<string, string | undefined>> = ThemeColors.semantic({ scheme, roles: colors })
        const selected = paint[selectionColors.background]
        const ink = paint[selectionColors.text]
        if (selected === undefined || ink === undefined) return [`${theme.id} ${scheme}: paints no selection`]
        const text = ThemeColors.contrast(ink, selected)
        return [
          ...surfaces.flatMap(surface => {
            const ratio = ThemeColors.contrast(selected, paint[surface] ?? '')
            return ratio >= 3 ? [] : [`${theme.id} ${scheme}: selection on ${surface} ${ratio.toFixed(2)}:1`]
          }),
          ...(text >= 4.5 ? [] : [`${theme.id} ${scheme}: selection text ${text.toFixed(2)}:1`]),
        ]
      }),
    )
    expect(low).toEqual([])
  })

  it("draws every decoration from one of this package's ./ui exports, so the page can load it", () => {
    const exported = new Set(Object.keys(manifest.exports).map(key => `@notrecode/themes/${key.slice(2)}`))
    const missing = themeCatalog.flatMap(theme =>
      schemes.flatMap(scheme => {
        const module = theme[scheme]?.decoration?.module
        return module === undefined || exported.has(module) ? [] : [`${theme.id} ${scheme}: ${module}`]
      }),
    )
    expect(missing).toEqual([])
  })
})
