import { definePlugin } from '@notrecode/kernel/plugin'
import { contributeUi, type ThemeContribution } from '@notrecode/runtime-contracts/ui'
import { Effect } from 'effect'
import chat from '../palettes/notret3-chat.json' with { type: 'json' }
import defaultPalette from '../palettes/notret3-default.json' with { type: 'json' }
import ember from '../palettes/notret3-ember.json' with { type: 'json' }
import grove from '../palettes/notret3-grove.json' with { type: 'json' }
import iris from '../palettes/notret3-iris.json' with { type: 'json' }
import ocean from '../palettes/notret3-ocean.json' with { type: 'json' }
import { loadPaletteThemes } from './palette.ts'

/**
 * t3code's shape, from `apps/web/src/index.css` @ 4ecc20bc: `--radius: 0.5rem` gives rows and controls `rounded-md`
 * (6 px), popovers `rounded-lg` (8 px), and the composer, the user's message and dialogs `rounded-2xl` (16 px); the
 * interface reads `--font-sans` (Inter, which the web app vendors) at `text-sm` (14 px), metadata at `text-xs` (12 px).
 */
const t3Shape = {
  radii: { sm: '4px', md: '6px', lg: '8px', xl: '16px' },
  fonts: {
    sans: '-apple-system, BlinkMacSystemFont, "Inter Variable", "Segoe UI", system-ui, sans-serif',
    mono: '"SF Mono", "SFMono-Regular", Menlo, Consolas, "Liberation Mono", monospace',
  },
  fontSizes: { sm: '14px', md: '14px' },
} as const

/**
 * The six ported palettes, in the order Settings › Appearance offers them: t3code's own default look first, then its five named themes. The Default document's dark canvas is
 * index.css's true black (`--background: #000`), not the `#0a0a0a` of its palette entry, which only a picked palette wears.
 */
export const themeCatalog: ReadonlyArray<ThemeContribution> = loadPaletteThemes({
  plugin: 'notret3-themes',
  palettes: [
    ['notret3-default', defaultPalette],
    ['notret3-chat', chat],
    ['notret3-grove', grove],
    ['notret3-ocean', ocean],
    ['notret3-ember', ember],
    ['notret3-iris', iris],
  ],
  source: 't3code packages/shared/src/themePalettes.ts @ 4ecc20bc',
  license: 'MIT (Copyright (c) 2026 T3 Tools Inc.)',
  shape: t3Shape,
})

/**
 * The NOTREt3 themes as UI contributions: the page offers each one in Settings › Appearance and paints it from these
 * colours. Turning the plugin off leaves the built-in themes. It adds no operation and loads no code.
 */
export const notret3ThemesPlugin = () =>
  definePlugin({
    id: 'notret3-themes',
    version: '0.1.0',
    setup: Effect.succeed([contributeUi({ plugin: 'notret3-themes', entries: themeCatalog })]),
  })
