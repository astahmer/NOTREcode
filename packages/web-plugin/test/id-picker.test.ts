import { assert, describe, it } from '@effect/vitest'
import { IdKinds, pickerOptions } from '../src/id-picker-component.ts'

/** The default setting control's picker (`@notrecode/web-plugin/id-picker-component`): its kinds and option order. */
describe('the id picker', () => {
  it('lists models, accounts and secrets, and offers a capable model before a blind one', () => {
    assert.deepStrictEqual([...IdKinds.literals], ['model', 'account', 'secret'])
    const options = pickerOptions({
      ids: {
        items: [
          { id: 'deepseek/deepseek-chat', label: 'deepseek/deepseek-chat', vision: false },
          { id: 'openai/gpt-5-mini', label: 'openai/gpt-5-mini', vision: true },
        ],
        headed: true,
        headingOf: id => id.slice(0, id.indexOf('/')),
        emptyLabel: 'No model',
      },
      value: '',
      requires: ['vision'],
      clearable: false,
    })
    assert.deepStrictEqual(
      options.map(option => [option.value, option.disabled === true]),
      [
        ['openai/gpt-5-mini', false],
        ['deepseek/deepseek-chat', true],
      ],
    )
  })
})
