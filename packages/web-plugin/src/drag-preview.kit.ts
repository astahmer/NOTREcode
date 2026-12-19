import { dragPreviewRow } from './drag-preview.ts'
import { type KitEntry, kitLayout } from './kit.ts'

export const dragPreviewKit: KitEntry = {
  id: 'drag-preview',
  title: 'Drag preview',
  group: 'Layout',
  source: "import { DragPreview, DragPreviews, dragPreviewRow } from '@notrecode/web-plugin/drag-preview'",
  covers: ['@notrecode/web-plugin/drag-preview'],
  description: 'Every reorder drag: the row carried fades, an accent line marks the edge it lands on; DragPreviews keeps the state and places the order.',
  keywords: ['drag', 'drop', 'reorder', 'preview', 'sortable'],
  usage:
    "h.li.class(dragPreviewRow).attr('data-dragging', DragPreviews.draggingAttr(model.drag, id)).attr('data-drop-edge', DragPreviews.dropEdgeAttr(model.drag, id)).on('dragover', ({ y, height }) => Over({ id, edge: DragPreviews.edgeAt({ y, height }) }))",
  examples: [
    {
      id: 'landing',
      label: 'A row carried, and the line where it lands',
      states: ['default'],
      code: "h.li.class(dragPreviewRow).attr('data-drop-edge', 'before')",
      render: h =>
        h.ul
          .class(kitLayout.stack)
          .children(
            h.li.class(dragPreviewRow).attr('data-drop-edge', 'before').children('Lands in front of this row'),
            h.li.class(dragPreviewRow).attr('data-dragging', '').children('Carried'),
          ),
    },
  ],
}
