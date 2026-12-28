import { boardLane } from './board-lane.ts'
import type { KitEntry } from './kit.ts'

/** The lane and the columns a board draws: the Backlog panel's board (`plugins/backlog/src/ui/board.ts`) groups its rows with it. */
export const boardLaneKit: KitEntry = {
  id: 'board-lane',
  title: 'Board lane',
  group: 'Layout',
  source: "import { boardLane } from '@notrecode/web-plugin/board-lane'",
  covers: ['@notrecode/web-plugin/board-lane'],
  description:
    'Columns side by side in one lane that scrolls sideways (one column per snap on a phone): a header with its name and count, the cards, and the one quiet line of an empty column. A column washes while a card it takes is carried.',
  keywords: ['board', 'column', 'lane', 'kanban', 'drag', 'drop', 'cards', 'group'],
  usage:
    "h.div.class(boardLane.lane).children(...columns.map(column => h.section.key(column.key).class(boardLane.column).attrs(boardLane.attributes({ carried })).dropTarget({ accepts: [dragType], dropEffect: 'move' }).on('drop', ...).children(h.div.class(boardLane.columnHead).children(h.h3.class(boardLane.columnName).children(column.title), h.span.class(boardLane.count).children(String(column.cards.length))), h.ul.class(boardLane.cards).children(...column.cards)))",
  examples: [
    {
      id: 'columns',
      label: 'Two columns while a card is carried',
      states: ['default', 'selected'],
      code: 'h.div.class(boardLane.lane).children(h.section.class(boardLane.column).attrs(boardLane.attributes({ carried: true })), h.section.class(boardLane.column))',
      render: h =>
        h.div.class(boardLane.lane).children(
          h.section
            .key('accepts')
            .class(boardLane.column)
            .attrs(boardLane.attributes({ carried: true }))
            .children(
              h.div.class(boardLane.columnHead).children(h.h3.class(boardLane.columnName).children('Now'), h.span.class(boardLane.count).children('2')),
              h.ul.class(boardLane.cards).children(h.li.key('one').children('A card'), h.li.key('two').children('Another card')),
            ),
          h.section
            .key('empty')
            .class(boardLane.column)
            .children(
              h.div.class(boardLane.columnHead).children(h.h3.class(boardLane.columnName).children('Later'), h.span.class(boardLane.count).children('0')),
              h.ul
                .class(boardLane.cards)
                .children(h.li.key('empty').children(h.button.attr('type', 'button').class(boardLane.emptyColumn).children('Nothing here'))),
            ),
        ),
    },
  ],
}
