import { defineScenes } from '@notrecode/ui-scenes/contracts'
import type { FleetHost, HostToolsReport, HostToolsUpdate, HostToolStep, ToolReading } from '../src/contracts.ts'
import { HostHours } from '../src/allowed-hours.ts'
import { hostAbsence } from '../src/host-absence.ts'
import { HostTools } from '../src/host-tools.ts'

/**
 * The Fleet panel (`plugins/fleet/src/ui/hosts-panel.ts`): no machine joined yet, the roster still being read, a server
 * that hosts no coordinator, and this machine above four hosts — one busy on a thread, one a person paused and
 * annotated, one outside its allowed hours, one named before it ever joined — each connected one with its own CPU, memory, load, disk and slot meters,
 * on a desktop and on a phone; and a fleet that is all away, one machine outside its hours beside
 * one that does not answer, each with its cause and, where a person can do something, its next step.
 */

const at = 1_796_490_000_000
const minute = 60_000
const gib = 1024 ** 3

const host = (over: Partial<FleetHost> & Pick<FleetHost, 'id'>): FleetHost => ({
  name: '',
  connected: true,
  status: 'online',
  firstSeenAt: at - 7 * 24 * 60 * minute,
  lastSeenAt: at,
  platform: 'linux',
  arch: 'x64',
  cpus: 16,
  slots: 4,
  outstanding: 0,
  threads: [],
  freeDiskBytes: 220 * gib,
  freeMemoryBytes: 24 * gib,
  weight: 1,
  paused: false,
  pausedUntil: null,
  hours: null,
  note: '',
  takesThreads: true,
  absence: null,
  landing: [],
  usedOverSsh: null,
  ...over,
})

/** Lent for the night only: away by day as asked, which must not read like a machine that stopped answering. */
const familyMac = host({
  id: 'family-mac',
  name: 'Family Mac',
  connected: false,
  status: 'offline',
  lastSeenAt: at - 4 * 60 * minute,
  platform: 'darwin',
  arch: 'arm64',
  cpus: 8,
  slots: 1,
  freeDiskBytes: null,
  freeMemoryBytes: null,
  hours: {
    allowed: { days: HostHours.days, from: '00:00', to: '08:00', timeZone: 'Europe/Paris' },
    words: 'Allowed 00:00–08:00',
    open: false,
    since: null,
    changesAt: at + 6 * 60 * minute,
  },
  absence: hostAbsence({ id: 'family-mac', lastSeenAt: at - 4 * 60 * minute, refused: null, mayRejoin: true, url: 'ws://100.64.0.1:7350' }),
  lastReading: {
    at: at - 4 * 60 * minute,
    status: {
      host: { name: 'family-mac', platform: 'darwin', cores: 8 },
      cpuPercent: 12,
      load: { one: 1.1, five: 1.1, fifteen: 1.1 },
      memory: { totalBytes: 16 * gib, usedBytes: 7 * gib },
      disk: { path: '/', totalBytes: 460 * gib, availableBytes: 180 * gib },
    },
  },
})

const roster: ReadonlyArray<FleetHost> = [
  host({
    id: 'linux-tower',
    name: 'Linux tower',
    status: 'busy',
    outstanding: 3,
    threads: ['t-1'],
    weight: 4,
    usedOverSsh: { at: at - 6 * minute, what: 'tests' },
  }),
  host({
    id: 'mac-mini',
    platform: 'darwin',
    arch: 'arm64',
    cpus: 10,
    slots: 2,
    freeDiskBytes: 6 * gib,
    status: 'paused',
    paused: true,
    pausedUntil: at + 90 * minute,
    note: 'Runs the release builds; never lands',
  }),
  familyMac,
  host({
    id: 'wsl-box',
    name: 'WSL box',
    connected: false,
    status: 'offline',
    lastSeenAt: 0,
    platform: 'unknown',
    arch: 'unknown',
    cpus: 0,
    slots: 0,
    freeDiskBytes: null,
    freeMemoryBytes: null,
    note: 'Windows; at most one suite',
    absence: hostAbsence({ id: 'wsl-box', lastSeenAt: 0, refused: null, mayRejoin: false, url: 'ws://100.64.0.1:7350' }),
  }),
]

const away = (over: Partial<FleetHost> & Pick<FleetHost, 'id' | 'name' | 'lastSeenAt'>, refused: 'signed-out' | 'worker-outdated' | null): FleetHost =>
  host({
    connected: false,
    status: 'offline',
    slots: 2,
    freeDiskBytes: null,
    freeMemoryBytes: null,
    absence: hostAbsence({
      id: over.id,
      lastSeenAt: over.lastSeenAt,
      refused: refused === null ? null : { cause: refused },
      mayRejoin: true,
      url: 'ws://100.64.0.1:7350',
    }),
    ...over,
  })

/** Nobody connected: a worker that stopped, one outside its hours, one refused for its version and one whose sign-in ran out. */
const offlineRoster: ReadonlyArray<FleetHost> = [
  away({ id: 'linux-tower', name: 'Linux tower', lastSeenAt: at - 25 * minute }, null),
  familyMac,
  away({ id: 'mac-mini', name: 'Mac mini', platform: 'darwin', arch: 'arm64', cpus: 10, lastSeenAt: at - 26 * 60 * minute }, 'worker-outdated'),
  away({ id: 'build-box', name: 'Build box', cpus: 8, lastSeenAt: at - 3 * 24 * 60 * minute }, 'signed-out'),
]

const hosts = (list: ReadonlyArray<FleetHost>) => ({ operation: 'fleet.machines', reply: { ok: true as const, output: { hosts: list } } })

const installed = (versions: Readonly<Record<string, string | null>>): ReadonlyArray<ToolReading> =>
  Object.entries(versions).map(([tool, version]) => ({ tool, state: 'installed', version }))
const missing = (tool: string): ToolReading => ({ tool, state: 'missing', version: null })
const current = installed({ node: '24.22.3', pnpm: '12.23.0', git: '2.56.0', jj: '0.48.0', flock: null, perl: null, chromium: '1255' })
const report = (over: Pick<HostToolsReport, 'host' | 'name'> & Partial<HostToolsReport>): HostToolsReport => ({
  checkedAt: null,
  checking: false,
  waiting: null,
  tools: [],
  ...over,
})
/** jj came from cargo, which needs no password; git came from the system, which does. */
const towerSteps: ReadonlyArray<HostToolStep> = [
  {
    tool: 'git',
    command: 'sudo apt-get install --only-upgrade -y git',
    by: 'person',
    manager: 'apt-get',
    to: null,
    undo: null,
    needsBytes: 0,
    note: 'It needs the password of an administrator there.',
  },
  {
    tool: 'jj',
    command: 'cargo install --locked jj-cli@0.48.0',
    by: 'notrecode',
    manager: 'cargo',
    to: '0.48.0',
    undo: 'cargo install --locked jj-cli@0.47.1',
    needsBytes: 4 * gib,
    note: '',
  },
]
/** The machine this server runs on, which nothing here updates. */
const here = report({
  host: 'local',
  name: 'studio',
  checkedAt: at - 4 * minute,
  tools: HostTools.judged({ readings: current, here: [], hereName: 'studio', steps: [], freeDiskBytes: null }),
})
/** A tower whose jj and git fell behind this machine, a Mac with everything, one that is away, and one never set up. */
const reports: ReadonlyArray<HostToolsReport> = [
  report({
    host: 'linux-tower',
    name: 'Linux tower',
    checkedAt: at - 25 * minute,
    waiting: { cause: 'fleet-work', sentence: 'It is running fleet work. Its tools are read once it is free.', next: null, command: null },
    tools: HostTools.judged({
      readings: [...installed({ node: '24.22.3', pnpm: '12.23.0', git: '2.43.0', jj: '0.47.1', flock: null, perl: null, chromium: '1255' }), missing('bun')],
      here: current,
      hereName: 'studio',
      steps: towerSteps,
      freeDiskBytes: 220 * gib,
    }),
  }),
  report({
    host: 'mac-mini',
    name: '',
    checkedAt: at - 4 * minute,
    tools: HostTools.judged({ readings: [...current, ...installed({ bun: '1.4.2' })], here: current, hereName: 'studio', steps: [], freeDiskBytes: 6 * gib }),
  }),
  ...(['family-mac', 'wsl-box'] as const).map(id =>
    report({
      host: id,
      name: '',
      waiting: { cause: 'offline', sentence: 'It is not connected. Its tools are read when it joins.', next: null, command: null },
    }),
  ),
]
const toolsOf = (hosts: ReadonlyArray<HostToolsReport>) => ({ operation: 'fleet.hostTools', reply: { ok: true as const, output: { hosts, here } } })
const tools = toolsOf(reports)

const updateOf = (over: Pick<HostToolsUpdate, 'host' | 'state' | 'steps'> & Partial<HostToolsUpdate>): HostToolsUpdate => ({
  group: 'every-1',
  askedAt: at - 3 * minute,
  endedAt: null,
  sentence: null,
  stopping: false,
  ...over,
})
const jjStep = { tool: 'jj', from: '0.47.1', to: '0.48.0', command: 'cargo install --locked jj-cli@0.48.0', undo: null, found: null, problem: null }
/** One press of "every machine": the tower updates its jj, the Mac waits for its turn. */
const updating = reports.map(each => {
  if (each.host === 'linux-tower') return { ...each, update: updateOf({ host: each.host, state: 'running', steps: [{ ...jjStep, state: 'running' }] }) }
  return each.host === 'mac-mini' ? { ...each, update: updateOf({ host: each.host, state: 'waiting', steps: [{ ...jjStep, state: 'waiting' }] }) } : each
})
const candidates = {
  operation: 'fleet.candidates',
  reply: {
    ok: true as const,
    output: {
      candidates: [
        { name: 'studio', address: 'studio.tail0000.ts.net', os: 'macOS', online: true, source: 'tailscale' },
        { name: 'linux-box', address: 'linux-box.tail0000.ts.net', os: 'linux', online: true, source: 'tailscale' },
      ],
      notes: [],
      self: { name: 'box-a', address: '100.64.0.1' },
    },
  },
}
interface Reading {
  readonly name: string
  readonly platform: string
  readonly cores: number
  readonly cpuPercent: number
  readonly load: number
  readonly usedMemory: number
  readonly totalMemory: number
  readonly freeDisk: number
  readonly totalDisk: number
}

const machineOf = (machine: Reading) => ({
  host: { name: machine.name, platform: machine.platform, cores: machine.cores },
  cpuPercent: machine.cpuPercent,
  load: { one: machine.load, five: machine.load, fifteen: machine.load },
  memory: { totalBytes: machine.totalMemory * gib, usedBytes: machine.usedMemory * gib },
  disk: { path: '/home', totalBytes: machine.totalDisk * gib, availableBytes: machine.freeDisk * gib },
})

// Every machine answers the status bar's light reading; no input is this one.
const hereReading = (machine: Reading) => ({ operation: 'machine.status', input: {}, reply: { ok: true as const, output: machineOf(machine) } })

// One answer per worker: the input picks it, so every row shows its own reading.
const reading = (input: { readonly worker: string }, machine: Reading) => ({
  operation: 'machine.status',
  input,
  reply: {
    ok: true as const,
    output: machineOf(machine),
  },
})

const readings = [
  hereReading({ name: 'studio', platform: 'darwin', cores: 12, cpuPercent: 38, load: 4.2, usedMemory: 22, totalMemory: 36, freeDisk: 310, totalDisk: 994 }),
  reading(
    { worker: 'linux-tower' },
    { name: 'linux-tower', platform: 'linux', cores: 16, cpuPercent: 93, load: 15.1, usedMemory: 40, totalMemory: 64, freeDisk: 220, totalDisk: 1863 },
  ),
  reading(
    { worker: 'mac-mini' },
    { name: 'mac-mini', platform: 'darwin', cores: 10, cpuPercent: 7, load: 0.8, usedMemory: 9, totalMemory: 16, freeDisk: 6, totalDisk: 228 },
  ),
]

/** A Mac whose worker could not start one system program: that one answer fills three columns, so three stay empty. */
const missingRoster: ReadonlyArray<FleetHost> = [
  host({ id: 'my-machine', name: 'my-machine', platform: 'darwin', arch: 'arm64', cpus: 10, slots: 2, freeDiskBytes: null, freeMemoryBytes: null }),
]
const missingReading = {
  operation: 'machine.status',
  input: { worker: 'my-machine' },
  reply: {
    ok: true as const,
    output: {
      host: { name: 'my-machine', platform: 'darwin', cores: 10 },
      cpuPercent: null,
      load: null,
      memory: null,
      disk: { path: '/', totalBytes: 460 * gib, availableBytes: 180 * gib },
      unavailable: [
        {
          probe: 'cpu',
          reason: 'sysctl could not be started',
          hint: 'Check that `sysctl` answers in a shell on that machine (it ships with macOS); until then this reading stays empty.',
        },
      ],
    },
  },
}

const thread = {
  operation: 'threads.get',
  reply: {
    ok: true as const,
    output: {
      id: 't1',
      title: 'Shard the web system tests',
      project: '/Users/me/dev/notrecode',
      createdBy: { id: 'local', kind: 'human', installation: null },
      createdAt: at - 90 * minute,
      updatedAt: at - 90 * minute,
      archivedAt: null,
      forkedFrom: null,
      importedFrom: null,
    },
  },
}

export default defineScenes({
  plugin: 'fleet',
  scenes: [
    {
      id: 'fleet-hosts-empty',
      label: 'No machine has joined yet, with the tailnet machines that could',
      state: 'empty',
      viewport: 'desktop',
      fixtures: [hosts([]), candidates],
    },
    { id: 'fleet-hosts-loading', label: 'The roster is still being read', state: 'loading', viewport: 'desktop', fixtures: [] },
    {
      id: 'fleet-hosts-error',
      label: 'This server has no fleet coordinator',
      state: 'error',
      viewport: 'desktop',
      fixtures: [{ operation: 'fleet.machines', reply: { ok: false, error: 'FleetFailure: no coordinator runs on this server' } }],
    },
    {
      id: 'fleet-hosts-populated',
      label: 'This machine, a busy machine on a thread, a paused one with a note, and one named before it joined',
      state: 'populated',
      viewport: 'desktop',
      fixtures: [hosts(roster), tools, thread, ...readings],
    },
    {
      id: 'fleet-hosts-offline',
      label: 'Every other machine away: one that does not answer, one outside its hours, and two that need a person',
      state: 'populated',
      viewport: 'desktop',
      fixtures: [hosts(offlineRoster), ...readings.slice(0, 1)],
    },
    {
      id: 'fleet-hosts-offline-phone',
      label: 'The same away machines on a phone',
      state: 'phone',
      viewport: 'phone',
      fixtures: [hosts(offlineRoster), ...readings.slice(0, 1)],
    },
    {
      id: 'fleet-hosts-missing',
      label: 'A Mac that could not read three of its numbers: each dash says why on hover',
      state: 'populated',
      viewport: 'desktop',
      fixtures: [hosts(missingRoster), ...readings.slice(0, 1), missingReading],
    },
    {
      id: 'fleet-hosts-missing-phone',
      label: 'The same Mac on a phone, the reason written under its meters',
      state: 'phone',
      viewport: 'phone',
      fixtures: [hosts(missingRoster), ...readings.slice(0, 1), missingReading],
    },
    {
      id: 'fleet-hosts-updating',
      label: 'Every machine is updated, one after the other: the first one runs, the second waits',
      state: 'populated',
      viewport: 'desktop',
      fixtures: [hosts(roster), toolsOf(updating), thread, ...readings],
    },
    {
      id: 'fleet-hosts-phone',
      label: 'The same machines on a phone',
      state: 'phone',
      viewport: 'phone',
      fixtures: [hosts(roster), tools, thread, ...readings],
    },
  ],
})
