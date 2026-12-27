import { boardLane } from './board-lane.ts'
import type { KitEntry } from './kit.ts'

/**
 * The lane and the columns a board draws: the Backlog panel's board (`plugins/backlog/src/ui/board.ts`) and the thread
 * list's board (`plugins/threads/src/ui/thread-list.ts`) group their rows with it.
 */
export const boardLaneKit: KitEntry = {
  id: 'board-lane',
  title: 'Board lane',
  group: 'Layout',
  source: "import { boardLane } from '@notrecode/web-plugin/board-lane'",
  covers: ['@notrecode/web-plugin/board-lane'],
  description:
    'Columns side by side in one lane that scrolls sideways (one column per snap on a phone): a header with its name and count, the cards, and the one quiet line of an empty column. While a card is carried a column washes when it takes the drop, and its head row says what the drop does — or why it takes none — without moving a card.',
  keywords: ['board', 'column', 'lane', 'kanban', 'drag', 'drop', 'cards', 'group'],
  usage:
    "h.div.class(boardLane.lane).children(...columns.map(column => h.section.key(column.key).class(boardLane.column).attr('data-drop', ...).attr('data-drag', ...).dropTarget({ accepts: [dragType], dropEffect: 'move' }).on('drop', ...).children(h.div.class(boardLane.columnHead).children(h.h3.class(boardLane.columnName).children(column.title), h.span.class(boardLane.count).children(String(column.cards.length))), h.ul.class(boardLane.cards).children(...column.cards)))",
  examples: [
    {
      id: 'columns',
      label: 'Two columns, one of them carried over',
      states: ['default', 'selected'],
      code: "h.div.class(boardLane.lane).children(h.section.class(boardLane.column).attr('data-drop', 'true'), h.section.class(boardLane.column).attr('data-drag', 'refused').attr('data-computed', 'true'))",
      render: h =>
        h.div.class(boardLane.lane).children(
          h.section
            .key('accepts')
            .class(boardLane.column)
            .attr('data-drop', 'true')
            .attr('data-drag', 'accepts')
            .children(
              h.div
                .class(boardLane.columnHead)
                .children(
                  h.h3.class(boardLane.columnName).children('Pinned'),
                  h.span.class(boardLane.count).children('2'),
                  h.span.class(boardLane.says).children('Pin'),
                ),
              h.ul.class(boardLane.cards).children(h.li.key('one').children('A card'), h.li.key('two').children('Another card')),
            ),
          h.section
            .key('refused')
            .class(boardLane.column)
            .attr('data-drag', 'refused')
            .attr('data-computed', 'true')
            .children(
              h.div
                .class(boardLane.columnHead)
                .children(
                  h.h3.class(boardLane.columnName).children('Running'),
                  h.span.class(boardLane.count).children('0'),
                  h.span.class(boardLane.says).children(boardLane.computed),
                ),
              h.ul.class(boardLane.cards).children(h.li.key('empty').class(boardLane.note).children('Nothing here')),
            ),
        ),
    },
  ],
}
