import { type KitEntry, kitLayout } from './kit.ts'
import { bandSlider, bandSliderWords } from './slider.ts'

export const sliderKit: KitEntry = {
  id: 'slider',
  title: 'Slider',
  group: 'Forms',
  source: "import { bandSlider } from '@notrecode/web-plugin/slider'",
  covers: ['@notrecode/web-plugin/slider', '@effect/ui-kit#Slider'],
  description:
    'Two numbers on one track: the floor and the ceiling of a band, as the running agents’ minimum and maximum. A finished gesture — the pointer let go, or one key — asks for both; a drag asks for nothing, and the thumbs cannot cross.',
  keywords: ['range', 'band', 'minimum', 'maximum', 'two thumbs', 'slider'],
  props: [
    { name: 'key', type: 'string', description: 'Unique in its view; the kit keeps the dragged and the focused thumb under it.' },
    { name: 'values', type: 'readonly [number, number | null]', description: 'What to draw: the caller’s draft while a thumb moves, else the stored pair.' },
    { name: 'stored', type: 'readonly [number, number | null]', description: 'What is saved today; a release is measured against it.' },
    { name: 'min', type: 'number', description: 'The bottom of the track, usually 0.' },
    {
      name: 'top',
      type: 'number',
      description: 'The highest honest number; the track grows to hold a larger stored one, and a null ceiling sits one step past it.',
    },
    { name: 'step', type: 'number', description: 'One key moves by this; 1 by default.' },
    { name: 'highAtLeast', type: 'number', description: 'The least the ceiling may be; 1 by default, since a maximum of 0 is not a maximum.' },
    { name: 'words', type: '{ off?: string; noLimit?: string }', description: 'What the ends read as; “Off” and “No limit”.' },
    { name: 'labels', type: 'readonly [string, string]', description: 'The two thumbs’ names, as a screen reader reads them.' },
    { name: 'onMove', type: '(values) => Msg', description: 'Each pair dragged or keyed to: the caller keeps it as a draft and draws it; nothing is written.' },
    { name: 'onCommit', type: '(write) => Msg', description: 'A finished gesture: only the numbers that changed, measured against stored.' },
    { name: 'disabled', type: 'boolean', description: 'Both thumbs take no press and no key.' },
  ],
  usage:
    "bandSlider(h, { key: 'agents', values: draft ?? stored, stored, min: 0, top: 20, labels: ['Minimum', 'Maximum'], onMove: values => Message.Drafted({ values }), onCommit: write => Message.BandSet({ write }) })",
  examples: [
    {
      id: 'off',
      label: 'Off: a floor of 0, no ceiling',
      states: ['default'],
      code: "bandSlider(h, { key: 'kit-slider-off', values: [0, null], min: 0, top: 20, labels: ['Minimum', 'Maximum'], onCommit })",
      render: (h, act) =>
        h.div.class(kitLayout.stack).children(
          bandSliderWords(h, { values: [0, null] }),
          bandSlider(h, {
            key: 'kit-slider-off',
            values: [0, null],
            min: 0,
            stored: [0, null],
            top: 20,
            labels: ['Minimum', 'Maximum'],
            onMove: () => act('Moved'),
            onCommit: write => act(`Committed ${String(write.low)} ${String(write.high)}`),
          }),
        ),
    },
    {
      id: 'band',
      label: 'A band with room',
      states: ['selected'],
      code: "bandSlider(h, { key: 'kit-slider-band', values: [10, 16], min: 0, top: 20, labels: ['Minimum', 'Maximum'], onCommit })",
      render: (h, act) =>
        h.div.class(kitLayout.stack).children(
          bandSliderWords(h, { values: [10, 16] }),
          bandSlider(h, {
            key: 'kit-slider-band',
            values: [10, 16],
            min: 0,
            stored: [10, 16],
            top: 20,
            labels: ['Minimum', 'Maximum'],
            onMove: () => act('Moved'),
            onCommit: write => act(`Committed ${String(write.low)} ${String(write.high)}`),
          }),
        ),
    },
    {
      id: 'at-maximum',
      label: 'Both thumbs at the top: the thumbs cannot cross',
      states: ['variant'],
      code: "bandSlider(h, { key: 'kit-slider-top', values: [20, 20], min: 0, top: 20, labels: ['Minimum', 'Maximum'], onCommit })",
      render: (h, act) =>
        h.div.class(kitLayout.stack).children(
          bandSliderWords(h, { values: [20, 20] }),
          bandSlider(h, {
            key: 'kit-slider-top',
            values: [20, 20],
            min: 0,
            stored: [20, 20],
            top: 20,
            labels: ['Minimum', 'Maximum'],
            onMove: () => act('Moved'),
            onCommit: write => act(`Committed ${String(write.low)} ${String(write.high)}`),
          }),
        ),
    },
    {
      id: 'disabled',
      label: 'Disabled',
      states: ['disabled'],
      code: "bandSlider(h, { key: 'kit-slider-disabled', values: [4, 8], min: 0, top: 20, labels: ['Minimum', 'Maximum'], onCommit, disabled: true })",
      render: (h, act) =>
        h.div.class(kitLayout.stack).children(
          bandSliderWords(h, { values: [4, 8] }),
          bandSlider(h, {
            key: 'kit-slider-disabled',
            values: [4, 8],
            min: 0,
            stored: [4, 8],
            top: 20,
            labels: ['Minimum', 'Maximum'],
            onMove: () => act('Moved'),
            onCommit: write => act(`Committed ${String(write.low)} ${String(write.high)}`),
            disabled: true,
          }),
        ),
    },
    {
      id: 'no-limit',
      label: 'No limit, with a floor of 6',
      states: ['long'],
      code: "bandSlider(h, { key: 'kit-slider-no-limit', values: [6, null], min: 0, top: 20, labels: ['Minimum', 'Maximum'], onMove, onCommit })",
      render: (h, act) =>
        h.div.class(kitLayout.stack).children(
          bandSliderWords(h, { values: [6, null] }),
          bandSlider(h, {
            key: 'kit-slider-no-limit',
            values: [6, null],
            min: 0,
            stored: [6, null],
            top: 20,
            labels: ['Minimum', 'Maximum'],
            onMove: () => act('Moved'),
            onCommit: write => act(`Committed ${String(write.low)} ${String(write.high)}`),
          }),
        ),
    },
  ],
}
