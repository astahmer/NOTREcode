import { defineScenes } from '@notrecode/ui-scenes/contracts'
import { InboxBadges, type InboxItem, inInboxTab } from '../src/contracts.ts'

/**
 * The Inbox island's scenes (`plugins/inbox/src/ui/notifications.ts`, plans/sandbox.md chunk A): no unread
 * row, the read still in flight, a read that failed, and the rows a person actually meets — a browser asking to sign in
 * (the one row that carries Approve and Deny), a run that failed, a mention, a finished run, and a plain notification
 * from a process. A scene answers `inbox.list`, so the `.effect` test, the browser showcase and the screenshot runner all
 * render the same rows through the real component.
 *
 * The sign-in request is `web-app`'s own notification (`plugins/web-app/src/notification.ts`): the same title, body,
 * subject and two actions the plugin publishes, so the row proves the Approve and Deny buttons the owner really sees. Its
 * `expiresAt` is `null`, unlike the published five minutes: `InboxActions.oneClick` compares an expiry against the wall
 * clock, and a scene's clock never moves, so a dated fixture would drop its own buttons the day that date passed.
 *
 * A moment in a capture never moves: the fixtures were written against one fixed clock. `inbox-loading` declares no
 * fixture on purpose — its read never settles, which is what the loading scene shows. `inbox-phone` draws the populated
 * rows at 390 px, where each action button is a 44 px target. The `inbox-email-*` scenes draw the plugin's other island,
 * the email form Settings opens.
 */

const now = 1_766_000_000_000
const minute = 60_000

/** The owner every row is addressed to: a scene is one person's inbox. */
const owner = { id: 'local', kind: 'human' as const, installation: null }

const item = (input: {
  readonly id: string
  readonly title: string
  readonly body: string
  readonly kind: InboxItem['kind']
  readonly needsYou: boolean
  readonly createdAt: number
  readonly thread?: string | null
  readonly threadTitle?: string
  readonly runId?: string | null
  readonly url?: string | null
  readonly source?: InboxItem['source']
  readonly notification?: InboxItem['notification']
}): InboxItem => ({
  id: input.id,
  participant: owner,
  thread: input.thread ?? null,
  runId: input.runId ?? null,
  kind: input.kind,
  needsYou: input.needsYou,
  title: input.title,
  body: input.body,
  url: input.url ?? null,
  source: input.source ?? null,
  status: 'unread',
  createdAt: input.createdAt,
  updatedAt: input.createdAt,
  notification: input.notification ?? null,
  seenAt: null,
  archivedAt: null,
  snooze: null,
  expiresAt: null,
  resolvedAt: null,
  resolution: null,
  ...(input.threadTitle === undefined ? {} : { threadTitle: input.threadTitle }),
})

/** `web-app`'s sign-in request: the id, the two-word match code and the two decisions, as the plugin publishes them. */
const signIn = item({
  id: 'inbox-web-access',
  title: 'Someone asks to sign in to 127.0.0.1:3000 · maple-otter',
  body:
    'A visitor asks to sign in. Match code maple-otter. Approve: `notre approve maple-otter` · deny: `notre deny maple-otter`. ' +
    'The request expires in five minutes.',
  kind: 'needsApproval',
  needsYou: true,
  createdAt: now - minute,
  url: '/u/web-app',
  source: { kind: 'web-app', id: 'access_7c1n' },
  notification: {
    producer: 'web-app',
    kind: 'web.access-request',
    kindVersion: 1,
    eventId: 'web.access-request:access_7c1n',
    severity: 'blocking',
    subject: { kind: 'web.access-request', id: 'access_7c1n', label: 'maple-otter' },
    actions: [
      { id: 'approve', label: 'Approve', operation: 'web.approveAccess', fields: [], style: 'primary' },
      { id: 'deny', label: 'Deny', operation: 'web.denyAccess', fields: [], style: 'danger' },
    ],
    groupKey: 'web.access-request:access_7c1n',
  },
})

/** A run that failed: a row to inspect or retry, with no one-click action of its own. */
const failedRun = item({
  id: 'inbox-run-failed',
  title: 'The run failed: Open a scene by its URL',
  body: 'The run stopped after 2 steps: the fixture does not match its output. Retry it with `notre runs retry run-scene-1`.',
  kind: 'failed',
  needsYou: false,
  createdAt: now - 20 * minute,
  thread: 't1',
  threadTitle: 'Fix login',
  runId: 'run-scene-1',
})

const mention = item({
  id: 'inbox-mention',
  title: 'Pat mentioned you in t1',
  body: 'Can you look at the fixture the capture runner picked?',
  kind: 'mentioned',
  needsYou: false,
  createdAt: now - 40 * minute,
  thread: 't1',
  threadTitle: 'Fix login',
})

const finished = item({
  id: 'inbox-run-finished',
  title: 'The run finished: Group the viewer list by plugin',
  body: 'Every scene of every plugin, listed under the plugin that owns it.',
  kind: 'finished',
  needsYou: false,
  createdAt: now - 90 * minute,
  thread: 't1',
  threadTitle: 'Fix login',
  runId: 'run-scene-2',
})

const processNotice = item({
  id: 'inbox-process',
  title: 'The dev server is listening on 5173',
  body: 'The process dev-server answered on its first port.',
  kind: 'notification',
  needsYou: false,
  createdAt: now - 120 * minute,
  source: { kind: 'process', id: 'dev-server' },
})

const list = (items: ReadonlyArray<InboxItem>) => ({ ok: true as const, output: { items } })

/** The tab counts the panel reads beside its rows, as the kernel counts the rows a scene lists (every one unread). */
const counts = (items: ReadonlyArray<InboxItem>) => {
  const tab = (view: 'for-you' | 'needs-action' | 'agents') => items.filter(each => inInboxTab(view, each)).length
  // A scene is one person's inbox with every row unread, and the badge is the plugin's own number (its default).
  const badge = 'for-you' as const
  return {
    operation: 'inbox.counts',
    reply: {
      ok: true as const,
      output: {
        unread: items.length,
        needsYou: tab('needs-action'),
        forYou: tab('for-you'),
        needsAction: tab('needs-action'),
        agents: tab('agents'),
        badge: InboxBadges.of(badge, items),
        badgeTabs: InboxBadges.tabs(badge),
        byKind: [],
      },
    },
  }
}
const populated = [signIn, failedRun, mention, finished, processNotice]

/**
 * Settings › Notifications › Email (`plugins/inbox/src/ui/email.ts`, M62), the owner's form once a relay is saved: the
 * relay, its secret password alias, the sender, a digest every 30 minutes, a member's address the form keeps without
 * showing it, the owner's own still empty, and one mail the relay refused for good. The island reaches every operation by id, so each read it makes is answered here: a scene that left
 * `members.me` unanswered would draw the owner's form by the solo fallback, not by the answer a shared install gives.
 */
const emailStored = {
  smtp: { host: 'smtp.fastmail.com', port: 587, security: 'starttls', username: 'notre@example.com', password: 'secret:SMTP_PASS' },
  from: 'NOTREcode <notre@example.com>',
  recipients: { lee: 'lee@example.com' },
  mode: 'digest',
  digestMinutes: 30,
}
/** One key the installation stores, as `secrets.list` names it: never its value. */
const stored = (alias: string) => ({
  alias,
  variable: `NOTRECODE_SECRET_${alias}`,
  state: 'set',
  store: 'file',
  scopes: ['global'],
  uses: [],
  createdAt: null,
  updatedAt: null,
  lastUsedAt: null,
})
const emailFixtures = [
  {
    operation: 'config.get',
    reply: {
      ok: true as const,
      output: {
        settings: [
          {
            key: 'inbox.email',
            plugin: 'inbox',
            value: emailStored,
            source: 'installation',
            default: null,
            hasDefault: true,
            modified: true,
            layers: [{ source: 'installation', active: true, value: emailStored, location: '/Users/me/.notrecode/config.json' }],
            apply: 'live',
            scopes: ['installation'],
            secret: true,
            description: 'The relay inbox mail goes through.',
            note: null,
          },
        ],
      },
    },
  },
  { operation: 'secrets.list', reply: { ok: true as const, output: { secrets: [stored('SMTP_PASS'), stored('GITHUB_TOKEN')], problems: [] } } },
  {
    operation: 'members.me',
    reply: { ok: true as const, output: { participant: 'local', subject: 'local', installationOwner: true, enforced: true, memberships: [] } },
  },
  {
    operation: 'inbox.email.status',
    reply: {
      ok: true as const,
      output: {
        address: null,
        mode: 'digest',
        failed: [{ title: 'A goal stopped', kind: 'goals.stopped', reason: '550 5.1.1 mailbox unavailable', at: now - 30 * minute }],
        relay: null,
      },
    },
  },
]

export default defineScenes({
  plugin: 'inbox',
  scenes: [
    { id: 'inbox-empty', label: 'No unread row', state: 'empty', viewport: 'desktop', fixtures: [{ operation: 'inbox.list', reply: list([]) }, counts([])] },
    { id: 'inbox-loading', label: 'Reading the inbox', state: 'loading', viewport: 'desktop', fixtures: [] },
    {
      id: 'inbox-error',
      label: 'The read failed',
      state: 'error',
      viewport: 'desktop',
      fixtures: [{ operation: 'inbox.list', reply: { ok: false, error: 'InboxStorageFailure: database is locked — check the SQLite file' } }, counts([])],
    },
    {
      id: 'inbox-populated',
      label: 'A sign-in request with Approve and Deny, a failed run, a mention and two notifications',
      state: 'populated',
      viewport: 'desktop',
      fixtures: [{ operation: 'inbox.list', reply: list(populated) }, counts(populated)],
    },
    {
      id: 'inbox-phone',
      label: 'The inbox on a phone, its actions a 44 px target',
      state: 'phone',
      viewport: 'phone',
      fixtures: [{ operation: 'inbox.list', reply: list(populated) }, counts(populated)],
    },
    {
      id: 'inbox-email-populated',
      label: 'Settings › Notifications › Email: the owner’s relay, a digest and a mail the relay refused',
      state: 'populated',
      viewport: 'desktop',
      fixtures: emailFixtures,
    },
    {
      id: 'inbox-email-phone',
      label: 'The email form on a phone, each field and button a 44 px target',
      state: 'phone',
      viewport: 'phone',
      fixtures: emailFixtures,
    },
  ],
})
