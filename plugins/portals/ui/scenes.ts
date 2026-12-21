import { defineScenes } from '@notrecode/ui-scenes/contracts'
import type { PortalListed } from '../src/contracts.ts'
import type { Process } from '@notrecode/processes/contracts'

/**
 * The Portals panel's scenes (`plugins/portals/src/ui/portals.ts`, plans/sandbox.md chunk A): no portal
 * on the thread, the read still in flight, a read that failed, and the ports this machine's processes listen on beside
 * the two ended rows a thread keeps — one closed, one that ran out. A scene answers `portals.list` and `processes.list`, so the browser showcase, the
 * screenshot runner and the TUI scene test all render the same rows through the real panel and the real `/portals` screen.
 *
 * The thread a scene draws is the viewer's own (`apps/web/sandbox/islands.ts` passes it as the island's `threadId`).
 *
 * The panel reads "how long it has left" against the browser's clock, and a scene capture's page lives at one fixed
 * instant (`apps/web/test/scene-captures.ts` `sceneClock`): the open portal is dated from that instant, so it reads
 * `7 h 40 min left` with its Open in browser, Copy link, Extend and Close in every capture. The ended rows fold under one
 * group; the owner's port and process name are on the closed row (a `manage` holder sees them), and the expired one is a
 * reader's view.
 */

const now = 1_766_000_000_000
const hour = 3_600_000

const closed: PortalListed = {
  id: 'ptl_a1b2c3d4e5f6',
  thread: 't1',
  owner: 'local',
  port: 5173,
  process: 'dev-server',
  title: 'Preview the sandbox viewer',
  createdAt: now - 3 * hour,
  expiresAt: now - hour,
  closedAt: now - 2 * hour,
  status: 'closed',
}

const expired: PortalListed = {
  id: 'ptl_z9y8x7w6v5u4',
  thread: 't1',
  owner: 'pat',
  title: 'The staging build',
  createdAt: now - 26 * hour,
  expiresAt: now - 2 * hour,
  closedAt: null,
  status: 'expired',
}

/** The instant a scene capture lives at (`sceneClock`): the open portal's time left is measured against it. */
const captured = 1_796_490_000_000
const minute = 60_000

const open: PortalListed = {
  id: 'ptl_k7m3n9p2q4r6',
  thread: 't1',
  owner: 'local',
  port: 5173,
  process: 'dev-server',
  title: 'Review the new onboarding',
  createdAt: captured - 20 * minute,
  expiresAt: captured + 460 * minute,
  closedAt: null,
  status: 'open',
}

/** A second open portal, so the status chip (`src/ui/status.ts`) reads `2 portals` and its list has two rows. */
const api: PortalListed = { ...open, id: 'ptl_h5j6k7l8m9n0', port: 8787, process: 'api', title: 'The API preview', expiresAt: captured + 50 * minute }

const portals = (rows: ReadonlyArray<PortalListed>) => ({ ok: true as const, output: rows })

/** No managed process on this installation: the panel offers Share another port from its empty state. */
const noProcesses = { ok: true as const, output: [] }

const running = (name: string, thread: string | null, ports: Record<string, number>): Process => ({
  name,
  command: 'pnpm run dev',
  cwd: '/home/pat/notrecode',
  thread,
  env: {},
  ports,
  restart: { policy: 'never', maxRestarts: 3 },
  status: 'running',
  pid: 4242,
  exitCode: null,
  restarts: 0,
  startedAt: now - hour,
  updatedAt: now - hour,
  log: `/home/pat/.notrecode/processes/${name}.log`,
  note: null,
  terminal: false,
})

/** What VS Code's Ports view would list: this thread's dev server and terminal, and another thread's API. */
const listening = {
  ok: true as const,
  output: [running('dev-server', 't1', { web: 5173 }), running('terminal:t1:p12', null, { app: 3000 }), running('api', 't9', { http: 8787 })],
}

export default defineScenes({
  plugin: 'portals',
  scenes: [
    {
      id: 'portals-empty',
      label: 'No portal on this thread yet',
      state: 'empty',
      viewport: 'desktop',
      fixtures: [
        { operation: 'portals.list', reply: portals([]) },
        { operation: 'processes.list', reply: noProcesses },
      ],
    },
    { id: 'portals-loading', label: "Reading the thread's portals", state: 'loading', viewport: 'desktop', fixtures: [] },
    {
      id: 'portals-error',
      label: 'The read failed',
      state: 'error',
      viewport: 'desktop',
      fixtures: [
        { operation: 'portals.list', reply: { ok: false, error: 'PortalsError: database is locked — check the SQLite file' } },
        { operation: 'processes.list', reply: noProcesses },
      ],
    },
    {
      id: 'portals-populated',
      label: 'Three listening ports, an open portal, one closed and one that ran out',
      state: 'populated',
      viewport: 'desktop',
      fixtures: [
        { operation: 'portals.list', reply: portals([open, closed, expired]) },
        { operation: 'processes.list', reply: listening },
      ],
    },
    {
      id: 'portals-status-populated',
      label: 'The status bar counts two open portals and leaves the ended ones out',
      state: 'populated',
      viewport: 'desktop',
      fixtures: [
        { operation: 'portals.list', reply: portals([open, api, closed, expired]) },
        { operation: 'processes.list', reply: listening },
      ],
    },
    {
      id: 'portals-status-phone',
      label: 'The status bar portals chip on a phone',
      state: 'phone',
      viewport: 'phone',
      fixtures: [
        { operation: 'portals.list', reply: portals([open, api, closed, expired]) },
        { operation: 'processes.list', reply: listening },
      ],
    },
    {
      id: 'portals-phone',
      label: "The thread's portals on a phone",
      state: 'phone',
      viewport: 'phone',
      fixtures: [
        { operation: 'portals.list', reply: portals([open, closed, expired]) },
        { operation: 'processes.list', reply: listening },
      ],
    },
  ],
})
