// @vitest-environment happy-dom
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import type { Device } from '../src/contracts.ts'
import { Effect } from 'effect'
import {
  AskMakeMine,
  AskRevoke,
  AskStopMine,
  CopyTextCommand,
  DevicesMessage,
  DevicesNoDeps,
  LoadDevices,
  DeviceQuestions,
  RevokeDevice,
  TrustDevice,
  UntrustDevice,
} from '../src/ui/devices.ts'

/**
 * Settings › Devices (r81): the owner names one of their paired devices their own — the dialog says what owner standing
 * gives (secrets, approval modes, profiles) before `devices.trust` runs — and every other device keeps its grants. A
 * revoke previews what closes in the page dialog before `devices.revoke { confirm: true }`. A page that is not the
 * owner's lists the devices but offers no owner choice and says where it lives.
 */

const at = 1_750_000_000_000

const device = (change: Pick<Device, 'id' | 'name'> & Partial<Device>): Device => ({
  did: `did:key:${change.id}`,
  expose: ['@default'],
  expiresAt: null,
  approve: false,
  owner: false,
  ownerGrantedAt: null,
  ownerGrantedBy: null,
  confirmedAt: at,
  sas: null,
  createdAt: at,
  lastSeenAt: at + 60_000,
  revokedAt: null,
  ...change,
})

const phone = device({ id: 'dev_phone', name: 'Pixel 9' })
const laptop = device({ id: 'dev_laptop', name: 'Work laptop', owner: true, ownerGrantedAt: at + 5_000, ownerGrantedBy: 'owner' })

const action = (name: string) => Locator.attr('data-device-action', name)

describe('Settings › Devices', () => {
  it('the owner dialog says what owner standing gives, and taking it back says what stops', () => {
    assert.strictEqual(DeviceQuestions.makeMine('Pixel 9').title, 'Make Pixel 9 your device?')
    assert.include(DeviceQuestions.makeMine('Pixel 9').body, 'reveal your secrets')
    assert.include(DeviceQuestions.makeMine('Pixel 9').body, 'approval mode every agent runs under')
    assert.include(DeviceQuestions.makeMine('Pixel 9').body, 'save profiles')
    assert.strictEqual(DeviceQuestions.makeMine('Pixel 9').confirmLabel, 'Make this my device')
    assert.include(DeviceQuestions.stopMine('Pixel 9').body, 'stops revealing your secrets')
    assert.include(DeviceQuestions.revoke('Pixel 9', false).body, 'Its open sessions close and its key and token are refused')
    assert.include(DeviceQuestions.revoke('Pixel 9', true).body, 'This is the device you are using')
  })

  it.effect('naming a device their own runs devices.trust for that row, and the row says what it now is', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(DevicesNoDeps, {})
      s.resolve(LoadDevices, DevicesMessage.Loaded({ devices: [phone, laptop], owner: true, self: phone.did }))
      s.expect(Locator.attr('data-device', phone.id)).toExist()
      s.expect(Locator.attr('data-device', laptop.id)).toExist()
      s.expect(Locator.text('This device')).toExist()
      // Every Revoke names its device for assistive tech.
      s.expect(Locator.inside(Locator.attr('data-device', phone.id), Locator.attr('aria-label', 'Revoke Pixel 9'))).toExist()
      s.expect(Locator.inside(Locator.attr('data-device', laptop.id), Locator.attr('aria-label', 'Revoke Work laptop'))).toExist()

      s.click(Locator.inside(Locator.attr('data-device', phone.id), action('make-mine')))
      s.expectExact(AskMakeMine.make({ id: phone.id, name: 'Pixel 9' }))
      s.resolve(AskMakeMine, DevicesMessage.Trust({ id: phone.id }))
      s.expectHas(TrustDevice.make({ id: phone.id }))
      s.resolve(TrustDevice, DevicesMessage.Trusted({ device: { ...phone, owner: true, ownerGrantedAt: at + 9_000, ownerGrantedBy: 'owner' } }))
      s.expect(Locator.inside(Locator.attr('data-device', phone.id), Locator.text('Owner device'))).toExist()
      s.expect(Locator.inside(Locator.attr('data-device', phone.id), action('stop-mine'))).toExist()

      // Taking it back is its own dialog, and the row stops saying it acts as the owner.
      s.click(Locator.inside(Locator.attr('data-device', phone.id), action('stop-mine')))
      s.expectExact(AskStopMine.make({ id: phone.id, name: 'Pixel 9' }))
      s.resolve(AskStopMine, DevicesMessage.Untrust({ id: phone.id }))
      s.expectHas(UntrustDevice.make({ id: phone.id }))
      s.resolve(UntrustDevice, DevicesMessage.Trusted({ device: { ...phone, owner: false, ownerGrantedAt: null, ownerGrantedBy: null } }))
      s.expect(Locator.inside(Locator.attr('data-device', phone.id), Locator.text('Owner device'))).toBeAbsent()
      s.expect(Locator.inside(Locator.attr('data-device', phone.id), action('make-mine'))).toExist()
    }),
  )

  it.effect('a revoke previews what closes before it runs, and its row leaves the list', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(DevicesNoDeps, {})
      s.resolve(LoadDevices, DevicesMessage.Loaded({ devices: [phone, laptop], owner: true, self: phone.did }))
      s.click(Locator.inside(Locator.attr('data-device', phone.id), action('revoke')))
      s.expectExact(AskRevoke.make({ id: phone.id, name: 'Pixel 9', self: true }))
      s.resolve(AskRevoke, DevicesMessage.Revoke({ id: phone.id }))
      s.expectHas(RevokeDevice.make({ id: phone.id }))
      s.resolve(RevokeDevice, DevicesMessage.Revoked({ device: { ...phone, revokedAt: at + 9_000 } }))
      s.expect(Locator.attr('data-device', phone.id)).toBeAbsent()
      s.expect(Locator.attr('data-device', laptop.id)).toExist()
    }),
  )

  it.effect('a page that is not the owner’s lists the devices, offers no owner choice, and says where it lives', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(DevicesNoDeps, {})
      s.resolve(LoadDevices, DevicesMessage.Loaded({ devices: [phone], owner: false, self: phone.did }))
      s.expect(Locator.attr('data-device', phone.id)).toExist()
      s.expect(action('make-mine')).toBeAbsent()
      s.expect(Locator.text('Only this installation’s owner can name a device their own. On the owner’s page the row offers “Make this my device”.')).toExist()
    }),
  )

  it.effect('a device still waiting for its match code says which command confirms it, and offers no owner choice yet', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(DevicesNoDeps, {})
      s.resolve(LoadDevices, DevicesMessage.Loaded({ devices: [{ ...phone, confirmedAt: null, sas: 'ABCD-EFGH' }], owner: true, self: '' }))
      s.expect(Locator.text('Waiting for its match code')).toExist()
      s.expect(action('make-mine')).toBeAbsent()
      s.expect(Locator.text('Pair one from this machine, then scan the QR code with your phone:')).toBeAbsent()
      s.expect(Locator.text('notre devices confirm dev_phone --code ABCD-EFGH')).toExist()

      // The visible command carries a placeholder id; Copy command carries the real one.
      s.click(action('copy-confirm'))
      s.expectExact(CopyTextCommand.make({ key: phone.id, text: 'notre devices confirm dev_phone --code ABCD-EFGH' }))
      s.resolve(CopyTextCommand, DevicesMessage.Copied({ key: phone.id }))
      s.expect(Locator.text('Copied')).toExist()
    }),
  )

  it.effect('a phone paired from an invitation says whose guest it is, offers no owner choice, and is approved in Share', () =>
    Effect.gen(function* () {
      const guest = device({
        id: 'dev_bea',
        name: 'Bea phone',
        expose: ['@guest'],
        guest: 'guest:inv_bea:1',
        invite: 'inv_bea',
        guestLabel: 'Bea',
      })
      const s = yield* HtmlScene.make(DevicesNoDeps, {})
      s.resolve(
        LoadDevices,
        DevicesMessage.Loaded({ devices: [guest, { ...guest, id: 'dev_wait', confirmedAt: null, sas: 'ABCD-EFGH' }], owner: true, self: '' }),
      )
      s.expect(Locator.inside(Locator.attr('data-device', 'dev_bea'), Locator.text('guest · Bea'))).toExist()
      s.expect(Locator.inside(Locator.attr('data-device', 'dev_bea'), Locator.text('guest access · last used', { exact: false }))).toExist()
      s.expect(Locator.inside(Locator.attr('data-device', 'dev_bea'), action('make-mine'))).toBeAbsent()
      // The sharer lets a waiting guest phone in from Share, so the command it names is the invitation's, not devices.confirm.
      s.expect(Locator.text('notre invites approve ABCD-EFGH')).toExist()
      s.expect(Locator.text('notre devices confirm dev_wait --code ABCD-EFGH')).toBeAbsent()
    }),
  )

  it.effect('an empty installation names the command that pairs one', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(DevicesNoDeps, {})
      s.resolve(LoadDevices, DevicesMessage.Loaded({ devices: [], owner: true, self: '' }))
      s.expect(Locator.text('No device is paired yet.')).toExist()
      s.expect(Locator.text('Keep this installation reachable first:')).toExist()
      s.expect(Locator.text('notre serve')).toExist()
      s.expect(Locator.text('Then pair one from this machine and scan the QR code with your phone:')).toExist()
      s.expect(Locator.text('notre pair')).toExist()

      // Each command carries its own Copy, so neither is ambiguous.
      s.click(action('copy-pair'))
      s.expectExact(CopyTextCommand.make({ key: 'pair', text: 'notre pair' }))
      s.resolve(CopyTextCommand, DevicesMessage.Copied({ key: 'pair' }))
      s.expect(Locator.text('Copied')).toExist()
      s.click(action('copy-serve'))
      s.expectExact(CopyTextCommand.make({ key: 'serve', text: 'notre serve' }))
      s.resolve(CopyTextCommand, DevicesMessage.Copied({ key: 'serve' }))
      s.expect(Locator.text('Copied')).toExist()
    }),
  )

  it.effect('a refused read is said instead of drawn as an empty list', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(DevicesNoDeps, {})
      s.resolve(LoadDevices, DevicesMessage.Failed({ message: 'this install does not allow it — ask the owner to expose it' }))
      s.expect(Locator.text('this install does not allow it — ask the owner to expose it')).toExist()
      s.expect(Locator.text('No device is paired yet.')).toBeAbsent()
    }),
  )
})
