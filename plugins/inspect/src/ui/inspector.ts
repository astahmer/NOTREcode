import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html, HtmlSubscription } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { KernelClient } from '@notrecode/web-plugin/client'
import { classes } from '@notrecode/web-plugin/design'
import { describeError } from '@notrecode/web-plugin/errors'
import { Effect, Option, Queue, Schema, Stream } from 'effect'
import { inspectHide, ItemProvenance, uiProvenance } from '../contracts.ts'
import { PageSlots, Rect, Target } from './page-slots.ts'

/**
 * Inspect ("Why is this here?"), shaped like the browser devtools' picker (plugins/inspect/README.md):
 * while inspect mode is on, the item under the pointer gets an outline and a small infobar (`plugin · slot`, as Chrome's
 * and Firefox's highlighter label the element). A click (or Alt+click with the mode off) pins it in a popover next to it
 * (r34, the lead's call: React DevTools' and Figma's quick inspect): the owning plugin, its slot, the layer that turns it
 * on, and Hide (with Undo), Disable, Settings and Open in panel for the deep view (`./inspect-panel.ts`, the tree and the
 * plan). With the Inspect panel already open, a pick retargets it instead. Escape closes the popover, then ends the mode;
 * a phone shows the popover as a bottom sheet.
 */

const Hover = Schema.Struct({ regionId: Schema.String, itemId: Schema.String, rect: Rect })

const Pin = Schema.Struct({
  target: Target,
  rect: Rect,
  item: Schema.NullOr(ItemProvenance),
  loading: Schema.Boolean,
  hidden: Schema.Boolean,
  busy: Schema.Boolean,
  error: Schema.String,
})
type Pin = typeof Pin.Type

const Model = Schema.Struct({
  outlines: Schema.Boolean,
  /** What the page-wide listener picks on right now: any click (`mode`), Alt+click (`alt`), or not listening yet. */
  picking: Schema.Literals(['none', 'alt', 'mode']),
  owners: Schema.Record(Schema.String, Schema.String),
  hover: Schema.NullOr(Hover),
  pin: Schema.NullOr(Pin),
})

export const InspectMessage = UiSchema.TaggedEnum({
  ModeRead: { outlines: Schema.Boolean },
  Listening: { picking: Schema.Literals(['alt', 'mode']) },
  OwnersRead: { owners: Schema.Record(Schema.String, Schema.String) },
  Hovered: { hover: Schema.NullOr(Hover) },
  Picked: { target: Target, rect: Rect, docked: Schema.Boolean },
  Loaded: { itemId: Schema.String, item: Schema.NullOr(ItemProvenance) },
  Failed: { message: Schema.String },
  PressedHide: {},
  PressedUndoHide: {},
  HideChanged: { hidden: Schema.Boolean },
  PressedDisable: {},
  PressedSettings: {},
  PressedOpenPanel: {},
  Dismissed: {},
  Escaped: {},
})
type InspectMessage = typeof InspectMessage.Type

const failed = (error: unknown) => Effect.succeed(InspectMessage.Failed({ message: describeError(error) }))

/** Which plugin owns each slot item id and panel kind, for the labels; read once when the mode turns on or a pick lands. */
export class LoadOwners extends Command.Service<LoadOwners>()('inspect/Owners', { args: {}, success: InspectMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        PageSlots.readOwners.pipe(
          Effect.map(owners => InspectMessage.OwnersRead({ owners })),
          Effect.provideService(KernelClient, client),
        )
    }),
  )
}

/** The pinned item's provenance; a shell item (`core:*`) has none, so the popover says the shell draws it. */
class LoadItem extends Command.Service<LoadItem>()('inspect/Item', {
  args: { regionId: Schema.String, itemId: Schema.String },
  success: InspectMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ regionId, itemId }) =>
        itemId.startsWith('core:')
          ? Effect.succeed(InspectMessage.Loaded({ itemId, item: null }))
          : client.invoke(uiProvenance, { regionId, itemId }).pipe(
              Effect.map(answer => InspectMessage.Loaded({ itemId, item: answer.items[0] ?? null })),
              Effect.catch(failed),
            )
    }),
  )
}

class HideItem extends Command.Service<HideItem>()('inspect/Hide', {
  args: { regionId: Schema.String, itemId: Schema.String, hidden: Schema.Boolean },
  success: InspectMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ regionId, itemId, hidden }) =>
        client.invoke(inspectHide, { regionId, itemId, hidden }).pipe(Effect.as(InspectMessage.HideChanged({ hidden })), Effect.catch(failed))
    }),
  )
}

const modeHeard = HtmlSubscription.onCustomEvent(PageSlots.modeEvent, ({ detail }) =>
  Option.getOrUndefined(Option.map(PageSlots.decodeMode(detail), mode => InspectMessage.ModeRead({ outlines: mode.on }))),
)

// Escape closes the popover first, then ends the mode (Chrome's picker, VS Code's Inspect Context Keys).
const escapes = HtmlSubscription.onDocument('keydown', ({ key }) => (key === 'Escape' ? InspectMessage.Escaped() : undefined))

export const PublishMode = Command.make('inspect/PublishMode', { args: { on: Schema.Boolean } }, ({ on }) =>
  PageSlots.publishMode(on).pipe(Effect.as(Component.noop)),
)

/** The mode the page is in when the picker's chunk loads: a palette row may have turned it on before. */
export const ReadMode = Command.make('inspect/ReadMode', { args: {} }, () => Effect.sync(() => InspectMessage.ModeRead({ outlines: PageSlots.modeOn() })))

const popoverPart = 'inspect-popover'

/**
 * The page-wide picker. Alt+click always pins; with the mode on, a plain click or tap pins too and the pointer's item
 * is reported for the hover outline. The press under a pick is swallowed, so the control under it never opens a menu.
 * With a popover open, a plain press outside it closes it.
 */
const picks = (state: string) =>
  Stream.callback<InspectMessage>(queue =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const outlines = state.startsWith('mode')
        const open = state.endsWith(':open')
        let hovered: Element | undefined
        const insidePopover = (event: Event) => event.target instanceof Element && event.target.closest(`[data-part="${popoverPart}"]`) !== null
        const picking = (event: MouseEvent) => (outlines || event.altKey) && !insidePopover(event) && PageSlots.wrapperAt(event.target) !== undefined
        const onClick = (event: MouseEvent) => {
          if (!picking(event)) {
            if (open && !insidePopover(event)) Queue.offerUnsafe(queue, InspectMessage.Dismissed())
            return
          }
          const wrapper = PageSlots.wrapperAt(event.target)
          const target = wrapper === undefined ? null : PageSlots.targetOf(wrapper)
          const rect = wrapper === undefined ? null : PageSlots.boxOf(wrapper)
          if (target === null || rect === null) return
          event.preventDefault()
          event.stopPropagation()
          const docked = document.querySelector(`[data-part="${PageSlots.panelPart}"]`) !== null
          Queue.offerUnsafe(queue, InspectMessage.Picked({ target, rect, docked }))
        }
        const onPress = (event: MouseEvent) => {
          if (!picking(event)) return
          event.preventDefault()
          event.stopPropagation()
        }
        const onMove = (event: PointerEvent) => {
          if (!outlines || event.pointerType === 'touch') return
          const wrapper = insidePopover(event) ? undefined : PageSlots.wrapperAt(event.target)
          if (wrapper === hovered) return
          hovered = wrapper
          const regionId = wrapper === undefined ? null : PageSlots.regionOf(wrapper)
          const itemId = wrapper === undefined ? null : PageSlots.targetOf(wrapper)?.itemId
          const rect = wrapper === undefined ? null : PageSlots.boxOf(wrapper)
          Queue.offerUnsafe(
            queue,
            InspectMessage.Hovered({
              hover: regionId === null || itemId === undefined || itemId === null || rect === null ? null : { regionId, itemId, rect },
            }),
          )
        }
        document.addEventListener('click', onClick, true)
        document.addEventListener('pointerdown', onPress, true)
        document.addEventListener('mousedown', onPress, true)
        document.addEventListener('pointermove', onMove, true)
        Queue.offerUnsafe(queue, InspectMessage.Listening({ picking: outlines ? 'mode' : 'alt' }))
        return () => {
          document.removeEventListener('click', onClick, true)
          document.removeEventListener('pointerdown', onPress, true)
          document.removeEventListener('mousedown', onPress, true)
          document.removeEventListener('pointermove', onMove, true)
        }
      }),
      remove => Effect.sync(remove),
    ).pipe(Effect.andThen(Effect.never)),
  )

const styles = {
  infobar: css.class({
    position: 'fixed',
    zIndex: 59,
    pointerEvents: 'none',
    display: 'flex',
    gap: 0.5,
    alignItems: 'baseline',
    maxWidth: 'min(420px, calc(100vw - 16px))',
    paddingInline: 1,
    paddingBlock: 0.5,
    borderRadius: 'sm',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    backgroundColor: 'bg-raised',
    boxShadow: 'popover',
    color: 'fg',
    fontSize: 'xs',
    whiteSpace: 'nowrap',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    left: 'var(--inspect-label-left)',
    top: 'var(--inspect-label-top)',
  }),
  mono: css.class({ fontFamily: 'mono' }),
  mark: css.class({ color: 'accent-ink', fontWeight: 'semibold' }),
  /** Figma's quick inspect: a small card beside the pick, 8 px radius at most; a bottom sheet on a phone. */
  popover: css.class({
    position: 'fixed',
    zIndex: 60,
    boxSizing: 'border-box',
    display: 'flex',
    flexDirection: 'column',
    gap: 1,
    width: '320px',
    maxWidth: 'calc(100vw - 16px)',
    padding: 1.5,
    borderRadius: 'lg',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    backgroundColor: 'bg-raised',
    boxShadow: 'popover',
    color: 'fg',
    fontSize: 'sm',
    left: 'var(--inspect-pop-left)',
    top: 'var(--inspect-pop-top)',
    phone: { left: 0, right: 0, top: 'auto', bottom: 0, width: '100%', maxWidth: 'none', borderBottomLeftRadius: 0, borderBottomRightRadius: 0 },
  }),
  head: css.class({ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 1, minWidth: 0 }),
  title: css.class({ margin: 0, fontSize: 'md', fontWeight: 'semibold', color: 'accent-ink', overflowWrap: 'anywhere' }),
  facts: css.class({ display: 'grid', gridTemplateColumns: 'auto 1fr', columnGap: 1.5, rowGap: 0.5, margin: 0 }),
  term: css.class({ color: 'fg-muted' }),
  value: css.class({ margin: 0, minWidth: 0, overflowWrap: 'anywhere' }),
  actions: css.class({ display: 'flex', flexWrap: 'wrap', gap: 0.75, paddingTop: 0.5 }),
  notice: css.class({ margin: 0, color: 'fg-muted', display: 'flex', gap: 1, alignItems: 'baseline' }),
  link: css.class({
    padding: 0,
    border: 0,
    backgroundColor: 'transparent',
    color: 'accent-ink',
    font: 'inherit',
    cursor: 'pointer',
    textDecoration: 'underline',
  }),
  error: css.class({ margin: 0, color: 'danger-ink' }),
}

/** The infobar above the box, or below it when it would leave the top (Firefox's flip). */
const labelStyle = (rect: Rect) => ({
  '--inspect-label-left': `max(8px, min(${Math.round(rect.left)}px, calc(100vw - 428px)))`,
  '--inspect-label-top': rect.top >= 28 ? `${Math.round(rect.top - 26)}px` : `${Math.round(rect.top + rect.height + 4)}px`,
})

/** The popover below the pick when there is room, else above it, kept inside the window. */
const popoverStyle = (rect: Rect) => ({
  '--inspect-pop-left': `max(8px, min(${Math.round(rect.left)}px, calc(100vw - 328px)))`,
  '--inspect-pop-top': `max(8px, min(${Math.round(rect.top + rect.height + 8)}px, calc(100vh - 280px)))`,
})

const Def = Html.component({ name: 'Inspector', model: Model, message: InspectMessage, events: IslandEvents })
type H = Html.H<InspectMessage>

const fact = (h: H, term: string, value: string, marker?: string) => [
  h.dt.class(styles.term).children(term),
  h.dd
    .class(classes(styles.value, marker === 'mono' && styles.mono))
    .attr('data-inspect-fact', term.toLowerCase())
    .children(value),
]

/** The quick answer: who owns the item, where it sits, what turns it on, and what can be done about it. */
const popoverView = (h: H, model: { readonly owners: Readonly<Record<string, string>> }, pin: Pin) => {
  const panelBody = pin.target.regionId === PageSlots.dockRegion
  const item = pin.item
  const button = (options: { readonly action: string; readonly label: string; readonly message: InspectMessage; readonly danger?: boolean }) =>
    h.button
      .attr('type', 'button')
      .class(options.danger === true ? buttonClasses.dangerGhost : buttonClasses.secondarySm)
      .attr('data-inspect-action', options.action)
      .attr('disabled', pin.busy || pin.loading ? '' : undefined)
      .on('click', options.message)
      .children(options.label)
  return h.div
    .attr('data-part', popoverPart)
    .attr('role', 'dialog')
    .attr('aria-label', `Inspect ${pin.target.itemId}`)
    .attr('data-inspect-item', pin.target.itemId)
    .class(styles.popover)
    .style(popoverStyle(pin.rect))
    .children(
      h.div.class(styles.head).children(
        h.p
          .class(styles.title)
          .attr('data-inspect-plugin', item?.plugin.id ?? PageSlots.ownerOf(model.owners, pin.target))
          .children(item?.plugin.id ?? PageSlots.ownerOf(model.owners, pin.target)),
        h.button
          .attr('type', 'button')
          .class(buttonClasses.ghostXs)
          .attr('aria-label', 'Close')
          .attr('data-inspect-action', 'close')
          .on('click', InspectMessage.Dismissed())
          .children('Esc'),
      ),
      h.dl
        .class(styles.facts)
        .children(
          ...fact(h, panelBody ? 'Panel' : 'Slot', panelBody ? pin.target.itemId : `${pin.target.regionId} › ${pin.target.itemId}`, 'mono'),
          ...(pin.loading
            ? fact(h, 'Plugin', 'Reading…')
            : item === null
              ? fact(h, 'Owner', 'the shell draws this itself')
              : [
                  ...fact(h, 'Version', `${item.plugin.version ?? '?'}${item.plugin.hash === null ? '' : ` · ${item.plugin.hash.slice(0, 8)}`}`, 'mono'),
                  ...fact(h, 'Turned on by', item.plugin.enabledBy ?? 'unknown'),
                ]),
        ),
      pin.hidden &&
        h.p
          .class(styles.notice)
          .attr('role', 'status')
          .attr('data-part', 'inspect-hidden')
          .children(
            'Hidden',
            h.button
              .attr('type', 'button')
              .class(styles.link)
              .attr('data-inspect-action', 'undo-hide')
              .on('click', InspectMessage.PressedUndoHide())
              .children('Undo'),
          ),
      pin.error !== '' && h.p.class(styles.error).attr('role', 'alert').children(pin.error),
      h.div
        .class(styles.actions)
        .children(
          button({ action: 'open-panel', label: 'Open in panel', message: InspectMessage.PressedOpenPanel() }),
          !(panelBody || pin.hidden) && button({ action: 'hide', label: 'Hide', message: InspectMessage.PressedHide() }),
          item !== null && button({ action: 'settings', label: 'Settings', message: InspectMessage.PressedSettings() }),
          item !== null && button({ action: 'disable', label: 'Disable plugin…', message: InspectMessage.PressedDisable(), danger: true }),
        ),
    )
}

export const InspectorNoDeps = Def.make({
  init: $ => $.set({ outlines: false, picking: 'none', owners: {}, hover: null, pin: null }).run(ReadMode.make()),
  subscriptions: ({ model }) => [
    modeHeard,
    escapes,
    Subscription.make('picks', `${model.outlines ? 'mode' : 'alt'}:${model.pin === null ? 'closed' : 'open'}`, picks),
  ],
  update: {
    Listening: ($, { picking }) => $.evolve({ picking }),
    ModeRead: ($, { outlines }) => {
      const next = $.evolve({ outlines, hover: outlines ? $.model.hover : null })
      return outlines && !$.model.outlines ? next.run(LoadOwners.make()) : next
    },
    OwnersRead: ($, { owners }) => $.evolve({ owners }),
    Hovered: ($, { hover }) => $.evolve({ hover }),
    // With the Inspect panel open, a pick retargets it (its tree and plan are the deep view); otherwise the popover answers.
    Picked: ($, { target, rect, docked }) =>
      docked
        ? $.evolve({ hover: null, pin: null }).emit(IslandEvents.RunCommand({ command: 'panel.open', input: { kind: 'inspect', params: { ...target } } }))
        : $.evolve({ hover: null, pin: { target, rect, item: null, loading: true, hidden: false, busy: false, error: '' } }).run(
            LoadItem.make({ regionId: target.regionId, itemId: target.itemId }),
            ...(Object.keys($.model.owners).length === 0 ? [LoadOwners.make()] : []),
          ),
    Loaded: ($, { itemId, item }) => {
      const pin = $.model.pin
      return pin === null || pin.target.itemId !== itemId ? $ : $.evolve({ pin: { ...pin, item, loading: false } })
    },
    Failed: ($, { message }) => {
      const pin = $.model.pin
      return pin === null ? $ : $.evolve({ pin: { ...pin, loading: false, busy: false, error: message } })
    },
    PressedHide: $ => {
      const pin = $.model.pin
      if (pin === null || pin.busy) return $
      return $.evolve({ pin: { ...pin, busy: true, error: '' } }).run(HideItem.make({ regionId: pin.target.regionId, itemId: pin.target.itemId, hidden: true }))
    },
    PressedUndoHide: $ => {
      const pin = $.model.pin
      if (pin === null || pin.busy) return $
      return $.evolve({ pin: { ...pin, busy: true } }).run(HideItem.make({ regionId: pin.target.regionId, itemId: pin.target.itemId, hidden: false }))
    },
    HideChanged: ($, { hidden }) => {
      const pin = $.model.pin
      return pin === null ? $ : $.evolve({ pin: { ...pin, busy: false, hidden } })
    },
    PressedDisable: $ => {
      const item = $.model.pin?.item
      if (item === null || item === undefined) return $
      return $.evolve({ pin: null }).emit(IslandEvents.RunCommand({ command: 'plugins.disable', input: { id: item.plugin.id } }))
    },
    PressedSettings: $ => {
      const item = $.model.pin?.item
      if (item === null || item === undefined) return $
      return $.evolve({ pin: null }).emit(IslandEvents.RunCommand({ command: 'settings.section', input: { section: `plugin:${item.plugin.id}` } }))
    },
    PressedOpenPanel: $ => {
      const pin = $.model.pin
      if (pin === null) return $
      return $.evolve({ pin: null }).emit(IslandEvents.RunCommand({ command: 'panel.open', input: { kind: 'inspect', params: { ...pin.target } } }))
    },
    Dismissed: $ => $.evolve({ pin: null }),
    Escaped: $ => {
      if ($.model.pin !== null) return $.evolve({ pin: null })
      return $.model.outlines ? $.evolve({ outlines: false, hover: null }).run(PublishMode.make({ on: false })) : $
    },
  },
  view: (h, model) =>
    h.div
      .attr('data-inspect', model.outlines ? 'on' : 'off')
      .attr('data-inspect-picking', model.picking)
      .children(
        model.hover !== null && [
          h.div
            .class(classes(PageSlots.boxStyles.box, PageSlots.boxStyles.hoverBox))
            .attr('data-part', 'inspect-hover')
            .style(PageSlots.boxStyle(model.hover.rect)),
          h.div
            .class(styles.infobar)
            .attr('data-part', 'inspect-infobar')
            .style(labelStyle(model.hover.rect))
            .children(
              h.span.class(styles.mark).children(PageSlots.ownerOf(model.owners, model.hover)),
              h.span.class(styles.mono).children(`· ${model.hover.regionId}`),
            ),
        ],
        model.pin !== null && [
          model.pin.hidden
            ? null
            : h.div
                .class(classes(PageSlots.boxStyles.box, PageSlots.boxStyles.pinnedBox))
                .attr('data-part', 'inspect-pinned')
                .style(PageSlots.boxStyle(model.pin.rect)),
          popoverView(h, model, model.pin),
        ],
      ),
})

export const Inspector = InspectorNoDeps.pipe(Component.provide([LoadOwners.layer, LoadItem.layer, HideItem.layer]))

export default { component: Inspector, events: IslandEvents } satisfies IslandModule
