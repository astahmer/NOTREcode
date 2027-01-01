import { describe, expect, it } from '@effect/vitest'
import { ThemeColors } from '@notrecode/design/theme'
import { selectionCeiling, selectionColors, selectionFloor, themeNames } from '@notrecode/design/tokens'
import { PaletteDocument } from '@notrecode/notret3-themes/palette'
import { UiContribution } from '@notrecode/runtime-contracts/ui-contribution'
import { themeCatalog as sharedThemes } from '@notrecode/themes'
import { Schema } from 'effect'
import codex from '../palettes/codex.json' with { type: 'json' }
import { themeCatalog } from '../src/index.ts'

const schemes = ['light', 'dark'] as const

describe('the NOTREcodex palette', () => {
  it('decodes the Codex palette with PaletteDocument and maps it into both schemes', () => {
    const document = Schema.decodeUnknownSync(PaletteDocument)(codex)
    expect(document.name).toBe('Codex')
    expect(document.appearance).toBe('dark')
    expect(document.canvas).toBe('#1e1e2e')
    expect(document.accent).toBe('#63a8f8')
    expect(document.variants?.light?.['canvas']).toBe('#eff1f5')
    expect(themeCatalog.map(theme => [theme.id, theme.title])).toEqual([['codex', 'Codex']])
    const [theme] = themeCatalog
    if (theme === undefined) throw new Error('the loader returned no theme')
    expect(theme.plugin).toBe('notrecodex-themes')
    expect(theme.dark?.colors.bg).toBe('#1e1e2e')
    expect(theme.dark?.colors.accent).toBe('#63a8f8')
    expect(theme.dark?.colors.danger).toBe('#f38ba8')
    expect(theme.dark?.colors.warning).toBe('#c4a767')
    expect(theme.light?.colors.bg).toBe('#eff1f5')
    expect(theme.light?.colors.accent).toBe('#1c64c8')
    expect(theme.light?.colors.warning).toBe('#8b6214')
    expect(theme.syntax?.keyword).toBe('#cba6f7')
    const { provenance, ...entry } = theme
    expect(provenance.source).toContain('openai/codex')
    expect(provenance.source).toContain('cfbdbdcc')
    expect(provenance.license).toContain('Apache-2.0')
    expect(provenance.license).toContain('MIT')
    expect(Schema.decodeUnknownSync(UiContribution)(entry)).toEqual(entry)
  })

  it('keeps the Codex id unique against plugins/themes and the built-in theme names', () => {
    const taken = new Set<string>([...themeNames, ...sharedThemes.map(theme => theme.id)])
    expect(themeCatalog.filter(theme => taken.has(theme.id))).toEqual([])
  })

  it('every text role keeps 4.5:1, rings and field edges 3:1, and selection stands off its surfaces', () => {
    const surfaces = ['bg', 'bg-sidebar', 'bg-raised', 'bg-muted', 'bg-code'] as const
    const low = themeCatalog.flatMap(theme =>
      schemes.flatMap(scheme => {
        const colors = theme[scheme]?.colors
        if (colors === undefined) return [`${theme.id} ${scheme}: paints no colours`]
        const paint: Readonly<Record<string, string | undefined>> = ThemeColors.semantic({ scheme, roles: colors })
        const found = ThemeColors.contrastReport(scheme, ThemeColors.semantic({ scheme, roles: colors })).map(pair => `${theme.id} ${scheme}: ${pair}`)
        const selected = paint[selectionColors.background]
        const ink = paint[selectionColors.text]
        if (selected === undefined || ink === undefined) return [...found, `${theme.id} ${scheme}: paints no selection`]
        return [
          ...found,
          ...surfaces.flatMap(surface => {
            const surfaceColor = paint[surface] ?? ''
            const ratio = ThemeColors.contrast(selected, surfaceColor)
            const harsh = scheme === 'light' && ratio > selectionCeiling
            return ratio >= selectionFloor[scheme] && !harsh ? [] : [`${theme.id} ${scheme}: selection on ${surface} ${ratio.toFixed(2)}:1`]
          }),
          ...(ThemeColors.contrast(ink, selected) >= 4.5 ? [] : [`${theme.id} ${scheme}: selection text ${ThemeColors.contrast(ink, selected).toFixed(2)}:1`]),
        ]
      }),
    )
    expect(low).toEqual([])
  })
})
