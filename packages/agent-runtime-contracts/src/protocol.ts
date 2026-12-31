import type { Effect } from 'effect'
import { Option, Schema } from 'effect'
import type { ChildProcessSpawner } from 'effect/process'
import { ApprovalModes, type ApprovalMode } from '@notrecode/runtime-contracts/approvals'
import type { ExternalEvent } from './events.ts'
import type { ExternalProtocolId } from './ids.ts'
import type { PresetToolPolicy } from '@notrecode/runtime-contracts/tool-policy'
import type { TurnIsolation } from '@notrecode/runtime-contracts/turn-isolation'
import type { ExternalAgentFailure } from './turn.ts'
import type { ReasoningEffort } from '@notrecode/runtime-contracts/reasoning-effort'

/**
 * The MCP server a wrapped CLI is handed for one turn: notrecode itself, as `notre mcp serve` on stdio, so a turn on a
 * subscription route sees the same operations and configured MCP servers a native agent does (t3code's MCP gateway).
 * Each protocol writes it in its CLI's own config form.
 */
export const McpGatewayServer = Schema.Struct({
  /** The server name the CLI shows tools under (`mcp__notrecode__…` in Claude Code). */
  name: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]+$/)),
  command: Schema.String,
  args: Schema.Array(Schema.String),
  /** Variables the server process needs on top of the CLI's own environment (`NOTRECODE_HOME`). */
  env: Schema.Record(Schema.String, Schema.String),
  /**
   * The shell command line a CLI's own shell tool hook runs (`notre agent-runtimes shell-hook` against the same
   * installation), so a command the CLI runs itself meets the guards `shell.run` applies. Absent when the setting is off.
   */
  shellHook: Schema.optionalKey(Schema.String),
  /** The `sh` script inside `shellHook`, for a CLI that starts a hook from an argument list and so skips one shell. */
  shellHookScript: Schema.optionalKey(Schema.String),
  /** The argv of the CLI that cuts a Claude Code result over the output cap (`notre agent-runtimes output-cap`); absent when the hook is off. */
  outputCapProgram: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Which Codex homes a launch trusts `shellHook` in on its own: every home (absent), or only the homes notrecode made. */
  shellHookTrust: Schema.optionalKey(Schema.Literals(['allHomes', 'notrecodeHomes'])),
  /** Reach the running serve's `/mcp` directly from a CLI that speaks Streamable HTTP, instead of one stdio child per session. */
  overHttp: Schema.optionalKey(Schema.Boolean),
  /**
   * The serve's `/mcp` address and the command that prints its headers (the owner token and this turn's forwarded
   * claim) when the CLI connects. A CLI that only speaks stdio keeps `command`.
   */
  http: Schema.optionalKey(Schema.Struct({ url: Schema.String, headersHelper: Schema.String })),
  /** Operation ids the server lists alone (a code-mode gateway lists `codemode.run`); absent lists the normal surface. */
  only: Schema.optionalKey(Schema.Array(Schema.String)),
})
export type McpGatewayServer = typeof McpGatewayServer.Type

/**
 * A picture the person attached, written into the thread workspace for one attempt: `path` for a CLI that takes an image
 * file, `base64` for one that takes the bytes on its input.
 */
export interface ExternalImage {
  readonly path: string
  readonly mediaType: string
  readonly base64: string
}

/** How a turn's CLI is kept from writing (`ExternalProtocol.holdsToReading`). */
export interface ReadingHold {
  /**
   * The program the CLI starts as its shell, which runs each command in the sandbox of `shell.run`, and the folder for
   * the CLI's own temporary files. Null when the CLI's own sandbox holds its commands.
   */
  readonly shell: { readonly program: string; readonly cliFolder: string } | null
}

/**
 * The tool list a thread's agent preset holds a turn to (`PresetToolPolicy`, resolved by `agentPresets.resolve`): the CLI
 * offers no tool outside it and refuses any call that is not on it, NOTREcode's own MCP tools excepted. Carries the
 * preset's id so a refusal can name it.
 */
export interface ExternalToolList {
  /** The preset that names the list. */
  readonly preset: string
  /** The preset's tool policy, as `agentPresets.resolve` answered it. */
  readonly policy: PresetToolPolicy
}

/** What one turn tells a protocol when it builds the CLI's arguments. */
export interface ExternalProtocolArgs {
  readonly prompt: string
  readonly sessionId: string | null
  /** Resume a copy of `sessionId` cut after this message of the CLI (`ExternalProtocol.forksSession`), not the session itself. */
  readonly forkAt?: string | undefined
  /**
   * The thread's approval mode lets tools run unasked (`full-access`, alias `full-auto`). Only then may a protocol pass
   * its own auto-approve flag: a headless CLI refuses a tool it would have to ask about, which is the default.
   */
  readonly fullAccess: boolean
  /** The model the runtime asks for (`ExternalRuntimeOptions.model`); the CLI's own default when null or absent. */
  readonly model?: string | null
  /** Where the CLI must write `ExternalProtocol.report.file`; null or absent when it reports nothing or cannot (a remote worker). */
  readonly exportDir?: string | null
  /**
   * The CLI runs in a directory its own trust list cannot know (a worker run directory); a CLI that ignores project
   * instructions in an untrusted folder trusts it for this run.
   */
  readonly trustWorkspace?: boolean
  /**
   * Folders a person added to NOTREcode (`projects.list`) that the CLI may reach beside the thread's own: a CLI's
   * permission scope starts at its working directory, so without these a restricted thread could not even read a sibling
   * project the person added, and an agent had to be handed every file by hand. Absent or empty on a turn that runs on
   * another machine, where these paths do not exist; a protocol whose CLI has no such flag ignores them.
   */
  readonly directories?: ReadonlyArray<string> | undefined
  /**
   * notrecode's own MCP server for this turn; absent or null when the gateway is off or the turn runs on a worker, where
   * `notre mcp serve` would reach another installation. A protocol whose CLI takes no MCP config ignores it.
   */
  readonly mcpGateway?: McpGatewayServer | null
  /** The pictures the pending messages carry, for a protocol that sets `images`; absent or empty otherwise. */
  readonly images?: ReadonlyArray<ExternalImage>
  /** The reasoning effort the turn asks for; absent or null leaves the CLI's own default. */
  readonly effort?: ReasoningEffort | null
  /**
   * What the turn appends to the CLI's own system prompt: the brief of the agent profile it carries
   * (`ExternalTurnInput.instructions`), then the documents plugins contribute, when the protocol sets
   * `appendsInstructions`. Absent or null adds nothing; a protocol whose CLI has no such option ignores it.
   */
  readonly instructions?: string | null
  /**
   * The person answers each call the CLI asks about mid-turn (`ExternalProtocol.permissionPrompt`), so the CLI runs in its
   * mode that asks: `all` asks before every change, `commands` lets file edits run unasked (`auto-edit`). Absent or null
   * when nobody can answer, and on a full-access thread.
   */
  readonly asks?: 'all' | 'commands' | null
  /**
   * The thread's mode lets file edits run unasked (`auto-edit`) while a CLI that cannot ask mid-turn still writes nothing
   * outside its workspace: the one mode this protocol hands its writable sandbox to, beside `writableDirs`. Absent or
   * false when the mode asks, and on a full-access thread.
   */
  readonly editsAllowed?: boolean
  /**
   * The CLI's stdin stays open for mid-turn asks, permission or question (a `permissionPrompt` reader is active): a CLI
   * that asks questions through its permission prompt still opens it when nobody answers permissions (`asks` null).
   */
  readonly readInput?: boolean
  /**
   * Directories outside the CLI's working directory its sandbox must still write, beside the workspace: a jj workspace
   * keeps its store in another checkout (`<workspace>/.jj/repo` points at it), and a sandboxed CLI that cannot write that
   * store cannot take the lock that commits its turn.
   */
  readonly writableDirs?: ReadonlyArray<string>
  /** The turn is isolated: the CLI starts with the switches that keep its profile's skills, plugins and instructions out. */
  readonly isolation?: TurnIsolation | null
  /** The thread only reads: the CLI starts so that nothing it runs can write, whatever its mode. Absent or null holds nothing. */
  readonly onlyReads?: ReadingHold | null
  /** Codex only: the bytes of the project AGENTS.md a turn reads (`agent-runtimes.codexProjectDocBytes`); absent takes the default. */
  readonly projectDocBytes?: number | undefined
  /**
   * Claude Code only: the word count its compaction summary is held to for this turn: the thread's
   * `agent-runtimes.claudeSummaryWords`, else the installation's. 0 or absent holds nothing. A protocol whose CLI has no such
   * hook ignores it.
   */
  readonly summaryWords?: number
  /**
   * Claude Code only: the claude.ai skills are listed by name for this turn (`agent-runtimes.claudeAiSkillsByName`), decided
   * per session (`skillNamesOnlyFor`): a session that already exists keeps the value it was opened with. Absent is off.
   */
  readonly skillNamesOnly?: boolean
  /**
   * Claude Code only: the output cap of this turn (`agent-runtimes.claudeOutputCap`, drawn or set per thread). `folder` holds
   * the full texts of the results it cut and is read by the CLI as one of its directories; the CLI that cuts a result is the
   * gateway's `outputCapProgram`. Absent when the cap is off and on an isolated turn.
   */
  readonly outputCap?: { readonly cap: number; readonly folder: string }
  /**
   * The tool list the thread's agent preset names (`ExternalToolList`): a protocol with `holdsToToolList` starts its CLI
   * held to it. Absent or null when the preset names no list, and on an isolated turn without tools.
   */
  readonly toolList?: ExternalToolList | null | undefined
}

/** One call a CLI asks permission for on its own stdin protocol: the request to answer, and the row's call. */
export interface ExternalPermissionAsk {
  readonly id: string
  readonly callId: string
  readonly tool: string
  readonly input: Schema.Json
  /** An MCP server's own form, not a permission: a person fills it as a question, or it is declined. No mode allows it. */
  readonly form?: true
}

/**
 * What a turn answers one permission ask: allowed with the input the CLI asked about, or denied with the reason its
 * model reads. A person's refusal and a turn nobody could ask on say different things, so the reason is the caller's
 * words, never the protocol's.
 */
export type ExternalPermissionAnswer = { readonly behavior: 'allow' } | { readonly behavior: 'deny'; readonly message: string }

/** What a turn tells a CLI about a permission ask, and the reason its model reads when it denies. */
export class PermissionAnswers {
  /** A person refused the call on the run's approval card. */
  static readonly declinedByPerson = 'The person declined this call in notrecode.'

  /**
   * A call nobody was asked about: who was not asked, why, and the one setting that changes it. Never worded as a
   * person's refusal, because no person saw the call.
   */
  static readonly nobodyAsked = (approvalMode: ApprovalMode | null) =>
    `Nobody was asked about this call: ${
      approvalMode === null
        ? 'this turn read no approval mode for its thread (the approvals plugin is not loaded, so no permission request could ask)'
        : `this thread's approval mode is ${approvalMode}, and no permission request could ask on this turn`
    }, so NOTREcode refused it instead of running it unasked. Set this thread's approval mode to full access to let calls like this run without asking.`

  /**
   * The answer for an ask nobody will be asked: a full-access thread allows the call unasked — its CLI asks anyway for a
   * call its own parser cannot analyse, such as a shell command holding a variable — and every other thread, an unknown
   * mode included, refuses it and says nobody was asked.
   */
  static readonly unasked = (approvalMode: ApprovalMode | null): ExternalPermissionAnswer =>
    ApprovalModes.allowsUnasked(approvalMode) ? { behavior: 'allow' } : { behavior: 'deny', message: PermissionAnswers.nobodyAsked(approvalMode) }
}

/** One question a CLI asks mid-turn on its permission channel (Claude Code's `AskUserQuestion`). */
interface ExternalCliQuestion {
  readonly question: string
  readonly header?: string
  readonly options: ReadonlyArray<{ readonly label: string; readonly description?: string; readonly preview?: string }>
  readonly multiSelect?: boolean
  readonly allowCustom: boolean
  readonly preview?: string
}

/** The questions one ask carries: a batch the CLI asks as one form. */
interface ExternalQuestionAsk {
  readonly questions: ReadonlyArray<ExternalCliQuestion>
}

/** What one CLI answer reads as: `withdrawn` when the question was withdrawn, else its labels and typed words. */
export const cliAnswerWords = (answer: {
  readonly selected: ReadonlyArray<string>
  readonly custom: string | null
  readonly withdrawn?: boolean
}): ReadonlyArray<string> =>
  answer.withdrawn === true ? ['withdrawn'] : [...answer.selected, ...(answer.custom === null || answer.custom === '' ? [] : [answer.custom])]

/**
 * A CLI that asks permission for a call mid-turn over its stdin and stdout (Claude Code's `--permission-prompt-tool
 * stdio`): its stdin stays open while the turn runs, each ask is answered on it, and it closes once the turn ended.
 */
export interface ExternalPermissionPrompt {
  /** The ask a stdout line carries, if it is one. */
  readonly request: (line: string) => Option.Option<ExternalPermissionAsk>
  /** The stdin line that answers it. */
  readonly answer: (ask: ExternalPermissionAsk, answer: ExternalPermissionAnswer) => string
  /**
   * The questions the ask carries when the CLI asks the person a question instead of permission (`AskUserQuestion`), none
   * for any other tool. A CLI without questions leaves this out.
   */
  readonly question?: (ask: ExternalPermissionAsk) => Option.Option<ExternalQuestionAsk>
  /** The stdin line that answers a question ask with the person's answers, in the ask's question order. */
  readonly answerQuestion?: (
    ask: ExternalPermissionAsk,
    answers: ReadonlyArray<{ readonly selected: ReadonlyArray<string>; readonly custom: string | null; readonly withdrawn?: boolean }>,
  ) => string
  /** The id of NOTREcode's own call that waits for a person, when the ask is that call's form. A CLI that passes no form on leaves this out. */
  readonly waitingCall?: (ask: ExternalPermissionAsk) => string | undefined
  /** A fresh reader for one process: true on the line after which the turn has ended and stdin may close. */
  readonly turnEnds: () => (line: string) => boolean
}

/**
 * A JSON report the CLI writes to a directory instead of its output lines, because its stream does not name the session
 * or the tokens it spent (Vibe's `export.json`). The runtime reads it after the CLI exits.
 */
export interface ExternalProtocolReport {
  /** The flag whose value is that directory. */
  readonly flag: string
  /** The report's file name inside it. */
  readonly file: string
  /** The events the report carries; a report this protocol does not use returns none. */
  readonly read: (json: Schema.Json) => ReadonlyArray<ExternalEvent>
  /**
   * Whether the report says the CLI finished its turn, rather than ending it another way (a stop, an abort). It is the
   * one thing a report can prove after the fact: a drive that lost the receipt of its dispatch reads it to tell a turn
   * that answered from one that was cut short, and settles on it only when this says the turn finished. Absent when the
   * report carries no such statement, and then a lost receipt stays the uncertainty it is.
   */
  readonly finished?: (json: Schema.Json) => boolean
}

/** A session protocol's answer to one stdout line. The runner writes replies and closes stdin on done. */
export interface ExternalStdioFrame {
  readonly events?: ReadonlyArray<ExternalEvent>
  readonly reply?: string
  readonly done?: true
  readonly permission?: { readonly ask: ExternalPermissionAsk; readonly answer: ExternalPermissionPrompt['answer'] }
}

/**
 * One CLI adapter: how to build its argument list, what to write to its stdin, and how to decode its output lines. The
 * runtime ships six; a team with its own CLI fills the same shape and registers it, without touching this package.
 */
export interface ExternalProtocol {
  readonly id: ExternalProtocolId
  /** The CLI to run, resolved on `PATH`; a runtime setting overrides it. */
  readonly binary: string
  /**
   * The CLI versions whose output this protocol was recorded against (the captures its tests replay), oldest to newest:
   * `harness.versions` and `notre doctor` say when the installed CLI is outside them. Absent: nothing was recorded.
   */
  readonly testedVersions?: ReadonlyArray<string>
  /** The complete argument list for one turn, including the prompt when the CLI takes it as an argument. */
  readonly args: (input: ExternalProtocolArgs) => ReadonlyArray<string>
  /** The line to write to stdin and then close, or null when the prompt goes in the arguments. */
  /** The CLI's input for one prompt; `uuid` names the message for a CLI that answers many (a warm Claude Code). */
  readonly stdin: (prompt: string, images?: ReadonlyArray<ExternalImage>, uuid?: string) => string | null
  /**
   * How a one-turn CLI runs against a server of its own that NOTREcode starts beside it, so a person's message joins the
   * running turn: `args` start the server, and `connect` with its address takes the place of `standalone` in the turn's
   * own arguments. Absent: a message sent during the turn waits for its end. Only OpenCode has one, and the keeper
   * speaks its API (`keeper/opencode-bridge.ts`).
   */
  readonly steerServer?: { readonly args: ReadonlyArray<string>; readonly standalone: string; readonly connect: string }
  /**
   * The CLI receives the person's pictures (`ExternalProtocolArgs.images`, or the `images` its `stdin` gets). Absent means
   * it reads text only: the prompt names each picture and the `vision.look` tool instead.
   */
  readonly images?: true
  /**
   * The CLI is a long-lived server that takes each turn as a request on its input (Codex's app-server), so the prompt is
   * in neither `args` nor `stdin` and the runtime drives the turn through that protocol's own session runner.
   */
  readonly promptOnSession?: true
  /** A local session over the process pipes. Start with stdin(), then drive this fresh reader until it returns done. */
  readonly stdioTurn?: (input: { readonly cwd: string; readonly sessionId: string | null; readonly prompt: string }) => (line: string) => ExternalStdioFrame
  /**
   * The CLI has an option that appends to its own system prompt and `args` (or the session runner) passes `instructions`
   * through it. Absent: the documents plugins contribute open the session's first message instead.
   */
  readonly appendsInstructions?: true
  /** The CLI can continue in a copy of a session, cut after a message it named (`Reached`): `args` passes `forkAt`. */
  readonly forksSession?: true
  /**
   * How `args` keeps this CLI from writing in a thread that only reads: its commands start in NOTREcode's own shell
   * program, or in the CLI's sandbox. Absent: it cannot be held, and a turn of such a thread is refused.
   */
  readonly holdsToReading?: 'shell-program' | 'own-sandbox'
  /**
   * `args` holds this CLI to `ExternalProtocolArgs.toolList`: it offers no tool outside the list and refuses every call
   * that is not on it, NOTREcode's own MCP tools excepted. Absent: a turn whose preset names a list is refused.
   */
  readonly holdsToToolList?: true
  /** A model label for usage when the CLI reports none. */
  readonly defaultModel: string
  /**
   * The reasoning efforts this CLI takes for a model no list names levels for: a turn asking for another runs at the
   * nearest. Empty sends none (a level is the model's own, so an unlisted one could be refused); absent sends the effort
   * as asked.
   */
  readonly efforts?: ReadonlyArray<ReasoningEffort>
  /**
   * Whether this protocol's invocation has a place for `ExternalProtocolArgs.model`. Absent means it does (every built-in
   * does); `false` names a CLI with no switch for one, so a turn that selects a model fails instead of silently running
   * another.
   */
  readonly takesModel?: boolean
  /** Decodes one stdout line. None for non-JSON and shapes this protocol does not know. */
  readonly parseLine: (line: string) => Option.Option<ReadonlyArray<ExternalEvent>>
  /** A report the CLI writes to a directory, read after it exits; absent when every event fits on its stream. */
  readonly report?: ExternalProtocolReport
  /**
   * The way out of a failure this protocol's own flags can cause, appended to the run's hint (a model alias the CLI's
   * catalog does not know, when the runtime asks for a model by default).
   */
  readonly failureHint?: string
  /**
   * The environment that keeps the CLI from loading the person's own global instruction files, for a turn whose runtime
   * sets `globalInstructions: false`. `scratch` is an empty directory the attempt owns, for a CLI whose only switch is
   * another config directory. Absent when the CLI has no such switch (Codex always reads `$CODEX_HOME/AGENTS.md`).
   */
  readonly withoutGlobalInstructions?: (scratch: string) => Readonly<Record<string, string>>
  /**
   * The environment an isolated turn (`ExternalProtocolArgs.isolation`) starts with, `{}` when its flags say it all;
   * `scratch` is an empty directory the attempt owns. Absent: the CLI cannot be isolated, and such a turn is refused.
   */
  readonly isolated?: (isolation: TurnIsolation, scratch: string) => Readonly<Record<string, string>>
  /**
   * The environment that hands the CLI notrecode's MCP gateway, for a CLI that takes an MCP server only from its
   * environment (OpenCode's inline config). Absent when `args` carries the gateway or the CLI takes no MCP config.
   */
  readonly gatewayEnvironment?: (gateway: McpGatewayServer) => Readonly<Record<string, string>>
  /**
   * Variables every turn of this CLI starts with, under the caller's terminal and the account profile (either may set
   * one otherwise): a behaviour switch the CLI only takes from its environment.
   */
  readonly environment?: Readonly<Record<string, string>>
  /** How the CLI asks permission mid-turn on its stdin; absent when it cannot (`asks` is then never set). */
  readonly permissionPrompt?: ExternalPermissionPrompt
  /**
   * The line that reports a turn's answer (Claude Code's `result`), where a CLI can exit cleanly without printing one.
   * The process reader fails such a turn instead of completing it with nothing; absent when the CLI has no such line, or
   * has one whose absence is not a lost answer.
   */
  readonly resultLine?: (line: string) => boolean
  /**
   * The way a CLI whose process ends the turn itself says so on stderr, and the reason it names (Vibe's `Stopped:
   * terminated`, which it prints before exiting 3): it traps the stop instead of dying from it, so the exit code alone
   * would read as a crash. Absent when the CLI leaves a stop to the signal that reached it.
   */
  readonly stoppedBy?: (stderr: string) => string | null
  /**
   * Words of the line the CLI writes to its error output when its agent answered and the process waits for a command left
   * running. `parseLine` then gets a `leftover` line (`LeftoverWork`), and a kept turn stops the command after a limit.
   * Absent when the CLI ends its turn without waiting.
   */
  readonly leftoverNotice?: string
  /** How the timeline reads the CLI's own tools (its tool names), like notrecode's tools read; undeclared ones read generically. */
  readonly toolViews?: ReadonlyArray<ExternalToolView>
  /**
   * A turn of this CLI may ask the person a question mid-turn (Codex's `request_user_input`), which parks its run on a
   * `question` wait: its runtime declares the answers that wait offers instead of Approve and Reject.
   */
  readonly asksQuestions?: true
  /**
   * Work the CLI needs done in its own home before a turn starts it, run with the turn's binary, environment and gateway
   * (Codex records its trust in notrecode's shell hook). A failure fails the turn before the CLI starts.
   */
  readonly prepareLaunch?: (launch: ExternalLaunch) => Effect.Effect<unknown, ExternalAgentFailure>
}

/** What a turn starts its CLI with, for `ExternalProtocol.prepareLaunch`. */
export interface ExternalLaunch {
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner['Service']
  readonly binary: string
  readonly extraArgs: ReadonlyArray<string>
  readonly gateway: McpGatewayServer | null | undefined
  /** The thread only reads: a launch whose CLI would skip the hooks that hold it fails here. */
  readonly onlyReads?: boolean
  readonly cwd: string
  readonly environment: Readonly<Record<string, string | undefined>>
  /** Whether `environment` is laid over the server's own environment or is the whole of it. */
  readonly extendEnv: boolean
  /** The lease's `ownsHome`: notrecode made the profile (`McpGatewayServer.shellHookTrust` `notrecodeHomes` writes only there). */
  readonly ownsHome: boolean
}

/**
 * One CLI tool's row, as data (`ToolView` without its plugin and id): the label, the templates that sum up the call and
 * its answer (`{input.file_path}`), and the group a run of calls counts in (`Ran` 2 `commands`).
 */
export interface ExternalToolView {
  readonly tool: string
  readonly label: string
  /** A glyph of the page's icon set (`users`); the row's generic glyph otherwise. */
  readonly icon?: string
  readonly summary?: ReadonlyArray<string>
  readonly result?: ReadonlyArray<string>
  readonly title?: 'summary'
  readonly outcome?: 'meta'
  readonly activity?: { readonly verb: string; readonly one: string; readonly many: string; readonly counted?: false }
}

/** No protocol with this id was loaded, so an `agent.external` runtime cannot build its command line. */
export class UnknownProtocol extends Schema.TaggedError<UnknownProtocol>()('UnknownProtocol', {
  protocol: Schema.String,
  known: Schema.Array(Schema.String),
  hint: Schema.String,
}) {}

/**
 * The protocols a boot can resolve: the ids an `agent.external` runtime may name. Explicit, never a scan: the adapter
 * that ships a CLI passes its own protocol, so a third-party provider registers here instead of editing the built-ins.
 */
export interface ProtocolRegistry {
  /** The protocol registered under `id`, or none: an `UnknownProtocol` is the caller's to raise. */
  readonly of: (id: string) => Option.Option<ExternalProtocol>
  /** Every id this registry holds, for an error that names the alternatives. */
  readonly known: () => ReadonlyArray<string>
}

export const protocolRegistry = (protocols: ReadonlyArray<ExternalProtocol>): ProtocolRegistry => {
  const byId = new Map(protocols.map(protocol => [protocol.id, protocol]))
  return {
    of: id => Option.fromNullishOr(byId.get(id)),
    known: () => [...byId.keys()],
  }
}
