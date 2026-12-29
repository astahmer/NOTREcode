import { SharedPanelsOptions } from './options.ts'

/**
 * The `shared-panels` built-in entry, as data. On by default: a panel another plugin shares keeps what people set in it,
 * across reloads and devices, and nothing runs until a panel is opened.
 */
export const sharedPanelsBuiltin = {
  id: 'shared-panels',
  description: 'Panels keep what people set in them, the same on every device and for everyone in the thread.',
  enabledByDefault: true,
  config: SharedPanelsOptions,
  manifest: {
    tags: ['ui'] as const,
    area: 'general' as const,
    name: 'Shared panels',
    capabilities: { operations: ['sharedPanels.*'] },
  },
  // Imported lazily: a boot never evaluates the plugin until the entry is enabled.
  load: async (config: SharedPanelsOptions) => [(await import('./plugin.ts')).sharedPanelsPlugin(config)],
}
