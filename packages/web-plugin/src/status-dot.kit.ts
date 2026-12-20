import { type KitEntry, kitLayout } from './kit.ts'
import { statusDot } from './status-dot.ts'

const tones = ['neutral', 'accent', 'success', 'warning', 'danger', 'live', 'unknown'] as const

export const statusDotKit: KitEntry = {
  id: 'status-dot',
  title: 'Status dot',
  group: 'Display',
  source: "import { statusDot } from '@notrecode/web-plugin/status-dot'",
  covers: ['@notrecode/web-plugin/status-dot'],
  description: 'An 8 px dot that carries a row’s state colour; only live pulses, and unknown is hollow.',
  keywords: ['dot', 'status', 'health', 'state', 'indicator'],
  props: [
    { name: 'statusDot.<tone>', type: "'neutral' | 'accent' | 'success' | 'warning' | 'danger' | 'live' | 'unknown'", description: 'The class for one tone.' },
  ],
  usage: "h.span.class(statusDot.success).attr('aria-hidden', 'true')",
  examples: [
    {
      id: 'tones',
      label: 'Every tone',
      states: ['variant'],
      code: "h.span.class(statusDot.danger).attr('aria-hidden', 'true')",
      render: h =>
        h.div.class(kitLayout.row).children(...tones.flatMap(tone => [h.span.class(statusDot[tone]).attr('aria-hidden', 'true'), h.span.children(tone)])),
    },
  ],
}
