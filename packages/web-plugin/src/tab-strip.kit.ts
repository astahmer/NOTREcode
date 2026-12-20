import { UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Schema } from 'effect'
import { KitAction, type KitEntry } from './kit.ts'
import { tabStrip } from './tab-strip.ts'

const views = ['Overview', 'Quota', 'Requests']
const requestCount = 128
const TabMessage = UiSchema.TaggedEnum({ Chose: { view: Schema.String } })

const TabDemo = Html.component({
  name: 'KitTabStripDemo',
  props: Schema.Struct({}),
  model: Schema.Struct({ view: Schema.String }),
  message: TabMessage,
  events: KitAction,
}).make({
  init: () => ({ view: 'Overview' }),
  update: { Chose: ($, { view }) => $.evolve({ view }).emit(KitAction.Acted({ label: `Chose ${view}` })) },
  view: (h, model) =>
    h.div
      .attr('role', 'tablist')
      .attr('aria-label', 'Views')
      .class(tabStrip.list)
      .children(
        ...views.map(view =>
          h.button
            .key(view)
            .attr('type', 'button')
            .attr('role', 'tab')
            .attr('aria-selected', String(model.view === view))
            .class(tabStrip.tab)
            .on('click', TabMessage.Chose({ view }))
            .children(view, view === 'Requests' && h.span.class(tabStrip.count).children(String(requestCount))),
        ),
      ),
})

export const tabStripKit: KitEntry = {
  id: 'tab-strip',
  title: 'Tab strip',
  group: 'Navigation',
  source: "import { tabStrip } from '@notrecode/web-plugin/tab-strip'",
  covers: ['@notrecode/web-plugin/tab-strip'],
  description: "A view's own tab row: words on a hairline, the selected tab underlined in the accent.",
  keywords: ['tabs', 'tablist', 'views', 'underline'],
  props: [
    { name: 'tabStrip.list', type: 'class', description: 'On the role=tablist row.' },
    { name: 'tabStrip.tab', type: 'class', description: 'On each role=tab button; aria-selected="true" underlines it.' },
    { name: 'tabStrip.count', type: 'class', description: 'On a span after the label holding how many rows the tab holds.' },
  ],
  usage:
    "h.div.attr('role', 'tablist').class(tabStrip.list).children(views.map(view => h.button.attr('role', 'tab').attr('aria-selected', String(selected === view)).class(tabStrip.tab)))",
  examples: [
    {
      id: 'views',
      label: 'Views',
      states: ['default', 'selected'],
      code: "h.button.attr('role', 'tab').attr('aria-selected', 'true').class(tabStrip.tab)",
      render: (h, act) => TabDemo(h, { key: 'kit-tab-strip-demo', props: {}, onEmit: event => act(event.label) }),
    },
  ],
}
