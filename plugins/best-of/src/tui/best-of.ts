import { type ScreenRow, type ScreenSpec, ScreenSpecs } from '@notrecode/cli-plugin/tui'
import { Schema } from 'effect'
import { BestOfBatch, BestOfComparison, BestOfDiscard, bestofCancel, bestofCompare, bestofDiscard, bestofGet, bestofList } from '../contracts.ts'
import { TextKit } from '@notrecode/runtime-contracts/text'

/**
 * The Best of screen: one task fanned out to N attempts, each in its own thread, so a person can read the evidence side
 * by side and keep one. The rows are `bestof.list`'s batches, each with one row per attempt under it; Enter reads the
 * batch (`bestof.get`), `c` the comparison's ranking (`bestof.compare`), `K` keeps the attempt under the cursor and `x`
 * cancels a running fan-out.
 *
 * Nothing here decides on its own: the ranking is evidence, and the two keys that remove or stop something ask first.
 * `K` keeps exactly the attempt on its row — the batch row names no attempt, so it refuses instead of picking one — and
 * `bestof.discard` removes its siblings' workspaces without `force`, so a workspace still holding an unkept change is
 * refused per attempt with the plugin's own recovery.
 *
 * `k` is the screen's own "move up", which the loop reads before any action: the keep key is its shifted form, as
 * `R` restarts a process in the processes screen. A screen's footer prints it as `[K] Keep twice`.
 */

/** The same minute-precision stamp the other screens print, in UTC so a frame is the same on every machine. */
const moment = (at: number): string => new Date(at).toISOString().slice(0, 16).replace('T', ' ')

/** What a row's keys read: which batch it is, the attempt it names (`null` on the batch row) and whether it was cancelled. */
const RowKey = Schema.Struct({
  batch: Schema.String,
  attempt: Schema.NullOr(Schema.Int),
  cancelled: Schema.Boolean,
})

/** The row a fresh installation lists instead of an empty screen names no batch, so no key can act on it. */
const NOTHING = 'no fan-out on this thread yet: `notre best-of start --task "…" --count 2` runs one task in as many workspaces as you ask, and it lands here'

/** What a key on that row says: there is no batch on it to act on yet. */
const NOTHING_TO_ACT_ON = `nothing to act on yet: ${NOTHING}`

const keyOf = (row: ScreenRow) => {
  if (row.key === 'nothing-fanned-out') throw new Error(NOTHING_TO_ACT_ON)
  return ScreenSpecs.decode(RowKey, row.data)
}

const attempts = (count: number) => TextKit.plural({ count: count, one: 'attempt' })

const state = (cancelled: boolean) => (cancelled ? 'cancelled' : 'open')

/** Every batch newest first, each with one row per attempt under it, or one row naming what starts the first. */
const rows = (output: Schema.Json): ReadonlyArray<ScreenRow> => {
  const batches = ScreenSpecs.decode(Schema.Array(BestOfBatch), output)
  if (batches.length === 0)
    return [{ key: 'nothing-fanned-out', label: '○ no fan-out yet', detail: NOTHING, data: { batch: '', attempt: null, cancelled: false } }]
  return batches.flatMap(batch => {
    const cancelled = batch.cancelledAt !== null
    const section = state(cancelled)
    const batchRow: ScreenRow = {
      key: `batch:${batch.id}`,
      label: `▤ ${batch.task}`,
      detail: `${attempts(batch.candidates.length)} · ${section} · started ${moment(batch.createdAt)}`,
      section,
      data: { batch: batch.id, attempt: null, cancelled },
    }
    const attemptRows = batch.candidates.map((candidate): ScreenRow => ({
      key: `batch:${batch.id}:${candidate.index}`,
      label: `  ${candidate.index + 1}. ${candidate.label}`,
      detail: `${candidate.model ?? 'the batch’s model'} · run ${candidate.runId.slice(0, 8)} · ${candidate.workspace ?? 'no workspace of its own'} · K keeps it`,
      section,
      data: { batch: batch.id, attempt: candidate.index, cancelled },
    }))
    return [batchRow, ...attemptRows]
  })
}

/** One batch as `bestof.get` answers it: the task, its base, and every attempt's thread, run, model and workspace. */
const detailText = (output: Schema.Json): string => {
  const batch = ScreenSpecs.decode(BestOfBatch, output)
  return [
    `${batch.task} · ${batch.id.slice(0, 8)} · ${batch.cancelledAt === null ? 'open' : `cancelled ${moment(batch.cancelledAt)}`}`,
    `started ${moment(batch.createdAt)} on thread ${batch.threadId} · base ${batch.base ?? 'shared: every attempt works in the coordinator’s workspace'}`,
    ...batch.candidates.map(
      candidate =>
        `${candidate.index + 1}. ${candidate.label} · run ${candidate.runId.slice(0, 8)} · ${candidate.model ?? 'the batch’s model'} · ${candidate.workspace ?? 'no workspace of its own'}`,
    ),
    ...(batch.candidates.length === 0 ? ['no attempt was recorded for this batch: start another one with `notre best-of start --task "…"`'] : []),
    'c compares the attempts side by side; K keeps the one under the cursor, after a second press',
  ].join('\n')
}

const diffstatText = (diffstat: { readonly files: ReadonlyArray<unknown>; readonly added: number; readonly removed: number; readonly truncated: boolean }) =>
  `${TextKit.plural({ count: diffstat.files.length, one: 'file' })} +${diffstat.added}/-${diffstat.removed}${diffstat.truncated ? ' (patch cut)' : ''}`

const checksText = (checks: { readonly done: boolean; readonly freshness: string; readonly reason: string } | null) =>
  checks === null ? 'checks not run' : checks.done ? `checks passed (${checks.freshness})` : `checks not passing: ${checks.reason}`

/** The comparison: every attempt's run state, diffstat and checks, then the ranking with the reason behind each step. */
const comparisonText = (output: Schema.Json): string => {
  const comparison = ScreenSpecs.decode(BestOfComparison, output)
  return [
    `${comparison.batch.task} · ${attempts(comparison.candidates.length)} · ranked, nothing decided`,
    ...comparison.candidates.map(
      candidate =>
        `${candidate.index + 1}. ${candidate.label} · ${candidate.state}${candidate.reason === null ? '' : ` (${candidate.reason})`} · ${
          candidate.diffstat === null ? 'no diffstat' : diffstatText(candidate.diffstat)
        } · ${checksText(candidate.checks)}`,
    ),
    ...comparison.ranking.map((entry, at) => `#${at + 1} candidate ${entry.index + 1} · ${entry.why}`),
    comparison.recommended === null
      ? 'nothing is ranked first: no attempt left evidence to rank. Start another batch with `notre best-of start --task "…"`'
      : `candidate ${comparison.recommended + 1} ranks first · K on its row keeps it, and the second press discards the others`,
    comparison.note,
  ].join('\n')
}

const Discarded = Schema.Struct({ batch: Schema.String, discarded: Schema.Array(BestOfDiscard), kept: Schema.Array(Schema.Int) })

/** What `K` did: the attempt it kept, then every workspace it removed — or why that one stayed. */
const keptText = (output: Schema.Json): string => {
  const result = ScreenSpecs.decode(Discarded, output)
  const removed = result.discarded.filter(outcome => outcome.removed).length
  const refused = result.discarded.length - removed
  return [
    result.kept.length === 0
      ? 'nothing was kept'
      : `kept candidate ${result.kept.map(index => index + 1).join(', ')} · ${TextKit.plural({ count: removed, one: 'workspace' })} removed${refused === 0 ? '' : `, ${refused} refused`}`,
    ...result.discarded.map(
      outcome =>
        `${outcome.removed ? '✓' : '✗'} candidate ${outcome.index + 1} · ${outcome.removed ? `removed ${outcome.workspace}` : (outcome.reason ?? 'not removed')}`,
    ),
    ...(result.discarded.length === 0 ? ['every other attempt kept its workspace: nothing was removed'] : []),
    'land the kept attempt with `notre landing enqueue <thread>`',
  ].join('\n')
}

const Cancelled = Schema.Struct({ batch: BestOfBatch, cancelled: Schema.Array(Schema.String) })

/** What `x` did: the runs it stopped, and that every attempt stays behind as evidence. */
const cancelledText = (output: Schema.Json): string => {
  const result = ScreenSpecs.decode(Cancelled, output)
  const stopped = result.cancelled.length
  return [
    stopped === 0
      ? 'nothing was still running: the batch is marked cancelled, and every attempt keeps its thread and workspace as evidence'
      : `cancelled ${attempts(stopped)}: their threads and workspaces stay as evidence`,
    `${result.batch.task} · ${result.batch.id.slice(0, 8)} · cancelled ${moment(result.batch.cancelledAt ?? result.batch.createdAt)}`,
    ...result.batch.candidates.map(
      candidate => `${candidate.index + 1}. ${candidate.label} · run ${candidate.runId.slice(0, 8)} · ${candidate.workspace ?? 'no workspace of its own'}`,
    ),
  ].join('\n')
}

/** What `K` sends, or why this row keeps nothing: the batch row names attempts, and only an attempt row is one. */
const keepInput = (row: ScreenRow): Schema.Json => {
  const key = keyOf(row)
  if (key.attempt === null)
    throw new Error('pick an attempt: K keeps one whole attempt and discards its siblings, so press it on one of the rows under the batch')
  return { batch: key.batch, keep: [key.attempt], confirm: true }
}

/** What `x` sends, or why this row has nothing to cancel: a batch already cancelled runs nothing. */
const cancelInput = (row: ScreenRow): Schema.Json => {
  const key = keyOf(row)
  if (key.cancelled)
    throw new Error(`that fan-out is cancelled already: nothing it started is still running; \`notre best-of start --task "…"\` starts another`)
  return { batch: key.batch }
}

/** The batches of the open thread, with the four things a person does with one. */
const bestOfScreen: ScreenSpec = {
  id: 'best-of',
  title: 'Best of',
  slash: 'bestof',
  load: { operation: bestofList.id, input: context => (context.thread === null ? {} : { threadId: context.thread }) },
  rows,
  actions: [
    {
      key: 'return',
      label: 'Open',
      operation: bestofGet.id,
      input: row => ({ batch: keyOf(row).batch }),
      confirm: false,
      after: 'result',
      format: detailText,
    },
    {
      key: 'c',
      label: 'Compare',
      operation: bestofCompare.id,
      input: row => ({ batch: keyOf(row).batch }),
      confirm: false,
      after: 'result',
      format: comparisonText,
    },
    {
      // A second press runs it: the first one only arms, and the frame names every workspace that would go.
      key: 'K',
      label: 'Keep',
      operation: bestofDiscard.id,
      input: keepInput,
      confirm: true,
      after: 'result',
      format: keptText,
    },
    {
      key: 'x',
      label: 'Cancel',
      operation: bestofCancel.id,
      input: cancelInput,
      confirm: true,
      after: 'result',
      format: cancelledText,
    },
  ],
}

/** The `./tui/best-of` module `notrecode.tui` declares: the TUI loads it the first time `/bestof` opens. */
export default bestOfScreen
