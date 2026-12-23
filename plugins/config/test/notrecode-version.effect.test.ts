// @vitest-environment happy-dom
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { describe, it } from '@effect/vitest'
import type { EffectiveSetting, SettingInfo } from '@notrecode/config/contracts'
import { ConfigEvents, ConfigMessage, ConfigNoDeps } from '@notrecode/config/settings-form'
import { Effect, Schema } from 'effect'
import type { UpdateCheckout, UpdateStatus } from '@notrecode/plugin-manager/contracts'

const jsonOf = (schema: Schema.Top): Schema.Json =>
  Schema.decodeUnknownSync(Schema.Json)(JSON.parse(JSON.stringify(Schema.toJsonSchemaDocument(schema).schema)))

const info = (fields: Omit<Partial<SettingInfo>, 'key' | 'jsonSchema'> & { readonly key: string; readonly jsonSchema: Schema.Json }): SettingInfo => ({
  plugin: 'x',
  description: '',
  path: [fields.key],
  scopes: ['installation'],
  saves: 'installation',
  apply: 'live',
  secret: false,
  hasDefault: true,
  default: null,
  env: null,
  ...fields,
  jsonSchema: Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Json))(fields.jsonSchema),
})

const setting = (fields: Omit<Partial<EffectiveSetting>, 'key' | 'value'> & { readonly key: string; readonly value: Schema.Json }): EffectiveSetting => ({
  plugin: 'x',
  source: 'default',
  default: null,
  hasDefault: true,
  modified: false,
  layers: [],
  apply: 'live',
  scopes: ['installation'],
  secret: false,
  description: '',
  note: null,
  ...fields,
})

const poll = info({ key: 'runs.pollIntervalMillis', description: 'How often a run checks its work.', jsonSchema: jsonOf(Schema.Int) })
const pollValue = setting({ key: 'runs.pollIntervalMillis', value: 1000 })
const every = { plugin: '', query: '', modifiedOnly: false }

const installed = {
  version: '0.3.0',
  commit: 'a'.repeat(40),
  commitUrl: `https://github.com/astahmer/notrecode/commit/${'a'.repeat(40)}`,
  releasedAt: '2026-12-05T09:30:00Z',
  source: 'checkout' as const,
}

/** The checkout this installation runs from, at `origin/main`: each case changes one field of one of the two below. */
const checkout: UpdateCheckout = {
  directory: '/home/pat/notrecode',
  vcs: 'git',
  remote: 'origin',
  branch: 'main',
  head: 'b'.repeat(12),
  headAt: Date.parse('2026-12-27T10:00:00Z'),
  repositoryUrl: 'https://github.com/astahmer/notrecode',
}

const current: UpdateStatus = {
  checkout,
  behind: 0,
  ahead: 0,
  restart: 0,
  notRunning: [],
  restartPlan: null,
  incoming: [],
  files: 0,
  installs: false,
  fetchedAt: Date.parse('2026-12-27T10:30:00Z'),
  canApply: false,
  blocked: null,
  changed: [],
  commands: [],
  unavailable: null,
}

const status = (fields: Partial<UpdateStatus>): UpdateStatus => ({ ...current, ...fields })

/** One revision the remote has and this server does not, as `installation.updates` lists it. */
const landed = (short: string, at: string) => ({
  commit: `${short}${'0'.repeat(40 - short.length)}`,
  short,
  subject: 'feat(config): a change on main',
  author: 'pat',
  at: Date.parse(at),
})

/** About as General draws it, for one `installation.updates` answer. */
const about = (latest: UpdateStatus) =>
  ConfigMessage.Loaded({ plugins: [{ id: 'x', description: '', settings: [poll] }], settings: [pollValue], themes: [], version: installed, latest })

describe('Settings › General › About', () => {
  /** Owner r26 #5: General names which notrecode runs, the commit linked to GitHub, and when it was made. */
  it.effect('scene: General’s About shows the version, the linked commit and the release time; unknown reads as unknown', () =>
    Effect.gen(function* () {
      const commit = 'a'.repeat(40)
      const stamped = {
        version: '0.0.2',
        commit,
        commitUrl: `https://github.com/astahmer/notrecode/commit/${commit}`,
        releasedAt: '2026-12-05T09:30:00Z',
        source: 'build' as const,
      }
      const s = yield* HtmlScene.make(ConfigNoDeps, every)
      s.subscription(
        'config:0',
        ConfigMessage.Loaded({ plugins: [{ id: 'x', description: '', settings: [poll] }], settings: [pollValue], themes: [], version: stamped }),
      )
        .expect(Locator.attr('data-version', '0.0.2'))
        .toHaveText('NOTREcode 0.0.2')
        .expect(Locator.attr('id', 'config-version-commit'))
        .toHaveAttribute('href', `https://github.com/astahmer/notrecode/commit/${commit}`)
        .expect(Locator.attr('id', 'config-version-commit'))
        .toHaveText('aaaaaaaaaaaa')
        .expect(Locator.attr('id', 'config-version-released'))
        .toHaveText('2026-12-05 09:30')
      const unknown = yield* HtmlScene.make(ConfigNoDeps, every)
      unknown
        .subscription(
          'config:0',
          ConfigMessage.Loaded({
            plugins: [{ id: 'x', description: '', settings: [poll] }],
            settings: [pollValue],
            themes: [],
            version: { version: '0.0.2', commit: null, commitUrl: null, releasedAt: null, source: 'unknown' },
          }),
        )
        .expect(Locator.attr('id', 'config-version-released'))
        .toHaveText('Unknown')
        .expect(Locator.attr('id', 'config-version-commit'))
        .toBeAbsent()
      // A plugin's own form names no version.
      const form = yield* HtmlScene.make(ConfigNoDeps, { ...every, plugin: 'x' })
      form
        .subscription(
          'config:0',
          ConfigMessage.Loaded({ plugins: [{ id: 'x', description: '', settings: [poll] }], settings: [pollValue], themes: [], version: stamped }),
        )
        .expect(Locator.attr('id', 'config-version'))
        .toBeAbsent()
    }),
  )
  /**
   * Owner ask00047: the latest release beside the installed version, both linked and dated, and one plain state under
   * them — up to date, the one next step, or not checked yet, which never reads as up to date.
   */
  it.effect('scene: About links the latest release and its time beside the installed ones, and says which state it is in', () =>
    Effect.gen(function* () {
      const newer = landed('1a2b3c4d', '2026-12-27T11:40:00Z')
      const seen = yield* HtmlScene.make(ConfigNoDeps, every)
      seen
        .subscription('config:0', about(status({ behind: 1, incoming: [newer], files: 3, canApply: true })))
        // The latest release reads as the installed commit does: the same 12 characters, linked, then its time.
        .expect(Locator.attr('id', 'config-version-latest'))
        .toHaveText('1a2b3c4d0000')
        .expect(Locator.attr('id', 'config-version-latest'))
        .toHaveAttribute('href', `https://github.com/astahmer/notrecode/commit/${newer.commit}`)
        .expect(Locator.attr('id', 'config-version-latest-when'))
        .toHaveText('2026-12-27 11:40')
        .expect(Locator.attr('id', 'config-version-state'))
        .toHaveText('1 new revision for NOTREcode: review in Update NOTREcode, then Update…')
      // The step the state names is pressable, and it asks the page for the view that moves this installation.
      seen.expect(Locator.attr('id', 'config-version-next')).toHaveText('Update NOTREcode')
      seen.click(Locator.attr('id', 'config-version-next')).emitted(ConfigEvents.OpenedPanel({ kind: 'notrecode-update', params: {} }))
      // Nothing newer on the remote: one state, and no second row naming the commit it already lists above.
      const currentScene = yield* HtmlScene.make(ConfigNoDeps, every)
      currentScene
        .subscription('config:0', about(status({})))
        .expect(Locator.attr('id', 'config-version-state'))
        .toHaveText('Up to date with origin/main')
        .expect(Locator.attr('id', 'config-version-latest'))
        .toBeAbsent()
        .expect(Locator.attr('id', 'config-version-next'))
        .toBeAbsent()
      // An update moved the checkout and the server still runs the code it started with: the restart is the next step.
      const restarting = yield* HtmlScene.make(ConfigNoDeps, every)
      restarting
        .subscription('config:0', about(status({ restart: 1, notRunning: [newer] })))
        .expect(Locator.attr('id', 'config-version-latest'))
        .toHaveText('1a2b3c4d0000')
        .expect(Locator.attr('id', 'config-version-state'))
        .toHaveText('1 revision in the checkout this server does not run yet: Restart server in Update NOTREcode')
      // A remote nobody fetched is not up to date: the reason names the press that fetches it.
      const unfetched = yield* HtmlScene.make(ConfigNoDeps, every)
      unfetched
        .subscription('config:0', about(status({ unavailable: 'origin/main is not fetched yet: Check for updates fetches it.' })))
        .expect(Locator.attr('id', 'config-version-state'))
        .toHaveText('Not checked yet. origin/main is not fetched yet: Check for updates fetches it.')
        .expect(Locator.attr('id', 'config-version-latest'))
        .toBeAbsent()
      // A release binary, npm or nix install runs from no checkout: what updates it instead is the whole state.
      const released = yield* HtmlScene.make(ConfigNoDeps, every)
      released
        .subscription(
          'config:0',
          about(
            status({
              checkout: null,
              unavailable:
                'This notrecode does not run from a checkout, so there is nothing to fetch here: `notre upgrade` names the command that updates this kind of install.',
            }),
          ),
        )
        .expect(Locator.attr('id', 'config-version-state'))
        .toHaveText(
          'This notrecode does not run from a checkout, so there is nothing to fetch here: `notre upgrade` names the command that updates this kind of install.',
        )
      // A remote that is not GitHub's links no commit page: the id alone still dates it.
      const unlinked = yield* HtmlScene.make(ConfigNoDeps, every)
      unlinked
        .subscription('config:0', about(status({ behind: 1, incoming: [newer], canApply: true, checkout: { ...checkout, repositoryUrl: null } })))
        .expect(Locator.attr('id', 'config-version-latest'))
        .toHaveText('1a2b3c4d0000')
        .expect(Locator.attr('id', 'config-version-latest-when'))
        .toHaveText('2026-12-27 11:40')
      // The read that answers `installation.updates` failed: About says nobody checked, and points at the panel that does.
      const unread = yield* HtmlScene.make(ConfigNoDeps, every)
      unread
        .subscription(
          'config:0',
          ConfigMessage.Loaded({ plugins: [{ id: 'x', description: '', settings: [poll] }], settings: [pollValue], themes: [], version: installed }),
        )
        .expect(Locator.attr('id', 'config-version-state'))
        .toHaveText('Not checked yet: Update NOTREcode reads the checkout this installation runs from')
        .expect(Locator.attr('id', 'config-version-latest'))
        .toBeAbsent()
    }),
  )
})
