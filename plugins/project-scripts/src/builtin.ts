import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { Effect } from 'effect'
import { ProjectScriptsOptions } from './settings.ts'

/**
 * The `project-scripts` built-in entry, as data (the runtime builds it with its own `builtin()`). On by default: it spends
 * nothing until a person runs a script, and its list is empty until a project declares one.
 */
export const projectScriptsBuiltin = {
  id: 'project-scripts',
  description: "A project’s run actions (Dev, Test, Storybook): one press, palette row or `notre scripts run dev` starts it in the background.",
  enabledByDefault: true,
  config: ProjectScriptsOptions,
  manifest: {
    tags: ['ui', 'integrations'] as const,
    area: 'general' as const,
    name: 'Project scripts',
    capabilities: { operations: ['projectScripts.list', 'projectScripts.run', 'projectScripts.stop'] },
    permissions: ['process'] as const,
  },
  load: async (config: ProjectScriptsOptions) => {
    const [{ makeProjectScriptsPlugin }, exposures] = await Promise.all([import('./plugin.ts'), import('./exposures.ts')])
    const plugin = makeProjectScriptsPlugin(config)
    const exposure = whenLoaded(exposeTools({ name: 'project-scripts', entries: exposures.projectScriptsExposureEntries }))
    return [
      definePlugin({
        id: plugin.id,
        version: plugin.version,
        operations: plugin.operations ?? [],
        setup: Effect.map(plugin.setup, contributions => [...contributions, exposure]),
      }),
    ]
  },
}
