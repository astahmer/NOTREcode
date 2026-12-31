import { type ScreenRow, type ScreenSpec, ScreenSpecs } from '@notrecode/cli-plugin/tui'
import { Schema } from 'effect'
import { TextKit } from '@notrecode/runtime-contracts/text'

/**
 * Public discovery, read and withdrawn from one screen: what this installation publishes (`discovery.list`, revoked
 * entries included), a search across the peers it knows (`discovery.search`, on the typed filter) and `r` — twice —
 * withdrawing one publication (`discovery.revoke`). Publishing stays a command: this screen never publishes, and it never
 * calls `discovery.peerSearch`, which is the answer this installation serves to peers rather than one a person reads.
 *
 * A search answers the entries that verified plus one row per source that could not answer, so a peer that is down reads
 * as a row instead of as nothing found. An empty query shows the load's rows again, which is how clearing the filter
 * brings the whole list back, and a query that matches nothing names `esc` rather than leaving an empty box.
 */

/** The same minute-precision stamp the other screens print, in UTC so a frame is the same on every machine. */
const moment = (at: number): string => `${new Date(at).toISOString().slice(0, 16).replace('T', ' ')} UTC`

/** One published entry as `discovery.list` and `discovery.search` answer it. */
const Entry = Schema.Struct({
  id: Schema.String,
  kind: Schema.String,
  name: Schema.String,
  description: Schema.String,
  ref: Schema.String,
  publisher: Schema.String,
  operations: Schema.Array(Schema.String),
  tags: Schema.Array(Schema.String),
  createdAt: Schema.Int,
  expiresAt: Schema.Int,
})

/** The signature itself is not shown: `verified` is what it earned, and the row never carries a credential. */
const EntryView = Schema.Struct({
  entry: Entry,
  verified: Schema.Boolean,
  revokedAt: Schema.NullOr(Schema.Int),
  source: Schema.String,
})

/** A read's answer: `expired` counts the local entries the read pruned on its way. */
const Listed = Schema.Struct({ entries: Schema.Array(EntryView), expired: Schema.Int })

/** One peer asked by a search; `error` says why it contributed nothing, and is null when it answered. */
const Source = Schema.Struct({
  url: Schema.String,
  installation: Schema.NullOr(Schema.String),
  entries: Schema.Int,
  rejected: Schema.Int,
  error: Schema.NullOr(Schema.String),
})

const Searched = Schema.Struct({ entries: Schema.Array(EntryView), sources: Schema.Array(Source), rejected: Schema.Int, expired: Schema.Int })

/** `discovery.revoke` answers the signed revocation; the entry it names is the one that was withdrawn. */
const Revoked = Schema.Struct({
  revocation: Schema.Struct({
    entry: Schema.String,
    publisher: Schema.String,
    revokedAt: Schema.Int,
    reason: Schema.NullOr(Schema.String),
  }),
  signature: Schema.String,
})

/** What a row's key reads: the entry to revoke, and whether it was withdrawn already. The names are the row's. */
const RowKey = Schema.Struct({
  id: Schema.String,
  kind: Schema.String,
  revokedAt: Schema.NullOr(Schema.Int),
})

const keyOf = (row: ScreenRow) => ScreenSpecs.decode(RowKey, row.data)

/** The kinds a section can name, in the contract's order, so the list reads the same whatever order the store returns. */
const kinds = ['agent', 'skill', 'pack', 'compute'] as const

const rankOf = (kind: string) => {
  const index = kinds.findIndex(entry => entry === kind)
  return index === -1 ? kinds.length : index
}

/** Verified by its glyph, revoked by the word: a row that stays listed after its withdrawal must not read as live. */
const mark = (view: Schema.Schema.Type<typeof EntryView>) => (view.revokedAt !== null ? '✗' : view.verified ? '✓' : '!')

const labelOf = (view: Schema.Schema.Type<typeof EntryView>) => {
  const { entry } = view
  if (view.revokedAt !== null) return `${mark(view)} ${entry.kind} · ${entry.name} (revoked)`
  if (!view.verified) return `${mark(view)} ${entry.kind} · ${entry.name} (signature does not verify)`
  return `${mark(view)} ${entry.kind} · ${entry.name}`
}

/** What it offers, what it points at, when it expires and — once withdrawn — when: most of a row's detail the frame crops. */
const detailOf = (view: Schema.Schema.Type<typeof EntryView>) => {
  const { entry } = view
  return [
    TextKit.plural({ count: entry.tags.length, one: 'tag' }),
    TextKit.plural({ count: entry.operations.length, one: 'operation' }),
    `ref ${entry.ref}`,
    `until ${moment(entry.expiresAt)}`,
    view.revokedAt === null ? null : `revoked ${moment(view.revokedAt)}`,
  ]
    .filter(part => part !== null)
    .join(' · ')
}

const rowOf = (view: Schema.Schema.Type<typeof EntryView>): ScreenRow => ({
  key: view.entry.id,
  label: labelOf(view),
  detail: detailOf(view),
  section: view.entry.kind,
  data: { id: view.entry.id, kind: view.entry.kind, revokedAt: view.revokedAt },
})

/** One row per published entry, a section per kind: the list `discovery.list` answers, revoked entries included. */
const ordered = (views: ReadonlyArray<Schema.Schema.Type<typeof EntryView>>) =>
  [...views].sort((left, right) => rankOf(left.entry.kind) - rankOf(right.entry.kind) || left.entry.createdAt - right.entry.createdAt)

/** What the row a fresh installation lists says, and what `r` on it refuses with: publishing is a command, not a key. */
const NOTHING_PUBLISHED =
  'nothing is published by this installation yet: allow a kind with `notre config set federation-discovery.publish \'["agent"]\'`, then publish one with `notre tool discovery.publish kind=agent name=… ref=…`'

const rows = (output: Schema.Json): ReadonlyArray<ScreenRow> => {
  const listed = ScreenSpecs.decode(Listed, output)
  if (listed.entries.length > 0) return ordered(listed.entries).map(rowOf)
  return [
    {
      key: 'nothing-published',
      label: '○ nothing published',
      detail: NOTHING_PUBLISHED,
      section: '',
      data: { id: '', kind: '', revokedAt: null },
    },
  ]
}

/** A source that could not answer is a row of its own: a peer that is down must not read as nothing found. */
const sourceRow = (source: Schema.Schema.Type<typeof Source>): ScreenRow => ({
  key: `source:${source.url}`,
  label: `✗ ${source.url}`,
  detail:
    source.error ??
    `${TextKit.plural({ count: source.entries, one: 'entry', many: 'entries' })} · ${TextKit.plural({ count: source.rejected, one: 'rejection' })}`,
  section: 'peers',
  data: { id: '', kind: '', revokedAt: null },
})

/** The query's own rows: the answer's entries — local first, then the peers — and every source that could not answer. */
const searchRows = (output: Schema.Json): ReadonlyArray<ScreenRow> => {
  const searched = ScreenSpecs.decode(Searched, output)
  // Local entries first, the way a reader expects their own publications above the ones relayed from a peer.
  const entries = [...searched.entries].sort((left, right) => (left.source === 'local' ? 0 : 1) - (right.source === 'local' ? 0 : 1))
  const rows = [...ordered(entries).map(rowOf), ...searched.sources.flatMap(source => (source.error === null ? [] : [sourceRow(source)]))]
  if (rows.length > 0) return rows
  return [{ key: 'no-match', label: '○ nothing matches', detail: 'esc clears the filter', section: '', data: { id: '', kind: '', revokedAt: null } }]
}

/**
 * What `r` sends, or why this row takes no withdrawal: a row that names no entry (the empty list, a peer that could not
 * answer) and one already revoked both refuse with the next step instead of running a write that cannot help.
 */
const revokeInput = (row: ScreenRow): Schema.Json => {
  if (row.key === 'nothing-published') throw new Error(NOTHING_PUBLISHED)
  const key = keyOf(row)
  if (key.id === '')
    throw new Error(
      'this row is another installation that could not answer, not a publication: pick one of the entries above, or press esc to leave the filter',
    )
  if (key.revokedAt !== null)
    throw new Error(
      `that ${key.kind} is revoked already: publish it again with \`notre tool discovery.publish kind=${key.kind} name=… ref=…\`; other installations drop this one on their next search`,
    )
  return { id: key.id, confirm: true }
}

/** What the result view says: which entry was withdrawn, and what a peer does with it. */
const revokedText = (output: Schema.Json): string => {
  const revoked = ScreenSpecs.decode(Revoked, output)
  return [
    `${revoked.revocation.entry} withdrawn at ${moment(revoked.revocation.revokedAt)}${revoked.revocation.reason === null ? '' : ` · ${revoked.revocation.reason}`}`,
    'other installations drop it on their next search; publishing again creates a new entry.',
  ].join('\n')
}

/**
 * Public discovery for a terminal: what this installation publishes, `/` searching it and every peer it knows, and `r` —
 * twice — withdrawing one publication. It is the same read `notre discovery list` prints and the same write `notre discovery
 * revoke` makes; publishing stays a command. `/discover` and the palette's "Open Discover" row open it.
 */
const discoverScreen: ScreenSpec = {
  id: 'discover',
  title: 'Discover',
  slash: 'discover',
  load: { operation: 'discovery.list', input: () => ({ includeRevoked: true }) },
  filter: { operation: 'discovery.search', input: query => ({ query }), rows: searchRows },
  // A remote connection that does not expose the read keeps the screen out of its palette, as the other screens do.
  when: model => model.channel === 'local' || (model.tools ?? []).some(tool => tool.operation === 'discovery.list'),
  rows,
  actions: [
    {
      key: 'r',
      label: 'Revoke this publication',
      operation: 'discovery.revoke',
      input: revokeInput,
      confirm: true,
      after: 'result',
      format: revokedText,
    },
  ],
}

export default discoverScreen
