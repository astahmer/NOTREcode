import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { IslandEvents } from '@notrecode/web-plugin'
import { SelectField, SelectFieldEvents } from '@notrecode/web-plugin/select-field'
import { Effect } from 'effect'
import type { PreferencesView } from '../src/contracts.ts'
import { notificationRulesSection } from '../src/ui-metadata.ts'
import NotificationRulesIsland, {
  LoadNotificationRules,
  NotificationRules,
  NotificationRulesMessage,
  NotificationRulesNoDeps,
  SendTestNotification,
  SetChannelRule,
  SetQuietHours,
  UnmuteSubject,
} from '../src/ui/settings.ts'

/**
 * Settings › Notification rules: quiet hours as macOS Focus and Slack schedule them, and a kinds × channels grid as
 * Linear and GitHub draw theirs. Every control sends one routing write; the router's answer is what the section draws.
 */
const kinds = [
  { id: 'questions.asked', title: 'An agent asks you a question', severity: 'blocking' as const },
  { id: 'budgets.exceeded', title: 'A budget is exceeded', severity: 'failed' as const },
]

const view = (patch: Partial<PreferencesView> = {}): PreferencesView => ({
  rules: [],
  quietWindows: [],
  channels: ['desktop', 'push', 'in-app'],
  kinds,
  effective: ['*', 'questions.asked', 'budgets.exceeded'].flatMap(kind =>
    ['desktop', 'push', 'in-app'].map(channel => ({
      kind,
      channel,
      decision: kind === 'budgets.exceeded' && channel === 'push' ? ('muted' as const) : ('enabled' as const),
      reason: kind === 'budgets.exceeded' && channel === 'push' ? ('mute' as const) : ('default' as const),
    })),
  ),
  urgencyAdvice: 'off',
  ...patch,
})

const window = { zone: 'Europe/Paris', days: ['monday', 'tuesday', 'wednesday', 'thursday', 'friday'] as const, start: '22:00', end: '07:00' }
const quietView = view({ quietWindows: [{ quiet: { ...window, days: [...window.days] }, device: null, updatedAt: 1 }] })

const loaded = (value: PreferencesView) =>
  NotificationRulesMessage.Loaded({ view: value, zones: ['Europe/Paris', 'America/New_York'], browserZone: 'Europe/Paris' })

const opened = (value: PreferencesView) => Effect.map(HtmlScene.make(NotificationRulesNoDeps, {}), s => s.resolve(LoadNotificationRules, loaded(value)))

describe('Settings › Notification rules', () => {
  it('is a General Settings section of the routing plugin, drawn by its own island', () => {
    assert.deepInclude(notificationRulesSection, {
      plugin: 'notification-routing',
      title: 'Notification rules',
      category: 'general',
      source: { _tag: 'Island', module: '@notrecode/notification-routing/ui/settings' },
    })
    assert.strictEqual(NotificationRulesIsland.component, NotificationRules)
  })

  it.effect('scene: quiet hours start off, and turning them on writes Slack’s every-day 22:00–08:00 in this browser’s zone', () =>
    Effect.gen(function* () {
      const s = yield* opened(view())
      s.expect(Locator.attr('data-quiet-summary', ''))
        .toHaveText('Off')
        .expect(Locator.attr('data-quiet-day', 'monday'))
        .toBeAbsent()
        .click(Locator.attr('id', 'quiet-hours'))
        .expectExact(
          SetQuietHours.make({
            quiet: { zone: 'Europe/Paris', days: ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'], start: '22:00', end: '08:00' },
          }),
        )
        .resolve(SetQuietHours, NotificationRulesMessage.Saved({ view: quietView }))
        .expect(Locator.attr('data-quiet-day', 'monday'))
        .toHaveAttribute('aria-pressed', 'true')
    }),
  )

  it.effect('scene: a window reads as Slack names it, and each control writes the whole window with one field changed', () =>
    Effect.gen(function* () {
      const s = yield* opened(quietView)
      s.expect(Locator.attr('data-quiet-summary', ''))
        .toHaveText('Weekdays, 22:00–07:00 (Europe/Paris)')
        .expect(Locator.attr('data-quiet-day', 'saturday'))
        .toHaveAttribute('aria-pressed', 'false')
        .click(Locator.attr('data-quiet-day', 'saturday'))
        .expectExact(SetQuietHours.make({ quiet: { ...window, days: [...window.days, 'saturday'] } }))
        .resolve(SetQuietHours, NotificationRulesMessage.Saved({ view: quietView }))
        .change(Locator.attr('id', 'quiet-start'), '23:30')
        .expectExact(SetQuietHours.make({ quiet: { ...window, days: [...window.days], start: '23:30' } }))
        .resolve(SetQuietHours, NotificationRulesMessage.Saved({ view: quietView }))
        .childEmit(SelectField, 'quiet-zone', SelectFieldEvents.Changed({ value: 'America/New_York' }))
        .expectExact(SetQuietHours.make({ quiet: { ...window, days: [...window.days], zone: 'America/New_York' } }))
        .resolve(SetQuietHours, NotificationRulesMessage.Saved({ view: quietView }))
        .click(Locator.attr('id', 'quiet-breakthrough'))
        .expectExact(SetQuietHours.make({ quiet: { ...window, days: [...window.days], breakthrough: false } }))
        .resolve(SetQuietHours, NotificationRulesMessage.Saved({ view: quietView }))
        .expect(Locator.attr('id', 'quiet-advice'))
        .toBeAbsent()
        .click(Locator.attr('id', 'quiet-hours'))
        .expectExact(SetQuietHours.make({ quiet: null }))
        .resolve(SetQuietHours, NotificationRulesMessage.Saved({ view: view() }))
        .expect(Locator.attr('data-quiet-summary', ''))
        .toHaveText('Off')
    }),
  )

  it.effect('scene: the urgency switch shows only where the installation asks a judge', () =>
    Effect.gen(function* () {
      const s = yield* opened({ ...quietView, urgencyAdvice: 'decide' })
      s.click(Locator.attr('id', 'quiet-advice'))
        .expectExact(SetQuietHours.make({ quiet: { ...window, days: [...window.days], breakthroughByAdvice: true } }))
        .resolve(SetQuietHours, NotificationRulesMessage.Saved({ view: quietView }))
    }),
  )

  it.effect('scene: the grid draws the router’s effective answer per kind and interruption channel, and a box flips one rule', () =>
    Effect.gen(function* () {
      const s = yield* opened(view())
      s.expect(Locator.attr('data-channel', 'in-app'))
        .toBeAbsent()
        .expect(Locator.inside(Locator.attr('data-notification-kind', '*'), Locator.attr('scope', 'row')))
        .toHaveText('All notificationsSend test')
        .expect(Locator.attr('data-cell', 'budgets.exceeded/push'))
        .toBeChecked(false)
        .expect(Locator.attr('data-cell', 'budgets.exceeded/desktop'))
        .toBeChecked()
        .click(Locator.attr('data-cell', 'budgets.exceeded/push'))
        .expectExact(SetChannelRule.make({ kind: 'budgets.exceeded', channel: 'push', decision: 'enabled' }))
        .resolve(SetChannelRule, NotificationRulesMessage.Failed({ message: 'The notification rule was not saved (NotificationSettingInvalid).' }))
        .expect(Locator.attr('role', 'alert'))
        .toHaveText('The notification rule was not saved (NotificationSettingInvalid).')
        .click(Locator.attr('data-cell', 'questions.asked/desktop'))
        .expectExact(SetChannelRule.make({ kind: 'questions.asked', channel: 'desktop', decision: 'muted' }))
        .resolve(SetChannelRule, NotificationRulesMessage.Saved({ view: view() }))
    }),
  )

  it.effect('scene: an installation with the inbox only says so and leads to the desktop setting instead of an empty grid', () =>
    Effect.gen(function* () {
      const s = yield* opened(view({ channels: ['in-app'] }))
      s.expect(Locator.attr('data-notification-grid', ''))
        .toBeAbsent()
        .click(Locator.attr('data-notification-open-channels', ''))
        .emitted(IslandEvents.RunCommand({ command: 'settings.section', input: { section: 'general', query: 'notification-os' } }))
    }),
  )

  it.effect('scene: with desktop notifications off it says they are an opt-in plugin and how to turn them on (M62)', () =>
    Effect.gen(function* () {
      const inboxOnly = yield* opened(view({ channels: ['in-app'] }))
      inboxOnly.expect(Locator.attr('data-notification-desktop', 'off')).toHaveText(/OS notifications.*notre plugins enable notification-os/u)
      // Push is on but the desktop popup is not: the grid draws, and the way to the popup is still named below it.
      const pushOnly = yield* opened(view({ channels: ['push', 'in-app'] }))
      pushOnly
        .expect(Locator.attr('data-notification-grid', ''))
        .toExist()
        .expect(Locator.attr('data-notification-desktop', 'off'))
        .toHaveText(/notre plugins enable notification-os/u)
        .click(Locator.attr('data-notification-open-channels', ''))
        .emitted(IslandEvents.RunCommand({ command: 'settings.section', input: { section: 'general', query: 'notification-os' } }))
      // On: no hint.
      const desktop = yield* opened(view())
      desktop.expect(Locator.attr('data-notification-desktop', 'off')).toBeAbsent()
    }),
  )

  it.effect('scene: a refused read shows its reason alone, with no controls over a view nobody read', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(NotificationRulesNoDeps, {})
      s.resolve(LoadNotificationRules, NotificationRulesMessage.Failed({ message: 'Your notification settings could not be read (RoutingStorageFailure).' }))
        .expect(Locator.attr('role', 'alert'))
        .toHaveText('Your notification settings could not be read (RoutingStorageFailure).')
        .expect(Locator.attr('id', 'quiet-hours'))
        .toBeAbsent()
        .expect(Locator.attr('data-notification-channels', 'none'))
        .toBeAbsent()
    }),
  )

  it.effect('scene: an item muted from its own menu is listed with Unmute', () =>
    Effect.gen(function* () {
      const s = yield* opened(
        view({ rules: [{ kind: '*', subject: { kind: 'thread', id: 't1' }, channel: '*', decision: 'muted', device: null, updatedAt: 1 }] }),
      )
      s.click(Locator.attr('aria-label', 'Unmute thread t1'))
        .expectExact(UnmuteSubject.make({ subject: { kind: 'thread', id: 't1' } }))
        .resolve(UnmuteSubject, NotificationRulesMessage.Saved({ view: view() }))
        .expect(Locator.attr('data-muted-subject', 'thread/t1'))
        .toBeAbsent()
    }),
  )
})

describe('Settings › Notification rules: test notices', () => {
  it.effect('scene: every kind row and All offer Send test, one labelled notice through the real path (r84)', () =>
    Effect.gen(function* () {
      const s = yield* opened(view())
      s.expect(Locator.attr('data-send-test', '*'))
        .toHaveText('Send test')
        .expect(Locator.attr('data-send-test'))
        .toHaveCount(3)
        .click(Locator.attr('data-send-test', 'budgets.exceeded'))
        .expectExact(SendTestNotification.make({ kind: 'budgets.exceeded' }))
        .resolve(
          SendTestNotification,
          NotificationRulesMessage.TestSent({ notice: 'Test notification: A budget is exceeded went to In the inbox, Desktop, Push.' }),
        )
        .expect(Locator.attr('data-notification-test', ''))
        .toHaveText('Test notification: A budget is exceeded went to In the inbox, Desktop, Push.')
    }),
  )
})

describe('Settings › Notification rules: per device (VISION §6.29)', () => {
  const devices = [
    { id: 'sub-phone', label: 'iPhone · Safari · app' },
    { id: 'sub-laptop', label: 'Linux · Chrome' },
  ]
  const deviceEffective = devices.flatMap(device =>
    ['*', 'questions.asked', 'budgets.exceeded'].map(kind => ({
      device: device.id,
      kind,
      channel: 'push',
      decision: device.id === 'sub-phone' && kind === 'questions.asked' ? ('muted' as const) : ('enabled' as const),
      reason: device.id === 'sub-phone' && kind === 'questions.asked' ? ('mute' as const) : ('default' as const),
    })),
  )
  const withDevices = (patch: Partial<PreferencesView> = {}) => view({ devices, deviceEffective, ...patch })

  it.effect('scene: without a device the section reads as the account alone, with no picker', () =>
    Effect.gen(function* () {
      const s = yield* opened(view())
      s.expect(Locator.attr('data-notification-scope', '')).toBeAbsent()
    }),
  )

  it.effect('scene: picking a device draws that device’s push rows, and a box writes a rule scoped to it', () =>
    Effect.gen(function* () {
      const s = yield* opened(withDevices())
      s.expect(Locator.attr('data-notification-scope', ''))
        .toHaveCount(1)
        .childEmit(SelectField, 'notification-scope', SelectFieldEvents.Changed({ value: 'sub-phone' }))
        .expect(Locator.attr('data-channel', 'desktop'))
        .toBeAbsent()
        .expect(Locator.attr('data-cell', 'questions.asked/push'))
        .toBeChecked(false)
        .expect(Locator.attr('data-cell', 'budgets.exceeded/push'))
        .toBeChecked()
        .expect(Locator.attr('data-device-note', ''))
        .toHaveText('A device can only be quieter than the account: what the account disables stays disabled here.')
        .click(Locator.attr('data-cell', 'questions.asked/push'))
        .expectExact(SetChannelRule.make({ kind: 'questions.asked', channel: 'push', decision: 'enabled', device: 'sub-phone' }))
        .resolve(SetChannelRule, NotificationRulesMessage.Saved({ view: withDevices() }))
        .childEmit(SelectField, 'notification-scope', SelectFieldEvents.Changed({ value: '' }))
        .expect(Locator.attr('data-channel', 'desktop'))
        .toHaveCount(1)
        .click(Locator.attr('data-cell', 'questions.asked/push'))
        .expectExact(SetChannelRule.make({ kind: 'questions.asked', channel: 'push', decision: 'muted' }))
        .resolve(SetChannelRule, NotificationRulesMessage.Saved({ view: withDevices() }))
    }),
  )

  it.effect('scene: a device without its own window follows the account’s; turning its own on copies the account window', () =>
    Effect.gen(function* () {
      const accountWindow = { quiet: { ...window, days: [...window.days] }, device: null, updatedAt: 1 }
      const phoneWindow = { quiet: { ...window, days: [...window.days], start: '21:00' }, device: 'sub-phone', updatedAt: 2 }
      const s = yield* opened(withDevices({ quietWindows: [accountWindow] }))
      s.childEmit(SelectField, 'notification-scope', SelectFieldEvents.Changed({ value: 'sub-phone' }))
        .expect(Locator.attr('data-quiet-summary', ''))
        .toHaveText('Uses the account’s quiet hours: Weekdays, 22:00–07:00 (Europe/Paris)')
        .click(Locator.attr('id', 'quiet-hours'))
        .expectExact(SetQuietHours.make({ quiet: { ...window, days: [...window.days] }, device: 'sub-phone' }))
        .resolve(SetQuietHours, NotificationRulesMessage.Saved({ view: withDevices({ quietWindows: [accountWindow, phoneWindow] }) }))
        .expect(Locator.attr('data-quiet-summary', ''))
        .toHaveText('Weekdays, 21:00–07:00 (Europe/Paris)')
        .change(Locator.attr('id', 'quiet-end'), '08:00')
        .expectExact(SetQuietHours.make({ quiet: { ...window, days: [...window.days], start: '21:00', end: '08:00' }, device: 'sub-phone' }))
        .resolve(SetQuietHours, NotificationRulesMessage.Saved({ view: withDevices({ quietWindows: [accountWindow, phoneWindow] }) }))
        .click(Locator.attr('id', 'quiet-hours'))
        .expectExact(SetQuietHours.make({ quiet: null, device: 'sub-phone' }))
        .resolve(SetQuietHours, NotificationRulesMessage.Saved({ view: withDevices({ quietWindows: [accountWindow] }) }))
        .expect(Locator.attr('data-quiet-summary', ''))
        .toHaveText('Uses the account’s quiet hours: Weekdays, 22:00–07:00 (Europe/Paris)')
    }),
  )
})
