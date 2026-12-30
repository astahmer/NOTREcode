import { UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { codeBlock } from '@notrecode/web-plugin/markdown-blocks'
import { PanelParts } from '@notrecode/web-plugin/panel'
import { Schema } from 'effect'
import { DelimitedTable } from './delimited-table.ts'
import { readDelimited } from './delimited.ts'

/**
 * A closed ```` ```csv ```` or ```` ```tsv ```` fence as the table a CSV file opens as (`delimited-table.ts`), with its
 * code one press away. The block's own bar keeps its language and Copy, which hands over the source. Text that is not
 * clearly a table stays the code it is, with no switch.
 */

const View = Schema.Literals(['table', 'code'])

const Fence = Schema.Struct({ text: Schema.String, tabs: Schema.Boolean, isTable: Schema.Boolean })

export const TableBlockMessage = UiSchema.TaggedEnum({ PickedView: { view: View } })

/** At least two columns, every row as wide as the header, every quote closed: a guess at broken text would put values under the wrong name. */
const readsAsTable = (text: string, tabs: boolean): boolean => {
  const table = readDelimited(text, { tabs, cut: false })
  return table.columns > 1 && table.uneven.count === 0 && table.openQuote === null
}

const styles = {
  bar: css.class({ display: 'flex', paddingBlock: 0.5, paddingInline: 1, borderBottomWidth: '1px', borderBottomStyle: 'solid', borderBottomColor: 'border' }),
  // A long table scrolls in its own box, so the answer below stays in reach. Past its end the wheel moves the thread, as over any code block.
  table: css.class({
    display: 'flex',
    flexDirection: 'column',
    maxHeight: 'min(60dvh, 480px)',
    '& [data-table-block-table-scroll]': { overscrollBehaviorY: 'auto' },
  }),
  code: css.class({ maxHeight: 'min(60dvh, 480px)', overflowY: 'auto' }),
}

/** The block, its code handed over as props so its first frame is already the table: a host that draws other code mounts another one. */
export const TableBlock = Html.component({
  name: 'TableBlock',
  props: Schema.Struct({ text: Schema.optional(Schema.String), language: Schema.optional(Schema.String) }),
  model: Schema.Struct({ fence: Fence, view: View }),
  message: TableBlockMessage,
  events: IslandEvents,
}).make({
  init: $ => {
    const text = $.props.text ?? ''
    const tabs = $.props.language === 'tsv'
    return $.set({ fence: { text, tabs, isTable: readsAsTable(text, tabs) }, view: 'table' })
  },
  update: { PickedView: ($, { view }) => $.evolve({ view }) },
  view: (h, { fence, view }) => {
    if (!fence.isTable) return h.div.attr('data-table-block', 'plain').children(h.pre.class(codeBlock).children(h.code.children(fence.text)))
    return h.div.attr('data-table-block', view).children(
      h.div.class(styles.bar).children(
        PanelParts.segmented(h, {
          label: 'How the block is shown',
          value: view,
          options: [
            { value: 'table', label: 'Table' },
            { value: 'code', label: 'Code' },
          ],
          marker: 'data-table-block-view',
          onPick: picked => TableBlockMessage.PickedView({ view: picked }),
        }),
      ),
      view === 'code'
        ? h.pre.key('code').class(codeBlock, styles.code).children(h.code.children(fence.text))
        : h.div
            .key('table')
            .class(styles.table)
            .children(
              DelimitedTable(h, {
                key: 'table',
                props: {
                  name: fence.tabs ? 'TSV block' : 'CSV block',
                  text: fence.text,
                  tabs: fence.tabs,
                  truncated: false,
                  marker: 'data-table-block-table',
                  whole: 'Open Code',
                },
              }),
            ),
    )
  },
})

export default { component: TableBlock, events: IslandEvents } satisfies IslandModule
