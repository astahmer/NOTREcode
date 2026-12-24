import { type KitEntry, kitLayout } from './kit.ts'
import { switchControl } from './switch.ts'

export const switchKit: KitEntry = {
  id: 'switch',
  title: 'Switch',
  group: 'Forms',
  source: "import { switchControl } from '@notrecode/web-plugin/switch'",
  covers: ['@notrecode/web-plugin/switch'],
  description: "DSH's settings switch, a 32 × 18 track with its words before or after it; a 44 px target on a phone.",
  keywords: ['toggle', 'on off', 'checkbox'],
  props: [
    { name: 'id', type: 'string', description: 'The element id.' },
    { name: 'label', type: 'string', description: 'Its name, drawn when showLabel.' },
    { name: 'checked', type: 'boolean', description: 'On.' },
    { name: 'onToggle', type: 'Msg', description: 'The message a press sends.' },
    { name: 'showLabel', type: 'boolean', description: 'Draw the words beside the track.' },
    { name: 'labelAfter', type: 'boolean', default: 'false', description: 'Words after the track.' },
    { name: 'size', type: "'small' | 'touch'", description: 'small: a 26 × 14 track for a card header. touch: a 44 × 26 track under a finger.' },
    { name: 'disabled', type: 'boolean', default: 'false', description: 'Not pressable.' },
  ],
  usage: "switchControl(h, { id: 'show-account', label: 'Show this account', checked, onToggle: Message.Toggled(), showLabel: true })",
  examples: [
    {
      id: 'on-off',
      label: 'On and off',
      states: ['default', 'selected'],
      code: "switchControl(h, { id: 'kit-switch-on', label: 'Show this account', checked: true, onToggle, showLabel: true })",
      render: (h, act) =>
        h.div
          .class(kitLayout.column)
          .children(
            switchControl(h, { id: 'kit-switch-on', label: 'Show this account', checked: true, onToggle: act('Toggled Show this account'), showLabel: true }),
            switchControl(h, { id: 'kit-switch-off', label: 'Use for routing', checked: false, onToggle: act('Toggled Use for routing'), showLabel: true }),
          ),
    },
    {
      id: 'label-after',
      label: 'Words after the track',
      states: ['variant'],
      code: "switchControl(h, { id, label: 'Enable account', checked: true, onToggle, showLabel: true, labelAfter: true })",
      render: (h, act) =>
        switchControl(h, {
          id: 'kit-switch-after',
          label: 'Enable account',
          checked: true,
          onToggle: act('Toggled Enable account'),
          showLabel: true,
          labelAfter: true,
        }),
    },
    {
      id: 'disabled',
      label: 'Disabled',
      states: ['disabled'],
      code: "switchControl(h, { id, label: 'Managed by policy', checked: true, onToggle, showLabel: true, disabled: true })",
      render: (h, act) =>
        switchControl(h, {
          id: 'kit-switch-disabled',
          label: 'Managed by policy',
          checked: true,
          onToggle: act('Toggled Managed by policy'),
          showLabel: true,
          disabled: true,
        }),
    },
  ],
}
