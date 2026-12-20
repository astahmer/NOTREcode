// @vitest-environment happy-dom
import { HtmlScene } from '@effect/ui/html/testing'
import { Combobox, ComboboxEvents } from '@effect/ui-kit'
import { Locator } from '@effect/ui/testing'
import { describe, it } from '@effect/vitest'
import { IslandEvents } from '@notrecode/web-plugin'
import { Effect } from 'effect'
import type { SecretEntry } from '../src/ui/secret-entries.ts'
import { LoadPickerParams, ReadPickable, SecretPickerMessage, SecretPickerNoDeps, StorePicked } from '../src/ui/secret-picker.ts'

/**
 * The control every `secret:ALIAS` field draws (Schema format `secret-ref`): the alias and whether it is set, a pick of
 * another, "No secret" to take it back out, and "New secret…" which stores once and picks. A pick reaches the settings
 * form as `SettingChanged`; the pasted value never stays in the control.
 */

const now = Date.UTC(2026, 11, 13, 12, 0, 0)

const entry = (fields: Partial<SecretEntry> & Pick<SecretEntry, 'alias'>): SecretEntry => ({
  variable: `NOTRECODE_SECRET_${fields.alias}`,
  state: 'set',
  store: 'env',
  scopes: ['global'],
  uses: [],
  createdAt: null,
  updatedAt: null,
  lastUsedAt: null,
  ...fields,
})

const rows = [
  entry({ alias: 'VAPID_KEY', state: 'missing', store: null }),
  entry({ alias: 'ANTHROPIC_API_KEY', uses: [{ source: 'accounts', where: 'accounts.acc_7' }], updatedAt: now - 120 * 60_000, lastUsedAt: now - 5 * 60_000 }),
  entry({ alias: 'TYPESAFE_API_KEY', uses: [{ source: 'installation', where: 'plugins.builtin.decide.config.jev.credential' }] }),
]

/** The control as a settings form draws it for `inbox.webPush.vapidKey` holding `alias` (`''`: an empty field). */
const field = (alias: string) =>
  Effect.map(HtmlScene.make(SecretPickerNoDeps, {}), s =>
    s
      .resolve(
        LoadPickerParams,
        SecretPickerMessage.ParamsRead({ params: { id: 'setting-inbox-webPush-vapidKey', setting: 'inbox.webPush.vapidKey', label: 'Vapid key', alias } }),
      )
      .resolve(ReadPickable, SecretPickerMessage.Loaded({ entries: rows, now })),
  )

const trigger = Locator.attr('data-secret-control', 'inbox.webPush.vapidKey')
const picked = (value: string) => ComboboxEvents.Picked({ value, reason: 'item-press' })
const filtered = (inputValue: string) => ComboboxEvents.RequestedInputValue({ inputValue, reason: 'input-change' })

describe('the secret:ALIAS field control', () => {
  it.effect('scene: shows the alias and whether it is set, then picks another one', () =>
    Effect.gen(function* () {
      const s = yield* field('VAPID_KEY')
      s.expect(trigger)
        .toHaveAttribute('data-secret-state', 'missing')
        .expect(trigger)
        .toHaveText(/VAPID_KEY.*Missing/)
        .click(trigger)
        .expect(Locator.attr('data-secret-option', 'VAPID_KEY'))
        .toHaveAttribute('aria-selected', 'true')
        .childEmit(Combobox, 'secret-options', picked('ANTHROPIC_API_KEY'))
        .emitted(IslandEvents.SettingChanged({ value: 'secret:ANTHROPIC_API_KEY' }))
        .expect(Locator.attr('data-secret-picker'))
        .toBeAbsent()
    }),
  )

  it.effect('scene: an empty field reads Choose a secret, and No secret takes a set one back out', () =>
    Effect.gen(function* () {
      const empty = yield* field('')
      empty
        .expect(trigger)
        .toHaveText(/Choose a secret/)
        .click(trigger)
        .expect(Locator.attr('data-secret-option-none'))
        .toBeAbsent()
      const set = yield* field('ANTHROPIC_API_KEY')
      set
        .click(trigger)
        .expect(Locator.attr('data-secret-option-none'))
        .toExist()
        .childEmit(Combobox, 'secret-options', picked(':none'))
        .emitted(IslandEvents.SettingChanged({ value: null }))
    }),
  )

  it.effect('scene: New secret… is named after the setting, stores once, picks it, and the value leaves the control', () =>
    Effect.gen(function* () {
      const s = yield* field('')
      s.click(trigger)
        .expect(Locator.attr('data-secret-new'))
        .toExist()
        .childEmit(Combobox, 'secret-options', picked(':new'))
        .expect(Locator.attr('data-secret-name'))
        .toHaveValue('VAPID_KEY')
        .expect(Locator.attr('data-secret-value'))
        .toHaveAttribute('type', 'password')
        .type(Locator.attr('data-secret-value'), 'tok-3f9a-very-secret')
        .submit(Locator.attr('data-secret-form', ''))
        .resolve(StorePicked, SecretPickerMessage.Stored({ alias: 'VAPID_KEY' }))
        .emitted(IslandEvents.SettingChanged({ value: 'secret:VAPID_KEY' }))
        .expect(Locator.attr('data-secret-value'))
        .toBeAbsent()
        .expect(trigger)
        .toHaveAttribute('data-secret-state', 'set')
    }),
  )

  it.effect('scene: names each key’s store, the settings that use it and when; the filter narrows and a pick picks', () =>
    Effect.gen(function* () {
      const s = yield* field('')
      s.click(trigger)
        .expect(Locator.attr('data-secret-option', 'ANTHROPIC_API_KEY'))
        .toHaveText(/env.*Used by accounts\.acc_7.*Updated 2h ago · Used 5m ago/)
        .expect(Locator.attr('data-secret-option', 'TYPESAFE_API_KEY'))
        .toHaveText(/Used by decide\.jev\.credential.*Never used/)
        .childEmit(Combobox, 'secret-options', filtered('jev'))
        .expect(Locator.attr('data-secret-option'))
        .toHaveCount(1)
        .expect(Locator.attr('data-secret-filter'))
        .toHaveValue('jev')
        .childEmit(Combobox, 'secret-options', filtered(''))
        .expect(Locator.attr('data-secret-option'))
        .toHaveCount(3)
        .childEmit(Combobox, 'secret-options', picked('ANTHROPIC_API_KEY'))
        .emitted(IslandEvents.SettingChanged({ value: 'secret:ANTHROPIC_API_KEY' }))
    }),
  )

  it.effect('scene: two fields keep their own list open and their own filter', () =>
    Effect.gen(function* () {
      const first = yield* field('')
      const second = yield* field('ANTHROPIC_API_KEY')
      first.click(trigger).childEmit(Combobox, 'secret-options', filtered('jev')).expect(Locator.attr('data-secret-option')).toHaveCount(1)
      second.expect(Locator.attr('data-secret-picker')).toBeAbsent().click(trigger).expect(Locator.attr('data-secret-option')).toHaveCount(3)
    }),
  )
})
