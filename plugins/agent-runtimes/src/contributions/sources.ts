import { type AgentInfo, agentRun, agentSteer } from '@notrecode/agent-loop/contracts'
import type { InvokeError } from '@notrecode/kernel/errors'
import type { ExternalCli } from '@notrecode/agent-runtime-contracts/cli'
import { harnessProcesses } from '@notrecode/agent-runtime-contracts/harness-processes'
import type { ExternalProtocol } from '@notrecode/agent-runtime-contracts/protocol'
import type { ExternalAgentDefinition } from '@notrecode/agent-runtime-contracts/runtime-options'
import type { ExternalTurnInput } from '@notrecode/agent-runtime-contracts/turn'
import type { MessagePart } from '@notrecode/threads/contracts'
import type { Contribution, EachContribution, Verdict } from '@notrecode/kernel/contribution'
import type { Kernel } from '@notrecode/kernel/kernel-service'
import type { Effect, FileSystem, Option, Path, Schema } from 'effect'
import type { WarmTurn } from '../claude-session.ts'
import type { StartedCli } from '../process.ts'
import type { externalTurnBody } from '../turn.ts'

/** The two helpers of `runs` a run kind needs, typed through their own module: no import edge from `contributions/`. */
type RunKind = (typeof import('@notrecode/runs/authoring'))['runKind']
type AwaitEvent = (typeof import('@notrecode/runs/authoring'))['awaitEvent']

/** Queueing a message for the next turn, typed through its own module for the same reason. */
export type QueueAdd = (typeof import('@notrecode/agent-loop/queue'))['agentQueueAdd']

/** The turn this runtime starts: `agent.run`'s own input, output and errors, as its implementation receives them. */
type StartTurn = (
  input: (typeof agentRun)['input']['Type'],
) => Effect.Effect<(typeof agentRun)['output']['Type'], NonNullable<(typeof agentRun)['error']>['Type'] | InvokeError, Kernel>

/** What a steer on a warm session's live turn answers, as `agent.steer` declares it; none once that turn settled. */
type SteerLive = (input: {
  readonly runId: string
  readonly warm: WarmTurn
  readonly parts: ReadonlyArray<MessagePart>
  readonly mode: 'next-step' | 'now'
  /** Whether the command the turn is in makes way for this message. */
  /** How soon the command the message waits behind moves to the background: `at-once` for a person's `now`. */
  readonly makesWay: 'after-a-while' | 'at-once' | 'never'
  /** `messages.send` `once`: a message the thread already holds under it was handed to a CLI before, and is not again. */
  readonly once?: string | undefined
}) => Effect.Effect<Option.Option<(typeof agentSteer)['output']['Type']>, NonNullable<(typeof agentSteer)['error']>['Type'] | InvokeError, Kernel>

/** One CLI turn, with the CLI this boot resolved. */
type TurnBody = (input: ExternalTurnInput) => ReturnType<ReturnType<typeof externalTurnBody>>

/** The CLI's own process row the host dashboard lists. */
type HarnessProcessRow = (typeof harnessProcesses.output.Type)[number]

/**
 * The values one runtime's setup closes over, handed to the domain modules of `contributions/`: what a contribution
 * needs, and nothing of another domain's bookkeeping. `plugin.ts` builds the object once; its list of domains is the
 * composed order.
 */
export interface RuntimeSources {
  /** The plugin id this runtime registers under (`agent-runtimes-<agent>`). */
  readonly pluginId: string
  readonly definition: ExternalAgentDefinition
  /** The protocol this runtime resolved at boot, with its binary, tested versions and question support. */
  readonly protocol: ExternalProtocol
  readonly kind: string
  readonly backgroundKind: string
  /** The `agent.run` operation id a CLI turn's run kind starts from. */
  readonly agentRunId: string
  /** The `agents.list`/`agents.get` row this runtime publishes. */
  readonly info: AgentInfo
  /** Whether this machine has the runtime's CLI, probed at most once a minute. */
  readonly installed: Effect.Effect<boolean, never, Kernel>
  /** The CLI to run, read at each use so a changed setting applies without a restart. */
  readonly currentCli: Effect.Effect<ExternalCli, never, Kernel>
  /** The CLI processes this process runs, by run id. */
  readonly cliProcesses: ReadonlyMap<string, HarnessProcessRow>
  /** Refuses a model id of another runtime before a run exists, with the call that runs it there. */
  readonly modelVerdict: (input: { readonly threadId: string; readonly model: string | undefined }) => Effect.Effect<Verdict, never, Kernel>
  readonly decodeTurnInput: (input: Schema.Json) => Option.Option<ExternalTurnInput>
  /** The turn this runtime starts, and how it joins a run already holding the thread. */
  readonly start: StartTurn
  readonly body: TurnBody
  /** A run kind's two helpers: `runs.body` and `runs.kinds` are registered by `runs`, this runtime declares one. */
  readonly runKind: RunKind
  readonly awaitEvent: AwaitEvent
  /** Stores a message for the next turn of a CLI that reads its prompt only at spawn. */
  readonly queueAdd: QueueAdd
  /** A steer written to a warm session's live stdin. */
  readonly steerLive: SteerLive
  /** Whether this CLI takes a steer only between turns (Codex): its turns queue the message instead. */
  readonly queuesSteering: boolean
  /** Whether a running turn of this runtime reads messages on its CLI's live stdin, once that CLI is attached. */
  readonly keepsWarm: boolean
  /** Whether a long command may leave the turn at all (`claudeDetachAfterMs` is not 0). */
  readonly commandsMakeWay: boolean
  /** Lost turns this server is about to resume itself (`handoverRetry: "auto"`): the thread's queue waits for that resume. */
  readonly resuming: Set<string>
  /** How to stop each CLI this process started, by run: the turn alone (`interrupt`), or all it started (`kill`). */
  readonly kills: ReadonlyMap<string, Pick<StartedCli, 'kill' | 'interrupt' | 'background'>>
  /** Stops the CLI of a run cancelled before it started, once it registers; `forced`: with all it started. */
  readonly stopOnRegister: (runId: string, forced: boolean) => void
  readonly keeperHome: string | null
  readonly fileSystem: FileSystem.FileSystem
  readonly path: Path.Path
  /** The boot sweep of the keeper's spools, run once `runs.recover` re-drove this home's runs. */
  readonly sweepSpools: Effect.Effect<void, never, Kernel>
  /** Re-arms the warm sessions a previous server was waiting on, as each recovery pass opens and ends. */
  readonly rearmWakes: Effect.Effect<void, never, Kernel>
  /** Starts the turns a handed-off server refused: input left unread on threads whose latest turn settled since boot. */
  readonly resumeUnread: Effect.Effect<void, never, Kernel>
  /** The `agent.external.sessions.*` impls a warm Claude Code session reports its unposted turns through. */
  readonly recoverWarmSessions: ReadonlyArray<Contribution | EachContribution>
  /** Whether this runtime runs Claude Code, whose sessions stay warm between turns. */
  readonly isClaudeCode: boolean
}

/** One module of `contributions/`: a coherent group of contributions, and the order it composes in. */
export interface ContributionDomain {
  /** The file this domain lives in, as `contributions/` lists it. */
  readonly file: string
  /** Its place in the composed contribution list, ascending. */
  readonly order: number
  readonly build: (sources: RuntimeSources) => ReadonlyArray<Contribution | EachContribution>
}
