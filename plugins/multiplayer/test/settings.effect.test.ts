// @vitest-environment happy-dom
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { IslandEvents } from '@notrecode/web-plugin'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { ProfilePictures } from '@notrecode/web-plugin/profile-pictures'
import { SelectField, SelectFieldEvents } from '@notrecode/web-plugin/select-field'
import { Effect } from 'effect'
import type { ExposureInventory, ExposureRow, MultiplayerStatus } from '../src/contracts.ts'
import SettingsIsland, {
  AskRevoke,
  AskReset,
  AskRevokeAll,
  LoadMultiplayer,
  MultiplayerMessage,
  MultiplayerSettingsNoDeps,
  RunReset,
  RunRevoke,
  RunRevokeAll,
  SetPublicPages,
  WriteOption,
} from '../src/ui/settings.ts'
import { settingsSection } from '../src/ui-metadata.ts'

// Whether a node's class attribute carries every class of one kit button, so the test names the button it means.
const wears = (classAttr: string | undefined, button: string) => {
  const worn = new Set((classAttr ?? '').split(' '))
  return button.split(' ').every(name => worn.has(name))
}

/**
 * Settings › Multiplayer: the sharing options of share-links, invites and members in one place, each written to the
 * plugin that owns it, and Active exposure with a Revoke each and a Revoke all, both asked first.
 */

const now = 1_796_490_000_000
const hour = 3_600_000

const row = (over: Partial<ExposureRow> & Pick<ExposureRow, 'kind' | 'id'>): ExposureRow => ({
  thread: 't1',
  title: 'Release notes',
  org: null,
  sharedBy: 'local',
  sharedByName: 'Ada',
  audience: 'Anyone with the link',
  role: 'view',
  createdAt: now - 2 * hour,
  expiresAt: now + 24 * hour,
  lastOpenedAt: null,
  ...over,
})

const invitation = row({ kind: 'invitation', id: 'inv_1', audience: 'Bea', role: 'commenter' })
const guest = row({ kind: 'guest', id: 'guest:inv_1:1', audience: 'Bea', role: 'commenter', lastOpenedAt: now - hour, expiresAt: null })
const rule = row({ kind: 'rule', id: 'p_app', thread: null, title: null, org: 'acme', audience: 'Organization acme', role: 'member', expiresAt: null })

const options = (values: Partial<Record<string, string | number | null>>, off: ReadonlyArray<string> = []) =>
  [
    'share-links.publicPages',
    'share-links.defaultExpiryDays',
    'invites.ttlSeconds',
    'invites.maxUses',
    'members.defaultVisibility',
    'members.defaultApprovals',
  ].map(key => ({ key, plugin: key.slice(0, key.indexOf('.')), value: values[key] ?? null, available: !off.includes(key) }))

const status = (over: Partial<MultiplayerStatus> = {}): MultiplayerStatus => ({
  admin: true,
  plugins: { shareLinks: false, invites: true, members: true, tunnel: false },
  options: options({ 'invites.ttlSeconds': 3600 }, ['share-links.publicPages', 'share-links.defaultExpiryDays']),
  counts: { publicPages: 0, invitations: 1, guests: 1, grants: 0, rules: 1, tunnel: 0 },
  unavailable: [],
  publicOrigin: null,
  ...over,
})

const inventory = (over: Partial<ExposureInventory> = {}): ExposureInventory => ({
  admin: true,
  rows: [invitation, guest, rule],
  unavailable: [{ source: 'share-links', reason: 'share-links is off' }],
  publicOrigin: 'https://box.tail1234.ts.net',
  ...over,
})

const loaded = (s: { readonly over?: Partial<MultiplayerStatus>; readonly inv?: Partial<ExposureInventory> } = {}) =>
  MultiplayerMessage.Loaded({ status: status(s.over), inventory: inventory(s.inv), now })

const exposureRow = Locator.attr('data-exposure-row')

describe('Settings › Multiplayer', () => {
  it('is a settings section whose island is this module', () => {
    assert.deepStrictEqual([settingsSection._tag, settingsSection.source.module], ['SettingsSection', '@notrecode/multiplayer/ui/settings'])
    assert.strictEqual(SettingsIsland.events, IslandEvents)
  })

  it.effect('shows each sharing option with its owning plugin, and writes a pick to that plugin’s key', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(MultiplayerSettingsNoDeps, {})
      s.expect(Locator.attr('data-multiplayer-reading')).toExist()
      s.resolve(LoadMultiplayer, loaded())
      s.expect(Locator.attr('data-multiplayer-option')).toHaveCount(7)
      s.expect(Locator.attr('data-multiplayer-option', 'invites.ttlSeconds')).toHaveText(/Owned by invites/)
      s.expect(Locator.attr('data-multiplayer-option', 'share-links.publicPages')).toHaveText(/It is off/)

      s.childEmit(SelectField, 'option-invites.maxUses', SelectFieldEvents.Changed({ value: '3' }))
      s.expectHas(WriteOption.make({ key: 'invites.maxUses', value: 3 }))
      s.resolve(WriteOption, MultiplayerMessage.Changed({ notice: 'Saved invites.maxUses.' }))
      s.expect(Locator.attr('data-multiplayer-notice')).toHaveText('Saved invites.maxUses.')
      s.resolve(LoadMultiplayer, loaded())

      // Default unsets the key, so the owning plugin's own default applies again.
      s.childEmit(SelectField, 'option-members.defaultVisibility', SelectFieldEvents.Changed({ value: 'private' }))
      s.expectHas(WriteOption.make({ key: 'members.defaultVisibility', value: 'private' }))
      s.resolve(WriteOption, MultiplayerMessage.Changed({ notice: 'Saved members.defaultVisibility.' }))
      s.resolve(LoadMultiplayer, loaded())
      s.childEmit(SelectField, 'option-invites.ttlSeconds', SelectFieldEvents.Changed({ value: '' }))
      s.expectHas(WriteOption.make({ key: 'invites.ttlSeconds', value: null }))
      s.resolve(WriteOption, MultiplayerMessage.Failed({ message: 'Could not save invites.ttlSeconds (refused).' }))
      s.expect(Locator.attr('data-multiplayer-error')).toHaveText('Could not save invites.ttlSeconds (refused).')
    }),
  )

  it.effect('turns public pages on through plugins.enable', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(MultiplayerSettingsNoDeps, {})
      s.resolve(LoadMultiplayer, loaded())
      s.expect(Locator.attr('id', 'multiplayer-public-pages')).toHaveAttribute('aria-checked', 'false')
      s.click(Locator.attr('id', 'multiplayer-public-pages'))
      s.expectHas(SetPublicPages.make({ on: true }))
      s.resolve(SetPublicPages, MultiplayerMessage.Changed({ notice: 'Public pages are on.' }))
      s.resolve(LoadMultiplayer, loaded({ over: { plugins: { shareLinks: true, invites: true, members: true, tunnel: false } } }))
      s.expect(Locator.attr('id', 'multiplayer-public-pages')).toHaveAttribute('aria-checked', 'true')
    }),
  )

  it.effect('a member reads the options but cannot change them, and sees only what they shared', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(MultiplayerSettingsNoDeps, {})
      s.resolve(LoadMultiplayer, loaded({ over: { admin: false }, inv: { admin: false, rows: [invitation] } }))
      s.expect(Locator.attr('data-multiplayer-readonly')).toHaveText('Only the installation owner changes these.')
      s.expect(Locator.attr('id', 'multiplayer-public-pages')).toHaveAttribute('disabled', '')
      s.expect(Locator.attr('data-multiplayer-settings')).toHaveText(/What you shared/)
      s.expect(exposureRow).toHaveCount(1)
    }),
  )

  it.effect('lists the active exposure with thread, sharer, audience, role and dates, and what could not be checked', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(MultiplayerSettingsNoDeps, {})
      s.resolve(LoadMultiplayer, loaded())
      s.expect(exposureRow).toHaveCount(3)
      s.expect(Locator.attr('data-exposure-id', 'inv_1')).toHaveText(/Invitation.*Release notes.*Ada.*Bea.*commenter.*2h ago.*in 1d/)
      s.expect(Locator.attr('data-exposure-id', 'guest:inv_1:1')).toHaveText(/Guest.*never.*1h ago/)
      s.expect(Locator.attr('data-exposure-id', 'p_app')).toHaveText(/Project rule.*Organization acme/)
      s.expect(Locator.attr('data-exposure-revoke', 'rule/p_app')).toHaveText('Remove')
      s.expect(Locator.attr('data-exposure-revoke', 'invitation/inv_1')).toHaveText('Revoke')
      s.expect(Locator.attr('data-multiplayer-unavailable', 'share-links')).toHaveText('Not checked: share-links (share-links is off).')
      s.expect(Locator.attr('data-multiplayer-origin')).toHaveText('Links open on https://box.tail1234.ts.net.')
    }),
  )

  // M56: public pages and project rules are rows like the others. A rule shares no one thread but every new thread of a
  // project, so its place reads as that project, never as an empty thread.
  it.effect('a public page names its thread and a project rule its project, each with its Revoke or Remove', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(MultiplayerSettingsNoDeps, {})
      const page = row({ kind: 'public-page', id: 'sl_1', role: 'view (live)' })
      s.resolve(LoadMultiplayer, loaded({ inv: { rows: [page, rule] } }))
      s.expect(Locator.attr('data-exposure-id', 'sl_1')).toHaveText(/Public page.*Thread:.*Release notes.*Ada.*Anyone with the link.*view \(live\).*in 1d/)
      s.expect(Locator.attr('data-exposure-revoke', 'public-page/sl_1')).toHaveText('Revoke')
      s.expect(Locator.attr('data-exposure-id', 'p_app')).toHaveText(/Project rule.*Project:.*p_app.*Ada.*Organization acme.*member.*never/)
      s.expect(Locator.attr('data-exposure-id', 'p_app')).toHaveText(/^(?!.*Thread:)/)
      s.click(Locator.attr('data-exposure-revoke', 'rule/p_app'))
      s.expectHas(AskRevoke.make({ target: { kind: 'rule', id: 'p_app', thread: null, org: 'acme', label: 'project p_app (Organization acme)' } }))
      s.resolve(AskRevoke, MultiplayerMessage.Cancelled())
    }),
  )

  // A public page whose link went further than meant gets a new link, with the Public page expiry above, and the old
  // one stops opening; the new link shows once, as it is never readable again.
  it.effect('a public page has a Reset: it asks with the default expiry, then shows the new link and reads again', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(MultiplayerSettingsNoDeps, {})
      const page = row({ kind: 'public-page', id: 'sl_1', role: 'view' })
      const withExpiry = {
        options: options({ 'share-links.defaultExpiryDays': 30 }),
        plugins: { shareLinks: true, invites: true, members: true, tunnel: false },
      }
      s.resolve(LoadMultiplayer, loaded({ over: withExpiry, inv: { rows: [page, invitation] } }))
      s.expect(Locator.attr('data-exposure-reset', 'invitation/inv_1')).toBeAbsent()
      const target = { kind: 'public-page' as const, id: 'sl_1', thread: 't1', org: null, label: 'public page on “Release notes”' }
      s.click(Locator.attr('data-exposure-reset', 'public-page/sl_1'))
      s.expectHas(AskReset.make({ target, expiry: '30 days' }))
      s.resolve(AskReset, MultiplayerMessage.Cancelled())
      s.expectNone()
      s.click(Locator.attr('data-exposure-reset', 'public-page/sl_1'))
      s.resolve(AskReset, MultiplayerMessage.ResetConfirmed({ target }))
      s.expectHas(RunReset.make({ target, origin: 'https://box.tail1234.ts.net' }))
      s.resolve(RunReset, MultiplayerMessage.Reissued({ label: target.label, url: 'https://box.tail1234.ts.net/share/new', copied: true }))
      s.resolve(LoadMultiplayer, loaded({ over: withExpiry, inv: { rows: [page, invitation] } }))
      s.expect(Locator.attr('data-multiplayer-notice')).toHaveText('Reset public page on “Release notes”: the old link no longer opens. The new one is copied.')
      assert.strictEqual(s.get(Locator.attr('data-multiplayer-reissued')).props?.['value'], 'https://box.tail1234.ts.net/share/new')
    }),
  )

  // M64: Reset was a ghost beside the danger Revoke. It is now the neutral bordered button, labelled with its page like
  // Revoke, and the kit lifts both to 44 px on a phone or a touch screen.
  it.effect('a public page’s Reset is the neutral button beside the danger Revoke, both labelled', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(MultiplayerSettingsNoDeps, {})
      s.resolve(LoadMultiplayer, loaded({ inv: { rows: [row({ kind: 'public-page', id: 'sl_1', role: 'view' })] } }))
      const reset = s.get(Locator.attr('data-exposure-reset', 'public-page/sl_1'))
      const revoke = s.get(Locator.attr('data-exposure-revoke', 'public-page/sl_1'))
      s.expect(Locator.attr('data-exposure-reset', 'public-page/sl_1')).toHaveText('Reset link')
      s.expect(Locator.attr('data-exposure-revoke', 'public-page/sl_1')).toHaveText('Revoke')
      assert.isTrue(wears(reset.attrs?.['class'], buttonClasses.secondarySm))
      assert.isFalse(wears(reset.attrs?.['class'], buttonClasses.ghost))
      assert.isTrue(wears(revoke.attrs?.['class'], buttonClasses.danger))
      assert.strictEqual(reset.attrs?.['aria-label'], 'Reset the link of the public page on “Release notes”')
      assert.strictEqual(revoke.attrs?.['aria-label'], 'Revoke public page on “Release notes”')
    }),
  )

  it.effect('Reset says 7 days when the Public page expiry is left at its default, and never when it is 0', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(MultiplayerSettingsNoDeps, {})
      const page = row({ kind: 'public-page', id: 'sl_1', role: 'view' })
      const target = { kind: 'public-page' as const, id: 'sl_1', thread: 't1', org: null, label: 'public page on “Release notes”' }
      s.resolve(LoadMultiplayer, loaded({ inv: { rows: [page] } }))
      s.click(Locator.attr('data-exposure-reset', 'public-page/sl_1'))
      s.expectHas(AskReset.make({ target, expiry: '7 days' }))
      s.resolve(AskReset, MultiplayerMessage.Cancelled())
      const never = yield* HtmlScene.make(MultiplayerSettingsNoDeps, {})
      never.resolve(LoadMultiplayer, loaded({ over: { options: options({ 'share-links.defaultExpiryDays': 0 }) }, inv: { rows: [page] } }))
      never.click(Locator.attr('data-exposure-reset', 'public-page/sl_1'))
      never.expectHas(AskReset.make({ target, expiry: 'never' }))
      never.resolve(AskReset, MultiplayerMessage.Cancelled())
    }),
  )

  it.effect('Revoke asks first, then revokes the row through multiplayer.revoke and reads again', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(MultiplayerSettingsNoDeps, {})
      s.resolve(LoadMultiplayer, loaded())
      const target = { kind: 'invitation' as const, id: 'inv_1', thread: 't1', org: null, label: 'invitation on “Release notes”' }
      s.click(Locator.attr('data-exposure-revoke', 'invitation/inv_1'))
      s.expectHas(AskRevoke.make({ target }))
      s.resolve(AskRevoke, MultiplayerMessage.Cancelled())
      s.expectNone()
      s.click(Locator.attr('data-exposure-revoke', 'invitation/inv_1'))
      s.resolve(AskRevoke, MultiplayerMessage.RevokeConfirmed({ target }))
      s.expectHas(RunRevoke.make({ target }))
      s.resolve(RunRevoke, MultiplayerMessage.Changed({ notice: 'Revoked invitation on “Release notes”.' }))
      s.resolve(LoadMultiplayer, loaded({ inv: { rows: [rule] } }))
      s.expect(exposureRow).toHaveCount(1)
      s.expect(Locator.attr('data-multiplayer-notice')).toHaveText('Revoked invitation on “Release notes”.')
    }),
  )

  it.effect('a guest row says Remove: it asks first, then removes that guest alone through multiplayer.revoke (D86)', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(MultiplayerSettingsNoDeps, {})
      s.resolve(LoadMultiplayer, loaded())
      const remove = Locator.attr('data-exposure-revoke', 'guest/guest:inv_1:1')
      s.expect(remove).toHaveText('Remove')
      const target = { kind: 'guest' as const, id: 'guest:inv_1:1', thread: 't1', org: null, label: 'guest on “Release notes”' }
      s.click(remove)
      s.resolve(AskRevoke, MultiplayerMessage.RevokeConfirmed({ target }))
      s.expectHas(RunRevoke.make({ target }))
      s.resolve(RunRevoke, MultiplayerMessage.Changed({ notice: 'Removed guest on “Release notes”.' }))
      s.resolve(LoadMultiplayer, loaded({ inv: { rows: [invitation, rule] } }))
      s.expect(exposureRow).toHaveCount(2)
      s.expect(Locator.attr('data-multiplayer-notice')).toHaveText('Removed guest on “Release notes”.')
    }),
  )

  it.effect('Revoke all asks with the count (rules stay), revokes everything for the owner, and is off when nothing is left', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(MultiplayerSettingsNoDeps, {})
      s.resolve(LoadMultiplayer, loaded())
      s.expect(Locator.attr('data-multiplayer-revoke-all')).toHaveAttribute('data-multiplayer-revoke-all', '2')
      s.click(Locator.attr('data-multiplayer-revoke-all'))
      s.expectHas(AskRevokeAll.make({ scope: 'everything', count: 2 }))
      s.resolve(AskRevokeAll, MultiplayerMessage.RevokeAllConfirmed({ scope: 'everything' }))
      s.expectHas(RunRevokeAll.make({ scope: 'everything' }))
      s.resolve(RunRevokeAll, MultiplayerMessage.Changed({ notice: 'Revoked 2.' }))
      s.resolve(LoadMultiplayer, loaded({ inv: { rows: [rule] } }))
      s.expect(Locator.attr('data-multiplayer-revoke-all')).toHaveAttribute('disabled', '')

      // A member's Revoke all is their own.
      const member = yield* HtmlScene.make(MultiplayerSettingsNoDeps, {})
      member.resolve(LoadMultiplayer, loaded({ over: { admin: false }, inv: { admin: false, rows: [invitation] } }))
      member.click(Locator.attr('data-multiplayer-revoke-all'))
      member.expectHas(AskRevokeAll.make({ scope: 'mine', count: 1 }))
      member.resolve(AskRevokeAll, MultiplayerMessage.Cancelled())
    }),
  )

  it.effect('says nothing is shared when nothing is', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(MultiplayerSettingsNoDeps, {})
      s.resolve(LoadMultiplayer, loaded({ inv: { rows: [], unavailable: [], publicOrigin: null } }))
      s.expect(Locator.attr('data-exposure-empty')).toHaveText('Nothing is shared right now.')
    }),
  )

  // Multiplayer M37: a row that names a person of this installation (who shared it, the person or guest it reaches)
  // shows their picture before the name once read; a peer's did, whose installation the row does not say, shows none.
  it.effect('a row shows the pictures of the people it names, once read, and none for a peer it cannot place', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(MultiplayerSettingsNoDeps, {})
      assert.deepStrictEqual(s.subscriptions, [], 'nothing listed, no face to read')
      const grant = row({ kind: 'grant', id: 'bea', audience: 'bea', role: 'viewer', sharedBy: 'local' })
      const peer = row({ kind: 'grant', id: 'did:key:zPeer', audience: 'did:key:zPeer', role: 'viewer', sharedBy: 'local' })
      s.resolve(LoadMultiplayer, loaded({ inv: { rows: [invitation, guest, grant, peer] } }))
      const people = [
        { id: 'local', installation: null },
        { id: 'guest:inv_1:1', installation: null },
        { id: 'bea', installation: null },
      ]
      const read = ProfilePictures.watch(people, pictures => MultiplayerMessage.Faces({ pictures })).key
      assert.deepStrictEqual(s.subscriptions, [read])
      const face = (id: string) => Locator.inside(Locator.attr('data-exposure-id', id), Locator.attr('data-part', 'photo'))
      s.expect(face('inv_1')).toBeAbsent()
      s.subscription(
        read,
        MultiplayerMessage.Faces({
          pictures: { 'local@': 'data:image/png;base64,AA==', 'bea@': 'data:image/png;base64,AB==' },
        }),
      )
      // Who shared it wears Ada's picture on every row; Bea's own row wears hers, the guest has none yet.
      s.expect(Locator.inside(Locator.attr('data-exposure-id', 'inv_1'), Locator.attr('data-face', 'shared-by'))).toExist()
      s.expect(Locator.inside(Locator.attr('data-exposure-id', 'bea'), Locator.attr('data-face', 'audience'))).toExist()
      s.expect(Locator.inside(Locator.attr('data-exposure-id', 'guest:inv_1:1'), Locator.attr('data-face', 'audience'))).toBeAbsent()
      s.expect(Locator.inside(Locator.attr('data-exposure-id', 'did:key:zPeer'), Locator.attr('data-face', 'audience'))).toBeAbsent()
    }),
  )
})
