import { defineScenes } from '@notrecode/ui-scenes/contracts'
import type { Process } from '../src/contracts.ts'

/**
 * The Processes panel's scenes (`plugins/processes/src/ui/processes.ts`, owner round 29 item 8): nothing started yet,
 * the read in flight, a read that failed, and a working machine — a dev server with its port, a watcher restarted twice
 * and a terminal running, then the terminals and the lint run that ended, folded under them — each named by the thread
 * that started it (`threads.list`).
 */

/** 2026-12-05T17:00:00Z. */
const at = 1_796_490_000_000
const minute = 60_000

const process = (name: string, over: Partial<Process>): Process => ({
  name,
  command: 'pnpm run dev',
  cwd: '/Users/me/dev/notrecode-threads/thread-410c9f',
  thread: null,
  env: {},
  ports: {},
  restart: { policy: 'never', maxRestarts: 3 },
  status: 'running',
  pid: 48_213,
  exitCode: null,
  restarts: 0,
  startedAt: at - 40 * minute,
  updatedAt: at - 40 * minute,
  log: `/Users/me/.notrecode/processes/${name}.log`,
  note: null,
  terminal: false,
  ...over,
})

const login = '0c8cd44f-c9f8-46d7-a17b-6a8fa95cd830'
const gq56 = 'feacbe19-08f6-406e-b17e-1124f680b466'
const dweb = 'f10d4d36-c38d-4a53-a916-89fc1dea0f62'

/** One row of `threads.list`. */
const thread = (id: string, title: string) => ({
  id,
  title,
  project: '/Users/me/dev/notrecode',
  createdBy: { id: 'local', kind: 'human' as const, installation: null },
  createdAt: at - 400 * minute,
  updatedAt: at,
  archivedAt: null,
  forkedFrom: null,
  importedFrom: null,
})

const threads = [
  thread(login, 'Fix the flaky login test'),
  thread(gq56, 'gq56 health hint width'),
  thread(dweb, 'dogfood d-web: what colour is the focus ring'),
]

const machine: ReadonlyArray<Process> = [
  process('web-dev', { thread: login, command: 'pnpm --filter @notrecode/web run dev --port 5173', ports: { http: 5173 } }),
  process('typecheck-watch', { thread: dweb, command: 'node --run typecheck -- --watch', restarts: 2, restart: { policy: 'on-failure', maxRestarts: 5 } }),
  process(`terminal:${login}:p228`, { thread: login, command: '/bin/zsh -l', terminal: true, startedAt: at - 12 * minute }),
  process(`terminal:${login}:p9`, {
    thread: login,
    command: '/bin/zsh -l',
    terminal: true,
    status: 'failed',
    pid: null,
    exitCode: 1,
    note: 'Exited with code 1.',
    updatedAt: at - 25 * minute,
  }),
  process(`terminal:${dweb}:p9`, {
    thread: dweb,
    command: '/bin/zsh -l',
    terminal: true,
    status: 'failed',
    pid: null,
    exitCode: 1,
    note: 'Exited with code 1.',
    updatedAt: at - 70 * minute,
  }),
  process('lint', {
    thread: gq56,
    command: 'pnpm run lint',
    status: 'failed',
    pid: null,
    exitCode: 2,
    note: 'Exited with code 2.',
    updatedAt: at - 90 * minute,
  }),
  process('build', { command: 'pnpm run build', status: 'exited', pid: null, exitCode: 0, note: 'Exited with code 0.', updatedAt: at - 120 * minute }),
]

const titles = { operation: 'threads.list', reply: { ok: true as const, output: { threads, next: null, empty: [] } } }

export default defineScenes({
  plugin: 'processes',
  scenes: [
    {
      id: 'processes-empty',
      label: 'Nothing started from here yet',
      state: 'empty',
      viewport: 'desktop',
      fixtures: [{ operation: 'processes.list', reply: { ok: true, output: [] } }],
    },
    { id: 'processes-loading', label: 'Reading the processes', state: 'loading', viewport: 'desktop', fixtures: [] },
    {
      id: 'processes-error',
      label: 'The read failed',
      state: 'error',
      viewport: 'desktop',
      fixtures: [
        { operation: 'processes.list', reply: { ok: false, error: 'SupervisorUnavailable: no supervisor answers — run `notre processes supervisor`' } },
      ],
    },
    {
      id: 'processes-populated',
      label: 'A dev server, a watcher restarted twice and a terminal running; four finished, folded',
      state: 'populated',
      viewport: 'desktop',
      fixtures: [{ operation: 'processes.list', reply: { ok: true, output: [...machine] } }, titles],
    },
    {
      id: 'processes-phone',
      label: 'The same machine on a phone',
      state: 'phone',
      viewport: 'phone',
      fixtures: [{ operation: 'processes.list', reply: { ok: true, output: [...machine] } }, titles],
    },
  ],
})
