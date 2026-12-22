import { type ScreenRow, type ScreenSpec, ScreenSpecs } from '@notrecode/cli-plugin/tui'
import { decisionsRecent } from '../decisions-contracts.ts'
import { Match, Schema } from 'effect'
import { TextKit } from '@notrecode/runtime-contracts/text'

/**
 * The guard verdicts the decision ring kept: what an operation asked, which contribution refused it and why. Newest
 * first inside each verdict, so the last thing the harness refused is the first row. Read-only: a decision is a record
 * of what a guard already decided, never something the terminal can take back. `⏎` reads the whole ring as full text,
 * opened on the row it was pressed on, so the whole reason a guard gave stays readable past the row a compact list can
 * hold and the verdict under the cursor is the first thing read.
 */

const Verdict = Schema.Union([
  Schema.TaggedStruct('Allow', {}),
  Schema.TaggedStruct('Defer', {}),
  Schema.TaggedStruct('Ask', { reason: Schema.String }),
  Schema.TaggedStruct('Deny', { reason: Schema.String }),
])

const Recent = Schema.Struct({
  entries: Schema.Array(
    Schema.Struct({
      sequence: Schema.Int,
      operationId: Schema.String,
      contribution: Schema.String,
      verdict: Verdict,
      correlationId: Schema.String,
      approvedBy: Schema.optionalKey(Schema.String),
    }),
  ),
})

type Entry = Schema.Schema.Type<typeof Recent>['entries'][number]

/** What a row's keys read: the sequence of the verdict it shows. */
const RowKey = Schema.Struct({ sequence: Schema.Int })

const mark = (entry: Entry) => (entry.verdict._tag === 'Deny' ? '✗' : entry.verdict._tag === 'Ask' ? '?' : '·')

const why = (entry: Entry): string =>
  Match.valueTags(entry.verdict, {
    Deny: deny => `${entry.contribution} · ${deny.reason}`,
    Ask: ask => `${entry.contribution} · ${ask.reason}`,
    Allow: () => (entry.approvedBy === undefined ? `${entry.contribution} · allowed` : `${entry.contribution} · approved by ${entry.approvedBy}`),
    Defer: () => `${entry.contribution} · deferred`,
  })

/** The order the sections appear in: refusals first, then what a person still has to answer. */
const rank = (verdict: Entry['verdict']['_tag']): number => ({ Deny: 0, Ask: 1, Defer: 2, Allow: 3 })[verdict]

/** The verdicts in the order both views read them: the same entries, so the detail never contradicts the row above it. */
const ordered = (entries: ReadonlyArray<Entry>): ReadonlyArray<Entry> =>
  [...entries].toSorted((left, right) => rank(left.verdict._tag) - rank(right.verdict._tag) || right.sequence - left.sequence)

const rows = (output: Schema.Json): ReadonlyArray<ScreenRow> => {
  const newestFirst = ordered(ScreenSpecs.decode(Recent, output).entries)
  if (newestFirst.length === 0)
    return [{ key: 'empty', label: 'No decision yet', detail: 'a guard records one when it refuses a call', section: 'deny', data: { sequence: 0 } }]
  return newestFirst.map(entry => ({
    key: `decision:${entry.sequence}`,
    label: `${mark(entry)} ${entry.operationId}`,
    detail: why(entry),
    section: entry.verdict._tag.toLowerCase(),
    data: { sequence: entry.sequence },
  }))
}

/** One verdict's own lines: the whole reason it gave, and the ids the entry was recorded with. */
const entryLines = (entry: Entry): ReadonlyArray<string> => [
  `${mark(entry)} ${entry.verdict._tag.toLowerCase()} · ${entry.operationId}`,
  `  contribution: ${entry.contribution}`,
  ...(entry.verdict._tag === 'Deny' || entry.verdict._tag === 'Ask' ? [`  reason: ${entry.verdict.reason}`] : []),
  ...(entry.approvedBy === undefined ? [] : [`  approved by: ${entry.approvedBy}`]),
  `  correlation id: ${entry.correlationId}`,
]

/** The line between the verdict Enter was pressed on and the ring it was read from. */
const REST_OF_RING = '───── the rest of the ring, refusals first ─────'

const count = (entries: ReadonlyArray<Entry>) => TextKit.plural({ count: entries.length, one: 'verdict' })

/**
 * The screen with its own state: the verdict Enter was pressed on. `decisions.recent` answers the whole ring, never the
 * row that asked for it, and the result's `format` reads only that answer, so the press that reads the ring records on
 * the screen it was pressed in which entry the person picked — two views are opened on their own rows. The rest of the
 * ring follows under a divider, in the same order the rows were drawn in, so the picked entry is read first without
 * hiding what a guard decided around it. The result view scrolls it, which is what makes all fifty readable.
 */
export const makeDecisionsScreen = (): ScreenSpec => {
  let picked = 0

  /**
   * The whole ring as full text, opened on the verdict Enter was pressed on: nothing is cut, so a reason longer than a row
   * wraps here instead of ending in an ellipsis, and the correlation id stays the one the call was recorded with.
   */
  const details = (output: Schema.Json): string => {
    const entries = ordered(ScreenSpecs.decode(Recent, output).entries)
    if (entries.length === 0) return 'no decision yet: a guard records one when it refuses a call'
    const chosen = entries.find(entry => entry.sequence === picked)
    // The ring dropped the entry between the row and this read (a restart seeds a fresh one): say so, and list what is left.
    if (chosen === undefined)
      return [`${count(entries)} · newest first · the verdict you picked has left the ring`, ...entries.flatMap(entry => ['', ...entryLines(entry)])].join('\n')
    const rest = entries.filter(entry => entry.sequence !== chosen.sequence)
    return [
      `${count(entries)} · the one Enter was pressed on first`,
      '',
      ...entryLines(chosen),
      ...(rest.length === 0 ? [] : ['', REST_OF_RING, ...rest.flatMap(entry => ['', ...entryLines(entry)])]),
    ].join('\n')
  }

  /** The last guard verdicts, refusals first: which operation, which contribution, and the reason it gave. */
  return {
    id: 'decisions',
    title: 'Decisions',
    slash: 'decisions',
    load: { operation: decisionsRecent.id, input: () => ({ limit: 50 }) },
    when: model => model.channel === 'local' || (model.tools ?? []).some(tool => tool.operation === decisionsRecent.id),
    rows,
    actions: [
      {
        key: 'return',
        label: 'Details',
        operation: decisionsRecent.id,
        // The whole ring, not the picked row: `decisions.recent` is a list read, and the same bound the screen loads. The row
        // says which entry to open the page on.
        input: row => {
          picked = ScreenSpecs.decode(RowKey, row.data).sequence
          return { limit: 50 }
        },
        confirm: false,
        after: 'result',
        format: details,
      },
    ],
  }
}

export default makeDecisionsScreen()
