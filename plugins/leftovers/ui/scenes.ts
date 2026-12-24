import { ContextCards, uiContextCards } from '@notrecode/runtime-contracts/context-cards'
import { defineScenes } from '@notrecode/ui-scenes/contracts'
import { Schema } from 'effect'
import type { KindReport, Leftover } from '../src/contracts.ts'
import { CleanupPlan } from '../src/plan.ts'
import { threadCleanupCard } from '../src/ui-metadata.ts'

/**
 * The Leftovers panel's scenes (`plugins/leftovers/src/ui/panel.ts`, owner round 84): the tray of abandoned copies as the
 * real component draws it — a table grouped by reason, a copy that holds work blocked until it is landed or abandoned, one
 * that still holds ignored files, one a session is using, a size nobody measured, the read still in flight, a read that
 * failed, and nothing left over. The fixture answers `leftovers.list`, the one call the panel makes on open.
 * The Clean-up card beside a thread is drawn by the context column from `ui.contextCards`: its scenes answer with the
 * card `ContextCards.view` makes from the planned rows, so they show the view the kernel would send.
 */

const now = 1_766_000_000_000
const day = 86_400_000

const leftover = (over: Partial<Leftover> & Pick<Leftover, 'id'>): Leftover => ({
  kind: 'workspace',
  title: `copy ${over.id}`,
  detail: `detail ${over.id}`,
  since: now - 18 * day,
  removable: true,
  blocker: null,
  owner: { thread: null, by: null, test: false, pid: null, since: now },
  ownerGone: true,
  ...over,
})

const items: ReadonlyArray<Leftover> = [
  leftover({
    id: 'workspace:t1',
    title: 'agent-web-ux-r84',
    path: '/dev/notrecode-threads/agent-web-ux-r84',
    project: '/dev/notrecode',
    sizeBytes: 2_400_000_000,
  }),
  leftover({
    id: 'jj-workspace:/dev/notrecode|agent-x',
    kind: 'jj-workspace',
    title: 'agent-x',
    path: '/dev/notrecode/.jj-workspaces/agent-x',
    project: '/dev/notrecode',
    commits: 2,
    removable: false,
    blocker: 'Land its changes first.',
    sizeBytes: 1_200_000_000,
  }),
  leftover({
    id: 'jj-workspace:/dev/notrecode|agent-y',
    kind: 'jj-workspace',
    title: 'agent-y',
    path: '/dev/notrecode/.jj-workspaces/agent-y',
    project: '/dev/notrecode',
    ignoredFiles: 1,
    sizeBytes: 860_000_000,
  }),
  leftover({
    id: 'workspace:t3',
    title: 'agent-busy',
    path: '/dev/notrecode-threads/agent-busy',
    project: '/dev/notrecode',
    inUse: { by: 'node', pid: 4321 },
    sizeBytes: 1_800_000_000,
  }),
  leftover({ id: 'process:orphan-tsc', kind: 'process', title: 'tsc --watch', path: null, sizeBytes: null }),
]

const kinds: ReadonlyArray<KindReport> = [
  { kind: 'workspace', state: 'ok', count: 2, message: null },
  { kind: 'jj-workspace', state: 'ok', count: 2, message: null },
  { kind: 'process', state: 'ok', count: 1, message: null },
]

const list = (listed: ReadonlyArray<Leftover>) => ({
  ok: true as const,
  output: { items: listed, kinds, overBudget: [], asOf: now - 4 * 60_000, cached: false },
})

/** What the opened row holds: the commits nothing durable keeps, and the ignored file a delete would destroy. */
const detail = {
  ok: true as const,
  output: {
    details: [
      {
        id: 'jj-workspace:/dev/notrecode|agent-x',
        path: '/dev/notrecode/.jj-workspaces/agent-x',
        target: 'leftovers/agent-x',
        commits: [
          {
            changeId: 'qwerty123456',
            commitId: 'abcdef123456',
            description: 'fix retry backoff when the queue drains',
            at: now - 3 * day,
            filesChanged: 2,
            insertions: 38,
            deletions: 12,
            landed: 'no',
            pushed: false,
          },
          {
            changeId: 'zxcvbn654321',
            commitId: 'fedcba654321',
            description: '(no description)',
            at: now - 2 * day,
            filesChanged: 1,
            insertions: 4,
            deletions: 0,
            landed: 'no',
            pushed: false,
          },
        ],
        files: [{ path: '.env', sizeBytes: 128, looksSecret: true }],
        inUse: null,
        sizeBytes: 1_200_000_000,
        error: null,
      },
    ],
  },
}

/** The receipt a row's Remove opens: what goes, what it frees, and the copy that stays because it holds work. */
const preview = {
  ok: true as const,
  output: {
    action: 'remove',
    steps: ['remove'],
    items: [
      {
        id: 'workspace:t1',
        title: 'agent-web-ux-r84',
        path: '/dev/notrecode-threads/agent-web-ux-r84',
        outcome: 'will',
        commits: 0,
        files: 0,
        bytes: 2_400_000_000,
        note: null,
      },
      {
        id: 'jj-workspace:/dev/notrecode|agent-x',
        title: 'agent-x',
        path: '/dev/notrecode/.jj-workspaces/agent-x',
        outcome: 'blocked',
        commits: 2,
        files: 0,
        bytes: 1_200_000_000,
        note: 'It holds 2 commits nothing durable keeps: land or abandon them first.',
      },
    ],
    bytes: 2_400_000_000,
    counts: { will: 1, blocked: 1, skipped: 0 },
    token: 'scene-token',
    blocked: null,
  },
}

/** An archived thread's clean-up: a wake to turn off, a declared step, a server, a scratch folder, and a workspace that stays. */
const planned = CleanupPlan.rowsOf(
  [
    leftover({ id: 'trigger:w1', kind: 'trigger', title: 'Check the deploy' }),
    leftover({
      id: 'owned:step/close-pr',
      kind: 'owned',
      title: 'Close the draft',
      action: 'calls pr.close {"id":7}',
      brief: 'Close a pull request: id 7',
    }),
    leftover({ id: 'process:web', kind: 'process', title: 'web server' }),
    leftover({ id: 'owned:tmp//dev/notrecode/.tmp/shots', kind: 'owned', title: 'scratch folder', brief: 'scratch files' }),
    leftover({
      id: 'workspace:t1',
      title: 'This thread’s workspace',
      commits: 2,
      removable: false,
      blocker: 'Land its changes first.',
    }),
  ].map(row => ({ ...row, owner: { thread: 't1', by: { id: 'agent:builder', kind: 'agent' as const }, test: false, pid: null, since: now } })),
)

const cleanupCard = ContextCards.view({
  now,
  card: threadCleanupCard,
  answer: { items: planned, plan: CleanupPlan.threadPlanOf({ items: planned, kinds: [], automatic: false, title: null }) },
  threadId: 't1',
})

const cards = {
  operation: 'ui.contextCards',
  reply: {
    ok: true,
    output: Schema.decodeUnknownSync(Schema.Json)(Schema.encodeSync(uiContextCards.output)(cleanupCard === null ? [] : [cleanupCard])),
  },
} as const

export default defineScenes({
  plugin: 'leftovers',
  scenes: [
    {
      id: 'leftovers-panel',
      label: 'The tray: work, files, in use, safe',
      state: 'populated',
      viewport: 'desktop',
      fixtures: [
        { operation: 'leftovers.list', reply: list(items) },
        { operation: 'leftovers.inspect', reply: detail },
        { operation: 'leftovers.preview', reply: preview },
      ],
    },
    {
      id: 'leftovers-panel-phone',
      label: 'The tray on a phone',
      state: 'phone',
      viewport: 'phone',
      fixtures: [
        { operation: 'leftovers.list', reply: list(items) },
        { operation: 'leftovers.preview', reply: preview },
      ],
    },
    { id: 'leftovers-empty', label: 'Nothing left over', state: 'empty', viewport: 'desktop', fixtures: [{ operation: 'leftovers.list', reply: list([]) }] },
    { id: 'leftovers-loading', label: 'Reading the tray', state: 'loading', viewport: 'desktop', fixtures: [] },
    {
      id: 'leftovers-error',
      label: 'A read that failed',
      state: 'error',
      viewport: 'desktop',
      fixtures: [{ operation: 'leftovers.list', reply: { ok: false as const, error: 'KernelClientError: the server restarted; read again' } }],
    },
    {
      id: 'leftovers-cleanup-card',
      label: 'The Clean-up card of an archived thread: what goes, what stays and why',
      state: 'populated',
      viewport: 'desktop',
      fixtures: [cards],
    },
    { id: 'leftovers-cleanup-card-phone', label: 'The same Clean-up card at 390 px', state: 'phone', viewport: 'phone', fixtures: [cards] },
  ],
})
