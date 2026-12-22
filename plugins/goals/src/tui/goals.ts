import { presentation, type StatusRole } from '@notrecode/cli-plugin/presentation'
import { type ScreenRow, type ScreenSpec, ScreenSpecs } from '@notrecode/cli-plugin/tui'
import { Schema } from 'effect'

/**
 * The Goals screen (channel-parity, the TUI half of the goal chip): every goal of this installation, across threads, not
 * just the open thread's. `goals.list` is what `notre goals list` prints, so a person in the terminal sees the same rows;
 * each one states its phase, its rounds and why it stopped (`stalled`, `budget`, `round-limit`, `reported`, `user`).
 * `p` and `u` pause and resume the picked goal and re-read the list, Enter opens the thread the goal works on, and `i`
 * reads the picked goal in full: its rounds — when each one ran, what it produced, why the goal continued — then why it
 * stopped. Completing stays the human-only command (`/goal complete <evidence>`), as on the web: a screen does not type
 * evidence for a person.
 *
 * A screen reads once and re-reads after each action: the TUI's screen contract has no subscription seam, so the live
 * per-thread `goals.watch` stays where a view can follow it (the web chip), and this screen shows the state `goals.list`
 * answered when it last loaded. Enter is the framework's open-thread key on a screen (`open`), and it is what the recorded
 * `/goals` frames promise, so the rounds sit on `i`: the key the screen contract names for a row's own detail.
 */

/** The fields a row and its detail read; `goals.list` answers the whole goal, and a subset is what the screen shows. */
const Goal = Schema.Struct({
  id: Schema.String,
  threadId: Schema.String,
  objective: Schema.String,
  phase: Schema.Literals(['active', 'paused', 'blocked', 'complete']),
  rounds: Schema.Int,
  maxRounds: Schema.Int,
  idleRounds: Schema.Int,
  blockReports: Schema.Int,
  reason: Schema.NullOr(Schema.Struct({ code: Schema.String, message: Schema.String })),
  evidence: Schema.NullOr(Schema.String),
})

const Event = Schema.Struct({ seq: Schema.Int, at: Schema.Int, kind: Schema.String, by: Schema.String, detail: Schema.String })

/** What `goals.get` answers: the goal of one id, and its history. */
const Shown = Schema.Struct({ goal: Schema.NullOr(Goal), events: Schema.Array(Event) })

/** What Enter opens and every action reads: the goal's own id, and the thread it works on. */
const RowKey = Schema.Struct({ id: Schema.String, threadId: Schema.String })

const idOf = (row: ScreenRow) => ScreenSpecs.decode(RowKey, row.data).id

const threadOf = (row: ScreenRow) => ScreenSpecs.decode(RowKey, row.data).threadId

/** Each phase's role in the shared status vocabulary, so a goal reads with the same glyph as a run in the same state. */
const roles = { active: 'running', paused: 'waiting', blocked: 'warning', complete: 'ok' } as const satisfies Record<string, StatusRole>
const mark = (phase: keyof typeof roles): string => presentation.statusGlyph(roles[phase])

/** The thread a goal works on, short enough to fit beside the rest: the goal id names it in the detail view. */
const short = (threadId: string) => threadId.slice(0, 8)

/** Why a goal is not running, in the words the contract's reason codes use (`stalled`, `budget`, `round-limit`…). */
const reasonPhrase = (goal: Schema.Schema.Type<typeof Goal>) => (goal.reason === null ? '' : ` · ${goal.reason.code}`)

/**
 * One row per goal, in the order `goals.list` answered (newest first), under the phase it is in: Tab moves between the
 * phases. Rounds are `${started}/${allowed}`, and a goal that is not running says why in the same line.
 */
const rows = (output: Schema.Json): ReadonlyArray<ScreenRow> =>
  ScreenSpecs.decode(Schema.Array(Goal), output).map(goal => ({
    key: goal.id,
    label: `${mark(goal.phase)} ${goal.objective}`,
    detail: `${goal.phase} · ${goal.rounds}/${goal.maxRounds}${goal.idleRounds === 0 ? '' : ` · ${goal.idleRounds} idle`}${reasonPhrase(goal)} · ${short(goal.threadId)}`,
    section: goal.phase,
    data: { id: goal.id, threadId: goal.threadId },
  }))

/** The instant a change happened, as a person reads it: the minute orders a goal's rounds without the day's noise. */
const moment = (at: number): string => new Date(at).toISOString().slice(0, 16).replace('T', ' ')

/**
 * What `goals.continue` appends to the `idle` event of a round the stall advice spared (`plugins/goals/src/plugin.ts`):
 * the sentence before it says what the round produced, everything after is the judge's reason for one more round.
 */
const adviceMarker = '; the stall advice deferred the pause: '

/**
 * The goal's history, one line per change — except a round, which reads as one row: that it started, when, and what came
 * of it. `goals.continue` records a `round` event for every round it starts and, when the round produced nothing new, an
 * `idle` or `skipped` event straight after it, so the row under way is the round that produced it. A round the stall
 * advice spared says so on its own line: it is why a goal the stall rule would have paused went on.
 */
const historyLines = (events: ReadonlyArray<Schema.Schema.Type<typeof Event>>): ReadonlyArray<string> => {
  const lines: Array<string> = []
  let round = 0
  let started = -1
  for (const event of events) {
    if (event.kind === 'round') {
      round += 1
      lines.push(`round ${round} · ${moment(event.at)} · started`)
      started = lines.length - 1
      continue
    }
    if (event.kind === 'idle' || event.kind === 'skipped') {
      const [outcome = event.detail, advice] = event.detail.split(adviceMarker)
      const sentence = outcome.replace(/^round \d+ /u, '')
      const row = lines[started]
      if (row === undefined) lines.push(`${event.kind} · ${event.by} · ${sentence}`)
      else lines[started] = `${row} · ${sentence}`
      if (advice !== undefined) lines.push(`round ${round} · stall advice · ${advice}`)
      continue
    }
    lines.push(`${event.kind} · ${event.by} · ${event.detail}`)
  }
  return lines
}

/**
 * One goal in full: where it stands, why it stopped with the plugin's own sentence, its evidence, and then its history —
 * a row per round (when it ran, what it produced, the advice that kept it going), then who paused, resumed or extended it.
 */
const progressText = (output: Schema.Json) => {
  const { goal, events } = ScreenSpecs.decode(Shown, output)
  if (goal === null)
    return 'this goal is gone: it was removed with its thread. `notre goals list` shows the goals that are left, and `notre goals create <thread> --objective "…"` starts one.'
  const head = [
    `${mark(goal.phase)} ${goal.objective}`,
    `${goal.phase} · round ${goal.rounds}/${goal.maxRounds}${goal.idleRounds === 0 ? '' : ` · ${goal.idleRounds} idle`}${goal.blockReports === 0 ? '' : ` · ${goal.blockReports} block report(s)`}`,
    goal.reason === null ? null : `${goal.reason.code}: ${goal.reason.message}`,
    goal.evidence === null ? null : `evidence: ${goal.evidence}`,
    `thread ${goal.threadId}`,
  ].filter(line => line !== null)
  return [...head, '', ...(events.length === 0 ? ['no history yet'] : historyLines(events))].join('\n')
}

/** Every goal of the installation: `p`/`u` pause and resume, Enter opens the thread, `i` reads the picked goal's rounds. */
const goalsScreen: ScreenSpec = {
  id: 'goals',
  title: 'Goals',
  slash: 'goals',
  load: { operation: 'goals.list', input: () => ({ limit: 100 }) },
  when: model => model.channel === 'local' || (model.tools ?? []).some(tool => tool.operation === 'goals.list'),
  rows,
  open: threadOf,
  actions: [
    {
      key: 'p',
      label: 'Pause',
      operation: 'goals.pause',
      input: row => ({ id: idOf(row) }),
      confirm: false,
      after: 'reload',
    },
    {
      key: 'u',
      label: 'Resume',
      operation: 'goals.resume',
      input: row => ({ id: idOf(row) }),
      confirm: false,
      // Resuming from the terminal is the person's own decision: no second press, but a driver that is not the person
      // at the terminal is refused it (an agent of the goal's own thread resumes it through `goals.resume` itself).
      human: true,
      after: 'reload',
    },
    {
      key: 'i',
      label: 'Progress',
      operation: 'goals.get',
      input: row => ({ id: idOf(row) }),
      confirm: false,
      after: 'result',
      format: progressText,
    },
  ],
}

export default goalsScreen
