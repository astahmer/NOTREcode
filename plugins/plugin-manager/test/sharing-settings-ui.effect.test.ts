// @vitest-environment happy-dom
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import type { SharingStatus } from '../src/contracts.ts'
import { LoadSharing, SharingSettingsMessage, sharingSettingsComponent, TurnOnSharing } from '../src/ui/sharing-settings.ts'

/**
 * Settings › People & sharing › Sharing (multiplayer M36): the one sentence that says whether this installation is solo
 * or shared and why, and on a solo home the same first Share a thread header offers, reachable without a thread.
 */

const solo: SharingStatus = {
  on: false,
  reason: 'solo',
  summary: 'Solo: only you use this installation',
  adds: [
    { id: 'members', name: 'Members', description: 'Organizations, members and who may open each thread.' },
    { id: 'invites', name: 'Invitations', description: 'Invite a person to a thread.' },
  ],
}

const shared: SharingStatus = { on: true, reason: 'tokens', summary: 'Shared: ada signs in here too', adds: [] }

const part = (name: string) => Locator.attr('data-sharing-settings', name)

describe('Settings › Sharing', () => {
  it.effect('a solo home reads "Solo", lists what sharing adds and offers Turn on sharing, which is the only write', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(sharingSettingsComponent, {})
      s.expectHas(LoadSharing.make())
      s.resolve(LoadSharing, SharingSettingsMessage.Loaded({ status: solo }))
        .expect(part('summary'))
        .toHaveText('Solo: only you use this installation')
        .expect(Locator.inside(part('adds'), Locator.tag('li')))
        .toHaveCount(2)
        .click(part('start'))
        .expectExact(TurnOnSharing.make())
        .expect(part('start'))
        .toHaveText('Turning on…')
        .resolve(
          TurnOnSharing,
          SharingSettingsMessage.Loaded({
            status: { ...solo, on: true, reason: 'setting', summary: 'Shared: sharing is turned on for this installation', adds: [] },
          }),
        )
        .expect(part('summary'))
        .toHaveText('Shared: sharing is turned on for this installation')
        .expect(part('start'))
        .toBeAbsent()
    }),
  )

  it.effect('a shared home reads "Shared" with its reason and offers no Turn on sharing', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(sharingSettingsComponent, {})
      s.resolve(LoadSharing, SharingSettingsMessage.Loaded({ status: shared }))
        .expect(part('summary'))
        .toHaveText('Shared: ada signs in here too')
        .expect(part('start'))
        .toBeAbsent()
        .expect(part('adds'))
        .toBeAbsent()
    }),
  )

  it.effect('a refused start keeps Turn on sharing with the reason', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(sharingSettingsComponent, {})
      s.resolve(LoadSharing, SharingSettingsMessage.Loaded({ status: solo }))
        .click(part('start'))
        .resolve(TurnOnSharing, SharingSettingsMessage.Failed({ message: 'the configuration could not be written' }))
        .expect(Locator.attr('role', 'alert'))
        .toHaveText('the configuration could not be written')
        .expect(part('start'))
        .toHaveText('Turn on sharing')
    }),
  )
})
