import { assert, describe, it } from '@effect/vitest'
import { Host } from '@notrecode/host'
import { Effect, FileSystem, Option } from 'effect'
import { HostReadings } from '../src/host-reading.ts'
import { live } from './cluster.ts'

const kib = 1024
const mib = 1024 * kib
const gib = 1024 * mib

/**
 * What a worker reports before placement trusts it with work: the free bytes on the disk its runs land on and the memory
 * it could hand out. Three sources answer: `/proc/meminfo` and `df` on Linux, `vm_stat`/`df` on macOS, `Host.freeMemory`
 * and `statfs()` on Windows. The parsers are pure so a fixture proves what this build reads; `live` is what the running worker samples.
 */

/** `/proc/meminfo` as a Linux box prints it, trimmed to the lines this build reads. */
const procMeminfoFixture = `MemTotal:       16316364 kB
MemFree:          402116 kB
MemAvailable:    8123456 kB
Buffers:          203444 kB
Cached:          4220112 kB
`

/** `df -P -k /home/owner` as a Linux box prints it. */
const dfPkFixture = `Filesystem     1024-blocks     Used Available Capacity Mounted on
/dev/nvme0n1p2    402653184 51123456 331241728       14% /
`

describe('host reading fixtures', () => {
  it('reads the free memory a Linux kernel says it can hand out, not the free pages it has', () => {
    assert.strictEqual(HostReadings.parse.memAvailable(procMeminfoFixture), 8_123_456 * kib)
    // `MemFree` alone is what a machine has, not what it could give: a fixture without `MemAvailable` is no reading.
    assert.isUndefined(HostReadings.parse.memAvailable('MemTotal: 16316364 kB\nMemFree: 402116 kB\n'))
    assert.isUndefined(HostReadings.parse.memAvailable(''))
  })

  it('reads the available column of `df -P -k`, in bytes', () => {
    assert.strictEqual(HostReadings.parse.dfAvailable(dfPkFixture), 331_241_728 * kib)
    // A header with no volume under it answers nothing, rather than the header's own numbers.
    assert.isUndefined(HostReadings.parse.dfAvailable('Filesystem 1024-blocks Used Available Capacity Mounted on\n'))
    assert.isUndefined(HostReadings.parse.dfAvailable(''))
  })

  it.live('samples this machine on a platform it can read, and answers none on one it cannot', () =>
    live(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-host-reading-' })
        const host = yield* Host
        const reading = yield* HostReadings.live(home)
        if (host.platform !== 'darwin' && host.platform !== 'linux' && host.platform !== 'win32')
          return assert.isTrue(Option.isNone(reading), `answered on ${host.platform}`)
        assert.isTrue(Option.isSome(reading), `no reading on ${host.platform}`)
        if (Option.isNone(reading)) return
        assert.isAbove(reading.value.freeDiskBytes, 0)
        assert.isAtLeast(reading.value.freeDiskBytes, 1 * mib)
        // A machine that answers the disk but not the memory is no reading at all: placement would admit on half a fact.
        assert.isAtLeast(reading.value.freeMemoryBytes, 1 * mib)
        assert.isAtLeast(reading.value.sampledAtMs, 0)
      }),
    ),
  )

  it.live('reads a Windows worker through `Host.freeMemory` and `statfs`, which answer on any platform this suite runs on', () =>
    live(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-host-reading-' })
        const host = yield* Host
        const reading = yield* HostReadings.live(home).pipe(Effect.provideService(Host, { ...host, platform: 'win32' }))
        assert.isTrue(Option.isSome(reading), 'no reading on win32')
        if (Option.isNone(reading)) return
        assert.isAtLeast(reading.value.freeDiskBytes, 1 * mib)
        assert.isAtLeast(reading.value.freeMemoryBytes, 1 * mib)
      }),
    ),
  )

  it('refuses a reading a malformed frame could sneak in: negative bytes are not a reading', () => {
    assert.isTrue(Option.isSome(HostReadings.decode({ freeDiskBytes: 1 * gib, freeMemoryBytes: 4 * gib, sampledAtMs: 0 })))
    assert.isTrue(Option.isNone(HostReadings.decode({ freeDiskBytes: -1, freeMemoryBytes: 4 * gib, sampledAtMs: 0 })))
    assert.isTrue(Option.isNone(HostReadings.decode({ freeDiskBytes: 1 * gib, sampledAtMs: 0 })))
  })
})
