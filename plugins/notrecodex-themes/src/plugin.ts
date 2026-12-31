import { definePlugin } from '@notrecode/kernel/plugin'
import { loadPaletteThemes } from '@notrecode/notret3-themes/palette'
import { contributeUi, type ThemeContribution } from '@notrecode/runtime-contracts/ui'
import { Effect } from 'effect'
import codex from '../palettes/codex.json' with { type: 'json' }

/** The Codex palette, as a Theme UI contribution Settings › Appearance offers and the NOTREcodex pack picks. */
export const themeCatalog: ReadonlyArray<ThemeContribution> = loadPaletteThemes({
  plugin: 'notrecodex-themes',
  palettes: [['codex', codex]],
  source: 'openai/codex @ cfbdbdcc4a6308425c91e70d30fca332f1bdd530 (Catppuccin Mocha/Latte)',
  license: 'Apache-2.0 (Codex); MIT (Catppuccin)',
})

/**
 * The NOTREcodex themes as UI contributions: the page offers the Codex palette in Settings › Appearance and paints it
 * from these colours. Turning the plugin off leaves the built-in themes and every other plugin's themes. It adds no
 * operation and loads no code.
 */
export const notrecodexThemesPlugin = () =>
  definePlugin({
    id: 'notrecodex-themes',
    version: '0.1.0',
    setup: Effect.succeed([contributeUi({ plugin: 'notrecodex-themes', entries: themeCatalog })]),
  })
