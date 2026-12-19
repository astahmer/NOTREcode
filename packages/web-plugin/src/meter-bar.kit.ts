import { type KitEntry, kitLayout } from './kit.ts'
import { meterBar } from './meter-bar.ts'

export const meterBarKit: KitEntry = {
  id: 'meter-bar',
  title: 'Meter bar',
  group: 'Display',
  source: "import { meterBar } from '@notrecode/web-plugin/meter-bar'",
  covers: ['@notrecode/web-plugin/meter-bar'],
  description: 'A quantity against its limit as a thin bar: spend against a budget, a quota window, disk used, sub-items done.',
  keywords: ['meter', 'progress', 'bar', 'quota', 'usage'],
  props: [
    { name: 'value', type: 'number', description: 'Clamped to 0..max.' },
    { name: 'max', type: 'number', description: 'Default 100.' },
    { name: 'role', type: "'meter' | 'progressbar'", description: 'progressbar for work toward done.' },
    { name: 'label', type: 'string', description: 'The accessible name.' },
    { name: 'tone', type: "'neutral' | 'accent' | 'warning' | 'danger' | 'auto'", description: 'auto reads value/max against the thresholds.' },
    { name: 'thresholds', type: '{ warning: number; danger: number }', description: 'Shares of max for auto; default 0.8 and 1.' },
    { name: 'size', type: "'sm' | 'md'", description: '4 px or 6 px track.' },
  ],
  usage: "meterBar(h, { value: 42, label: 'Disk used', tone: 'auto' })",
  examples: [
    {
      id: 'tones',
      label: 'Tones',
      states: ['default', 'variant'],
      code: "meterBar(h, { value: 60, label: 'Spent', tone: 'accent' })",
      render: h =>
        h.div
          .class(kitLayout.column)
          .children(
            meterBar(h, { value: 40, label: 'Neutral' }),
            meterBar(h, { value: 60, label: 'Accent', tone: 'accent' }),
            meterBar(h, { value: 85, label: 'Warning', tone: 'warning' }),
            meterBar(h, { value: 100, label: 'Danger', tone: 'danger' }),
          ),
    },
    {
      id: 'auto',
      label: 'Auto: warning from 80%, danger at 100%',
      states: ['variant'],
      code: "meterBar(h, { value: spent, max: limit, label: 'Budget spent', tone: 'auto', size: 'md' })",
      render: h =>
        h.div
          .class(kitLayout.column)
          .children(
            meterBar(h, { value: 79, label: '79%', tone: 'auto', size: 'md' }),
            meterBar(h, { value: 80, label: '80%', tone: 'auto', size: 'md' }),
            meterBar(h, { value: 130, label: '130%', tone: 'auto', size: 'md' }),
          ),
    },
    {
      id: 'progress',
      label: 'Progress: sub-items done',
      states: ['default'],
      code: "meterBar(h, { value: 3, max: 7, role: 'progressbar', label: 'Sub-items done', tone: 'accent' })",
      render: h => meterBar(h, { value: 3, max: 7, role: 'progressbar', label: 'Sub-items done', tone: 'accent' }),
    },
  ],
}
