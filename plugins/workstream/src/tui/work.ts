import { type ScreenRow, type ScreenSpec, ScreenSpecs } from '@notrecode/cli-plugin/tui'
import { Schema } from 'effect'
import { BoardView } from '../contracts.ts'
import { WorkstreamFilters } from '../filters.ts'

/**
 * The Workstream screen (owner 2026-12-08): the board's own answer, what the person owes first then one section per stage,
 * with the same filters as the CLI and the panel. `/` reads the typed filter (`stage:built needs-you kind:ask palette`),
 * `c` closes a landed ask, `x` declines one and `d` decides an open one that waits for the person, each through the
 * operation that records their own words. Nothing is hand-wired: the rows, the sections and the keys are this data.
 */

/** The row fields an action reads, decoded from the projection the board answered. */
const RowData = Schema.Struct({
  id: Schema.String,
  project: Schema.String,
  kind: Schema.Literals(['item', 'ask']),
  stage: Schema.String,
  attention: Schema.NullOr(Schema.Struct({ action: Schema.Literal('decide') })),
  next: Schema.NullOr(Schema.Literal('decide')),
})
type RowData = typeof RowData.Type

/** One ask in full, the fields `workstream.asks.get` answers that the detail view prints. */
const AskDetail = Schema.Struct({
  id: Schema.String,
  text: Schema.String,
  state: Schema.String,
  owner: Schema.NullOr(Schema.String),
  reason: Schema.NullOr(Schema.String),
  claimed: Schema.Boolean,
  path: Schema.String,
  line: Schema.Int,
  commits: Schema.Array(Schema.Struct({ id: Schema.String, onTrunk: Schema.Boolean })),
  threads: Schema.Array(Schema.String),
})

const dataOf = (row: ScreenRow): RowData => ScreenSpecs.decode(RowData, row.data)

/** A key that only acts on an ask the person owes a decision: the footer never advertises a key that cannot work here. */
const needsDecision = (row: ScreenRow) => {
  const data = dataOf(row)
  return data.kind === 'ask' && data.attention !== null
}

/** Close stays offered on a landed ask, which no longer needs the person but is still theirs to close. */
const landedAsk = (row: ScreenRow) => {
  const data = dataOf(row)
  return data.kind === 'ask' && data.stage === 'landed'
}

const askOf = (row: ScreenRow) => {
  const data = dataOf(row)
  if (data.kind !== 'ask') throw new Error('pick an ask first: this row is a work item, which no answer closes')
  return data
}

/** One section per group the board answered: what the person owes first, then one per stage. */
const rows = (output: Schema.Json): ReadonlyArray<ScreenRow> => {
  const board = ScreenSpecs.decode(BoardView, output)
  return board.groups.flatMap(group =>
    group.rows.map((row): ScreenRow => ({
      key: row.key,
      label: row.title,
      detail: `${row.stageText} · ${row.id}`,
      section: group.title,
      data: {
        id: row.id,
        project: row.project,
        kind: row.kind,
        stage: row.stage,
        attention: row.attention === null ? null : { action: row.attention.action },
        next: row.next,
      },
    })),
  )
}

const askText = (output: Schema.Json): string => {
  const ask = ScreenSpecs.decode(AskDetail, output)
  return [
    `${ask.text}`,
    `  ${ask.state}${ask.owner === null ? '' : ` · owner ${ask.owner}`}${ask.claimed ? ' · claimed (its evidence is missing)' : ''}`,
    `  ${ask.path}:${ask.line}`,
    ...(ask.reason === null ? [] : [`  your words: ${ask.reason}`]),
    ...(ask.commits.length === 0 ? [] : [`  commits: ${ask.commits.map(commit => `${commit.id}${commit.onTrunk ? ' (on trunk)' : ''}`).join(', ')}`]),
    ...(ask.threads.length === 0 ? [] : [`  threads: ${ask.threads.join(', ')}`]),
    '',
    'c closes it, x declines it, d decides it: the person records the words',
  ].join('\n')
}

/**
 * The board, one section per group. The load is the board; the filter is the board again with what the person typed read
 * into its own input (`stage:`, `asks`/`kind:`, `needs-you`, `project:`, `plan:`, `workstream:`/`ws:`, `limit:` and bare
 * words as the query). Enter reads an ask in full; `c`/`x`/`d` open its form, never a silent write.
 */
const workstreamScreen: ScreenSpec = {
  id: 'workstream',
  title: 'Workstream',
  slash: 'workstream',
  load: { operation: 'workstream.board', input: () => ({}) },
  filter: { operation: 'workstream.board', input: query => WorkstreamFilters.parse(query), rows },
  rows,
  empty: 'no work item or ask here: /workstream lists every one, / filters it (stage:built needs-you kind:ask)',
  actions: [
    {
      key: 'return',
      label: 'Show',
      operation: 'workstream.asks.get',
      input: row => ({ root: askOf(row).project, id: askOf(row).id }),
      confirm: false,
      after: 'result',
      format: askText,
      appliesTo: row => dataOf(row).kind === 'ask',
    },
    {
      key: 'c',
      label: 'Close',
      operation: 'workstream.asks.close',
      input: row => ({ root: askOf(row).project, id: askOf(row).id, state: 'closed-by-owner', words: '', by: 'owner', apply: true }),
      confirm: false,
      human: true,
      after: 'form',
      appliesTo: landedAsk,
    },
    {
      key: 'x',
      label: 'Decline',
      operation: 'workstream.asks.close',
      input: row => ({ root: askOf(row).project, id: askOf(row).id, state: 'declined', words: '', by: 'owner', apply: true }),
      confirm: false,
      human: true,
      after: 'form',
      appliesTo: needsDecision,
    },
    {
      key: 'd',
      label: 'Decide',
      operation: 'workstream.asks.decide',
      // An ask with options takes its label; one without takes the person's words. The form shows both fields.
      input: row => ({ root: askOf(row).project, id: askOf(row).id, option: '', words: '', by: 'owner', apply: true }),
      confirm: false,
      human: true,
      after: 'form',
      appliesTo: needsDecision,
    },
  ],
}

export default workstreamScreen
