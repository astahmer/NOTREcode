import { ProjectScopeOptions } from './settings.ts'

/**
 * The `project-scope` built-in entry, as data (the runtime builds the registry entry from it, `distribution-entries.ts`).
 * Off by default (views-and-projects VP2): the shell looks as it does today until a person turns it on, and then each
 * layout says whether its bubbles choose the project (VP4).
 */
export const projectScopeBuiltin = {
  id: 'project-scope',
  description:
    'Project bubbles in the rail: All and one bubble per project choose the project of the views that follow one (Threads, VCS history), whose own project pickers hide while a layout turns scope on.',
  enabledByDefault: false,
  config: ProjectScopeOptions,
  manifest: { tags: ['ui'] as const, area: 'general' as const, name: 'Project scope', requires: { plugins: ['threads'] } },
  // The plugin stays lazily imported: a boot never evaluates it until the entry is enabled.
  load: async () => {
    const { projectScopePlugin } = await import('./index.ts')
    return [projectScopePlugin()]
  },
}
