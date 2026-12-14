import { whenLoaded } from '@notrecode/kernel/when-loaded'
import type { Plugin } from '@notrecode/kernel/plugin'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { Effect, type Types } from 'effect'
import { entries as catalogRows } from './exposures.ts'
import type { McpPluginOptions } from './plugin.ts'
import { McpConfig } from './settings.ts'

/**
 * The harness catalog's mcp rows ride on this entry's setup, contributed here rather than from `plugin.ts`: every mcp unit
 * test loads that module, and pulling the contribution helpers into it would grow the fan-in past its cap (G15).
 * `version` and `operations` stay getters: setup adds one operation per tool of each configured server, and a copy taken
 * here would keep the static list, leaving those tools' contributions on unknown operations.
 */
const withCatalog = <R>(plugin: Plugin<R>): Plugin<R> => ({
  id: plugin.id,
  get version() {
    return plugin.version
  },
  get operations() {
    return plugin.operations ?? []
  },
  setup: Effect.map(plugin.setup, contributions => [...contributions, whenLoaded(exposeTools({ name: 'mcp-catalog', defaults: true, entries: catalogRows }))]),
})

/**
 * The `mcp` built-in entry, as data (the runtime builds the registry entry from it, `distribution-entries.ts`). Imported
 * lazily: its MCP client and server modules load only when a server is configured or `notre mcp` runs.
 */
export const mcpBuiltin = {
  id: 'mcp',
  description: 'Tool exposure (tools.list), MCP servers as mcp.<server>.<tool> operations (mcp.servers.*), events.watch, and the MCP endpoint.',
  enabledByDefault: true,
  config: McpConfig,
  manifest: {
    tags: ['integrations', 'agents'] as const,
    area: 'models' as const,
    hosts: ['mcp'] as const,
    capabilities: { operations: ['mcp.*', 'tools.*', 'events.*'] },
  },
  load: async (config: McpConfig) => {
    const options: Types.Mutable<McpPluginOptions> = {}
    if (config.connectTimeoutSeconds !== undefined) options.connectTimeout = `${config.connectTimeoutSeconds} seconds`
    if (config.retainEvents !== undefined) options.retainEvents = config.retainEvents
    if (config.defaultExposures !== undefined) options.defaultExposures = config.defaultExposures
    if (config.callerWrites !== undefined) options.callerWrites = config.callerWrites
    if (config.surface !== undefined) options.surfaces = { mcp: config.surface }

    return [withCatalog((await import('./plugin.ts')).mcpPlugin(options))]
  },
}
