import { UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Checkbox, RadioGroup } from '@effect/ui-kit'
import { css } from '@notrecode/design/css'
import { Schema } from 'effect'
import { choiceMark } from './choice-mark.ts'
import { KitAction, type KitEntry, kitLayout } from './kit.ts'

const row = css.class({
  display: 'flex',
  alignItems: 'center',
  gap: 1,
  minHeight: '32px',
  paddingInline: 1,
  borderWidth: 0,
  borderRadius: 'sm',
  backgroundColor: 'transparent',
  color: 'fg',
  font: 'inherit',
  fontSize: 'sm',
  cursor: 'pointer',
  _hover: { backgroundColor: 'bg-hover' },
  _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus' },
  phone: { minHeight: '44px' },
})

const storage = ['SQLite', 'libSQL', 'Postgres']
const NoProps = Schema.Struct({})
const acted = (label: string) => KitAction.Acted({ label })
const RadioMessage = UiSchema.TaggedEnum({ Picked: { value: Schema.String } })
const CheckboxMessage = UiSchema.TaggedEnum({ Toggled: { value: Schema.String } })

const RadioDemo = Html.component({
  name: 'KitChoiceRadioDemo',
  props: NoProps,
  model: Schema.Struct({ value: Schema.String }),
  message: RadioMessage,
  events: KitAction,
}).make({
  init: () => ({ value: 'SQLite' }),
  update: { Picked: ($, { value }) => $.evolve({ value }).emit(acted(`Picked ${value}`)) },
  view: (h, model) =>
    RadioGroup(h, {
      key: 'kit-choice-radio',
      props: { value: model.value, items: storage.map(value => ({ value })) },
      onEmit: { Picked: ({ value }) => RadioMessage.Picked({ value }) },
      view: group =>
        group
          .root(h.div.class(kitLayout.column).attr('aria-label', 'Storage'))
          .children(
            ...storage.map(value =>
              group
                .radio({ element: h.button.key(value).class(row), value })
                .children(group.indicator({ element: h.span.class(choiceMark.radio), value, keepMounted: true }), value),
            ),
          ),
    }),
})

const CheckboxDemo = Html.component({
  name: 'KitChoiceCheckboxDemo',
  props: NoProps,
  model: Schema.Struct({ picked: Schema.Array(Schema.String) }),
  message: CheckboxMessage,
  events: KitAction,
}).make({
  init: () => ({ picked: ['Node'] }),
  update: {
    Toggled: ($, { value }) =>
      $.evolve({ picked: $.model.picked.includes(value) ? $.model.picked.filter(each => each !== value) : [...$.model.picked, value] }).emit(
        acted(`Toggled ${value}`),
      ),
  },
  view: (h, model) =>
    h.div.class(kitLayout.column).children(
      ...['Node', 'Bun', 'Deno'].map(value =>
        Checkbox(h, {
          key: `kit-choice-${value}`,
          props: { checked: model.picked.includes(value) },
          onEmit: { Toggled: () => CheckboxMessage.Toggled({ value }) },
          view: checkbox => checkbox.root(h.button.class(row)).children(checkbox.indicator(h.span.class(choiceMark.box)), value),
        }),
      ),
    ),
})

export const choiceMarkKit: KitEntry = {
  id: 'choice-mark',
  title: 'Radio and checkbox rows',
  group: 'Forms',
  source: "import { choiceMark } from '@notrecode/web-plugin/choice-mark'",
  covers: ['@notrecode/web-plugin/choice-mark', '@effect/ui-kit#RadioGroup', '@effect/ui-kit#Checkbox'],
  description:
    "The kit's RadioGroup and Checkbox with the native checkbox's look on their indicator: a 16 px box or ring, the field's edge, the switch's on fill.",
  keywords: ['radio', 'checkbox', 'choice', 'option', 'pick', 'multi-select'],
  props: [
    { name: 'choiceMark.radio', type: 'class', description: 'On a RadioGroup indicator with keepMounted: a ring, filled once checked.' },
    { name: 'choiceMark.box', type: 'class', description: 'On a Checkbox indicator: a box with a check once checked.' },
  ],
  usage:
    'RadioGroup(h, { key, props: { value, items }, onEmit: { Picked }, view: group => group.root(h.div).children(items.map(({ value }) => group.radio({ element: h.button, value }).children(group.indicator({ element: h.span.class(choiceMark.radio), value, keepMounted: true }), value))) })',
  examples: [
    {
      id: 'radio',
      label: 'One of several',
      states: ['default', 'selected'],
      code: 'group.radio({ element: h.button, value }).children(group.indicator({ element: h.span.class(choiceMark.radio), value, keepMounted: true }), value)',
      render: (h, act) => RadioDemo(h, { key: 'kit-choice-radio-demo', props: {}, onEmit: event => act(event.label) }),
    },
    {
      id: 'checkbox',
      label: 'Several at once',
      states: ['default', 'selected'],
      code: 'checkbox.root(h.button).children(checkbox.indicator(h.span.class(choiceMark.box)), label)',
      render: (h, act) => CheckboxDemo(h, { key: 'kit-choice-checkbox-demo', props: {}, onEmit: event => act(event.label) }),
    },
  ],
}
