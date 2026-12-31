import { defineScenes } from '@notrecode/ui-scenes/contracts'

/**
 * The Host panel (`plugins/host-monitor/src/ui/host.ts`): reading the machine, a failed read, and a busy Mac with a
 * claude turn, the server and a supervised dev server, on desktop and phone.
 */

const gib = 1024 ** 3

const history = [0, 1, 2, 3, 4, 5].map(index => ({
  at: 1765999900000 + index * 2000,
  cpuPercent: 20 + ((index * 13) % 40),
  memoryUsedBytes: (20 + index * 0.3) * gib,
  load1: 2.5 + index * 0.1,
  receivedPerSecond: index === 0 ? null : (1 + index) * 1024 ** 2,
  sentPerSecond: index === 0 ? null : (100 + index * 40) * 1024,
  notrecodeCpuPercent: 6 + index,
  notrecodeMemoryBytes: 1.6 * gib,
}))

const metrics = {
  ok: true as const,
  output: {
    host: { name: 'build-box', platform: 'darwin', cores: 10 },
    at: 1765999910000,
    cpuPercent: 42.5,
    load: { one: 3.1, five: 2.8, fifteen: 2.2 },
    memory: { totalBytes: 32 * gib, usedBytes: 21.5 * gib },
    disk: { path: '/Users/me/.notrecode', totalBytes: 994 * gib, availableBytes: 296 * gib },
    network: { receivedPerSecond: 6 * 1024 ** 2, sentPerSecond: 300 * 1024 },
    history,
    notrecode: [
      { owner: { kind: 'harness', label: 'claude', thread: null }, processes: 3, cpuPercent: 61.2, memoryBytes: 0.9 * gib },
      { owner: { kind: 'server', label: 'NOTREcode server', thread: null }, processes: 1, cpuPercent: 12.4, memoryBytes: 0.4 * gib },
      { owner: { kind: 'test', label: 'vitest', thread: null }, processes: 4, cpuPercent: 8.2, memoryBytes: 0.6 * gib },
      { owner: { kind: 'supervised', label: 'web-dev', thread: 'th_web' }, processes: 2, cpuPercent: 3.1, memoryBytes: 0.3 * gib },
      { owner: { kind: 'supervised', label: 'Terminal p247', thread: 'th_land' }, processes: 1, cpuPercent: 0, memoryBytes: 7.2 * 1024 ** 2 },
    ],
    threads: [
      { thread: 'th_land', title: 'Fix the flaky land queue', processes: 5, cpuPercent: 61.2, memoryBytes: 1.2 * gib },
      { thread: 'th_tests', title: 'Port the usage page from dshfiles', processes: 4, cpuPercent: 8.2, memoryBytes: 0.6 * gib },
      { thread: 'th_web', title: 'Plan the Fleet page', processes: 2, cpuPercent: 3.1, memoryBytes: 0.3 * gib },
    ],
    unavailable: [],
  },
}

/** This machine only: the panel offers no picker, as on an installation with neither paired hosts nor a fleet. */
const targets = { operation: 'machine.targets', reply: { ok: true as const, output: { targets: [{ _tag: 'Local', name: 'This machine' }] } } }

/** This machine and a connected fleet worker: the picker offers both, and the worker is read through the coordinator. */
const fleetTargets = {
  operation: 'machine.targets',
  reply: {
    ok: true as const,
    output: {
      targets: [
        { _tag: 'Local', name: 'build-box' },
        { _tag: 'Worker', id: 'linux-box', name: 'linux-box', connected: true, freeDiskBytes: 412 * gib, freeMemoryBytes: 41 * gib },
      ],
    },
  },
}
const workerMetrics = {
  ok: true as const,
  output: {
    ...metrics.output,
    host: { name: 'linux-box', platform: 'linux', cores: 16 },
    memory: { totalBytes: 64 * gib, usedBytes: 23 * gib },
    disk: { path: '/home/me/.notrecode', totalBytes: 1863 * gib, availableBytes: 412 * gib },
  },
}

const row = (pid: number, name: string, cpuPercent: number, memoryBytes: number, owner: { kind: string; label: string; thread: string | null } | null) => ({
  pid,
  ppid: 1,
  name,
  command: `/usr/local/bin/${name} --long-flag value`,
  cpuPercent,
  memoryBytes,
  cpuTimeMs: 125_400,
  owner,
  killable: owner !== null && owner.kind !== 'server',
})

const processes = {
  ok: true as const,
  output: {
    at: 1765999910000,
    scope: 'notrecode' as const,
    matched: 5,
    processes: [
      row(900, 'claude', 58.3, 0.5 * gib, { kind: 'harness', label: 'claude', thread: null }),
      row(812, 'notre serve :7340', 12.4, 0.4 * gib, { kind: 'server', label: 'NOTREcode server', thread: null }),
      row(950, 'node', 8.2, 0.3 * gib, { kind: 'test', label: 'vitest', thread: null }),
      row(501, 'zed', 4.2, 0.8 * gib, null),
      row(702, 'node', 3.1, 0.2 * gib, { kind: 'supervised', label: 'web-dev', thread: 'th_web' }),
    ],
  },
}

const noLimits = { operation: 'machine.limits', reply: { ok: true as const, output: { limits: [] } } }
const surplusLimits = {
  operation: 'machine.limits',
  reply: {
    ok: true as const,
    output: {
      limits: [
        {
          command: 'tsrs',
          max: 1,
          running: 3,
          surplus: [
            row(951, 'tsrs', 2.1, 0.4 * gib, { kind: 'child', label: 'tsrs', thread: null }),
            row(952, 'tsrs', 1.9, 0.4 * gib, { kind: 'child', label: 'tsrs', thread: null }),
          ],
          leftAlone: [],
        },
        {
          command: 'claude',
          max: 1,
          running: 2,
          surplus: [],
          leftAlone: [row(900, 'claude', 58.3, 0.5 * gib, { kind: 'harness', label: 'claude', thread: null })],
        },
      ],
    },
  },
}

export default defineScenes({
  plugin: 'host-monitor',
  scenes: [
    {
      id: 'host-monitor-empty',
      label: 'NOTREcode runs nothing else here and no process is listed',
      state: 'empty',
      viewport: 'desktop',
      fixtures: [
        targets,
        { operation: 'machine.metrics', reply: { ok: true, output: { ...metrics.output, notrecode: [], threads: [] } } },
        { operation: 'machine.processes', reply: { ok: true, output: { at: 1765999910000, scope: 'notrecode', matched: 0, processes: [] } } },
        noLimits,
      ],
    },
    { id: 'host-monitor-loading', label: 'Reading this machine', state: 'loading', viewport: 'desktop', fixtures: [] },
    {
      id: 'host-monitor-error',
      label: 'The machine could not be read',
      state: 'error',
      viewport: 'desktop',
      fixtures: [targets, { operation: 'machine.metrics', reply: { ok: false, error: 'HostMonitorFailure: ps could not be started' } }, noLimits],
    },
    {
      id: 'host-monitor-populated',
      label: 'A busy Mac: a claude turn, the server, a test run and a supervised dev server',
      state: 'populated',
      viewport: 'desktop',
      fixtures: [targets, { operation: 'machine.metrics', reply: metrics }, { operation: 'machine.processes', reply: processes }, surplusLimits],
    },
    {
      id: 'host-monitor-phone',
      label: 'The machine on a phone',
      state: 'phone',
      viewport: 'phone',
      fixtures: [targets, { operation: 'machine.metrics', reply: metrics }, { operation: 'machine.processes', reply: processes }, surplusLimits],
    },
    {
      id: 'host-monitor-worker',
      label: 'A fleet worker picked from the header, read through the coordinator',
      state: 'populated',
      viewport: 'desktop',
      fixtures: [fleetTargets, { operation: 'machine.metrics', reply: workerMetrics }, { operation: 'machine.processes', reply: processes }, noLimits],
    },
  ],
})
