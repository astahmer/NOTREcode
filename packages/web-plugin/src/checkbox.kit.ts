import { css } from '@notrecode/design/css'
import { type KitEntry, kitLayout } from './kit.ts'

const line = css.class({ display: 'inline-flex', alignItems: 'center', gap: 1, fontSize: 'sm', cursor: 'pointer', phone: { minHeight: 'tap' } })

export const checkboxKit: KitEntry = {
  id: 'checkbox',
  title: 'Checkbox',
  group: 'Forms',
  source: "h.input.attr('type', 'checkbox') // painted by the design preset; no import",
  covers: [],
  description:
    "DSH's checkbox: a 16 px box with the field's edge, the switch's on fill and a check when ticked, a dash when mixed. Any native checkbox without a class of its own is drawn this way, in light and dark.",
  keywords: ['check', 'tick', 'select', 'multi-select'],
  props: [
    { name: 'checked', type: 'boolean', description: 'Ticked.' },
    { name: 'indeterminate', type: 'boolean (DOM property)', description: 'Mixed: some of a group ticked; drawn as a dash.' },
    { name: 'disabled', type: 'boolean', default: 'false', description: 'Not pressable, half opacity.' },
  ],
  usage: "h.label.children(h.input.attr('type', 'checkbox').checked(on).on('change', () => Message.Toggled()), 'Saved layouts')",
  examples: [
    {
      id: 'ticked-unticked',
      label: 'Ticked and unticked',
      states: ['default', 'selected'],
      code: "h.label.children(h.input.attr('type', 'checkbox').checked(true).on('change', onToggle), 'Saved layouts')",
      render: (h, act) =>
        h.div.class(kitLayout.column).children(
          h.label.class(line).children(
            h.input
              .attr('type', 'checkbox')
              .attr('id', 'kit-checkbox-on')
              .checked(true)
              .on('change', () => act('Toggled Saved layouts')),
            'Saved layouts',
          ),
          h.label.class(line).children(
            h.input
              .attr('type', 'checkbox')
              .attr('id', 'kit-checkbox-off')
              .checked(false)
              .on('change', () => act('Toggled Packs')),
            'Packs',
          ),
        ),
    },
    {
      id: 'disabled',
      label: 'Disabled, ticked and unticked',
      states: ['disabled'],
      code: "h.label.children(h.input.attr('type', 'checkbox').checked(true).disabled(true), 'Settings')",
      render: h =>
        h.div
          .class(kitLayout.row)
          .children(
            h.label.class(line).children(h.input.attr('type', 'checkbox').attr('id', 'kit-checkbox-disabled-on').checked(true).disabled(true), 'Settings'),
            h.label.class(line).children(h.input.attr('type', 'checkbox').attr('id', 'kit-checkbox-disabled-off').checked(false).disabled(true), 'Secrets'),
          ),
    },
  ],
}
