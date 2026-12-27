import { FallbackList, type FallbackRowView } from './fallback-list.ts'
import { chevronDown, modelMark } from './fallback-list.ts'
import type { KitEntry } from './kit.ts'

const rows: ReadonlyArray<FallbackRowView> = [
  { model: 'anthropic/claude-sonnet-4.5', enabled: true, payer: 'Mathias', runner: '', state: { state: 'next', text: 'Now' } },
  { model: 'claude-code/haiku', enabled: true, payer: 'Work', runner: 'Claude Code', state: null },
  { model: 'openai/gpt-5-mini', enabled: false, payer: 'Any account', runner: '', state: null },
]

const attributes = {
  list: 'data-kit-fallback-list',
  row: 'data-kit-fallback-row',
  toggle: 'data-kit-fallback-toggle',
  model: 'data-kit-fallback-model',
  enabled: 'data-kit-fallback-enabled',
  name: 'data-kit-fallback-name',
  state: 'data-kit-fallback-state',
  payer: 'data-kit-fallback-payer',
}

export const fallbackListKit: KitEntry = {
  id: 'fallback-list',
  title: 'Model list with fallbacks',
  group: 'Forms',
  source: "import { FallbackList } from '@notrecode/web-plugin/fallback-list'",
  covers: ['@notrecode/web-plugin/fallback-list'],
  description:
    'The models something runs on, in order: the first runs, the next ones take over when it cannot. A row reads as a number, a mark, its name, what holds it back now and who pays; opening one shows the host’s own fields, so each host keeps its own controls.',
  keywords: ['models', 'fallback', 'ordered list', 'route', 'account', 'agent editor', 'title model'],
  props: [
    {
      name: 'rows',
      type: 'ReadonlyArray<FallbackRowView>',
      description: 'One row each: its model, whether it may run, who pays, what runs it, and what holds it back now.',
    },
    { name: 'open', type: 'number | null', description: 'The row whose panel is open, or none.' },
    { name: 'onToggleRow', type: '(index) => M', description: 'The message a row sends when pressed.' },
    { name: 'panel', type: '(index) => Children', description: 'The open row’s own fields, drawn by the host.' },
    { name: 'attributes', type: 'FallbackListAttributes', description: 'The attributes the host’s own page reads off the list and its rows.' },
    { name: 'mark', type: '(h, model) => Children', description: 'The model’s mark; `modelMark` for the provider brands.' },
    { name: 'chevron', type: '(h) => Children', description: 'The row’s chevron; `chevronDown` for the usual one.' },
    { name: 'rowRef', type: '(index) => string', description: 'An optional ref, so the host can put the focus back after a move.' },
    {
      name: 'order',
      type: '{ grip, drag, canMove, onDrag, onStep }',
      description:
        'The rows put in order by hand: the grip’s attribute, the row carried and the place it hovers, the places it may take, and the messages a drag and Alt with an arrow key send.',
    },
  ],
  usage:
    'FallbackList(h, { rows, open, attributes, onToggleRow: index => Message.Toggled({ index }), panel: index => panelFor(index), mark: modelMark, chevron: chevronDown })',
  examples: [
    {
      id: 'closed',
      label: 'The models in order',
      states: ['default'],
      code: 'FallbackList(h, { rows, open: null, attributes, onToggleRow, mark: modelMark, chevron: chevronDown })',
      render: (h, act) =>
        FallbackList(h, {
          rows,
          open: null,
          attributes,
          onToggleRow: index => act(`Toggled row ${index}`),
          mark: modelMark,
          chevron: chevronDown,
        }),
    },
    {
      id: 'ordered',
      label: 'Rows a person puts in order',
      states: ['default'],
      code: 'FallbackList(h, { rows, open: null, attributes, onToggleRow, order: { grip, drag: { from: 0, over: 1 }, canMove, onDrag, onStep }, mark: modelMark, chevron: chevronDown })',
      render: (h, act) =>
        FallbackList(h, {
          rows,
          open: null,
          attributes,
          onToggleRow: index => act(`Toggled row ${index}`),
          order: {
            grip: 'data-kit-fallback-grip',
            // The first row carried over the second one: faded where it was, the line under the row it would land after.
            drag: { from: 0, over: 1 },
            canMove: (from, to) => from !== to,
            onDrag: drag => act(`Dragged a row ${drag._tag}`),
            onStep: (index, delta) => act(`Moved row ${index} by ${delta}`),
          },
          mark: modelMark,
          chevron: chevronDown,
        }),
    },
    {
      id: 'open',
      label: 'One row open',
      states: ['open'],
      code: 'FallbackList(h, { rows, open: 1, attributes, onToggleRow, panel: index => fields, mark: modelMark, chevron: chevronDown })',
      render: (h, act) =>
        FallbackList(h, {
          rows,
          open: 1,
          attributes,
          onToggleRow: index => act(`Toggled row ${index}`),
          panel: index => [h.p.children(`The host’s own fields for row ${String(index)}.`)],
          mark: modelMark,
          chevron: chevronDown,
        }),
    },
  ],
}
