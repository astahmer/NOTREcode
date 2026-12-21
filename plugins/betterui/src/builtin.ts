import { BetterUiOptions } from './options.ts'

/**
 * The `betterui` built-in entry, as data. On by default: it spends nothing on its own (no model call, no process), and
 * an agent writes a card only when an answer calls for one. Its instructions add one short paragraph to a thread's
 * context (`instructions: false` turns that off; the cards still draw).
 */
export const betteruiBuiltin = {
  id: 'betterui',
  description: 'Interactive answers: a hidden <!--betterui … --> comment draws as a card with charts, tables, forms and choices that reply.',
  enabledByDefault: true,
  config: BetterUiOptions,
  manifest: { tags: ['ui'] as const, area: 'general' as const, name: 'BetterUI' },
  // The runtime decodes `config` against `BetterUiOptions` before it calls `load` (`builtin()`, packages/runtime).
  load: async (config: BetterUiOptions) => {
    const { betteruiPlugin } = await import('./index.ts')
    return [betteruiPlugin(config)]
  },
}
