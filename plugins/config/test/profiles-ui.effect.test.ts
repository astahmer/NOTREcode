// @vitest-environment happy-dom
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { describe, it } from '@effect/vitest'
import { SelectField, SelectFieldEvents } from '@notrecode/web-plugin/select-field'
import { Effect } from 'effect'
import {
  CompareProfile,
  CreateProfile,
  LoadProfiles,
  type ProfileList,
  type ProfileRow,
  ProfilesEvents,
  ProfilesMessage,
  ProfilesNoDeps,
  type ProfileLook,
  SaveProfile,
  UseProfile,
} from '../src/ui/profiles.ts'

/**
 * Settings › Profiles as scenes: one row per profile with the active one marked, `Use` asking for exactly that profile,
 * `Back to the defaults` asking for a clear, the Create form asking for exactly the name, description and starting point
 * it was given, and a refused read saying so instead of claiming the defaults apply. Every read and every switch reports
 * the look the page applies, so the page repaints from one event either way.
 */

const row = (name: string, patch: Partial<ProfileRow> = {}): ProfileRow => ({
  name,
  description: '',
  source: 'home',
  active: false,
  shadowed: false,
  composition: null,
  enables: [],
  disables: [],
  ...patch,
})

const lookOf = (profile: string | null, theme: string | null = null, layout: string | null = null): ProfileLook => ({
  profile,
  theme,
  layout,
})

/** The look a read or a switch hands the page (`IslandEvents.LookAsked`). */
const asked = (look: ProfileLook) => ProfilesEvents.LookAsked({ owner: look.profile ?? '', theme: look.theme, layout: look.layout })

const listOf = (profiles: ReadonlyArray<ProfileRow>, active: ProfileList['active']): ProfileList => ({
  active,
  chosen: active !== null,
  profiles,
})

const tester = row('tester', { active: true, description: 'My work account', composition: 'full', enables: ['backlog'] })
const minimal = row('minimal', { source: 'builtin' })
const underTest = listOf([tester, minimal], { name: 'tester', selectedBy: 'installation', source: 'home' })
const testersLook = lookOf('tester', 'dusk', 'focus')

const byId = (id: string) => Locator.attr('id', id)

describe('Profiles on Effect UI', () => {
  it.effect('scene: Compare shows what switching to a profile changes against the active one, plugins, look and settings apart', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ProfilesNoDeps, {})
      s.resolve(LoadProfiles, ProfilesMessage.Loaded({ list: underTest, look: testersLook }))
        .emitted(asked(testersLook))
        .click(byId('profile-compare-minimal'))
        .expectExact(CompareProfile.make({ name: 'minimal', against: 'tester' }))
        .resolve(
          CompareProfile,
          ProfilesMessage.Compared({
            name: 'minimal',
            diff: {
              against: 'tester',
              rows: [
                { kind: 'plugin', key: 'backlog.enabled', plugin: 'backlog', value: false, base: true },
                { kind: 'theme', key: 'theme', plugin: 'web', value: null, base: 'dusk' },
                { kind: 'setting', key: 'approvals.mode', plugin: 'runtime', value: 'ask', base: 'auto-edit' },
              ],
            },
          }),
        )
        .expect(byId('profile-diff-minimal'))
        .toHaveAttribute('aria-label', 'What minimal changes against tester')
        .expect(byId('profile-diff-minimal-title'))
        .toHaveText('tester → minimal')
        .expect(byId('profile-diff-use-minimal'))
        .toHaveText('Use minimal')
        .expect(Locator.attr('data-diff-kind', 'plugin'))
        .toHaveText('Pluginsbacklogon → off')
        .expect(Locator.attr('data-diff-kind', 'theme'))
        .toHaveText('Themethemedusk → none')
        .expect(Locator.attr('data-diff-kind', 'setting'))
        .toHaveText('Settingsapprovals.modeauto-edit → ask')
        .click(byId('profile-compare-minimal'))
        .expect(byId('profile-diff-minimal'))
        .toBeAbsent()
    }),
  )

  /**
   * Owner round 84: a project copy of a home profile is its base, not a second choice. It reads as one line under the
   * active row, and opening the editor never draws a second form under the base.
   */
  it.effect('scene: a shadowed project base is one line under the active row, with no badge and no second editor (r84)', () =>
    Effect.gen(function* () {
      const home = row('mine', { active: true, description: 'Mine' })
      const base = row('mine', { source: 'project', shadowed: true })
      const stacked = listOf([home, base, minimal], { name: 'mine', selectedBy: 'installation', source: 'home' })
      const s = yield* HtmlScene.make(ProfilesNoDeps, {})
      s.resolve(LoadProfiles, ProfilesMessage.Loaded({ list: stacked, look: lookOf('mine') }))
        .emitted(asked(lookOf('mine')))
        .expect(Locator.attr('data-profile', 'mine'))
        .toHaveCount(1)
        .expect(Locator.attr('data-profile-base', 'mine'))
        .toHaveText('also in this project, hidden by your home copy')
        .expect(byId('profile-use-mine'))
        .toBeAbsent()
        .expect(byId('profile-edit-mine'))
        .toExist()
        .click(byId('profile-edit-mine'))
        .expect(byId('profile-editor'))
        .toHaveCount(1)
        .expect(byId('profile-edit-name'))
        .toHaveValue('mine')
    }),
  )

  it.effect('scene: every profile is a row, the active one is marked, and opening the panel only reads', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ProfilesNoDeps, {})
      s.expectExact(LoadProfiles.make({}))
      s.resolve(LoadProfiles, ProfilesMessage.Loaded({ list: underTest, look: testersLook }))
        .emitted(asked(testersLook))
        .expect(byId('profile-active'))
        .toHaveAttribute('data-active-profile', 'tester')
        .expect(byId('profile-active'))
        .toHaveText('tester, the installation default.')
        .expect(Locator.text('Theme dusk · layout focus from the profile.'))
        .toExist()
        .expect(Locator.attr('data-profile', 'tester'))
        .toHaveAttribute('data-active', 'true')
        .expect(Locator.attr('data-profile', 'tester'))
        .toHaveText('testerMy work accountIn your home · from full · +1 pluginActiveEdit')
        .expect(Locator.attr('data-profile', 'minimal'))
        .toHaveAttribute('data-active', 'false')
        .expect(Locator.attr('data-profile', 'minimal'))
        .toHaveText('minimalBuilt inUseCompare')
        .expect(byId('profile-use-minimal'))
        .toHaveAttribute('aria-label', 'Use the minimal profile')
        .expect(byId('profile-clear'))
        .toExist()
      // Opening the view reads and switches nothing else.
      s.expectNone()
    }),
  )

  it.effect('scene: Use asks for exactly that profile, then the badge and the page follow it', () =>
    Effect.gen(function* () {
      const switched = listOf([row('tester'), row('minimal', { source: 'builtin', active: true })], {
        name: 'minimal',
        selectedBy: 'installation',
        source: 'builtin',
      })
      const minimalLook = lookOf('minimal')
      const s = yield* HtmlScene.make(ProfilesNoDeps, {})
      s.resolve(LoadProfiles, ProfilesMessage.Loaded({ list: underTest, look: testersLook }))
        .emitted(asked(testersLook))
        .click(byId('profile-use-minimal'))
        .expectExact(UseProfile.make({ name: 'minimal' }))
        .resolve(UseProfile, ProfilesMessage.Used({ notice: 'Switched to minimal.', list: switched, look: minimalLook }))
        .emitted(asked(minimalLook))
        .expect(Locator.text('Switched to minimal.'))
        .toExist()
        .expect(byId('profile-active'))
        .toHaveAttribute('data-active-profile', 'minimal')
        .expect(byId('profile-use-tester'))
        .toExist()
        .expect(byId('profile-use-minimal'))
        .toBeAbsent()
    }),
  )

  it.effect('scene: Back to the defaults clears the profile, and the headline says the defaults apply', () =>
    Effect.gen(function* () {
      const defaults = listOf([row('tester'), row('minimal', { source: 'builtin' })], null)
      const noLook = lookOf(null)
      const s = yield* HtmlScene.make(ProfilesNoDeps, {})
      s.resolve(LoadProfiles, ProfilesMessage.Loaded({ list: underTest, look: testersLook }))
        .emitted(asked(testersLook))
        .click(byId('profile-clear'))
        .expectExact(UseProfile.make({ name: null }))
        .resolve(UseProfile, ProfilesMessage.Used({ notice: 'Back to the defaults.', list: defaults, look: noLook }))
        .emitted(asked(noLook))
        .expect(byId('profile-active'))
        .toHaveText('The defaults (minimal): no profile applies here.')
        .expect(byId('profile-active'))
        .toHaveAttribute('data-active-profile', '')
        .expect(byId('profile-clear'))
        .toBeAbsent()
    }),
  )

  // M64 review (D155): minimal is the solo set. A home that shares and chose no profile is not on it, so its row is not
  // marked Active and offers Use, which goes back to solo; a solo home without a choice still reads minimal as Active.
  it.effect('scene: on a home that shares, minimal is not Active and Use asks for it, the way back to solo by name', () =>
    Effect.gen(function* () {
      const defaults = listOf([row('tester'), row('minimal', { source: 'builtin' })], null)
      const shared = yield* HtmlScene.make(ProfilesNoDeps, {})
      shared
        .resolve(LoadProfiles, ProfilesMessage.Loaded({ list: defaults, look: lookOf(null), shares: true }))
        .emitted(asked(lookOf(null)))
        .expect(byId('profile-active'))
        .toHaveText('The defaults, shared: no profile applies here.')
        .click(byId('profile-use-minimal'))
        .expectExact(UseProfile.make({ name: 'minimal' }))
        .resolve(UseProfile, ProfilesMessage.Used({ notice: 'minimal is the solo set: sharing is off.', list: defaults, look: lookOf(null), shares: false }))
        .emitted(asked(lookOf(null)))
        .expect(byId('profile-use-minimal'))
        .toBeAbsent()

      const solo = yield* HtmlScene.make(ProfilesNoDeps, {})
      solo
        .resolve(LoadProfiles, ProfilesMessage.Loaded({ list: defaults, look: lookOf(null), shares: false }))
        .emitted(asked(lookOf(null)))
        .expect(byId('profile-use-minimal'))
        .toBeAbsent()
        .expect(byId('profile-active'))
        .toHaveText('The defaults (minimal): no profile applies here.')
    }),
  )

  it.effect('scene: a refused profiles.list says the read failed instead of claiming no profile applies', () =>
    Effect.gen(function* () {
      const reason = 'OperationDenied: the server does not expose profiles.list'
      const s = yield* HtmlScene.make(ProfilesNoDeps, {})
      s.resolve(LoadProfiles, ProfilesMessage.Failed({ message: reason }))
        .expect(byId('profile-active'))
        .toHaveText('The active profile could not be read; the profiles are not shown.')
        .expect(Locator.text('The defaults (minimal): no profile applies here.'))
        .toBeAbsent()
        .expect(Locator.text('Reading profiles…'))
        .toBeAbsent()
        .expect(HtmlLocator.role('alert'))
        .toHaveText(reason)
    }),
  )

  it.effect('scene: the flag and the environment are named when they chose the profile', () =>
    Effect.gen(function* () {
      const chosen = listOf([tester], { name: 'tester', selectedBy: 'invocation', source: 'home' })
      const look = lookOf('tester')
      const s = yield* HtmlScene.make(ProfilesNoDeps, {})
      s.resolve(LoadProfiles, ProfilesMessage.Loaded({ list: chosen, look }))
        .emitted(asked(look))
        .expect(byId('profile-active'))
        .toHaveText('tester, chosen with --profile or NOTRECODE_PROFILE.')
    }),
  )

  /** Owner round 35 (image 11): the active profile could only be switched away from; VS Code's profiles editor edits it. */
  it.effect('scene: Edit opens the profile in place; Save asks for its new name, description, composition and switches (r35-img11)', () =>
    Effect.gen(function* () {
      const renamed = listOf([row('work', { active: true, description: 'Work' }), minimal], { name: 'work', selectedBy: 'installation', source: 'home' })
      const s = yield* HtmlScene.make(ProfilesNoDeps, {})
      s.resolve(LoadProfiles, ProfilesMessage.Loaded({ list: underTest, look: testersLook }))
        .emitted(asked(testersLook))
        // A built-in is never edited in place: create one that uses it.
        .expect(byId('profile-edit-minimal'))
        .toBeAbsent()
        .click(byId('profile-edit-tester'))
        .expect(byId('profile-edit-name'))
        .toHaveValue('tester')
        .expect(byId('profile-edit-description'))
        .toHaveValue('My work account')
        .expect(Locator.attr('data-profile-switch', 'backlog'))
        .toHaveText('+ backlog×')
        .type(byId('profile-edit-name'), 'work')
        .type(byId('profile-edit-description'), 'Work')
        .childEmit(SelectField, 'profile-edit-use', SelectFieldEvents.Changed({ value: 'minimal' }))
        .click(HtmlLocator.role('button', { name: 'Drop the backlog switch' }))
        .expect(Locator.attr('data-profile-switch', 'backlog'))
        .toBeAbsent()
        .click(byId('profile-edit-save'))
        .expectExact(SaveProfile.make({ name: 'tester', rename: 'work', description: 'Work', use: ['minimal'], inherit: ['backlog'] }))
        .resolve(SaveProfile, ProfilesMessage.Saved({ notice: 'Renamed tester to work; every choice of it follows.', list: renamed, look: lookOf('work') }))
        .emitted(asked(lookOf('work')))
        .expect(byId('profile-edit-name'))
        .toBeAbsent()
        .expect(Locator.text('Renamed tester to work; every choice of it follows.'))
        .toExist()
        .expect(byId('profile-active'))
        .toHaveAttribute('data-active-profile', 'work')
    }),
  )

  it.effect('scene: Create asks for exactly the name, the description and where it starts from, then the new row is listed', () =>
    Effect.gen(function* () {
      const newcomer = row('newcomer', { description: 'My work account' })
      const after = listOf([newcomer, tester, minimal], { name: 'tester', selectedBy: 'installation', source: 'home' })
      const notice = 'Try it once with `notre --profile newcomer …`; make it your default with `notre profiles use newcomer`.'
      const s = yield* HtmlScene.make(ProfilesNoDeps, {})
      s.resolve(LoadProfiles, ProfilesMessage.Loaded({ list: underTest, look: testersLook }))
        .emitted(asked(testersLook))
        .type(byId('profile-create-name'), 'newcomer')
        .type(byId('profile-create-description'), 'My work account')
        // Starting from the settings this page is looking at: the install's own plugin switches and approval mode.
        .childEmit(SelectField, 'profile-create-from', SelectFieldEvents.Changed({ value: 'current' }))
        .click(byId('profile-create'))
        .expectExact(CreateProfile.make({ name: 'newcomer', description: 'My work account', fromCurrent: true }))
        .resolve(CreateProfile, ProfilesMessage.Created({ notice, list: after, look: testersLook }))
        .expect(byId('profile-create-notice'))
        .toHaveText(notice)
        .expect(Locator.attr('data-profile', 'newcomer'))
        .toHaveText('newcomerMy work accountIn your homeUseEditCompare')
        // The fields the person filled are free for the next profile; the starting point they picked stays.
        .expect(byId('profile-create-name'))
        .toHaveValue('')
        .expect(byId('profile-create-description'))
        .toHaveValue('')
        .type(byId('profile-create-name'), 'second')
        .click(byId('profile-create'))
        .expectExact(CreateProfile.make({ name: 'second', description: '', fromCurrent: true }))
        .resolve(CreateProfile, ProfilesMessage.Created({ notice, list: after, look: testersLook }))
    }),
  )

  it.effect('scene: a blank name cannot be created, and a name alone starts from the defaults', () =>
    Effect.gen(function* () {
      const blank = yield* HtmlScene.make(ProfilesNoDeps, {})
      blank
        .resolve(LoadProfiles, ProfilesMessage.Loaded({ list: underTest, look: testersLook }))
        .emitted(asked(testersLook))
        .expect(byId('profile-create'))
        .toBeDisabled()
        .type(byId('profile-create-name'), '   ')
        .expect(byId('profile-create'))
        .toBeDisabled()
      // A disabled button sends nothing, so a blank name can reach no command at all.

      const named = yield* HtmlScene.make(ProfilesNoDeps, {})
      named
        .resolve(LoadProfiles, ProfilesMessage.Loaded({ list: underTest, look: testersLook }))
        .emitted(asked(testersLook))
        .type(byId('profile-create-name'), '  newcomer  ')
        .click(byId('profile-create'))
        .expectExact(CreateProfile.make({ name: 'newcomer', description: '', fromCurrent: false }))
        .resolve(CreateProfile, ProfilesMessage.Created({ notice: 'Created newcomer.', list: underTest, look: testersLook }))
    }),
  )

  it.effect('scene: a refused profiles.create says why and keeps what was typed, so it can be corrected', () =>
    Effect.gen(function* () {
      const reason = 'ProfileRefused: a profile named minimal is a built-in profile'
      const s = yield* HtmlScene.make(ProfilesNoDeps, {})
      s.resolve(LoadProfiles, ProfilesMessage.Loaded({ list: underTest, look: testersLook }))
        .emitted(asked(testersLook))
        .type(byId('profile-create-name'), 'minimal')
        .click(byId('profile-create'))
        .resolve(CreateProfile, ProfilesMessage.Failed({ message: reason }))
        .expect(byId('profile-create-name'))
        .toHaveValue('minimal')
        .expect(HtmlLocator.role('alert'))
        .toHaveText(reason)
        .expect(byId('profile-create'))
        .toBeDisabled(false)
    }),
  )
})
