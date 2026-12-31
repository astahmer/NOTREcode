import { assert, describe, it } from '@effect/vitest'
import { Host } from '@notrecode/host'
import { Effect, FileSystem, Option } from 'effect'
import { DarwinProbes, HostPressure, type HostPressureSample, type MeasuredHostPressure } from '../src/host-pressure-darwin.ts'
import { live } from './cluster.ts'

const mib = 1024 * 1024
const gib = 1024 * mib

/** A measured reading of a 16 GB Mac, overridable per test. */
const measured = (over: Partial<MeasuredHostPressure> = {}): MeasuredHostPressure => ({
  state: 'measured',
  platform: 'darwin',
  scratchPath: '/Users/owner/work/project',
  scratchMount: '/System/Volumes/Data',
  sampledAtMs: 1_000,
  level: 'normal',
  memoryAvailableBytes: 8 * gib,
  memoryInstalledBytes: 16 * gib,
  scratchFreeBytes: 200 * gib,
  scratchFreeInodes: 5_000_000,
  ...over,
})

/** Work that fits comfortably on `measured` unless a test says otherwise. */
const needs = { memoryBytes: 512 * mib, scratchBytes: 1 * gib }

const unknown = (reason: string): HostPressureSample => ({
  state: 'unknown',
  platform: 'darwin',
  scratchPath: '/Users/owner/work/project',
  sampledAtMs: 0,
  reason,
  hint: 'Answer the probe again on this machine.',
})

/** `vm_stat` as macOS 14 prints it on a 16 KiB-page Apple silicon machine. */
const vmStatFixture = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                                     4106.
Pages active:                                 383731.
Pages inactive:                                333115.
Pages speculative:                             49874.
Pages throttled:                                   0.
Pages wired down:                             159591.
Pages purgeable:                                1318.
`

/** `df -k -P -i /tmp` as macOS 14 prints it. */
const dfFixture = `Filesystem   1024-blocks      Used Available Capacity  iused     ifree %iused  Mounted on
/dev/disk3s5   971350180 602674440  20595408    97% 23021076 205954080   10%   /System/Volumes/Data
`

describe('macOS pressure fixtures', () => {
  it('reads the three pressure levels macOS reports and refuses a level it does not know', () => {
    assert.strictEqual(DarwinProbes.parse.level('1\n'), 'normal')
    assert.strictEqual(DarwinProbes.parse.level('2\n'), 'warning')
    assert.strictEqual(DarwinProbes.parse.level('4\n'), 'critical')
    assert.isUndefined(DarwinProbes.parse.level('0\n'))
    assert.isUndefined(DarwinProbes.parse.level('kern.memorystatus_vm_pressure_level: 1\n'))
  })

  it('counts free, inactive and speculative pages at the page size the header names', () => {
    // (4106 + 333115 + 49874) pages of 16 KiB: the room a new job actually has, not the free pages alone.
    assert.strictEqual(DarwinProbes.parse.availableBytes(vmStatFixture), (4106 + 333115 + 49874) * 16384)
    assert.isUndefined(DarwinProbes.parse.availableBytes('Pages free: 10.\n'))
    assert.isUndefined(DarwinProbes.parse.availableBytes('Pages free: 10.\nPages inactive: 10.\n'))
  })

  it('reads the volume df names, spaces in the mount point and all', () => {
    assert.deepStrictEqual(DarwinProbes.parse.volume(dfFixture), {
      mount: '/System/Volumes/Data',
      freeBytes: 20595408 * 1024,
      freeInodes: 205954080,
    })
    assert.deepStrictEqual(
      DarwinProbes.parse.volume(`Filesystem   1024-blocks      Used Available Capacity  iused     ifree %iused  Mounted on
/dev/disk4s1  1000000 400000  600000 40% 1000 9000 10%   /Volumes/Scratch Disk
`),
      { mount: '/Volumes/Scratch Disk', freeBytes: 600000 * 1024, freeInodes: 9000 },
    )
    assert.isUndefined(DarwinProbes.parse.volume('Filesystem   1024-blocks      Used Available Capacity  iused     ifree %iused  Mounted on\n'))
    // macOS 27: `df -i` prints inodes alone, so the blocks come from `df -k -P` printed before it.
    assert.deepStrictEqual(
      DarwinProbes.parse.volume(`Filesystem     1024-blocks     Used Available Capacity Mounted on
/dev/disk3s1s1   971350180 20189172 390511880     5% /
Filesystem        Inodes    IUsed     IFree IUse% Mounted on
/dev/disk3s1s1 410507593 20189153 390318440    5% /
`),
      { mount: '/', freeBytes: 390511880 * 1024, freeInodes: 390318440 },
    )
    // macOS 26: `df -i` is the combined table in 512-byte blocks; the 1024-byte blocks before it win.
    assert.deepStrictEqual(
      DarwinProbes.parse.volume(`Filesystem   1024-blocks      Used Available Capacity  Mounted on
/dev/disk3s5   971350180 602088080  21489952    97%    /System/Volumes/Data
Filesystem   512-blocks       Used Available Capacity  iused     ifree %iused  Mounted on
/dev/disk3s5 1942700360 1204176272  42979792    97% 19797372 214898960    8%   /System/Volumes/Data
`),
      { mount: '/System/Volumes/Data', freeBytes: 21489952 * 1024, freeInodes: 214898960 },
    )
    // Inodes alone are no reading: the free space is what admission weighs first.
    assert.isUndefined(
      DarwinProbes.parse.volume(`Filesystem        Inodes    IUsed     IFree IUse% Mounted on
/dev/disk3s1s1 410507593 20189153 390318440    5% /
`),
    )
  })
})

describe('macOS pressure admission', () => {
  it('critical pressure is not admitted, however many bytes look free', () => {
    const decision = HostPressure.admit(measured({ level: 'critical', memoryAvailableBytes: 64 * gib, memoryInstalledBytes: 128 * gib }), needs, 2_000)
    assert.isFalse(decision.admit)
    if (decision.admit) return
    assert.strictEqual(decision.blocked, 'pressure')
    assert.include(decision.reason, 'critical memory pressure')
    assert.include(decision.hint, 'nothing on this machine is stopped for you')
  })

  it('a stale reading is unknown, and a reading from the future cannot be trusted either', () => {
    const stale = HostPressure.admit(measured({ sampledAtMs: 1_000 }), needs, 1_000 + 60_000, { maxSampleAgeMs: 30_000 })
    assert.isFalse(stale.admit)
    if (stale.admit) return
    assert.strictEqual(stale.blocked, 'stale')
    assert.include(stale.reason, '60 s old')

    const future = HostPressure.admit(measured({ sampledAtMs: 90_000 }), needs, 1_000)
    assert.isFalse(future.admit)
    if (future.admit) return
    assert.strictEqual(future.blocked, 'stale')
    assert.isFalse(HostPressure.isFresh(measured({ sampledAtMs: 90_000 }), 1_000))
    assert.isTrue(HostPressure.isFresh(measured({ sampledAtMs: 1_000 }), 2_000))
  })

  it('a malformed sample decodes to unknown instead of being half trusted', () => {
    const halfMeasured = { ...measured(), scratchFreeBytes: Number.NaN }
    const negative = { ...measured(), scratchFreeInodes: -1 }
    const missingMount = { ...measured(), scratchMount: undefined }
    for (const raw of [halfMeasured, negative, missingMount]) {
      const decoded = HostPressure.decode(raw)
      assert.isTrue(Option.isNone(decoded))
      const decision = HostPressure.admit(
        Option.getOrElse(decoded, () => unknown('a malformed sample')),
        needs,
        2_000,
      )
      assert.isFalse(decision.admit)
      if (decision.admit) return
      assert.strictEqual(decision.blocked, 'unknown')
    }
    // A well-formed one still decodes, so the refusal above is the malformation and not the decoder refusing everything.
    const good = HostPressure.decode(measured())
    assert.isTrue(Option.isSome(good))
    assert.isTrue(Option.exists(good, sample => HostPressure.admit(sample, needs, 2_000).admit))
  })

  it.effect('the bytes and inodes measured belong to the scratch volume, never to the home by assumption', () =>
    Effect.gen(function* () {
      const paths = ['/Users/owner/work/project', '/Volumes/Scratch Disk/work']
      const volumes = [
        { mount: '/System/Volumes/Data', freeBytes: 200 * gib, freeInodes: 5_000_000 },
        { mount: '/Volumes/Scratch Disk', freeBytes: 400 * mib, freeInodes: 900 },
      ]
      const asked: Array<string> = []
      const source = {
        nowMs: () => 1_000,
        readMemory: () => Effect.succeed({ level: 'normal' as const, availableBytes: 8 * gib, installedBytes: 16 * gib }),
        readVolume: (path: string) => {
          asked.push(path)
          const index = paths.indexOf(path)
          const volume = volumes[index]
          return volume === undefined ? Effect.fail({ reason: `no volume for ${path}`, hint: 'name a directory that exists' }) : Effect.succeed(volume)
        },
      }
      const home = yield* HostPressure.measure(source, { scratchPath: paths[0]! })
      const scratch = yield* HostPressure.measure(source, { scratchPath: paths[1]! })
      assert.deepStrictEqual(asked, paths)
      assert.strictEqual(home.state === 'measured' ? home.scratchMount : undefined, '/System/Volumes/Data')
      assert.strictEqual(scratch.state === 'measured' ? scratch.scratchMount : undefined, '/Volumes/Scratch Disk')
      // Plenty of memory on both, and only the scratch volume is nearly full: that is the volume the refusal names.
      const decision = HostPressure.admit(scratch, needs, 2_000)
      assert.isFalse(decision.admit)
      if (decision.admit) return
      assert.strictEqual(decision.blocked, 'scratch')
      assert.include(decision.reason, '/Volumes/Scratch Disk')
      assert.isTrue(HostPressure.admit(home, needs, 2_000).admit)
    }),
  )

  it.effect('a probe that does not answer makes the sample unknown, with the one step that fixes it', () =>
    Effect.gen(function* () {
      const noMemory = {
        nowMs: () => 1_000,
        readMemory: () => Effect.fail({ reason: 'sysctl could not be started', hint: 'Check that `sysctl` answers in a terminal on this machine.' }),
        readVolume: () => Effect.succeed({ mount: '/System/Volumes/Data', freeBytes: 200 * gib, freeInodes: 5_000_000 }),
      }
      const noVolume = {
        ...noMemory,
        readMemory: () => Effect.succeed({ level: 'normal' as const, availableBytes: 8 * gib, installedBytes: 16 * gib }),
        readVolume: () => Effect.fail({ reason: 'df did not report a volume for /nope', hint: 'Name a directory that exists.' }),
      }
      for (const source of [noMemory, noVolume]) {
        const sample = yield* HostPressure.measure(source, { scratchPath: '/Users/owner/work/project' })
        assert.strictEqual(sample.state, 'unknown')
        if (sample.state !== 'unknown') continue
        assert.isNotEmpty(sample.hint)
        const decision = HostPressure.admit(sample, needs, 2_000)
        assert.isFalse(decision.admit)
        if (decision.admit) continue
        assert.strictEqual(decision.blocked, 'unknown')
        assert.include(decision.hint, sample.hint)
      }
    }),
  )

  it('a warning asks for twice the reserve, so a machine already reclaiming takes only what clearly fits', () => {
    // 4 GiB free, 16 GiB installed: a 2.4 GiB reserve normally leaves 1.6 GiB, and 3.2 GiB under a warning.
    const fitsNormally = { memoryBytes: 1 * gib, scratchBytes: 1 * gib }
    assert.isTrue(HostPressure.admit(measured({ memoryAvailableBytes: 4 * gib }), fitsNormally, 2_000).admit)
    const warning = HostPressure.admit(measured({ level: 'warning', memoryAvailableBytes: 4 * gib }), fitsNormally, 2_000)
    assert.isFalse(warning.admit)
    if (warning.admit) return
    assert.strictEqual(warning.blocked, 'memory')
    assert.include(warning.reason, 'doubled under memory pressure')
  })

  it('the concurrency it admits is conservative and capped, never a cgroup claim', () => {
    const decision = HostPressure.admit(measured({ memoryAvailableBytes: 12 * gib }), { memoryBytes: 1 * gib, scratchBytes: 1 * gib }, 2_000, {
      maxConcurrent: 2,
    })
    assert.isTrue(decision.admit)
    if (!decision.admit) return
    assert.strictEqual(decision.concurrency, 2)
    assert.include(decision.reason, 'enforces no per-job memory cap')

    // 12 GiB free, 16 GiB installed: a 2.4 GiB reserve leaves 9.6 GiB, so an 8 GiB job fits once and only once.
    const one = HostPressure.admit(measured({ memoryAvailableBytes: 12 * gib }), { memoryBytes: 8 * gib, scratchBytes: 1 * gib }, 2_000, { maxConcurrent: 8 })
    assert.isTrue(one.admit)
    if (!one.admit) return
    assert.strictEqual(one.concurrency, 1)

    // Plenty of memory, and a scratch volume with room for one: the smaller of the two decides.
    const byScratch = HostPressure.admit(
      measured({ memoryAvailableBytes: 12 * gib, scratchFreeBytes: 3 * gib + 512 * mib }),
      { memoryBytes: 1 * gib, scratchBytes: 1 * gib },
      2_000,
      { maxConcurrent: 8 },
    )
    assert.isTrue(byScratch.admit)
    if (!byScratch.admit) return
    assert.strictEqual(byScratch.concurrency, 1)

    const inodes = HostPressure.admit(measured({ scratchFreeInodes: 10 }), { ...needs, inodes: 4_096 }, 2_000)
    assert.isFalse(inodes.admit)
    if (inodes.admit) return
    assert.strictEqual(inodes.blocked, 'inodes')
    assert.include(inodes.reason, '10 free inodes')
  })
})

describe('macOS pressure, on this machine', () => {
  it.live('the real probes read the pressure level and the volume the scratch path lives on', () =>
    live(
      Effect.gen(function* () {
        const host = yield* Host
        const fs = yield* FileSystem.FileSystem
        const source = yield* DarwinProbes.live
        const scratch = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-pressure-' })
        const sample = yield* HostPressure.measure(source, { scratchPath: scratch })
        if (host.platform !== 'darwin') {
          // `kern.memorystatus_vm_pressure_level` is a macOS sysctl: elsewhere the sample says so instead of guessing.
          assert.strictEqual(sample.state, 'unknown')
          if (sample.state !== 'unknown') return
          assert.include(sample.hint, 'sysctl')
          return
        }
        assert.strictEqual(sample.state, 'measured')
        if (sample.state !== 'measured') return
        assert.strictEqual(sample.scratchPath, scratch)
        assert.include(['normal', 'warning', 'critical'], sample.level)
        assert.isAbove(sample.memoryAvailableBytes, 0)
        assert.isAbove(sample.memoryInstalledBytes, 0)
        assert.isAbove(sample.scratchFreeBytes, 0)
        assert.isAbove(sample.scratchFreeInodes, 0)
        // The mount is a real directory: the numbers came from the volume that holds this path, not from the home.
        assert.isTrue(yield* fs.exists(sample.scratchMount))
        assert.isTrue(HostPressure.isFresh(sample, source.nowMs()))
        const decision = HostPressure.admit(sample, needs, source.nowMs())
        assert.isString(decision.admit ? decision.reason : decision.hint)
      }),
    ),
  )
})
