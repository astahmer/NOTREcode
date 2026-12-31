// @vitest-environment happy-dom
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Redacted } from 'effect'
import type { PhonePinStatus } from '../src/contracts.ts'
import PhoneLockIsland, {
  ClearPhoneLock,
  LoadPhoneLock,
  PhoneLockSettings,
  PhoneLockSettingsMessage,
  PhoneLockSettingsNoDeps,
  SavePhoneLock,
} from '../src/ui/phone-lock.ts'
import { phoneLockSettingsSection } from '../src/ui-metadata.ts'
import { PhoneLockMessage, PhoneLockNoDeps, UnlockPhone } from '../src/web/phone-lock-page.ts'

const button = (name: string) => HtmlLocator.role('button', { name })
const field = (id: string) => Locator.attr('id', id)
const secret = (value: string) => Redacted.make(value)
const status = (over: Partial<PhonePinStatus>): PhonePinStatus => ({
  offered: true,
  phone: true,
  configured: false,
  locked: false,
  afterMinutes: 5,
  locksInMillis: null,
  retryInMillis: 0,
  ...over,
})
const loaded = (over: Partial<PhonePinStatus>) => PhoneLockSettingsMessage.Loaded({ status: status(over) })

describe('the PIN screen', () => {
  it.effect('the fourth digit sends the PIN; a wrong one empties the field and says what to do', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(PhoneLockNoDeps, { token: 'held', error: '' })
      s.type(field('phone-lock-pin'), '12a3')
        .expect(HtmlLocator.role('alert'))
        .toBeAbsent()
        .type(field('phone-lock-pin'), '1234')
        .expectExact(UnlockPhone.make({ token: secret('held'), pin: secret('1234') }))
        .resolve(UnlockPhone, PhoneLockMessage.Refused({ message: 'that PIN is not right', hint: 'Forgot it?' }))
        .expect(HtmlLocator.role('alert'))
        .toHaveText('that PIN is not right')
        .expect(Locator.text('Forgot it?'))
        .toExist()
        .expect(field('phone-lock-pin'))
        .toHaveValue('')
    }),
  )
})

describe('Settings › Phone lock', () => {
  it('is listed by web-auth and drawn by its island', () => {
    assert.deepInclude(phoneLockSettingsSection, { plugin: 'web-auth', id: 'phone-lock', category: 'people' })
    assert.deepStrictEqual(phoneLockSettingsSection.source, { _tag: 'Island', module: '@notrecode/web-auth/ui/phone-lock' })
    assert.strictEqual(PhoneLockIsland.component, PhoneLockSettings)
  })

  it.effect('it is off until a PIN is typed twice, with the minutes the person chose', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(PhoneLockSettingsNoDeps, {})
      s.resolve(LoadPhoneLock, loaded({}))
        .expect(field('phone-lock-state'))
        .toHaveText('Disabled: your phones never ask for a PIN.')
        .expect(field('phone-lock-limits'))
        .toHaveText(
          'What it does not cover: a browser that presents itself as a desktop browser is not locked, even on a phone, and a desktop browser signed in as you can change or remove the PIN without typing it.',
        )
        .expect(field('phone-lock-current'))
        .toBeAbsent()
        .type(field('phone-lock-new'), '1234')
        .type(field('phone-lock-again'), '1243')
        .submit(field('phone-lock-form'))
        .expect(HtmlLocator.role('alert'))
        .toHaveText('The two PINs differ. Type the same four digits twice.')
        .type(field('phone-lock-again'), '1234')
        .type(field('phone-lock-minutes'), '10')
        .submit(field('phone-lock-form'))
        .expectExact(SavePhoneLock.make({ pin: secret('1234'), current: secret(''), afterMinutes: 10 }))
        .resolve(SavePhoneLock, PhoneLockSettingsMessage.Saved({ status: status({ configured: true, afterMinutes: 10 }), notice: 'Saved.' }))
        .expect(field('phone-lock-state'))
        .toHaveText('Enabled: your phones lock after 10 minutes unused.')
        .expect(field('phone-lock-new'))
        .toHaveValue('')
    }),
  )

  it.effect('a phone proves the current PIN before turning it off', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(PhoneLockSettingsNoDeps, {})
      s.resolve(LoadPhoneLock, loaded({ configured: true }))
        .click(button('Disable'))
        .expect(HtmlLocator.role('alert'))
        .toHaveText('Type your current PIN to change the phone lock.')
        .type(field('phone-lock-current'), '1234')
        .click(button('Disable'))
        .expectExact(ClearPhoneLock.make({ current: secret('1234') }))
        .resolve(ClearPhoneLock, PhoneLockSettingsMessage.Saved({ status: status({}), notice: 'The phone lock is off.' }))
        .expect(button('Enable'))
        .toExist()
    }),
  )

  it.effect('a computer turns off a forgotten PIN without it, and has no Lock now', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(PhoneLockSettingsNoDeps, {})
      s.resolve(LoadPhoneLock, loaded({ configured: true, phone: false }))
        .expect(button('Lock now'))
        .toBeAbsent()
        .click(button('Disable'))
        .expectExact(ClearPhoneLock.make({ current: secret('') }))
        .resolve(ClearPhoneLock, PhoneLockSettingsMessage.Failed({ message: 'could not reach this server. Check the connection.' }))
        .expect(HtmlLocator.role('alert'))
        .toExist()
        .expect(button('Disable'))
        .toExist()
    }),
  )

  it.effect('a guest and a browser without a sign-in are told why there is no form', () =>
    Effect.gen(function* () {
      const guest = yield* HtmlScene.make(PhoneLockSettingsNoDeps, {})
      guest
        .resolve(LoadPhoneLock, loaded({ offered: false }))
        .expect(field('phone-lock-guest'))
        .toExist()
        .expect(field('phone-lock-form'))
        .toBeAbsent()
      const local = yield* HtmlScene.make(PhoneLockSettingsNoDeps, {})
      local
        .resolve(LoadPhoneLock, PhoneLockSettingsMessage.NoSession())
        .expect(field('phone-lock-none'))
        .toExist()
        .expect(field('phone-lock-form'))
        .toBeAbsent()
    }),
  )
})
