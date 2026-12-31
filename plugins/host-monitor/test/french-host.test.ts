import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { makeKernel } from '@notrecode/kernel/kernel'
import { processesPlugin } from '@notrecode/processes'
import { Effect, FileSystem, Path, Record, Stream } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import { KillRefused, SurplusRefused } from '../src/contracts.ts'
import { hostEndSurplus, hostKill, hostLimits, hostMetrics, hostProcesses, hostWatch, makeHostMonitorPlugin } from '../src/index.ts'
import { makeSampler } from '../src/sampler.ts'

/**
 * What a Mac set to French prints (recorded on 2026-12-23, macOS, the same second in both languages): `ps` and `sysctl`
 * write the decimal comma, so the Host page read no process, no CPU and no load there.
 */
const recorded = {
  french: {
    ps: [
      '    1     0   1,7  12544  15:01.16 Ss   /sbin/launchd',
      '  361     1   0,8  15168   9:05.08 Ss   /usr/libexec/logd',
      '  397     1   0,0   1712   0:12.56 Ss   /usr/sbin/syslogd',
    ],
    sysctl: ['10', '17179869184', '{ 15,11 20,20 21,11 }'],
  },
  neutral: {
    ps: [
      '    1     0   1.7  12544  15:01.16 Ss   /sbin/launchd',
      '  361     1   0.8  15168   9:05.08 Ss   /usr/libexec/logd',
      '  397     1   0.0   1712   0:12.56 Ss   /usr/sbin/syslogd',
    ],
    sysctl: ['10', '17179869184', '{ 15.11 20.20 21.11 }'],
  },
  either: {
    vm_stat: [
      'Mach Virtual Memory Statistics: (page size of 16384 bytes)',
      'Pages free:                                   215156.',
      'Pages active:                                 290517.',
      'Pages wired down:                             146737.',
      'Pages occupied by compressor:                 100000.',
    ],
    netstat: [
      'Name       Mtu   Network       Address            Ipkts Ierrs     Ibytes    Opkts Oerrs     Obytes  Coll',
      'lo0        16384 <Link#1>                      16424186     0 67574675707 16424186     0 67574675707     0',
    ],
    top: ['Processes: 3 total, 1 running, 2 sleeping, 9 threads ', '', 'PID    MEM  ', '397    912K ', '361    9M+  ', '1      2048B'],
    df: ['Filesystem     1024-blocks      Used Available Capacity  Mounted on', '/dev/disk3s1s1   971350180  12272068 194359700     6%    /'],
  },
}

/** Sets one variable of this process for the scope: what a server started from a French session inherits. */
const withVariable = (name: string, value: string) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const before = globalThis.process.env[name]
      globalThis.process.env[name] = value
      return before
    }),
    before =>
      Effect.sync(() => {
        if (before === undefined) delete globalThis.process.env[name]
        else globalThis.process.env[name] = before
      }),
  )

/** Real programs, first on the PATH, that print `french` unless they are asked for the neutral language and know it. */
const programs = (answers: { readonly [name: string]: { readonly french: ReadonlyArray<string>; readonly neutral?: ReadonlyArray<string> } }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const bin = yield* fs.makeTempDirectoryScoped({ prefix: 'host-french-' })
    for (const [name, { french, neutral = french }] of Object.entries(answers)) {
      const print = (lines: ReadonlyArray<string>) => `cat <<'TEXT'\n${lines.join('\n')}\nTEXT\n`
      yield* fs.writeFileString(path.join(bin, name), `#!/bin/sh\nif [ "$LC_ALL" = C.UTF-8 ]; then\n${print(neutral)}else\n${print(french)}fi\n`, {
        mode: 0o755,
      })
    }
    yield* withVariable('PATH', `${bin}:${globalThis.process.env['PATH'] ?? ''}`)
    yield* withVariable('LC_ALL', 'fr_FR.UTF-8')
  })

const samplerOf = (platform: string) =>
  Effect.gen(function* () {
    return yield* makeSampler({
      spawner: yield* ChildProcessSpawner.ChildProcessSpawner,
      fs: yield* FileSystem.FileSystem,
      platform,
      hostname: Effect.succeed('mac-1'),
      selfPid: 1,
      home: Effect.succeed(null),
      diskPath: '/',
      intervalMs: 0,
      historySize: 3,
      supervised: Effect.succeed([]),
      harnesses: Effect.succeed([]),
    })
  })

const either = Record.map(recorded.either, french => ({ french }))

describe('a machine set to French', () => {
  it.live('is read like any other: its processes, its CPU and its load', () =>
    Effect.gen(function* () {
      yield* programs({
        ...either,
        ps: { french: recorded.french.ps, neutral: recorded.neutral.ps },
        sysctl: { french: recorded.french.sysctl, neutral: recorded.neutral.sysctl },
      })
      const reading = yield* (yield* samplerOf('darwin')).fresh

      assert.deepStrictEqual(
        reading.rows.map(row => [row.pid, row.cpuPercent]),
        [
          [1, 1.7],
          [361, 0.8],
          [397, 0],
        ],
      )
      assert.deepStrictEqual(
        reading.rows.map(row => row.memoryBytes),
        [2048, 9 * 1024 ** 2, 912 * 1024],
        'each process’s own memory, not what `ps` counts with the pages it shares',
      )
      assert.closeTo(reading.metrics.cpuPercent ?? -1, 0.25, 0.001)
      assert.deepStrictEqual(reading.metrics.load, { one: 15.11, five: 20.2, fifteen: 21.11 })
      assert.strictEqual(reading.metrics.host.name, 'mac-1')
      assert.deepStrictEqual(reading.metrics.unavailable, [])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('reads this real machine, whatever language the server was started in', () =>
    Effect.gen(function* () {
      yield* withVariable('LC_ALL', 'fr_FR.UTF-8')
      const kernel = yield* makeKernel([makeHostMonitorPlugin({ intervalMs: 0, historySize: 5 })], {})
      const metrics = yield* kernel.invoke(hostMetrics, {})
      const listed = yield* kernel.invoke(hostProcesses, { scope: 'all' })

      assert.deepStrictEqual(metrics.unavailable, [])
      assert.isNotNull(metrics.load)
      assert.isAbove(metrics.history.at(-1)?.notrecodeMemoryBytes ?? 0, 0)
      assert.isAbove(listed.matched, 1)
      assert.isTrue(listed.processes.some(row => row.pid === globalThis.process.pid))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})

describe('an answer this version cannot read', () => {
  it.live('is unknown and says so, never 0', () =>
    Effect.gen(function* () {
      yield* programs({
        vm_stat: { french: ['rien'] },
        netstat: { french: ['rien'] },
        df: { french: ['rien'] },
        top: { french: ['rien'] },
        ps: { french: recorded.french.ps },
        sysctl: { french: recorded.french.sysctl },
      })
      const { metrics } = yield* (yield* samplerOf('darwin')).fresh

      assert.deepStrictEqual([metrics.cpuPercent, metrics.load, metrics.memory, metrics.disk, metrics.network], [null, null, null, null, null])
      const sample = metrics.history.at(-1)
      assert.isNull(sample?.notrecodeCpuPercent)
      assert.isNull(sample?.notrecodeMemoryBytes)
      assert.sameMembers(
        metrics.unavailable.map(entry => entry.probe),
        ['processes', 'process memory', 'load', 'memory', 'disk', 'network'],
      )
      assert.include(metrics.unavailable.find(entry => entry.probe === 'processes')?.reason, 'cannot read')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('a list, a limit and an end that need the processes say they were not read', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'host-unread-home-' })
      yield* programs({ ps: { french: recorded.french.ps } })
      const kernel = yield* makeKernel(
        [makeHostMonitorPlugin({ intervalMs: 0, historySize: 5 }), processesPlugin({ home, limits: [{ command: 'node', max: 1 }] })],
        {},
      )
      const listed = yield* kernel.invoke(hostProcesses, { scope: 'all' })
      assert.strictEqual(listed.matched, 0)
      assert.include(listed.unavailable?.reason, 'cannot read')

      const limits = yield* kernel.invoke(hostLimits, {}).pipe(Effect.flip)
      assert.include(String('message' in limits ? limits.message : limits), 'could not be read')

      // Planted fault: let the limits' failure through `machine.watch` and the open page loses the machine's other readings.
      const [followed] = yield* kernel.stream(hostWatch, { everyMs: 500, scope: 'all' }).pipe(Stream.take(1), Stream.runCollect)
      assert.deepStrictEqual(followed?.limits, [])
      assert.include(followed?.metrics.unavailable.find(entry => entry.probe === 'processes')?.reason, 'cannot read')

      const killed = yield* kernel.invoke(hostKill, { pid: 361, confirm: true }).pipe(Effect.flip)
      assert.strictEqual(killed instanceof KillRefused ? killed.reason : killed._tag, 'failed')

      const ended = yield* kernel.invoke(hostEndSurplus, { confirm: true }).pipe(Effect.flip)
      assert.strictEqual(ended instanceof SurplusRefused ? ended.reason : ended._tag, 'failed')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
