import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Button } from '@effect/ui-kit'
import {
  memoryApply,
  memoryArchive,
  memoryClean,
  memoryDismiss,
  memoryList,
  memoryNote,
  memoryProposals,
  memorySearch,
  memoryUnarchive,
  Note,
  NoteKind,
  noteKinds,
  NoteScope,
  noteScopes,
  Proposal,
  type ProposalItem,
  SearchHit,
} from '../contracts.ts'
import { Effect, Schema, Stream } from 'effect'
import { classes, inlineError, phoneTargets, settingsNote } from '@notrecode/web-plugin/design'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { describeError } from '@notrecode/web-plugin/errors'
import { KernelClient } from '@notrecode/web-plugin/client'
import { PanelParts, panelClasses } from '@notrecode/web-plugin/panel'
import { PanelUrl } from '@notrecode/web-plugin/url-state'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { searchField } from '@notrecode/web-plugin/search-field'
import { tabStrip } from '@notrecode/web-plugin/tab-strip'
import { type WordRun, wordDiff } from './word-diff.ts'

/**
 * The Memory panel (`plans/work/ui-parity.md` §4.6): three tabs. Notes: the active notes newest first (`memory.list`), a
 * ranked search (`memory.search`), the note form (`memory.note`) and Archive with Undo (`memory.archive`, Gmail's archive:
 * reversible, so no confirmation). Archived: the archived notes, still searchable, each with Unarchive. Review: the stored
 * proposals (`memory.proposals`) as GitHub suggested changes, a removed and an added line per item with its reason, applied
 * one by one or all at once (`memory.apply`) or skipped (`memory.dismiss`); Suggest clean-up runs `memory.clean`, which
 * only proposes. Nothing here deletes a note. An Effect UI island opened as the Memory panel.
 */

/** The notes one read asks for: newest first, bounded by what a panel list can show without its own paging. */
const listLimit = 50

export const memoryViews = ['notes', 'archived', 'review'] as const
export const MemoryView = Schema.Literals(memoryViews)
export type MemoryView = typeof MemoryView.Type

/** The Memory panel's own URL state (`p.memory.q`, `p.memory.view`): the search and the tab a link carries. */
export const memoryUrl = PanelUrl.make({
  plugin: 'memory',
  fields: { q: Schema.String, view: Schema.String, kind: Schema.String },
  defaults: { q: '', view: 'notes', kind: '' },
})

const viewOf = (value: string): MemoryView => memoryViews.find(view => view === value) ?? 'notes'

export const MemoryMessage = UiSchema.TaggedEnum({
  Loaded: { notes: Schema.Array(Note) },
  LoadedArchived: { notes: Schema.Array(Note) },
  LoadedProposals: { proposals: Schema.Array(Proposal) },
  Searched: { query: Schema.String, hits: Schema.Array(SearchHit) },
  SearchFailed: { query: Schema.String, message: Schema.String },
  Saved: { note: Note },
  /** Notes `memory.archive` moved to Archived; their ids are what Undo brings back. */
  Archived: { ids: Schema.Array(Schema.String) },
  Unarchived: { ids: Schema.Array(Schema.String) },
  /** `memory.clean` stored a proposal, or found nothing to suggest (`hint` says which). */
  Cleaned: { proposal: Schema.NullOr(Proposal), hint: Schema.String },
  Applied: { applied: Schema.Int, stale: Schema.Int },
  Dismissed: { skipped: Schema.Int },
  TypedQuery: { value: Schema.String },
  /** The page opened, or the address bar moved (Back or Forward): this search and tab are the ones it names now. */
  ReadUrl: { q: Schema.String, view: Schema.String, kind: Schema.String },
  ChoseView: { view: MemoryView },
  TypedText: { value: Schema.String },
  ChoseScope: { scope: NoteScope },
  ChoseKind: { kind: NoteKind },
  FilterKind: { value: Schema.String },
  ClickedSearch: {},
  ClickedShowNewest: {},
  ClickedAdd: {},
  ClickedArchive: { id: Schema.String },
  ClickedUndoArchive: {},
  ClickedUnarchive: { id: Schema.String },
  ClickedClean: {},
  /** Apply one item; with `item` null, the proposal's selected items, or every pending one when none is selected. */
  ClickedApply: { proposal: Schema.String, item: Schema.NullOr(Schema.String) },
  /** A pending item's checkbox: GitHub's "Add suggestion to batch". */
  ToggledItem: { item: Schema.String },
  ClearedSelection: {},
  /** Show or fold the whole text of one long removed line. */
  ToggledLine: { line: Schema.String },
  /** Skip one item, or every pending item of the proposal when `item` is null. */
  ClickedSkip: { proposal: Schema.String, item: Schema.NullOr(Schema.String) },
  Failed: { message: Schema.String },
})

type MemoryMessageValue = typeof MemoryMessage.Type

const answer = <A>(effect: Effect.Effect<A, unknown>, success: (value: A) => MemoryMessageValue) =>
  effect.pipe(
    Effect.match({
      onSuccess: success,
      onFailure: error => MemoryMessage.Failed({ message: describeError(error) }),
    }),
  )

/** `memory.list`: the active notes newest first, whatever scope they were filed from. */
export class LoadNotes extends Command.Service<LoadNotes>()('memory-island/LoadNotes', {
  args: {},
  success: MemoryMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () => answer(client.invoke(memoryList, { limit: listLimit }), notes => MemoryMessage.Loaded({ notes }))
    }),
  )
}

/** `memory.list` with status archived: the archived notes, most recently archived first. */
export class LoadArchived extends Command.Service<LoadArchived>()('memory-island/LoadArchived', {
  args: {},
  success: MemoryMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () => answer(client.invoke(memoryList, { status: 'archived', limit: listLimit }), notes => MemoryMessage.LoadedArchived({ notes }))
    }),
  )
}

/** `memory.proposals`: the open proposals, newest first; the Review tab's count is their pending items. */
export class LoadProposals extends Command.Service<LoadProposals>()('memory-island/LoadProposals', {
  args: {},
  success: MemoryMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () => answer(client.invoke(memoryProposals, {}), proposals => MemoryMessage.LoadedProposals({ proposals }))
    }),
  )
}

/** `memory.search`: notes ranked by match quality, recency and kind; on Archived, only the archived ones. */
export class Search extends Command.Service<Search>()('memory-island/Search', {
  args: { query: Schema.String, archived: Schema.Boolean },
  success: MemoryMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ query, archived }: { readonly query: string; readonly archived: boolean }) =>
        client.invoke(memorySearch, { query, limit: listLimit, includeArchived: archived }).pipe(
          Effect.match({
            onSuccess: hits => MemoryMessage.Searched({ query, hits: archived ? hits.filter(hit => hit.note.archivedAt !== undefined) : hits }),
            onFailure: error => MemoryMessage.SearchFailed({ query, message: describeError(error) }),
          }),
        )
    }),
  )
}

/** `memory.note`: one durable note, redacted before storage; the list is read again once it is saved. */
export class AddNote extends Command.Service<AddNote>()('memory-island/AddNote', {
  args: { scope: NoteScope, kind: NoteKind, text: Schema.String },
  success: MemoryMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ scope, kind, text }: { readonly scope: NoteScope; readonly kind: NoteKind; readonly text: string }) =>
        answer(client.invoke(memoryNote, { scope, kind, text }), note => MemoryMessage.Saved({ note }))
    }),
  )
}

/** `memory.archive`: out of search and the digest, never deleted; Undo and Unarchive bring it back. */
export class Archive extends Command.Service<Archive>()('memory-island/Archive', {
  args: { ids: Schema.Array(Schema.String) },
  success: MemoryMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ ids }: { readonly ids: ReadonlyArray<string> }) =>
        answer(client.invoke(memoryArchive, { ids: [...ids] }), notes => MemoryMessage.Archived({ ids: notes.map(note => note.id) }))
    }),
  )
}

/** `memory.unarchive`: the notes return to search and the digest. */
export class Unarchive extends Command.Service<Unarchive>()('memory-island/Unarchive', {
  args: { ids: Schema.Array(Schema.String) },
  success: MemoryMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ ids }: { readonly ids: ReadonlyArray<string> }) =>
        answer(client.invoke(memoryUnarchive, { ids: [...ids] }), notes => MemoryMessage.Unarchived({ ids: notes.map(note => note.id) }))
    }),
  )
}

/** `memory.clean`: a proposal from the notes as they are, without a model; it changes no note. */
export class Clean extends Command.Service<Clean>()('memory-island/Clean', {
  args: {},
  success: MemoryMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () => answer(client.invoke(memoryClean, {}), result => MemoryMessage.Cleaned({ proposal: result.proposal, hint: result.hint }))
    }),
  )
}

/** `memory.apply`: the picked items, or every pending item (`items` null); a person's call, refused for anyone else by the operation. */
export class Apply extends Command.Service<Apply>()('memory-island/Apply', {
  args: { proposal: Schema.String, items: Schema.NullOr(Schema.Array(Schema.String)) },
  success: MemoryMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ proposal, items }: { readonly proposal: string; readonly items: ReadonlyArray<string> | null }) =>
        answer(client.invoke(memoryApply, items === null ? { proposal, all: true } : { proposal, items: [...items] }), result =>
          MemoryMessage.Applied({ applied: result.applied, stale: result.stale }),
        )
    }),
  )
}

/** `memory.dismiss`: the item, or every pending item, is skipped; no note changes. */
export class Dismiss extends Command.Service<Dismiss>()('memory-island/Dismiss', {
  args: { proposal: Schema.String, item: Schema.NullOr(Schema.String) },
  success: MemoryMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ proposal, item }: { readonly proposal: string; readonly item: string | null }) =>
        answer(client.invoke(memoryDismiss, item === null ? { proposal } : { proposal, items: [item] }), result =>
          MemoryMessage.Dismissed({ skipped: result.items.filter(each => each.state === 'skipped').length }),
        )
    }),
  )
}

const pillBase = { paddingBlock: 0, $raw: { paddingInline: '7px' }, borderRadius: 'xs', fontSize: '2xs', fontWeight: 'medium' } as const

const pills = {
  kind: css.class(pillBase, { backgroundColor: 'accent-subtle', color: 'accent-ink' }),
  action: css.class(pillBase, { backgroundColor: 'bg-muted', color: 'fg' }),
}

const styles = {
  panel: css.class({ display: 'flex', flexDirection: 'column', gap: 2, paddingTop: 1 }),
  tabs: css.class({ display: 'flex', flex: '1 1 auto', gap: 0.5, minWidth: 0, overflowX: 'auto' }),
  count: css.class({
    minWidth: '18px',
    paddingInline: 0.5,
    borderRadius: 'xs',
    backgroundColor: 'bg-muted',
    color: 'fg-muted',
    fontSize: '2xs',
    fontVariantNumeric: 'tabular-nums',
    textAlign: 'center',
  }),
  kinds: css.class({ overflowX: 'auto', flexShrink: 0, '& > div': { flexWrap: 'nowrap', width: 'max-content', maxWidth: 'none' } }),
  search: css.class({ display: 'flex', flexWrap: 'wrap', alignItems: 'stretch', gap: 1.5 }),
  list: css.class({ margin: 0, padding: 0, borderWidth: '1px', borderStyle: 'solid', borderColor: 'border', borderRadius: 'lg', listStyle: 'none' }),
  row: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 0.75,
    paddingBlock: 1.25,
    paddingInline: 1.75,
    '& + &': { borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' },
  }),
  head: css.class({ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 1 }),
  facts: css.class({ color: 'fg-muted', fontSize: 'sm', fontVariantNumeric: 'tabular-nums' }),
  text: css.class({ margin: 0, fontSize: 'md', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }),
  form: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 1.5,
    paddingBlock: 1.25,
    paddingInline: 1.75,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
  }),
  noteField: css.class({
    boxSizing: 'border-box',
    width: '100%',
    minHeight: '64px',
    paddingBlock: 0.75,
    paddingInline: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg-raised',
    color: 'fg',
    font: 'inherit',
    fontSize: 'md',
    resize: 'vertical',
    _focusVisible: { borderColor: 'accent' },
  }),
  field: css.class({ display: 'flex', flexDirection: 'column', gap: 0.5, fontSize: 'sm', color: 'fg-muted' }),
  choices: css.class({ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 1 }),
  choiceLabel: css.class({ flex: 'none', width: '52px', fontSize: 'sm', color: 'fg-muted' }),
  actions: css.class({ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 1 }),
  notice: css.class({ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 1, minHeight: '32px' }),
  end: css.class({ marginLeft: 'auto' }),
  /** One proposal: GitHub's review card, a header naming who proposed what, its items below. */
  // No overflow clip: the selection bar sticks to the bottom of the scrolling page, which a clipped card would cut off.
  proposal: css.class({ borderWidth: '1px', borderStyle: 'solid', borderColor: 'border', borderRadius: 'lg' }),
  proposalHead: css.class({
    display: 'flex',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 1,
    paddingBlock: 1,
    paddingInline: 1.75,
    backgroundColor: 'bg-muted',
    borderTopLeftRadius: 'inherit',
    borderTopRightRadius: 'inherit',
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
  }),
  proposalTitle: css.class({ margin: 0, fontSize: 'md', fontWeight: 'semibold' }),
  grow: css.class({ flex: '1 1 160px', minWidth: 0 }),
  items: css.class({ margin: 0, padding: 0, listStyle: 'none' }),
  selectionBar: css.class({
    position: 'sticky',
    bottom: 0,
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    paddingBlock: 1,
    paddingInline: 1.75,
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: 'border',
    backgroundColor: 'bg-raised',
    borderBottomLeftRadius: 'inherit',
    borderBottomRightRadius: 'inherit',
    fontSize: 'sm',
    fontVariantNumeric: 'tabular-nums',
  }),
  /** The proposer and moment under the title, wrapping rather than cut. */
  meta: css.class({ display: 'block', color: 'fg-muted', fontSize: 'sm' }),
  tabRow: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
  }),
  /** What a removed or added line becomes once applied: the archive or a new note, said at the line's end. */
  folding: css.class({ display: '-webkit-box', overflow: 'hidden', $raw: { WebkitLineClamp: '3', WebkitBoxOrient: 'vertical' } }),
  unfolded: css.class({ display: 'block' }),
  fate: css.class({ alignSelf: 'start', color: 'fg-muted', fontSize: '2xs', whiteSpace: 'nowrap', $raw: { lineHeight: '20px' } }),
  done: css.class({ color: 'fg', fontSize: 'sm', fontWeight: 'medium', whiteSpace: 'nowrap' }),
  folded: css.class({ display: 'flex', alignItems: 'center', flexWrap: 'wrap', columnGap: 1, rowGap: 0.25 }),
  item: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 1,
    paddingBlock: 1.25,
    paddingInline: 1.75,
    '& + &': { borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' },
    '&[data-item-state]:not([data-item-state="pending"])': { opacity: 0.6 },
  }),
  reason: css.class({ color: 'fg-muted', fontSize: 'sm' }),
  /** The suggested change itself: GitHub's red line and green line, one per note before and the text after. */
  diff: css.class({
    margin: 0,
    padding: 0,
    listStyle: 'none',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    overflow: 'hidden',
  }),
  line: css.class({
    display: 'grid',
    gridTemplateColumns: '20px 1fr auto',
    columnGap: 1,
    paddingBlock: 0.5,
    paddingInline: 1,
    fontSize: 'sm',
    whiteSpace: 'pre-wrap',
    overflowWrap: 'anywhere',
    '&[data-line="removed"]': { backgroundColor: 'danger-subtle' },
    '&[data-line="added"]': { backgroundColor: 'success-subtle' },
  }),
  sign: css.class({ color: 'fg-muted', fontFamily: 'mono', userSelect: 'none' }),
  /** A changed word: the line's own hue, stronger, as GitHub marks it; `inherit` keeps the text colour. */
  word: css.class({
    color: 'inherit',
    borderRadius: 'xs',
    '[data-line="removed"] &': { $raw: { backgroundColor: 'color-mix(in srgb, var(--notre-color-danger) 22%, transparent)' } },
    '[data-line="added"] &': { $raw: { backgroundColor: 'color-mix(in srgb, var(--notre-color-success) 22%, transparent)' } },
  }),
  state: css.class({ color: 'fg-muted', fontSize: 'sm' }),
  /** The checkbox's hit area: the box itself is small, the label around it is the 44 px target on a phone. */
  pick: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    minWidth: '24px',
    minHeight: '24px',
    cursor: 'pointer',
    phone: { minWidth: 'tap', minHeight: 'tap' },
  }),
}

const MemoryModel = Schema.Struct({
  view: MemoryView,
  filterKind: Schema.String,
  notes: Schema.Array(Note),
  archived: Schema.Array(Note),
  proposals: Schema.Array(Proposal),
  /** The search's hits; `null` shows the list instead. */
  hits: Schema.NullOr(Schema.Array(SearchHit)),
  query: Schema.String,
  asked: Schema.String,
  answered: Schema.String,
  text: Schema.String,
  scope: NoteScope,
  kind: NoteKind,
  notice: Schema.String,
  /** The notes the last Archive moved: what the notice's Undo brings back. Empty once undone or replaced. */
  undo: Schema.Array(Schema.String),
  /** The pending items checked for Apply selected, across the open proposals. */
  selected: Schema.Array(Schema.String),
  /** The long removed lines a person opened in full (by item and note); the rest show their first lines. */
  expanded: Schema.Array(Schema.String),
  /** True right after an apply archived something: the notice then offers View in Archived. */
  receipt: Schema.Boolean,
  error: Schema.String,
  notesReady: Schema.Boolean,
  archivedReady: Schema.Boolean,
  reviewReady: Schema.Boolean,
  busy: Schema.Boolean,
})

type MemoryModel = typeof MemoryModel.Type
type NoteRow = typeof Note.Type

const MemoryDef = Html.component({ name: 'Memory', model: MemoryModel, message: MemoryMessage, events: IslandEvents })

/** The shortest note `memory.note` accepts: a shorter one is refused as invalid input, so the button waits for it. */
const minNoteLength = 8

/** `2026-11-26 18:02` in UTC: one note's moment, the same in every reader's browser. */
const moment = (at: number): string => new Date(at).toISOString().slice(0, 16).replace('T', ' ')

/** The facts beside the kind pill: where the note is shared, its moment, its tags, its redactions and its uses. */
const factText = (note: NoteRow): string => {
  // The kind pill already says "project" for a project note filed in the project scope: say the scope only when it adds.
  const parts = [...(note.scope === note.kind ? [] : [`${note.scope} scope`]), moment(note.createdAt)]
  if (note.tags.length > 0) parts.push(note.tags.join(', '))
  if (note.redactions > 0) parts.push(`${note.redactions} redaction(s)`)
  parts.push(note.uses === undefined || note.lastUsedAt === undefined ? 'never used' : `used ${note.uses}× · last ${moment(note.lastUsedAt)}`)
  return parts.join(' · ')
}

/** The tab badge and the card's "N to review" already count a new proposal: the status line stays for what just happened. */
const changes = (count: number): string => (count === 1 ? '1 change' : `${count} changes`)

const archivedText = (note: NoteRow): string =>
  note.archivedAt === undefined ? '' : [`Archived ${moment(note.archivedAt)}`, ...(note.archiveReason === undefined ? [] : [note.archiveReason])].join(' · ')

const pendingOf = (proposals: ReadonlyArray<typeof Proposal.Type>): number =>
  proposals.reduce((sum, proposal) => sum + proposal.items.filter(item => item.state === 'pending').length, 0)

const tabLabels = { notes: 'Notes', archived: 'Archived', review: 'Review' } satisfies Record<MemoryView, string>

const actionLabels = { archive: 'Archive', rewrite: 'Rewrite', shorten: 'Shorten', merge: 'Merge', distill: 'Move to repository' } satisfies Record<
  ProposalItem['action'],
  string
>

/** What a decided item says on its folded row: the change that was made, or why none was. */
const appliedLabels = { archive: '✓ Archived', rewrite: '✓ Rewritten', shorten: '✓ Shortened', merge: '✓ Merged', distill: '✓ Moved' } satisfies Record<
  ProposalItem['action'],
  string
>

const stateLabels = {
  pending: '',
  applied: '✓ Applied',
  skipped: 'Skipped',
  stale: 'Not applied: the note changed since',
} satisfies Record<ProposalItem['state'], string>

/** What the proposer is called on its card: a person by their id, an agent or a pass by its kind and id. */
const proposerText = (proposal: typeof Proposal.Type): string =>
  [
    proposal.source,
    proposal.proposedBy.kind === 'human' ? proposal.proposedBy.id : `${proposal.proposedBy.kind} ${proposal.proposedBy.id}`,
    moment(proposal.createdAt),
  ].join(' · ')

/**
 * One note: its kind, its scope and moment, its text and the two facts a reader needs (tags, redactions). A search hit
 * carries its score as an attribute, not a number the row would have to explain: the ranking is the answer. An archived
 * note says when and why, and offers Unarchive instead of Archive.
 */
const noteRowView = MemoryDef.fragment((h, model: MemoryModel, note: NoteRow, score: number | null) => {
  const archived = note.archivedAt !== undefined
  return h.li
    .attr('data-note', note.id)
    .attrs(score === null ? {} : { 'data-search-hit': note.id, 'data-search-score': score.toFixed(2) })
    .attrs(archived ? { 'data-note-archived': '' } : {})
    .class(styles.row)
    .children(
      h.div
        .class(styles.head)
        .children(
          h.span.class(pills.kind).attr('data-note-kind', note.kind).children(note.kind),
          h.span.class(styles.facts).attr('data-note-scope', note.scope).children(factText(note)),
        ),
      h.p.class(styles.text).children(note.text),
      archived ? h.span.class(styles.facts).attr('data-archived-why', '').children(archivedText(note)) : [],
      h.div.class(styles.actions).children(
        archived
          ? Button(h, { props: { type: 'button', disabled: model.busy }, onPress: MemoryMessage.ClickedUnarchive({ id: note.id }) })
              .attr('data-note-action', 'unarchive')
              .class(buttonClasses.secondarySm)
              .children('Restore')
          : Button(h, { props: { type: 'button', disabled: model.busy }, onPress: MemoryMessage.ClickedArchive({ id: note.id }) })
              .attr('data-note-action', 'archive')
              .class(buttonClasses.secondarySm)
              .children('Archive'),
      ),
    )
})

/** Each side's words, the ones only that side has wrapped in a mark (GitHub's darker word highlight). */
const runsView = MemoryDef.fragment((h, runs: ReadonlyArray<WordRun>) =>
  h.span.children(...runs.map(run => (run.changed ? h.mark.class(styles.word).children(run.text) : run.text))),
)

/**
 * A suggested change as GitHub draws it: each note it touches as a removed line, the text it writes as an added one, and
 * the words that differ marked on both sides (a merge's added line against all of its notes).
 */
/** A removed note longer than this shows its first lines and a Show all, so the line it becomes stays in view. */
const foldChars = 220

/** A long removed line: its first three lines, and Show all to read the rest. */
const foldable = MemoryDef.fragment((h, model: MemoryModel, line: string, text: string, runs: ReadonlyArray<WordRun>) => {
  if (text.length <= foldChars) return runsView(h, runs)
  const open = model.expanded.includes(line)
  return h.div.children(
    h.div.class(open ? styles.unfolded : styles.folding).children(runsView(h, runs)),
    Button(h, { props: { type: 'button' }, onPress: MemoryMessage.ToggledLine({ line }) })
      .attr('data-line-toggle', line)
      .attr('aria-expanded', String(open))
      .class(buttonClasses.ghostXs)
      .children(open ? 'Show less' : 'Show all'),
  )
})

const diffView = MemoryDef.fragment((h, model: MemoryModel, item: ProposalItem) => {
  const after = item.text
  const plain = (text: string): ReadonlyArray<WordRun> => [{ text, changed: false }]
  // A merge that keeps one note's words as they are says so once, instead of a red line and a green line that match.
  const kept = after === null ? undefined : item.before.find(before => before.text === after)
  return h.ul
    .attr('data-diff', item.id)
    .attr('aria-label', `${actionLabels[item.action]}: before and after`)
    .class(styles.diff)
    .children(
      ...item.before.map(before =>
        before === kept
          ? h.li
              .key(`=${before.id}`)
              .attr('data-line', 'kept')
              .attr('data-line-note', before.id)
              .class(styles.line)
              .children(
                h.span.attr('aria-hidden', 'true').class(styles.sign).children('='),
                runsView(h, plain(before.text)),
                h.span.class(styles.fate).children('kept as the new note'),
              )
          : h.li
              .key(`-${before.id}`)
              .attr('data-line', 'removed')
              .attr('data-line-note', before.id)
              .class(styles.line)
              .children(
                h.span.attr('aria-hidden', 'true').class(styles.sign).children('\u2212'),
                foldable(h, model, `${item.id}:${before.id}`, before.text, after === null ? plain(before.text) : wordDiff(before.text, after).before),
                h.span.class(styles.fate).children('to Archived'),
              ),
      ),
      after === null || kept !== undefined
        ? []
        : h.li
            .key('+')
            .attr('data-line', 'added')
            .class(styles.line)
            .children(
              h.span.attr('aria-hidden', 'true').class(styles.sign).children('+'),
              runsView(h, wordDiff(item.before.map(before => before.text).join(' '), after).after),
              h.span.class(styles.fate).children('new note'),
            ),
    )
})

/**
 * One proposed change. A pending one shows its diff, a checkbox for Apply selected and its own Apply and Skip; a decided
 * one folds to one line with what happened, and an applied one links to Archived, where the replaced notes went.
 */
const itemView = MemoryDef.fragment((h, model: MemoryModel, proposal: typeof Proposal.Type, item: ProposalItem) => {
  const label = h.span.class(pills.action).attr('data-item-action-kind', item.action).children(actionLabels[item.action])
  const reason = h.span.class(styles.reason).children(item.reason)
  const row = h.li.key(item.id).attr('data-item', item.id).attr('data-item-state', item.state).class(styles.item)
  if (item.state !== 'pending')
    return row.children(
      h.div.class(styles.folded).children(
        h.span
          .class(styles.done)
          .attr('data-item-result', item.state)
          .children(item.state === 'applied' ? appliedLabels[item.action] : stateLabels[item.state]),
        h.span.class(styles.reason).children(item.reason),
        item.state === 'applied'
          ? h.div.class(styles.end).children(
              Button(h, { props: { type: 'button' }, onPress: MemoryMessage.ChoseView({ view: 'archived' }) })
                .attr('data-item-action', 'view-archived')
                .class(buttonClasses.ghostSm)
                .children('Open in Archived'),
            )
          : [],
      ),
    )
  return row.children(
    h.div.class(styles.head).children(
      h.label.class(styles.pick).children(
        h.input
          .attr('type', 'checkbox')
          .attr('data-item-pick', item.id)
          .attr('aria-label', `Select: ${actionLabels[item.action]}, ${item.reason}`)
          .checked(model.selected.includes(item.id))
          .on('change', () => MemoryMessage.ToggledItem({ item: item.id })),
      ),
      label,
      reason,
    ),
    diffView(h, model, item),
    h.div.class(styles.actions).children(
      Button(h, { props: { type: 'button', disabled: model.busy }, onPress: MemoryMessage.ClickedApply({ proposal: proposal.id, item: item.id }) })
        .attr('data-item-action', 'apply')
        .class(buttonClasses.secondarySm)
        .children('Apply'),
      Button(h, { props: { type: 'button', disabled: model.busy }, onPress: MemoryMessage.ClickedSkip({ proposal: proposal.id, item: item.id }) })
        .attr('data-item-action', 'skip')
        .class(buttonClasses.secondarySm)
        .children('Skip'),
    ),
  )
})

const proposalView = MemoryDef.fragment((h, model: MemoryModel, proposal: typeof Proposal.Type) => {
  const pending = proposal.items.filter(item => item.state === 'pending').length
  const picked = proposal.items.filter(item => item.state === 'pending' && model.selected.includes(item.id)).length
  const decided = proposal.items.length - pending
  return h.section
    .key(proposal.id)
    .attr('data-proposal', proposal.id)
    .attr('aria-label', proposal.title)
    .class(styles.proposal)
    .children(
      h.div.class(styles.proposalHead).children(
        h.div.class(styles.grow).children(
          h.h3.class(styles.proposalTitle).children(proposal.title),
          h.span.class(styles.meta).children(proposerText(proposal)),
          h.span
            .class(styles.meta)
            .attr('data-proposal-counts', proposal.id)
            .children(`${pending} to review${decided === 0 ? '' : ` · ${decided} done`}`),
        ),
        // While items are checked the selection bar owns the batch: Skip all and Apply all step aside.
        picked > 0
          ? []
          : h.div.class(styles.actions).children(
              Button(h, {
                props: { type: 'button', disabled: model.busy || pending === 0 },
                onPress: MemoryMessage.ClickedSkip({ proposal: proposal.id, item: null }),
              })
                .attr('data-proposal-action', 'skip-all')
                .class(buttonClasses.secondarySm)
                .children('Skip all'),
              Button(h, {
                props: { type: 'button', disabled: model.busy || pending === 0 },
                onPress: MemoryMessage.ClickedApply({ proposal: proposal.id, item: null }),
              })
                .attr('data-proposal-action', 'apply-all')
                .class(buttonClasses.secondarySm)
                .children(`Apply all ${pending}`),
            ),
      ),
      h.ul
        .class(styles.items)
        .attr('data-proposal-items', proposal.id)
        // What still waits comes first; what was decided folds below it.
        .children(
          ...[...proposal.items.filter(item => item.state === 'pending'), ...proposal.items.filter(item => item.state !== 'pending')].map(item =>
            itemView(h, model, proposal, item),
          ),
        ),
      // GitHub's batch, kept in reach: once an item is checked, the bar sticks to the bottom of the card while it scrolls.
      picked === 0
        ? []
        : h.div
            .attr('data-selection-bar', proposal.id)
            .class(styles.selectionBar)
            .children(
              h.span.class(styles.grow).attr('role', 'status').children(`${picked} selected`),
              Button(h, { props: { type: 'button' }, onPress: MemoryMessage.ClearedSelection() })
                .attr('data-proposal-action', 'clear-selection')
                .class(buttonClasses.ghostSm)
                .children('Clear'),
              Button(h, { props: { type: 'button', disabled: model.busy }, onPress: MemoryMessage.ClickedApply({ proposal: proposal.id, item: null }) })
                .attr('data-proposal-action', 'apply-selected')
                .class(buttonClasses.primarySm)
                .children(`Apply ${picked} selected`),
            ),
    )
})

/** The loads a tab needs: its list, and the proposals for the Review tab's count. */
const loadsOf = (view: MemoryView) => (view === 'archived' ? [LoadArchived.make(), LoadProposals.make()] : [LoadNotes.make(), LoadProposals.make()])

export const MemoryNoDeps = MemoryDef.make({
  // A link may carry the tab and the search whose hits it shows: they load with the notes.
  init: $ =>
    $.set({
      view: 'notes',
      filterKind: '',
      notesReady: false,
      archivedReady: false,
      reviewReady: false,
      notes: [],
      archived: [],
      proposals: [],
      hits: null,
      query: '',
      asked: '',
      answered: '',
      text: '',
      scope: 'project',
      kind: 'project',
      notice: '',
      undo: [],
      selected: [],
      expanded: [],
      receipt: false,
      error: '',
      busy: false,
    }).run(
      memoryUrl.load(values => MemoryMessage.ReadUrl(values)),
      LoadNotes.make(),
      LoadProposals.make(),
    ),
  update: {
    Loaded: ($, { notes }) => $.evolve({ notesReady: true, notes, busy: false, error: '' }),
    LoadedArchived: ($, { notes }) => $.evolve({ archivedReady: true, archived: notes, busy: false, error: '' }),
    LoadedProposals: ($, { proposals }) => $.evolve({ reviewReady: true, proposals, busy: false }),
    Searched: ($, { query, hits }) =>
      query !== $.model.asked ? $.evolve({ busy: false }) : $.evolve({ hits, answered: query, asked: '', busy: false, error: '' }),
    SearchFailed: ($, { query, message }) => (query !== $.model.asked ? $.evolve({ busy: false }) : $.evolve({ asked: '', busy: false, error: message })),
    Saved: $ => $.evolve({ text: '', hits: null, busy: false, notice: 'Saved the note.', undo: [], error: '' }).run(LoadNotes.make()),
    Archived: ($, { ids }) =>
      $.evolve({ busy: false, hits: null, notice: ids.length === 1 ? 'Archived the note.' : `Archived ${ids.length} notes.`, undo: ids, error: '' }).run(
        ...loadsOf($.model.view),
      ),
    Unarchived: ($, { ids }) =>
      $.evolve({
        busy: false,
        hits: null,
        notice: ids.length === 1 ? 'The note is back in Notes.' : `${ids.length} notes are back in Notes.`,
        undo: [],
        error: '',
      }).run(LoadNotes.make(), LoadArchived.make()),
    Cleaned: ($, { proposal, hint }) => $.evolve({ busy: false, notice: proposal === null ? hint : '', undo: [], error: '' }).run(LoadProposals.make()),
    Applied: ($, { applied, stale }) =>
      $.evolve({
        busy: false,
        selected: [],
        receipt: applied > 0,
        notice: [`Applied ${changes(applied)}.`, ...(stale === 0 ? [] : [`${changes(stale)} not applied: the note changed since.`])].join(' '),
        undo: [],
        error: '',
      }).run(LoadProposals.make(), LoadNotes.make(), LoadArchived.make()),
    Dismissed: $ => $.evolve({ busy: false, selected: [], notice: 'Skipped; no note changed.', undo: [], error: '' }).run(LoadProposals.make()),
    TypedQuery: ($, { value }) =>
      $.evolve({ query: value, hits: null, asked: '', answered: '' }).run(
        memoryUrl.save({ kind: $.model.filterKind, q: value.trim() === '' ? '' : value, view: $.model.view }),
      ),
    // The notes and proposals load once the island opens; the URL adds the archived list and the search it names.
    ReadUrl: ($, { q, view, kind }) => {
      const chosen = viewOf(view)
      const next = $.evolve({ view: chosen, filterKind: noteKinds.find(value => value === kind) ?? '', query: q, asked: q.trim(), busy: q.trim() !== '' })
      const loads = chosen === 'archived' && chosen !== $.model.view ? [LoadArchived.make()] : []
      return q.trim() === '' || chosen === 'review'
        ? next.evolve({ hits: null, asked: '', answered: '', busy: false }).run(...loads)
        : next.run(...loads, Search.make({ query: q.trim(), archived: chosen === 'archived' }))
    },
    ChoseView: ($, { view }) =>
      $.evolve({ view, hits: null, asked: '', answered: '', notice: '', receipt: false, undo: [], error: '' }).run(
        memoryUrl.save({ kind: $.model.filterKind, q: view === 'review' ? '' : $.model.query, view }),
        ...(view === 'archived' ? [LoadArchived.make()] : view === 'review' ? [LoadProposals.make()] : [LoadNotes.make()]),
      ),
    TypedText: ($, { value }) => $.evolve({ text: value }),
    ChoseScope: ($, { scope }) => $.evolve({ scope }),
    FilterKind: ($, { value }) => $.evolve({ filterKind: value }).run(memoryUrl.save({ kind: value }, 'push')),
    ChoseKind: ($, { kind }) => $.evolve({ kind }),
    ClickedSearch: $ =>
      $.evolve({ busy: true, asked: $.model.query.trim(), notice: '', error: '' }).run(
        Search.make({ query: $.model.query.trim(), archived: $.model.view === 'archived' }),
      ),
    ClickedShowNewest: $ =>
      $.evolve({ busy: true, hits: null, asked: '', answered: '', error: '' }).run($.model.view === 'archived' ? LoadArchived.make() : LoadNotes.make()),
    ClickedAdd: $ =>
      $.evolve({ busy: true, notice: '', receipt: false, error: '' }).run(
        AddNote.make({ scope: $.model.scope, kind: $.model.kind, text: $.model.text.trim() }),
      ),
    ClickedArchive: ($, { id }) => $.evolve({ busy: true, notice: '', receipt: false, error: '' }).run(Archive.make({ ids: [id] })),
    ClickedUndoArchive: $ => ($.model.undo.length === 0 ? $.evolve({}) : $.evolve({ busy: true, error: '' }).run(Unarchive.make({ ids: $.model.undo }))),
    ClickedUnarchive: ($, { id }) => $.evolve({ busy: true, notice: '', receipt: false, error: '' }).run(Unarchive.make({ ids: [id] })),
    ClickedClean: $ => $.evolve({ busy: true, notice: '', receipt: false, error: '' }).run(Clean.make()),
    ClickedApply: ($, { proposal, item }) => {
      const picked =
        $.model.proposals
          .find(each => each.id === proposal)
          ?.items.filter(each => $.model.selected.includes(each.id))
          .map(each => each.id) ?? []
      const items = item !== null ? [item] : picked.length > 0 ? picked : null
      return $.evolve({ busy: true, notice: '', receipt: false, error: '' }).run(Apply.make({ proposal, items }))
    },
    ClearedSelection: $ => $.evolve({ selected: [] }),
    ToggledLine: ($, { line }) =>
      $.evolve({ expanded: $.model.expanded.includes(line) ? $.model.expanded.filter(each => each !== line) : [...$.model.expanded, line] }),
    ToggledItem: ($, { item }) =>
      $.evolve({ selected: $.model.selected.includes(item) ? $.model.selected.filter(each => each !== item) : [...$.model.selected, item] }),
    ClickedSkip: ($, { proposal, item }) => $.evolve({ busy: true, notice: '', receipt: false, error: '' }).run(Dismiss.make({ proposal, item })),
    Failed: ($, { message }) => $.evolve({ busy: false, error: message }),
  },
  subscriptions: () => [
    // The tab and the search are what a link carries, so Back and Forward are that tab and search again.
    Subscription.make('memoryUrl', memoryUrl.changes.pipe(Stream.map(values => MemoryMessage.ReadUrl(values)))),
  ],
  view: (h, model) => {
    const searching = model.hits !== null
    const pending = pendingOf(model.proposals)
    /** A scope or kind picked by its own button: one pressed of the set, no native select to keep in sync. */
    const choices = <Value extends string>(options: {
      readonly label: string
      readonly values: ReadonlyArray<Value>
      readonly chosen: Value
      readonly pick: (value: Value) => MemoryMessageValue
    }) =>
      h.div
        .attr('role', 'group')
        .attr('aria-label', options.label)
        .class(styles.choices)
        .children(
          h.span.class(styles.choiceLabel).children(options.label),
          ...options.values.map(value =>
            Button(h, { props: { type: 'button' }, onPress: options.pick(value) })
              .attr('aria-pressed', String(value === options.chosen))
              .attr('data-choice', value)
              .class(value === options.chosen ? buttonClasses.primarySm : buttonClasses.secondarySm)
              .children(value),
          ),
        )
    const tablist = h.div
      .attr('role', 'tablist')
      .attr('aria-label', 'Memory tabs')
      .class(styles.tabs)
      .children(
        memoryViews.map(view =>
          h.button
            .key(view)
            .attr('type', 'button')
            .attr('role', 'tab')
            .attr('id', `memory-tab-${view}`)
            .attr('data-view-tab', view)
            .attr('aria-selected', String(model.view === view))
            .attr('aria-controls', 'memory-body')
            .attrs(view === 'review' && pending > 0 ? { 'aria-label': `Review, ${pending} waiting` } : {})
            .class(tabStrip.tab)
            .on('click', MemoryMessage.ChoseView({ view }))
            .children(
              tabLabels[view],
              view === 'review' && pending > 0 ? h.span.class(styles.count).attr('data-review-count', String(pending)).children(String(pending)) : [],
            ),
        ),
      )
    const search = h.div
      .attr('data-memory-search', '')
      .class(styles.search)
      .children(
        h.input
          .attr('id', 'memory-search')
          .attr('type', 'search')
          .attr('aria-label', model.view === 'archived' ? 'Search archived notes' : 'Search notes')
          .attr('placeholder', model.view === 'archived' ? 'Search archived notes' : 'Search notes')
          .class(searchField)
          .value(model.query)
          .on('input', ({ value }) => MemoryMessage.TypedQuery({ value })),
        Button(h, { props: { type: 'button', disabled: model.busy || model.query.trim() === '' }, onPress: MemoryMessage.ClickedSearch() })
          .attr('data-action', 'search')
          .class(buttonClasses.secondarySm)
          .children('Search'),
        searching
          ? Button(h, { props: { type: 'button', disabled: model.busy }, onPress: MemoryMessage.ClickedShowNewest() })
              .attr('data-action', 'newest')
              .class(buttonClasses.secondarySm)
              .children('Show newest')
          : [],
      )
    const notes = model.view === 'archived' ? model.archived : model.notes
    const rows = model.hits ?? notes.map(note => ({ note, score: null }))
    const listed = model.filterKind === '' ? rows : rows.filter(row => row.note.kind === model.filterKind)
    const kinds = noteKinds
      .map(value => ({ value, label: value, count: rows.filter(row => row.note.kind === value).length }))
      .filter(option => option.count > 0 || option.value === model.filterKind)
    const filter =
      kinds.length === 0
        ? []
        : h.div.class(styles.kinds).children(
            PanelParts.segmented(h, {
              label: 'Filter by kind',
              marker: 'data-memory-kind',
              value: model.filterKind,
              options: [{ value: '', label: 'All', count: rows.length }, ...kinds],
              onPick: value => MemoryMessage.FilterKind({ value }),
            }),
          )
    const emptyText = () => {
      if (model.filterKind !== '') return 'No notes of this kind. Choose All to clear the filter.'
      if (searching) return `No note matches ${model.answered}.`
      return model.view === 'archived' ? 'No archived note.' : 'No note stored yet.'
    }
    const list =
      listed.length === 0
        ? model.error === '' && h.p.attr('data-memory-empty', '').class(settingsNote).children(emptyText())
        : h.ul
            .attr(searching ? 'data-search-list' : model.view === 'archived' ? 'data-archived-list' : 'data-note-list', '')
            .class(styles.list)
            .children(...listed.map(row => noteRowView(h, model, row.note, row.score)))
    const form = h.div
      .attr('data-memory-form', '')
      .class(styles.form)
      .children(
        h.label
          .class(styles.field)
          .attr('for', 'memory-text')
          .children(
            'Note',
            h.textarea
              .attr('id', 'memory-text')
              .attr('aria-label', 'Note')
              .attr('rows', '3')
              .attr('placeholder', 'A correction, a decision, who a person is…')
              .class(styles.noteField)
              .value(model.text)
              .on('input', ({ value }) => MemoryMessage.TypedText({ value })),
          ),
        choices({ label: 'Kind', values: noteKinds, chosen: model.kind, pick: kind => MemoryMessage.ChoseKind({ kind }) }),
        choices({ label: 'Scope', values: noteScopes, chosen: model.scope, pick: scope => MemoryMessage.ChoseScope({ scope }) }),
        h.div.class(styles.actions).children(
          Button(h, { props: { type: 'button', disabled: model.busy || model.text.trim().length < minNoteLength }, onPress: MemoryMessage.ClickedAdd() })
            .attr('data-action', 'add')
            .class(buttonClasses.primarySm)
            .children('Add note'),
        ),
      )
    const clean = Button(h, { props: { type: 'button', disabled: model.busy }, onPress: MemoryMessage.ClickedClean() })
      .attr('data-action', 'clean')
      .class(buttonClasses.secondarySm)
      .children('Suggest clean-up')
    const waiting = model.error === '' ? PanelParts.loading(h, { label: 'Reading memory', marker: 'data-memory-loading' }) : []
    const review = !model.reviewReady
      ? [waiting]
      : model.proposals.length === 0
        ? [
            h.div
              .class(styles.actions)
              .children(h.p.attr('data-memory-empty', '').class(settingsNote).children('No change waiting for review.'), model.error === '' ? clean : []),
          ]
        : model.proposals.map(proposal => proposalView(h, model, proposal))
    const notesBody = [
      search,
      filter,
      model.asked === ''
        ? []
        : h.p.attr('data-memory-searching', model.asked).attr('role', 'status').class(settingsNote).children(`Searching notes for ${model.asked}…`),
      searching || (model.view === 'archived' ? model.archivedReady : model.notesReady) ? list : waiting,
      model.view === 'notes' ? form : [],
    ]
    return h.section
      .attr('id', 'memory-panel')
      .attr('data-panel-page', '')
      .attr('aria-label', 'Memory')
      .attr('aria-busy', String(model.busy))
      .class(classes(panelClasses.pageLane, phoneTargets))
      .children(
        PanelParts.header(h, { title: 'Memory' }),
        // Suggest clean-up sits on the tab row while proposals are listed, so the first card starts right under it.
        h.div.class(styles.tabRow).children(tablist),
        model.error === '' ? [] : h.p.attrs({ id: 'memory-error', role: 'alert' }).class(inlineError).children(model.error),
        // One row for what just happened and, while proposals are listed, Suggest clean-up at its end.
        model.notice === '' && !(model.view === 'review' && model.proposals.length > 0)
          ? []
          : h.div.class(styles.notice).children(
              model.notice === '' ? [] : h.p.attr('id', 'memory-notice').attr('role', 'status').class(settingsNote).children(model.notice),
              model.undo.length === 0
                ? []
                : Button(h, { props: { type: 'button', disabled: model.busy }, onPress: MemoryMessage.ClickedUndoArchive() })
                    .attr('data-action', 'undo-archive')
                    .class(buttonClasses.ghostSm)
                    .children('Undo'),
              model.receipt
                ? Button(h, { props: { type: 'button' }, onPress: MemoryMessage.ChoseView({ view: 'archived' }) })
                    .attr('data-action', 'view-archived')
                    .class(buttonClasses.ghostSm)
                    .children('Open in Archived')
                : [],
              model.view === 'review' && model.proposals.length > 0 ? h.div.class(styles.end).children(clean) : [],
            ),
        h.div
          .attr('id', 'memory-body')
          .attr('role', 'tabpanel')
          .attr('aria-labelledby', `memory-tab-${model.view}`)
          .class(styles.panel)
          .children(...(model.view === 'review' ? review : notesBody)),
      )
  },
})

/** What the section tells the shell: nothing, an island's one event is its panels' (`effect-ui/island.ts`). */
export const MemoryEvents = IslandEvents

/** Memory on Effect UI: its Commands read and write through the page's connection, provided by the island. */
export const Memory = MemoryNoDeps.pipe(
  Component.provide([
    LoadNotes.layer,
    LoadArchived.layer,
    LoadProposals.layer,
    Search.layer,
    AddNote.layer,
    Archive.layer,
    Unarchive.layer,
    Clean.layer,
    Apply.layer,
    Dismiss.layer,
  ]),
)

export default { component: Memory, events: MemoryEvents } satisfies IslandModule
