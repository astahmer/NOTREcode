import { defineScenes } from '@notrecode/ui-scenes/contracts'

/**
 * The Storage panel (`plugins/disk/src/ui/panel.ts`): claiming a root, a failed walk, and a disk that is nearly full with
 * five measured workspaces (two in use), two empty ones folded away, three stale records to forget and a shared store —
 * on desktop and phone.
 */

const gib = 1024 ** 3
const g = (value: number): number => Math.round(value * gib)
const at = 1_796_490_000_000

const thread = (id: string, title: string, state: 'quiet' | 'idle' | 'running' | 'unknown', unique: number, total: number, blocked: string | null) => ({
  thread: id,
  title,
  rootId: `workspace:${id}`,
  path: `/Users/me/dev/project-threads/thread-${id}`,
  state,
  checked: blocked ?? (state === 'unknown' ? 'last write unknown' : 'no file written for 12 days'),
  blocked,
  sizeBytes: total,
  allocatedBytes: total,
  uniqueBytes: unique,
  sharedBytes: total - unique,
  roles: { checkout: Math.round(total * 0.1), dependencies: Math.round(total * 0.7), scratch: Math.round(total * 0.05), artifacts: Math.round(total * 0.15) },
  lastWriteAt: state === 'quiet' ? at - 12 * 24 * 3_600_000 : at - 3 * 60_000,
  complete: true,
})

const scan = {
  state: 'done' as const,
  mode: 'cached' as const,
  at,
  startedAt: at - 4_200,
  elapsedMs: 4_200,
  files: 812_004,
  dirs: 63_118,
  roots: [],
  errors: [],
  truncated: false,
  accuracy: 'estimated' as const,
  uncertainty: 'this volume can share bytes between copies (APFS clones), which a walk cannot see; unique sizes are an upper bound',
}

const volume = { path: '/Users/me', totalBytes: g(460), availableBytes: g(9.4), floorBytes: g(23) }

const populated = {
  volume,
  scan,
  threads: [
    thread('t1', 'Land the integrations batch', 'quiet', g(2.4), g(3.1), null),
    thread('t2', 'Fix the flaky land queue', 'running', g(0.6), g(2.9), 'vite is running in this workspace'),
    thread('t3', 'Disk usage plugin research', 'quiet', g(1.8), g(2.2), null),
    thread('t4', 'Phone dock overflow commands', 'idle', g(0.2), g(1.9), 'written 3 minutes ago'),
    thread('t5', 'Review strange effects', 'unknown', g(0.1), g(1.1), null),
    thread('t6', 'Rename the rail items', 'quiet', 0, 0, null),
    thread('t7', 'Answer the pairing question', 'quiet', 0, 0, null),
  ],
  stores: [
    {
      id: 'cache:pnpm-store',
      label: 'pnpm store',
      path: '/Users/me/.local/share/pnpm/store/v11',
      kind: 'package-store' as const,
      sizeBytes: g(22.4),
      reclaimableBytes: null,
      owner: 'pnpm store prune',
      hint: 'Removes packages no project uses; a later install downloads them again. Its own prune reports what it freed.',
    },
    {
      id: 'cache:node-compile',
      label: 'Node compile cache',
      path: '/Users/me/.notrecode/cache/node-compile',
      kind: 'compile-cache' as const,
      sizeBytes: g(0.4),
      reclaimableBytes: null,
      owner: 'a safe delete',
      hint: 'Node rebuilds it on the next run; deleting it costs one slower start.',
    },
  ],
  unattributed: [],
  gone: [
    { thread: 'g1', title: 'Spike the relay pairing', path: '/Users/me/dev/project-threads/thread-g1' },
    { thread: 'g2', title: 'Try the tmux bridge', path: '/Users/me/dev/project-threads/thread-g2' },
    { thread: 'g3', title: 'Old onboarding pass', path: '/Users/me/dev/project-threads/thread-g3' },
  ],
  ledger: [
    { at: at - 86_400_000, kind: 'store-prune', items: 1, promisedBytes: g(0.9), freedBytes: g(0.9) },
    { at: at - 172_800_000, kind: 'store-prune', items: 1, promisedBytes: g(0.8), freedBytes: g(0.8) },
  ],
  roots: [],
}

/** What Leftovers read in the finished threads' folders: t1 would lose nothing, t3 holds work and notes. The others are live. */
const leftover = (id: string, title: string, held: { readonly commits: number; readonly ignoredFiles: number }) => ({
  id: `workspace:${id}`,
  kind: 'workspace',
  title,
  detail: `its thread ${id} was archived`,
  since: at - 12 * 24 * 3_600_000,
  removable: held.commits + held.ignoredFiles === 0,
  blocker: held.commits + held.ignoredFiles === 0 ? null : 'Land its changes and save its files first.',
  owner: { thread: id, by: null, test: false, pid: null, since: at },
  ownerGone: true,
  path: `/Users/me/dev/project-threads/thread-${id}`,
  ...held,
})

const leftovers = {
  operation: 'leftovers.list',
  reply: {
    ok: true as const,
    output: {
      items: [
        leftover('t1', 'Land the integrations batch', { commits: 0, ignoredFiles: 0 }),
        leftover('t3', 'Disk usage plugin research', { commits: 2, ignoredFiles: 14 }),
      ],
      kinds: [],
      overBudget: [],
      asOf: at,
      cached: false,
    },
  },
}

export default defineScenes({
  plugin: 'disk',
  scenes: [
    {
      id: 'disk-empty',
      label: 'No root is measured yet',
      state: 'empty',
      viewport: 'desktop',
      fixtures: [
        {
          operation: 'disk.usage',
          reply: {
            ok: true,
            output: { ...populated, volume: { ...volume, availableBytes: g(320) }, threads: [], stores: [], unattributed: [], gone: [], ledger: [], roots: [] },
          },
        },
      ],
    },
    { id: 'disk-loading', label: 'Reading the last walk', state: 'loading', viewport: 'desktop', fixtures: [] },
    {
      id: 'disk-error',
      label: 'The walk could not read the volume',
      state: 'error',
      viewport: 'desktop',
      fixtures: [
        {
          operation: 'disk.usage',
          reply: { ok: false, error: 'DiskFailure: the free space of this machine could not be read — load the host-monitor built-in' },
        },
      ],
    },
    {
      id: 'disk-populated',
      label: 'A disk that is nearly full: five workspaces, two in use, one shared store',
      state: 'populated',
      viewport: 'desktop',
      fixtures: [{ operation: 'disk.usage', reply: { ok: true, output: populated } }, leftovers],
    },
    {
      id: 'disk-phone',
      label: 'The same disk on a phone',
      state: 'phone',
      viewport: 'phone',
      fixtures: [{ operation: 'disk.usage', reply: { ok: true, output: populated } }, leftovers],
    },
  ],
})
