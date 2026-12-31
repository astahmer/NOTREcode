/* oxlint-disable antislop/no-export-bag -- the REPL's three seams: the loop itself, the `/status` renderer and the trigger supervisor. The CLI's REPL hosts and this plugin's tests name them by name, and a namespace class would only put a level between the test and the four lines it asserts. */
import { type AgentInfo, agentInterrupt, agentSteer, agentsList } from '@notrecode/agent-loop/contracts'
import { type ReplCalls, type ShownApproval, turns, type TurnOutcome } from '@notrecode/agent-loop/cli/turn'
import { turnRender, type TurnLook } from '@notrecode/agent-loop/cli/turn-render'
import { agentContext } from '@notrecode/agent-loop/context'
import { agentMode, agentPlanApprove } from '@notrecode/agent-loop/modes'
import { TerminalMessages } from '@notrecode/agent-loop/terminal-messages'
import { type CliFailure, CliVersion, failure, Output } from '@notrecode/cli-plugin'
import { SlashArgv } from '@notrecode/cli-plugin/argv'
import { type ContributedSlash, ComposerCommands } from '@notrecode/cli-plugin/composer-commands'
import {
  AgentsListAnswer,
  EffortRouteAnswer,
  HooksListAnswer,
  InstructionsListAnswer,
  PolicyRulesAnswer,
  SlashAliases,
  SlashText,
  slashCommands,
} from '@notrecode/cli-plugin/slash-commands'
import { modelsList } from '@notrecode/models/contracts'
import { configResolve } from '@notrecode/runtime-contracts/config-resolve'
import { DoctorReport } from '@notrecode/runtime-contracts/doctor'
import { reasoningEfforts } from '@notrecode/runtime-contracts/reasoning-effort'
import {
  defaultStatusLineItems,
  StatusLine,
  StatusLineSetting,
  type StatusLineCommandResult,
  type StatusLineSession,
} from '@notrecode/runtime-contracts/status-line'
import { StatusItemText } from '@notrecode/runtime-contracts/status-items'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'
import { type PendingApproval, runsGet, runsWatch, RunStates } from '@notrecode/runs/contracts'
import { messagesList, threadsCreate, threadsExport, threadsGet, threadsList, type Thread, ThreadTitles } from '@notrecode/threads/contracts'
import { approvalsCycleMode, approvalsGetMode, fsMentions, shellRun } from '@notrecode/tools-core/contracts'
import { Cause, Clock, Deferred, Effect, Fiber, FileSystem, Match, Option, Path, Queue, Ref, Result, Schema, Stdio, Stream, Terminal } from 'effect'
import type { ChildProcessSpawner } from 'effect/process'
import type { KernelShape } from '@notrecode/kernel/kernel-service'
import { type EditorKey, type EditorState, lineEditor } from './line-editor.ts'
import { expandMentions, mentionCandidates, mentionLimit } from './mentions.ts'

/** The fields the REPL reads from a `backlog.list` answer for the `@` completion. */
const BacklogMentions = Schema.Struct({
  items: Schema.Array(Schema.Struct({ id: Schema.String, title: Schema.String })),
})

/**
 * The REPL's loop, over the four call shapes it needs (plans/03-harness.md "Shared kernel for terminal sessions", chunk
 * E2): the CLI wires it to this process's kernel or to a shared server's connection, and neither the terminal handling
 * nor the slash commands below know which. What only the CLI knows — its command table, the generated commands and how
 * to run one — arrives as a `ReplShell`, so this plugin never imports the CLI. Nothing here imports `@notrecode/runtime`
 * (a type-only import aside): a thin client would drag a project runtime into the terminal.
 */

/** What the loop needs from the platform the CLI provides once. */
export type ReplPlatform = FileSystem.FileSystem | Path.Path | Stdio.Stdio | Terminal.Terminal | Output | ChildProcessSpawner.ChildProcessSpawner

/** A shell command a `/` line names: `/help` lists it and Tab completes its first word. */
export interface ReplShellCommand {
  readonly path: string
  readonly summary: string
}

/**
 * A `notre` command generated from an exposed operation, as far as the loop reads it: the words `SlashArgv` parses
 * against, its path for the usage line and the input field that confirms it. The CLI's own type satisfies it.
 */
export interface ReplGenerated {
  readonly path: ReadonlyArray<string>
  readonly confirmKey: string | undefined
  readonly fields: ReadonlyArray<{ readonly flag: string; readonly key: ReadonlyArray<string> }>
  readonly flagAliases: Readonly<Record<string, ReadonlyArray<string>>>
  readonly positionals: ReadonlyArray<{ readonly field: { readonly key: ReadonlyArray<string> }; readonly variadic: boolean }>
}

/** One call of a generated command: the parsed words over its declared input. */
export interface ReplGeneratedCall<C extends ReplGenerated> {
  readonly command: C
  readonly values: ReadonlyArray<unknown>
  readonly positionals: ReadonlyArray<string | ReadonlyArray<string> | undefined>
  readonly input: string | undefined
  readonly yes: boolean
}

/** What only the CLI knows: its own commands, the generated ones, and how a plugin's `/` command runs as one. */
export interface ReplShell<C extends ReplGenerated, R> {
  /** The table commands a `/` line can run here (no hidden row, no `repl: false` row). */
  readonly tableCommands: ReadonlyArray<ReplShellCommand>
  /** The generated commands, read from the cached manifest: never a boot, a thin client has none. */
  readonly generatedCommands: Effect.Effect<ReadonlyArray<ReplShellCommand>, never, R>
  /** The generated command an operation is exposed as; `undefined` when this connection does not expose it. */
  readonly generatedFor: (operation: string) => Effect.Effect<C | undefined, never, R>
  /** A table command (`/runs list <id>`, `/ops describe x`): run it here, or over the connection in a thin REPL. */
  readonly slashFallback: (words: ReadonlyArray<string>) => Effect.Effect<void, CliFailure, R>
  /** A plugin's `/` command as its operation's `notre` command, here or over the connection: its answer. */
  readonly runGenerated: (call: ReplGeneratedCall<C>) => Effect.Effect<unknown, CliFailure, R>
}

export interface ReplOptions {
  readonly agent: string | undefined
  readonly model: string | undefined
  /** Open this thread instead of starting a new one with the first message. */
  readonly thread: string | undefined
  /** `notre -c`: open the most recent thread of this project, instead of starting a new one. */
  readonly continueLast: boolean
  /** `notre -r` with no id: pick from this project's recent threads on a terminal, else continue the most recent one. */
  readonly resumePick: boolean
  /** `notre "<prompt>"` on a terminal: the first message. */
  readonly initialPrompt: string | undefined
}

interface Session {
  readonly threadId: string | null
  /** The project this session acts on: a shared server lets `/project` move it, an in-process REPL keeps its own. */
  readonly project: string
  readonly agent: string | undefined
  readonly model: string | undefined
  /** The last turn's run: `/approve`, `/reject` and `/stop` act on it. */
  readonly runId: string | null
  /** The approval this terminal last printed: `/approve` answers that call and no other (multiplayer M6). */
  readonly shown: (ShownApproval & { readonly runId: string }) | null
  /**
   * The agent and model each thread was given this session, keyed by thread id (the draft lives under `''`): switching
   * back restores that thread's own, and one this session never chose for runs on the configured defaults.
   */
  readonly choices: Readonly<Record<string, { readonly agent?: string | undefined; readonly model?: string | undefined }>>
}

/** What a bare line answers at a printed approval prompt, as Claude Code's and Codex's y / n / a do. */
const quickApprovalKeys = new Map<string, { readonly kind: 'approve' | 'reject'; readonly remember?: 'thread' }>([
  ['y', { kind: 'approve' }],
  ['yes', { kind: 'approve' }],
  ['a', { kind: 'approve', remember: 'thread' }],
  ['n', { kind: 'reject' }],
  ['no', { kind: 'reject' }],
])

/** The choice a thread was given, or the defaults when it never had one. */
const choiceOfThread = (state: Session, threadId: string | null) => state.choices[threadId ?? ''] ?? { agent: undefined, model: undefined }

/**
 * Records a choice for the thread it was made on — the open thread, or the draft until the first message creates one.
 * `agent`/`model` stay the effective values a turn reads; the map is what a `/switch` restores.
 */
const withChoice = (state: Session, choice: { readonly agent?: string | undefined; readonly model?: string | undefined }): Session => {
  const key = state.threadId ?? ''
  const merged = { ...choiceOfThread(state, state.threadId), ...choice }
  return { ...state, ...merged, choices: { ...state.choices, [key]: merged } }
}

/** Lands on a thread: the choice that thread was given, or the defaults when it never had one. */
const landingOn = (state: Session, threadId: string | null): Session => ({
  ...state,
  threadId,
  runId: null,
  ...choiceOfThread(state, threadId),
})

/** The draft became a thread: the choice typed on the draft is that thread's own from then on. */
const claimingDraft = (state: Session, threadId: string): Session => ({
  ...state,
  threadId,
  runId: null,
  choices: { ...state.choices, [threadId]: choiceOfThread(state, null) },
})

/** A thread that inherits this one (a fork, a rewind's conversation, a handoff) keeps the choice it was running. */
const carryingTo = (state: Session, threadId: string, agent?: string): Session => {
  const inherited = choiceOfThread(state, state.threadId)
  const carried = agent === undefined ? inherited : { ...inherited, agent }
  return { ...state, threadId, runId: null, ...carried, choices: { ...state.choices, [threadId]: carried } }
}

/**
 * Which agent a `/model <id>` runs on. An id exactly one CLI's catalog lists is that CLI's own: the pair is set together,
 * so a CLI id never lands on another runtime. A native id takes a thread that runs a CLI back to the default native agent.
 * An id two CLIs advertise is refused unless the thread already runs one of them, and an id nobody advertises keeps the
 * current agent: the CLI itself then refuses it, which is better than a pair this side invented.
 */
const routeOfModel = (
  agents: ReadonlyArray<AgentInfo>,
  model: string,
  current: string | undefined,
): { readonly agent?: string | undefined; readonly model: string } | { readonly refusal: string } => {
  const served = agents.filter(agent => (agent.modelChoices ?? []).some(choice => choice.id === model))
  const picked = served.find(agent => agent.id === current)
  if (picked !== undefined) return { agent: picked.id, model }
  const only = served[0]
  if (served.length === 1 && only !== undefined) return { agent: only.id, model }
  if (served.length > 1) return { refusal: `[${model} is offered by ${served.map(agent => agent.id).join(', ')}: run /agent <id> first, then /model ${model}]` }
  const currentRunsCli = agents.find(agent => agent.id === current)?.external === true
  if (!currentRunsCli) return { model }
  const native = agents.find(agent => agent.external !== true && agent.isDefault)?.id
  return native === undefined ? { model } : { agent: native, model }
}

export interface ReplLoopOptions<C extends ReplGenerated, R> {
  readonly calls: ReplCalls
  readonly shell: ReplShell<C, R>
  /** The installation home: the `history` file lives there. */
  readonly home: string
  /** The project the session starts in. */
  readonly project: string
  readonly options: ReplOptions
  /**
   * A thread this session is on, or the run it just started: a thin REPL binds it to the terminal's environment, and opens
   * the connection of the project the thread belongs to first (a thread of another project switches this session to it).
   */
  readonly onThread?:
    | ((opened: { readonly threadId: string; readonly project: string; readonly runId: string | null }) => Effect.Effect<void, never, R>)
    | undefined
  /** `/project [path]`: list or switch what the shared server hosts. `Some(project)` means this session moved there. */
  readonly onProjectSwitch?: ((path: string | undefined) => Effect.Effect<Option.Option<string>, never, R>) | undefined
  /** `/detach`: keep this terminal's runs after it leaves. `false` when this REPL owns them (in-process). */
  readonly onDetach?: Effect.Effect<boolean, never, R> | undefined
  /**
   * Runs once, inside `readLine`, right after the first prompt is written: a caller that boots behind the prompt (the
   * in-process REPL) starts its boot there, so nothing expensive is parsed before a person can type.
   */
  readonly onPromptShown?: Effect.Effect<void> | undefined
  /**
   * Lines that arrive while the prompt is on screen (the shared server's attach, or its fallback, finishing behind it):
   * each is printed above the line being edited, which is drawn again with what was typed. Between prompts they wait.
   */
  readonly notices?: Queue.Dequeue<string> | undefined
}

const historyLimit = 1_000

/** How the REPL reads what is typed: slash arguments, and a line typed while a turn runs. */
export class ReplInput {
  /** Splits a slash command's arguments like a shell would for simple quoting: words, "double" and 'single' quotes. */
  static readonly splitWords = (text: string): ReadonlyArray<string> =>
    [...text.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/gu)].map(match => match[1] ?? match[2] ?? match[3] ?? '')

  /**
   * A line typed while a turn runs: plain text steers at the turn's next step; `/now <text>` interrupts what is in flight
   * and starts the next step with it. Anything else starting with `/` waits until the turn is over.
   */
  static readonly steerLine = (line: string): { readonly mode: 'next-step' | 'now'; readonly text: string } | undefined => {
    const trimmed = line.trim()
    if (trimmed.length === 0) return undefined
    const now = /^\/now\s+(.+)$/su.exec(trimmed)
    if (now?.[1] !== undefined) return { mode: 'now', text: now[1].trim() }
    if (trimmed.startsWith('/') || trimmed.startsWith('!')) return undefined
    return { mode: 'next-step', text: trimmed }
  }
}

/** Slash names the REPL completes: its own commands, then the shell's top-level commands it can run in-process. */
const slashNamesOf = (table: ReadonlyArray<ReplShellCommand>) => [
  ...slashCommands.map(command => `/${command.name}`),
  ...new Set(table.filter(entry => entry.path.length > 0).map(entry => `/${entry.path.split(' ')[0] ?? ''}`)),
]

/** The top-level words of a shell command table (`runs list` → `runs`). */
const topWordsOf = (entries: ReadonlyArray<ReplShellCommand>): ReadonlyArray<string> =>
  entries
    .filter(entry => entry.path.length > 0)
    .map(entry => entry.path.split(' ')[0] ?? '')
    .filter(word => word.length > 0)

/** What is typed next: a line, or the end of input (Ctrl-D, closed stdin, Ctrl-C twice, /exit). */
type Read = Option.Option<string>

/**
 * Keys from Effect's `Terminal` (raw mode while the REPL runs). The default terminal ends its key queue on Ctrl-C,
 * Ctrl-D and Esc; the REPL wants those as keys, so it reopens the reader after a quit key and ends only on real EOF.
 */
const keyFeed = Effect.gen(function* () {
  const terminal = yield* Terminal.Terminal
  // audit-justified unbounded-queue: keystrokes arrive at human speed and the editor drains them as they come
  const keys = yield* Queue.unbounded<EditorKey, Cause.Done>()
  const pump = Effect.gen(function* () {
    while (true) {
      const last = yield* Effect.scoped(
        Effect.gen(function* () {
          const input = yield* terminal.readInput
          let latest: EditorKey | undefined
          while (true) {
            const next = yield* Queue.take(input).pipe(Effect.option)
            if (Option.isNone(next)) return latest
            latest = {
              input: Option.getOrUndefined(next.value.input),
              name: next.value.key.name,
              ctrl: next.value.key.ctrl,
              meta: next.value.key.meta,
              shift: next.value.key.shift,
            }
            yield* Queue.offer(keys, latest)
          }
        }),
      )
      const quitKey = last !== undefined && (last.name === 'escape' || (last.ctrl && (last.name === 'c' || last.name === 'd')))
      if (!quitKey) return yield* Queue.end(keys)
    }
  })
  yield* Effect.forkScoped(pump)

  return keys
})

/** The session `/status` reports beside the installation's own answer. */
export interface StatusSession {
  readonly threadId: string | null
  readonly runId: string | null
  readonly agent: string | undefined
  readonly model: string | undefined
  readonly project: string
}

/** The fields of the installation's `runtime.info` answer `/status` prints, read by id: the runtime depends on this plugin, not back. */
const StatusInfo = Schema.Struct({ project: Schema.NullOr(Schema.String), home: Schema.String, approvals: Schema.String })
type StatusInfo = typeof StatusInfo.Type

const decodeStatusLineSetting = Schema.decodeUnknownOption(StatusLineSetting)
const WorkspaceBranch = Schema.Struct({ branch: Schema.NullOr(Schema.String) })
const StatusItems = Schema.Array(StatusItemText)

/** What the shared status line renderer and the command's stdin JSON read from the REPL session. */
export interface StatusLineDisplay {
  readonly setting: StatusLineSetting | null
  readonly command?: StatusLineCommandResult | undefined
  readonly pluginItems?: ReadonlyArray<StatusItemText> | undefined
  readonly facts?:
    | {
        readonly effort?: string | null
        readonly branch?: string | null
        readonly contextUsed?: number | null
        readonly tokens?: number | null
        readonly threadName?: string | null
      }
    | undefined
}

/** What `/status` prints: the thread, run, agent and model this terminal holds, then the installation's `runtime.info` answer, then the shared status line when asked. */
export const statusLines = (info: StatusInfo, session: StatusSession, statusLine?: StatusLineDisplay): ReadonlyArray<string> => {
  const lines = [
    `thread  ${session.threadId ?? '(new with the next message)'}`,
    `run     ${session.runId ?? '(none yet)'}`,
    `agent   ${session.agent ?? '(default)'} · model ${session.model ?? '(agent default)'}`,
    `project ${info.project ?? session.project} · home ${info.home} · approvals ${info.approvals}`,
  ]
  if (statusLine === undefined) return lines
  const facts: StatusLineSession = {
    threadId: session.threadId,
    threadName: statusLine.facts?.threadName ?? null,
    project: info.project ?? session.project,
    model: session.model ?? null,
    agent: session.agent ?? 'default',
    effort: statusLine.facts?.effort ?? null,
    approval: info.approvals,
    branch: statusLine.facts?.branch ?? null,
    contextUsed: statusLine.facts?.contextUsed ?? null,
    tokens: statusLine.facts?.tokens ?? null,
    status: session.runId === null ? '● idle' : '▶ active',
  }
  const setting = statusLine.setting
  if (setting?.command !== undefined) {
    if (statusLine.command?._tag === 'Text') return [...lines, statusLine.command.text]
    if (statusLine.command?._tag === 'Failed') {
      const fallback = StatusLine.fallback({
        setting: { items: setting.items },
        session: facts,
        pluginItems: statusLine.pluginItems,
        hint: statusLine.command.hint,
      })
      return [...lines, ...(fallback.text === '' ? [] : [fallback.text]), `hint: ${fallback.hint}`]
    }
  }
  const text = StatusLine.text(StatusLine.render({ setting, session: facts, pluginItems: statusLine.pluginItems }))
  return text === '' ? lines : [...lines, text]
}

/** The triggers plugin's supervisor stream, by id: it is optional, so this plugin neither requires nor imports it. */
const triggersRunId = 'triggers.run'

/**
 * The trigger supervisor: one per process, streaming every fire while the REPL is open, and nothing when this
 * installation has no `triggers.run` or `triggers.supervise` is off. "What keeps running while the prompt is up" is the
 * loop's question, so it lives with the loop.
 */
export const superviseTriggers = Effect.fn('repl triggers supervise')(function* (kernel: Pick<KernelShape, 'invoke' | 'operations' | 'streamEncoded'>) {
  if (!(yield* kernel.operations).some(operation => operation.id === triggersRunId)) return
  const setting = yield* kernel.invoke(configResolve, { key: 'triggers.supervise' }).pipe(Effect.option)
  if (Option.exists(setting, resolved => resolved.value === false)) return
  yield* kernel.streamEncoded(triggersRunId, {}).pipe(
    Stream.runDrain,
    Effect.catchCause(cause => Effect.logDebug('the trigger supervisor stopped; notre triggers run restarts it', cause)),
  )
})

/** The run an answer started (`threads.handoff` with `run`), which a thin terminal binds to once it moved to the thread. */
const decodeRunId = Schema.decodeUnknownOption(Schema.Struct({ runId: Schema.String }))

/** The input fields a generated command's positionals set, dotted (`threadId`, `atSeq`, `to.agent`). */
const positionalFields = (command: ReplGenerated) => command.positionals.map(positional => positional.field.key.join('.'))

/** An operation's answer as the JSON it travelled as. */
const decodeAnswer = Schema.decodeUnknownOption(Schema.Json)

/**
 * The `transcript` look's welcome block (`cli-repl.look`): what the session runs on, in a quiet frame, before the first
 * prompt. Drawn before the runtime boots, so it names only what the command line already knows: the version, the model
 * asked for (else the configured default) and the folder.
 */
export class ReplWelcome {
  static readonly block = (input: {
    readonly version: string
    readonly model: string | undefined
    readonly project: string
    /** The terminal's width: the box never wraps, and a long folder keeps its end (`…/app`). */
    readonly columns: number
  }): string => {
    const room = Math.max(24, input.columns - 4)
    const fit = (row: string) => (row.length <= room ? row : `${row.slice(0, 9)}…${row.slice(row.length - (room - 10))}`)
    const rows = [
      `◆ NOTREcode${input.version === '' ? '' : ` v${input.version}`}`,
      '',
      '  /help for commands · Shift+Tab cycles the approval mode',
      `  model  ${input.model ?? 'the configured default'}`,
      `  cwd    ${input.project}`,
    ].map(fit)
    const width = Math.max(...rows.map(row => row.length)) + 2
    return [`╭${'─'.repeat(width)}╮`, ...rows.map(row => `│ ${row.padEnd(width - 2)} │`), `╰${'─'.repeat(width)}╯`].join('\n')
  }
}

/** One REPL loop: a durable thread, turns streamed as they run, approvals answered with /approve, everything else a slash command. */
export const replLoop = <C extends ReplGenerated, R>(options: ReplLoopOptions<C, R>): Effect.Effect<void, CliFailure, R | ReplPlatform> =>
  Effect.scoped(
    Effect.gen(function* () {
      const out = yield* Output
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const stdio = yield* Stdio.Stdio
      const calls = options.calls
      const host = options.shell
      const slashNames = slashNamesOf(host.tableCommands)
      const session = yield* Ref.make<Session>({
        threadId: null,
        project: options.project,
        agent: options.options.agent,
        model: options.options.model,
        runId: null,
        shown: null,
        choices: {},
      })
      /** Whether a turn is being driven here: a follower never reprints a result this terminal already renders. */
      const turnActive = yield* Ref.make(false)
      /** Runs this REPL answered itself: an approval from another shell is the only case the follower reports. */
      const handledLocally = yield* Ref.make<ReadonlySet<string>>(new Set())
      const followed = yield* Ref.make<ReadonlySet<string>>(new Set())
      /** The `cli-repl.aliases` table, read once when first needed: the prompt is drawn before the runtime boots. */
      const aliasesRef = yield* Ref.make<Readonly<Record<string, string>> | null>(null)
      const loadAliases = () =>
        Effect.gen(function* () {
          const cached = yield* Ref.get(aliasesRef)
          if (cached !== null) return cached
          const loaded = yield* calls.invoke(configResolve, { key: 'cli-repl.aliases' }).pipe(
            Effect.map(resolved => SlashAliases.decode(resolved.value)),
            Effect.orElseSucceed((): Readonly<Record<string, string>> => ({})),
          )
          yield* Ref.set(aliasesRef, loaded)

          return loaded
        })
      const loadContributions = () =>
        calls.invokeEncoded('ui.contributions', {}).pipe(
          Effect.map(ComposerCommands.read),
          Effect.orElseSucceed((): ReadonlyArray<ContributedSlash> => []),
        )
      const knownCommandNames = (aliases: Readonly<Record<string, string>>) =>
        Effect.gen(function* () {
          const introduced = (yield* loadContributions()).map(command => command.slash)
          const shell = [...topWordsOf(host.tableCommands), ...topWordsOf(yield* host.generatedCommands)]

          return [...new Set([...slashCommands.map(command => command.name), ...Object.keys(aliases), ...introduced, ...shell])]
        })
      const loopScope = yield* Effect.scope
      /**
       * Steers a CLI runtime queued as next turns while this terminal drove one (`delivered: "queued"`), and the watch that
       * finds the first of those turns: it is started at the steer, before the turn it follows can end.
       */
      const queuedNext = yield* Ref.make<{ readonly count: number; readonly watch: Fiber.Fiber<Option.Option<string>> | undefined }>({
        count: 0,
        watch: undefined,
      })
      const watchNextTurn = (threadId: string, after: string) => Effect.forkIn(turns.nextRun({ kernel: calls, threadId, after }), loopScope)
      const opened = (thread: { readonly id: string; readonly project: string | null }, runId: string | null = null) =>
        options.onThread?.({ threadId: thread.id, project: thread.project ?? options.project, runId }) ?? Effect.void
      /** The last messages of a thread: what a resume prints before the prompt, and `/switch` prints too. */
      const showHistory = (thread: { readonly id: string; readonly title: string }) =>
        Effect.gen(function* () {
          const page = yield* calls.invoke(messagesList, { thread: thread.id, limit: 10, order: 'desc' })
          const transcript = (yield* Ref.get(look)) === 'transcript'
          yield* out.status(transcript ? `↳ ${thread.title}` : `[thread ${thread.id}: ${thread.title}]`)
          for (const message of [...page.messages].reverse()) {
            // The loop's context reminder is for its agent: one quiet line, never its `<system-reminder>` text.
            const reminder = TerminalMessages.notice(message.parts)
            if (reminder !== undefined) {
              yield* out.status(reminder)
              continue
            }
            const text =
              TerminalMessages.answers(message.parts) ??
              TerminalMessages.subagentQuestion(message.parts) ??
              message.parts.flatMap(part => (part._tag === 'Text' ? [part.text] : [])).join(' ')
            if (text.length > 0) yield* out.line(transcript ? `${message.author.kind === 'human' ? '>' : '●'} ${text}` : `${message.author.kind}: ${text}`)
          }
        })
      const raw = yield* stdio.stdinIsTerminal
      const keys = raw ? yield* keyFeed : undefined
      /** The most recently updated thread of this project: `-c`, and `--resume` with no id off a terminal. */
      const mostRecent = Effect.gen(function* () {
        const page = yield* calls.invoke(threadsList, { project: options.project, limit: 1 })
        const latest = page.threads[0]
        if (latest === undefined)
          return yield* failure(
            `no thread in ${options.project} to continue`,
            'Drop -c to start a new thread, or pass --resume <threadId> (`notre threads list`).',
            'not_found',
          )

        return latest
      })
      /** `--resume` and `/resume` with no id on a terminal: this project's recent threads, each with its last message. */
      const pickThread = (cancelNotice = '[no thread picked: starting a new thread]') =>
        Effect.gen(function* () {
          if (keys === undefined) return yield* mostRecent
          // The picker is a screen only `-r` with no id shows: imported here, not with the loop, so a plain REPL boot and
          // its line editor never load it.
          const { pickerLimit, pickerPreview, threadPicker } = yield* Effect.promise(() => import('./thread-picker.ts'))
          const page = yield* calls.invoke(threadsList, { project: options.project, limit: pickerLimit })
          if (page.threads.length === 0)
            return yield* failure(`no thread in ${options.project} to resume`, 'Start one with a message, or `notre threads new "<title>"`.', 'not_found')
          const rows = yield* Effect.forEach(
            page.threads,
            thread =>
              calls
                .invoke(messagesList, { thread: thread.id, order: 'desc', limit: 1 })
                .pipe(Effect.map(previewed => ({ thread, preview: pickerPreview(previewed.messages[0]) }))),
            { concurrency: 'unbounded' },
          )
          const now = yield* Clock.currentTimeMillis
          let state = threadPicker.start(rows)
          let drawn = 0
          const draw = (current: typeof state) =>
            Effect.sync(() => {
              const lines = threadPicker.lines({ state: current, now, project: options.project })
              drawn = lines.length
              return `${lines.join('\n')}\n`
            })
          const erase = () => out.diagnostic(`\u001b[${drawn}A\u001b[0J`)
          yield* out.diagnostic(yield* draw(state))
          while (true) {
            const pressed = yield* Queue.take(keys).pipe(Effect.option)
            if (Option.isNone(pressed)) {
              yield* erase()
              return undefined
            }
            const step = threadPicker.step(state, pressed.value)
            const settled = yield* Match.valueTags(step, {
              Redraw: redraw =>
                Effect.gen(function* () {
                  state = redraw.state
                  yield* erase()
                  yield* out.diagnostic(yield* draw(state))

                  return Option.none()
                }),
              Pick: pick => Effect.as(erase(), Option.some(pick.thread)),
              Cancel: () => erase().pipe(Effect.andThen(out.status(cancelNotice)), Effect.as(Option.some(undefined))),
              None: () => Effect.succeed(Option.none()),
            })
            if (Option.isSome(settled)) return settled.value
          }
        })
      // `--resume <id>` opens that thread (a unique id prefix is enough); `-c` opens the most recently updated thread of
      // this project; `--resume` with no id picks one here, or continues the most recent one off a terminal. All print
      // its last messages, so a resumed session shows where the conversation was.
      const requested = options.options.thread
      const resumed: Effect.Effect<Thread | undefined, CliFailure, R | ReplPlatform> = Effect.gen(function* () {
        if (requested !== undefined) return yield* calls.invoke(threadsGet, { thread: requested })
        if (!options.options.resumePick) return options.options.continueLast ? yield* mostRecent : undefined
        if (keys !== undefined) return yield* pickThread()
        const latest = yield* mostRecent
        yield* out.status(`[--resume with no thread: no terminal to pick one, continuing the most recent thread ${latest.id}]`)

        return latest
      })
      const openedThread = yield* resumed
      if (openedThread !== undefined) {
        yield* Ref.update(session, current => ({ ...current, threadId: openedThread.id, project: openedThread.project ?? current.project }))
        yield* opened(openedThread)
        yield* showHistory(openedThread)
      }

      const historyFile = path.join(options.home, 'history')
      /**
       * `cli-repl.look`, as this home last resolved it: the banner and the first prompt are drawn before the runtime boots,
       * so they read the copy kept in `repl-look`, and the setting resolved once the runtime answers takes over (and is
       * kept) from the first turn on. A home with no copy yet (the first REPL after a pack install) waits for the setting
       * once, so its first banner already has the look the pack picked.
       */
      const lookFile = path.join(options.home, 'repl-look')
      const keptText = yield* fs.readFileString(lookFile).pipe(Effect.option)
      const look = yield* Ref.make<TurnLook>(Option.isSome(keptText) && keptText.value.trim() === 'transcript' ? 'transcript' : 'bracketed')
      const resolveLook = calls.invoke(configResolve, { key: 'cli-repl.look' }).pipe(
        Effect.map((resolved): TurnLook => (resolved.value === 'transcript' ? 'transcript' : 'bracketed')),
        Effect.flatMap(resolved =>
          Effect.andThen(
            Ref.set(look, resolved),
            Option.isSome(keptText) && keptText.value.trim() === resolved
              ? Effect.void
              : fs.writeFileString(lookFile, `${resolved}\n`, { mode: 0o600 }).pipe(Effect.ignore),
          ),
        ),
        Effect.ignore,
      )
      const lookResolved = yield* Ref.make(false)
      if (Option.isNone(keptText)) yield* Ref.set(lookResolved, true).pipe(Effect.andThen(resolveLook))
      const keptLook = yield* Ref.get(look)
      const currentLook = Effect.gen(function* () {
        if (!(yield* Ref.getAndSet(lookResolved, true))) yield* resolveLook
        return yield* Ref.get(look)
      })
      const saved = yield* fs.readFileString(historyFile).pipe(Effect.orElseSucceed(() => ''))
      const history = saved
        .split('\n')
        .filter(line => line.length > 0)
        .slice(-historyLimit)
      const remember = (line: string) =>
        line.trim().length === 0
          ? Effect.void
          : fs.writeFileString(historyFile, `${line.replaceAll('\n', ' ')}\n`, { flag: 'a', mode: 0o600 }).pipe(Effect.ignore)

      const editor = yield* Ref.make<EditorState>(lineEditor.empty(history))
      const prompt = Effect.map(Effect.all([Ref.get(session), Ref.get(look)]), ([current, shownLook]) =>
        shownLook === 'transcript' ? '> ' : current.threadId === null ? 'notre › ' : `notre ${current.threadId.slice(0, 8)} › `,
      )
      /**
       * The first prompt a person can type at: a caller boots behind it (`onPromptShown`), so it runs once, whichever mode
       * wrote the line — a session that resumed, drew its history and then prompts is still the first prompt.
       */
      const promptAnnounced = yield* Ref.make(false)
      const announcePrompt = Effect.gen(function* () {
        if (yield* Ref.getAndSet(promptAnnounced, true)) return
        yield* options.onPromptShown ?? Effect.void
      })

      /**
       * What one Tab offers for the mention being typed: the paths `fs.mentions` ranks for it, this project's threads
       * (by title or id), the agents and the backlog items — read once per Tab, never per keystroke, and each source's
       * failure just drops its rows. Nothing is read unless an `@` word sits at the cursor.
       */
      const mentionRows = (state: EditorState) =>
        Effect.gen(function* () {
          const typing = lineEditor.mentionTyping(state)
          if (typing === null) return []
          const current = yield* Ref.get(session)
          const wanted = (kind: 'file' | 'thread' | 'agent' | 'backlog') => typing.kind === null || typing.kind === kind
          const [files, threads, agents, backlog] = yield* Effect.all(
            [
              wanted('file')
                ? calls.invoke(fsMentions, { query: typing.target, limit: mentionLimit }).pipe(
                    Effect.map(found => found.paths),
                    Effect.orElseSucceed((): ReadonlyArray<string> => []),
                  )
                : Effect.succeed<ReadonlyArray<string>>([]),
              wanted('thread')
                ? calls.invoke(threadsList, { project: current.project, limit: mentionLimit }).pipe(
                    Effect.map(page => page.threads),
                    Effect.orElseSucceed((): ReadonlyArray<Thread> => []),
                  )
                : Effect.succeed<ReadonlyArray<Thread>>([]),
              wanted('agent')
                ? calls.invoke(agentsList, {}).pipe(Effect.orElseSucceed((): ReadonlyArray<{ readonly id: string }> => []))
                : Effect.succeed<ReadonlyArray<{ readonly id: string }>>([]),
              wanted('backlog')
                ? calls.invokeEncoded('backlog.list', typing.target === '' ? { limit: mentionLimit } : { search: typing.target, limit: mentionLimit }).pipe(
                    Effect.flatMap(answer => Schema.decodeUnknownEffect(BacklogMentions)(answer)),
                    Effect.map(found => found.items),
                    Effect.orElseSucceed((): ReadonlyArray<{ readonly id: string; readonly title: string }> => []),
                  )
                : Effect.succeed<ReadonlyArray<{ readonly id: string; readonly title: string }>>([]),
            ] as const,
            { concurrency: 4 },
          )

          return mentionCandidates({ kind: typing.kind, files, threads, agents, backlog })
        })

      /** Raw mode: the line editor. Line mode (pipes, `notre repl` without a terminal): Terminal.readLine. */
      const readLine: Effect.Effect<Read> = Effect.gen(function* () {
        const shown = yield* prompt
        const notices = options.notices
        if (keys === undefined) {
          if (notices !== undefined) yield* out.diagnostic((yield* Queue.clear(notices)).join(''))
          yield* out.diagnostic(shown)
          yield* announcePrompt
          const terminal = yield* Terminal.Terminal
          return yield* terminal.readLine.pipe(
            Effect.map(Option.some),
            Effect.orElseSucceed(() => Option.none<string>()),
          )
        }
        yield* out.diagnostic(lineEditor.render(shown, yield* Ref.get(editor)))
        yield* announcePrompt
        const nextKey = Effect.map(Queue.take(keys).pipe(Effect.option), key => ({ _tag: 'Key' as const, key }))
        const next =
          notices === undefined
            ? nextKey
            : Effect.raceFirst(
                nextKey,
                Effect.map(Queue.take(notices), text => ({ _tag: 'Notice' as const, text })),
              )
        while (true) {
          const event = yield* next
          if (event._tag === 'Notice') {
            yield* out.diagnostic(`\r\u001b[2K${event.text}${lineEditor.render(shown, yield* Ref.get(editor))}`)
            continue
          }
          const key = event.key
          if (Option.isNone(key)) return Option.none<string>()
          const step = lineEditor.step(yield* Ref.get(editor), key.value)
          yield* Ref.set(editor, step.state)
          const submitted = yield* Match.valueTags(step.action, {
            Submit: submit => Effect.as(out.diagnostic('\n'), Option.some(Option.some(submit.line))),
            Exit: () => Effect.as(out.diagnostic('\n'), Option.some(Option.none<string>())),
            ArmExit: () =>
              Effect.as(out.diagnostic(`\n(Ctrl-C again to leave; threads and runs stay)\n${lineEditor.render(shown, step.state)}`), Option.none()),
            Complete: () =>
              Effect.gen(function* () {
                const completed =
                  lineEditor.mentionTyping(step.state) === null
                    ? lineEditor.complete(
                        step.state,
                        step.state.buffer.startsWith('/') ? [...slashNames, ...Object.keys(yield* loadAliases()).map(name => `/${name}`)] : [],
                      )
                    : lineEditor.completeMention(step.state, yield* mentionRows(step.state))
                yield* Ref.set(editor, completed)
                yield* out.diagnostic(lineEditor.render(shown, completed))

                return Option.none()
              }),
            // Shift+Tab cycles the approval mode through the same operation `/permissions` and the TUI palette call.
            Cycle: () =>
              Effect.gen(function* () {
                const current = yield* Ref.get(session)
                const outcome = yield* calls
                  .invoke(approvalsCycleMode, current.threadId !== null ? { thread: current.threadId } : { project: current.project })
                  .pipe(Effect.result)
                yield* out.status(
                  Result.isFailure(outcome) ? `could not cycle the approval mode: ${outcome.failure.message}` : `[approval mode ${outcome.success.mode}]`,
                )
                yield* out.diagnostic(lineEditor.render(shown, yield* Ref.get(editor)))

                return Option.none()
              }),
            Redraw: () => Effect.as(out.diagnostic(lineEditor.render(shown, step.state)), Option.none()),
            None: () => Effect.succeed(Option.none()),
          })
          if (Option.isSome(submitted)) return submitted.value
        }
      }).pipe(Effect.provideService(Terminal.Terminal, yield* Terminal.Terminal))

      /**
       * Runs a turn in the foreground. On a terminal, Ctrl-C interrupts it (`agent.interrupt`, then the run ends
       * `cancelled`); a second Ctrl-C while that settles leaves the REPL. Approvals park the run: /approve answers.
       */
      const foreground = (turn: Effect.Effect<TurnOutcome, CliFailure, R | ReplPlatform>) =>
        Effect.gen(function* () {
          const fiber = yield* Effect.forkChild(turn, { startImmediately: true })
          if (keys === undefined) return { leave: false, exit: yield* Fiber.await(fiber) }
          const leave = yield* Deferred.make<void>()
          /** Typed while the turn runs: Enter steers it (`agent.steer`), so the next message never waits for the turn to end. */
          const steer = (line: string) =>
            Effect.gen(function* () {
              const parsed = ReplInput.steerLine(line)
              const runId = (yield* Ref.get(session)).runId
              if (parsed === undefined) return yield* out.status('[type a message to steer the turn, or /now <message> to stop the step]')
              // A line is steering only once the turn's run is journaled: before that there is nothing to steer, and the
              // turn ends on its own if no run ever appears.
              if (runId === null || Option.isNone(yield* calls.invoke(runsGet, { runId }).pipe(Effect.option)))
                return yield* out.status('[the turn has not started a run yet, so nothing was sent; wait for it, or Ctrl-C to cancel]')
              const steered = yield* calls.invoke(agentSteer, { runId, text: parsed.text, mode: parsed.mode, idempotencyKey: WallClock.randomId() })
              const threadId = (yield* Ref.get(session)).threadId
              if (steered.delivered === 'queued' && threadId !== null) {
                const pending = yield* Ref.get(queuedNext)
                const watch = pending.watch ?? (yield* watchNextTurn(threadId, runId))
                yield* Ref.set(queuedNext, { count: pending.count + 1, watch })
              }
              if (steered.delivered === 'new-run') return yield* out.status('[steer sent: it starts the next turn]')
              if (steered.delivered === 'queued') {
                const note = parsed.mode === 'now' && steered.mode === 'next-step' ? '; this turn cannot take a new prompt mid-run' : ''
                return yield* out.status(`[steer sent: queued as the next turn${note}]`)
              }
              return yield* out.status(steered.mode === 'now' ? '[steer sent: stopping the current step]' : '[steer sent: read at the next step]')
            }).pipe(Effect.catch(error => out.status(`[steer failed: ${error.message}; hint: ${error.hint}]`)))
          const watcher = yield* Effect.forkChild(
            Effect.gen(function* () {
              let pressed = 0
              let typed = ''
              while (true) {
                const key = yield* Queue.take(keys).pipe(Effect.option)
                if (Option.isNone(key)) return yield* Deferred.succeed(leave, undefined)
                if (key.value.name === 'return' || key.value.name === 'enter') {
                  yield* out.diagnostic('\n')
                  const line = typed.trim()
                  typed = ''
                  // `/stop` while the turn runs stops it, as Ctrl-C does; it is never sent to the agent as a message.
                  if (line === '/stop') {
                    pressed = 1
                    yield* out.status('[stopping the turn… Ctrl-C to leave the REPL]')
                    yield* Effect.forkChild(Fiber.interrupt(fiber))
                    continue
                  }
                  yield* steer(line)
                  continue
                }
                if (key.value.name === 'backspace') {
                  typed = typed.slice(0, -1)
                  yield* out.diagnostic(`\r\u001b[K› ${typed}`)
                  continue
                }
                if (!key.value.ctrl && !key.value.meta && key.value.input !== undefined && key.value.input.length > 0 && key.value.input >= ' ') {
                  typed += key.value.input
                  yield* out.diagnostic(typed.length === key.value.input.length ? `\n› ${typed}` : key.value.input)
                  continue
                }
                if (!(key.value.ctrl && key.value.name === 'c')) continue
                pressed += 1
                if (pressed > 1) return yield* Deferred.succeed(leave, undefined)
                yield* out.status('\n[stopping the turn… Ctrl-C again to leave the REPL]')
                yield* Effect.forkChild(Fiber.interrupt(fiber))
              }
            }),
          )
          const result = yield* Effect.raceFirst(
            Effect.map(Fiber.await(fiber), exit => ({ leave: false, exit })),
            Effect.map(Deferred.await(leave), () => ({ leave: true, exit: undefined })),
          )
          yield* Fiber.interrupt(watcher)

          return result
        })

      /**
       * A parked turn can be approved from another shell; the driver then lives there, so this terminal would print nothing.
       * Follow the run's journal and, once it settles, print the thread's last agent reply and the state it ended in.
       */
      const followElsewhere = (runId: string, threadId: string, key: string) =>
        Effect.gen(function* () {
          const seen = yield* Ref.get(followed)
          if (seen.has(runId)) return
          yield* Ref.update(followed, current => new Set(current).add(runId))
          let resumed = false
          // Replayed from the park this terminal showed, not from now: an answer given right after the printed question is
          // in the journal already, and a live subscription would have missed the `running` entry it starts with.
          const settled = yield* calls.stream(runsWatch, { runId }).pipe(
            Stream.dropUntil(entry => entry.event._tag === 'Lifecycle' && entry.event.state === 'waitingApproval' && entry.event.pendingApproval?.key === key),
            Stream.tap(entry =>
              Effect.sync(() => {
                if (entry.event._tag === 'Lifecycle' && entry.event.state === 'running') resumed = true
              }),
            ),
            Stream.filter(entry => resumed && entry.event._tag === 'Lifecycle' && RunStates.isTerminal(entry.event.state)),
            Stream.runHead,
          )
          if (Option.isNone(settled)) return
          if ((yield* Ref.get(handledLocally)).has(runId)) return
          if (yield* Ref.get(turnActive)) return
          const state = Option.match(settled, {
            onNone: () => 'completed',
            onSome: entry => (entry.event._tag === 'Lifecycle' ? entry.event.state : 'completed'),
          })
          yield* out.status(`▶ run ${runId} was approved from another shell; it ${state === 'completed' ? 'completed' : state} there.`)
          if (state === 'completed') {
            const page = yield* calls.invoke(messagesList, { thread: threadId, order: 'desc', limit: 5 }).pipe(Effect.option)
            if (Option.isSome(page)) {
              const reply = page.value.messages
                .filter(message => message.author.kind === 'agent')
                .flatMap(message => message.parts.flatMap(part => (part._tag === 'Text' ? [part.text] : [])))
                .join(' ')
                .trim()
              if (reply.length > 0) yield* out.line(reply)
            }
          }
        }).pipe(Effect.forkChild({ startImmediately: true }), Effect.ignore)

      /** Prints the approval a run waits for and remembers it as the one `/approve` answers. */
      const showApproval = (runId: string, pending: PendingApproval) =>
        Effect.andThen(
          Ref.update(session, current => ({ ...current, shown: { runId, key: pending.key, request: pending.request?.digest } })),
          out.status(
            `⏸ approval needed: ${pending.reason}\n  /approve to run it, /reject [reason] to refuse (run ${runId}) · or y, n, a (allow for this thread)`,
          ),
        )

      const report = (outcome: TurnOutcome, threadId: string) =>
        Effect.gen(function* () {
          const run = outcome.run
          yield* Ref.update(session, current => ({ ...current, runId: run.runId }))
          if (run.state === 'waitingApproval' && run.pendingApproval !== null) {
            const pending = run.pendingApproval
            yield* showApproval(run.runId, pending)
            return yield* followElsewhere(run.runId, threadId, pending.key)
          }
          if (run.state === 'failed') return yield* out.status(`✗ the turn failed: ${run.reason ?? 'no reason recorded'} (notre runs show ${run.runId})`)
          if (run.state === 'cancelled') return yield* out.status(`■ the turn was cancelled${run.reason === null ? '' : `: ${run.reason}`} (run ${run.runId})`)
        })

      /** Follows a turn and prints it; returns true when the person asked to leave during it. */
      const drive = (start: Parameters<typeof turns.run>[0]['start'], threadId: string): Effect.Effect<boolean, CliFailure, R | ReplPlatform> =>
        Effect.gen(function* () {
          if (start._tag !== 'message') yield* Ref.update(handledLocally, current => new Set(current).add(start.runId))
          yield* Ref.set(turnActive, true)
          const current = yield* Ref.get(session)
          const transcript = turns.transcript()
          const drawn = yield* currentLook
          const phase = yield* turnRender.progressIn(drawn)
          const result = yield* foreground(
            turnRender.withProgress(
              phase,
              turns.run<R | Output>({
                kernel: calls,
                threadId,
                start,
                agent: current.agent,
                model: current.model,
                decide: () => Effect.succeed('park' as const),
                // Every park is shown by `showApproval`, with its reason and the answers: the bracketed line would repeat it.
                emit: turnRender.textRenderer(transcript.push, phase, true, drawn),
                onRun: runId =>
                  Effect.andThen(
                    Ref.update(session, state => ({ ...state, runId })),
                    options.onThread?.({ threadId, project: current.project, runId }) ?? Effect.void,
                  ),
              }),
            ),
          ).pipe(Effect.ensuring(Ref.set(turnActive, false)))
          if (result.exit !== undefined) {
            if (result.exit._tag === 'Success') yield* report(result.exit.value, threadId)
            else {
              const failure = Cause.findErrorOption(result.exit.cause)
              if (Option.isSome(failure)) yield* out.status(`error: ${failure.value.message}\nhint: ${failure.value.hint}`)
              else if (Cause.hasInterruptsOnly(result.exit.cause)) yield* out.status('■ stopped')
            }
          }
          const queued = yield* Ref.getAndSet(queuedNext, { count: 0, watch: undefined })
          if (queued.watch === undefined) return result.leave
          // The queue sends a steered message once this turn completed: any other end leaves it queued, unanswered here.
          if (result.leave || result.exit?._tag !== 'Success' || result.exit.value.run.state !== 'completed') {
            yield* Fiber.interrupt(queued.watch)
            return result.leave
          }
          const next = yield* Fiber.join(queued.watch).pipe(Effect.timeoutOption('30 seconds'), Effect.map(Option.flatten))
          if (Option.isNone(next)) {
            yield* Fiber.interrupt(queued.watch)
            yield* out.status(`[the queued message has not started its turn yet; notre threads messages ${threadId} shows its answer]`)
            return false
          }
          if (queued.count > 1) yield* Ref.set(queuedNext, { count: queued.count - 1, watch: yield* watchNextTurn(threadId, next.value) })
          return yield* drive({ _tag: 'follow', runId: next.value }, threadId)
        })

      const send = (text: string) =>
        Effect.gen(function* () {
          const current = yield* Ref.get(session)
          const project = current.project
          const threadId =
            current.threadId ?? (yield* calls.invoke(threadsCreate, { title: ThreadTitles.fromMessage(text), project }).pipe(Effect.map(thread => thread.id)))
          if (current.threadId === null) {
            yield* Ref.update(session, state => claimingDraft(state, threadId))
            if ((yield* currentLook) === 'bracketed') yield* out.status(`[thread ${threadId}]`)
            yield* opened({ id: threadId, project })
          }
          const expanded = yield* expandMentions({ text, project })
          if (expanded.attached.length > 0) yield* out.status(`[attached ${expanded.attached.join(', ')}]`)
          if (expanded.skipped.length > 0) yield* out.status(`[too large to attach: ${expanded.skipped.join(', ')}; the agent can read them]`)
          return yield* drive({ _tag: 'message', parts: expanded.parts, attachments: expanded.attachments }, threadId)
        })

      const answer = (kind: 'approve' | 'reject', reason: string | undefined, remember?: 'thread') =>
        Effect.gen(function* () {
          const current = yield* Ref.get(session)
          if (current.runId === null || current.threadId === null) return yield* Effect.as(out.status('no run is waiting; send a message first.'), false)
          const run = yield* calls.invoke(runsGet, { runId: current.runId })
          if (run.state !== 'waitingApproval') return yield* Effect.as(out.status(`run ${run.runId} is ${run.state}, not waiting for approval.`), false)
          const pending = run.pendingApproval
          const shown = current.shown?.runId === run.runId ? current.shown : null
          // An approve answers only the call printed here: one this terminal never showed is printed first, to approve after.
          if (kind === 'approve' && pending !== null && (shown === null || shown.key !== pending.key || shown.request !== pending.request?.digest)) {
            if (shown !== null) yield* out.status(`the call run ${run.runId} waits on changed since you read it, so nothing was approved.`)
            return yield* Effect.as(showApproval(run.runId, pending), false)
          }
          return yield* drive({ _tag: 'answer', runId: run.runId, answer: kind, reason, shown: shown ?? undefined, remember }, current.threadId)
        })

      /**
       * A bare y, n or a typed at a printed approval prompt answers it (QA 2026-12-11 codex-b B): sent as a message it
       * spent a whole agent turn whose answer this terminal never printed. Only while the run this REPL showed still waits.
       */
      const quickAnswer = (trimmed: string) =>
        Effect.gen(function* () {
          const key = quickApprovalKeys.get(trimmed.toLowerCase())
          const current = yield* Ref.get(session)
          if (key === undefined || current.shown === null || current.shown.runId !== current.runId) return Option.none<boolean>()
          const run = yield* calls.invoke(runsGet, { runId: current.shown.runId }).pipe(Effect.option)

          if (Option.isNone(run) || run.value.state !== 'waitingApproval') return Option.none<boolean>()
          return Option.some(yield* answer(key.kind, undefined, key.remember))
        })

      const help = Effect.gen(function* () {
        for (const command of slashCommands) yield* out.line(`${command.usage.padEnd(28)}${command.summary}`)
        const aliases = yield* loadAliases()
        for (const alias of SlashAliases.entries(aliases)) {
          if (slashCommands.some(own => own.name === alias.name)) continue
          const target = slashCommands.find(own => own.name === alias.target)
          yield* out.line(`${`/${alias.name}`.padEnd(28)}Alias for /${alias.target}${target === undefined ? '.' : ` — ${target.summary}`}`)
        }
        const contributed = yield* loadContributions()
        for (const command of contributed) {
          if (slashCommands.some(own => own.name === command.slash) || aliases[command.slash] !== undefined) continue
          const generated = yield* host.generatedFor(command.operation)
          const usage = ComposerCommands.usage(command, generated === undefined ? [] : positionalFields(generated))
          yield* out.line(`${usage.padEnd(28)}${command.description ?? command.title}`)
        }
        yield* out.line(`${'!<command>'.padEnd(28)}Run a shell command in the project (shell.run).`)
        yield* out.line(`${'@path'.padEnd(28)}Attach a file's content to your message.`)
        yield* out.line('')
        yield* out.line('Every command runs as /<command> too:')
        for (const entry of [...host.tableCommands, ...(yield* host.generatedCommands)])
          if (entry.path.length > 0) yield* out.line(`  /${entry.path.padEnd(26)}${entry.summary}`)
      })

      const pickFrom = <A>(label: string, list: ReadonlyArray<A>, render: (item: A) => string) =>
        list.length === 0 ? out.line(`no ${label}.`) : Effect.forEach(list, item => out.line(render(item)), { discard: true })

      const unreadable = (what: string) =>
        failure(
          `${what} answered data this REPL could not read`,
          'Run `notre upgrade` to match the plugin that serves it, or `notre doctor` to see which version answered.',
          'operation_failed',
        )
      const decodeEffort = Schema.decodeUnknownEffect(EffortRouteAnswer)
      const decodeRules = Schema.decodeUnknownEffect(PolicyRulesAnswer)
      const decodeHooks = Schema.decodeUnknownEffect(HooksListAnswer)
      const decodeAgents = Schema.decodeUnknownEffect(AgentsListAnswer)
      const decodeInstructions = Schema.decodeUnknownEffect(InstructionsListAnswer)
      const decodeDoctor = Schema.decodeUnknownEffect(DoctorReport)

      /** A plugin's `/` command by name (`ComposerCommand` in `ui.contributions`); none on a server without the layout. */
      const contributedCommand = (name: string) => Effect.map(loadContributions(), commands => commands.find(command => command.slash === name))

      /**
       * Runs it as its operation's `notre` command: the words after the name are that command's flags and arguments over the
       * declared input, its answer prints as `notre` prints it, and `opens` moves this session to the thread it names.
       */
      const runContributed = (command: ContributedSlash, words: ReadonlyArray<string>) =>
        Effect.gen(function* () {
          const current = yield* Ref.get(session)
          const input = ComposerCommands.input(command, current.threadId)
          if (input === null) return yield* out.status(`/${command.slash} acts on a thread: send a message first.`)
          const generated = yield* host.generatedFor(command.operation)
          if (generated === undefined)
            return yield* out.status(
              `/${command.slash} runs ${command.operation}, which this connection does not expose; \`notre ops describe ${command.operation}\` says why.`,
            )
          const argv = SlashArgv.parse({ command: generated, words, preset: ComposerCommands.preset(command) })
          if (argv === undefined)
            return yield* out.status(
              `usage: ${ComposerCommands.usage(command, positionalFields(generated))} [flags of \`notre ${generated.path.join(' ')}\`] (\`notre ${generated.path.join(' ')} --help\` lists them)`,
            )
          // The plugin set the opt-in in its declaration (`/rewind <id>`: typing the id is the confirmation).
          const confirmed = generated.confirmKey !== undefined && input[generated.confirmKey] === true
          const output = yield* host.runGenerated({
            command: generated,
            values: argv.values,
            positionals: argv.positionals,
            input: argv.input ?? JSON.stringify(input),
            yes: argv.yes || confirmed,
          })
          const target = ComposerCommands.opened(
            command,
            Option.getOrElse(decodeAnswer(output), () => null),
          )
          if (Result.isFailure(target)) return yield* failure(target.failure.message, target.failure.hint, 'not_found')
          const runId = Option.getOrNull(Option.map(decodeRunId(output), answer => answer.runId))
          const threadId = target.success ?? current.threadId
          if (threadId !== null && threadId !== current.threadId) {
            yield* Ref.update(session, state => carryingTo(state, threadId))
            yield* out.status(`[now in ${threadId}${current.threadId === null ? '' : ` · /switch ${current.threadId} goes back`}]`)
            yield* opened({ id: threadId, project: current.project }, runId)
          }
          // A run the answer started there (`/handoff`'s target agent) is followed in the foreground, as a sent message's is.
          if (threadId !== null && runId !== null && command.opens !== undefined) return yield* drive({ _tag: 'follow', runId }, threadId)

          return false
        })

      /** Returns true to leave the REPL. */
      const slash = (line: string): Effect.Effect<boolean, CliFailure, R | ReplPlatform> =>
        Effect.gen(function* () {
          const words = ReplInput.splitWords(line.slice(1))
          const [typedName, ...rest] = words
          // Leaving never waits on the runtime: `/exit` at the first prompt must not boot it to read the alias table.
          if (typedName === 'exit' || typedName === 'quit') return true
          const aliases = yield* loadAliases()
          const resolution = typedName === undefined ? ({ kind: 'none' } as const) : SlashAliases.target(typedName, aliases)
          if (resolution.kind === 'cycle') {
            yield* out.status(`alias loop: /${typedName ?? ''} → ${resolution.name}; set cli-repl.aliases so each alias names a command.`)
            return false
          }
          const name = resolution.kind === 'target' ? resolution.target : typedName
          const argument = rest.join(' ')
          const current = yield* Ref.get(session)
          switch (name) {
            case undefined:
            case 'help':
              yield* help
              return false
            case 'exit':
            case 'quit':
              return true
            case 'project': {
              const switched = yield* options.onProjectSwitch?.(argument.length === 0 ? undefined : argument) ?? Effect.succeed(Option.none<string>())
              if (Option.isNone(switched)) {
                if (options.onProjectSwitch === undefined)
                  yield* out.status(`[this REPL runs in-process on ${current.project}: start it with cli.sharedServer auto to switch projects]`)
                return false
              }
              yield* Ref.update(session, state => ({ ...state, project: switched.value, threadId: null, runId: null }))
              yield* out.status(`[project ${switched.value}: the next message starts a thread there]`)
              return false
            }
            case 'detach': {
              const detached = options.onDetach === undefined ? false : yield* options.onDetach
              if (!detached) {
                yield* out.status('[nothing to detach: this REPL owns its runs, and they end with it]')
                return false
              }
              yield* out.status(
                current.runId === null
                  ? '[detached: a turn this terminal started keeps running]'
                  : `[detached: the turn keeps running · follow it with \`notre runs watch ${current.runId}\`]`,
              )
              return true
            }
            case 'new':
              if (argument.length === 0) {
                yield* Ref.update(session, state => landingOn(state, null))
                yield* out.status('[new thread: it starts with your next message]')
                return false
              }
              {
                const thread = yield* calls.invoke(threadsCreate, { title: argument, project: current.project })
                yield* Ref.update(session, state => claimingDraft(state, thread.id))
                yield* out.status((yield* currentLook) === 'transcript' ? `↳ ${thread.title}` : `[thread ${thread.id}: ${thread.title}]`)
                yield* opened(thread)
              }
              return false
            case 'clear':
              yield* Ref.update(session, state => landingOn(state, null))
              yield* out.status('[new thread: it starts with your next message]')
              return false
            case 'resume': {
              const picked =
                argument.length > 0
                  ? yield* calls.invoke(threadsGet, { thread: argument })
                  : keys !== undefined
                    ? yield* pickThread('[no thread picked: staying on this thread]')
                    : yield* mostRecent.pipe(Effect.catch(error => Effect.as(out.status(`[${error.message}] ${error.hint}`), undefined)))
              if (picked === undefined) return false
              if (picked.project !== null && picked.project !== current.project) {
                yield* Ref.update(session, state => ({ ...state, project: picked.project ?? current.project }))
                yield* out.status(`[project ${picked.project}]`)
              }
              yield* Ref.update(session, state => landingOn(state, picked.id))
              yield* showHistory(picked)
              yield* opened(picked)
              return false
            }
            case 'threads':
              if (rest.length > 0) break
              {
                const page = yield* calls.invoke(threadsList, { project: current.project, limit: 20 })
                yield* pickFrom(
                  'threads in this project yet',
                  page.threads,
                  thread => `${thread.id === current.threadId ? '*' : ' '} ${thread.id}\t${thread.title}`,
                )
              }
              return false
            case 'switch': {
              if (argument.length === 0) {
                yield* out.status('usage: /switch <threadId> (/threads lists them)')
                return false
              }
              const thread = yield* calls.invoke(threadsGet, { thread: argument })
              if (thread.project !== null && thread.project !== current.project) {
                yield* Ref.update(session, state => ({ ...state, project: thread.project ?? current.project }))
                yield* out.status(`[project ${thread.project}]`)
              }
              yield* Ref.update(session, state => landingOn(state, thread.id))
              yield* showHistory(thread)
              yield* opened(thread)
              return false
            }
            case 'model':
              if (argument.length > 0) {
                // Read with the CLIs' catalogs so a CLI's own id takes its runtime with it, and a native id leaves one.
                const known = yield* calls
                  .invoke(agentsList, { includeModels: true, readModels: true })
                  .pipe(Effect.orElseSucceed((): ReadonlyArray<AgentInfo> => []))
                const route = routeOfModel(known, argument, current.agent)
                if ('refusal' in route) {
                  yield* out.status(route.refusal)
                  return false
                }
                yield* Ref.update(session, state => withChoice(state, route))
                yield* out.status(`[model ${argument}${route.agent === undefined ? '' : ` on ${route.agent}`} for the next turns]`)
                return false
              }
              {
                const known = yield* calls
                  .invoke(agentsList, { includeModels: true, readModels: true })
                  .pipe(Effect.orElseSucceed((): ReadonlyArray<AgentInfo> => []))
                yield* pickFrom(
                  'CLI model choices',
                  known.flatMap(agent => (agent.modelChoices ?? []).map(choice => ({ agent: agent.id, ...choice }))),
                  choice =>
                    `${choice.id === current.model && choice.agent === current.agent ? '*' : ' '} ${choice.id}\t${choice.agent} · ${
                      choice.source === 'discovered' ? 'from the CLI' : 'configured'
                    }${choice.available ? '' : ' · no account'}`,
                )
                yield* pickFrom(
                  'models',
                  yield* calls.invoke(modelsList, {}),
                  model => `${model.id === current.model ? '*' : ' '} ${model.id}${model.available ? '' : '\t(no account configured)'}`,
                )
              }
              return false
            case 'agent':
              if (argument.length > 0) {
                yield* Ref.update(session, state => withChoice(state, { agent: argument }))
                yield* out.status(`[agent ${argument} for the next turns]`)
                return false
              }
              yield* pickFrom(
                'agents',
                yield* calls.invoke(agentsList, {}),
                agent =>
                  `${agent.id === (current.agent ?? '') || (current.agent === undefined && agent.isDefault) ? '*' : ' '} ${agent.id}\t${agent.model ?? '(no model set)'}\t${agent.description}`,
              )
              return false
            case 'approve':
              return yield* answer('approve', undefined)
            case 'reject':
              return yield* answer('reject', argument.length === 0 ? undefined : argument)
            case 'steer':
            case 'now': {
              const text = (name === 'steer' ? argument.replace(/^--now\s+/u, '') : argument).trim()
              const mode = name === 'now' || argument.startsWith('--now ') ? ('now' as const) : ('next-step' as const)
              if (current.runId === null || text.length === 0) {
                yield* out.status('usage: /steer [--now] <message> (or /now <message>) while a turn is running or parked.')
                return false
              }
              const steered = yield* calls.invoke(agentSteer, { runId: current.runId, text, mode, idempotencyKey: WallClock.randomId() })
              yield* Ref.update(session, state => ({ ...state, runId: steered.runId }))
              yield* out.status(
                steered.delivered === 'new-run'
                  ? `[the turn had ended; run ${steered.runId} answers it: \`notre runs watch ${steered.runId}\`]`
                  : steered.delivered === 'queued'
                    ? `[queued: it is sent as the next turn once this one ends${mode === 'now' && steered.mode === 'next-step' ? '; this turn cannot take a new prompt mid-run' : ''}]`
                    : `[steer ${steered.mode === 'now' ? 'sent now' : 'sent, read at the next step'}]`,
              )
              return false
            }
            case 'stop':
              if (current.runId === null) yield* out.status('no turn to stop.')
              else {
                const stopped = yield* calls.invoke(agentInterrupt, { runId: current.runId, reason: 'stopped from the REPL' })
                yield* out.status(`[run ${stopped.runId}: ${stopped.state}]`)
              }
              return false
            case 'tree':
            case 'diff':
              if (current.threadId === null) {
                yield* out.status('no thread yet; send a message first.')
                return false
              }
              yield* host.slashFallback(['threads', name, current.threadId, ...rest])
              return false
            case 'plan': {
              if (argument === 'approve') {
                if (current.threadId === null) {
                  yield* out.status('no thread yet: /plan, then describe the task, and approve the plan it answers with.')
                  return false
                }
                const approved = yield* calls.invoke(agentPlanApprove, {
                  threadId: current.threadId,
                  run: false,
                  ...(current.agent === undefined ? {} : { agent: current.agent }),
                })
                yield* out.status(`[plan approved: build mode, the plan is your instruction (seq ${approved.messageSeq})]`)
                return yield* drive({ _tag: 'message', parts: [] }, current.threadId)
              }
              if (argument !== '' && argument !== 'off') {
                yield* out.status('usage: /plan (read-only planning), /plan approve (build it), /plan off (back to build)')
                return false
              }
              const threadId =
                current.threadId ?? (yield* calls.invoke(threadsCreate, { title: 'Plan', project: current.project }).pipe(Effect.map(thread => thread.id)))
              if (current.threadId === null) {
                yield* Ref.update(session, state => claimingDraft(state, threadId))
                yield* opened({ id: threadId, project: current.project })
              }
              const switched = yield* calls.invoke(agentMode, { threadId, mode: argument === 'off' ? 'build' : 'plan' })
              yield* out.status(
                switched.mode === 'plan'
                  ? '[only reads: the agent answers with a plan · /plan approve builds it · /plan off]'
                  : '[build mode: every tool again]',
              )
              return false
            }
            case 'context':
              if (current.threadId === null) {
                yield* out.status('no thread yet; send a message first.')
                return false
              }
              yield* host.slashFallback(['context', current.threadId])
              return false
            case 'effort': {
              const target = current.threadId === null ? { _tag: 'Installation' as const } : { _tag: 'Thread' as const, thread: current.threadId }
              const requested = argument.trim()
              if (requested.length === 0) {
                const answer = yield* calls.invokeEncoded('models.route.get', { target })
                const route = yield* decodeEffort(answer).pipe(Effect.mapError(() => unreadable('models.route.get')))
                for (const line of SlashText.effort(route)) yield* out.line(line)
                return false
              }
              const choices = ['default', ...reasoningEfforts]
              if (!choices.includes(requested)) {
                yield* out.status(`usage: /effort [${choices.join('|')}]`)
                return false
              }
              const answer = yield* calls.invokeEncoded('models.route.set', { target, effort: requested })
              const route = yield* decodeEffort(answer).pipe(Effect.mapError(() => unreadable('models.route.set')))
              yield* out.status(`[effort ${route?.effort ?? requested} for the next turns]`)
              return false
            }
            case 'permissions': {
              const mode = yield* calls.invoke(approvalsGetMode, current.threadId === null ? {} : { thread: current.threadId })
              const rulesResult = yield* calls.invokeEncoded('policies.list', {}).pipe(
                Effect.map(answer => ({ _tag: 'ok' as const, answer })),
                Effect.catch(error => Effect.succeed({ _tag: 'unavailable' as const, hint: error.hint.length === 0 ? error.message : error.hint })),
              )
              const rules =
                rulesResult._tag === 'ok' ? yield* decodeRules(rulesResult.answer).pipe(Effect.mapError(() => unreadable('policies.list'))) : undefined
              for (const line of SlashText.permissions(mode, rules, rulesResult._tag === 'unavailable' ? rulesResult.hint : '')) yield* out.line(line)
              return false
            }
            case 'hooks': {
              const status = argument.trim()
              const answer = yield* calls.invokeEncoded('hooks.list', status.length === 0 ? {} : { status })
              const listed = yield* decodeHooks(answer).pipe(Effect.mapError(() => unreadable('hooks.list')))
              for (const line of SlashText.hooks(listed)) yield* out.line(line)
              return false
            }
            case 'agents': {
              const answer = yield* calls.invokeEncoded('agentPresets.list', {})
              const listed = yield* decodeAgents(answer).pipe(Effect.mapError(() => unreadable('agentPresets.list')))
              for (const line of SlashText.presets(listed)) yield* out.line(line)
              return false
            }
            case 'export': {
              if (current.threadId === null) {
                yield* out.status('no thread yet; send a message first.')
                return false
              }
              const exported = yield* calls.invoke(threadsExport, { threadId: current.threadId })
              yield* out.line(JSON.stringify(exported, null, 2))
              return false
            }
            case 'memory': {
              const answer = yield* calls.invokeEncoded('instructions.list', { cwd: current.project })
              const listed = yield* decodeInstructions(answer).pipe(Effect.mapError(() => unreadable('instructions.list')))
              for (const line of SlashText.instructions(listed)) yield* out.line(line)
              return false
            }
            case 'doctor': {
              const answer = yield* calls.invokeEncoded('installation.doctor', {})
              const report = yield* decodeDoctor(answer).pipe(Effect.mapError(() => unreadable('installation.doctor')))
              yield* out.status(`doctor  ${report.worst}`)
              for (const finding of report.findings) {
                yield* out.line(`${finding.status.padEnd(4)} ${finding.check}\t${finding.summary}`)
                if (finding.hint !== null) yield* out.line(`     ${finding.hint}`)
              }
              return false
            }
            case 'status': {
              const info = yield* calls.invokeEncoded('runtime.info', {}).pipe(
                Effect.flatMap(Schema.decodeUnknownEffect(StatusInfo)),
                Effect.mapError(() => failure('runtime.info answered no status', 'Run `notre status` for the installation, or restart `notre`.')),
              )
              const resolved = yield* calls.invoke(configResolve, { key: 'tui.statusLine' }).pipe(Effect.option)
              const setting = Option.isSome(resolved) ? (Option.getOrUndefined(decodeStatusLineSetting(resolved.value.value)) ?? null) : null
              const items = setting?.items ?? defaultStatusLineItems
              const wants = (id: string) => setting?.command !== undefined || items.includes(id)
              const readSetting = (key: string) =>
                calls.invoke(configResolve, { key }).pipe(
                  Effect.map(answer => answer.value),
                  Effect.orElseSucceed(() => null),
                )
              const effort = wants('effort') ? yield* readSetting('agent-loop.reasoningEffort') : null
              const branch =
                wants('branch') && current.threadId !== null
                  ? yield* calls.invokeEncoded('workspaces.changes', { thread: current.threadId }).pipe(
                      Effect.flatMap(Schema.decodeUnknownEffect(WorkspaceBranch)),
                      Effect.map(answer => answer.branch),
                      Effect.orElseSucceed(() => null),
                    )
                  : null
              const context =
                (wants('context-used') || wants('tokens')) && current.threadId !== null
                  ? yield* calls.invoke(agentContext, { threadId: current.threadId, summary: true }).pipe(
                      Effect.map(report => ({ contextUsed: report.window.percent, tokens: report.window.used })),
                      Effect.orElseSucceed(() => null),
                    )
                  : null
              const threadName =
                wants('thread-name') && current.threadId !== null
                  ? yield* calls.invoke(threadsGet, { thread: current.threadId }).pipe(
                      Effect.map(thread => thread.title),
                      Effect.orElseSucceed(() => null),
                    )
                  : null
              const pluginItems = yield* calls
                .invokeEncoded('ui.statusItems', {
                  ...(current.threadId === null ? {} : { threadId: current.threadId }),
                  includeHidden: true,
                  timeoutMillis: 500,
                })
                .pipe(
                  Effect.flatMap(Schema.decodeUnknownEffect(StatusItems)),
                  Effect.orElseSucceed((): ReadonlyArray<StatusItemText> => []),
                )
              const statusSession: StatusLineSession = {
                threadId: current.threadId,
                threadName,
                project: info.project ?? current.project,
                model: current.model ?? null,
                agent: current.agent ?? 'default',
                effort: typeof effort === 'string' ? effort : null,
                approval: info.approvals,
                branch: typeof branch === 'string' ? branch : null,
                contextUsed: context?.contextUsed ?? null,
                tokens: context?.tokens ?? null,
                status: current.runId === null ? '● idle' : '▶ active',
              }
              let command: StatusLineCommandResult | undefined
              if (setting?.command !== undefined)
                command = yield* StatusLine.runCommand({ command: setting.command, session: statusSession, cwd: current.project })
              for (const line of statusLines(info, current, {
                setting,
                ...(command === undefined ? {} : { command }),
                pluginItems,
                facts: {
                  effort: typeof effort === 'string' ? effort : null,
                  branch: typeof branch === 'string' ? branch : null,
                  contextUsed: context?.contextUsed ?? null,
                  tokens: context?.tokens ?? null,
                  threadName,
                },
              }))
                yield* out.line(line)
              return false
            }
          }
          const contributed = name === undefined ? undefined : yield* contributedCommand(name)
          if (contributed !== undefined) return (yield* runContributed(contributed, rest)) === true
          const known = yield* knownCommandNames(aliases)
          if (name === undefined || !known.includes(name)) {
            const suggestion = SlashAliases.suggest(typedName ?? '', known)
            if (resolution.kind === 'target') {
              yield* out.status(`/${typedName ?? ''} is an alias for /${name}, which is not a command here; /help lists what you can run.`)
            } else if (suggestion === undefined || suggestion === name) {
              yield* out.status(`unknown command /${typedName ?? ''}; /help lists what you can run.`)
            } else {
              yield* out.status(`unknown command /${typedName ?? ''}; did you mean /${suggestion}? /help lists what you can run.`)
            }
            return false
          }
          yield* host.slashFallback(name === typedName ? words : [name, ...rest])

          return false
        })

      const shell = (command: string) =>
        Effect.gen(function* () {
          const result = yield* calls.invoke(shellRun, { command })
          if (result._tag === 'Started') return yield* out.status(`[background job ${result.jobId}]`)
          if (result.stdout.length > 0) yield* out.write(result.stdout.endsWith('\n') ? result.stdout : `${result.stdout}\n`)
          if (result.stderr.length > 0) yield* out.diagnostic(result.stderr.endsWith('\n') ? result.stderr : `${result.stderr}\n`)
          if (result.exitCode !== 0) yield* out.status(`[exit ${result.exitCode ?? result.status}]`)
        })

      /** One input line; returns true to leave. A failing command prints its error and the REPL goes on. */
      const handle = (line: string): Effect.Effect<boolean, never, R | ReplPlatform> =>
        Effect.gen(function* () {
          const trimmed = line.trim()
          if (trimmed.length === 0) return false
          if (trimmed.startsWith('/')) return yield* slash(trimmed)
          if (trimmed.startsWith('!')) {
            yield* shell(trimmed.slice(1).trim())
            return false
          }
          const answered = yield* quickAnswer(trimmed)
          if (Option.isSome(answered)) return answered.value
          return yield* send(line)
        }).pipe(Effect.catch(error => Effect.as(out.status(`error: ${error.message}\nhint: ${error.hint}`), false)))

      const initial = yield* Ref.get(session)
      if (keptLook === 'transcript') {
        const columns = raw ? yield* (yield* Terminal.Terminal).columns.pipe(Effect.orElseSucceed(() => 80)) : 80
        yield* out.status(ReplWelcome.block({ version: yield* CliVersion, model: initial.model, project: initial.project, columns }))
      }
      else
        yield* out.status(
          `NOTREcode REPL · ${initial.threadId === null ? 'new thread with your first message' : `thread ${initial.threadId}`} · /help for commands · Ctrl-D to leave`,
        )
      let leave = options.options.initialPrompt === undefined ? false : yield* handle(options.options.initialPrompt)
      while (!leave) {
        const read = yield* readLine
        if (Option.isNone(read)) break
        yield* remember(read.value)
        leave = yield* handle(read.value)
      }
      const last = yield* Ref.get(session)
      if (last.runId !== null) {
        const run = yield* calls.invoke(runsGet, { runId: last.runId }).pipe(Effect.option)
        if (Option.isSome(run) && run.value.state === 'waitingApproval')
          yield* out.status(`run ${last.runId} still waits for approval: \`notre runs approve ${last.runId}\` from any shell.`)
      }
      if (last.threadId !== null) yield* out.status(`bye — continue with \`notre repl --resume ${last.threadId}\` or \`notre -c -p "<prompt>"\`.`)
    }),
  )
