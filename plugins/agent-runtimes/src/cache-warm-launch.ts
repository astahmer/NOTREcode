import type { ExternalProtocol, McpGatewayServer } from '@notrecode/agent-runtime-contracts/protocol'
import type { ExternalEvent } from '@notrecode/agent-runtime-contracts/events'
import type { ChildProcessSpawner } from 'effect/process'
import { Effect, Ref, type FileSystem } from 'effect'
import type { CacheWarmFacts } from './cache-warm-facts.ts'
import { McpGatewayServers } from './mcp-gateway.ts'
import { ClaudeCliPolicy } from './protocols.ts'
import { runExternalProcess } from './process.ts'
import type { LocalLaunch } from './launch-files.ts'

/**
 * The plugin-level values a keep-warm ping needs beside the turn's facts: the same ones the turn's own launch reads. A
 * ping built here runs the same CLI with the same arguments as the turn that wrote the facts, except for the two flags
 * `cacheWarmArgsDiffer` names.
 */
export interface CacheWarmLaunchDeps {
  readonly binary: string
  readonly args: ReadonlyArray<string>
  readonly protocol: ExternalProtocol
  readonly localLaunch: Effect.Effect<LocalLaunch>
  readonly launchPriority: number | null
  readonly keeperHome: string | null
  readonly mcpGateway: McpGatewayServer | undefined
  readonly fileSystem: FileSystem.FileSystem
}

/** The usage event a keep-warm ping reported, or none when the CLI reported none. */
type CacheWarmUsage = Extract<ExternalEvent, { readonly _tag: 'Usage' }>

/** The keep-warm ping's launch: the text a turn appends, the request built from the facts, and the ping itself. */
export class CacheWarmLaunch {
  /** The text a turn appends to the system prompt: its instructions, then the handed-over system text. */
  static appendedText(instructions: string | undefined, system: string | null | undefined): string {
    return [instructions ?? '', system ?? ''].filter(text => text !== '').join('\n\n---\n\n')
  }

  /** The protocol a turn read its CLI with: the window the session was given, then the context cap (turn.ts `protocolOf`). */
  private static protocolFromFacts(deps: CacheWarmLaunchDeps, facts: CacheWarmFacts): ExternalProtocol {
    const protocol = facts.compactWindow === undefined ? deps.protocol : ClaudeCliPolicy.compactingAt(deps.protocol, facts.compactWindow)
    return ClaudeCliPolicy.capped(protocol, facts.contextCap)
  }

  /**
   * The request of a keep-warm ping, built from the facts a turn recorded and the plugin's own launch values. The ping is
   * the turn's launch with `--no-session-persistence` and a fixed prompt: nothing is saved to the session. It never asks a
   * person (every callback is a refusal or nothing) and it names no instructions directory.
   */
  static request = Effect.fn('cache-warm request')(function* (
    deps: CacheWarmLaunchDeps,
    facts: CacheWarmFacts,
    input: { readonly environment: Readonly<Record<string, string | null>>; readonly appended: string },
  ) {
    const added = yield* deps.localLaunch
    const gateway =
      deps.mcpGateway === undefined || facts.isolation !== null
        ? undefined
        : yield* McpGatewayServers.reachFrom(
            deps.fileSystem,
            McpGatewayServers.forTurn(deps.mcpGateway, {
              threadId: facts.threadId,
              agent: facts.agent,
              ...(facts.agentPreset === null ? {} : { preset: facts.agentPreset }),
              ...(facts.gatewayRunId ? { runId: facts.runId } : {}),
              ...(facts.codeMode === true ? { codeMode: true } : {}),
            }),
            {
              project: facts.cwd,
              threadId: facts.threadId,
              agent: facts.agent,
              ...(facts.agentPreset === null ? {} : { preset: facts.agentPreset }),
            },
          )

    return {
      binary: deps.binary,
      extraArgs: [...deps.args, ...added.args, '--no-session-persistence'],
      cwd: facts.cwd,
      environment: input.environment,
      ownsHome: facts.ownsHome,
      protocol: CacheWarmLaunch.protocolFromFacts(deps, facts),
      // A session at its limit would be summarised first, and the summary thrown away with the ping. The flag leaves the
      // prompt as it is, so the cache is still read (claude 2.1.354).
      localEnvironment: { ...added.environment, DISABLE_AUTO_COMPACT: '1' },
      turnEnvironment: {
        NOTRE_THREAD_ID: facts.threadId,
        NOTRE_AGENT_ID: `agent:${facts.agent}`,
        ...(deps.keeperHome === null ? {} : { NOTRE_HOME: deps.keeperHome }),
      },
      prompt: 'Reply with ok.',
      images: [],
      sessionId: facts.sessionId,
      forkAt: undefined,
      approvalMode: facts.approvalMode,
      mcpGateway: gateway,
      model: facts.model,
      effort: facts.effort,
      instructions: input.appended === '' ? null : input.appended,
      launchPriority: deps.launchPriority,
      askPermission: facts.askPermission ? () => Effect.succeed(false) : undefined,
      askQuestion: facts.askQuestion ? () => Effect.succeed([]) : undefined,
      askMissed: undefined,
      // The turn's launch named the mode from its asker's presence (process.ts `nobodyAnswers`): a turn with a call asker
      // starts its CLI with the permission prompt tool, so the ping does too. A ping never waits on a call: nothing listens,
      // and every call is refused.
      askCall: facts.askCall ? { listen: Effect.void, ask: () => Effect.succeed(false) } : undefined,
      editsAllowed: facts.editsAllowed,
      isolation: facts.isolation ?? null,
      onlyReads: facts.onlyReads === null ? undefined : { threadId: facts.threadId, held: facts.onlyReads },
      toolList: facts.toolList ?? undefined,
      presetSignature: facts.presetSignature ?? undefined,
      exportDir: null,
      directories: facts.directories,
      ...(facts.outputCap === undefined ? {} : { outputCap: facts.outputCap }),
      ...(facts.skillNamesOnly === true ? { skillNamesOnly: true } : {}),
      register: () => Effect.void,
      unregister: () => Effect.void,
      onEvents: () => Effect.void,
      onNotifications: () => Effect.void,
      keeper: undefined,
    }
  })

  /**
   * One keep-warm ping: the request from the facts, run through the spawner, answering the usage the CLI reported. The
   * caller prices it and records it; nothing else is saved (`--no-session-persistence`).
   */
  static ping = Effect.fn('cache-warm ping')(function* (
    spawner: ChildProcessSpawner.ChildProcessSpawner['Service'],
    deps: CacheWarmLaunchDeps,
    facts: CacheWarmFacts,
    input: { readonly environment: Readonly<Record<string, string | null>>; readonly appended: string },
  ) {
    const request = yield* CacheWarmLaunch.request(deps, facts, input)
    const spent = yield* Ref.make<CacheWarmUsage | undefined>(undefined)
    yield* runExternalProcess(spawner, {
      ...request,
      onEvents: events => Effect.forEach(events, event => (event._tag === 'Usage' ? Ref.set(spent, event) : Effect.void), { discard: true }),
    })

    return yield* Ref.get(spent)
  })
}
