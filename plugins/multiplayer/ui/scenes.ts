import { defineScenes } from '../../../tooling/ui-scenes/contracts.ts'
import type { ExposureInventory, ExposureRow, MultiplayerStatus, ThreadSummary } from '../src/contracts.ts'

/**
 * Settings › Multiplayer (`plugins/multiplayer/src/ui/settings.ts`) and the thread header's reach chip
 * (`src/ui/header-chip.ts`), as fixture data: nothing shared yet, the reads still in flight, a refused read (a guest, or
 * multiplayer off), and the owner's view of an invitation, its guest and a project rule with public pages off; the same
 * on a phone, and the chip's line for that thread. The values are what `multiplayer.status`, `multiplayer.exposure` and
 * `multiplayer.summary` answer, written against one fixed clock.
 */

const at = 1_796_490_000_000
const hour = 3_600_000

const row = (over: Partial<ExposureRow> & Pick<ExposureRow, 'kind' | 'id'>): ExposureRow => ({
  thread: 't1',
  title: 'Release notes',
  org: null,
  sharedBy: 'local',
  sharedByName: 'Sam',
  audience: 'Anyone with the link',
  role: 'view',
  createdAt: at - 2 * hour,
  expiresAt: at + 24 * hour,
  lastOpenedAt: null,
  ...over,
})

const options = (values: Partial<Record<string, string | number | null>>, off: ReadonlyArray<string>) =>
  [
    'share-links.publicPages',
    'share-links.defaultExpiryDays',
    'invites.ttlSeconds',
    'invites.maxUses',
    'members.defaultVisibility',
    'members.defaultApprovals',
  ].map(key => ({ key, plugin: key.slice(0, key.indexOf('.')), value: values[key] ?? null, available: !off.includes(key) }))

const status = (counts: MultiplayerStatus['counts']): MultiplayerStatus => ({
  admin: true,
  plugins: { shareLinks: false, invites: true, members: true, tunnel: false },
  options: options({ 'invites.ttlSeconds': 86_400 }, ['share-links.publicPages', 'share-links.defaultExpiryDays']),
  counts,
  unavailable: [{ source: 'share-links', reason: 'share-links is off' }],
  publicOrigin: 'https://box.tail1234.ts.net',
})

const none = { publicPages: 0, invitations: 0, guests: 0, grants: 0, rules: 0, tunnel: 0 }

const inventory = (rows: ReadonlyArray<ExposureRow>): ExposureInventory => ({
  admin: true,
  rows: [...rows],
  unavailable: [{ source: 'share-links', reason: 'share-links is off' }],
  publicOrigin: 'https://box.tail1234.ts.net',
})

const shared = [
  row({ kind: 'invitation', id: 'inv_bea', audience: 'Bea', role: 'commenter' }),
  row({ kind: 'guest', id: 'guest:inv_bea:1', audience: 'Bea', role: 'commenter', lastOpenedAt: at - hour, expiresAt: null }),
  row({ kind: 'rule', id: 'p_app', thread: null, title: null, org: 'acme', audience: 'Organization acme', role: 'member', expiresAt: null }),
]

const reads = (counts: MultiplayerStatus['counts'], rows: ReadonlyArray<ExposureRow>) => [
  { operation: 'multiplayer.status', reply: { ok: true as const, output: status(counts) } },
  { operation: 'multiplayer.exposure', reply: { ok: true as const, output: inventory(rows) } },
]

const populated = reads({ ...none, invitations: 1, guests: 1, rules: 1 }, shared)

const chip: ThreadSummary = {
  thread: 't1',
  line: '1 guest',
  detail: 'Links open on https://box.tail1234.ts.net',
  reach: 'shared',
  counts: { people: 0, guests: 1, invitations: 1, publicPages: 0 },
}

export default defineScenes({
  plugin: 'multiplayer',
  scenes: [
    {
      id: 'multiplayer-empty',
      label: 'Nothing is shared: the options, and an empty Active exposure',
      state: 'empty',
      viewport: 'desktop',
      fixtures: reads(none, []),
    },
    { id: 'multiplayer-loading', label: 'What is shared is still being read', state: 'loading', viewport: 'desktop', fixtures: [] },
    {
      id: 'multiplayer-error',
      label: 'Multiplayer refused the read: a guest, or the plugin is off',
      state: 'error',
      viewport: 'desktop',
      fixtures: [
        { operation: 'multiplayer.status', reply: { ok: false, error: 'MultiplayerFailure: a guest cannot see what is shared' } },
        { operation: 'multiplayer.exposure', reply: { ok: false, error: 'MultiplayerFailure: a guest cannot see what is shared' } },
      ],
    },
    {
      id: 'multiplayer-populated',
      label: 'The owner sees an invitation, its guest and a project rule; public pages are off',
      state: 'populated',
      viewport: 'desktop',
      fixtures: populated,
    },
    {
      id: 'multiplayer-populated-chip',
      label: 'The thread header’s reach chip for a thread with one guest',
      state: 'populated',
      viewport: 'desktop',
      fixtures: [{ operation: 'multiplayer.summary', reply: { ok: true, output: chip } }],
    },
    { id: 'multiplayer-phone', label: 'Active exposure on a phone: each row a card', state: 'phone', viewport: 'phone', fixtures: populated },
  ],
})
