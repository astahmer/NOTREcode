import type { KitEntry } from './kit.ts'
import { PanelParts } from './panel.ts'

export const segmentedKit: KitEntry = {
  id: 'segmented',
  title: 'Segmented control',
  group: 'Forms',
  source: "import { PanelParts } from '@notrecode/web-plugin/panel'",
  covers: ['@notrecode/web-plugin/panel#PanelParts.segmented', '@effect/ui-kit#ToggleGroup'],
  description: 'Plain segments in a row, the picked one filled: a list filter with optional counts, or a form’s one-of choice.',
  keywords: ['segmented', 'filter', 'toggle group', 'radio group', 'choice', 'count'],
  props: [
    { name: 'label', type: 'string', description: 'The group’s accessible name.' },
    { name: 'value', type: 'string', description: 'The picked segment’s value.' },
    {
      name: 'options',
      type: "ReadonlyArray<{ value, label, count?, icon?, tip?, labelHidden?: 'always' | 'narrow' }>",
      description: 'One segment each; a count follows its label, an icon precedes it; labelHidden leaves the icon alone, always or in a narrow pane.',
    },
    { name: 'onPick', type: '(value) => M', description: 'The message a segment sends.' },
    { name: 'marker', type: 'string', description: 'The attribute each segment carries its value in; default data-segment.' },
    { name: 'choice', type: 'boolean', description: 'A radiogroup of radios (aria-checked) instead of pressed filter buttons.' },
  ],
  usage: "PanelParts.segmented(h, { label: 'Which sections', value, options: [{ value: 'all', label: 'All', count: 47 }], onPick })",
  examples: [
    {
      id: 'counts',
      label: 'A filter with counts',
      states: ['selected'],
      code: "PanelParts.segmented(h, { label: 'Which sections', value: 'all', options: [{ value: 'all', label: 'All', count: 47 }, { value: 'plugins', label: 'Plugins', count: 38 }], onPick })",
      render: (h, act) =>
        PanelParts.segmented(h, {
          label: 'Which sections',
          value: 'all',
          options: [
            { value: 'all', label: 'All', count: 47 },
            { value: 'harness', label: 'NOTREcode', count: 9 },
            { value: 'plugins', label: 'Plugins', count: 38 },
          ],
          onPick: value => act(`Picked ${value}`),
        }),
    },
    {
      id: 'choice',
      label: 'A form’s one-of choice',
      states: ['selected'],
      code: "PanelParts.segmented(h, { label: 'Theme', value: 'system', choice: true, options, onPick })",
      render: (h, act) =>
        PanelParts.segmented(h, {
          label: 'Theme',
          value: 'system',
          choice: true,
          options: [
            { value: 'light', label: 'Light' },
            { value: 'dark', label: 'Dark' },
            { value: 'system', label: 'System' },
          ],
          onPick: value => act(`Picked ${value}`),
        }),
    },
  ],
}
