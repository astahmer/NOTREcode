import { type KitEntry } from './kit.ts'
import { SelectField } from './select-field.ts'

const models = [
  { value: 'claude/opus', label: 'Claude Opus' },
  { value: 'codex/sol', label: 'GPT Sol' },
  { value: 'deepseek/flash', label: 'DeepSeek Flash' },
]

export const selectFieldKit: KitEntry = {
  id: 'select-field',
  title: 'Select field',
  group: 'Forms',
  source: "import { SelectField } from '@notrecode/web-plugin/select-field'",
  covers: ['@notrecode/web-plugin/select-field', '@effect/ui-kit#Select'],
  description: "One choice from a short list: the kit's Select with NOTREcode's trigger, popup and check. The value is the caller's; a pick emits Changed.",
  keywords: ['dropdown', 'picker', 'choose', 'option'],
  props: [
    { name: 'id', type: 'string', description: 'The trigger id; a label points at it.' },
    { name: 'label', type: 'string', description: 'Its accessible name.' },
    { name: 'value', type: 'string', description: 'The chosen option.' },
    { name: 'options', type: 'ReadonlyArray<{ value, label, title? }>', description: 'The choices; a title is the tip an option shows on hover.' },
    { name: 'placeholder', type: 'string', description: 'What the trigger says while value names no option.' },
    { name: 'wide', type: 'boolean', default: 'false', description: 'As wide as its container.' },
    { name: 'disabled', type: 'boolean', default: 'false', description: 'Not openable.' },
    { name: 'icon', type: 'string', description: 'An icon mask drawn before the value: what the select picks.' },
  ],
  usage: "SelectField(h, { key: 'model', props: { id: 'model', label: 'Model', value, options }, onEmit: ({ value }) => Message.Picked({ value }) })",
  examples: [
    {
      id: 'default',
      label: 'Default',
      states: ['default'],
      code: "SelectField(h, { key: 'model', props: { id: 'model', label: 'Model', value: 'claude/opus', options }, onEmit: ({ value }) => Message.Picked({ value }) })",
      render: (h, act) =>
        SelectField(h, {
          key: 'kit-select',
          props: { id: 'kit-select', label: 'Model', value: 'claude/opus', options: models },
          onEmit: ({ value }) => act(`Picked ${value}`),
        }),
    },
    {
      id: 'placeholder',
      label: 'Placeholder, wide',
      states: ['empty'],
      code: "SelectField(h, { key, props: { id, label: 'Model', value: '', placeholder: 'Pick a model', wide: true, options }, onEmit })",
      render: (h, act) =>
        SelectField(h, {
          key: 'kit-select-empty',
          props: { id: 'kit-select-empty', label: 'Model', value: '', placeholder: 'Pick a model', wide: true, options: models },
          onEmit: ({ value }) => act(`Picked ${value}`),
        }),
    },
    {
      id: 'icon',
      label: 'Icon, option tips',
      states: ['default'],
      code: "SelectField(h, { key, props: { id, label: 'Project folder', icon: 'folder', value, options: [{ value, label, title: path }] }, onEmit })",
      render: (h, act) =>
        SelectField(h, {
          key: 'kit-select-icon',
          props: {
            id: 'kit-select-icon',
            label: 'Project folder',
            icon: 'folder',
            value: '/srv/app',
            options: [
              { value: '/srv/app', label: 'app', title: '/srv/app' },
              { value: '/srv/docs', label: 'docs', title: '/srv/docs' },
            ],
          },
          onEmit: ({ value }) => act(`Picked ${value}`),
        }),
    },
    {
      id: 'disabled',
      label: 'Disabled',
      states: ['disabled'],
      code: "SelectField(h, { key, props: { id, label: 'Model', value, options, disabled: true }, onEmit })",
      render: (h, act) =>
        SelectField(h, {
          key: 'kit-select-disabled',
          props: { id: 'kit-select-disabled', label: 'Model', value: 'codex/sol', options: models, disabled: true },
          onEmit: ({ value }) => act(`Picked ${value}`),
        }),
    },
  ],
}
