import * as NodeServices from '@effect/platform-node/NodeServices'
import { describe, expect, it } from '@effect/vitest'
import { Host } from '@notrecode/host'
import { Clock, Effect, FileSystem, Option, Path, Schedule } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { Scratch } from '../src/scratch/instance.ts'

/**
 * The incident: three scratch servers on the owner's Mac had been running 14 to 36 hours with the process that started them
 * gone. `gc` only reaps when someone runs it, so the server itself now carries a watchdog (`watch.ts`) that stops it once the
 * owner is gone or the lease ran out. Both bounds are the instance's own, so the cases below run with a short lease and a
 * fast poll; every process they start is one they stop.
 */
const idle = 'setInterval(() => {}, 1000)'

const spawnIdle = (args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const host = yield* Host

    return yield* spawner.spawn(
      ChildProcess.make(host.execPath, ['-e', idle, ...args], { detached: true, stdin: 'ignore', stdout: 'ignore', stderr: 'ignore' }),
    )
  })

/** A scratch instance as `up` leaves it: state, lease, an owner and a dev process group, and nothing else. */
const instance = (options: {
  readonly leaseAgeMs: number
  readonly leaseMs: number
  /** False leaves the recorded pid running a command line that is not this scratch's dev entry. */
  readonly namesDevEntry?: boolean
}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const layout = yield* Scratch.layout
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-verify-' })
    const home = path.join(dir, 'home')
    yield* fs.makeDirectory(home, { recursive: true })
    const owner = yield* spawnIdle(['notrecode-test-owner'])
    const dev = yield* spawnIdle(options.namesDevEntry === false ? [] : [layout.dev, '--port', '0', '--home', home])
    const now = yield* Clock.currentTimeMillis
    const state = {
      dir,
      home,
      project: dir,
      user: dir,
      scriptFile: dir,
      log: dir,
      evidence: dir,
      url: 'http://127.0.0.1:1',
      wsUrl: 'ws://127.0.0.1:1',
      devPid: Number(dev.pid),
      startedAt: new Date(now).toISOString(),
      owner: { pid: Number(owner.pid), command: `notrecode-test-owner` },
      leaseMs: options.leaseMs,
    }
    // The owner's recorded command line is the one `ps` reports, so the watchdog matches the pid it recorded.
    const processes = yield* Scratch.listProcesses
    const recorded = processes.find(entry => entry.pid === Number(owner.pid))
    yield* fs.writeFileString(path.join(dir, 'state.json'), JSON.stringify({ ...state, owner: { pid: Number(owner.pid), command: recorded?.command ?? '' } }))
    yield* Scratch.renew({ dir, now: now - options.leaseAgeMs })

    return { dir, devPid: Number(dev.pid), ownerPid: Number(owner.pid), owner }
  })

/** The watchdog, as `up` starts it: the scratch directory by environment, a poll short enough for a test. */
const runWatch = (dir: string) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const host = yield* Host
    const watch = path.resolve(import.meta.dirname, '..', 'src', 'scratch', 'watch.ts')

    return yield* Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(
          ChildProcess.make(host.execPath, [watch], {
            env: { NOTRECODE_SCRATCH_DIR: dir, NOTRECODE_SCRATCH_WATCH_POLL_MS: '50' },
            extendEnv: true,
            stdin: 'ignore',
          }),
        )

        return Number(yield* handle.exitCode)
      }),
    )
  })

/**
 * The watchdog's own decision line, waited for: it writes it *after* it signals, so a test that waited on the pid alone
 * could read the log before the file existed. Bounded, and `None` rather than a hang when no line comes.
 */
const waitWatchLog = (dir: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path

    return Option.flatten(
      yield* fs.readFileString(path.join(dir, 'watch.log')).pipe(
        Effect.map(Option.some<string>),
        Effect.orElseSucceed(() => Option.none<string>()),
        Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: Option.isSome }),
        Effect.timeoutOption('20 seconds'),
      ),
    )
  })

/** Waits for a process to be gone, bounded: the watchdog signals it, the test never sleeps on a guess. */
const waitGone = (pid: number) =>
  Effect.gen(function* () {
    const host = yield* Host
    const gone = yield* host
      .isAlive(pid)
      .pipe(Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: alive => !alive }), Effect.timeoutOption('20 seconds'), Effect.map(Option.isSome))

    return gone
  })

describe('scratch watchdog', () => {
  it.live(
    'stops the dev entry once the lease ran out, and says why in the scratch directory',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const host = yield* Host
        const { dir, devPid } = yield* instance({ leaseAgeMs: 600_000, leaseMs: 60_000 })

        const code = yield* runWatch(dir)
        expect(code, 'the watchdog decided the instance was over').toBe(0)
        expect(yield* host.isAlive(devPid), 'the dev entry is gone').toBe(false)
        const log = yield* fs.readFileString(path.join(dir, 'watch.log'))
        expect(log).toContain('lease expired')
        expect(log).toContain(`stopped dev entry ${devPid}`)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000,
  )

  it.live(
    'stops it when the process that started it is gone, though its lease is fresh',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const host = yield* Host
        const { dir, devPid, ownerPid, owner } = yield* instance({ leaseAgeMs: 0, leaseMs: 3_600_000 })

        yield* host.signal({ pid: ownerPid, signal: 'SIGKILL' })
        yield* owner.exitCode.pipe(Effect.ignore)

        const code = yield* runWatch(dir)
        expect(code).toBe(0)
        expect(yield* waitGone(devPid), 'the dev entry followed its owner').toBe(true)
        const log = yield* fs.readFileString(path.join(dir, 'watch.log'))
        expect(log).toContain(`owner ${ownerPid}`)
        expect(log).toContain('is gone')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000,
  )

  it.live(
    'signals nothing when the recorded pid is not this scratch dev entry, even with its lease long gone',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const host = yield* Host
        const { dir, devPid } = yield* instance({ leaseAgeMs: 600_000, leaseMs: 60_000, namesDevEntry: false })

        const code = yield* runWatch(dir)
        expect(code).toBe(0)
        expect(yield* host.isAlive(devPid), 'a pid that is not this instance is never signalled').toBe(true)
        const log = yield* fs.readFileString(path.join(dir, 'watch.log'))
        expect(log).toContain('nothing to stop')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000,
  )
})

/**
 * `spawn` returns as soon as the shell exists: it forks the watchdog and `exec`s the dev entry a moment later. A case that
 * acted at that instant killed the shell itself, so no watchdog was ever there to write the line it waited for. Every boot
 * case waits for the launched state instead: the dev entry runs as the group leader and the watchdog is its child.
 */
const started = (input: { readonly dir: string; readonly devPid: number; readonly dev: string; readonly home: string; readonly watch: string }) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const up = yield* Effect.gen(function* () {
      const processes = yield* Scratch.listProcesses
      const doubt = Scratch.leaderDoubt({ processes, devPid: input.devPid, dev: input.dev, home: input.home })
      const watch = processes.some(entry => entry.ppid === input.devPid && entry.command.includes(input.watch))
      if (doubt === undefined && watch) return true as const
      // A boot bound already past makes the watchdog stop the dev entry on its first poll: its own line is the proof it ran.
      const log = yield* fs.readFileString(path.join(input.dir, 'watch.log')).pipe(Effect.orElseSucceed(() => ''))

      return log !== ''
    }).pipe(Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: up => up }), Effect.timeoutOption('20 seconds'), Effect.map(Option.isSome))
    expect(up, `the watchdog for ${input.dir} never started beside dev entry ${input.devPid}`).toBe(true)
  })

/**
 * The launcher `up` uses (`Scratch.launchScript`): the watchdog in the background, then the dev entry `exec`'d as the
 * group leader, so the watchdog's own parent is the leader it watches. `up` writes the boot record right after the spawn
 * and the state only once the dev entry printed READY, which is the window these cases live in.
 */
const launched = (input: {
  readonly owner: { readonly pid: number; readonly command: string }
  readonly deadlineAt: number
  /** `null` leaves no state file: the dev entry has not printed READY yet. */
  readonly state: boolean
  readonly leaseAgeMs: number
  /** How long the watchdog waits for a record before it takes the scratch directory for removed. */
  readonly recordWaitMs?: number
}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const host = yield* Host
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const layout = yield* Scratch.layout
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-verify-' })
    const home = path.join(dir, 'home')
    yield* fs.makeDirectory(home, { recursive: true })
    yield* fs.writeFileString(path.join(dir, 'dev.log'), '')
    const watch = path.resolve(import.meta.dirname, '..', 'src', 'scratch', 'watch.ts')
    const handle = yield* spawner.spawn(
      ChildProcess.make(
        '/bin/sh',
        ['-c', Scratch.launchScript, 'sh', host.execPath, watch, host.execPath, '-e', idle, layout.dev, '--port', '0', '--home', home],
        {
          env: {
            NOTRECODE_SCRATCH_DIR: dir,
            NOTRECODE_SCRATCH_WATCH_POLL_MS: '50',
            NOTRECODE_VERIFY_LOG: path.join(dir, 'dev.log'),
            ...(input.recordWaitMs === undefined ? {} : { NOTRECODE_SCRATCH_WATCH_RECORD_MS: String(input.recordWaitMs) }),
          },
          extendEnv: true,
          detached: true,
          stdin: 'ignore',
          stdout: 'ignore',
          stderr: 'ignore',
        },
      ),
    )
    const devPid = Number(handle.pid)
    yield* fs.writeFileString(
      path.join(dir, 'boot.json'),
      JSON.stringify({ devPid, home, owner: input.owner, startedAt: new Date(yield* Clock.currentTimeMillis).toISOString(), deadlineAt: input.deadlineAt }),
    )
    // `up` writes the state only once the dev entry printed READY, and the boot record right after the spawn.
    if (input.state) {
      const now = yield* Clock.currentTimeMillis
      const state = {
        dir,
        home,
        project: dir,
        user: dir,
        scriptFile: dir,
        log: dir,
        evidence: dir,
        url: 'http://127.0.0.1:1',
        wsUrl: 'ws://127.0.0.1:1',
        devPid,
        startedAt: new Date(now).toISOString(),
        owner: input.owner,
        leaseMs: 3_600_000,
      }
      yield* fs.writeFileString(path.join(dir, 'state.json'), JSON.stringify(state))
      yield* Scratch.renew({ dir, now: now - input.leaseAgeMs })
    }

    yield* started({ dir, devPid, dev: layout.dev, home, watch })

    return { dir, home, devPid, watch, handle }
  })

/** A process that stands in for the caller that ran `up`: it dies, and the instance must follow it. */
const owner = Effect.gen(function* () {
  const spawned = yield* spawnIdle(['notrecode-test-owner'])
  const processes = yield* Scratch.listProcesses
  const line = processes.find(entry => entry.pid === Number(spawned.pid))

  return { pid: Number(spawned.pid), command: line?.command ?? '', handle: spawned }
})

describe('scratch watchdog, before the state exists', () => {
  it.live(
    'stops the dev entry it was started beside once the boot bound passed, though its owner still runs',
    () =>
      Effect.gen(function* () {
        const host = yield* Host
        const caller = yield* owner
        const { dir, devPid } = yield* launched({ owner: { pid: caller.pid, command: caller.command }, deadlineAt: 1, state: false, leaseAgeMs: 0 })

        const log = Option.getOrThrow(yield* waitWatchLog(dir))
        expect(log).toContain('did not finish booting')
        expect(log).toContain(`stopped dev entry ${devPid}`)
        expect(yield* host.isAlive(devPid), 'a dev entry that never printed READY is not left running').toBe(false)
        expect(yield* host.isAlive(caller.pid), 'the owner is not the watchdog business').toBe(true)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000,
  )

  it.live(
    'stops it when the owner is gone before the instance wrote any state',
    () =>
      Effect.gen(function* () {
        const host = yield* Host
        const caller = yield* owner
        const { dir, devPid } = yield* launched({
          owner: { pid: caller.pid, command: caller.command },
          deadlineAt: 4_000_000_000_000,
          state: false,
          leaseAgeMs: 0,
        })

        yield* host.signal({ pid: caller.pid, signal: 'SIGKILL' })
        yield* caller.handle.exitCode.pipe(Effect.ignore)

        const log = Option.getOrThrow(yield* waitWatchLog(dir))
        expect(log).toContain(`owner ${caller.pid}`)
        expect(log).toContain('is gone before the instance wrote its state')
        expect(yield* host.isAlive(devPid), 'the dev entry followed its owner').toBe(false)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000,
  )

  it.live(
    'exits, signalling nothing, when the dev entry died before READY',
    () =>
      Effect.gen(function* () {
        const host = yield* Host
        const caller = yield* owner
        const { dir, devPid } = yield* launched({
          owner: { pid: caller.pid, command: caller.command },
          deadlineAt: 4_000_000_000_000,
          state: false,
          leaseAgeMs: 0,
        })

        yield* host.signal({ pid: devPid, signal: 'SIGKILL' })
        // The watchdog is the group's only survivor: its leader is gone, so it must not wait for a state that can never come.
        const log = Option.getOrThrow(yield* waitWatchLog(dir))
        expect(log).toContain('nothing to stop')
        expect(log).toContain(`dev process ${devPid} is gone`)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000,
  )

  it.live(
    'ignores the boot bound once the state is written, and follows the owner instead',
    () =>
      Effect.gen(function* () {
        const host = yield* Host
        const caller = yield* owner
        // State present, boot deadline long past, owner alive and its lease fresh: the old bound must not fire.
        const { dir, devPid } = yield* launched({ owner: { pid: caller.pid, command: caller.command }, deadlineAt: 1, state: true, leaseAgeMs: 0 })

        yield* host.signal({ pid: caller.pid, signal: 'SIGKILL' })
        yield* caller.handle.exitCode.pipe(Effect.ignore)

        const log = Option.getOrThrow(yield* waitWatchLog(dir))
        expect(log).toContain(`owner ${caller.pid}`)
        expect(log).not.toContain('did not finish booting')
        expect(yield* host.isAlive(devPid), 'the dev entry followed its owner').toBe(false)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000,
  )
})

describe('scratch watchdog, once the scratch directory was removed under it', () => {
  it.live(
    'stops the dev entry and itself, though the owner still runs and the server wrote into its home again',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const host = yield* Host
        const caller = yield* owner
        const { dir, home, devPid, watch } = yield* launched({
          owner: { pid: caller.pid, command: caller.command },
          deadlineAt: 4_000_000_000_000,
          state: true,
          leaseAgeMs: 0,
          recordWaitMs: 1000,
        })
        const watchdog = (yield* Scratch.listProcesses).find(entry => entry.ppid === devPid && entry.command.includes(watch))
        expect(watchdog, 'the watchdog runs beside the dev entry').toBeDefined()

        // What a cut test run does: its temporary root goes, both records with it, and the live server writes a file back.
        yield* fs.remove(dir, { recursive: true })
        yield* fs.makeDirectory(home, { recursive: true })
        yield* fs.writeFileString(path.join(home, 'sharing-recognised.json'), '{}')

        expect(yield* waitGone(devPid), 'the dev entry does not outlive its directory').toBe(true)
        expect(yield* waitGone(watchdog?.pid ?? 0), 'nor does its watchdog').toBe(true)
        expect(yield* fs.readFileString(path.join(dir, 'watch.log'))).toContain('its records are gone')
        expect(yield* host.isAlive(caller.pid), 'the owner is not the watchdog business').toBe(true)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    60_000,
  )
})
