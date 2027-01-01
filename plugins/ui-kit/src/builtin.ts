import { Schema } from 'effect'

/**
 * The `ui-kit` built-in entry, as data (the runtime builds the registry entry from it, `distribution-entries.ts`).
 * Off by default: a design tool for whoever builds views. Once on, the UI kit panel opens from the palette and its one
 * query (`kit.catalog`) joins the tool list.
 */
export const uiKitBuiltin = {
  id: 'ui-kit',
  description: 'The UI kit panel: every shared component in its variants and states, and every design token, searchable.',
  enabledByDefault: false,
  config: Schema.Struct({}),
  manifest: { tags: ['ui'] as const, area: 'general' as const, name: 'UI kit', capabilities: { operations: ['kit.*'] } },
  load: async () => {
    const { uiKitPlugin } = await import('./plugin.ts')
    return [uiKitPlugin()]
  },
}
