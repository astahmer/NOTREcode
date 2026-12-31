import { type ScreenRow, type ScreenSpec, ScreenSpecs, type ScreenRowsContext } from '@notrecode/cli-plugin/tui'
import { Schema } from 'effect'
import { IntegrationStatus, isCancellable } from '../contracts.ts'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

/**
 * The Landing queue screen (work order NN1, the TUI half of the Landing queue panel): what `integrations.list` holds,
 * grouped by target — the base one landing at a time is serialized on — with each entry's state, its age, its thread and
 * the failing gate's own one-line reason. Until now the queue existed only as generated commands, so a person in the
 * terminal could not see what was queued, what batch was being tested, or which entry a bisection blamed.
 *
 * `t` on a row asks for confirmation and then cancels it (`integrations.cancel`): a cancel is a person's decision, and
 * the double press is the screen's own confirmation. A settled entry — landed, parked or already cancelled — answers with
 * the state it settled in and the command that queues its thread again, because there is nothing left to call off and the
 * operation would only refuse it; a row can settle between the two presses, so that refusal stays the last word. There is
 * no retry — an entry goes back in line only when its base moved, which the queue does itself, bounded by its attempts.
 * Enqueueing stays the CLI and agent path (`notre landing enqueue --thread <thread>`), which is what the screen's first line
 * points at.
 */

/** The fields a row and its detail read; `integrations.list` answers the whole entry, and this subset is what shows. */
const QueueEntry = Schema.Struct({
  id: Schema.String,
  thread: Schema.String,
  target: Schema.String,
  status: IntegrationStatus,
  attempts: Schema.Int,
  enqueuedAt: Schema.Int,
  failedChecks: Schema.Array(Schema.String),
  note: Schema.NullOr(Schema.String),
})
type QueueEntry = Schema.Schema.Type<typeof QueueEntry>

/** What a row's key reads: the entry it cancels, the thread Enter opens, and the state a refusal names. */
const RowKey = Schema.Struct({ id: Schema.String, thread: Schema.String, status: IntegrationStatus })

const threadOf = (row: ScreenRow) => ScreenSpecs.decode(RowKey, row.data).thread

/** Each state's one glyph, so a monochrome terminal reads where an entry stands from the row alone. */
const marks = { queued: '◌', running: '▶', landed: '✓', conflicted: '!', refused: '!', skipped: '–', failed: '✗', cancelled: '✗' } as const

/** The thread, short enough to sit beside the rest: the action's result names the full id. */
const short = (thread: string) => thread.slice(0, 8)

/** A batch of one is `alone`, so the phrase only appears when a bisection really named this entry out of a stack. */
const bisected = (entry: QueueEntry): boolean => {
  const blamed = /failed in a batch of (\d+)/u.exec(entry.note ?? '')
  return blamed !== null && Number(blamed[1]) > 1
}

/**
 * One entry's state in the words a person reads: `queued`, `testing in batch of N` (the entries of its target the queue
 * gated together), `landed`, or `not landed: <gate> failed` with `blamed by bisection` when the bisection named it.
 */
const stateOf = (entry: QueueEntry, batch: number): string => {
  if (entry.status === 'running') return `testing in batch of ${batch}`
  if (entry.status === 'queued') return 'queued'
  if (entry.status === 'landed') return 'landed'
  if (entry.status === 'skipped') return 'skipped'
  if (entry.status === 'cancelled') return 'cancelled'
  if (entry.status === 'conflicted') return 'not landed: the rebase conflicted'
  const gate =
    entry.failedChecks.length > 0 ? `${entry.failedChecks.join(', ')} failed` : entry.status === 'refused' ? 'the gate refused' : 'the landing failed'
  return `not landed: ${gate}${bisected(entry) ? ' · blamed by bisection' : ''}`
}

/** The entries of one target: the batch a running one is tested with is exactly this group. */
const batchOf = (entries: ReadonlyArray<QueueEntry>, target: string): number =>
  entries.filter(entry => entry.target === target && entry.status === 'running').length

/**
 * The reason inside a note: a parking note is `<what failed> <where>: <the gate's own first line>`, and the first line is
 * what a person acts on, so the row shows that part rather than repeating the state it already names.
 */
const reasonOf = (note: string): string => {
  const colon = note.indexOf(': ')
  return colon === -1 ? note : note.slice(colon + 2)
}

/**
 * What the row says under its thread: why it parked first, because that is the line a person reads to fix it, then how
 * long it waited and how many attempts it used. The state itself is in the label, where a narrow terminal still shows it.
 */
const detailOf = (entry: QueueEntry, now: number): string => {
  const parts = entry.note === null ? [] : [reasonOf(entry.note)]
  parts.push(`queued ${TextKit.age({ now, at: entry.enqueuedAt, style: 'detail' })}`)
  if (entry.attempts > 0) parts.push(`attempt ${entry.attempts}`)
  return parts.join(' · ')
}

/** One row per entry, in queue order, under the target it lands on: Tab moves between the targets. */
const rows = (output: Schema.Json, _also?: Schema.Json, context: ScreenRowsContext = { now: WallClock.currentTimeMillis() }): ReadonlyArray<ScreenRow> => {
  const entries = ScreenSpecs.decode(Schema.Array(QueueEntry), output)
  const now = context.now
  return entries.map(entry => ({
    key: entry.id,
    label: `${marks[entry.status]} ${short(entry.thread)} ${stateOf(entry, batchOf(entries, entry.target))}`,
    detail: detailOf(entry, now),
    section: entry.target,
    data: { id: entry.id, thread: entry.thread, status: entry.status },
  }))
}

/** What a cancel answers: which thread's entry settled cancelled, and where. */
const cancelledText = (output: Schema.Json) => {
  const entry = ScreenSpecs.decode(QueueEntry, output)
  return `cancelled ${entry.id.slice(0, 8)} for thread ${entry.thread}\n${entry.target}: nothing was landed; queue the thread again to land it later.`
}

/**
 * What `t` sends, or why this row cannot be cancelled from here: a settled entry is refused with its own state and the
 * command that queues its thread again, the row's own id in it rather than a placeholder, so nothing reaches
 * `integrations.cancel` with an entry it can only turn down. That operation keeps its guard — an entry settles between
 * the two presses, and the screen loaded its rows before that.
 */
const cancelInput = (row: ScreenRow): Schema.Json => {
  const key = ScreenSpecs.decode(RowKey, row.data)
  if (!isCancellable(key.status)) throw new Error(`already ${key.status}: notre landing enqueue --thread ${key.thread}`)
  return { id: key.id }
}

/** The landing queue: Enter opens the entry's thread, `t` asks once and then cancels it unless it already settled. */
const queueScreen: ScreenSpec = {
  id: 'queue',
  title: 'Landing queue',
  slash: 'queue',
  load: { operation: 'integrations.list', input: () => ({ limit: 200 }) },
  rows,
  open: threadOf,
  actions: [
    {
      key: 't',
      label: 'Remove the entry',
      operation: 'integrations.cancel',
      input: cancelInput,
      confirm: true,
      after: 'result',
      format: cancelledText,
    },
  ],
}

export default queueScreen
