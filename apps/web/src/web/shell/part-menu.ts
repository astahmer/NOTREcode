import { Command, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Effect, Schema } from 'effect'
import { Menu } from '@notrecode/web-plugin/menu'
import { headerChip as partStyles } from '@notrecode/web-plugin/header-chip'

const PartEvent = UiSchema.TaggedEnum({ Picked: { value: Schema.String, label: Schema.String }, Closed: {} })
const PartMessage = UiSchema.TaggedEnum({ Picked: { value: Schema.String }, Closed: {}, Named: { label: Schema.String } })
const Point = { slot: Schema.String, item: Schema.String, x: Schema.Number, y: Schema.Number }
// Only an explicit public label is portable. Never infer one from arbitrary content or a folder path.
const ReadLabel = Command.make('part-menu/ReadLabel', { args: Point }, ({ slot, item, x, y }) =>
  Effect.sync(() => {
    const selector = `[data-ui-region="${CSS.escape(slot)}"] > [data-ui-item="${CSS.escape(item)}"] [data-ui-part-label]`
    const labels = Array.from(document.querySelectorAll<HTMLElement>(selector))
    const target =
      labels.find(element => {
        const box = element.getBoundingClientRect()
        return x >= box.left && x <= box.right && y >= box.top && y <= box.bottom
      }) ?? labels.find(element => element.closest('[data-thread-panel]')?.getClientRects().length)
    return PartMessage.Named({ label: (target ?? labels[0])?.dataset.uiPartLabel ?? '' })
  }),
)
const PartMenuDef = Html.component({
  name: 'PartMenu',
  model: Schema.String,
  message: PartMessage,
  events: PartEvent,
  props: Schema.Struct({ ...Point, items: Schema.Array(Schema.Struct({ label: Schema.String, value: Schema.String })) }),
})
export const PartMenu = PartMenuDef.make({
  init: $ => $.set('').run(ReadLabel.make($.props)),
  update: {
    Named: ($, { label }) => $.set(label),
    Picked: ($, { value }) => $.emit(PartEvent.Picked({ value, label: $.model })),
    Closed: $ => $.emit(PartEvent.Closed()),
  },
  view: (h, label) => {
    const open = h.props
    const items = open.items.map(entry => (label && entry.value === 'hide' ? { ...entry, label: `Hide ${label}` } : entry))
    return Menu(h, {
      key: 'part-menu',
      props: { open: true, items, anchor: { x: open.x, y: open.y - 24, width: 0, height: 48 }, side: 'top', align: 'start' },
      onEmit: {
        Picked: ({ value }) => PartMessage.Picked({ value }),
        Highlighted: () => undefined,
        RequestedQuery: () => undefined,
        Settled: () => undefined,
        RequestedOpen: () => undefined,
        RequestedClose: () => PartMessage.Closed(),
      },
      view: menu =>
        menu.positioner(h.div.class(partStyles.positioner)).children(
          menu
            .popup(h.div.class(partStyles.popup))
            .attr('data-part', 'part-menu')
            .attr('aria-label', 'Customize')
            .children(...items.map(item => menu.item({ element: h.div, value: item.value }).class(partStyles.entry).children(item.label))),
        ),
    })
  },
})
