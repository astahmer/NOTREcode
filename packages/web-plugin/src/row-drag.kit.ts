import { gripGlyph } from './grip.ts'
import { type KitEntry, kitLayout } from './kit.ts'
import { rowGrip } from './row-drag.ts'

export const rowDragKit: KitEntry = {
  id: 'row-drag',
  title: 'Row drag',
  group: 'Layout',
  source: "import { DragRows, RowDrags, rowGrip } from '@notrecode/web-plugin/row-drag'",
  covers: ['@notrecode/web-plugin/row-drag'],
  description:
    'A list’s rows dragged into another order with a mouse, a pen or a finger: the grip, where the carried row lands, and the order a drop makes. Escape cancels a drag, and a list that goes away keeps no listener.',
  keywords: ['drag', 'drop', 'reorder', 'sortable', 'grip', 'pointer', 'escape'],
  usage:
    "h.ul.onMount(DragRows({ row: 'data-row', grip: 'data-grip' }).pipe(Mount.map(drag => Dragged({ drag })))).children(h.li.attr('data-row', id).children(h.span.class(rowGrip).attr('data-grip', '').children(h.span.class(gripGlyph))))",
  examples: [
    {
      id: 'handle',
      label: 'A row with the grip',
      states: ['default'],
      code: "h.li.attr('data-row', 'a').children(h.span.class(rowGrip).attr('data-grip', '').children(h.span.class(gripGlyph).attr('aria-hidden', 'true')), 'Drag me')",
      render: h =>
        h.div
          .class(kitLayout.row)
          .attr('data-row', 'a')
          .children(h.span.class(rowGrip).attr('data-grip', '').children(h.span.class(gripGlyph).attr('aria-hidden', 'true')), 'Drag me'),
    },
  ],
}
