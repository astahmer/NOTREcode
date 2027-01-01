import { describe, expect, it } from '@effect/vitest'
import { ThemeColors } from '@notrecode/design/theme'
import { selectionCeiling, selectionColors, selectionFloor, themeNames } from '@notrecode/design/tokens'
import { UiContribution } from '@notrecode/runtime-contracts/ui-contribution'
import { themeCatalog as sharedThemes } from '@notrecode/themes'
import { Schema } from 'effect'
import { themeCatalog } from '../src/index.ts'

const schemes = ['light', 'dark'] as const

describe('the NOTREt3 theme catalog', () => {
  it('ports t3code\'s default look and its five palettes under notret3- ids, each with a light and a dark scheme', () => {
    expect(themeCatalog.map(theme => [theme.id, theme.title])).toEqual([
      ['notret3-default', 'Default'],
      ['notret3-chat', 'Chat'],
      ['notret3-grove', 'Grove'],
      ['notret3-ocean', 'Ocean'],
      ['notret3-ember', 'Ember'],
      ['notret3-iris', 'Iris'],
    ])
    for (const theme of themeCatalog) {
      expect(theme.light?.colors).toBeDefined()
      expect(theme.dark?.colors).toBeDefined()
      expect(theme.light?.decoration).toBeUndefined()
      expect(theme.dark?.decoration).toBeUndefined()
    }
  })

  it("paints t3code's true-black dark canvas and wears its radii and Inter type", () => {
    const fallback = themeCatalog.find(theme => theme.id === 'notret3-default')
    expect(fallback?.dark?.colors.bg).toBe('#000000')
    for (const theme of themeCatalog) {
      expect(theme.shape?.radii).toEqual({ sm: '4px', md: '6px', lg: '8px', xl: '16px' })
      expect(theme.shape?.fonts?.sans).toContain('"Inter Variable"')
      expect(theme.shape?.fontSizes).toEqual({ sm: '14px', md: '14px' })
    }
    expect(ThemeColors.css({ id: 'notret3-default', dark: fallback?.dark?.colors, shape: fallback?.shape })).toContain('--notre-radius-xl:16px;')
  })

  it('keeps every id unique against plugins/themes and the built-in theme names', () => {
    const taken = new Set<string>([...themeNames, ...sharedThemes.map(theme => theme.id)])
    expect(themeCatalog.filter(theme => taken.has(theme.id))).toEqual([])
  })

  it('decodes as a UI contribution with provenance and shifts no T3 branding', () => {
    for (const { provenance, ...theme } of themeCatalog) {
      expect(Schema.decodeUnknownSync(UiContribution)(theme)).toEqual(theme)
      expect(theme.plugin).toBe('notret3-themes')
      expect(provenance.source).toContain('4ecc20bc')
      expect(provenance.license).toContain('MIT')
      expect(JSON.stringify(theme)).not.toMatch(/T3 Code|T3 Chat/u)
    }
    for (const theme of themeCatalog) {
      for (const scheme of schemes) {
        const colors = theme[scheme]?.colors
        expect(colors).toBeDefined()
        for (const [role, value] of Object.entries(colors ?? {})) {
          expect(value, `${theme.id} ${scheme} ${role}`).toMatch(/^#[0-9a-f]{6}$/u)
        }
      }
    }
  })

  it('every text role keeps 4.5:1, and rings and field edges 3:1, in every scheme of every theme', () => {
    const low = themeCatalog.flatMap(theme =>
      schemes.flatMap(scheme => {
        const colors = theme[scheme]?.colors
        if (colors === undefined) return []
        return ThemeColors.contrastReport(scheme, ThemeColors.semantic({ scheme, roles: colors })).map(pair => `${theme.id} ${scheme}: ${pair}`)
      }),
    )
    expect(low).toEqual([])
  })

  it('selected text stands off every surface, never harshly on a light page, and keeps its text at 4.5:1', () => {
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
            const surfaceColor = paint[surface] ?? ''
            const ratio = ThemeColors.contrast(selected, surfaceColor)
            const harsh = scheme === 'light' && ratio > selectionCeiling
            return ratio >= selectionFloor[scheme] && !harsh ? [] : [`${theme.id} ${scheme}: selection on ${surface} ${ratio.toFixed(2)}:1`]
          }),
          ...(text >= 4.5 ? [] : [`${theme.id} ${scheme}: selection text ${text.toFixed(2)}:1`]),
        ]
      }),
    )
    expect(low).toEqual([])
  })
})
