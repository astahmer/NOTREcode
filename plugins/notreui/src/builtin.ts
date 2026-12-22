import { NotreUiOptions } from './options.ts'

/**
 * The `notreui` built-in entry, as data. On by default: it spends nothing on its own (no model call, no process), and
 * an agent writes a card only when an answer calls for one. Its instructions add one short paragraph to a thread's
 * context (`instructions: false` turns that off; the cards still draw).
 */
export const notreuiBuiltin = {
  id: 'notreui',
  description: 'Interactive answers: a hidden <!--notreui … --> comment draws as a card with charts, tables, fields and buttons that reply.',
  enabledByDefault: true,
  config: NotreUiOptions,
  manifest: { tags: ['ui'] as const, area: 'general' as const, name: 'NOTREui' },
  // The runtime decodes `config` against `NotreUiOptions` before it calls `load` (`builtin()`, packages/runtime).
  load: async (config: NotreUiOptions) => {
    const { notreuiPlugin } = await import('./index.ts')
    return [notreuiPlugin(config)]
  },
}
