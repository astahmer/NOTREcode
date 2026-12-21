import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Button } from '@effect/ui-kit'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { KernelClient } from '@notrecode/web-plugin/client'
import { classes, inlineError, phoneTargets, settingsNote } from '@notrecode/web-plugin/design'
import { describeError } from '@notrecode/web-plugin/errors'
import { PanelParts, panelClasses } from '@notrecode/web-plugin/panel'
import { PanelUrl } from '@notrecode/web-plugin/url-state'
import { Clock, Effect, Schema, Stream } from 'effect'

/**
 * Settings › History, the config plugin's `SettingsSection`: every remembered settings change newest first, grouped by
 * day (VS Code's Timeline and Settings Sync activity), each with its key, the layer it wrote (and the profile), the value
 * before and after, who made it and how, and Revert — a new change that puts the old value back, so the history keeps
 * both (Figma's and Google Docs' "restore this version"). Filters by key and layer live in the URL. It reads and writes
 * through `config.history` and `config.revert` by id, with the fields it reads decoded here.
 */

const layers = ['installation', 'profile', 'project', 'thread'] as const
const Layer = Schema.Literals(layers)
type Layer = typeof Layer.Type

/** One change as `config.history` answers it: the fields this view reads. */
export const ChangeRow = Schema.Struct({
  id: Schema.String,
  key: Schema.String,
  scope: Layer,
  profile: Schema.optionalKey(Schema.String),
  before: Schema.optionalKey(Schema.Json),
  after: Schema.optionalKey(Schema.Json),
  at: Schema.Number,
  by: Schema.Struct({ kind: Schema.String, id: Schema.String }),
  via: Schema.Literals(['set', 'unset', 'revert', 'undo', 'import', 'write']),
  revertOf: Schema.optionalKey(Schema.String),
  revertedBy: Schema.NullOr(Schema.String),
  revertable: Schema.Boolean,
  current: Schema.optionalKey(Schema.Json),
})
export type ChangeRow = typeof ChangeRow.Type

const RevertAnswer = Schema.Struct({ hint: Schema.String })
/** What `config.history` is asked: only the filters a person set. */
type HistoryQuery = { key?: string; scope?: Layer; readonly limit: number }

const decodeChanges = Schema.decodeUnknownEffect(Schema.Array(ChangeRow))
const decodeRevert = Schema.decodeUnknownEffect(RevertAnswer)

/** The History panel's own URL state (`p.history.key`, `p.history.layer`): the filter a link carries. */
export const historyUrl = PanelUrl.make({ plugin: 'history', fields: { key: Schema.String, layer: Schema.String }, defaults: { key: '', layer: '' } })

const layerOf = (value: string): Layer | null => layers.find(layer => layer === value) ?? null

export const HistoryMessage = UiSchema.TaggedEnum({
  Loaded: { changes: Schema.Array(ChangeRow), now: Schema.Number },
  Reverted: { hint: Schema.String },
  Failed: { message: Schema.String },
  /** The page opened, or Back / Forward moved the address bar: these are the filters it names now. */
  ReadUrl: { key: Schema.String, layer: Schema.String },
  TypedKey: { value: Schema.String },
  ChoseLayer: { layer: Schema.NullOr(Layer) },
  ClickedRevert: { id: Schema.String },
  ClickedClearFilters: {},
})

/** `config.history`: the changes matching the filters, newest first, and the moment they were read (for "Today"). */
export class LoadHistory extends Command.Service<LoadHistory>()('config-history/Load', {
  args: { key: Schema.String, layer: Schema.NullOr(Layer) },
  success: HistoryMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ key, layer }: { readonly key: string; readonly layer: Layer | null }) => {
        const input: HistoryQuery = { limit: 200 }
        if (key.trim() !== '') input.key = key.trim()
        if (layer !== null) input.scope = layer
        return client.invokeById('config.history', input).pipe(
          Effect.flatMap(decodeChanges),
          Effect.flatMap(changes => Effect.map(Clock.currentTimeMillis, now => HistoryMessage.Loaded({ changes, now }))),
          Effect.catch(error => Effect.succeed(HistoryMessage.Failed({ message: describeError(error) }))),
        )
      }
    }),
  )
}

/** `config.revert`: the old value back, as a new change; a value changed again since is refused with how to set it. */
export class Revert extends Command.Service<Revert>()('config-history/Revert', {
  args: { id: Schema.String },
  success: HistoryMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ id }: { readonly id: string }) =>
        client.invokeById('config.revert', { id }).pipe(
          Effect.flatMap(decodeRevert),
          Effect.map(answer => HistoryMessage.Reverted({ hint: answer.hint })),
          Effect.catch(error => Effect.succeed(HistoryMessage.Failed({ message: describeError(error) }))),
        )
    }),
  )
}

const HistoryModel = Schema.Struct({
  changes: Schema.Array(ChangeRow),
  now: Schema.Number,
  key: Schema.String,
  layer: Schema.NullOr(Layer),
  loaded: Schema.Boolean,
  notice: Schema.String,
  error: Schema.String,
  busy: Schema.Boolean,
})
type HistoryModel = typeof HistoryModel.Type

const HistoryDef = Html.component({ name: 'ConfigHistory', model: HistoryModel, message: HistoryMessage, events: IslandEvents })

const styles = {
  panel: css.class({ display: 'flex', flexDirection: 'column', gap: 2, paddingTop: 1 }),
  filters: css.class({ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 1 }),
  keyField: css.class({
    boxSizing: 'border-box',
    flex: '1 1 180px',
    minWidth: 0,
    minHeight: '32px',
    paddingBlock: 0.5,
    paddingInline: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg-raised',
    color: 'fg',
    font: 'inherit',
    fontSize: 'md',
    _focusVisible: { borderColor: 'accent' },
    phone: { minHeight: '44px' },
  }),
  /** One row of layer choices; a phone scrolls it sideways rather than wrapping a lone chip onto a second line. */
  choices: css.class({ display: 'flex', flexWrap: 'nowrap', gap: 0.5, overflowX: 'auto', maxWidth: '100%' }),
  /** The action column: one width for Revert, Reverted and Now, so they line up row after row. */
  action: css.class({ minWidth: '96px', display: 'flex', justifyContent: 'flex-end' }),
  /** The picked layer: tinted like a selected sidebar row, never the page's heaviest fill. */
  picked: css.class({ '&[aria-pressed="true"]': { backgroundColor: 'accent-subtle', borderColor: 'accent', color: 'accent-ink' } }),
  day: css.class({
    margin: 0,
    paddingInline: 0.5,
    color: 'fg-muted',
    fontSize: 'xs',
    fontWeight: 'medium',
  }),
  list: css.class({ margin: 0, padding: 0, listStyle: 'none', borderWidth: '1px', borderStyle: 'solid', borderColor: 'border', borderRadius: 'lg' }),
  row: css.class({
    display: 'grid',
    gridTemplateColumns: '1fr auto',
    alignItems: 'center',
    columnGap: 1.5,
    rowGap: 0.5,
    paddingBlock: 0.75,
    paddingInline: 1.5,
    '& + &': { borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' },
  }),
  main: css.class({ display: 'flex', flexDirection: 'column', gap: 0.5, minWidth: 0 }),
  empty: css.class({ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 1 }),
  /** The key and its verb take the whole row width, above the values and the action column. */
  keyLine: css.class({ gridColumn: '1 / -1', display: 'flex', alignItems: 'baseline', flexWrap: 'wrap', columnGap: 1 }),
  verb: css.class({ color: 'fg-muted', fontSize: 'xs' }),
  /** The key has its own line, whole: the layer sits on the values line below, so nothing cuts the key. */
  key: css.class({ fontFamily: 'mono', fontSize: 'sm', fontWeight: 'medium', overflowWrap: 'anywhere' }),
  segment: css.class({ whiteSpace: 'nowrap' }),
  /** The layer, as quiet text after the values: the filter chips already say it when one layer is picked. */
  layer: css.class({ flex: 'none', fontFamily: 'sans', fontSize: 'xs', color: 'fg-muted' }),
  /** Before → after and the layer on one line: a long value is cut with an ellipsis (its whole text in the tooltip). */
  values: css.class({ display: 'flex', alignItems: 'baseline', gap: 0.75, minWidth: 0, fontFamily: 'mono', fontSize: 'sm' }),
  cut: css.class({ minWidth: 0, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }),
  before: css.class({
    paddingInline: 0.5,
    borderRadius: 'xs',
    backgroundColor: 'danger-subtle',
    textDecoration: 'line-through',
    textDecorationColor: 'fg-muted',
  }),
  after: css.class({ paddingInline: 0.5, borderRadius: 'xs', backgroundColor: 'success-subtle' }),
  unset: css.class({ flex: 'none', color: 'fg-muted', fontStyle: 'italic', fontFamily: 'sans', whiteSpace: 'nowrap' }),
  arrow: css.class({ color: 'fg-muted' }),
  facts: css.class({
    color: 'fg-muted',
    fontSize: 'sm',
    fontVariantNumeric: 'tabular-nums',
    whiteSpace: 'nowrap',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
  }),
  state: css.class({ color: 'fg', fontSize: 'sm', whiteSpace: 'nowrap' }),
}

/** `14:02:09` in UTC (seconds, so two changes in one minute still read in order): a change's moment inside its day group, the same in every reader's browser. */
const clock = (at: number): string => new Date(at).toISOString().slice(11, 19)

const dayOf = (at: number): string => new Date(at).toISOString().slice(0, 10)

/** The day group's label: Today and Yesterday against the moment the list was read, the date otherwise. */
const dayLabel = (day: string, now: number): string => (day === dayOf(now) ? 'Today' : day === dayOf(now - 86_400_000) ? 'Yesterday' : day)

const shown = (value: Schema.Json): string => (typeof value === 'string' ? value : JSON.stringify(value))

/** Who made a change, in a reader's words: a person by name, an agent or another caller by kind and id, an import as such. */
/** Who kind of caller made it: a person, an agent, or an import. */
const actorOf = (change: ChangeRow): string => (change.via === 'import' ? 'import' : change.by.kind === 'human' ? 'person' : change.by.kind)

/**
 * Who made a change, short enough for one line beside its time: the caller's kind and name (person, agent), or an
 * import as such.
 */
const whoText = (change: ChangeRow): string => (change.via === 'import' ? 'import' : `${actorOf(change)} ${change.by.id}`)

/** How a change was made, said after its key when it is not a plain set. */
const verbOf = (change: ChangeRow): string =>
  ({ set: '', unset: 'unset', revert: 'reverted', undo: 'undone', write: 'written', import: 'imported' })[change.via]

const valueView = HistoryDef.fragment((h, value: Schema.Json | undefined, side: 'before' | 'after') =>
  value === undefined
    ? h.span.class(styles.unset).attr('data-value', side).children('not set')
    : h.span
        .class(classes(side === 'before' ? styles.before : styles.after, styles.cut))
        .attr('data-value', side)
        .attr('data-tip', shown(value))
        // A cut value opens its tooltip on focus: Tab or a tap reads the whole of it.
        .attr('tabindex', '0')
        .attr('aria-label', `${side}: ${shown(value)}`)
        .children(shown(value)),
)

const rowView = HistoryDef.fragment((h, model: HistoryModel, change: ChangeRow) => {
  const revertedAt = change.revertedBy === null ? undefined : model.changes.find(each => each.id === change.revertedBy)?.at
  const action =
    change.revertedBy !== null
      ? h.span
          .class(styles.state)
          .attr('data-change-state', 'reverted')
          .children(revertedAt === undefined ? 'Reverted' : `Reverted ${clock(revertedAt)}`)
      : !change.revertable
        ? h.span
            .class(styles.state)
            .attr('data-change-state', 'moved')
            .children(change.current === undefined ? 'Changed since' : `Now ${shown(change.current)}`)
        : Button(h, { props: { type: 'button', disabled: model.busy }, onPress: HistoryMessage.ClickedRevert({ id: change.id }) })
            .attr('data-change-action', 'revert')
            .attr('data-tip', `Put back ${change.before === undefined ? 'not set' : shown(change.before)}`)
            .attr('aria-label', `Revert ${change.key} to ${change.before === undefined ? 'not set' : shown(change.before)}`)
            .class(buttonClasses.secondarySm)
            .children('Revert')
  return h.li
    .key(change.id)
    .attr('data-change', change.id)
    .attr('data-change-key', change.key)
    .class(styles.row)
    .children(
      h.div
        .class(styles.keyLine)
        .children(h.span.class(styles.key).children(change.key), verbOf(change) === '' ? [] : h.span.class(styles.verb).children(verbOf(change))),
      h.div.class(styles.main).children(
        h.div
          .class(styles.values)
          .attr('aria-label', `${change.key}: before and after`)
          .children(
            valueView(h, change.before, 'before'),
            h.span.attr('aria-hidden', 'true').class(styles.arrow).children('→'),
            valueView(h, change.after, 'after'),
            model.layer !== null
              ? []
              : h.span
                  .class(styles.layer)
                  .attr('data-change-layer', change.scope)
                  .children(change.profile === undefined ? change.scope : `${change.scope} ${change.profile}`),
          ),
        h.span
          .class(styles.facts)
          .attr('data-change-actor', actorOf(change))
          .children(h.span.class(styles.segment).children(clock(change.at)), ' \u00b7 ', h.span.class(styles.segment).children(whoText(change))),
      ),
      h.div.class(styles.action).children(action),
    )
})

const reload = (model: HistoryModel) => LoadHistory.make({ key: model.key, layer: model.layer })

export const ConfigHistoryNoDeps = HistoryDef.make({
  init: $ =>
    $.set({ changes: [], now: 0, key: '', layer: null, loaded: false, notice: '', error: '', busy: false }).run(
      historyUrl.load(values => HistoryMessage.ReadUrl({ key: values.key, layer: values.layer })),
    ),
  update: {
    Loaded: ($, { changes, now }) => $.evolve({ changes, now, loaded: true, busy: false, error: '' }),
    Reverted: ($, { hint }) => $.evolve({ busy: false, notice: hint, error: '' }).run(reload($.model)),
    Failed: ($, { message }) => $.evolve({ busy: false, loaded: true, error: message }),
    ReadUrl: ($, { key, layer }) => {
      const next = $.evolve({ key, layer: layerOf(layer) })
      return next.run(reload(next.model))
    },
    TypedKey: ($, { value }) => {
      const next = $.evolve({ key: value, notice: '' })
      return next.run(historyUrl.save({ key: value.trim(), layer: $.model.layer ?? '' }), reload(next.model))
    },
    ChoseLayer: ($, { layer }) => {
      const next = $.evolve({ layer, notice: '' })
      return next.run(historyUrl.save({ key: $.model.key.trim(), layer: layer ?? '' }), reload(next.model))
    },
    ClickedClearFilters: $ => {
      const next = $.evolve({ key: '', layer: null, notice: '' })
      return next.run(historyUrl.save({ key: '', layer: '' }), reload(next.model))
    },
    ClickedRevert: ($, { id }) => $.evolve({ busy: true, notice: '', error: '' }).run(Revert.make({ id })),
  },
  subscriptions: () => [
    Subscription.make('historyUrl', historyUrl.changes.pipe(Stream.map(values => HistoryMessage.ReadUrl({ key: values.key, layer: values.layer })))),
  ],
  view: (h, model) => {
    const days = model.changes.reduce<Array<{ readonly day: string; readonly changes: Array<ChangeRow> }>>((groups, change) => {
      const day = dayOf(change.at)
      const last = groups.at(-1)
      if (last !== undefined && last.day === day) last.changes.push(change)
      else groups.push({ day, changes: [change] })
      return groups
    }, [])
    const filtered = model.key.trim() !== '' || model.layer !== null
    const layerChoice = (layer: Layer | null, label: string) =>
      Button(h, { props: { type: 'button' }, onPress: HistoryMessage.ChoseLayer({ layer }) })
        .attr('aria-pressed', String(model.layer === layer))
        .attr('data-layer-choice', layer ?? 'all')
        .class(classes(buttonClasses.secondarySm, styles.picked))
        .children(label)
    return h.section
      .attr('id', 'config-history')
      .attr('data-panel-page', '')
      .attr('aria-label', 'History')
      .attr('aria-busy', String(model.busy))
      .class(classes(panelClasses.pageLane, styles.panel, phoneTargets))
      .children(
        PanelParts.header(h, { title: 'History' }),
        h.div.class(styles.filters).children(
          h.input
            .attr('id', 'config-history-key')
            .attr('type', 'search')
            .attr('aria-label', 'Filter by setting key')
            .attr('placeholder', 'Filter by setting key')
            .class(styles.keyField)
            .value(model.key)
            .on('input', ({ value }) => HistoryMessage.TypedKey({ value })),
          h.div
            .attr('role', 'group')
            .attr('aria-label', 'Layer')
            .class(styles.choices)
            .children(layerChoice(null, 'All'), ...layers.map(layer => layerChoice(layer, layer))),
        ),
        model.error === '' ? [] : h.p.attrs({ id: 'config-history-error', role: 'alert' }).class(inlineError).children(model.error),
        model.notice === '' ? [] : h.p.attr('id', 'config-history-notice').attr('role', 'status').class(settingsNote).children(`\u2713 ${model.notice}`),
        !model.loaded
          ? []
          : model.changes.length === 0
            ? h.div.class(styles.empty).children(
                h.p
                  .attr('data-history-empty', '')
                  .class(settingsNote)
                  .children(filtered ? 'No change matches these filters.' : 'No settings change yet.'),
                filtered
                  ? Button(h, { props: { type: 'button' }, onPress: HistoryMessage.ClickedClearFilters() })
                      .attr('data-action', 'clear-filters')
                      .class(buttonClasses.secondarySm)
                      .children('Clear filters')
                  : [],
              )
            : days.map(group =>
                h.div
                  .key(group.day)
                  .attr('data-history-day', group.day)
                  .class(styles.main)
                  .children(
                    h.h3.class(styles.day).children(dayLabel(group.day, model.now)),
                    h.ul.class(styles.list).children(...group.changes.map(change => rowView(h, model, change))),
                  ),
              ),
      )
  },
})

/** What the section tells the shell: nothing, an island's one event is its panels' (`effect-ui/island.ts`). */
export const ConfigHistoryEvents = IslandEvents

export const ConfigHistory = ConfigHistoryNoDeps.pipe(Component.provide([LoadHistory.layer, Revert.layer]))

export default { component: ConfigHistory, events: ConfigHistoryEvents } satisfies IslandModule
