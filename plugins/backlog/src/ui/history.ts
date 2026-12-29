import { Subscription, UiSchema } from '@effect/ui'
import { Html, HtmlCommand } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { KernelClient } from '@notrecode/web-plugin/client'
import { classes, inlineError, truncate } from '@notrecode/web-plugin/design'
import { describeError } from '@notrecode/web-plugin/errors'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { markdownNodes } from '@notrecode/web-plugin/markdown'
import { prose } from '@notrecode/web-plugin/markdown-blocks'
import { Effect, Record, Schema, Stream } from 'effect'
import { projectName, projectNames } from '@notrecode/threads/project-picker'
import { ItemVersions } from '../changes.ts'
import { type Activity, backlogVersion, Column, type FieldChange, HistoryLayout, ItemDetail, Priority } from '../contracts.ts'
import { TrackerWords } from '../tracker.ts'
import { Glyphs } from './glyphs.ts'
import { BoardWords } from './words.ts'

/**
 * An item's history on its page (plans/work/backlog-versions.md): who changed what and when, newest first, and any
 * earlier version put back. Two layouts draw the same rows and the same version body: `reader` (the list on the left, the
 * picked version on the right, as Notion's and Google Docs' version history) and `inline` (a version opens under its
 * row, as GitHub's). Where the reader has no room for two columns, it shows the list, then the version, then back.
 *
 * The board owns the layout and the restore; this component owns what is open and the long texts it reads.
 */

const Text = Schema.Struct({ before: Schema.NullOr(Schema.String), after: Schema.NullOr(Schema.String) })

export const HistoryMessage = UiSchema.TaggedEnum({
  /** A version's row: the reader shows it, the inline layout opens or closes it. */
  Pressed: { id: Schema.String },
  /** The reader's way back from one version to the list, where only one of them fits. */
  Left: {},
  LayoutPressed: {},
  OlderShown: {},
  /** A run of unchanged lines inside a long text, shown whole. */
  Unfolded: { key: Schema.String },
  TextRead: { key: Schema.String, text: Text },
  TextFailed: { key: Schema.String, message: Schema.String },
  Retried: { key: Schema.String },
  RestorePressed: { change: Schema.String, field: Schema.String },
  Focused: {},
})
type HistoryMessage = typeof HistoryMessage.Type

export const HistoryEvents = UiSchema.TaggedEnum({
  /** Put `field` back to what it was before the write `change`. */
  RestoreAsked: { change: Schema.String, field: Schema.String },
  LayoutPicked: { layout: HistoryLayout },
})

const HistoryProps = Schema.Struct({
  item: ItemDetail.fields.item,
  activity: ItemDetail.fields.activity,
  tracker: ItemDetail.fields.tracker,
  columns: Schema.Array(Column),
  /** The titles of the items a parent change names, by id. */
  titles: Schema.Record(Schema.String, Schema.String),
  /** When the board was read: Today and Yesterday are relative to it. */
  readAt: Schema.Number,
  busy: Schema.Boolean,
  layout: HistoryLayout,
})
type HistoryProps = typeof HistoryProps.Type

const HistoryModel = Schema.Struct({
  /** The open versions, the last pressed one last: the reader shows that one, the inline layout shows them all. */
  open: Schema.Array(Schema.String),
  older: Schema.Boolean,
  unfolded: Schema.Array(Schema.String),
  /** The long texts `backlog.version` read, by `change:field`; a stored version never changes, so one read is enough. */
  texts: Schema.Record(Schema.String, Text),
  failures: Schema.Record(Schema.String, Schema.String),
})
type HistoryModel = typeof HistoryModel.Type

/** How many rows show before the older ones are asked for. */
const shownRows = 40

/** The unchanged lines kept on each side of a change, and the run length from which the rest folds. */
const contextLines = 3
const foldFrom = 12

const styles = {
  /** Its own container, so the reader's two columns follow the room the history has, in a page, a peek or a phone. */
  root: css.class({ display: 'flex', flexDirection: 'column', width: '100%', minWidth: 0, containerType: 'inline-size' }),
  head: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    minHeight: '44px',
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
  }),
  title: css.class({ margin: 0, color: 'fg', fontSize: 'base', fontWeight: 'medium' }),
  mark: css.class({ flex: 'none', color: 'fg-muted' }),
  count: css.class({ color: 'fg-muted', fontSize: 'sm', fontVariantNumeric: 'tabular-nums' }),
  spacer: css.class({ flex: 1 }),
  icon: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    flex: 'none',
    width: '28px',
    height: '28px',
    padding: 0,
    borderWidth: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    phone: { width: '44px', height: '44px' },
  }),
  back: css.class({
    display: 'none',
    // Clear of the page's own sticky head when the focus scrolls to it.
    scrollMarginTop: '88px',
    '@container (inline-size < 37.5rem)': { '&[data-shown="true"]': { display: 'inline-flex', marginInlineStart: '-6px' } },
  }),
  /** The head's own icon gives its place to the way back while one version covers the list. */
  headMark: css.class({ display: 'inline-flex', '@container (inline-size < 37.5rem)': { '&[data-reading="true"]': { display: 'none' } } }),
  split: css.class({
    display: 'grid',
    gridTemplateColumns: 'minmax(300px, 40%) minmax(0, 1fr)',
    alignItems: 'start',
    '@container (inline-size < 37.5rem)': { gridTemplateColumns: 'minmax(0, 1fr)' },
  }),
  list: css.class({
    alignSelf: 'stretch',
    minWidth: 0,
    paddingInlineEnd: '22px',
    borderInlineEndWidth: '1px',
    borderInlineEndStyle: 'solid',
    borderInlineEndColor: 'border',
    '@container (inline-size < 37.5rem)': { paddingInlineEnd: '0px', borderInlineEndWidth: '0px', '&[data-reading="true"]': { display: 'none' } },
  }),
  preview: css.class({
    position: 'sticky',
    top: '44px',
    minWidth: 0,
    paddingBlockStart: '24px',
    paddingInlineStart: '32px',
    '@container (inline-size < 37.5rem)': {
      position: 'static',
      paddingBlockStart: '16px',
      paddingInlineStart: '0px',
      '&[data-reading="false"]': { display: 'none' },
    },
  }),
  day: css.class({ margin: 0, paddingTop: 2, paddingBottom: 0.75, color: 'fg-muted', fontSize: 'xs', fontWeight: 'medium' }),
  rows: css.class({ margin: 0, padding: 0, listStyle: 'none' }),
  row: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1.5,
    boxSizing: 'border-box',
    width: 'calc(100% + 16px)',
    minHeight: '40px',
    marginInline: '-1',
    paddingBlock: 0.5,
    paddingInline: 1,
    borderWidth: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg',
    font: 'inherit',
    fontSize: 'base',
    textAlign: 'start',
    scrollMarginTop: '88px',
    phone: { minHeight: '46px', gap: 1 },
  }),
  pressable: css.class({
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover' },
    // Only beside the version it shows: where the version covers the list, no row is the one being read.
    '@container (inline-size >= 37.5rem)': { '&[aria-current="true"]': { backgroundColor: 'accent-subtle' } },
  }),
  who: css.class({ flex: 'none', width: '52px', color: 'fg-muted', fontSize: 'sm' }),
  what: css.class({ display: 'flex', alignItems: 'center', gap: 0.75, flex: '1 1 0', minWidth: 0 }),
  quiet: css.class({ color: 'fg-muted' }),
  when: css.class({ flex: 'none', color: 'fg-muted', fontSize: 'sm', fontVariantNumeric: 'tabular-nums' }),
  chevron: css.class({ flex: 'none', color: 'fg-subtle' }),
  /** The chevron's place on a line with nothing to open, so the times line up. */
  unopened: css.class({ flex: 'none', width: '16px' }),
  opened: css.class({
    paddingInlineStart: '64px',
    paddingBlockEnd: '12px',
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
    '@container (inline-size < 37.5rem)': { paddingInlineStart: '0px' },
  }),
  body: css.class({ display: 'flex', flexDirection: 'column', gap: 3, minWidth: 0 }),
  field: css.class({ display: 'flex', flexDirection: 'column', minWidth: 0 }),
  meta: css.class({ display: 'flex', alignItems: 'baseline', flexWrap: 'wrap', gap: 1, margin: 0, color: 'fg-muted', fontSize: 'sm' }),
  metaField: css.class({ color: 'fg', fontSize: 'base', fontWeight: 'medium' }),
  value: css.class({
    display: 'flex',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 1,
    margin: 0,
    paddingBlock: 1.5,
    color: 'fg',
    fontSize: 'lg',
    fontWeight: 'medium',
    overflowWrap: 'anywhere',
  }),
  side: css.class({ display: 'inline-flex', alignItems: 'center', gap: 0.75, minWidth: 0 }),
  text: css.class({ display: 'flex', flexDirection: 'column', gap: 1, maxWidth: '62ch', minWidth: 0, paddingBlock: 1.25, color: 'fg', lineHeight: 'code' }),
  plainText: css.class({ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }),
  changed: css.class({ position: 'relative', paddingBlock: 0.75, paddingInlineStart: '30px', paddingInlineEnd: '10px', borderRadius: 'sm' }),
  removed: css.class({ backgroundColor: 'danger-subtle', color: 'danger-ink' }),
  added: css.class({ backgroundColor: 'success-subtle', color: 'success-ink' }),
  sign: css.class({ position: 'absolute', insetInlineStart: '10px' }),
  line: css.class({ minHeight: '1.5em', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }),
  foot: css.class({
    display: 'flex',
    alignItems: 'center',
    flexWrap: 'wrap',
    columnGap: 2,
    minHeight: '36px',
    phone: { flexDirection: 'column', alignItems: 'flex-start' },
  }),
  link: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 1,
    minHeight: '36px',
    padding: 0,
    borderWidth: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'accent-ink',
    font: 'inherit',
    fontSize: 'base',
    fontWeight: 'medium',
    textAlign: 'start',
    cursor: 'pointer',
    _hover: { textDecoration: 'underline' },
    _disabled: { opacity: 0.5, cursor: 'default' },
    phone: { minHeight: '46px' },
  }),
  note: css.class({ margin: 0, color: 'fg-muted', fontSize: 'sm', overflowWrap: 'anywhere' }),
  only: css.class({ margin: 0, paddingBlock: 1, color: 'fg-muted', fontSize: 'sm' }),
}

const keyOf = (change: string, field: string) => `${change}:${field}`

const isText = (field: string) => field === 'title' || field === 'body'

const isPriority = Schema.is(Priority)

const rowRef = (id: string) => Html.ref(`BacklogVersion-${id}`, 'button')
const BackButton = Html.ref('BacklogHistoryBack', 'button')

/** The rows a history draws, newest first: every write but the comments, which have their own section. */
const entriesOf = (props: HistoryProps) => props.activity.filter(entry => entry.kind !== 'commented').toReversed()

const versionsOf = (props: HistoryProps) => entriesOf(props).filter(entry => entry.changes.length > 0)

/** The version the reader shows: the last pressed one, else the newest. */
const readOf = (props: HistoryProps, model: HistoryModel) => {
  const versions = versionsOf(props)
  const pressed = model.open.at(-1)
  return versions.find(entry => entry.id === pressed) ?? versions[0]
}

/** The long texts the open versions still wait for. */
const wantedOf = (props: HistoryProps, model: HistoryModel) => {
  const read = readOf(props, model)
  const shown = props.layout === 'reader' ? (read === undefined ? [] : [read]) : versionsOf(props).filter(entry => model.open.includes(entry.id))
  return shown.flatMap(entry =>
    entry.changes.flatMap(change => {
      const key = keyOf(entry.id, change.field)
      return change.long === undefined || model.texts[key] !== undefined || model.failures[key] !== undefined ? [] : [{ change: entry.id, field: change.field }]
    }),
  )
}

const readText = ([id, change, field]: readonly [string, string, string]) =>
  Stream.fromEffect(
    KernelClient.use(client =>
      client.invoke(backlogVersion, { id, change, field }).pipe(
        Effect.map(({ before, after }) => HistoryMessage.TextRead({ key: keyOf(change, field), text: { before, after } })),
        Effect.catch(error => Effect.succeed(HistoryMessage.TextFailed({ key: keyOf(change, field), message: describeError(error) }))),
      ),
    ),
  )

interface History {
  readonly h: Html.H<HistoryMessage>
  readonly props: HistoryProps
  readonly model: HistoryModel
}

const categoryOf = (props: HistoryProps, status: string) => props.columns.find(column => column.id === status)?.category ?? 'todo'

/** Who acted, as a person says it: a tracker by its name, an agent without its prefix. */
const nameOf = (props: HistoryProps, who: { readonly id: string }) =>
  props.tracker !== null && who.id === `tracker:${props.tracker.id}` ? TrackerWords.of(props.tracker.kind) : who.id.replace(/^(?:agent|tracker):/u, '')

/** A project by its folder's name, with the parents that tell it from another folder of that name in this history. */
const projectWord = (props: HistoryProps, path: string) => {
  const paths = props.activity.flatMap(entry => entry.changes.flatMap(change => (change.field === 'project' ? [change.before, change.after] : [])))
  const { name, suffix } = projectNames([...new Set(paths.filter(each => each !== null))]).get(path) ?? projectName(path)

  return suffix === '' ? name : `${name} · ${suffix}`
}

/** One value of a field in the panel's words: a column by its name, a parent by its title, a project by its folder. */
const wordOf = (props: HistoryProps, field: string, value: string | null): string => {
  if (field === 'assignee') return value === null ? 'Unassigned' : nameOf(props, { id: value.slice(value.indexOf(':') + 1) })
  if (field === 'project') return value === null ? 'No project' : projectWord(props, value)
  if (value === null) return 'None'
  if (field === 'status') return props.columns.find(column => column.id === value)?.name ?? value
  if (field === 'priority') return isPriority(value) ? BoardWords.priorities[value] : value
  if (field === 'parent') return props.titles[value] ?? `b:${value}`
  if (field === 'estimate') return `${value} pt`
  return field === 'dueOn' ? BoardWords.day(value) : value
}

const valueNode = ({ h, props }: History, field: string, value: string | null) => {
  const glyph =
    field === 'status' && value !== null
      ? Glyphs.status[categoryOf(props, value)]
      : field === 'priority' && value !== null && isPriority(value)
        ? Glyphs.priority[value]
        : undefined
  return h.span.class(styles.side).children(
    ...(glyph === undefined ? [] : [h.span.class(glyph).attr('aria-hidden', 'true').children()]),
    h.span
      .class(truncate)
      .attr('data-tip', field === 'project' && value !== null ? value : undefined)
      .children(wordOf(props, field, value)),
  )
}

const beforeAfter = (history: History, change: FieldChange) => [
  valueNode(history, change.field, change.before),
  history.h.span.class(classes(iconMasks.arrowRight, styles.chevron)).attr('role', 'img').attr('aria-label', 'to').children(),
  valueNode(history, change.field, change.after),
]

/** What one write did, in the few words a row has room for. */
const rowWords = (history: History, entry: Activity) => {
  const { h, props } = history
  const [first, ...rest] = entry.changes
  if (first === undefined) {
    const said = entry.text === '' ? entry.kind : entry.text
    const words = entry.kind === 'created' && said.startsWith('created in ') ? 'Created the item' : said.charAt(0).toUpperCase() + said.slice(1)
    return [h.span.class(classes(truncate, styles.quiet)).attr('data-tip', words).children(words)]
  }
  if (rest.length > 0) return [h.span.class(truncate).children(entry.changes.map(change => ItemVersions.label(change.field)).join(', '))]
  if (first.field === 'status') return beforeAfter(history, first)
  const label = ItemVersions.label(first.field)
  if (isText(first.field)) return [h.span.class(truncate).children(label)]
  const word = wordOf(props, first.field, first.after)
  return [h.span.class(truncate).children(first.field === 'assignee' ? (first.after === null ? word : `Assigned to ${word}`) : `${label} · ${word}`)]
}

/** What the restore of one field says on its button. */
const restoreWords = (props: HistoryProps, change: FieldChange, before: string | null) => {
  const label = ItemVersions.label(change.field).toLowerCase()
  if (before === null || (change.field === 'body' && before === '')) return change.field === 'assignee' ? 'Unassign' : `Clear ${label}`
  if (isText(change.field) || change.field === 'tags' || change.field === 'parent') return `Restore ${label}`
  return change.field === 'priority' && before === 'none' ? 'Clear priority' : `Restore ${wordOf(props, change.field, before)}`
}

/**
 * What a restore sends to the tracker the item mirrors, said beside the button before the press: only a column that
 * crosses the tracker's own state, on a source that pushes, leaves this copy (`tracker.ts`, `sync.ts`).
 */
const trackerWords = (props: HistoryProps, change: FieldChange) => {
  const { item, tracker } = props
  if (tracker === null || item.external === null) return null
  const name = TrackerWords.of(tracker.kind)
  const category = change.field === 'status' && change.before !== null ? categoryOf(props, change.before) : undefined
  const push =
    category === undefined || change.before === null
      ? null
      : TrackerWords.pushSentence({
          status: change.before,
          closed: category === 'done' || category === 'dropped',
          tracker: { name, push: tracker.push },
          external: { key: item.external.key, state: item.external.state },
        })
  return push === null ? `Only here, not in ${name}.` : `Also ${push}.`
}

type Lines = ReturnType<typeof ItemVersions.diffLines>

/** The difference as runs of one kind: a changed run is one wash, an unchanged run reads as the text it is. */
const runsOf = (lines: Lines) => {
  const runs: Array<{ readonly kind: Lines[number]['kind']; readonly lines: Array<string> }> = []
  for (const line of lines) {
    const last = runs.at(-1)
    if (last?.kind === line.kind) last.lines.push(line.text)
    else runs.push({ kind: line.kind, lines: [line.text] })
  }
  return runs
}

/** A long text whole, the changed lines marked where they are; a long unchanged run folds to the lines around the change. */
const textNodes = ({ h, model }: History, key: string, before: string, after: string) => {
  // An empty side is no line at all, not one empty line gone or added.
  const lines = ItemVersions.diffLines(before, after).filter(line => !(before === '' && line.kind === 'removed') && !(after === '' && line.kind === 'added'))
  // A fence cut by a change would swallow the rest as code: such a text reads as it was typed.
  const fenced = before.includes('```') || after.includes('```')
  const same = (id: string, shown: ReadonlyArray<string>) => {
    const text = shown.join('\n')
    if (text.trim() === '') return []
    return [
      fenced
        ? h.div.key(id).class(styles.plainText).children(text)
        : h.div
            .key(id)
            .class(prose)
            .children(...markdownNodes(h, text)),
    ]
  }
  const runs = runsOf(lines)

  return h.div.class(styles.text).children(
    ...runs.flatMap((run, index) => {
      const id = `${key}:${String(index)}`
      if (run.kind === 'same') {
        const head = index === 0 ? 0 : contextLines
        const tail = index === runs.length - 1 ? 0 : contextLines
        const hidden = run.lines.length - head - tail
        if (runs.length === 1 || run.lines.length <= foldFrom || model.unfolded.includes(id)) return same(id, run.lines)
        return [
          ...same(`${id}:head`, run.lines.slice(0, head)),
          h.button
            .key(id)
            .attr('type', 'button')
            .class(classes(styles.link, styles.quiet))
            .on('click', () => HistoryMessage.Unfolded({ key: id }))
            .children(`Show ${String(hidden)} unchanged lines`),
          ...same(`${id}:tail`, tail === 0 ? [] : run.lines.slice(-tail)),
        ]
      }
      const removed = run.kind === 'removed'
      return [
        h.div
          .key(id)
          .attr('data-change', run.kind)
          .class(classes(styles.changed, removed ? styles.removed : styles.added))
          .children(
            h.span
              .class(styles.sign)
              .attr('role', 'img')
              .attr('aria-label', removed ? 'Removed' : 'Added')
              .children(removed ? '−' : '+'),
            ...run.lines.map((text, at) =>
              h.div
                .key(`${id}:${String(at)}`)
                .class(styles.line)
                .children(text),
            ),
          ),
      ]
    }),
  )
}

/** One changed field of a version: what it was and became, and the button that puts it back. */
const fieldBlock = (history: History, entry: Activity, change: FieldChange, options: { readonly named: boolean; readonly meta: string }) => {
  const { h, props, model } = history
  const key = keyOf(entry.id, change.field)
  const read = change.long === undefined ? { before: change.before, after: change.after } : model.texts[key]
  const failure = model.failures[key]
  const sent = trackerWords(props, change)
  const shown = () => {
    if (failure !== undefined)
      return [
        h.p.class(inlineError).attr('role', 'alert').children(failure),
        h.button
          .attr('type', 'button')
          .class(styles.link)
          .on('click', () => HistoryMessage.Retried({ key }))
          .children('Retry'),
      ]
    if (read === undefined) return [h.p.class(styles.only).attr('role', 'status').children('Reading…')]
    if (isText(change.field)) return [textNodes(history, key, read.before ?? '', read.after ?? '')]
    // Inline, the row above already reads the one short value it changed.
    return options.named ? [h.p.class(styles.value).children(...beforeAfter(history, change))] : []
  }
  // Nothing goes back before its text was read.
  const restore = () => {
    if (read === undefined || failure !== undefined) return []
    if (ItemVersions.asText(change.field, props.item) === read.before)
      return [h.div.class(styles.foot).children(h.span.class(styles.note).attr('data-same', key).children('Same as now.'))]
    return [
      h.div.class(styles.foot).children(
        h.button
          .attr('type', 'button')
          .attr('id', `backlog-restore-${entry.id}-${change.field}`)
          .attr('disabled', props.busy ? '' : undefined)
          .class(styles.link)
          .on('click', () => HistoryMessage.RestorePressed({ change: entry.id, field: change.field }))
          .children(h.span.class(iconMasks.undo).attr('aria-hidden', 'true').children(), restoreWords(props, change, read.before)),
        ...(sent === null ? [] : [h.span.attr('id', `backlog-push-${entry.id}-${change.field}`).class(styles.note).children(sent)]),
      ),
    ]
  }

  return h.div
    .key(change.field)
    .attr('id', `backlog-change-${entry.id}-${change.field}`)
    .class(styles.field)
    .children(
      ...(options.named
        ? [
            h.p
              .class(styles.meta)
              .children(h.span.class(styles.metaField).children(ItemVersions.label(change.field)), ...(options.meta === '' ? [] : [options.meta])),
          ]
        : []),
      ...shown(),
      ...restore(),
    )
}

/** One version, the same in both layouts; the reader names who and when, which inline is the row above it. */
const versionBody = (history: History, entry: Activity) => {
  const { h, props } = history
  const reader = props.layout === 'reader'
  const meta = `${nameOf(props, entry.actor)} · ${BoardWords.dayOf(entry.at, props.readAt)}, ${BoardWords.clock(entry.at)}`
  const behalf = entry.onBehalfOf ?? null

  return h.div
    .key(entry.id)
    .attr('data-version', entry.id)
    .class(styles.body)
    .children(
      ...(behalf === null
        ? []
        : [
            h.p
              .key('behalf')
              .class(styles.note)
              .children(`For ${nameOf(props, behalf)}${entry.reason === undefined || entry.reason === null ? '' : `: ${entry.reason}`}`),
          ]),
      ...entry.changes.map((change, index) =>
        fieldBlock(history, entry, change, { named: reader || entry.changes.length > 1, meta: reader && index === 0 ? meta : '' }),
      ),
    )
}

const row = (history: History, entry: Activity, options: { readonly alone: boolean; readonly current: boolean; readonly open: boolean }) => {
  const { h, props } = history
  const inline = props.layout === 'inline'
  const who = nameOf(props, entry.actor)
  const clock = BoardWords.clock(entry.at)
  const cells = [
    h.span.class(classes(styles.who, truncate)).attr('data-tip', who).children(who),
    h.span.class(styles.what).children(...rowWords(history, entry)),
    h.span.class(styles.when).children(options.alone ? `${BoardWords.dayOf(entry.at, props.readAt)}, ${clock}` : clock),
  ]
  // A write that changed no field (a claim, a run) is a line to read, not a version to open.
  if (entry.changes.length === 0)
    return h.li.key(entry.id).children(h.div.class(styles.row).children(...cells, ...(options.alone ? [] : [h.span.class(styles.unopened).children()])))

  return h.li.key(entry.id).children(
    h.button
      .ref(rowRef(entry.id))
      .attr('type', 'button')
      .attr('id', `backlog-version-${entry.id}`)
      .attr('aria-expanded', inline ? String(options.open) : undefined)
      .attr('aria-current', !inline && options.current ? 'true' : undefined)
      .class(classes(styles.row, styles.pressable))
      .on('click', () => HistoryMessage.Pressed({ id: entry.id }))
      .children(
        ...cells,
        h.span
          .class(classes(inline && options.open ? iconMasks.chevronDown : iconMasks.chevron, styles.chevron))
          .attr('aria-hidden', 'true')
          .children(),
      ),
    ...(inline && options.open ? [h.div.class(styles.opened).children(versionBody(history, entry))] : []),
  )
}

/** The rows under the day they happened on. */
const rowList = (history: History) => {
  const { h, props, model } = history
  const entries = entriesOf(props)
  const shown = model.older ? entries : entries.slice(0, shownRows)
  const read = readOf(props, model)
  const days: Array<{ readonly name: string; readonly entries: Array<Activity> }> = []
  for (const entry of shown) {
    const name = BoardWords.dayOf(entry.at, props.readAt)
    const last = days.at(-1)
    if (last?.name === name) last.entries.push(entry)
    else days.push({ name, entries: [entry] })
  }
  const alone = entries.length === 1

  return [
    ...days.map(day =>
      h.div
        .key(day.name)
        .children(
          ...(alone ? [] : [h.p.class(styles.day).children(day.name)]),
          h.ul
            .class(styles.rows)
            .children(...day.entries.map(entry => row(history, entry, { alone, current: entry.id === read?.id, open: model.open.includes(entry.id) }))),
        ),
    ),
    ...(shown.length === entries.length
      ? []
      : [
          h.button
            .key('older')
            .attr('type', 'button')
            .attr('id', 'backlog-history-older')
            .class(classes(styles.link, styles.quiet))
            .on('click', () => HistoryMessage.OlderShown())
            .children(`Show ${String(entries.length - shown.length)} older`),
        ]),
  ]
}

const otherLayout = (layout: HistoryLayout): HistoryLayout => (layout === 'reader' ? 'inline' : 'reader')

const ItemHistoryDef = Html.component({
  name: 'BacklogItemHistory',
  props: HistoryProps,
  model: HistoryModel,
  message: HistoryMessage,
  events: HistoryEvents,
})

export const ItemHistory = ItemHistoryDef.make({
  init: $ => $.set({ open: [], older: false, unfolded: [], texts: {}, failures: {} }),
  update: {
    Pressed: ($, { id }) => {
      const others = $.model.open.filter(each => each !== id)
      if ($.props.layout === 'inline') return $.evolve({ open: $.model.open.includes(id) ? others : [...others, id] })
      // Where the version covers the list, the pressed row is gone: the focus goes to the way back, and nowhere else.
      return $.evolve({ open: [id] }).run(HtmlCommand.focus(BackButton, () => HistoryMessage.Focused()))
    },
    Left: $ => {
      const last = $.model.open.at(-1)
      const next = $.evolve({ open: [] })
      return last === undefined ? next : next.run(HtmlCommand.focus(rowRef(last), () => HistoryMessage.Focused()))
    },
    LayoutPressed: $ => $.emit(HistoryEvents.LayoutPicked({ layout: otherLayout($.props.layout) })),
    OlderShown: $ => $.evolve({ older: true }),
    Unfolded: ($, { key }) => $.evolve({ unfolded: [...$.model.unfolded, key] }),
    TextRead: ($, { key, text }) => $.evolve({ texts: { ...$.model.texts, [key]: text } }),
    TextFailed: ($, { key, message }) => $.evolve({ failures: { ...$.model.failures, [key]: message } }),
    Retried: ($, { key }) => $.evolve({ failures: Record.remove($.model.failures, key) }),
    // The version stays open while its restore becomes the newest row, so the person sees what they put back.
    RestorePressed: ($, { change, field }) =>
      $.props.busy ? $ : $.evolve({ open: [...$.model.open.filter(each => each !== change), change] }).emit(HistoryEvents.RestoreAsked({ change, field })),
    Focused: $ => $,
  },
  subscriptions: ({ model, props }) =>
    wantedOf(props, model).map(({ change, field }) => Subscription.make(`text-${change}-${field}`, [props.item.id, change, field] as const, readText)),
  view: (h, model) => {
    const props = h.props
    const history: History = { h, props, model }
    const versions = versionsOf(props).length
    const reader = props.layout === 'reader'
    const read = readOf(props, model)
    const reading = String(reader && read !== undefined && model.open.includes(read.id))
    return h.section
      .attr('id', 'backlog-history')
      .attr('data-layout', props.layout)
      .attr('aria-label', 'History')
      .class(styles.root)
      .children(
        h.div.class(styles.head).children(
          h.button
            .ref(BackButton)
            .attr('type', 'button')
            .attr('id', 'backlog-history-back')
            .attr('aria-label', 'Back to the history')
            .attr('data-shown', reading)
            .class(classes(styles.icon, styles.back))
            .on('click', () => HistoryMessage.Left())
            .children(h.span.class(iconMasks.arrowLeft).attr('aria-hidden', 'true').children()),
          h.span
            .class(styles.headMark)
            .attr('data-reading', reading)
            .attr('aria-hidden', 'true')
            .children(h.span.class(classes(iconMasks.history, styles.mark)).children()),
          h.h4.class(styles.title).children('History'),
          // The item as it is now is a version too: twelve changes are thirteen versions.
          h.span.class(styles.count).children(versions === 0 ? '1 version' : `${String(versions + 1)} versions`),
          h.span.class(styles.spacer).children(),
          ...(versions === 0
            ? []
            : [
                h.button
                  .attr('type', 'button')
                  .attr('id', 'backlog-history-layout')
                  .attr('aria-label', reader ? 'Open versions in place' : 'Show versions beside the list')
                  .class(styles.icon)
                  .on('click', () => HistoryMessage.LayoutPressed())
                  .children(
                    h.span
                      .class(reader ? iconMasks.list : iconMasks.splitRight)
                      .attr('aria-hidden', 'true')
                      .children(),
                  ),
              ]),
        ),
        ...(versions === 0
          ? [...rowList(history), h.p.key('only').attr('id', 'backlog-versions-empty').class(styles.only).children('This is the only version.')]
          : reader && read !== undefined
            ? [
                h.div
                  .key('reader')
                  .class(styles.split)
                  .children(
                    h.div
                      .attr('data-reading', reading)
                      .class(styles.list)
                      .children(...rowList(history)),
                    h.div.attr('id', 'backlog-history-reader').attr('data-reading', reading).class(styles.preview).children(versionBody(history, read)),
                  ),
              ]
            : [h.div.key('inline').children(...rowList(history))]),
      )
  },
})
