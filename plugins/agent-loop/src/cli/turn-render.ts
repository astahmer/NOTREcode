import { CliSettings, failure, Output } from '@notrecode/cli-plugin'
import { type Command, Prompt } from 'effect/cli'
import { Effect, type Schema, Stdio } from 'effect'
import type { Decide, Emitted, TurnEvent } from './turn.ts'

/**
 * How a terminal draws a turn. `bracketed`, the default: diagnostics in brackets (`[tool fs.read]`, `[done]`) and a
 * `[step N: …]` pending line. `transcript`: one column read top to bottom, as Claude Code and Codex draw it: each tool call
 * on a `● tool(argument)` line with its result under it (`  ⎿  done`), the answer after a `●`, and a `✻ Working…` pending
 * line. The words and the pipe bytes are the same either way; only the terminal's own lines change.
 */
export type TurnLook = 'bracketed' | 'transcript'

/** The longest argument a `transcript` tool line shows before it cuts with `…`. */
const argumentWidth = 60

/** A tool call as one line: its operation and the first text value of its input (a path, a command, a query). */
const toolLine = (operationId: string, input: Schema.Json | undefined): string => {
  const first =
    typeof input === 'string'
      ? input
      : typeof input === 'object' && input !== null && !Array.isArray(input)
        ? Object.values(input).find((value): value is string => typeof value === 'string')
        : undefined
  if (first === undefined) return operationId
  const flat = first.replaceAll(/\s+/gu, ' ').trim()
  return `${operationId}(${flat.length > argumentWidth ? `${flat.slice(0, argumentWidth - 1)}…` : flat})`
}

/** The `transcript` look's line for one event, where it differs from the bracketed one. */
const transcriptLineOf = (event: TurnEvent): string | undefined => {
  switch (event.type) {
    case 'tool_call':
      // A blank line above each call, as between the answer's blocks: the column reads as separate steps.
      return `\n● ${toolLine(event.operationId, event.input)}`
    case 'tool_result':
      return event.isError ? '  ⎿  failed' : '  ⎿  done'
    case 'approval':
      return `⏸ approval needed: ${event.reason}`
    default:
      return diagnosticOf(event)
  }
}

/**
 * Human diagnostics for one event (stderr): tool calls, approvals and the run lifecycle. Deltas go to stdout instead.
 * A completed run prints nothing: the command that started it prints `run <id>: completed` itself, and a plain answer
 * then carries one status line, not two.
 */
const diagnosticOf = (event: TurnEvent): string | undefined => {
  switch (event.type) {
    case 'tool_call':
      return `[tool ${event.operationId}]`
    case 'tool_result':
      return event.isError ? '[failed]' : '[done]'
    case 'approval':
      return `[approval needed: ${event.reason}]`
    case 'compacted':
      return `[compacted: pruned ${event.pruned} tool results]`
    case 'run':
      if (event.state === 'completed' && event.reason === null) return undefined
      // The state alone: every command that renders a turn says the reason once, on the line it ends the turn with.
      return `[run ${event.state}]`
    case 'run_activity':
      return `[run activity ${event.name} ${event.status}]`
    case 'run_compensation':
      return `[run compensation ${event.state}, ${event.steps} step(s)${event.error === null ? '' : `: ${event.error}`}]`
    case 'steer':
      return `[steer ${event.state}${event.mode === 'now' ? ' (now)' : ''}]`
    default:
      return undefined
  }
}

/** The run's own trace: activity steps and the transient states, shown only with `--verbose` (a quiet turn shows its answer). */
const isRunTrace = (event: TurnEvent): boolean =>
  event.type === 'run_activity' || (event.type === 'run' && (event.state === 'queued' || event.state === 'running'))

/** The line that takes a pending phase back: back to column 0, then the rest of the line. */
const eraseLine = '\r\u001b[K'

/**
 * The one line of a turn that is progress and not answer. A model call prints nothing for as long as it runs — seconds,
 * or a minute on a slow provider — so a terminal gets one line naming the phase and the step it is on, erased before
 * whatever is written next. It never appears on a pipe: those bytes are the answer, byte for byte.
 */
interface Progress {
  /** Shows the line this event starts, or erases the one it ends. Never writes to stdout. */
  readonly on: (event: TurnEvent) => Effect.Effect<void>
  /** Erases the line now. Idempotent, so every exit path (answer, failure, Ctrl-C) may call it. */
  readonly clear: Effect.Effect<void>
}

/** A turn nobody watches (a pipe, `--json`, `--quiet`): no phase writes anything. */
const silentProgress: Progress = { on: () => Effect.void, clear: Effect.void }

/**
 * A terminal's pending phase, or nothing where a terminal did not ask to be redrawn. `settings.color` is the CLI's own
 * answer to "may I emit ANSI" (a terminal, and no `--no-color`, `NO_COLOR` or `TERM=dumb`), which is exactly what
 * erasing a line needs; `--json` and `--quiet` asked for no human progress at all.
 */
const progressIn = Effect.fn('turn progress open')(function* (look: TurnLook) {
  const out = yield* Output
  const settings = yield* CliSettings

  if (settings.json || settings.quiet || !settings.color) return silentProgress
  let shown = false
  const clear = Effect.suspend(() => {
    if (!shown) return Effect.void
    shown = false
    return out.diagnostic(eraseLine)
  })
  return {
    on: (event: TurnEvent) =>
      Effect.suspend(() => {
        if (event.type !== 'step_start') return clear
        shown = true
        return out.diagnostic(
          look === 'transcript' ? `\r✻ Working… (step ${event.step} · Ctrl-C to interrupt)\u001b[K` : `\r[step ${event.step}: waiting for the model]\u001b[K`,
        )
      }),
    clear,
  }
})

const progress = progressIn('bracketed')

/** Runs a turn with its pending line, erasing it on every exit: the answer, a failure, or Ctrl-C. */
const withProgress = <A, E, R>(active: Progress, turn: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> => turn.pipe(Effect.ensuring(active.clear))

/**
 * Text mode: the transcript chunk on stdout, the diagnostic line on stderr, the pending phase on a terminal. `prompts`:
 * the caller names each approval itself on the line that asks for the answer (the REPL's `⏸`), so the bracketed line
 * would say it twice.
 */
const textRenderer = (push: (event: TurnEvent) => string, phase: Progress = silentProgress, prompts = false, look: TurnLook = 'bracketed') => {
  /** Whether the text being written is already under its `●` (the `transcript` look). */
  let answering = false
  return (emitted: Emitted) =>
    Effect.gen(function* () {
      const out = yield* Output
      const settings = yield* CliSettings
      // Before anything is written over it: an answer chunk must never inherit a progress line, and the erase is what
      // leaves the cursor at column 0 for it.
      yield* phase.on(emitted.event)
      const pushed = push(emitted.event)
      // The `transcript` look opens each answer with its `●`, on a line of its own after a tool's: the transcript keeps the bare text.
      const opens = look === 'transcript' && emitted.event.type === 'delta' && pushed.length > 0 && !answering
      if (emitted.event.type === 'delta') answering = answering || pushed.length > 0
      else if (emitted.event.type !== 'reasoning_delta') answering = false
      const chunk = opens ? `\n● ${pushed}` : pushed
      // With --json, stdout holds only the final document; the text still accumulates for it.
      if (chunk.length > 0 && !settings.json) yield* out.write(chunk)
      const lineOf = look === 'transcript' ? transcriptLineOf : diagnosticOf
      const diagnostic = prompts && emitted.event.type === 'approval' ? undefined : lineOf(emitted.event)
      // RESTING states, approvals and failures always print: they are what the person must see, not the run's own trace.
      if (diagnostic !== undefined && (settings.verbose || !isRunTrace(emitted.event))) yield* out.status(diagnostic)
    })
}

interface ApprovalPolicy {
  /** `--yes`: approve every parked call. */
  readonly yes: boolean
  /** Prompt on a terminal. False for `--json`/`stream-json`, which never prompt. */
  readonly interactive: boolean
}

/**
 * The one-shot approval policy: `--yes` approves, a terminal asks `y/n`. Anywhere else a parked native turn fails fast
 * with the explicit opt-ins instead of hanging: its run stays parked, so `notre runs approve` still answers it. A live
 * wait (an agent CLI that asked mid-turn) cannot stay parked without this process: the CLI's answer goes through the
 * drive that asked, here, so this process says how to answer it elsewhere and waits for that answer instead of exiting
 * and failing the run. The default mode stays `ask`: a headless run is never loosened on its own.
 */
const oneShotDecide =
  (policy: ApprovalPolicy): Decide<Output | Command.Environment> =>
  (pending, run) =>
    Effect.gen(function* () {
      if (policy.yes) return 'approve' as const
      const stdio = yield* Stdio.Stdio
      const terminal = policy.interactive && (yield* stdio.stdinIsTerminal)
      if (!terminal && pending.live === true) {
        const out = yield* Output
        yield* out.status(`approval needed: ${pending.reason}`)
        yield* out.status(
          `waiting for an answer from another terminal or the web: \`notre runs approve ${run.runId} --yes\` or \`notre runs reject ${run.runId}\` (Ctrl-C stops the turn)`,
        )
        return 'elsewhere' as const
      }
      if (!terminal)
        return yield* failure(
          `the run needs approval for a tool call (${pending.reason}), but stdin is not a terminal`,
          `Opt in explicitly: re-run with --permission-mode auto-edit (file edits run, shell still asks) or --yes (approves every call of this run); keep it for this thread's later turns with \`notre config set approvals.mode auto-edit --thread ${run.threadId}\`; approve this parked call with \`notre runs approve ${run.runId} --yes\` (runs approve cannot ask on a pipe either).`,
        )
      const out = yield* Output
      // The turn's `[approval needed: …]` line already named the call: the question follows it, not a second copy.
      const approved = yield* Prompt.run(Prompt.Confirm({ message: 'Approve this call?', initial: false })).pipe(
        Effect.catchTag('QuitError', () => Effect.succeed(false)),
        // The call was answered on another surface (the web, `notre runs approve`): the question is taken back and the turn
        // goes on printing here.
        Effect.onInterrupt(() => out.status(`${eraseLine}[answered elsewhere]`)),
      )

      return approved ? ('approve' as const) : ('reject' as const)
    })

/** How a turn is shown and answered outside the REPL: text-mode rendering and the one-shot approval policy. */
export const turnRender = { diagnosticOf, toolLine, progress, progressIn, textRenderer, withProgress, oneShotDecide }
