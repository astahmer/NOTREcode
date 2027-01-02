import { Command, Mount, UiSchema } from '@effect/ui'
import { Html, HtmlCommand } from '@effect/ui/html'
import { Popover } from '@effect/ui-kit'
import { DragRows, RowDrag, RowDrags, rowGrip } from '@notrecode/web-plugin/row-drag'
import { anchoredPanel } from '@notrecode/web-plugin/anchored-panel'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { classes, srOnly, truncate } from '@notrecode/web-plugin/design'
import { dragPreviewRow } from '@notrecode/web-plugin/drag-preview'
import { gripGlyph } from '@notrecode/web-plugin/grip'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { PaletteCommand, pageCommandId } from '@notrecode/web-plugin/palette-command'
import { viewToneOf } from '@notrecode/web-plugin/view-tint'
import { css } from '@notrecode/design/css'
import { Effect, Schema } from 'effect'
import { RegionPrefs } from './region-prefs.ts'
import { StatusItems } from './status-items.ts'

/**
 * The status bar's items popover: every declared item (`statusbar.items`), the ones offered hidden included, each with
 * a grip to drag it into another order, its icon and title, and an eye that shows or hides it (`page.status.hide`).
 * Alt+↑/↓ moves a row one place (`page.status.move`), and Reset to default puts every item back (`page.status.reset`).
 * It stays open while a person changes things and closes on Escape or a press outside, as the app's rail popover does.
 * A chunk of its own, loaded with the first open.
 */

const StatusItem = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  /** The glyph's mask class. */
  icon: Schema.String,
  plugin: Schema.String,
  hiddenByDefault: Schema.optionalKey(Schema.Boolean),
})

const StatusItemsProps = Schema.Struct({
  /** The element the popover hangs from: the bar's items button. */
  anchor: Schema.String,
  items: Schema.Array(StatusItem),
  /** The person's arrangement of the status bar's items, when any. */
  prefs: Schema.optionalKey(RegionPrefs),
})

/** Whether the preferences change anything: an item hidden or shown, or an order other than the items' own. */
const changed = (items: ReadonlyArray<{ readonly id: string }>, prefs: RegionPrefs | undefined): boolean => {
  if (prefs === undefined) return false
  if ((prefs.hidden ?? []).length > 0 || (prefs.shown ?? []).length > 0) return true
  return StatusItems.listed(items, prefs).some((item, index) => item.id !== items[index]?.id)
}

const StatusItemsModel = Schema.Struct({
  /** The row a drag carries and where it would land (the index in the list without it), or `null`. */
  drag: Schema.NullOr(Schema.Struct({ id: Schema.String, index: Schema.Int })),
  /** What a move says to a screen reader. */
  voice: Schema.String,
})

export const StatusItemsEvents = UiSchema.TaggedEnum({ Ran: { command: PaletteCommand }, Closed: {} })

const StatusItemsMessage = UiSchema.TaggedEnum({
  Hidden: { item: Schema.String, hidden: Schema.Boolean },
  Reset: {},
  Closed: {},
  Dragged: { drag: RowDrag },
  Stepped: { id: Schema.String },
  Moved: { item: Schema.String, before: Schema.String, voice: Schema.String },
  Focused: {},
})

const styles = {
  floating: css.class({ margin: 0, padding: 0, border: 0, backgroundColor: 'transparent', overflow: 'visible' }),
  positioner: css.class({ phone: { display: 'contents' } }),
  popup: css.class({
    width: 'min(272px, calc(100vw - 24px))',
    gap: 1,
    padding: 1,
    phone: { width: 'auto' },
  }),
  heading: css.class({
    margin: 0,
    paddingInline: 0.5,
    color: 'fg-muted',
    fontSize: 'xs',
    fontWeight: 'medium',
  }),
  // The list between the heading and the foot scrolls: a long status bar keeps Reset to default in place.
  list: css.class({
    display: 'flex',
    flexDirection: 'column',
    flex: '1 1 auto',
    minHeight: 0,
    margin: 0,
    padding: 0,
    listStyle: 'none',
    overflowY: 'auto',
    overscrollBehavior: 'contain',
  }),
  row: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    minHeight: '32px',
    paddingInline: 0.5,
    borderRadius: 'sm',
    color: 'fg',
    phone: { minHeight: 'tap' },
    touch: { minHeight: 'tap' },
  }),
  // One view's glyph on its plugin's subtle identity tone (the rail popover's 24 px tile).
  toneIcon: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    flex: 'none',
    width: '24px',
    height: '24px',
    borderRadius: 'sm',
  }),
  subtle: css.class({ color: 'fg-subtle' }),
  title: css.class({ flex: 1, minWidth: 0, fontSize: 'sm' }),
  eye: css.class({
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
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '-2px' },
    phone: { width: 'tap', height: 'tap' },
    touch: { width: 'tap', height: 'tap' },
  }),
  foot: css.class({
    display: 'flex',
    flexDirection: 'column',
    flex: 'none',
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: 'border',
    paddingTop: 0.5,
  }),
}

const dragRows = DragRows({ row: 'data-status-items-row', grip: 'data-status-items-grip' })
const eyeRef = (id: string) => Html.ref(`StatusItemsEye-${id}`, 'button')

/**
 * Runs after a keyboard move, a few milliseconds after the key. The focus stays on the moved row's eye through the move,
 * so nothing is done then. Only when the move took the focus to the body is the eye focused again. Focus that already
 * sits on another control (Tab pressed before this runs) is left where the person put it: a late focus call would pull
 * it back.
 */
const FocusMovedEye = Command.make('StatusItemsFocusMovedEye', { args: { id: Schema.String } }, ({ id }) =>
  Effect.sync(() => {
    const active = document.activeElement
    if (active !== null && active !== document.body) return StatusItemsMessage.Focused()
    const eye = [...document.querySelectorAll('[data-status-items-eye]')].find(node => node.getAttribute('data-status-items-eye') === id)
    if (eye instanceof HTMLElement) eye.focus()
    return StatusItemsMessage.Focused()
  }),
)

const StatusItemsDef = Html.component({
  name: 'StatusItems',
  props: StatusItemsProps,
  model: StatusItemsModel,
  message: StatusItemsMessage,
  events: StatusItemsEvents,
})

export const StatusItemsView = StatusItemsDef.make({
  init: $ => $.set({ drag: null, voice: '' }),
  update: {
    Hidden: ($, { item, hidden }) => $.emit(StatusItemsEvents.Ran({ command: { id: pageCommandId('status.hide'), input: { item, hidden } } })),
    Reset: $ => $.emit(StatusItemsEvents.Ran({ command: { id: pageCommandId('status.reset'), input: {} } })),
    Closed: $ => $.emit(StatusItemsEvents.Closed()),
    Dragged: ($, { drag }) => {
      if (drag._tag === 'Cancel') return $.evolve({ drag: null })
      if (drag._tag === 'Over') return $.evolve({ drag: { id: drag.id, index: drag.index } })
      const items = StatusItems.listed($.props.items, $.props.prefs)
      const from = items.findIndex(item => item.id === drag.id)
      const moved = items[from]
      if (from === -1 || moved === undefined || from === drag.index) return $.evolve({ drag: null })
      const rest = items.filter(item => item.id !== drag.id)
      const before = rest[drag.index]?.id ?? ''
      const voice = `${moved.title}, ${drag.index + 1} of ${items.length}`
      return $.evolve({ drag: null, voice }).emit(StatusItemsEvents.Ran({ command: { id: pageCommandId('status.move'), input: { item: drag.id, before } } }))
    },
    Stepped: ($, { id }) => $.run(HtmlCommand.focus(eyeRef(id), () => StatusItemsMessage.Focused())),
    Moved: ($, { item, before, voice }) =>
      $.evolve({ drag: null, voice })
        .run(FocusMovedEye.make({ id: item }))
        .emit(StatusItemsEvents.Ran({ command: { id: pageCommandId('status.move'), input: { item, before } } })),
    Focused: $ => $,
  },
  view: (h, model) => {
    const prefs = h.props.prefs
    const items = StatusItems.listed(h.props.items, prefs).map(entry => ({ ...entry, shown: !StatusItems.isHidden(prefs, entry) }))
    const isChanged = changed(h.props.items, prefs)
    const dragging = model.drag
    const from = dragging === null ? -1 : items.findIndex(item => item.id === dragging.id)
    const keyed =
      (entry: typeof StatusItem.Type, index: number) =>
      ({ key, alt }: Html.KeyPayload): typeof StatusItemsMessage.Type | undefined => {
        if (key !== 'ArrowUp' && key !== 'ArrowDown') return undefined
        const back = key === 'ArrowUp'
        if (alt) {
          if (back ? index === 0 : index === items.length - 1) return StatusItemsMessage.Focused()
          const targetIndex = index + (back ? -1 : 1)
          const before = back ? (items[index - 1]?.id ?? '') : (items[index + 2]?.id ?? '')
          return StatusItemsMessage.Moved({ item: entry.id, before, voice: `${entry.title}, ${targetIndex + 1} of ${items.length}` })
        }
        const next = items[index + (back ? -1 : 1)]
        return next === undefined ? StatusItemsMessage.Focused() : StatusItemsMessage.Stepped({ id: next.id })
      }
    const row = (entry: typeof StatusItem.Type & { readonly shown: boolean }, index: number) => {
      const dragged = dragging?.id === entry.id
      const edge = dragging === null || from === -1 ? undefined : RowDrags.edge({ from, over: dragging.index, row: index })
      return h.li
        .key(entry.id)
        .class(classes(styles.row, dragPreviewRow))
        .attr('data-status-items-row', entry.id)
        .attr('data-hidden', String(!entry.shown))
        .attr('data-dragging', dragged ? '' : undefined)
        .attr('data-drop-edge', edge)
        .children(
          h.span
            .class(rowGrip)
            .attr('data-status-items-grip', '')
            .attr('aria-hidden', 'true')
            .attr('data-tip', 'Drag to reorder')
            .children(h.span.class(gripGlyph)),
          h.span
            .class(styles.toneIcon, viewToneOf(entry.plugin).tint)
            .attr('aria-hidden', 'true')
            .children(h.span.class(classes(entry.icon, entry.shown ? false : styles.subtle)).attr('data-status-items-icon', '')),
          h.span.class(classes(styles.title, truncate, entry.shown ? false : styles.subtle)).children(entry.title),
          h.button
            .attr('type', 'button')
            .ref(eyeRef(entry.id))
            .class(styles.eye)
            .attr('data-status-items-eye', entry.id)
            .attr('aria-pressed', String(entry.shown))
            .attr('aria-label', `Show ${entry.title} on the status bar`)
            .attr('data-tip', entry.shown ? 'Hide' : 'Show')
            .on('click', StatusItemsMessage.Hidden({ item: entry.id, hidden: entry.shown }))
            .on('keydown', keyed(entry, index), { preventDefault: true })
            .children(h.span.class(entry.shown ? iconMasks.eye : iconMasks.eyeOff).attr('aria-hidden', 'true')),
        )
    }
    return Popover(h, {
      key: 'status-items',
      props: {
        open: true,
        id: 'status-items-popover',
        triggerId: h.props.anchor,
        anchor: h.props.anchor,
        side: 'top',
        align: 'end',
        sideOffset: 4,
        collisionPadding: 8,
        positionMethod: 'fixed',
      },
      onEmit: {
        RequestedOpen: () => undefined,
        RequestedClose: () => StatusItemsMessage.Closed(),
        Settled: () => undefined,
      },
      view: popover => {
        const portal = popover.portal(h.dialog.class(styles.floating))
        return h.span.children(
          ...(portal === undefined
            ? []
            : [
                portal.children(
                  popover.backdrop(h.div.class(anchoredPanel.layer)),
                  popover.positioner(h.div.class(classes(anchoredPanel.positioner, styles.positioner))).children(
                    popover
                      .popup(h.div)
                      .class(classes(anchoredPanel.popup, styles.popup))
                      .attr('aria-label', 'Status bar items')
                      .attr('data-status-items', '')
                      .children(
                        h.span.class(anchoredPanel.handle).attr('aria-hidden', 'true'),
                        h.p.class(styles.heading).attr('aria-hidden', 'true').children('Status bar items'),
                        h.ul
                          .class(styles.list)
                          .onMount(dragRows.pipe(Mount.map(drag => StatusItemsMessage.Dragged({ drag }))))
                          .children(items.map(row)),
                        h.div
                          .class(styles.foot)
                          .children(
                            h.button
                              .attr('type', 'button')
                              .class(buttonClasses.ghostSm)
                              .attr('data-status-reset', '')
                              .disabled(!isChanged)
                              .on('click', StatusItemsMessage.Reset())
                              .children('Reset to default'),
                          ),
                        h.span.class(srOnly).attr('role', 'status').attr('aria-live', 'polite').children(model.voice),
                      ),
                  ),
                ),
              ]),
        )
      },
    })
  },
})
