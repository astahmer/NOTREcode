import { type ScreenRow, type ScreenSpec, ScreenSpecs } from '@notrecode/cli-plugin/tui'
import { Schema } from 'effect'
import { AnyNoteScope, Proposal } from '../contracts.ts'

/**
 * One note as `memory.list` and `memory.search` answer it: the plugin's `Note` contract, read once at the screen
 * boundary so the rows below take the decoded type.
 */
const Note = Schema.Struct({
  id: Schema.String,
  scope: AnyNoteScope,
  kind: Schema.Literals(['user', 'feedback', 'project', 'reference']),
  text: Schema.String,
  tags: Schema.Array(Schema.String),
  project: Schema.NullOr(Schema.String),
  thread: Schema.NullOr(Schema.String),
  redactions: Schema.Int,
  supersededBy: Schema.optionalKey(Schema.String),
  createdAt: Schema.Int,
})

const Archived = Schema.Array(Schema.Struct({ id: Schema.String, text: Schema.String }))

/** `memory.search`: the same notes, ranked by the plugin, with the score the ranking gave each one. */
const SearchHit = Schema.Struct({ note: Note, score: Schema.Number })

const RowKey = Schema.Struct({ id: Schema.String })

/** A Review row's key: the proposal and item its `a` and `s` act on. */
const ReviewKey = Schema.Struct({ proposal: Schema.String, item: Schema.String })

/** `memory.apply`: the picked item applied or left stale because its note changed since. */
const Applied = Schema.Struct({ applied: Schema.Int, stale: Schema.Int })

/** `memory.dismiss`: the proposal after the picked item was skipped. */
const Skipped = Schema.Struct({ items: Schema.Array(Schema.Struct({ state: Schema.String })) })

const keyOf = (row: ScreenRow) => ScreenSpecs.decode(RowKey, row.data).id

const reviewKey = 'review:'
const noProposals = 'no-proposals'

/** Only a Review row carries a proposal item; notes, hints and the no-proposal hint take no apply or skip key. */
const isReview = (row: ScreenRow) => row.key.startsWith(reviewKey)

const reviewOf = (row: ScreenRow) => ScreenSpecs.decode(ReviewKey, row.data)

/** The first line of a note: one row is one note, and the body is what the operation's own result shows. */
const firstLine = (text: string) => text.split('\n')[0] ?? ''

/** What a note is and where it lives, on one muted line under its text. */
const detailOf = (note: Schema.Schema.Type<typeof Note>) =>
  [
    note.kind,
    note.scope,
    ...(note.project === null ? [] : [note.project]),
    ...note.tags.map(tag => `#${tag}`),
    ...(note.supersededBy === undefined ? [] : [`superseded by n:${note.supersededBy.slice(0, 8)}`]),
    ...(note.redactions === 0 ? [] : [`${note.redactions} redacted`]),
  ].join(' · ')

/**
 * The three shared scopes in the order the plugin declares them, then the role scopes in name order, so Tab is stable
 * whether or not a role note is listed.
 */
const scopeOrder: ReadonlyArray<string> = ['personal', 'project', 'team']

const compareScope = (left: string, right: string): number => {
  const leftAt = scopeOrder.indexOf(left)
  const rightAt = scopeOrder.indexOf(right)
  if (leftAt !== -1 && rightAt !== -1) return leftAt - rightAt
  if (leftAt !== -1) return -1
  if (rightAt !== -1) return 1
  return left.localeCompare(right)
}

/**
 * One row per note under the scope it lives in, newest first inside each scope. A tie on the millisecond falls back to
 * the text in the same descending order as `memory.list`, so the frame never depends on a note's id (which is random)
 * and a newly written note sorts ahead of an older note with the same text.
 */
const order = (left: Schema.Schema.Type<typeof Note>, right: Schema.Schema.Type<typeof Note>): number =>
  compareScope(left.scope, right.scope) || right.createdAt - left.createdAt || (left.text < right.text ? 1 : left.text > right.text ? -1 : 0)

/** One row per note: the label says what it is, the section where it lives and the data its keys act on. */
const rowOf = (note: Schema.Schema.Type<typeof Note>): ScreenRow => ({
  key: note.id,
  label: `◇ ${firstLine(note.text)}`,
  detail: detailOf(note),
  section: note.scope,
  data: { id: note.id },
})

/** A hint row: what the list has instead of a note, and the key that changes that. It carries no id, so no key acts on it. */
const hint = (key: string, label: string, detail: string, section = ''): ScreenRow => ({ key, label, detail, section, data: {} })

/**
 * One Review row per pending item of the open proposals: its action, the first line of the note it touches and its reason.
 * With nothing pending, one hint row says what fills it and takes no key.
 */
const reviewRows = (proposals: Schema.Json | undefined): ReadonlyArray<ScreenRow> => {
  const pending = (proposals === undefined ? [] : ScreenSpecs.decode(Schema.Array(Proposal), proposals)).flatMap(proposal =>
    proposal.items.filter(item => item.state === 'pending').map(item => ({ proposal: proposal.id, item })),
  )
  if (pending.length === 0) return [hint(noProposals, 'No change waiting for review', 'run notre memory clean', 'review')]
  return pending.map(({ proposal, item }) => ({
    key: `${reviewKey}${item.id}`,
    label: `${item.action} ${firstLine(item.before[0]?.text ?? '')}`,
    detail: item.reason,
    section: 'review',
    data: { proposal, item: item.id },
  }))
}

const rows = (output: Schema.Json, also?: Schema.Json): ReadonlyArray<ScreenRow> => {
  const notes = ScreenSpecs.decode(Schema.Array(Note), output).toSorted(order)
  // No note at all: one row names the key that writes the first one, instead of an empty list whose own keys do nothing.
  const noteRows = notes.length === 0 ? [hint('empty', 'No note yet', 'press n to write one')] : notes.map(rowOf)
  return [...noteRows, ...reviewRows(also)]
}

/**
 * The query's own rows: `memory.search`'s hits in the order the ranking returned them, not in the scope order the list
 * uses, because a search is answerable only in its own order; `x` on a hit archives the note it names like any other row.
 */
const searchRows = (output: Schema.Json): ReadonlyArray<ScreenRow> => {
  const hits = ScreenSpecs.decode(Schema.Array(SearchHit), output)
  if (hits.length === 0) return [hint('no-match', 'No note matches', 'esc clears the filter')]
  return hits.map(hit => rowOf(hit.note))
}

/** The archived note by its first line, never its id: the Memory panel’s Archived tab or `notre memory list --status archived` finds it. */
const archivedText = (output: Schema.Json): string =>
  ScreenSpecs.decode(Archived, output)
    .map(note => `archived: ${firstLine(note.text)}`)
    .join('\n')

/** What `a` reports: the picked item applied, and any left alone because the note changed since. */
const appliedText = (output: Schema.Json): string => {
  const result = ScreenSpecs.decode(Applied, output)
  return `applied ${result.applied}${result.stale === 0 ? '' : ` · ${result.stale} stale`}`
}

/** What `s` reports: the picked item skipped and no note changed. */
const skippedText = (output: Schema.Json): string => {
  const skipped = ScreenSpecs.decode(Skipped, output).items.filter(item => item.state === 'skipped').length
  return `skipped ${skipped} · no note changed`
}

/**
 * The notes this installation keeps: `/memory` lists them, `/` narrows that same list through `memory.search`, `n` writes
 * one and `x` archives one, on a filtered row as on any other. Its Review section lists each pending proposal item through
 * `memory.proposals`: `a` applies one after a second press (a person's call, which the kernel enforces) and `s` skips it.
 * Every key runs an operation the kernel exposes, so the same screen works on a remote connection that offers them; `x` and
 * `a` ask before they run. An archived note leaves search and the digest but is never deleted: `notre memory unarchive <id>`
 * or the Memory panel’s Archived tab brings it back.
 */
const memoryScreen: ScreenSpec = {
  id: 'memory',
  title: 'Memory',
  slash: 'memory',
  load: { operation: 'memory.list', input: () => ({}) },
  also: { operation: 'memory.proposals', input: () => ({}) },
  filter: { operation: 'memory.search', input: query => ({ query }), rows: searchRows },
  rows,
  actions: [
    {
      key: 'n',
      label: 'Add a note',
      operation: 'memory.note',
      input: () => ({ scope: 'project', kind: 'project', text: '' }),
      confirm: false,
      after: 'form',
    },
    {
      key: 'x',
      label: 'Archive',
      operation: 'memory.archive',
      input: row => {
        if (row.key === 'empty') throw new Error('there is no note to archive yet: press n to write one')
        if (row.key === 'no-match') throw new Error('no note matches the filter: press esc to clear it, then pick one')
        return { ids: [keyOf(row)] }
      },
      confirm: true,
      appliesTo: row => !isReview(row) && row.key !== noProposals,
      after: 'result',
      format: archivedText,
    },
    {
      key: 'a',
      label: 'Apply',
      operation: 'memory.apply',
      input: row => {
        const key = reviewOf(row)
        return { proposal: key.proposal, items: [key.item] }
      },
      confirm: true,
      appliesTo: isReview,
      after: 'reload',
      format: appliedText,
    },
    {
      key: 's',
      label: 'Skip',
      operation: 'memory.dismiss',
      input: row => {
        const key = reviewOf(row)
        return { proposal: key.proposal, items: [key.item] }
      },
      confirm: false,
      appliesTo: isReview,
      after: 'reload',
      format: skippedText,
    },
  ],
}

export default memoryScreen
