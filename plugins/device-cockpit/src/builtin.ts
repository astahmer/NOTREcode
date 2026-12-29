import { Schema } from 'effect'

/** Device Cockpit keeps its own settings in its data folder, so the entry itself takes no options. */
const DeviceCockpitConfig = Schema.Struct({})
type DeviceCockpitConfig = typeof DeviceCockpitConfig.Type

/**
 * The `device-cockpit` built-in entry, as data. Off by default: it downloads and runs outside tools and spends machine
 * time (`xcrun`, `adb`, the device hub, `npm` and the Android phone helper), which a person chooses to spend. Turning it
 * on only loads the plugin: nothing is downloaded and no process starts until the person agrees in Device setup, and
 * agents get no device tool until agent access is turned on too.
 */
export const deviceCockpitBuiltin = {
  id: 'device-cockpit',
  description: 'iOS Simulators and Android devices beside a NOTREcode thread, live and touchable, with agents able to drive them too.',
  enabledByDefault: false,
  config: DeviceCockpitConfig,
  manifest: {
    name: 'Device Cockpit',
    tags: ['ui', 'agents', 'integrations'] as const,
    area: 'general' as const,
    requires: { plugins: ['threads'] },
    capabilities: { operations: ['deviceCockpit.*', 'device.*'], permissions: ['fs', 'net', 'process'] as const },
  },
  // Imported lazily: a boot with the entry off never evaluates the plugin, its hub, its platform layers or its views.
  load: async (_config: DeviceCockpitConfig) => {
    const { deviceCockpitPlugin } = await import('./plugin.ts')
    return [deviceCockpitPlugin]
  },
}
