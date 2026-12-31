import { defaultAgentCatalog, defaultTools } from '@notrecode/agent-loop/settings'
import { withConfigBuiltin } from '@notrecode/config/builtin'
import type { SerializedTurn } from '@notrecode/models/settings'
import { pluginManagerBuiltin } from '@notrecode/plugin-manager/builtin'
import { type BuiltinPlugin, forSurface, ServerStarts, SurfaceConfig } from '@notrecode/runtime'
import { Schema, type Types } from 'effect'

/** The tools the dev agent may call besides the real ones: the demo plugin's (`demo.write` has an `ask` guard) and its goal tools. */
const demoAgentTools: ReadonlyArray<string> = ['demo.write', 'demo.notify', 'goals.get', 'goals.create', 'goals.complete', 'goals.block', 'goals.extend']

/**
 * The dev app's one agent: every operation a `notre serve` agent starts with (`defaultTools`: the file and shell tools),
 * so a scripted turn drives the real tool path instead of being refused as an unknown tool, plus the demo plugin's for
 * the approval card. Its catalog is `notre serve`'s, behind `tools_search`: naming `tools` alone leaves an agent with no
 * catalog, so a scratch instance could never show a plugin's tool call (a whiteboard drawing) the way a real server does.
 * An operation whose plugin is off (no `--project`: no fs or shell) is filtered out of the model call.
 */
export const devAgent = () => ({
  id: 'default',
  tools: [...defaultTools, ...demoAgentTools],
  deferredTools: defaultAgentCatalog,
})

export interface WebProfileOptions {
  /** The `NOTRECODE_SCRIPTED_MODEL` turns the models entry replays. */
  readonly scriptedTurns: ReadonlyArray<SerializedTurn> | undefined
  /** The project root the file and shell tools resolve in; without one they do not load. */
  readonly project: string | null
  /** Load the test-only offline demo model (`NOTRECODE_OFFLINE_MODEL=1`). */
  readonly offlineModel?: boolean
}

/**
 * The entries the dev app turns on: the ones every server profile does (`notre serve`'s, so the CLI and a scratch page
 * agree on what is enabled), plus the page's own: Settings › Past sessions reads and imports the other harnesses'
 * sessions through `sessions.*`, and Settings › AI accounts calls `ai-accounts.*`. A run without `--project` switches the
 * entries that read one off (`startsOnServer: 'with-project'`).
 */
const webEnabled = (project: string | null, entries: ReadonlyArray<BuiltinPlugin>): Readonly<Record<string, boolean>> => {
  const page = ['ai-accounts', 'sessions']
  const on = new Set([...ServerStarts.ids(entries, { project: project !== null }), ...page])
  return Object.fromEntries([...ServerStarts.ids(entries, { project: true }), ...page].map(id => [id, on.has(id)]))
}

/**
 * The kernel built-ins the web app needs: the distribution's (threads, runs, usage, decisions and the capabilities a
 * server turns on) and the dev app's default agent. The scripted provider lists both ids the dev UI switches a thread's
 * model between; a turn that names none starts on the first. The dev entry passes the demo tool plugin as an extra base
 * plugin; every capability is reached through the same operations the CLI and agents use.
 */
export const webBuiltins =
  (options: WebProfileOptions) =>
  (distribution: ReadonlyArray<BuiltinPlugin>): ReadonlyArray<BuiltinPlugin> => {
    const models: Types.Mutable<Record<string, Schema.Json>> = {}
    const agentLoop: Types.Mutable<Record<string, Schema.Json>> = { agents: [devAgent()] }
    if (options.scriptedTurns !== undefined) {
      models['scripted'] = { turns: Schema.decodeUnknownSync(Schema.Json)(options.scriptedTurns), models: ['default', 'alt'] }
      agentLoop['modelRoute'] = { model: 'scripted/default', account: null, effort: null }
    }
    if (options.offlineModel === true) models['offline'] = true

    const entries = [...distribution, pluginManagerBuiltin]
    return withConfigBuiltin(
      forSurface(entries, {
        enabled: webEnabled(options.project, entries),
        config: { models: SurfaceConfig.forced(models), 'agent-loop': SurfaceConfig.defaults(agentLoop) },
      }),
    )
  }
