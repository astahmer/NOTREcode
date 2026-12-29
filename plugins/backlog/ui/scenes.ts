import { defineScenes } from '@notrecode/ui-scenes/contracts'
import type { Board, Column, Item, Readiness } from '../src/contracts.ts'

/**
 * The Backlog island's scenes (`plugins/backlog/src/ui/board.ts`, plans/sandbox.md chunk A): a board with no
 * item, the read still in flight, a read that failed, and the five states an item can be in — claimed and in progress, a
 * run that failed, one held in review, one mirrored from a tracker, and one closed. A scene answers `backlog.list` with
 * the board it sends, so the `.effect` test, the browser showcase and the screenshot runner all render the same columns
 * and cards through the real component.
 *
 * A moment in a capture never moves: the fixtures were written against one fixed clock. `backlog-loading` declares no
 * fixture on purpose — its read never settles, which is what the loading scene shows. `backlog-phone` draws the populated
 * board at 390 px, where the columns scroll sideways instead of shrinking; `backlog-item-phone` opens an unclaimed item
 * there, so its head holds Start agent. `backlog-feed` (and `backlog-feed-phone`) open the same
 * board in its Feed layout with the layout's own button: the capture box over the items by last activity, and triage's
 * suggestion.
 *
 * `backlog-history`, `backlog-history-inline` and `backlog-history-one` open an item on its page, scrolled to its history
 * (`plugins/backlog/src/ui/history.ts`): twelve versions in each layout, and an item nobody edited.
 *
 * `backlog-ready` and `backlog-ready-phone` draw the Ready work panel (`plugins/backlog/src/ui/ready.ts`) over the same
 * week, as `backlog.ready` answers it: what an agent can start now, then why each other item waits, with the claimed
 * item opened on its reasons.
 *
 * The error scene renders the board's off state: the island reads any failure of `backlog.list` — a failed read included,
 * since this scene's refusal names the operation — as "the plugin is off", which is what the switch it offers turns on.
 */

const now = 1_766_000_000_000
const hour = 3_600_000

const column = (id: string, name: string, category: Column['category']): Column => ({ id, name, category })

const columns: ReadonlyArray<Column> = [
  column('backlog', 'Inbox', 'backlog'),
  column('todo', 'Todo', 'todo'),
  column('doing', 'In progress', 'doing'),
  column('review', 'Review', 'review'),
  column('done', 'Done', 'done'),
]

const person = { id: 'local', kind: 'human' }
const agent = { id: 'explorer', kind: 'agent' }
const source = { id: 'tracker:linear', kind: 'service' }

/** Two projects, so the header offers its Project filter and the cards name theirs. */
const viewer = '/home/me/src/scene-viewer'
const website = '/home/me/src/website'

const item = (input: {
  readonly id: string
  readonly title: string
  readonly status: string
  readonly priority: Item['priority']
  readonly body?: string
  readonly tags?: ReadonlyArray<string>
  readonly attention?: Item['attention']
  readonly attentionNote?: string
  readonly claim?: Item['claim']
  readonly external?: Item['external']
  readonly links?: Item['links']
  readonly revision?: number
  readonly estimate?: number
  readonly dueOn?: string
  readonly parent?: string
  readonly project?: string
  readonly assignee?: Item['assignee']
  readonly updatedAt?: number
  readonly createdAt?: number
}): Item => ({
  id: input.id,
  title: input.title,
  body: input.body ?? '',
  status: input.status,
  priority: input.priority,
  tags: [...(input.tags ?? [])],
  assignee: input.assignee ?? (input.claim === undefined || input.claim === null ? null : input.claim.holder),
  parent: input.parent ?? null,
  project: input.project ?? null,
  attention: input.attention ?? 'none',
  attentionNote: input.attentionNote ?? null,
  links: [...(input.links ?? [])],
  claim: input.claim ?? null,
  external: input.external ?? null,
  budgetMicros: null,
  estimate: input.estimate ?? null,
  dueOn: input.dueOn ?? null,
  rank: 0,
  revision: input.revision ?? 1,
  createdBy: person,
  createdAt: input.createdAt ?? now - 6 * hour,
  updatedAt: input.updatedAt ?? now - hour,
})

const claimed = item({
  id: 'k3f9',
  project: viewer,
  title: 'Open a scene by its URL in the viewer',
  status: 'doing',
  priority: 'high',
  body: 'A deep link names one scene, so a capture, a docs page and a person load the same page.',
  tags: ['sandbox'],
  claim: { holder: agent, at: now - 2 * hour, until: now + hour },
  links: [{ type: 'thread' as const, target: 't1', relation: 'attempt' as const, at: now - 2 * hour }],
  revision: 3,
  estimate: 5,
  dueOn: '2025-12-20',
})

/** Two sub-items of the claimed one: the card reads 1/2 sub. */
const firstChild = item({ id: 'c1h8', title: 'Parse the scene id from the query', status: 'done', priority: 'high', parent: 'k3f9', estimate: 2 })
const secondChild = item({
  id: 'c2h9',
  title: 'Scroll the picked scene into view',
  status: 'todo',
  priority: 'medium',
  parent: 'k3f9',
  estimate: 3,
  tags: ['sandbox'],
})

const blocked = item({
  id: 'm7p2',
  project: viewer,
  title: 'Price the fixture before the capture runs',
  status: 'todo',
  priority: 'urgent',
  tags: ['capture'],
  estimate: 1,
  attention: 'blocked',
  attentionNote: 'the run failed: the fixture does not match its output',
  links: [{ type: 'run' as const, target: 'run-scene-1', relation: 'attempt' as const, at: now - hour }],
})

const inReview = item({ id: 'r5c8', title: 'Group the viewer list by plugin', status: 'review', priority: 'medium', attention: 'review' })

const mirrored = item({
  id: 'z2q6',
  title: 'Mirror the tracker issue that closed',
  status: 'backlog',
  priority: 'low',
  tags: ['sync'],
  attention: 'tracker',
  attentionNote: 'linear closed NOTRE-142',
  external: { source: 'linear', key: 'NOTRE-142', url: 'https://linear.app/notrecode/issue/NOTRE-142', state: 'closed', version: '7', syncedAt: now - hour },
})

const shipped = item({ id: 'd4v7', title: 'Ship the phone layout', status: 'done', priority: 'none', revision: 2, updatedAt: now - 30 * hour })

const owner = { id: 'astahmer', kind: 'human' }
const day = 24 * hour

/** The rest of a week of real work, so every column, chip and feed day has something to draw. */
const week: ReadonlyArray<Item> = [
  item({
    id: 'n4b8',
    project: website,
    title: 'Retry does nothing after a **timeout**',
    status: 'backlog',
    priority: 'high',
    tags: ['bug', 'web'],
    body: 'Seen on the phone layout:\n- start a run\n- drop the network\n- press `Retry`',
    updatedAt: now - hour / 3,
    createdAt: now - hour / 3,
  }),
  item({
    id: 'q8w3',
    title: 'Should the feed hide done items?',
    status: 'backlog',
    priority: 'none',
    tags: ['question'],
    updatedAt: now - 2 * hour,
    createdAt: now - 2 * hour,
  }),
  item({
    id: 'h6t2',
    title: 'A keyboard cheat sheet on `?`',
    status: 'backlog',
    priority: 'none',
    tags: ['idea'],
    updatedAt: now - day - 3 * hour,
    createdAt: now - day - 3 * hour,
  }),
  item({
    id: 'a9k4',
    project: website,
    title: 'Show the estimate total in each column header',
    status: 'todo',
    priority: 'medium',
    tags: ['board'],
    estimate: 2,
    dueOn: '2025-12-19',
    assignee: owner,
    updatedAt: now - 3 * day,
  }),
  item({
    id: 'f3j7',
    title: 'Remember folded columns in the link',
    status: 'todo',
    priority: 'low',
    tags: ['board', 'url'],
    estimate: 1,
    updatedAt: now - 4 * day,
  }),
  item({
    id: 'w2e5',
    project: website,
    title: 'Render comment bodies as Markdown in the peek',
    status: 'doing',
    priority: 'high',
    tags: ['peek'],
    estimate: 3,
    dueOn: '2025-12-16',
    assignee: owner,
    body: 'Use the timeline renderer (`@notrecode/web-plugin/markdown`) so a comment reads like a message.',
    updatedAt: now - 5 * hour,
  }),
  item({
    id: 'v7y1',
    project: viewer,
    title: 'Move a card to the top with Alt+Shift+↑',
    status: 'review',
    priority: 'medium',
    tags: ['keyboard'],
    estimate: 1,
    assignee: agent,
    updatedAt: now - day,
  }),
  item({ id: 'x5r3', title: 'Count sub-items on the parent card', status: 'done', priority: 'low', tags: ['board'], estimate: 1, updatedAt: now - 2 * day }),
]

const board = (items: ReadonlyArray<Item>) => ({ ok: true as const, output: { columns, items } satisfies Board })

const populated = [claimed, blocked, inReview, mirrored, shipped, firstChild, secondChild, ...week]

/**
 * The claimed item opened in the peek: its sub-items, a Markdown comment from its agent, what it spent, and the earlier
 * versions of it (plans/work/backlog-versions.md): a person's renamed title and column, and the agent's first
 * description, with the line that changed. `backlog.restore` answers so the page's Restore can be pressed.
 */
const claimedDetail = {
  ok: true as const,
  output: {
    item: claimed,
    comments: [
      {
        id: 'cm1',
        item: 'k3f9',
        author: agent,
        body: 'Parsed the id with `URLSearchParams`; **scrolling** the picked scene into view is next (b:c2h9).',
        at: now - 90 * 60_000,
        externalId: null,
      },
    ],
    activity: [
      { id: 'a1', item: 'k3f9', at: now - 6 * hour, actor: person, kind: 'created' as const, text: 'created in todo', changes: [] },
      {
        id: 'a5',
        item: 'k3f9',
        at: now - 5 * hour,
        actor: person,
        kind: 'updated' as const,
        text: 'updated title, body',
        changes: [
          { field: 'title', before: 'Scene viewer', after: 'Open a scene by its URL in the viewer' },
          {
            field: 'body',
            // Five lines gone, one added: more than a row shows, so the rest waits behind one press.
            before: 'A deep link names one scene.\nA capture loads it.\nA docs page loads it.\nA person loads it.\nOne line per reader.',
            after: claimed.body,
          },
        ],
      },
      { id: 'a2', item: 'k3f9', at: now - 2 * hour, actor: agent, kind: 'claimed' as const, text: 'claimed it for an hour', changes: [] },
      {
        id: 'a3',
        item: 'k3f9',
        at: now - 2 * hour,
        actor: agent,
        kind: 'moved' as const,
        text: 'todo → doing',
        changes: [{ field: 'status', before: 'todo', after: 'doing' }],
      },
    ],
    receipts: [],
    spent: { calls: 12, tokens: 48_210, costMicros: 182_000 },
    children: ['c1h8', 'c2h9'],
    tracker: null,
  },
}

/** `backlog.restore` on the scene: the earlier title goes back, and the page reads the item again. */
const restored = { ok: true as const, output: { applied: true, field: 'title', from: claimed.title, to: 'Scene viewer', item: claimed, pushes: null } }

/**
 * The mirrored item, unclaimed, opened on its page: the head carries the longest breadcrumb (the tracker key after the
 * id), the counter, the steps and Start agent, which is what `backlog-item-phone` measures at 390 px.
 */
const mirroredDetail = {
  ok: true as const,
  output: {
    item: mirrored,
    comments: [],
    activity: [
      { id: 'a4', item: 'z2q6', at: now - 3 * hour, actor: source, kind: 'created' as const, text: 'imported NOTRE-142 from linear', changes: [] },
      {
        id: 'a6',
        item: 'z2q6',
        at: now - 2 * hour,
        actor: source,
        kind: 'synced' as const,
        text: 'text; state closed',
        changes: [{ field: 'title', before: 'Mirror the closed tracker issue', after: mirrored.title }],
      },
    ],
    receipts: [],
    spent: { calls: 0, tokens: 0, costMicros: 0 },
    children: [],
    tracker: { id: 'linear', kind: 'linear', push: false },
  },
}

const rae = { id: 'rae', kind: 'human' }
const kit = { id: 'agent:kit', kind: 'agent' }

/** What the trail map item asks for, before and after its last edit: too long for `backlog.get`, so the page reads it. */
const trailText = (kept: string) =>
  `When someone saves a trail map, keep a copy on this device so they can open it without a signal.

### Before leaving

Show the download size and the name of the trail. Let the walker cancel while the map is downloading.

${kept}

### On the trail

Open the saved map at the last zoom level. Show the date of the last update below the trail name.

If the route changes, offer to download the new map the next time the device is online.`
const trailBefore = trailText('Remove saved maps after 30 days.')
const trailAfter = trailText('Keep saved maps until the walker removes them.')

/** A mirrored item with twelve versions over three days, closed in Linear by its last move. */
const trail = item({
  id: 't4m2',
  title: 'Save trail maps offline',
  status: 'done',
  priority: 'medium',
  body: trailAfter,
  tags: ['maps'],
  assignee: rae,
  dueOn: '2025-12-22',
  external: { source: 'linear', key: 'TRAIL-42', url: 'https://linear.app/trail/issue/TRAIL-42', state: 'closed', version: '12', syncedAt: now - hour },
  revision: 12,
})

/** The same item the day it was written: one version, nothing to open. */
const fresh = item({ id: 'f8n1', title: 'Share a trail with a friend', status: 'todo', priority: 'medium', tags: ['maps'], assignee: rae })

type Changes = ReadonlyArray<{
  readonly field: string
  readonly before: string | null
  readonly after: string | null
  readonly long?: { readonly before: number; readonly after: number }
}>

const trailWrites: ReadonlyArray<readonly [hours: number, who: typeof rae, changes: Changes]> = [
  [50, rae, []],
  [48.5, kit, [{ field: 'status', before: 'backlog', after: 'todo' }]],
  [46.7, kit, [{ field: 'body', before: 'Keep a trail map on the device.', after: 'Keep a trail map on the device.\n\nShow its size before the download.' }]],
  [44.2, rae, [{ field: 'priority', before: 'none', after: 'medium' }]],
  [29.8, kit, [{ field: 'title', before: 'Offline maps', after: trail.title }]],
  [27.5, kit, [{ field: 'assignee', before: null, after: 'human:rae' }]],
  [
    24.3,
    rae,
    [
      { field: 'tags', before: null, after: 'maps' },
      { field: 'estimate', before: null, after: '3' },
    ],
  ],
  [22.9, kit, [{ field: 'status', before: 'todo', after: 'doing' }]],
  [9.4, rae, [{ field: 'dueOn', before: null, after: '2025-12-22' }]],
  [8.1, kit, [{ field: 'status', before: 'doing', after: 'review' }]],
  [6.4, kit, [{ field: 'body', before: null, after: null, long: { before: trailBefore.length, after: trailAfter.length } }]],
  [5, rae, [{ field: 'status', before: 'review', after: 'done' }]],
]

const trailDetail = {
  ok: true as const,
  output: {
    item: trail,
    comments: [],
    activity: trailWrites.map(([hours, actor, changes], index) => ({
      id: `v${String(index + 1)}`,
      item: trail.id,
      at: now - hours * hour,
      actor,
      kind: index === 0 ? ('created' as const) : ('updated' as const),
      text: index === 0 ? 'created in backlog' : 'updated',
      changes,
    })),
    receipts: [],
    spent: { calls: 0, tokens: 0, costMicros: 0 },
    children: [],
    tracker: { id: 'linear', kind: 'linear', push: true },
  },
}

const freshDetail = {
  ok: true as const,
  output: {
    item: fresh,
    comments: [],
    activity: [{ id: 'w1', item: fresh.id, at: now - 5 * hour, actor: rae, kind: 'created' as const, text: 'created in todo', changes: [] }],
    receipts: [],
    spent: { calls: 0, tokens: 0, costMicros: 0 },
    children: [],
    tracker: null,
  },
}

const trailFixtures = [
  { operation: 'backlog.list', reply: board([trail, fresh]) },
  { operation: 'backlog.get', reply: trailDetail },
  { operation: 'backlog.version', reply: { ok: true as const, output: { field: 'body', before: trailBefore, after: trailAfter } } },
  {
    operation: 'backlog.restore',
    reply: { ok: true as const, output: { applied: true, field: 'status', from: 'done', to: 'review', item: trail, pushes: null } },
  },
]

/** What triage would do with the inbox: the feed draws the high bug as a suggestion to accept. */
const suggestions = {
  ok: true as const,
  output: [
    { id: 'n4b8', outcome: 'accepted' as const, reason: 'a high bug' },
    { id: 'q8w3', outcome: 'kept' as const, reason: 'a note, idea or question stays in the inbox' },
  ],
}

/** `backlog.ready` over the week: the ready items by priority, then the ones that wait and why. */
const readiness = (input: { readonly item: Item; readonly reasons?: Readiness['reasons']; readonly dependsOn?: ReadonlyArray<string> }): Readiness => ({
  id: input.item.id,
  title: input.item.title,
  status: input.item.status,
  priority: input.item.priority,
  ready: (input.reasons ?? []).length === 0,
  reasons: [...(input.reasons ?? [])],
  dependsOn: [...(input.dependsOn ?? [])],
  children: populated.filter(each => each.parent === input.item.id).map(each => each.id),
})

const [retry, question, cheatSheet, estimates, folded, markdown, moveToTop] = week

const ready = {
  ok: true as const,
  output: [
    readiness({ item: blocked }),
    ...[retry, estimates, secondChild, mirrored, question, cheatSheet].flatMap(each => (each === undefined ? [] : [readiness({ item: each })])),
    readiness({
      item: claimed,
      reasons: [
        { _tag: 'InProgress', status: 'doing' },
        { _tag: 'Claimed', holder: agent, until: now + hour },
        { _tag: 'OpenChildren', items: ['c2h9'] },
      ],
    }),
    ...(markdown === undefined ? [] : [readiness({ item: markdown, reasons: [{ _tag: 'InProgress', status: 'doing' }] })]),
    ...(folded === undefined ? [] : [readiness({ item: folded, reasons: [{ _tag: 'BlockedBy', item: 'a9k4', status: 'todo' }], dependsOn: ['a9k4'] })]),
    ...[moveToTop, inReview].flatMap(each => (each === undefined ? [] : [readiness({ item: each, reasons: [{ _tag: 'InProgress', status: 'review' }] })])),
  ] satisfies ReadonlyArray<Readiness>,
}

export default defineScenes({
  plugin: 'backlog',
  scenes: [
    {
      id: 'backlog-empty',
      label: 'A board with no item on it',
      state: 'empty',
      viewport: 'desktop',
      fixtures: [{ operation: 'backlog.list', reply: board([]) }],
    },
    {
      id: 'backlog-loading',
      label: 'Reading the board',
      state: 'loading',
      viewport: 'desktop',
      fixtures: [],
    },
    {
      id: 'backlog-error',
      label: 'The read failed: why, and Retry',
      state: 'error',
      viewport: 'desktop',
      fixtures: [{ operation: 'backlog.list', reply: { ok: false, error: 'BacklogStoreError: database is locked — check the SQLite file' } }],
    },
    {
      id: 'backlog-populated',
      label: 'A week of work: claimed, blocked, in review, mirrored, overdue and done',
      state: 'populated',
      viewport: 'desktop',
      fixtures: [
        { operation: 'backlog.list', reply: board(populated) },
        { operation: 'backlog.triage', reply: suggestions },
        { operation: 'backlog.get', reply: claimedDetail },
        { operation: 'backlog.restore', reply: restored },
      ],
    },
    {
      id: 'backlog-feed',
      label: 'The Feed layout: the capture box over the week by last activity, and what triage suggests',
      state: 'populated',
      viewport: 'desktop',
      fixtures: [
        { operation: 'backlog.list', reply: board(populated) },
        { operation: 'backlog.triage', reply: suggestions },
      ],
    },
    {
      id: 'backlog-feed-phone',
      label: 'The Feed layout on a phone',
      state: 'phone',
      viewport: 'phone',
      fixtures: [
        { operation: 'backlog.list', reply: board(populated) },
        { operation: 'backlog.triage', reply: suggestions },
      ],
    },
    {
      id: 'backlog-ready',
      label: 'Ready work: what an agent can start now, and why the claimed item waits',
      state: 'populated',
      viewport: 'desktop',
      fixtures: [{ operation: 'backlog.ready', reply: ready }],
    },
    { id: 'backlog-ready-phone', label: 'Ready work on a phone', state: 'phone', viewport: 'phone', fixtures: [{ operation: 'backlog.ready', reply: ready }] },
    {
      id: 'backlog-phone',
      label: 'The board on a phone',
      state: 'phone',
      viewport: 'phone',
      fixtures: [
        { operation: 'backlog.list', reply: board(populated) },
        { operation: 'backlog.triage', reply: suggestions },
        { operation: 'backlog.get', reply: claimedDetail },
        { operation: 'backlog.restore', reply: restored },
      ],
    },
    {
      id: 'backlog-item-phone',
      label: 'An unclaimed item opened on a phone: its breadcrumb, counter and Start agent fit the head',
      state: 'phone',
      viewport: 'phone',
      fixtures: [
        { operation: 'backlog.list', reply: board(populated) },
        { operation: 'backlog.triage', reply: suggestions },
        { operation: 'backlog.get', reply: mirroredDetail },
      ],
    },
    {
      id: 'backlog-history',
      label: 'An item with twelve versions: the list on the left, the picked version on the right, and what a restore sends to Linear',
      state: 'populated',
      viewport: 'desktop',
      fixtures: trailFixtures,
    },
    {
      id: 'backlog-history-inline',
      label: 'The same twelve versions with the `historyLayout` setting on inline: a version opens under its row',
      state: 'populated',
      viewport: 'desktop',
      fixtures: [
        ...trailFixtures,
        {
          operation: 'config.get',
          reply: {
            ok: true,
            output: {
              settings: [
                {
                  key: 'backlog.historyLayout',
                  plugin: 'backlog',
                  value: 'inline',
                  source: 'installation',
                  default: 'reader',
                  hasDefault: true,
                  modified: true,
                  layers: [{ source: 'installation', active: true, value: 'inline', location: '/Users/me/.notrecode/config.json' }],
                  apply: 'live',
                  scopes: ['installation', 'project'],
                  secret: false,
                  description: 'How an item’s page shows its earlier versions.',
                  note: null,
                },
              ],
            },
          },
        },
      ],
    },
    {
      id: 'backlog-history-one',
      label: 'An item with one version: who created it, and nothing to open',
      state: 'empty',
      viewport: 'desktop',
      fixtures: [
        { operation: 'backlog.list', reply: board([trail, fresh]) },
        { operation: 'backlog.get', reply: freshDetail },
      ],
    },
  ],
})
