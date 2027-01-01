import { Schema } from 'effect'

const SidebarOptions = Schema.Struct({})

/**
 * The `notret3-sidebar` built-in entry, as data. Off by default so the NOTREt3 pack turns it on; with the plugin off the
 * pack's layout falls back to the core thread list in the left dock.
 */
export const sidebarBuiltin = {
  id: 'notret3-sidebar',
  description:
    "A thread sidebar in t3code's shape: a search row with filter and new-thread buttons, two-line thread rows (project and time or status, then the title and where it runs) and Snoozed and Settled rows at its foot.",
  enabledByDefault: false,
  config: SidebarOptions,
  manifest: { tags: ['ui'] as const, area: 'general' as const, name: 'Thread sidebar (t3code)', requires: { plugins: ['threads'] } },
  // The plugin stays lazily imported: a boot never evaluates it until the entry is enabled.
  load: async () => {
    const { sidebarPlugin } = await import('./index.ts')
    return [sidebarPlugin()]
  },
}
