import { Command, Component, UiSchema, type View } from '@effect/ui'
import { Html, HtmlCommand, HtmlSubscription } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { KernelClient } from '@notrecode/web-plugin/client'
import { classes, phoneTargets } from '@notrecode/web-plugin/design'
import { describeError } from '@notrecode/web-plugin/errors'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { Effect, Option, Schema } from 'effect'
import { inspectHide, ItemProvenance, uiProvenance } from '../contracts.ts'
import { SlotNode, type SlotTree, SlotTrees } from '../slot-tree.ts'
import { PageSlots, Rect } from './page-slots.ts'

/**
 * The Inspect panel: a tab of the right dock, so the page moves aside for it as it does for the browser's docked
 * DevTools (Chrome Elements, Figma's Dev Mode panel). The picker (`./inspector.ts`) opens it on the item picked
 * (`regionId`, `itemId`, `nth` params); it draws breadcrumbs up the slot tree (Firefox), the page's slot tree with
 * arrow-key navigation (the markup view), then grouped sections (Figma): Plugin, Contribution, Data, Settings layer,
 * Actions. The regions only the shell fills (its drawer, scrim, notices) stay out of the tree until "Show shell regions".
 *
 * It only reads `ui.provenance` and acts through operations and page commands: `inspect.hide` (with Undo),
 * `plugins.disable` (Settings › Plugins: its impact dialog, notice and Undo), `settings.section` and `page.inspect.mode`.
 */

/** `operations.explain`'s answer, only the steps the panel lists. */
const Explained = Schema.Struct({ steps: Schema.Array(Schema.Struct({ contribution: Schema.String, plugin: Schema.String, phase: Schema.String })) })
const decodeExplained = Schema.decodeUnknownOption(Explained)

const Pinned = Schema.Struct({
  tree: Schema.Array(SlotNode),
  selected: Schema.Number,
  rect: Schema.NullOr(Rect),
  /** `null` while loading, and for a shell item no plugin contributed (`core:*`). */
  item: Schema.NullOr(ItemProvenance),
  loading: Schema.Boolean,
  error: Schema.String,
  /** The plan of `ui.contributions` once Explain was pressed: one line per step. */
  plan: Schema.NullOr(Schema.Array(Schema.String)),
  busy: Schema.Boolean,
  /** The item just hidden from here, so the panel offers Undo. */
  hidden: Schema.NullOr(Schema.Struct({ regionId: Schema.String, itemId: Schema.String })),
  /** The item is not drawn now (a phone shows this tab in its place): its provenance still reads, its tree does not. */
  offPage: Schema.Boolean,
})
type Pinned = typeof Pinned.Type

const Model = Schema.Struct({
  outlines: Schema.Boolean,
  owners: Schema.Record(Schema.String, Schema.String),
  /** The regions only the shell fills are listed too. */
  shell: Schema.Boolean,
  /** `null` until the page is read, or when the panel names no item (opened from the palette). */
  pinned: Schema.NullOr(Pinned),
  state: Schema.Literals(['reading', 'empty', 'pinned']),
})
type Model = typeof Model.Type

const PanelMessage = UiSchema.TaggedEnum({
  ModeRead: { outlines: Schema.Boolean },
  OwnersRead: { owners: Schema.Record(Schema.String, Schema.String) },
  Read: { tree: Schema.Array(SlotNode), selected: Schema.Number, rect: Schema.NullOr(Rect), offPage: Schema.Boolean },
  Unread: {},
  Selected: { id: Schema.Number },
  Moved: { key: Schema.String },
  Measured: { id: Schema.Number, rect: Schema.NullOr(Rect) },
  Focused: {},
  ToggledShell: {},
  PressedPicker: {},
  Loaded: { id: Schema.Number, item: Schema.NullOr(ItemProvenance) },
  Failed: { message: Schema.String },
  PressedExplain: {},
  Planned: { lines: Schema.Array(Schema.String) },
  PressedHide: {},
  Hid: { regionId: Schema.String, itemId: Schema.String },
  PressedUndoHide: {},
  Shown: {},
  PressedDisable: {},
  PressedSettings: {},
})
type PanelMessage = typeof PanelMessage.Type

const failed = (error: unknown) => Effect.succeed(PanelMessage.Failed({ message: describeError(error) }))

const nextFrame = Effect.promise(() => new Promise<number>(resolve => requestAnimationFrame(resolve)))

/** The item the panel's params name, read once the dock has made room for the panel. */
class ReadPage extends Command.Service<ReadPage>()('inspect-panel/Read', { args: {}, success: PanelMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const params = yield* IslandParams

      return () =>
        nextFrame.pipe(
          Effect.map(() => {
            const regionId = params['regionId'] ?? ''
            const itemId = params['itemId'] ?? ''
            if (regionId === '' || itemId === '') return PanelMessage.Unread()
            const all = PageSlots.wrappers()
            const tree = PageSlots.readTree(all)
            const node = PageSlots.findTarget(tree, { regionId, itemId, nth: Number(params['nth'] ?? 0) || 0 })
            const wrapper = node === undefined ? undefined : all[node.id]
            return node === undefined || wrapper === undefined
              ? PanelMessage.Read({ tree: [{ id: -1, regionId, itemId, parent: null }], selected: -1, rect: null, offPage: true })
              : PanelMessage.Read({ tree, selected: node.id, rect: PageSlots.boxOf(wrapper), offPage: false })
          }),
        )
    }),
  )
}

/** One item's provenance; a shell item (`core:*`) has none, so the panel says so instead of asking. */
class LoadProvenance extends Command.Service<LoadProvenance>()('inspect-panel/Load', {
  args: { id: Schema.Number, regionId: Schema.String, itemId: Schema.String },
  success: PanelMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ id, regionId, itemId }) =>
        itemId.startsWith('core:')
          ? Effect.succeed(PanelMessage.Loaded({ id, item: null }))
          : client.invoke(uiProvenance, { regionId, itemId }).pipe(
              Effect.map(answer => PanelMessage.Loaded({ id, item: answer.items[0] ?? null })),
              Effect.catch(failed),
            )
    }),
  )
}

class LoadOwners extends Command.Service<LoadOwners>()('inspect-panel/Owners', { args: {}, success: PanelMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        PageSlots.readOwners.pipe(
          Effect.map(owners => PanelMessage.OwnersRead({ owners })),
          Effect.provideService(KernelClient, client),
        )
    }),
  )
}

/** The box of the node the tree selected, measured again after a keyboard move or a breadcrumb. */
class Measure extends Command.Service<Measure>()('inspect-panel/Measure', { args: { id: Schema.Number }, success: PanelMessage }) {
  static readonly layer = this.toLayer(
    Effect.succeed(({ id }) =>
      // After the next frame, so the tree row the selection just drew exists.
      nextFrame.pipe(
        Effect.map(() => {
          const wrapper = PageSlots.wrappers()[id]
          wrapper?.firstElementChild?.scrollIntoView({ block: 'nearest' })
          document.getElementById(`inspect-node-${id}`)?.scrollIntoView({ block: 'nearest' })
          return PanelMessage.Measured({ id, rect: wrapper === undefined ? null : PageSlots.boxOf(wrapper) })
        }),
      ),
    ),
  )
}

/** The plan of `ui.contributions`: every contribution that adds entries, in order, the item's among them. */
class ExplainPlan extends Command.Service<ExplainPlan>()('inspect-panel/Explain', { args: {}, success: PanelMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        client.invokeById('operations.explain', { operation: 'ui.contributions' }).pipe(
          Effect.map(answer => {
            const steps = decodeExplained(answer)
            return PanelMessage.Planned({ lines: steps._tag === 'Some' ? steps.value.steps.map(step => `${step.phase} ${step.contribution}`) : [] })
          }),
          Effect.catch(failed),
        )
    }),
  )
}

class HideItem extends Command.Service<HideItem>()('inspect-panel/Hide', {
  args: { regionId: Schema.String, itemId: Schema.String, hidden: Schema.Boolean },
  success: PanelMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ regionId, itemId, hidden }) =>
        client
          .invoke(inspectHide, { regionId, itemId, hidden })
          .pipe(Effect.as(hidden ? PanelMessage.Hid({ regionId, itemId }) : PanelMessage.Shown()), Effect.catch(failed))
    }),
  )
}

const modeHeard = HtmlSubscription.onCustomEvent(PageSlots.modeEvent, ({ detail }) =>
  Option.getOrUndefined(Option.map(PageSlots.decodeMode(detail), mode => PanelMessage.ModeRead({ outlines: mode.on }))),
)

const ReadMode = Command.make('inspect-panel/ReadMode', { args: {} }, () => Effect.sync(() => PanelMessage.ModeRead({ outlines: PageSlots.modeOn() })))

const PublishMode = Command.make('inspect-panel/PublishMode', { args: { on: Schema.Boolean } }, ({ on }) =>
  PageSlots.publishMode(on).pipe(Effect.as(Component.noop)),
)

const styles = {
  panel: css.class({
    boxSizing: 'border-box',
    height: '100%',
    minHeight: 0,
    display: 'flex',
    flexDirection: 'column',
    backgroundColor: 'bg-raised',
    color: 'fg',
    fontSize: 'sm',
  }),
  head: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    paddingInline: 1.5,
    paddingBlock: 0.5,
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
  }),
  toggle: css.class({ display: 'flex', alignItems: 'center', gap: 0.5, flex: 1, minWidth: 0, fontSize: 'xs', color: 'fg-muted', cursor: 'pointer' }),
  crumbs: css.class({
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 0.5,
    margin: 0,
    paddingInline: 1.5,
    paddingBlock: 1,
    listStyle: 'none',
    fontFamily: 'mono',
    fontSize: 'xs',
    color: 'fg-subtle',
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
  }),
  crumb: css.class({
    padding: 0,
    border: 0,
    background: 'none',
    color: 'inherit',
    font: 'inherit',
    cursor: 'pointer',
    borderRadius: 'sm',
    _hover: { color: 'fg' },
    '&[aria-current]': { color: 'accent-ink', fontWeight: 'semibold' },
  }),
  tree: css.class({
    flex: '0 1 auto',
    maxHeight: '38%',
    minHeight: '96px',
    margin: 0,
    paddingBlock: 0.5,
    paddingInline: 0,
    listStyle: 'none',
    overflowY: 'auto',
    fontFamily: 'mono',
    fontSize: 'xs',
    outline: 'none',
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
    '&:focus-visible [aria-selected="true"]': { outline: '1px solid', outlineColor: 'accent', outlineOffset: '-1px' },
  }),
  owner: css.class({ marginLeft: 1, color: 'fg-muted' }),
  picker: css.class({ '&[aria-pressed="true"]': { backgroundColor: 'accent-subtle', color: 'accent-ink' } }),
  regionRow: css.class({ paddingRight: 1, color: 'fg-subtle', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', paddingBlock: 0.25 }),
  itemRow: css.class({
    paddingRight: 1,
    paddingBlock: 0.25,
    cursor: 'pointer',
    whiteSpace: 'nowrap',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    _hover: { backgroundColor: 'bg-hover' },
    '&[aria-selected="true"]': { backgroundColor: 'accent-subtle', color: 'fg' },
    phone: { minHeight: '32px', display: 'flex', alignItems: 'center' },
  }),
  body: css.class({ flex: 1, minHeight: 0, overflowY: 'auto', display: 'flex', flexDirection: 'column' }),
  /** Actions stay in reach at the panel's foot however long the facts above them run. */
  footer: css.class({
    position: 'sticky',
    bottom: 0,
    marginTop: 'auto',
    backgroundColor: 'bg-raised',
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: 'border',
    borderBottomWidth: 0,
  }),
  section: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 0.5,
    paddingInline: 1.5,
    paddingBlock: 1,
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
  }),
  sectionTitle: css.class({ margin: 0, fontSize: 'xs', fontWeight: 'semibold', color: 'fg-subtle' }),
  facts: css.class({ display: 'grid', gridTemplateColumns: '88px 1fr', columnGap: 1, rowGap: 0.5, margin: 0 }),
  term: css.class({ color: 'fg-subtle', fontSize: 'xs', lineHeight: 'normal' }),
  value: css.class({ margin: 0, minWidth: 0, fontSize: 'xs', lineHeight: 'normal', overflowWrap: 'anywhere' }),
  mono: css.class({ fontFamily: 'mono' }),
  muted: css.class({ color: 'fg-muted' }),
  plan: css.class({
    margin: 0,
    padding: 0,
    listStyle: 'none',
    color: 'fg-subtle',
    fontFamily: 'mono',
    fontSize: 'xs',
    '& [data-current]': { color: 'accent-ink', fontWeight: 'semibold' },
  }),
  mark: css.class({ color: 'accent-ink', fontWeight: 'semibold' }),
  actions: css.class({ display: 'flex', flexWrap: 'wrap', gap: 0.5 }),
  link: css.class({
    padding: 0,
    border: 0,
    background: 'none',
    color: 'accent-ink',
    font: 'inherit',
    fontSize: 'xs',
    cursor: 'pointer',
    _hover: { textDecoration: 'underline' },
  }),
  notice: css.class({ display: 'flex', alignItems: 'center', gap: 1, margin: 0, fontSize: 'xs', color: 'fg-muted' }),
  empty: css.class({ margin: 0, paddingInline: 1.5, paddingBlock: 1, color: 'fg-muted', fontSize: 'xs' }),
}

const layerWord = (layer: string | null) => (layer === null ? 'unknown' : layer)

/**
 * The plan's lines worth reading: the implementation first, then the item's own step with one step on each side,
 * numbered as `operations.explain` orders them; a gap reads `…`.
 */
const planWindow = (lines: ReadonlyArray<string>, contribution: string | null) => {
  const current = contribution === null ? -1 : lines.findIndex(line => line.endsWith(` ${contribution}`))
  const shown = new Set([0, current - 1, current, current + 1].filter(index => index >= 0 && index < lines.length))
  return [...shown]
    .toSorted((left, right) => left - right)
    .flatMap((index, position, all) => [
      ...(position > 0 && index - (all[position - 1] ?? index) > 1 ? [{ text: '…', current: false }] : []),
      { text: `${index + 1}/${lines.length} ${lines[index] ?? ''}`, current: index === current },
    ])
}

const TreeRef = Html.ref('InspectTree', 'ul')

type H = Html.H<PanelMessage>

const fact = (h: H, term: string, ...value: ReadonlyArray<View.Content<PanelMessage>>) => [
  h.dt.class(styles.term).children(term),
  h.dd.class(styles.value).children(...value),
]

const section = (h: H, name: string, ...content: ReadonlyArray<View.Content<PanelMessage> | null>) =>
  h.section
    .class(name === 'Actions' ? classes(styles.section, styles.footer) : styles.section)
    .attr('data-inspect-section', name.toLowerCase().replaceAll(' ', '-'))
    .attr('aria-label', name)
    .children(h.h3.class(styles.sectionTitle).children(name), ...content)

const details = (h: H, pinned: Pinned, node: SlotNode) => {
  const item = pinned.item
  // A panel body is closed like any tab, never hidden from a region.
  const panelBody = node.regionId === PageSlots.dockRegion
  const button = (options: { readonly action: string; readonly label: string; readonly message: PanelMessage; readonly danger?: boolean }) =>
    h.button
      .attr('type', 'button')
      .class(options.danger === true ? buttonClasses.danger : buttonClasses.secondarySm)
      .attr('data-inspect-action', options.action)
      .attr('disabled', pinned.busy || pinned.loading ? '' : undefined)
      .on('click', options.message)
      .children(options.label)
  const actions = section(
    h,
    'Actions',
    pinned.hidden === null
      ? null
      : h.p
          .class(styles.notice)
          .attr('role', 'status')
          .attr('data-part', 'inspect-hidden')
          .children(
            `Hid ${pinned.hidden.itemId}`,
            h.button
              .attr('type', 'button')
              .class(styles.link)
              .attr('data-inspect-action', 'undo-hide')
              .on('click', PanelMessage.PressedUndoHide())
              .children('Undo'),
          ),
    h.div
      .class(styles.actions)
      .children(
        !panelBody && button({ action: 'hide', label: 'Hide item', message: PanelMessage.PressedHide() }),
        item !== null && button({ action: 'disable', label: 'Disable plugin…', message: PanelMessage.PressedDisable(), danger: true }),
        item !== null && button({ action: 'settings', label: 'Plugin settings', message: PanelMessage.PressedSettings() }),
      ),
  )
  if (pinned.loading) return [h.p.class(styles.empty).children('Reading…')]
  if (item === null)
    return [
      section(h, 'Plugin', h.dl.class(styles.facts).children(...fact(h, 'Owner', h.span.class(styles.muted).children('the shell draws this itself')))),
      panelBody
        ? null
        : section(h, 'Settings layer', h.dl.class(styles.facts).children(...fact(h, 'Layout', h.span.class(styles.mono).children('web.regions')))),
      pinned.error === '' ? null : h.p.class(styles.empty).attr('role', 'alert').children(pinned.error),
      actions,
    ]
  return [
    section(
      h,
      'Plugin',
      h.dl
        .class(styles.facts)
        .children(
          ...fact(h, 'Name', h.span.class(styles.mark).attr('data-inspect-plugin', item.plugin.id).children(item.plugin.id)),
          ...fact(
            h,
            'Version',
            h.span.class(styles.mono).children(`${item.plugin.version ?? '?'}${item.plugin.hash === null ? '' : ` · ${item.plugin.hash.slice(0, 8)}`}`),
          ),
          ...fact(h, 'State', h.span.attr('data-inspect-state', item.plugin.on ? 'on' : 'off').children(item.plugin.on ? 'on' : 'off')),
        ),
    ),
    section(
      h,
      'Contribution',
      h.dl
        .class(styles.facts)
        .children(
          ...fact(h, 'Slot', h.span.class(styles.mono).children(`${node.regionId} › ${node.itemId}`)),
          ...fact(h, 'Placed by', h.span.class(styles.mono).children(`${item.producedBy.operation} ← ${item.producedBy.contribution ?? '?'}`)),
          ...fact(h, 'Rank', h.span.class(styles.mono).children(item.rank === null ? '—' : String(item.rank))),
        ),
      pinned.plan === null
        ? h.div.children(
            h.button
              .attr('type', 'button')
              .class(styles.link)
              .attr('data-inspect-action', 'explain')
              .on('click', PanelMessage.PressedExplain())
              .children('Explain the plan'),
          )
        : h.ol
            .class(styles.plan)
            .attr('data-part', 'inspect-plan')
            .attr('aria-label', 'The plan of ui.contributions')
            .children(
              ...planWindow(pinned.plan, item.producedBy.contribution).map(row => h.li.attr('data-current', row.current ? '' : undefined).children(row.text)),
            ),
    ),
    section(h, 'Data', h.dl.class(styles.facts).children(...fact(h, 'Loads', h.span.class(styles.mono).children(item.loads)))),
    section(
      h,
      'Settings layer',
      h.dl
        .class(styles.facts)
        .children(
          ...fact(h, `${item.plugin.id}.enabled`, h.span.attr('data-inspect-layer', 'enabled').children(layerWord(item.plugin.enabledBy))),
          ...(panelBody
            ? []
            : fact(
                h,
                'web.regions',
                h.span.children(
                  `${layerWord(item.layout.layer)} · ${item.layout.hidden ? 'hidden' : item.layout.first ? 'drawn first' : 'contribution order'}`,
                ),
              )),
        ),
    ),
    pinned.error === '' ? null : h.p.class(styles.empty).attr('role', 'alert').children(pinned.error),
    actions,
  ]
}

/** The tree the panel draws and walks: without the shell-only regions unless the person asked for them. */
const shownTree = (model: Model, pinned: Pinned): SlotTree =>
  model.shell ? pinned.tree : SlotTrees.withoutShell({ tree: pinned.tree, selected: pinned.selected })

const treeView = (h: H, model: Model, pinned: Pinned) => {
  const tree = shownTree(model, pinned)
  const crumbs = SlotTrees.ancestry({ tree, id: pinned.selected })
  const rows = SlotTrees.rows({ tree, selected: pinned.selected })
  return [
    h.nav.attr('aria-label', 'Slot path').children(
      h.ol
        .class(styles.crumbs)
        .attr('data-part', 'inspect-crumbs')
        .children(
          ...crumbs.flatMap((crumb, index) => [
            index === 0 ? null : h.li.attr('aria-hidden', 'true').children('›'),
            h.li.children(
              h.button
                .attr('type', 'button')
                .class(styles.crumb)
                .attr('aria-current', crumb.id === pinned.selected ? 'location' : undefined)
                .attr('data-tip', `${crumb.regionId} › ${crumb.itemId}`)
                .on('click', PanelMessage.Selected({ id: crumb.id }))
                .children(crumb.itemId),
            ),
          ]),
        ),
    ),
    h.ul
      .ref(TreeRef)
      .class(styles.tree)
      .attr('role', 'tree')
      .attr('aria-label', 'Page slots')
      .attr('tabindex', '0')
      .attr('data-part', 'inspect-tree')
      .attr('aria-activedescendant', `inspect-node-${pinned.selected}`)
      .on(
        'keydown',
        ({ key, editable }) =>
          !editable && ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(key) ? PanelMessage.Moved({ key }) : undefined,
        { preventDefault: true },
      )
      .children(
        ...rows.map(row =>
          row._tag === 'Region'
            ? h.li
                .class(styles.regionRow)
                .attr('role', 'presentation')
                .attr('data-inspect-region', row.regionId)
                .style({ paddingInlineStart: `${8 + row.depth * 12}px` })
                .children(row.regionId)
            : h.li
                .key(String(row.node.id))
                .class(styles.itemRow)
                .attr('role', 'treeitem')
                .attr('id', `inspect-node-${row.node.id}`)
                .attr('data-inspect-node', row.node.itemId)
                .attr('aria-selected', row.node.id === pinned.selected ? 'true' : 'false')
                .attr('aria-expanded', tree.some(child => child.parent === row.node.id) ? (row.expanded ? 'true' : 'false') : undefined)
                .style({ paddingInlineStart: `${20 + row.depth * 12}px` })
                .on('click', PanelMessage.Selected({ id: row.node.id }))
                .children(row.node.itemId, h.span.class(styles.owner).children(PageSlots.ownerOf(model.owners, row.node))),
        ),
      ),
  ]
}

const emptyText = {
  reading: 'Reading the page…',
  empty: 'Pick an item: press the picker, or Alt+click anything on the page.',
  pinned: '',
}

const Def = Html.component({ name: 'InspectPanel', model: Model, message: PanelMessage, events: IslandEvents })

/** One node of the pinned tree selected: the panel state, and the commands that measure its box and read its provenance. */
const selection = (pinned: Pinned, id: number) => {
  const node = pinned.tree.find(candidate => candidate.id === id)
  if (node === undefined || id === pinned.selected) return undefined
  return {
    pinned: { ...pinned, selected: id, item: null, loading: true, error: '', plan: null, busy: false },
    commands: [Measure.make({ id }), LoadProvenance.make({ id, regionId: node.regionId, itemId: node.itemId })] as const,
  }
}

export const InspectPanelNoDeps = Def.make({
  init: $ => $.set({ outlines: false, owners: {}, shell: false, pinned: null, state: 'reading' }).run(ReadPage.make(), LoadOwners.make(), ReadMode.make()),
  subscriptions: () => [modeHeard],
  update: {
    ModeRead: ($, { outlines }) => $.evolve({ outlines }),
    OwnersRead: ($, { owners }) => $.evolve({ owners }),
    Read: ($, { tree, selected, rect, offPage }) => {
      const node = tree.find(candidate => candidate.id === selected)
      if (node === undefined) return $.evolve({ state: 'empty' })
      const pinned: Pinned = { tree, selected, rect, item: null, loading: true, error: '', plan: null, busy: false, hidden: null, offPage }
      return $.evolve({ pinned, state: 'pinned' }).run(
        LoadProvenance.make({ id: selected, regionId: node.regionId, itemId: node.itemId }),
        HtmlCommand.focus(TreeRef, () => PanelMessage.Focused()),
      )
    },
    Unread: $ => $.evolve({ state: 'empty', pinned: null }),
    Selected: ($, { id }) => {
      const next = $.model.pinned === null ? undefined : selection($.model.pinned, id)
      return next === undefined ? $ : $.evolve({ pinned: next.pinned }).run(...next.commands)
    },
    Moved: ($, { key }) => {
      const pinned = $.model.pinned
      if (pinned === null) return $
      const next = selection(pinned, SlotTrees.move({ tree: shownTree($.model, pinned), selected: pinned.selected, key }))
      return next === undefined ? $ : $.evolve({ pinned: next.pinned }).run(...next.commands)
    },
    Measured: ($, { id, rect }) => ($.model.pinned === null || $.model.pinned.selected !== id ? $ : $.evolve({ pinned: { ...$.model.pinned, rect } })),
    Focused: $ => $,
    ToggledShell: $ => $.evolve({ shell: !$.model.shell }),
    PressedPicker: $ => $.evolve({ outlines: !$.model.outlines }).run(PublishMode.make({ on: !$.model.outlines })),
    Loaded: ($, { id, item }) => {
      const pinned = $.model.pinned
      return pinned === null || pinned.selected !== id ? $ : $.evolve({ pinned: { ...pinned, item, loading: false } })
    },
    Failed: ($, { message }) => {
      const pinned = $.model.pinned
      return pinned === null ? $ : $.evolve({ pinned: { ...pinned, loading: false, busy: false, error: message } })
    },
    PressedExplain: $ => ($.model.pinned === null ? $ : $.run(ExplainPlan.make())),
    Planned: ($, { lines }) => ($.model.pinned === null ? $ : $.evolve({ pinned: { ...$.model.pinned, plan: lines } })),
    PressedHide: $ => {
      const pinned = $.model.pinned
      const node = pinned?.tree.find(candidate => candidate.id === pinned.selected)
      if (pinned === null || node === undefined || pinned.busy) return $
      return $.evolve({ pinned: { ...pinned, busy: true, error: '' } }).run(HideItem.make({ regionId: node.regionId, itemId: node.itemId, hidden: true }))
    },
    Hid: ($, hidden) => {
      const pinned = $.model.pinned
      if (pinned === null) return $
      return $.evolve({ pinned: { ...pinned, busy: false, hidden, rect: null } }).run(LoadProvenance.make({ id: pinned.selected, ...hidden }))
    },
    PressedUndoHide: $ => {
      const pinned = $.model.pinned
      if (pinned === null || pinned.hidden === null || pinned.busy) return $
      return $.evolve({ pinned: { ...pinned, busy: true } }).run(HideItem.make({ ...pinned.hidden, hidden: false }))
    },
    Shown: $ => {
      const pinned = $.model.pinned
      const node = pinned?.tree.find(candidate => candidate.id === pinned.selected)
      if (pinned === null || node === undefined) return $
      return $.evolve({ pinned: { ...pinned, busy: false, hidden: null } }).run(
        Measure.make({ id: pinned.selected }),
        LoadProvenance.make({ id: pinned.selected, regionId: node.regionId, itemId: node.itemId }),
      )
    },
    PressedDisable: $ => {
      const item = $.model.pinned?.item
      if (item === null || item === undefined) return $
      return $.emit(IslandEvents.RunCommand({ command: 'plugins.disable', input: { id: item.plugin.id } }))
    },
    PressedSettings: $ => {
      const item = $.model.pinned?.item
      if (item === null || item === undefined) return $
      return $.emit(IslandEvents.RunCommand({ command: 'settings.section', input: { section: `plugin:${item.plugin.id}` } }))
    },
  },
  view: (h, model) => {
    const pinned = model.pinned
    const node = pinned?.tree.find(candidate => candidate.id === pinned.selected)
    return h.section
      .class(classes(styles.panel, phoneTargets))
      .attr('data-part', PageSlots.panelPart)
      .attr('aria-label', 'Inspect')
      .attr('data-inspect-item', node?.itemId)
      .children(
        h.div.class(styles.head).children(
          h.label.class(styles.toggle).children(
            h.input
              .attr('type', 'checkbox')
              .attr('data-inspect-action', 'shell')
              .attr('checked', model.shell ? '' : undefined)
              .on('change', PanelMessage.ToggledShell()),
            'Show shell regions',
          ),
          h.button
            .attr('type', 'button')
            .class(classes(buttonClasses.iconSm, styles.picker))
            .attr('aria-label', model.outlines ? 'Stop picking' : 'Pick an item')
            .attr('aria-pressed', model.outlines ? 'true' : 'false')
            .attr('data-tip', model.outlines ? 'Stop picking' : 'Pick an item')
            .attr('data-inspect-action', 'picker')
            .on('click', PanelMessage.PressedPicker())
            .children(h.span.class(iconMasks.search).attr('aria-hidden', 'true')),
        ),
        pinned === null || node === undefined
          ? h.p.class(styles.empty).attr('role', 'status').children(emptyText[model.state])
          : [
              ...(pinned.offPage
                ? [h.p.class(styles.empty).attr('role', 'status').attr('data-part', 'inspect-off-page').children('Not on screen now.')]
                : treeView(h, model, pinned)),
              h.div.class(styles.body).children(...details(h, pinned, node)),
              pinned.rect === null
                ? null
                : h.div
                    .class(classes(PageSlots.boxStyles.box, PageSlots.boxStyles.pinnedBox))
                    .attr('data-part', 'inspect-selected')
                    .style(PageSlots.boxStyle(pinned.rect)),
            ],
      )
  },
})

export const InspectPanel = InspectPanelNoDeps.pipe(
  Component.provide([ReadPage.layer, LoadProvenance.layer, LoadOwners.layer, Measure.layer, ExplainPlan.layer, HideItem.layer], { local: true }),
)

export default { component: InspectPanel, events: IslandEvents } satisfies IslandModule
