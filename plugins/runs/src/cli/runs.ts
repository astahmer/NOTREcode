import { Caller, Confirm, defineCliCommand, failure, Output, render, renderElement } from '@notrecode/cli-plugin'
import { presentation, type StatusRole } from '@notrecode/cli-plugin/presentation'
import { Effect, Schema, Stream } from 'effect'
import {
  type RunDetail,
  type RunEvent,
  type RunEventBody,
  type RunState,
  runsApprove,
  runsStop,
  runsGet,
  runsList,
  runsWatch,
  RunStates,
} from '../contracts.ts'
import type { ApprovalRequest } from '../run-schemas.ts'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { RunStateIcons } from '../state-icons.ts'

/** A stamp as a clock reads it, in this machine's zone: `18:29:27`. An ISO stamp is data, not a line a person reads. */
const clockTime = (at: number) => {
  const date = new Date(at)
  const cell = (value: number) => String(value).padStart(2, '0')
  return `${cell(date.getHours())}:${cell(date.getMinutes())}:${cell(date.getSeconds())}`
}

/** The one glyph a state or an activity repeats, from the shared vocabulary: `✓`, `✗`, `·`, `›`. */
const glyph = (role: StatusRole) => presentation.statusGlyph(role)

/** What an activity's status means: in flight, committed, failed, or committed from a `runs.skip` value. */
const roles = { started: 'info', committed: 'ok', failed: 'error', skipped: 'idle' } satisfies Record<string, StatusRole>

const roleOf = (status: keyof typeof roles): StatusRole => roles[status]

/** The step an activity belongs to and the activity itself (`step:3:model` is step 3's `model`), when it has one. */
const stepOf = (name: string) => {
  const match = /^step:(\d+):(.*)$/u.exec(name)
  if (match === null) return undefined
  return { step: Number(match[1] ?? 0), activity: match[2] ?? '' }
}

interface Followed {
  readonly runId: string
  readonly kind: string
  readonly threadId: string | null
  readonly createdAt: number
  /**
   * The state the run is in now, when the caller already read it: `notre runs follow` opens at the state a run is in, so
   * its header names it. A follow of the journal (`notre runs watch`) passes none: the first entry it prints says it.
   */
  readonly state?: RunState
}

/**
 * What `notre runs watch <id>` prints for one run: a header naming it, a line per lifecycle change, and one line per step
 * with that step's activities folded — `step 3  model ✓  pending ✓  review ✓  close ✓` — instead of two lines each time
 * an activity starts and commits. Pure: the same entries print the same text, so a test reads the block without a clock,
 * a terminal or a run.
 */
export const followRun = (subject: Followed) => {
  let opened = false
  let step: number | undefined
  let stepAt = 0
  const parts: Array<{ activity: string; role: StatusRole }> = []

  /** The step being collected, printed once: a new step, an interruption or the run settling closes it. */
  const closeStep = (): ReadonlyArray<string> => {
    if (step === undefined || parts.length === 0) return []
    const line = `${clockTime(stepAt)}  step ${step}  ${parts.map(part => `${part.activity} ${glyph(part.role)}`).join('  ')}`
    step = undefined
    parts.length = 0
    return [line]
  }

  const settle = (entry: RunEvent, event: Extract<RunEventBody, { readonly _tag: 'Lifecycle' }>): ReadonlyArray<string> => {
    const role = RunStateIcons.role(event.state)
    const reason = event.reason === null ? '' : ` · ${event.reason}`
    return [
      `${clockTime(entry.at)}  ${presentation.statusLabel(role, { word: event.state })}${reason} in ${TextKit.duration({ millis: entry.at - subject.createdAt })}`,
    ]
  }

  const body = (entry: RunEvent): ReadonlyArray<string> => {
    const event = entry.event
    if (event._tag === 'Lifecycle')
      return RunStates.isTerminal(event.state)
        ? [...closeStep(), ...settle(entry, event)]
        : [...closeStep(), `${clockTime(entry.at)}  ${event.state}${event.reason === null ? '' : ` · ${event.reason}`}`]
    if (event._tag === 'Progress') return [`${clockTime(entry.at)}  ${event.phase} ${event.key}${event.label === null ? '' : ` ${event.label}`}`]
    if (event._tag === 'Compensation')
      return [...closeStep(), `${clockTime(entry.at)}  saga ${event.state} (${event.steps} steps)${event.error === null ? '' : ` · ${event.error}`}`]
    const named = stepOf(event.name)
    // An activity outside a step (an approval) has nothing to fold: it prints once, when it settles.
    if (named === undefined) return event.status === 'started' ? [] : [`${clockTime(entry.at)}  ${event.name} ${glyph(roleOf(event.status))}`]
    const closing = step !== undefined && step !== named.step ? closeStep() : []
    if (step !== named.step) {
      step = named.step
      stepAt = entry.at
    }
    const known = parts.find(part => part.activity === named.activity)
    if (known === undefined) parts.push({ activity: named.activity, role: roleOf(event.status) })
    else known.role = roleOf(event.status)
    return closing
  }

  /**
   * The run's header, once: which run, which kind, and for `runs follow` the state it is in. The first entry's lines
   * print it, or a caller that already knows where the run stands prints it before any entry arrives.
   */
  const open = (): ReadonlyArray<string> => {
    if (opened) return []
    opened = true
    const parts = [`run ${subject.runId.slice(0, 8)}`, subject.kind]
    if (subject.threadId !== null) parts.push(`thread ${subject.threadId.slice(0, 8)}`)
    if (subject.state !== undefined) parts.push(RunStateIcons.label(subject.state))
    return [parts.join(' · ')]
  }

  return {
    open,
    /** The lines one journal entry prints; the first call opens with the run's header, and the text is the same every run. */
    lines: (entry: RunEvent): ReadonlyArray<string> => [...open(), ...body(entry)],
  }
}

/**
 * Follows a run's journal (or every run's, without an id): one line per step, JSONL with `--json`. The rows are the
 * command's result, so `renderElement` hides the human ones under `--quiet` and never touches the data.
 */
const watch = Effect.fn('runs watch')(function* (options: { readonly runId: string | undefined; readonly after: number | undefined }) {
  const caller = yield* Caller
  const out = yield* Output
  // Failing fast on an unknown id beats a silent stream that waits forever for events that cannot arrive.
  const detail: RunDetail | undefined = options.runId === undefined ? undefined : yield* caller.invoke(runsGet, { runId: options.runId })
  const followed = new Map<string, ReturnType<typeof followRun>>()
  const viewOf = (runId: string) =>
    Effect.gen(function* () {
      const known = followed.get(runId)
      if (known !== undefined) return known
      // Without an id every run gets a header too: the first event of a run names the kind and the thread it belongs to.
      const found = detail !== undefined && runId === options.runId ? detail : yield* caller.invoke(runsGet, { runId })

      const view = followRun({ runId, kind: found.kind, threadId: found.threadId, createdAt: found.createdAt })
      followed.set(runId, view)
      return view
    })
  // A run that already ended replays from the top: a cursor past its last entry would wait for events that cannot come.
  const ended = detail !== undefined && RunStates.isTerminal(detail.state)
  yield* caller
    .stream(runsWatch, {
      ...(options.runId === undefined ? {} : { runId: options.runId }),
      ...(ended || options.after === undefined ? {} : { after: options.after }),
    })
    .pipe(
      Stream.takeUntil(entry => options.runId !== undefined && entry.event._tag === 'Lifecycle' && RunStates.isTerminal(entry.event.state)),
      // The replay of an ended run still honours the cursor: nothing it already printed is printed again. After the
      // takeUntil, so the entry that ends the run stops the stream even when it is at or before the cursor.
      Stream.filter(entry => !ended || options.after === undefined || entry.cursor > options.after),
      Stream.runForEach(entry =>
        Effect.gen(function* () {
          const lines = (yield* viewOf(entry.runId)).lines(entry)
          yield* renderElement(
            entry,
            Effect.forEach(lines, text => out.line(text), { discard: true }),
          )
        }),
      ),
    )
})

export const runsWatchCommand = defineCliCommand({
  args: Schema.Struct({
    id: Schema.optionalKey(Schema.String.annotate({ description: 'Run id; omitted follows every run.' })),
  }),
  flags: Schema.Struct({
    after: Schema.optionalKey(Schema.Int.annotate({ description: 'Resume after this cursor (the last `cursor` you saw).' })),
  }),
  run: ({ args, flags }) => watch({ runId: args.id, after: flags.after }),
})

/**
 * Attaches to a run another process drives: the state it is in now, then one line per change until it settles, and the
 * state it settled in on stderr (stdout stays the run's own lines, so a pipe reads them and nothing else). Where
 * `notre runs watch` replays a journal from its first entry — and so prints `running` for a run that has since parked —
 * this starts where the run is, which is what a person who copied an id out of `notre runs list` is asking for.
 */
const follow = Effect.fn('runs follow')(function* (options: { readonly after: number | undefined; readonly runId: string }) {
  const caller = yield* Caller
  const out = yield* Output
  // `runs.get` resolves the 8-character prefix a list prints, and fails fast on an id nothing holds.
  const detail = yield* caller.invoke(runsGet, { runId: options.runId })
  const view = followRun({ runId: detail.runId, kind: detail.kind, threadId: detail.threadId, createdAt: detail.createdAt, state: detail.state })
  const opening = view.open()
  yield* renderElement(
    detail,
    Effect.forEach(opening, line => out.line(line), { discard: true }),
  )
  // A run that already ended has no changes left to stream: its header said where it stands, and the follow is over.
  if (RunStates.isTerminal(detail.state)) return yield* out.status(`followed ${detail.runId.slice(0, 8)} to ${RunStateIcons.label(detail.state)}`)
  let ended: RunState = detail.state
  yield* caller.stream(runsWatch, { runId: detail.runId, ...(options.after === undefined ? { fromNow: true } : { after: options.after }) }).pipe(
    Stream.filter(entry => entry.event._tag === 'Lifecycle'),
    Stream.takeUntil(entry => entry.event._tag === 'Lifecycle' && RunStates.isTerminal(entry.event.state)),
    Stream.runForEach(entry =>
      Effect.gen(function* () {
        if (entry.event._tag === 'Lifecycle') ended = entry.event.state
        const lines = view.lines(entry)
        yield* renderElement(
          entry,
          Effect.forEach(lines, line => out.line(line), { discard: true }),
        )
      }),
    ),
  )
  yield* out.status(`followed ${detail.runId.slice(0, 8)} to ${RunStateIcons.label(ended)}`)
})

export const runsFollowCommand = defineCliCommand({
  args: Schema.Struct({
    id: Schema.String.annotate({ description: 'Run id, or the 8-character prefix `notre runs list` prints.' }),
  }),
  flags: Schema.Struct({
    after: Schema.optionalKey(Schema.Int.annotate({ description: 'Resume after this cursor (the last `cursor` you saw).' })),
  }),
  run: ({ args, flags }) => follow({ runId: args.id, after: flags.after }),
})

/**
 * Stops a run another process drives. `runs.stop` takes the whole id it is given, so this resolves the prefix a list
 * prints first, asks (a person on a terminal, `--yes` otherwise), and answers a run that already settled instead of
 * refusing it: "nothing to stop" is the answer a second run of the same command deserves.
 */
const stop = Effect.fn('runs stop')(function* (options: { readonly runId: string; readonly yes: boolean; readonly force: boolean }) {
  const caller = yield* Caller
  const ask = yield* Confirm
  const out = yield* Output
  const detail = yield* caller.invoke(runsGet, { runId: options.runId })
  const short = detail.runId.slice(0, 8)
  const answer = (stopped: boolean) => ({ runId: detail.runId, state: detail.state, stopped })
  if (RunStates.isTerminal(detail.state)) return yield* render(answer(false), out.line(`nothing to stop: run ${short} ${RunStateIcons.label(detail.state)}`))
  const accepted = yield* ask({
    yes: options.yes,
    question: `Stop run ${short} (${detail.kind}, ${detail.state})?`,
    unattended: {
      message: `run ${short} is ${detail.state}, and stopping it ends work another process is driving, but nobody can be asked on a pipe`,
      hint: `Pass --yes to stop it: notre runs stop ${detail.runId} --yes.`,
    },
  })
  if (!accepted)
    return yield* failure(`run ${short} was not stopped`, `Nothing changed; it is still ${detail.state}. Run the command again when you want it gone.`)
  const signalled = yield* caller.invoke(runsStop, {
    runId: detail.runId,
    reason: 'stopped with notre runs stop',
    ...(options.force ? { force: true } : {}),
  })
  // A cancel held back for a process with the run's plugins (its compensation runs there) is recorded, not applied yet.
  const held = !RunStates.isTerminal(signalled.run.state) && (signalled.run.reason ?? '').startsWith('cancel recorded')
  yield* render(
    { runId: detail.runId, state: signalled.run.state, stopped: !held },
    out.line(
      held ? `run ${short} is still ${signalled.run.state}, ${signalled.run.reason}` : `stopped run ${short} ${RunStateIcons.label(signalled.run.state)}`,
    ),
  )
})

/** The call an approval is for, as the card draws it above the answers: `fs.write for default as claude-max in /work/app`. */
const requestLine = (request: ApprovalRequest) =>
  [
    request.tool,
    request.agent === null ? '' : ` for ${request.agent}`,
    request.account == null ? '' : ` as ${request.account}`,
    request.cwd === null ? '' : ` in ${request.cwd}`,
  ].join('')

/** The run to answer: the one named (a prefix resolves), else the only one waiting for approval. */
const waitingRun = Effect.fn('runs approve resolve')(function* (runId: string | undefined) {
  const caller = yield* Caller
  if (runId !== undefined) return yield* caller.invoke(runsGet, { runId })
  const waiting = yield* caller.invoke(runsList, { states: ['waitingApproval'] })
  const only = waiting[0]
  if (only === undefined || waiting.length > 1)
    return yield* failure(
      waiting.length === 0 ? 'no run waits for approval' : `${waiting.length} runs wait for approval`,
      waiting.length === 0
        ? 'Nothing to approve; `notre runs list --states parked` shows the runs that stopped.'
        : `Name one: ${waiting.map(run => `notre runs approve ${run.runId.slice(0, 8)}`).join(', ')}.`,
    )
  return yield* caller.invoke(runsGet, { runId: only.runId })
})

/**
 * Approves what a run waits for, after showing it (multiplayer M6): the call, the agent that asks and the directory it
 * runs in, then the question (a person on a terminal, `--yes` otherwise). The approve carries the digest of the request
 * shown, so a call that changed while the question was open is refused, nothing recorded, and named again.
 */
const approve = Effect.fn('runs approve')(function* (options: { readonly runId: string | undefined; readonly yes: boolean }) {
  const caller = yield* Caller
  const ask = yield* Confirm
  const out = yield* Output
  const detail = yield* waitingRun(options.runId)
  const short = detail.runId.slice(0, 8)
  const pending = detail.pendingApproval
  if (pending === null)
    return yield* failure(`run ${short} waits for no approval (${RunStateIcons.label(detail.state)})`, `Read it with \`notre runs get ${detail.runId}\`.`)
  const request = pending.request
  if (request !== undefined) yield* out.status(`${requestLine(request)}\n  ${pending.reason}`)
  const accepted = yield* ask({
    yes: options.yes,
    question: request === undefined ? `Approve run ${short}: ${pending.reason}?` : `Approve ${request.tool} for run ${short}?`,
    unattended: {
      message: `run ${short} waits for approval (${request === undefined ? pending.reason : requestLine(request)}), but nobody can be asked on a pipe`,
      hint: `Read the call with \`notre runs get ${detail.runId}\`, then pass --yes to approve it: notre runs approve ${detail.runId} --yes.`,
    },
  })
  if (!accepted) return yield* failure(`run ${short} was not approved`, 'Nothing changed; it still waits. Reject it with `notre runs reject`.')
  const answered = yield* caller
    .invokeTyped(
      runsApprove,
      request === undefined ? { runId: detail.runId, approval: pending.key } : { runId: detail.runId, approval: pending.key, request: request.digest },
    )
    .pipe(
      Effect.catchTag('ApprovalChanged', error =>
        Effect.fail(
          failure(
            `the call run ${short} waits on changed since it was shown, so nothing was approved`,
            `Run the command again to read the new call. ${error.hint}`,
          ),
        ),
      ),
    )
  yield* render(answered, out.line(`approved run ${short} ${RunStateIcons.label(answered.run.state)}`))
})

export const runsApproveCommand = defineCliCommand({
  args: Schema.Struct({
    id: Schema.optionalKey(
      Schema.String.annotate({ description: 'Run id, or the 8-character prefix `notre runs list` prints; without it, the only run waiting.' }),
    ),
  }),
  flags: Schema.Struct({
    yes: Schema.optionalKey(Schema.Boolean).annotate({ description: 'Approve without asking (required when nobody can be asked: a pipe, --json).' }),
  }),
  run: ({ args, flags }) => approve({ runId: args.id, yes: flags.yes ?? false }),
})

export const runsStopCommand = defineCliCommand({
  args: Schema.Struct({
    id: Schema.String.annotate({ description: 'Run id, or the 8-character prefix `notre runs list` prints.' }),
  }),
  flags: Schema.Struct({
    yes: Schema.optionalKey(Schema.Boolean).annotate({ description: 'Stop it without asking (required when nobody can be asked: a pipe, --json).' }),
    force: Schema.optionalKey(Schema.Boolean).annotate({
      description: 'Stop a hung run now, without waiting for its next activity boundary; also ends the background commands its thread started.',
    }),
  }),
  run: ({ args, flags }) => stop({ runId: args.id, yes: flags.yes ?? false, force: flags.force ?? false }),
})
