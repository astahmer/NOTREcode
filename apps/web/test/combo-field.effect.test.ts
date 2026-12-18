// @vitest-environment happy-dom
import { Combobox, ComboboxEvents } from '@effect/ui-kit'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { describe, it } from '@effect/vitest'
import { ComboField, ComboFieldEvents } from '@notrecode/web-plugin/combo-field'
import { Effect } from 'effect'

/** The searchable select (owner 2026-12-18, the Policies tester's Account field): each row's provider mark, a search box, one event. */
describe('the combo field', () => {
  it.effect('shows the picked account with its mark, filters as typed, and reports a pick', () =>
    Effect.gen(function* () {
      const options = [
        { value: 'claude-work', label: 'Work', mark: { kind: 'claude' } },
        { value: 'ds-api', label: 'DeepSeek API', mark: { kind: 'api', provider: 'deepseek' } },
      ]
      const s = yield* HtmlScene.make(ComboField, {
        id: 'account',
        label: 'Account',
        value: 'claude-work',
        placeholder: 'Pick an account',
        search: 'Search accounts…',
        options,
      })
      s.expect(Locator.attr('id', 'account')).toHaveAttribute('aria-label', 'Account: Work')
      s.expect(Locator.attr('data-maker', 'claude')).toExist()
      s.childEmit(Combobox, 'combo', ComboboxEvents.RequestedOpen({ reason: 'trigger-press' }))
      s.expect(Locator.attr('data-combo-option')).toHaveCount(2)
      s.childEmit(Combobox, 'combo', ComboboxEvents.RequestedInputValue({ inputValue: 'deep', reason: 'input-change' }))
      s.expect(Locator.attr('data-combo-option')).toHaveCount(1)
      s.expect(Locator.attr('data-maker', 'deepseek')).toExist()
      s.childEmit(Combobox, 'combo', ComboboxEvents.RequestedInputValue({ inputValue: 'zzz', reason: 'input-change' }))
      s.expect(Locator.text('Nothing matches “zzz”.')).toExist()
      s.childEmit(Combobox, 'combo', ComboboxEvents.Picked({ value: 'ds-api', reason: 'item-press' })).emitted(ComboFieldEvents.Changed({ value: 'ds-api' }))
    }),
  )
})
