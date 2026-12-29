import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { definePlugin, type Plugin, provideSetup } from '@notrecode/kernel/plugin'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { LaunchPriority } from '@notrecode/host'
import { runtimeHome } from '@notrecode/runtime-contracts/profile'
import { Effect } from 'effect'
import type { AgentRuntimesConfig } from './builtin.ts'
import { entries as catalogRows } from './exposures.ts'
import {
  antigravityRuntime,
  claudeCodeRuntime,
  CliLedger,
  codexRuntime,
  commandcodeRuntime,
  copilotRuntime,
  keeperPlugin,
  McpGateway,
  McpGatewayServers,
  opencodeRuntime,
  piRuntime,
  PlainChatRoot,
  protocolsLayer,
  vibeRuntime,
} from './index.ts'

/** The `agent-runtimes` entry's plugins: one runtime per official CLI, and the keeper registry they share. */
const entryPlugins = (config: AgentRuntimesConfig) => {
  // Opt-in for every runtime: the same install runs on whichever worker holds the turn's account, and none by default.
  const setup = config.remoteSetup === undefined ? {} : { remoteSetup: [...config.remoteSetup] }
  // Every one of them runs a remote turn under the same limit (unset leaves each runtime's own default) and loads the
  // person's global instructions or not alike.
  const remoteLimit = config.remoteTurnTimeoutMs === undefined ? {} : { remoteTurnTimeoutMs: config.remoteTurnTimeoutMs }
  const stallLimit = config.remoteStallMs === undefined ? {} : { remoteStallMs: config.remoteStallMs }
  const keeperLimit = {
    ...(config.keeperAttachTimeoutMs === undefined ? {} : { keeperAttachTimeoutMs: config.keeperAttachTimeoutMs }),
    ...(config.keeperLostMs === undefined ? {} : { keeperLostMs: config.keeperLostMs }),
    ...(config.keeperProgram === undefined ? {} : { keeperProgram: config.keeperProgram }),
  }
  // Every runtime launches its CLI at this niceness, and the whole command tree under it inherits it (`LaunchPriority`).
  const priority = { launchPriority: LaunchPriority.chosen(config.processPriority) }
  const turnOptions = {
    globalInstructions: config.globalInstructions,
    waitForSignIn: config.waitForSignIn,
    quotaResume: config.quotaResume,
    handoverRetry: config.handoverRetry,
    ...remoteLimit,
    ...stallLimit,
    ...keeperLimit,
    ...priority,
    ...(config.unreadRetryMs === undefined ? {} : { unreadRetryMs: config.unreadRetryMs }),
    ...(config.unreadMailMaxAgeMs === undefined ? {} : { unreadMailMaxAgeMs: config.unreadMailMaxAgeMs }),
    ...(config.unreadMailSkips === undefined ? {} : { unreadMailSkips: config.unreadMailSkips }),
  }
  // Warm sessions are Claude Code's alone (one CLI that reads many turns on its stdin).
  const idleLimit = config.claudeIdleMs === undefined ? {} : { claudeIdleMs: config.claudeIdleMs }
  const cacheWarm = {
    ...(config.claudeCacheWarmMs === undefined ? {} : { claudeCacheWarmMs: config.claudeCacheWarmMs }),
    ...(config.claudeCacheWarmMinTokens === undefined ? {} : { claudeCacheWarmMinTokens: config.claudeCacheWarmMinTokens }),
  }
  const pinLimit = config.claudeBackgroundPinMs === undefined ? {} : { claudeBackgroundPinMs: config.claudeBackgroundPinMs }
  const detach = config.claudeDetachAfterMs === undefined ? {} : { claudeDetachAfterMs: config.claudeDetachAfterMs }
  const summary = config.claudeSummaryWords === undefined ? {} : { claudeSummaryWords: config.claudeSummaryWords }
  const piLimit = config.piCommandLimitMs === undefined ? {} : { piCommandLimitMs: config.piCommandLimitMs }
  const leftoverLimit = config.antigravityWaitMs === undefined ? {} : { antigravityWaitMs: config.antigravityWaitMs }
  const unansweredLimit = {
    ...(config.claudeUnansweredMs === undefined ? {} : { claudeUnansweredMs: config.claudeUnansweredMs }),
    ...(config.claudeWakeIdleMs === undefined ? {} : { claudeWakeIdleMs: config.claudeWakeIdleMs }),
  }
  const outputNotice = {
    ...(config.backgroundOutputNotice === undefined ? {} : { backgroundOutputNotice: config.backgroundOutputNotice }),
    ...(config.backgroundOutputLimitMb === undefined ? {} : { backgroundOutputLimitMb: config.backgroundOutputLimitMb }),
    ...(config.backgroundOutputLowDiskMb === undefined ? {} : { backgroundOutputLowDiskMb: config.backgroundOutputLowDiskMb }),
    ...(config.backgroundOutputLowDiskFileMb === undefined ? {} : { backgroundOutputLowDiskFileMb: config.backgroundOutputLowDiskFileMb }),
    ...(config.backgroundOutputCheckMs === undefined ? {} : { backgroundOutputCheckMs: config.backgroundOutputCheckMs }),
  }
  const warmCap = config.maxWarmIdleSessions === undefined ? {} : { maxWarmIdleSessions: config.maxWarmIdleSessions }
  const compactWindow = config.claudeCompactWindow === undefined ? {} : { claudeCompactWindow: config.claudeCompactWindow }
  const claudeOptions = {
    ...turnOptions,
    claudeSessions: config.claudeSessions,
    claudeBuiltinSubagents: config.claudeBuiltinSubagents,
    claudePruneTools: config.claudePruneTools,
    claudeNonessentialTraffic: config.claudeNonessentialTraffic,
    claudePassUnmatchedGlobs: config.claudePassUnmatchedGlobs,
    claudeAiSkillsByName: config.claudeAiSkillsByName,
    ...compactWindow,
    ...(config.claudeCompactWindowTrial === undefined ? {} : { claudeCompactWindowTrial: config.claudeCompactWindowTrial }),
    ...(config.claudeOutputCap === undefined ? {} : { claudeOutputCap: config.claudeOutputCap }),
    ...(config.claudeOutputCapTrial === undefined ? {} : { claudeOutputCapTrial: config.claudeOutputCapTrial }),
    ...(config.claudeOutputCapTrialMinCuts === undefined ? {} : { claudeOutputCapTrialMinCuts: config.claudeOutputCapTrialMinCuts }),
    ...(config.claudeOutputCapTrialReadShare === undefined ? {} : { claudeOutputCapTrialReadShare: config.claudeOutputCapTrialReadShare }),
    ...idleLimit,
    ...cacheWarm,
    ...pinLimit,
    ...detach,
    ...summary,
    ...unansweredLimit,
    ...outputNotice,
    ...warmCap,
    ...(config.codexProjectDocBytes === undefined ? {} : { codexProjectDocBytes: config.codexProjectDocBytes }),
  }
  // The config Schema decodes `auth` with `oidc` as its default, so a profile that sets nothing bills the subscription.
  const auth = config.auth
  // The model a CLI runs when nothing names one (`agent-runtimes.models`); a CLI with none keeps its own default.
  const modelOf = (agent: string): { readonly model?: string } => {
    const model = config.models?.[agent]
    return model === undefined ? {} : { model }
  }
  /**
   * The gateway reaches this installation, whose home is known only once the runtime resolved it at setup; the CLI
   * processes a turn starts are written down under the same home, so the next start stops what a killed server left. A
   * plain chat (a thread with no folder) runs its CLI in a directory of its own under the home, never the server's. The
   * protocols these runtimes resolve are declared once here: a distribution that ships another CLI swaps this layer for
   * `withProtocols([itsProtocol])`, which keeps them and adds its own.
   */
  const homed = <R>(plugin: Plugin<R>, gateway: boolean) => {
    const withProtocols = provideSetup(plugin, protocolsLayer)
    return definePlugin({
      id: withProtocols.id,
      version: withProtocols.version,
      operations: withProtocols.operations ?? [],
      setup: Effect.flatMap(runtimeHome, home => {
        const homedSetup = withProtocols.setup.pipe(Effect.provideService(CliLedger, { home }), Effect.provideService(PlainChatRoot, `${home}/chats`))
        // Started the way this server starts `notre` itself: a service manager's `PATH` often holds no `notre`.
        return gateway && config.mcpGateway
          ? Effect.flatMap(
              McpGatewayServers.of(home, {
                shellHook: config.shellHook,
                shellHookWait: config.shellHookWaitSeconds,
                shellHookTrust: config.codexHookTrust,
                overHttp: config.mcpGatewayTransport === 'http',
              }),
              mcp => Effect.provideService(homedSetup, McpGateway, mcp),
            )
          : homedSetup
      }),
    })
  }
  return [
    homed(claudeCodeRuntime({ ...modelOf('claude-code'), ...claudeOptions, ...setup }), true),
    homed(codexRuntime({ ...modelOf('codex'), ...turnOptions, ...setup }), true),
    homed(copilotRuntime({ ...modelOf('copilot'), ...turnOptions, ...setup }), false),
    // Command Code is keyed: it leases an `api/commandcode` account and never runs on an ambient key or `cmd login`, so it
    // takes neither the subscription `auth` mode nor a worker (`remoteSetup`): its key is set in the child here.
    homed(commandcodeRuntime({ ...modelOf('commandcode'), ...turnOptions }), false),
    homed(opencodeRuntime({ ...modelOf('opencode'), ...turnOptions, ...setup }), true),
    homed(piRuntime({ ...modelOf('pi'), ...turnOptions, ...piLimit, ...setup }), false),
    homed(antigravityRuntime({ ...modelOf('antigravity'), ...turnOptions, ...leftoverLimit, ...setup }), false),
    homed(vibeRuntime({ auth, ...modelOf('vibe'), ...turnOptions, ...setup }), false),
    // The keeper registry these runtimes share: the draining `notre serve` hands their CLI turns over through it.
    keeperPlugin(),
  ]
}

/**
 * The harness catalog's agent-runtimes rows ride on the first plugin this entry builds, contributed here rather than
 * from the runtime plugins themselves: this module is imported lazily by the entry, so the plugin modules every
 * agent-runtimes unit test loads never pull the exposure contract in (G15).
 */
const withCatalog = <R>(plugin: Plugin<R>): Plugin<R> => ({
  id: plugin.id,
  version: plugin.version,
  operations: plugin.operations ?? [],
  setup: Effect.map(plugin.setup, contributions => [
    ...contributions,
    whenLoaded(exposeTools({ name: 'agent-runtimes-catalog', defaults: true, entries: catalogRows })),
  ]),
})

/** The `agent-runtimes` entry's plugins, the first carrying the rows its operations are classified by. */
export const agentRuntimesEntryPlugins = (config: AgentRuntimesConfig) => {
  const [first, ...rest] = entryPlugins(config)

  return first === undefined ? [] : [withCatalog(first), ...rest]
}
