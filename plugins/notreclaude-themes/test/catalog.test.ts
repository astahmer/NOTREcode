import { describe, expect, it } from '@effect/vitest'
import { ThemeColors } from '@notrecode/design/theme'
import { selectionCeiling, selectionColors, selectionFloor, themeNames } from '@notrecode/design/tokens'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { definePlugin } from '@notrecode/kernel/plugin'
import { uiContributions, UiContribution } from '@notrecode/runtime-contracts/ui-contribution'
import { themeCatalog as dshfilesThemes } from '@notrecode/themes'
import { Effect, Schema } from 'effect'
import { notreclaudeThemesBuiltin } from '../src/builtin.ts'
import { themeCatalog } from '../src/catalog.ts'

const schemes = ['light', 'dark'] as const

/** The layout's place in a real kernel: it registers `ui.contributions`, and every plugin adds its entries to it. */
const uiBase = definePlugin({
  id: 'ui-base',
  version: '1.0.0',
  operations: [uiContributions],
  setup: Effect.succeed([contribute(uiContributions).impl({ name: 'base', strength: 'default', run: () => Effect.succeed([]) })]),
})

const contributed = Effect.gen(function* () {
  const [plugin] = yield* Effect.promise(() => notreclaudeThemesBuiltin.load())
  if (plugin === undefined) return []
  const kernel = yield* makeKernel([uiBase, plugin])
  return yield* kernel.invoke(uiContributions, {})
}).pipe(Effect.scoped)

describe('the NOTREclaude themes', () => {
  it.effect('are off by default and register the six themes in the kernel under the pack’s ids', () =>
    Effect.gen(function* () {
      expect(notreclaudeThemesBuiltin.enabledByDefault).toBe(false)
      const entries = (yield* contributed).filter(entry => entry._tag === 'Theme' && entry.plugin === 'notreclaude-themes')
      expect(entries.map(entry => (entry._tag === 'Theme' ? entry.id : ''))).toEqual([
        'notreclaude-dark',
        'notreclaude-light',
        'notreclaude-daltonized-dark',
        'notreclaude-daltonized-light',
        'notreclaude-ansi-dark',
        'notreclaude-ansi-light',
      ])
    }),
  )

  it('declares each theme for its own light or dark scheme, and no other', () => {
    expect(
      themeCatalog.map(theme => ({
        id: theme.id,
        title: theme.title,
        light: theme.light !== undefined,
        dark: theme.dark !== undefined,
      })),
    ).toEqual([
      { id: 'notreclaude-dark', title: 'Dark', light: false, dark: true },
      { id: 'notreclaude-light', title: 'Light', light: true, dark: false },
      { id: 'notreclaude-daltonized-dark', title: 'Dark, colour-blind friendly', light: false, dark: true },
      { id: 'notreclaude-daltonized-light', title: 'Light, colour-blind friendly', light: true, dark: false },
      { id: 'notreclaude-ansi-dark', title: 'Dark, terminal colours', light: false, dark: true },
      { id: 'notreclaude-ansi-light', title: 'Light, terminal colours', light: true, dark: false },
    ])
  })

  it('every theme is quiet, like Claude Code: grey identity tones and one focus line', () => {
    expect(themeCatalog.filter(theme => theme.quiet !== true).map(theme => theme.id)).toEqual([])
  })

  it('every theme is a UI contribution any client decodes, with provenance, under an id no built-in or plugins/themes takes', () => {
    for (const { provenance, ...theme } of themeCatalog) {
      expect(Schema.decodeUnknownSync(UiContribution)(theme)).toEqual(theme)
      expect(provenance.source).not.toBe('')
      expect(provenance.license).not.toBe('')
    }
    const taken = new Set<string>([...themeNames, ...dshfilesThemes.map(theme => theme.id)])
    expect(themeCatalog.filter(theme => taken.has(theme.id))).toEqual([])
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

  it('selected text stands off every surface, never harshly on a light page, and keeps its text at 4.5:1, in every scheme of every theme', () => {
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
