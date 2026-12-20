import { cardTabs } from './card-tabs.ts'
import { type KitEntry, kitLayout } from './kit.ts'

export const cardTabsKit: KitEntry = {
  id: 'card-tabs',
  title: 'Card tabs',
  group: 'Navigation',
  source: "import { cardTabs } from '@notrecode/web-plugin/card-tabs'",
  covers: ['@notrecode/web-plugin/card-tabs'],
  description: "A context card's views as quiet text tabs: muted words and counts, the active one in full ink over a 1 px rule, a red ✗n for failures.",
  keywords: ['tabs', 'filter', 'segmented', 'views'],
  props: [
    { name: 'key', type: 'string', description: 'The tabs instance key.' },
    { name: 'label', type: 'string', description: "The list's accessible name: the card's title." },
    { name: 'value', type: 'string', description: 'The active tab.' },
    { name: 'tabs', type: 'ReadonlyArray<CardTab>', description: 'value, label, optional count and failed count.' },
    { name: 'onSelect', type: '(value: string) => Msg', description: 'The message a tab press sends.' },
    { name: 'body', type: 'View.Children<Msg>', description: "The active tab's content." },
  ],
  usage:
    "cardTabs(h, { key: 'helpers', label: 'Subagents', value, tabs: [{ value: 'running', label: 'Running', count: 2 }, { value: 'all', label: 'All', count: 27, failed: 3 }], onSelect, body })",
  examples: [
    {
      id: 'counts',
      label: 'Counts and a failure mark',
      states: ['default', 'selected'],
      code: "cardTabs(h, { key, label: 'Subagents', value: 'running', tabs: [{ value: 'running', label: 'Running', count: 2 }, { value: 'all', label: 'All', count: 27, failed: 3 }], onSelect, body: [] })",
      render: (h, act) =>
        h.div.class(kitLayout.column).children(
          cardTabs(h, {
            key: 'kit-card-tabs',
            label: 'Subagents',
            value: 'running',
            tabs: [
              { value: 'running', label: 'Running', count: 2 },
              { value: 'all', label: 'All', count: 27, failed: 3 },
            ],
            onSelect: value => act(`Selected ${value}`),
            body: [],
          }),
        ),
    },
  ],
}
