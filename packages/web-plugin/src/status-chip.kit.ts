import { iconMasks } from './icons.ts'
import { type KitEntry, kitLayout } from './kit.ts'
import { statusChip } from './status-chip.ts'

export const statusChipKit: KitEntry = {
  id: 'status-chip',
  title: 'Status chip',
  group: 'Actions',
  source: "import { statusChip } from '@notrecode/web-plugin/status-chip'",
  covers: ['@notrecode/web-plugin/status-chip'],
  description:
    "DSH's quiet status-bar segment: 20 px, a 12 px icon and a few muted words, a hover fill. Every chip in the status bar draws it, so the bar reads as one line.",
  keywords: ['status bar', 'chip', 'segment', 'footer'],
  props: [
    {
      name: 'chip',
      type: 'class',
      description: 'The segment: no border, a hover fill on a button or link; data-tone="accent" | "warning" | "danger" tints it.',
    },
    { name: 'icon', type: 'class', description: 'The 12 px icon box; join a class that sets maskImage.' },
    { name: 'floating', type: 'class', description: 'The positioner or top-layer dialog of the list a chip opens: draws nothing.' },
  ],
  usage:
    "h.button.attr('type', 'button').class(statusChip.chip).children(h.span.class(statusChip.icon, iconMasks.download).attr('aria-hidden', 'true'), 'Update · 2')",
  examples: [
    {
      id: 'segments',
      label: 'Segments side by side',
      states: ['variant'],
      code: "h.button.attr('type', 'button').class(statusChip.chip).children(h.span.class(statusChip.icon, iconMasks.download).attr('aria-hidden', 'true'), 'Update · 2')",
      render: (h, act) =>
        h.div
          .class(kitLayout.row)
          .children(
            h.button
              .attr('type', 'button')
              .class(statusChip.chip)
              .on('click', act('Pressed Update · 2'))
              .children(h.span.class(statusChip.icon, iconMasks.download).attr('aria-hidden', 'true'), 'Update · 2'),
            h.button
              .attr('type', 'button')
              .class(statusChip.chip)
              .on('click', act('Pressed 3 hosts'))
              .children(h.span.class(statusChip.icon, iconMasks.globe).attr('aria-hidden', 'true'), '3 hosts'),
            h.span.class(statusChip.chip).attr('data-tone', 'warning').children('Upstream · 4'),
          ),
    },
  ],
}
