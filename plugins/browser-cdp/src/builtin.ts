import { BrowserCdpSettings } from './settings.ts'

/**
 * The `browser-cdp` built-in entry, as data: one more browser for the Browser panel, a Chrome that already runs. Off by
 * default, and only a person says which browser it is and whether its sign-ins are used.
 */
export const browserCdpBuiltin = {
  id: 'browser-cdp',
  description:
    'Opens thread pages in a Chrome that already runs, over the Chrome DevTools Protocol: the one on your own computer through a tunnel, one in a container, or a hosted one. Pages open in a private window, without your sign-ins, unless you choose your own profile.',
  enabledByDefault: false,
  config: BrowserCdpSettings,
  personSettings: ['enabled', 'endpoint', 'profile'],
  manifest: {
    name: 'Browser over CDP',
    tags: ['agents'] as const,
    area: 'models' as const,
    requires: { plugins: ['agent-browser'] },
    capabilities: { operations: [], permissions: ['net'] as const },
  },
  // Imported lazily: a boot with the entry off never evaluates the plugin.
  load: async (config: BrowserCdpSettings) => {
    const { browserCdpPlugin } = await import('./plugin.ts')
    return [browserCdpPlugin(config)]
  },
}
