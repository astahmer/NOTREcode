import { defineScenes } from '../../../tooling/ui-scenes/contracts.ts'
import type { PreferencesView } from '../src/contracts.ts'

/**
 * Settings › Notification rules (`plugins/notification-routing/src/ui/settings.ts`): an installation with only the inbox
 * (no interruption channel yet, and the line that says how desktop notifications are turned on), the read in flight, a refused read, and a person with weekday quiet hours, desktop and
 * push installed, a budget kind muted on push and one thread muted from its menu — on a desktop and on a phone. The kinds
 * are any plugin's, not only the router's own (M62): the disk watcher's low-space kind is listed beside them.
 */

const kinds = [
  { id: 'questions.asked', title: 'An agent asks you a question', severity: 'blocking' as const },
  { id: 'accounts.device-login-waiting', title: 'An account sign-in waits for you', severity: 'blocking' as const },
  { id: 'web.access-request', title: 'Someone asks to sign in', severity: 'blocking' as const },
  { id: 'reviews.requested', title: 'A review is requested', severity: 'ready' as const },
  { id: 'goals.stopped', title: 'A goal stopped', severity: 'failed' as const },
  { id: 'queue.parked', title: 'A landing is parked', severity: 'failed' as const },
  { id: 'budgets.threshold', title: 'A budget nears its limit', severity: 'ready' as const },
  { id: 'budgets.exceeded', title: 'A budget is exceeded', severity: 'failed' as const },
  { id: 'health.finding', title: 'A health check fails', severity: 'failed' as const },
  { id: 'disk.lowSpace', title: 'Free disk space is low', severity: 'failed' as const },
  { id: 'agent.osc', title: 'An agent CLI asks for attention', severity: 'info' as const },
]

/** What the router answers for each listed kind and channel: the muted cells say `mute`, the rest the default. */
const effective = (channels: ReadonlyArray<string>, muted: ReadonlyArray<string>) =>
  ['*', ...kinds.map(kind => kind.id)].flatMap(kind =>
    channels.map(channel => {
      const off = muted.includes(`${kind}/${channel}`)
      return { kind, channel, decision: off ? ('muted' as const) : ('enabled' as const), reason: off ? ('mute' as const) : ('default' as const) }
    }),
  )

const inboxOnly: PreferencesView = { rules: [], quietWindows: [], channels: ['in-app'], kinds, effective: effective(['in-app'], []), urgencyAdvice: 'off' }

const channels = ['desktop', 'push', 'in-app']
const muted = ['budgets.threshold/push', 'budgets.exceeded/push', 'health.finding/push', 'agent.osc/desktop', 'agent.osc/push']

const configured: PreferencesView = {
  rules: [
    ...muted.map((cell, index) => {
      const [kind = '', channel = ''] = cell.split('/')
      return { kind, subject: null, channel, decision: 'muted' as const, device: null, updatedAt: 1_796_490_000_000 + index }
    }),
    { kind: '*', subject: { kind: 'thread', id: 'th-login' }, channel: '*', decision: 'muted', device: null, updatedAt: 1_796_490_000_000 },
  ],
  quietWindows: [
    {
      quiet: { zone: 'Europe/Paris', days: ['monday', 'tuesday', 'wednesday', 'thursday', 'friday'], start: '22:00', end: '07:30' },
      device: null,
      updatedAt: 1_796_490_000_000,
    },
  ],
  channels,
  kinds,
  effective: effective(channels, muted),
  urgencyAdvice: 'decide',
}

const read = (output: PreferencesView) => ({ operation: 'notifications.preferences', reply: { ok: true as const, output } })

export default defineScenes({
  plugin: 'notification-routing',
  scenes: [
    {
      id: 'notification-routing-empty',
      label: 'Only the inbox is installed: no channel to interrupt with yet, and how to turn desktop notifications on',
      state: 'empty',
      viewport: 'desktop',
      fixtures: [read(inboxOnly)],
    },
    { id: 'notification-routing-loading', label: 'Reading the settings', state: 'loading', viewport: 'desktop', fixtures: [] },
    {
      id: 'notification-routing-error',
      label: 'The read was refused',
      state: 'error',
      viewport: 'desktop',
      fixtures: [
        {
          operation: 'notifications.preferences',
          reply: { ok: false, error: 'RoutingStorageFailure: notification rules could not be read: database is locked' },
        },
      ],
    },
    {
      id: 'notification-routing-populated',
      label: 'Weekday quiet hours, desktop and push, budgets muted on push and one thread muted',
      state: 'populated',
      viewport: 'desktop',
      fixtures: [read(configured)],
    },
    { id: 'notification-routing-phone', label: 'The same settings on a phone', state: 'phone', viewport: 'phone', fixtures: [read(configured)] },
  ],
})
