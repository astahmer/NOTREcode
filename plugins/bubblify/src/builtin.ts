import { BubblifyOptions } from './settings.ts'

/**
 * The `bubblify` built-in entry, as data (the runtime builds the registry entry from it, `distribution-entries.ts`).
 * Off by default (views-and-projects VP2): the shell looks as it does today until a person enables it, and then each
 * layout says whether its bubbles choose the project (VP4).
 */
export const bubblifyBuiltin = {
  id: 'bubblify',
  description:
    'Project bubbles in the rail: All, or one bubble per project, picks the project of panels such as Threads and VCS history.',
  enabledByDefault: false,
  config: BubblifyOptions,
  manifest: { tags: ['ui'] as const, area: 'general' as const, name: 'Bubblify', requires: { plugins: ['threads'] } },
  // The plugin stays lazily imported: a boot never evaluates it until the entry is enabled.
  load: async () => {
    const { bubblifyPlugin } = await import('./index.ts')
    return [bubblifyPlugin()]
  },
}
