import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Host } from '@notrecode/host'
import { Clock, Console, Duration, Effect, FileSystem, Option, Path, Schedule } from 'effect'
import { Scratch } from './instance.ts'

/**
 * `watch.ts`: the scratch watchdog `up` starts beside the dev entry, in the same process group.
 *
 * One incident drove it (2026-12-22): three scratch servers had been running on this Mac for 14 to 36 hours with the process
 * that started them long gone. `gc` reaped an abandoned instance only when someone ran `gc` or another `up`, and nothing
 * stopped the server itself, so a crashed helper, a killed shell or a thread that ended left one answering on a port with a
 * scratch home behind it.
 *
 * It stops the dev entry when one of these bounds passes, then exits:
 *   1. the process that asked for the instance is gone (the state's `owner`, matched on its command line too, so a recycled
 *      pid is not mistaken for it),
 *   2. the instance sat unused for its lease (`up --lease-minutes`, default 2 h): every scratch command renews it, or
 *   3. the boot never finished: before the state exists, `/boot.json` carries the leader, the owner and the deadline `up`
 *      gave the boot. A `up` killed before READY (kill -9, a crashed harness) used to leave the dev entry and this
 *      watchdog both running, which is the leak this file exists for, or
 *   4. neither record is there a minute after this watchdog started: the scratch directory was removed under a running
 *      server. A test run that is cut loses its temporary root this way (2026-12-26: two servers of 0.9 GB, 8 and 11 hours
 *      after their runs had ended, because "no record yet" was waited on for ever).
 *
 * Before READY it signals only a leader that `leaderDoubt` proves is this scratch's dev entry *and* is the leader of its
 * own process group (its parent, since the shell that started both was `exec`'d into the dev entry), never by pattern.
 *
 * It only ever signals a leader it can prove is this scratch's dev entry (`leaderDoubt`), never by pattern. It shares the dev
 * entry's process group, so `down`'s group signal stops it with the server. A watchdog that cannot decide (`ps` failed, no
 * record written yet) waits for the next poll instead of guessing, and the scratch directory stays for `down --dir` or the
 * next `gc`.
 */

const usage = 'watch.ts: NOTRECODE_SCRATCH_DIR=<scratch dir> node verification/src/scratch/watch.ts (started by `up`)'

const defaultPollMs = 30_000
const pollVariable = 'NOTRECODE_SCRATCH_WATCH_POLL_MS'

/** `up` writes the boot record within milliseconds of the spawn: with none after this long, it was removed, not late. */
const defaultRecordWaitMs = 60_000
const recordWaitVariable = 'NOTRECODE_SCRATCH_WATCH_RECORD_MS'

const positiveOr = (text: string | undefined, fallback: number) => {
  const value = Number(text)

  return Number.isFinite(value) && value > 0 ? value : fallback
}

type Decision =
  /** Nothing to judge yet, or the instance is still in use: look again after one poll. */
  | { readonly _tag: 'Wait' }
  /** The instance is over: stop this dev entry. */
  | { readonly _tag: 'Stop'; readonly devPid: number; readonly reason: string }
  /** There is nothing to stop, and nothing will be: why is the log line. */
  | { readonly _tag: 'Done'; readonly reason: string }

/** SIGTERM the leader, wait, SIGKILL it: never the group, which this watchdog shares. */
const stopLeader = Effect.fn('scratch watch stop')(function* (devPid: number) {
  const host = yield* Host
  if (!(yield* host.isAlive(devPid))) return { signalled: false, killed: false }
  yield* host.signal({ pid: devPid, signal: 'SIGTERM' }).pipe(Effect.ignore)
  const polite = yield* host
    .isAlive(devPid)
    .pipe(Effect.repeat({ schedule: Schedule.spaced('100 millis'), until: alive => !alive }), Effect.timeoutOption('15 seconds'), Effect.map(Option.isSome))
  if (!polite) yield* host.signal({ pid: devPid, signal: 'SIGKILL' }).pipe(Effect.ignore)

  return { signalled: true, killed: !polite }
})

const program = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const host = yield* Host
  const env = yield* host.env
  const dir = env['NOTRECODE_SCRATCH_DIR'] ?? ''
  if (dir === '') {
    yield* Console.error(usage)
    yield* host.setExitCode(64)

    return
  }
  const pollMs = positiveOr(env[pollVariable], defaultPollMs)
  const recordsDueAt = (yield* Clock.currentTimeMillis) + positiveOr(env[recordWaitVariable], defaultRecordWaitMs)
  const layout = yield* Scratch.layout
  const say = (text: string) =>
    Effect.gen(function* () {
      const line = `${new Date(yield* Clock.currentTimeMillis).toISOString()} ${text}`
      yield* fs.writeFileString(path.join(dir, 'watch.log'), `${line}\n`, { flag: 'a' }).pipe(Effect.ignore)
      yield* Console.log(line)
    })

  /** No record to judge by. The dev entry is this watchdog's parent, so it is named without one, and proven like any other. */
  const withoutRecords = (processes: ReadonlyArray<{ readonly pid: number; readonly ppid: number; readonly command: string }>) =>
    Effect.gen(function* () {
      // A record that is there but cannot be read (half written) is not a removed one.
      const present = yield* Effect.forEach([Scratch.bootFile(dir), yield* Scratch.stateFile(dir)], file =>
        fs.exists(file).pipe(Effect.orElseSucceed(() => true)),
      )
      if (present.includes(true) || (yield* Clock.currentTimeMillis) < recordsDueAt) return { _tag: 'Wait' } as const
      const devPid = processes.find(entry => entry.pid === host.pid)?.ppid ?? 1
      const doubt = Scratch.leaderDoubt({ processes, devPid, dev: layout.dev, home: path.join(dir, 'home') })
      if (doubt !== undefined) return { _tag: 'Done', reason: `nothing to stop: ${doubt}` } as const

      return { _tag: 'Stop', devPid, reason: `its records are gone, so ${dir} was removed while it ran` } as const
    })

  /**
   * The window between the spawn and READY: `up` writes `/boot.json` before it waits for the log, so the watchdog knows
   * the leader, the owner and the boot bound even when `up` never gets to write a state (kill -9, a crashed harness).
   */
  const beforeReady = (processes: ReadonlyArray<{ readonly pid: number; readonly ppid: number; readonly command: string }>) =>
    Effect.gen(function* () {
      const boot = yield* Scratch.readBoot(dir).pipe(Effect.option)
      if (Option.isNone(boot)) return yield* withoutRecords(processes)
      const recorded = boot.value
      // The dev entry first, so a dev entry that died before READY is reported as gone rather than as an unknown parent.
      const doubt = Scratch.leaderDoubt({ processes, devPid: recorded.devPid, dev: layout.dev, home: recorded.home })
      if (doubt !== undefined) return { _tag: 'Done', reason: `nothing to stop: ${doubt}` } as const
      // And it must be the leader of this watchdog's own group: the shell that started both was `exec`'d into it, so its
      // pid is this watchdog's parent. A pid that is not that is never signalled, however its command line reads.
      const leader = processes.find(entry => entry.pid === host.pid)?.ppid ?? 1
      if (leader !== recorded.devPid)
        return { _tag: 'Done', reason: `nothing to stop: dev entry ${recorded.devPid} is not the leader of this watchdog's process group` } as const
      const owner = processes.find(entry => entry.pid === recorded.owner.pid)
      if (owner?.command !== recorded.owner.command)
        return {
          _tag: 'Stop',
          devPid: recorded.devPid,
          reason: `owner ${recorded.owner.pid} (${recorded.owner.command.slice(0, 80)}) is gone before the instance wrote its state`,
        } as const
      const now = yield* Clock.currentTimeMillis
      if (now > recorded.deadlineAt)
        return {
          _tag: 'Stop',
          devPid: recorded.devPid,
          reason: `the dev entry did not finish booting by ${new Date(recorded.deadlineAt).toISOString()} (started ${recorded.startedAt}), so \`up\` is gone or hung`,
        } as const

      return { _tag: 'Wait' } as const
    })

  const poll = Effect.gen(function* () {
    const processes = yield* Scratch.listProcesses.pipe(Effect.option)
    // A process listing this watchdog could not read proves nothing: stop nothing, look again after one poll.
    if (Option.isNone(processes)) return { _tag: 'Wait' } as const
    const state = yield* Scratch.readState(dir).pipe(Effect.option)
    // `up` writes the state once the dev entry printed READY; before that the boot record is what there is to judge.
    if (Option.isNone(state)) return yield* beforeReady(processes.value)
    const recorded = state.value
    const doubt = Scratch.leaderDoubt({ processes: processes.value, devPid: recorded.devPid, dev: layout.dev, home: recorded.home })
    if (doubt !== undefined) return { _tag: 'Done', reason: `nothing to stop: ${doubt}` } as const
    const renewed = yield* fs.readFileString(Scratch.leaseFile(dir)).pipe(
      Effect.map(text => Number.parseInt(text.trim(), 10)),
      Effect.orElseSucceed(() => Number.NaN),
    )
    const reason = Scratch.abandonment({
      state: recorded,
      processes: processes.value,
      renewedAt: Number.isNaN(renewed) ? undefined : renewed,
      now: yield* Clock.currentTimeMillis,
    })

    return reason === undefined ? ({ _tag: 'Wait' } as const) : ({ _tag: 'Stop', devPid: recorded.devPid, reason } as const)
  })

  const decided = yield* poll.pipe(
    Effect.repeat({ schedule: Schedule.spaced(Duration.millis(pollMs)), until: (decision: Decision) => decision._tag !== 'Wait' }),
  )
  if (decided._tag === 'Done') {
    yield* say(decided.reason)

    return
  }
  if (decided._tag === 'Wait') return
  const { signalled, killed } = yield* stopLeader(decided.devPid)
  yield* say(
    signalled
      ? `stopped dev entry ${decided.devPid}: ${decided.reason}${killed ? ' (SIGKILL)' : ''}; ${dir} and its ledger row stay for \`down --dir\` or the next \`gc\``
      : `nothing to stop: dev entry ${decided.devPid} is already gone (${decided.reason})`,
  )
})

if (import.meta.main) program.pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain)
