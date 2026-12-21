// @vitest-environment happy-dom
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import type { SharingStatus } from '../src/contracts.ts'
import { LoadSharing, SharingSettingsMessage, sharingSettingsComponent, SwitchToSolo, TurnOnSharing } from '../src/ui/sharing-settings.ts'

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
  mode: 'solo',
  profile: 'minimal',
  holds: [],
}

const shared: SharingStatus = {
  on: true,
  reason: 'tokens',
  detail: 'ada',
  summary: 'Shared: ada signs in here too',
  adds: [],
  mode: 'shared',
  profile: null,
  holds: [
    { kind: 'data', id: 'members_orgs', label: '1 organization' },
    { kind: 'token', id: 'ada', label: 'ada signs in with a server token' },
  ],
}

const team: SharingStatus = {
  on: true,
  reason: 'setting',
  summary: 'Shared: the team profile is on for this installation',
  adds: [],
  mode: 'team',
  profile: 'team',
  holds: [],
}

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
        .expectExact(TurnOnSharing.make({ team: false }))
        .expect(part('start'))
        .toHaveText('Turning on…')
        .resolve(
          TurnOnSharing,
          SharingSettingsMessage.Loaded({
            status: { ...solo, on: true, reason: 'setting', summary: 'Shared: sharing is turned on for this installation', adds: [], mode: 'shared' },
          }),
        )
        .expect(part('summary'))
        .toHaveText('Shared: sharing is turned on for this installation')
        .expect(part('start'))
        .toBeAbsent()
    }),
  )

  it.effect('Turn on for a team asks for the team profile with sharing, and reads "team" once it holds', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(sharingSettingsComponent, {})
      s.resolve(LoadSharing, SharingSettingsMessage.Loaded({ status: solo }))
        .click(part('team'))
        .expectExact(TurnOnSharing.make({ team: true }))
        .expect(part('team'))
        .toHaveText('Turning on…')
        .resolve(TurnOnSharing, SharingSettingsMessage.Loaded({ status: team }))
        .expect(Locator.attr('data-sharing-mode', 'team'))
        .toHaveText('Shared: the team profile is on for this installation')
        .expect(part('team'))
        .toBeAbsent()
    }),
  )

  it.effect('a team home with nothing shared yet offers Switch back to solo, which reads "Solo" once it holds', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(sharingSettingsComponent, {})
      s.resolve(LoadSharing, SharingSettingsMessage.Loaded({ status: team }))
        .expect(part('solo-note'))
        .toHaveText(
          'Back to solo turns off what sharing, the team profile and a team join turned on. A plugin you switched on yourself stays on, and threads, runs and accounts stay.',
        )
        .expect(part('profile'))
        .toHaveText('Profile: team')
        .click(part('stop'))
        .expectExact(SwitchToSolo.make())
        .expect(part('stop'))
        .toHaveText('Switching back…')
        .resolve(
          SwitchToSolo,
          SharingSettingsMessage.Loaded({ status: { ...solo, reason: 'setting', summary: 'Solo: sharing is turned off for this installation' } }),
        )
        .expect(part('summary'))
        .toHaveText('Solo: sharing is turned off for this installation')
        // M61: the way back returns to the solo set, which has a name.
        .expect(part('profile'))
        .toHaveText('Profile: minimal')
        .expect(part('stop'))
        .toBeAbsent()
        .expect(part('start'))
        .toHaveText('Turn on sharing')
    }),
  )

  it.effect('while something is shared with someone, Switch back to solo is disabled and each reason is listed', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(sharingSettingsComponent, {})
      s.resolve(LoadSharing, SharingSettingsMessage.Loaded({ status: shared }))
        .expect(Locator.inside(part('holds'), Locator.tag('li')))
        .toHaveCount(2)
        .expect(Locator.attr('data-hold', 'token'))
        .toHaveText('ada signs in with a server token')
        .expect(part('stop'))
        .toBeDisabled()
        .expectNone()
    }),
  )

  it.effect('a refused Switch back to solo keeps the button and says why', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(sharingSettingsComponent, {})
      s.resolve(LoadSharing, SharingSettingsMessage.Loaded({ status: team }))
        .click(part('stop'))
        .resolve(SwitchToSolo, SharingSettingsMessage.Failed({ message: 'this installation still shares: 1 invitation' }))
        .expect(Locator.attr('role', 'alert'))
        .toHaveText('this installation still shares: 1 invitation')
        .expect(part('stop'))
        .toHaveText('Switch back to solo')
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

  it.effect('each mode lists its set, and a switch the person wrote themselves is marked as staying the way they left it', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(sharingSettingsComponent, {})
      const sets: SharingStatus['sets'] = [
        {
          profile: 'solo',
          plugins: [
            { id: 'members', name: 'Members' },
            { id: 'comments', name: 'Comments', yours: 'on' },
          ],
        },
        {
          profile: 'team',
          plugins: [
            { id: 'multiplayer', name: 'Multiplayer' },
            { id: 'presence', name: 'Presence', yours: 'off' },
          ],
        },
      ]
      s.resolve(LoadSharing, SharingSettingsMessage.Loaded({ status: { ...team, sets } }))
        .expect(Locator.inside(Locator.attr('data-sharing-set', 'solo'), Locator.tag('li')))
        .toHaveCount(2)
        .expect(Locator.attr('id', 'sharing-set-solo'))
        .toHaveText('Solo (minimal) leaves off')
        .expect(Locator.inside(Locator.attr('data-sharing-set', 'solo'), Locator.attr('data-yours', 'on')))
        .toHaveText('Comments, stays on: you switched it on')
        .expect(Locator.attr('id', 'sharing-set-team'))
        .toHaveText('Team turns on')
        .expect(Locator.inside(Locator.attr('data-sharing-set', 'team'), Locator.attr('data-yours', 'off')))
        .toHaveText('Presence, stays off: you switched it off')
        .expect(Locator.inside(Locator.attr('data-sharing-set', 'team'), Locator.attr('data-plugin', 'multiplayer')))
        .toHaveText('Multiplayer')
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
