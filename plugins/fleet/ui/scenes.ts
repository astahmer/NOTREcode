import { defineScenes } from '@notrecode/ui-scenes/contracts'
import type { FleetHost } from '../src/contracts.ts'
import { HostHours } from '../src/allowed-hours.ts'
import { hostAbsence } from '../src/host-absence.ts'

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

const hosts = (list: ReadonlyArray<FleetHost>) => ({ operation: 'fleet.hosts', reply: { ok: true as const, output: { hosts: list } } })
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
const hereReading = (machine: Reading) => ({ operation: 'host.status', input: {}, reply: { ok: true as const, output: machineOf(machine) } })

// One answer per worker: the input picks it, so every row shows its own reading.
const reading = (input: { readonly worker: string }, machine: Reading) => ({
  operation: 'host.status',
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
  operation: 'host.status',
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
      label: 'This server hosts no coordinator',
      state: 'error',
      viewport: 'desktop',
      fixtures: [{ operation: 'fleet.hosts', reply: { ok: false, error: 'FleetFailure: no coordinator runs on this server' } }],
    },
    {
      id: 'fleet-hosts-populated',
      label: 'This machine, a busy host on a thread, a paused one with a note, and one named before it joined',
      state: 'populated',
      viewport: 'desktop',
      fixtures: [hosts(roster), thread, ...readings],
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
    { id: 'fleet-hosts-phone', label: 'The same hosts on a phone', state: 'phone', viewport: 'phone', fixtures: [hosts(roster), thread, ...readings] },
  ],
})
