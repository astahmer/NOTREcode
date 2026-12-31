import { UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { AlertDialog, Autocomplete, Collapsible, Combobox, Dialog, Input, Popover, PreviewCard, Tooltip, VirtualList } from '@effect/ui-kit'
import { css } from '@notrecode/design/css'
import { Schema } from 'effect'
import { anchoredPanel, centredPanel } from './anchored-panel.ts'
import { buttonClasses } from './button-classes.ts'
import { closeButton, dialogClasses } from './dialog-chrome.ts'
import { phoneTargets } from './design.ts'
import { headerChip } from './header-chip.ts'
import { iconMasks } from './icons.ts'
import { KitAction, type KitEntry, kitLayout } from './kit.ts'
import { NavigateListRows } from './list-keys.ts'
import { Menu } from './menu.ts'
import { Ui } from './parts.ts'

/**
 * The kit's overlays (`@effect/ui-kit` is headless: the caller owns `open` and the look) as small live demos, each a
 * component holding its own open state, so the viewer shows them opening, closing and picking as a view would.
 */

const styles = {
  floating: css.class({ margin: 0, padding: 0, border: 'none', background: 'none', overflow: 'visible' }),
  popup: css.class({
    boxSizing: 'border-box',
    width: 'min(280px, calc(100vw - 16px))',
    padding: 1.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    backgroundColor: 'bg-raised',
    color: 'fg',
    boxShadow: 'popover',
    fontSize: 'sm',
  }),
  tip: css.class({
    boxSizing: 'border-box',
    maxWidth: '240px',
    paddingBlock: 0.5,
    paddingInline: 1,
    borderRadius: 'sm',
    backgroundColor: 'bg-inverse',
    color: 'fg-inverse',
    fontSize: '2xs',
  }),
  title: css.class({ margin: 0, fontSize: 'sm', fontWeight: 'semibold' }),
  text: css.class({ margin: 0, color: 'fg-muted', fontSize: 'sm' }),
  trigger: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 1,
    boxSizing: 'border-box',
    minWidth: '200px',
    minHeight: 'control-md',
    paddingInline: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg',
    color: 'fg',
    font: 'inherit',
    fontSize: 'sm',
    cursor: 'pointer',
    phone: { minHeight: 'tap' },
  }),
  search: css.class({
    boxSizing: 'border-box',
    width: '100%',
    minHeight: 'control-md',
    marginBottom: 1,
    paddingInline: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'sm',
    backgroundColor: 'bg',
    color: 'fg',
    fontSize: 'sm',
  }),
  option: css.class({
    display: 'flex',
    alignItems: 'center',
    minHeight: 'control-md',
    paddingInline: 1,
    borderRadius: 'sm',
    cursor: 'pointer',
    '&[data-highlighted]': { backgroundColor: 'bg-hover' },
    '&[aria-selected="true"]': { fontWeight: 'medium' },
    phone: { minHeight: 'tap' },
  }),
  link: css.class({ color: 'accent-ink', textDecoration: 'underline', cursor: 'pointer' }),
  grow: css.class({ flex: 1, minWidth: 0, textAlign: 'start' }),
  longList: css.class({ boxSizing: 'border-box', width: 'min(280px, 100%)', height: '160px', overflowY: 'auto', color: 'fg', fontSize: 'sm' }),
  longRows: css.class({ listStyle: 'none', margin: 0, padding: 0 }),
  longRow: css.class({ display: 'flex', alignItems: 'center', boxSizing: 'border-box', height: 'control-md', paddingInline: 1 }),
}

const thousand = Array.from({ length: 1_000 }, (_, index) => `Message ${String(index + 1)}`)

const Open = Schema.Struct({ open: Schema.Boolean })
const OpenMessage = UiSchema.TaggedEnum({ Toggled: { open: Schema.Boolean }, Picked: { value: Schema.String } })
const NoProps = Schema.Struct({})
const acted = (label: string) => KitAction.Acted({ label })

const TooltipDemo = Html.component({ name: 'KitTooltipDemo', props: NoProps, model: Open, message: OpenMessage, events: KitAction }).make({
  init: () => ({ open: false }),
  update: { Toggled: ($, { open }) => $.evolve({ open }).emit(acted(open ? 'Opened' : 'Closed')), Picked: $ => $.model },
  view: (h, model) =>
    Tooltip(h, {
      key: 'kit-tooltip',
      props: { open: model.open, side: 'top', align: 'center', sideOffset: 6, delay: 300, describesTrigger: true, collisionPadding: 8 },
      onEmit: { RequestedOpen: () => OpenMessage.Toggled({ open: true }), RequestedClose: () => OpenMessage.Toggled({ open: false }) },
      view: tip =>
        h.span.children(
          tip.trigger(h.button.attr('type', 'button').class(buttonClasses.secondary).children('Hover or focus me')),
          tip.positioner(h.div.class(styles.floating)).children(tip.popup(h.div.class(styles.tip)).children('Copies the snippet to the clipboard')),
        ),
    }),
})

const PopoverDemo = Html.component({ name: 'KitPopoverDemo', props: NoProps, model: Open, message: OpenMessage, events: KitAction }).make({
  init: () => ({ open: false }),
  update: { Toggled: ($, { open }) => $.evolve({ open }).emit(acted(open ? 'Opened' : 'Closed')), Picked: $ => $.model },
  view: (h, model) =>
    Popover(h, {
      key: 'kit-popover',
      props: { open: model.open, id: 'kit-popover', side: 'bottom', align: 'start', sideOffset: 6, collisionPadding: 8 },
      onEmit: {
        RequestedOpen: () => OpenMessage.Toggled({ open: true }),
        RequestedClose: () => OpenMessage.Toggled({ open: false }),
        Settled: () => undefined,
      },
      view: parts => {
        const portal = parts.portal(h.dialog.class(styles.floating))
        return h.span.children(
          parts.trigger({ element: h.button }).attr('type', 'button').class(buttonClasses.secondary).children('Context window'),
          portal !== undefined &&
            portal.children(
              parts
                .positioner(h.div.class(styles.floating))
                .children(
                  parts
                    .popup(h.div)
                    .class(`${styles.popup} ${phoneTargets}`)
                    .attr('aria-label', 'Context window')
                    .children(h.p.class(styles.title).children('42% used'), h.p.class(styles.text).children('84k of 200k tokens. Compacts at 90%.')),
                ),
            ),
        )
      },
    }),
})

const AnchoredDemo = Html.component({ name: 'KitAnchoredDemo', props: NoProps, model: Open, message: OpenMessage, events: KitAction }).make({
  init: () => ({ open: false }),
  update: { Toggled: ($, { open }) => $.evolve({ open }).emit(acted(open ? 'Opened' : 'Closed')), Picked: $ => $.model },
  view: (h, model) =>
    Popover(h, {
      key: 'kit-anchored',
      props: { open: model.open, id: 'kit-anchored', side: 'bottom', align: 'start', sideOffset: 6, collisionPadding: 8 },
      onEmit: {
        RequestedOpen: () => OpenMessage.Toggled({ open: true }),
        RequestedClose: () => OpenMessage.Toggled({ open: false }),
        Settled: () => undefined,
      },
      view: parts => {
        const portal = parts.portal(h.dialog.class(styles.floating))
        return h.span.children(
          parts.trigger({ element: h.button }).attr('type', 'button').class(buttonClasses.secondary).children('Add a machine…'),
          portal !== undefined &&
            portal.children(
              h.div.class(anchoredPanel.layer),
              parts.positioner(h.div.class(styles.floating)).children(
                parts
                  .popup(h.div)
                  .class(anchoredPanel.popup)
                  .attr('aria-label', 'Add a machine')
                  .children(
                    h.div.class(anchoredPanel.header).children(
                      h.h2.class(anchoredPanel.title).children('Add a machine'),
                      h.button
                        .attr('type', 'button')
                        .attr('aria-label', 'Close')
                        .class(buttonClasses.iconSm)
                        .on('click', OpenMessage.Toggled({ open: false }))
                        .children(h.span.class(iconMasks.close).attr('aria-hidden', 'true')),
                    ),
                    h.div.class(anchoredPanel.body).children(h.p.class(styles.text).children('Pair a laptop, a VPS or a phone-reachable server.')),
                    h.div.class(anchoredPanel.footer).children(
                      h.button
                        .attr('type', 'button')
                        .class(buttonClasses.primarySm)
                        .on('click', OpenMessage.Toggled({ open: false }))
                        .children('Pair'),
                    ),
                  ),
              ),
            ),
        )
      },
    }),
})

const CentredDemo = Html.component({ name: 'KitCentredDemo', props: NoProps, model: Open, message: OpenMessage, events: KitAction }).make({
  init: () => ({ open: false }),
  update: { Toggled: ($, { open }) => $.evolve({ open }).emit(acted(open ? 'Opened' : 'Closed')), Picked: $ => $.model },
  view: (h, model) =>
    Popover(h, {
      key: 'kit-centred',
      props: { open: model.open, id: 'kit-centred', side: 'bottom' },
      onEmit: {
        RequestedOpen: () => OpenMessage.Toggled({ open: true }),
        RequestedClose: () => OpenMessage.Toggled({ open: false }),
        Settled: () => undefined,
      },
      view: parts => {
        const portal = parts.portal(h.dialog.class(styles.floating))
        return h.span.children(
          parts.trigger({ element: h.button }).attr('type', 'button').class(buttonClasses.secondary).children('Commit'),
          portal !== undefined &&
            portal.children(
              parts.backdrop(h.div.class(centredPanel.layer)),
              parts.positioner(h.div.class(centredPanel.positioner)).children(
                parts
                  .popup(h.div)
                  .class(centredPanel.popup)
                  .attr('aria-label', 'Commit your changes')
                  .children(
                    h.div.class(centredPanel.header).children(
                      h.span.class(centredPanel.badge).attr('aria-hidden', 'true').children(h.span.class(iconMasks.commit)),
                      h.button
                        .attr('type', 'button')
                        .attr('aria-label', 'Close')
                        .class(buttonClasses.iconSm)
                        .on('click', OpenMessage.Toggled({ open: false }))
                        .children(h.span.class(iconMasks.close).attr('aria-hidden', 'true')),
                    ),
                    h.h2.class(centredPanel.title).children('Commit your changes'),
                    h.div.class(centredPanel.body).children(h.p.class(styles.text).children('Every change in the workspace is committed.')),
                    h.div.class(centredPanel.footer).children(
                      h.button
                        .attr('type', 'button')
                        .class(buttonClasses.primary)
                        .on('click', OpenMessage.Toggled({ open: false }))
                        .children('Continue'),
                    ),
                  ),
              ),
            ),
        )
      },
    }),
})

const menuItems = [
  { value: 'rename', label: 'Rename' },
  { value: 'duplicate', label: 'Duplicate' },
  { value: 'archive', label: 'Archive' },
]

const MenuDemo = Html.component({ name: 'KitMenuDemo', props: NoProps, model: Open, message: OpenMessage, events: KitAction }).make({
  init: () => ({ open: false }),
  update: {
    Toggled: ($, { open }) => $.evolve({ open }).emit(acted(open ? 'Opened' : 'Closed')),
    Picked: ($, { value }) => $.evolve({ open: false }).emit(acted(`Picked ${value}`)),
  },
  view: (h, model) =>
    Menu(h, {
      key: 'kit-menu',
      props: { open: model.open, id: 'kit-menu', items: menuItems, side: 'bottom', align: 'start' },
      onEmit: {
        Picked: ({ value }) => OpenMessage.Picked({ value }),
        Highlighted: () => undefined,
        RequestedQuery: () => undefined,
        Settled: () => undefined,
        RequestedOpen: () => OpenMessage.Toggled({ open: true }),
        RequestedClose: () => OpenMessage.Toggled({ open: false }),
      },
      view: menu =>
        h.span.children(
          menu
            .trigger({ element: h.button })
            .attr('type', 'button')
            .class(headerChip.chip)
            .children('Thread', h.span.class(headerChip.chevron).attr('aria-hidden', 'true')),
          menu.positioner(h.div.class(headerChip.positioner)).children(
            menu
              .popup(h.div.class(headerChip.popup))
              .attr('aria-label', 'Thread')
              .children(...menuItems.map(item => menu.item({ element: h.div, value: item.value }).class(headerChip.entry).children(item.label))),
          ),
        ),
    }),
})

const dialogBody = 'The board moves to Recently deleted; restore it from there.'

const DialogDemo = Html.component({
  name: 'KitDialogDemo',
  props: Schema.Struct({ alert: Schema.Boolean }),
  model: Open,
  message: OpenMessage,
  events: KitAction,
}).make({
  init: () => ({ open: false }),
  update: {
    Toggled: ($, { open }) => $.evolve({ open }).emit(acted(open ? 'Opened' : 'Closed')),
    Picked: ($, { value }) => $.evolve({ open: false }).emit(acted(`Answered ${value}`)),
  },
  view: (h, model) => {
    const options = {
      props: { open: model.open, id: h.props.alert ? 'kit-alert-dialog' : 'kit-dialog' },
      onEmit: {
        RequestedOpen: () => OpenMessage.Toggled({ open: true }),
        RequestedClose: () => OpenMessage.Picked({ value: 'cancel' }),
        Settled: () => undefined,
      },
      view: (dialog: Parameters<Parameters<typeof AlertDialog<OpenMessage>>[1]['view']>[0]) =>
        h.span.children(
          dialog
            .trigger(h.button)
            .attr('type', 'button')
            .class(h.props.alert ? buttonClasses.danger : buttonClasses.secondary)
            .children(h.props.alert ? 'Delete board…' : 'Rename board…'),
          dialog.portal(h.dialog)?.children(
            dialog.viewport(h.div.class(dialogClasses.layer)).children(
              dialog.backdrop(h.div.class(dialogClasses.backdrop)),
              dialog.popup(h.div.class(`${dialogClasses.sheet} ${phoneTargets}`)).children(
                h.div
                  .class(dialogClasses.head)
                  .children(
                    dialog.title(h.h2.class(dialogClasses.title)).children(h.props.alert ? 'Delete “Auth flow”?' : 'Rename “Auth flow”'),
                    closeButton(h, { onPress: OpenMessage.Picked({ value: 'cancel' }) }),
                  ),
                dialog.description(h.p.class(styles.text)).children(h.props.alert ? dialogBody : 'A new title for the board.'),
                h.div.class(dialogClasses.actions).children(
                  dialog
                    .initialFocus(h.button)
                    .attr('type', 'button')
                    .class(buttonClasses.secondary)
                    .on('click', OpenMessage.Picked({ value: 'cancel' }))
                    .children('Cancel'),
                  h.button
                    .attr('type', 'button')
                    .class(h.props.alert ? buttonClasses.danger : buttonClasses.primary)
                    .on('click', OpenMessage.Picked({ value: h.props.alert ? 'delete' : 'save' }))
                    .children(h.props.alert ? 'Delete' : 'Save'),
                ),
              ),
            ),
          ),
        ),
    }
    return h.props.alert ? AlertDialog(h, options) : Dialog(h, options)
  },
})
type OpenMessage = typeof OpenMessage.Type

const operations = ['threads.create', 'threads.list', 'threads.archive', 'whiteboard.draw', 'whiteboard.export', 'kit.catalog']

const ComboModel = Schema.Struct({ open: Schema.Boolean, query: Schema.String, value: Schema.NullOr(Schema.String) })
const ComboMessage = UiSchema.TaggedEnum({ Toggled: { open: Schema.Boolean }, Typed: { value: Schema.String }, Picked: { value: Schema.String } })

const ComboboxDemo = Html.component({ name: 'KitComboboxDemo', props: NoProps, model: ComboModel, message: ComboMessage, events: KitAction }).make({
  init: () => ({ open: false, query: '', value: null }),
  update: {
    Toggled: ($, { open }) => $.evolve({ open }),
    Typed: ($, { value }) => $.evolve({ query: value }),
    Picked: ($, { value }) => $.evolve({ value, open: false, query: '' }).emit(acted(`Picked ${value}`)),
  },
  view: (h, model) => {
    const shown = operations.filter(operation => operation.includes(model.query.toLowerCase()))
    const items = shown.map(operation => ({ value: operation, label: operation }))
    return Combobox(h, {
      key: 'kit-combobox',
      props: {
        open: model.open,
        inputValue: model.query,
        items,
        filteredItems: items,
        value: model.value,
        inputInPopup: true,
        autoHighlight: true,
        id: 'kit-combobox',
        side: 'bottom',
        align: 'start',
        sideOffset: 4,
      },
      onEmit: {
        RequestedOpen: () => ComboMessage.Toggled({ open: true }),
        RequestedClose: ({ reason }) => (reason === 'none' ? undefined : ComboMessage.Toggled({ open: false })),
        Picked: ({ value }) => (typeof value === 'string' ? ComboMessage.Picked({ value }) : undefined),
        RequestedInputValue: ({ inputValue, reason }) => (reason === 'input-change' ? ComboMessage.Typed({ value: inputValue }) : undefined),
        Highlighted: () => undefined,
        Settled: () => undefined,
      },
      view: combobox =>
        h.div.children(
          combobox
            .trigger(h.button)
            .attr('type', 'button')
            .attr('aria-label', model.value === null ? 'Pick an operation' : `Operation: ${model.value}`)
            .class(styles.trigger)
            .children(
              h.span.class(iconMasks.search).attr('aria-hidden', 'true'),
              h.span.class(styles.grow).children(model.value ?? 'Pick an operation…'),
              h.span.class(iconMasks.chevronDown).attr('aria-hidden', 'true'),
            ),
          combobox
            .positioner(h.div.class(styles.floating))
            .children(
              combobox
                .popup(h.div.class(styles.popup))
                .children(
                  combobox
                    .input(h.input)
                    .attr('aria-label', 'Search operations')
                    .attr('placeholder', 'Search operations…')
                    .attr('autocomplete', 'off')
                    .class(styles.search),
                  combobox
                    .list(h.div)
                    .children(...shown.map(operation => combobox.item({ element: h.div, value: operation }).class(styles.option).children(operation))),
                  shown.length === 0 && h.p.class(styles.text).children('No operation matches.'),
                ),
            ),
        ),
    })
  },
})

const AutocompleteMessage = UiSchema.TaggedEnum({ Toggled: { open: Schema.Boolean }, Typed: { value: Schema.String }, Picked: { value: Schema.String } })

const AutocompleteDemo = Html.component({
  name: 'KitAutocompleteDemo',
  props: NoProps,
  model: Schema.Struct({ open: Schema.Boolean, value: Schema.String }),
  message: AutocompleteMessage,
  events: KitAction,
}).make({
  init: () => ({ open: false, value: '' }),
  update: {
    Toggled: ($, { open }) => $.evolve({ open }),
    Typed: ($, { value }) => $.evolve({ value }),
    Picked: ($, { value }) => $.evolve({ value, open: false }).emit(acted(`Picked ${value}`)),
  },
  view: (h, model) => {
    const shown = operations.filter(operation => operation.includes(model.value.toLowerCase()))
    const items = shown.map(operation => ({ value: operation, label: operation }))
    return Autocomplete(h, {
      key: 'kit-autocomplete',
      props: {
        open: model.open && shown.length > 0,
        value: model.value,
        items,
        filteredItems: items,
        id: 'kit-autocomplete',
        side: 'bottom',
        align: 'start',
        sideOffset: 4,
      },
      onEmit: {
        Updated: ({ value, reason }) => (reason === 'item-press' ? AutocompleteMessage.Picked({ value }) : AutocompleteMessage.Typed({ value })),
        RequestedOpen: () => AutocompleteMessage.Toggled({ open: true }),
        RequestedClose: () => AutocompleteMessage.Toggled({ open: false }),
        Highlighted: () => undefined,
        Settled: () => undefined,
      },
      view: list =>
        h.div.children(
          list.input(h.input).attr('type', 'text').attr('aria-label', 'Operation').attr('placeholder', 'Type an operation…').class(styles.search),
          list.positioner(h.div.class(styles.floating)).children(
            list.popup(h.div.class(styles.popup)).children(
              list
                .list(h.div)
                .attr('aria-label', 'Suggestions')
                .children(...shown.map(operation => list.item({ element: h.div, value: operation }).class(styles.option).children(operation))),
            ),
          ),
        ),
    })
  },
})

const PreviewCardDemo = Html.component({ name: 'KitPreviewCardDemo', props: NoProps, model: Open, message: OpenMessage, events: KitAction }).make({
  init: () => ({ open: false }),
  update: { Toggled: ($, { open }) => $.evolve({ open }).emit(acted(open ? 'Opened' : 'Closed')), Picked: $ => $.model },
  view: (h, model) =>
    PreviewCard(h, {
      key: 'kit-preview-card',
      props: { open: model.open, side: 'top', align: 'start', sideOffset: 6, collisionPadding: 8 },
      onEmit: {
        RequestedOpen: () => OpenMessage.Toggled({ open: true }),
        RequestedClose: () => OpenMessage.Toggled({ open: false }),
        Settled: () => undefined,
      },
      view: card =>
        h.span.children(
          card.trigger({ element: h.a }).attr('role', 'link').attr('tabindex', '0').class(styles.link).children('jj:kxqpmzvw'),
          card
            .portal(h.div)
            ?.children(
              card
                .positioner(h.div.class(styles.floating))
                .children(
                  card
                    .popup(h.div.class(styles.popup))
                    .children(
                      h.p.class(styles.title).children('feat(ui-kit): component kit panel'),
                      h.p.class(styles.text).children('kxqpmzvw · 2 files · 3h ago'),
                    ),
                ),
            ),
        ),
    }),
})

const CollapsibleDemo = Html.component({ name: 'KitCollapsibleDemo', props: NoProps, model: Open, message: OpenMessage, events: KitAction }).make({
  init: () => ({ open: false }),
  update: { Toggled: ($, { open }) => $.evolve({ open }).emit(acted(open ? 'Opened' : 'Closed')), Picked: $ => $.model },
  view: (h, model) =>
    Collapsible(h, {
      key: 'kit-collapsible',
      props: { open: model.open },
      onEmit: { Toggled: ({ open }) => OpenMessage.Toggled({ open }), Settled: () => undefined },
      view: parts =>
        parts
          .root(h.div)
          .children(
            parts.trigger(h.button).class(buttonClasses.ghost).children('What changed'),
            parts.panel(h.div)?.children(h.p.class(styles.text).children('Two files, both in the parser.')),
          ),
    }),
})

const overlay = (options: {
  readonly id: string
  readonly title: string
  readonly covers: ReadonlyArray<string>
  readonly description: string
  readonly keywords: ReadonlyArray<string>
  readonly usage: string
  readonly examples: KitEntry['examples']
  readonly source?: string
}): KitEntry => ({
  id: options.id,
  title: options.title,
  group: 'Overlays',
  source: options.source ?? `import { ${options.title.replace(/\s/gu, '')} } from '@effect/ui-kit'`,
  covers: options.covers,
  description: options.description,
  keywords: options.keywords,
  usage: options.usage,
  examples: options.examples,
})

export const effectUiKitKit: ReadonlyArray<KitEntry> = [
  overlay({
    id: 'tooltip',
    title: 'Tooltip',
    covers: ['@effect/ui-kit#Tooltip'],
    description: 'A short label for a control, after a 300 ms hover or on keyboard focus; the caller owns open.',
    keywords: ['hint', 'hover', 'label'],
    usage:
      "Tooltip(h, { key, props: { open, side: 'top', delay: 300 }, onEmit: { RequestedOpen, RequestedClose }, view: tip => [tip.trigger(button), tip.positioner(h.div).children(tip.popup(h.div).children(text))] })",
    examples: [
      {
        id: 'hover',
        label: 'Hover or focus the button',
        states: ['default', 'open'],
        code: "Tooltip(h, { key: 'tip', props: { open: model.open, side: 'top', delay: 300 }, onEmit: { RequestedOpen: () => Message.Tip({ open: true }), RequestedClose: () => Message.Tip({ open: false }) }, view: tip => h.span.children(tip.trigger(h.button.children('Copy')), tip.positioner(h.div).children(tip.popup(h.div).children('Copies the snippet')))) })",
        render: (h, act) => TooltipDemo(h, { key: 'kit-tooltip-demo', props: {}, onEmit: event => act(event.label) }),
      },
    ],
  }),
  overlay({
    id: 'popover',
    title: 'Popover',
    covers: ['@effect/ui-kit#Popover'],
    description:
      'A panel hung from its trigger in the top layer, flipped and shifted inside the window, closed by Escape or a press outside, focus back on the trigger.',
    keywords: ['floating', 'sheet', 'dropdown panel'],
    usage: "Popover(h, { key, props: { open, id, side: 'bottom' }, onEmit: { RequestedOpen, RequestedClose, Settled }, view: parts => … })",
    examples: [
      {
        id: 'press',
        label: 'Press to open',
        states: ['default', 'open'],
        code: "Popover(h, { key: 'context', props: { open: model.open, id: 'context', side: 'bottom' }, onEmit: { RequestedOpen: () => Message.Toggled({ open: true }), RequestedClose: () => Message.Toggled({ open: false }), Settled: () => undefined }, view: parts => h.span.children(parts.trigger({ element: h.button }).children('Context window'), parts.portal(h.dialog)?.children(parts.positioner(h.div).children(parts.popup(h.div).children(…))))) })",
        render: (h, act) => PopoverDemo(h, { key: 'kit-popover-demo', props: {}, onEmit: event => act(event.label) }),
      },
    ],
  }),
  overlay({
    id: 'anchored-panel',
    title: 'Anchored panel',
    source: "import { anchoredPanel } from '@notrecode/web-plugin/anchored-panel'",
    covers: ['@notrecode/web-plugin/anchored-panel'],
    description:
      'A small add-flow in a Popover: nothing dims a desktop page, a phone gets a bottom sheet over a scrim; a header with ✕, a scrolling body, a footer with the one action.',
    keywords: ['add flow', 'sheet', 'popover form'],
    usage:
      'parts.popup(h.div).class(anchoredPanel.popup).children(h.div.class(anchoredPanel.header)…, h.div.class(anchoredPanel.body)…, h.div.class(anchoredPanel.footer)…)',
    examples: [
      {
        id: 'add-flow',
        label: 'Press to open the add-flow',
        states: ['default', 'open'],
        code: 'parts.popup(h.div).class(anchoredPanel.popup).children(h.div.class(anchoredPanel.header).children(h.h2.class(anchoredPanel.title).children(title), close), h.div.class(anchoredPanel.body).children(…), h.div.class(anchoredPanel.footer).children(action))',
        render: (h, act) => AnchoredDemo(h, { key: 'kit-anchored-demo', props: {}, onEmit: event => act(event.label) }),
      },
    ],
  }),
  overlay({
    id: 'centred-panel',
    title: 'Centred panel',
    source: "import { centredPanel } from '@notrecode/web-plugin/anchored-panel'",
    covers: ['@notrecode/web-plugin/anchored-panel#centredPanel'],
    description:
      'A short decision the page waits on, in a Popover placed in the middle: a scrim on every size, an icon and ✕ on top, a large title, the rows, one full-width action.',
    keywords: ['modal', 'centered', 'commit dialog', 'confirm'],
    usage:
      'parts.backdrop(h.div.class(centredPanel.layer)), parts.positioner(h.div.class(centredPanel.positioner)).children(parts.popup(h.div).class(centredPanel.popup).children(h.div.class(centredPanel.header)…, h.h2.class(centredPanel.title)…, h.div.class(centredPanel.body)…, h.div.class(centredPanel.footer)…))',
    examples: [
      {
        id: 'commit',
        label: 'Press to open the centred panel',
        states: ['default', 'open'],
        code: "parts.positioner(h.div.class(centredPanel.positioner)).children(parts.popup(h.div).class(centredPanel.popup).children(h.div.class(centredPanel.header).children(badge, close), h.h2.class(centredPanel.title).children('Commit your changes'), h.div.class(centredPanel.body).children(…), h.div.class(centredPanel.footer).children(action)))",
        render: (h, act) => CentredDemo(h, { key: 'kit-centred-demo', props: {}, onEmit: event => act(event.label) }),
      },
    ],
  }),
  overlay({
    id: 'menu',
    title: 'Menu',
    source: "import { Menu } from '@notrecode/web-plugin/menu'",
    covers: ['@notrecode/web-plugin/menu', '@effect/ui-kit#Menu', '@effect/ui-kit#MenuTrigger'],
    description:
      "A list of commands from a trigger: arrow keys, typeahead, Enter picks; MenuTrigger opens a menu drawn elsewhere (a right click's context menu).",
    keywords: ['dropdown', 'context menu', 'actions', 'commands'],
    usage: "Menu(h, { key, props: { open, id, items, side: 'bottom' }, onEmit: { Picked, RequestedOpen, RequestedClose, … }, view: menu => … })",
    examples: [
      {
        id: 'commands',
        label: 'Press, then pick with the keyboard or a click',
        states: ['default', 'open'],
        code: "Menu(h, { key: 'thread-menu', props: { open: model.open, id: 'thread-menu', items, side: 'bottom', align: 'start' }, onEmit: { Picked: ({ value }) => Message.Picked({ value }), RequestedOpen: () => Message.Toggled({ open: true }), RequestedClose: () => Message.Toggled({ open: false }), Highlighted: () => undefined, RequestedQuery: () => undefined, Settled: () => undefined }, view: menu => h.span.children(menu.trigger({ element: h.button }).class(headerChip.chip).children('Thread'), menu.positioner(h.div.class(headerChip.positioner)).children(menu.popup(h.div.class(headerChip.popup)).children(...items.map(item => menu.item({ element: h.div, value: item.value }).class(headerChip.entry).children(item.label)))))) })",
        render: (h, act) => MenuDemo(h, { key: 'kit-menu-demo', props: {}, onEmit: event => act(event.label) }),
      },
    ],
  }),
  overlay({
    id: 'dialog',
    title: 'Dialog',
    covers: ['@effect/ui-kit#Dialog'],
    description: 'A modal question over a scrim; a press outside or Escape dismisses it. A phone draws it as a bottom sheet with 44 px answers.',
    keywords: ['modal', 'confirm', 'sheet'],
    usage:
      'Dialog(h, { props: { open, id }, onEmit: { RequestedOpen, RequestedClose, Settled }, view: dialog => dialog.portal(h.dialog)?.children(dialog.backdrop(…), dialog.viewport(…).children(dialog.popup(…)…)) })',
    examples: [
      {
        id: 'rename',
        label: 'Press to open',
        states: ['default', 'open'],
        code: "Dialog(h, { props: { open: model.open, id: 'rename' }, onEmit: { RequestedOpen: () => Message.Opened(), RequestedClose: () => Message.Answered({ choice: 'cancel' }), Settled: () => undefined }, view: dialog => … })",
        render: (h, act) => DialogDemo(h, { key: 'kit-dialog-demo', props: { alert: false }, onEmit: event => act(event.label) }),
      },
    ],
  }),
  overlay({
    id: 'alert-dialog',
    title: 'Alert dialog',
    source: "import { AlertDialog } from '@effect/ui-kit'",
    covers: ['@effect/ui-kit#AlertDialog'],
    description:
      'A destructive question: a press outside asks nothing, Cancel or Escape answers cancel, the focus starts on Cancel. The page dialog draws every PageDialog question with a danger choice this way.',
    keywords: ['confirm', 'destructive', 'delete', 'modal'],
    usage: 'AlertDialog(h, { props: { open, id }, onEmit, view: dialog => … })',
    examples: [
      {
        id: 'delete',
        label: 'Press to ask',
        states: ['default', 'open', 'variant'],
        code: "AlertDialog(h, { props: { open: model.open, id: 'delete-board' }, onEmit: { RequestedOpen: () => Message.Asked(), RequestedClose: () => Message.Answered({ choice: 'cancel' }), Settled: () => undefined }, view: dialog => … })",
        render: (h, act) => DialogDemo(h, { key: 'kit-alert-demo', props: { alert: true }, onEmit: event => act(event.label) }),
      },
    ],
  }),
  overlay({
    id: 'combobox',
    title: 'Combobox',
    covers: ['@effect/ui-kit#Combobox'],
    description:
      "VS Code's quick open in a field: type to filter, arrows to move, Enter to pick. The caller filters; the kit owns the keys and the list's ARIA.",
    keywords: ['autocomplete', 'search', 'picker', 'typeahead'],
    usage:
      'Combobox(h, { key, props: { open, inputValue, items, filteredItems, value, inputInPopup: true }, onEmit: { Picked, RequestedInputValue, … }, view: combobox => … })',
    examples: [
      {
        id: 'operations',
        label: 'Press, type, pick',
        states: ['default', 'open', 'empty'],
        code: "Combobox(h, { key: 'operation', props: { open: model.open, inputValue: model.query, items, filteredItems: items, value: model.value, inputInPopup: true, autoHighlight: true, id: 'operation' }, onEmit: { RequestedOpen: () => Message.Toggled({ open: true }), RequestedClose: () => Message.Toggled({ open: false }), Picked: ({ value }) => Message.Picked({ value }), RequestedInputValue: ({ inputValue }) => Message.Typed({ value: inputValue }), Highlighted: () => undefined, Settled: () => undefined }, view: combobox => … })",
        render: (h, act) => ComboboxDemo(h, { key: 'kit-combobox-demo', props: {}, onEmit: event => act(event.label) }),
      },
    ],
  }),
  overlay({
    id: 'autocomplete',
    title: 'Autocomplete',
    covers: ['@effect/ui-kit#Autocomplete'],
    description:
      "A browser's address bar: a text field that keeps whatever is typed and suggests values under it. Use Combobox when only a listed value may be picked.",
    keywords: ['suggestions', 'typeahead', 'address bar'],
    usage: 'Autocomplete(h, { key, props: { open, value, items, filteredItems }, onEmit: { Updated, RequestedOpen, RequestedClose, … }, view: list => … })',
    examples: [
      {
        id: 'suggestions',
        label: 'Type, then pick or keep the text',
        states: ['default', 'open'],
        code: "Autocomplete(h, { key: 'operation', props: { open: model.open, value: model.value, items, filteredItems: items, id: 'operation' }, onEmit: { Updated: ({ value }) => Message.Typed({ value }), RequestedOpen: () => Message.Toggled({ open: true }), RequestedClose: () => Message.Toggled({ open: false }), Highlighted: () => undefined, Settled: () => undefined }, view: list => … })",
        render: (h, act) => AutocompleteDemo(h, { key: 'kit-autocomplete-demo', props: {}, onEmit: event => act(event.label) }),
      },
    ],
  }),
  overlay({
    id: 'preview-card',
    title: 'Preview card',
    source: "import { PreviewCard } from '@effect/ui-kit'",
    covers: ['@effect/ui-kit#PreviewCard'],
    description: 'What a link points at, on hover or focus, without leaving the page: a revision, a thread, a file.',
    keywords: ['hover card', 'link preview', 'popover'],
    usage:
      "PreviewCard(h, { key, props: { open, side: 'top' }, onEmit, view: card => h.span.children(card.trigger({ element: h.a })…, card.portal(h.div)?.children(…)) })",
    examples: [
      {
        id: 'revision',
        label: 'Hover or focus the link',
        states: ['default', 'open'],
        code: "PreviewCard(h, { key: 'revision', props: { open: model.open, side: 'top', align: 'start', sideOffset: 6 }, onEmit: { RequestedOpen: () => Message.Opened(), RequestedClose: () => Message.Closed(), Settled: () => undefined }, view: card => … })",
        render: (h, act) => PreviewCardDemo(h, { key: 'kit-preview-demo', props: {}, onEmit: event => act(event.label) }),
      },
    ],
  }),
  {
    id: 'collapsible',
    title: 'Collapsible',
    group: 'Layout',
    source: "import { Collapsible } from '@effect/ui-kit'",
    covers: ['@effect/ui-kit#Collapsible'],
    description: 'A row that opens to show its content in place; the trigger says whether it is open.',
    keywords: ['disclosure', 'accordion', 'details', 'fold'],
    usage: 'Collapsible(h, { key, props: { open }, onEmit: { Toggled, Settled }, view: parts => … })',
    examples: [
      {
        id: 'toggle',
        label: 'Press to open',
        states: ['default', 'open'],
        code: "Collapsible(h, { key: 'changes', props: { open: model.open }, onEmit: { Toggled: ({ open }) => Message.Toggled({ open }), Settled: () => undefined }, view: parts => parts.root(h.div).children(parts.trigger(h.button).class(buttonClasses.ghost).children('What changed'), parts.panel(h.div)?.children(content)) })",
        render: (h, act) => CollapsibleDemo(h, { key: 'kit-collapsible-demo', props: {}, onEmit: event => act(event.label) }),
      },
    ],
  },
  {
    id: 'virtual-list',
    title: 'Virtual list',
    group: 'Layout',
    source: "import { VirtualList } from '@effect/ui-kit'",
    covers: ['@effect/ui-kit#VirtualList'],
    description: 'A long list that draws only the rows near the visible part; the scrollbar covers them all and scrollTo goes to any row.',
    keywords: ['virtualized', 'long list', 'scroll', 'windowing'],
    usage: 'VirtualList(h, { key, props: { keys, itemSize: 32, overscan: 6, scrollTo }, view: list => … })',
    examples: [
      {
        id: 'thousand',
        label: 'Scroll through a thousand rows',
        states: ['default'],
        code: "VirtualList(h, { key: 'rows', props: { keys: rows, itemSize: 32, overscan: 6, initialCount: 12 }, view: list => list.viewport(h.div.class(styles.pane)).attr('aria-label', 'Messages').children(list.list(h.ul).children(list.items.map(index => list.item({ element: h.li.key(rows[index]), index }).children(rows[index])))) })",
        render: h =>
          VirtualList(h, {
            key: 'kit-virtual-list',
            props: { keys: thousand, itemSize: 32, overscan: 6, initialCount: 12 },
            view: list =>
              list
                .viewport(h.div.class(styles.longList))
                .attr('role', 'group')
                .attr('aria-label', 'Messages')
                .children(
                  list.list(h.ul.class(styles.longRows)).children(
                    list.items.flatMap(index => {
                      const row = thousand[index]
                      return row === undefined
                        ? []
                        : [
                            list
                              .item({ element: h.li.key(row), index })
                              .class(styles.longRow)
                              .children(row),
                          ]
                    }),
                  ),
                ),
          }),
      },
    ],
  },
  {
    id: 'input',
    title: 'Input',
    group: 'Forms',
    source: "import { Input } from '@effect/ui-kit'",
    covers: ['@effect/ui-kit#Input'],
    description: 'A one-line text field that sends each new value.',
    keywords: ['text', 'field', 'search'],
    usage: "Input(h, { props: { value: model.name }, onUpdate: ({ value }) => Message.Named({ value }) }).class(Ui.input).attr('aria-label', 'Name')",
    examples: [
      {
        id: 'text',
        label: 'Text',
        states: ['default'],
        code: "Input(h, { props: { value: model.name }, onUpdate: ({ value }) => Message.Named({ value }) }).class(Ui.input).attr('aria-label', 'Name')",
        render: (h, act) =>
          Input(h, { props: { value: 'build-box' }, onUpdate: ({ value }) => act(`Typed ${value}`) })
            .class(Ui.input)
            .attr('aria-label', 'Name'),
      },
    ],
  },
  {
    id: 'list-keys',
    title: 'List keys',
    group: 'Layout',
    source: "import { NavigateListRows } from '@notrecode/web-plugin/list-keys'",
    covers: ['@notrecode/web-plugin/list-keys', '@notrecode/web-plugin/keyboard-list', '@effect/ui-kit#ListNavigation'],
    description: 'Arrow keys, Home and End over the rows of a list, with one Tab stop, the row the keys are on kept in view.',
    keywords: ['keyboard', 'arrows', 'roving', 'focus'],
    usage: "h.div.onMount(NavigateListRows({ row: '[data-row]' })).children(…rows)",
    examples: [
      {
        id: 'rows',
        label: 'Tab in, then use the arrow keys',
        states: ['default'],
        code: "h.div.attr('role', 'group').onMount(NavigateListRows({ row: '[data-kit-row]' })).children(...rows.map(row => h.button.attr('data-kit-row', '').class(Ui.listRow).children(row)))",
        render: (h, act) =>
          h.div
            .class(kitLayout.column)
            .attr('role', 'group')
            .attr('aria-label', 'Views')
            .onMount(NavigateListRows({ row: '[data-kit-row]' }))
            .children(
              ...['Threads', 'Runs', 'Inbox'].map(name =>
                h.button
                  .attr('type', 'button')
                  .attr('data-kit-row', '')
                  .class(buttonClasses.ghost)
                  .on('click', act(`Pressed ${name}`))
                  .children(name),
              ),
            ),
      },
    ],
  },
]
