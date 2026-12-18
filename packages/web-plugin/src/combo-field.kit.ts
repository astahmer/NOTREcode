import { ComboField } from './combo-field.ts'
import { type KitEntry } from './kit.ts'

const accounts = [
  { value: 'claude-work', label: 'Claude (work)', mark: { kind: 'claude' } },
  { value: 'codex-personal', label: 'Codex (personal)', mark: { kind: 'codex' } },
  { value: 'opencode-go', label: 'OpenCode Go', mark: { kind: 'opencode' } },
  { value: 'deepseek-key', label: 'DeepSeek API key', mark: { kind: 'api', provider: 'deepseek' } },
]

export const comboFieldKit: KitEntry = {
  id: 'combo-field',
  title: 'Combo field',
  group: 'Forms',
  source: "import { ComboField } from '@notrecode/web-plugin/combo-field'",
  covers: ['@notrecode/web-plugin/combo-field', '@effect/ui-kit#Combobox'],
  description: "One choice from a list worth searching, each row with its provider's mark: the kit's Combobox drawn as Select field. A pick emits Changed.",
  keywords: ['combobox', 'picker', 'search', 'account', 'provider', 'autocomplete'],
  props: [
    { name: 'id', type: 'string', description: 'The trigger id; a label points at it.' },
    { name: 'label', type: 'string', description: 'Its accessible name.' },
    { name: 'value', type: 'string', description: 'The chosen option.' },
    { name: 'options', type: 'ReadonlyArray<{ value, label, mark?: { kind?, provider? } }>', description: 'The choices; mark names the provider brand.' },
    { name: 'placeholder', type: 'string', description: 'What the trigger says while value is empty.' },
    { name: 'search', type: 'string', description: "The search box's placeholder." },
    { name: 'emptyLabel', type: 'string', description: 'A first row that clears the value, for an optional field.' },
  ],
  usage:
    "ComboField(h, { key: 'account', props: { id: 'account', label: 'Account', value, options, placeholder: 'Pick an account', search: 'Search accounts…' }, onEmit: ({ value }) => Message.Picked({ value }) })",
  examples: [
    {
      id: 'accounts',
      label: 'AI accounts',
      states: ['default'],
      code: "ComboField(h, { key: 'account', props: { id: 'account', label: 'Account', value: 'claude-work', options, placeholder: 'Pick an account', search: 'Search accounts…' }, onEmit })",
      render: (h, act) =>
        ComboField(h, {
          key: 'kit-combo-field',
          props: {
            id: 'kit-combo-field',
            label: 'Account',
            value: 'claude-work',
            options: accounts,
            placeholder: 'Pick an account',
            search: 'Search accounts…',
          },
          onEmit: ({ value }) => act(`Picked ${value}`),
        }),
    },
    {
      id: 'empty',
      label: 'Optional, empty',
      states: ['empty'],
      code: "ComboField(h, { key, props: { id, label: 'Account', value: '', options, placeholder: 'Any account', search: 'Search accounts…', emptyLabel: 'Any account' }, onEmit })",
      render: (h, act) =>
        ComboField(h, {
          key: 'kit-combo-field-empty',
          props: {
            id: 'kit-combo-field-empty',
            label: 'Account',
            value: '',
            options: accounts,
            placeholder: 'Any account',
            search: 'Search accounts…',
            emptyLabel: 'Any account',
          },
          onEmit: ({ value }) => act(`Picked ${value}`),
        }),
    },
  ],
}
