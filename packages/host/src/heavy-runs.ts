import type { FileSystem as FileSystemShape } from 'effect/FileSystem'
import type { Path as PathShape } from 'effect/Path'
import { ChildProcessSpawner } from 'effect/process'
import { Clock, Duration, Effect, FileSystem, Hash, Option, Path, Schema, Stream } from 'effect'
import { Host } from './host.ts'
import { ParsedCommand } from './parsed-command.ts'

/**
 * One queue for the heavy work this machine runs, shared by every checkout (orchestrator's decision, 2026-12-22; the
 * owner may veto). Twelve agent programs
 * measured 0.11 core and about 1 GB together; what made the laptop unusable was the commands they started — a system
 * test run with headless browsers, a web build, a whole typecheck. `processes.limits` cannot see those: an agent's own
 * shell starts them inside `pnpm exec vitest`, so nothing in our supervisor is asked. The gate therefore lives on the
 * repository's entry points and the state lives in files, one directory per user outside every checkout, so two agents
 * in two workspaces and a plain shell meet in the same queue.
 *
 * A slot is a file naming its owner (pid, the kernel's own start time for that pid, the workspace, the command), and the
 * files have fixed names — `slot-1.json`, `slot-2.json` — created with `wx`: the name is the mutex, so three runs that
 * read "one free" at the same moment can never all write a file. Two slots, one while the machine is short of memory
 * (`pressureOn`), re-read on every step of a wait; the load average is never read, because it lags and it
 * counts the queue's own work. A slot frees itself: a holder that is dead, or a pid the kernel handed to a newer
 * process, holds nothing, so no run is ever stopped and no run has to clean up after a crash.
 *
 * A run that finds both slots taken joins a line of waiting tickets, keyed by workspace and command, so running the
 * same command again takes the place it already had. The line is ordered by ticket, then by its write time, then by key,
 * so two tickets written in one millisecond still have one first. A ticket whose run died keeps its place for a retry but
 * never blocks a live one. Nothing here waits forever: the caller gives up after `waitMs` (four minutes, under an agent
 * shell's five) with `Queued`, which is a report, not a failure.
 *
 * Nested heavy work inherits: an admitted run passes its token on in `NOTRECODE_HEAVY_SLOT`, and a build or a browser
 * start inside it checks that the slot file still exists and takes no second slot, so a test that builds the web app
 * can never deadlock against itself.
 */

/** Four minutes: an agent's own shell gives up at about five, so the queue must answer before it does. */
const defaultWaitMs = 4 * 60_000
/** How often a waiting run re-reads the slots. Files on a local disk: cheap, and 500 ms is what a person waits. */
const defaultPollMs = 500
/** A waiting ticket nobody's process owns is kept this long, so a re-run keeps the place the first run asked for. */
const waitingGraceMs = 15 * 60_000
/** Two heavy runs at once on a laptop, and one while the machine is short of memory. */
const slotsFree = 2
const slotsUnderPressure = 1
/** Linux: the share of the last 10 s in which some program stood still waiting for memory, in percent. */
const stalledAbove = 10
/** Linux: what one heavy run takes (3000 MB) and the reserve the fleet's own queue keeps beside it (1500 MB). */
const littleAvailableMb = 4500
/** Platforms whose `ps` reports a process's own start time: without one, a dead slot could never be told from a live. */
const platformsWithHolders = new Set(['darwin', 'linux'])

/** The variable an admitted run hands its children, and the one a nested heavy start reads. */
const heavySlotVariable = 'NOTRECODE_HEAVY_SLOT'
/** The variable that skips the queue outright (`off`), for a person who wants the old behaviour and its reason. */
const heavyQueueVariable = 'NOTRECODE_HEAVY_QUEUE'
/** The directory's own override, for a test that must not meet the real queue. */
const heavyQueueDirectoryVariable = 'NOTRECODE_HEAVY_QUEUE_DIR'

/** A slot a running process holds. It is free once its `pid` is gone or the kernel's start time for it changed. */
const SlotRecord = Schema.Struct({
  token: Schema.String,
  /** Which fixed name holds it: `slot-<slot>.json`. The name is the lock, so the number is part of the record. */
  slot: Schema.Int,
  pid: Schema.Int,
  /** `ps -o lstart=` for `pid`: the same number with a newer process behind it is a reused pid, not this run. */
  holder: Schema.String,
  /** Epoch milliseconds, UTC. */
  since: Schema.Number,
  workspace: Schema.String,
  command: Schema.String,
})
type SlotRecord = typeof SlotRecord.Type

/**
 * A run in line. `key` is its workspace and command together, so a re-run of the same command finds this ticket and
 * keeps its place; `seq` counts tickets, and the lowest one goes first.
 */
const WaiterRecord = Schema.Struct({
  key: Schema.String,
  seq: Schema.Int,
  pid: Schema.Int,
  holder: Schema.String,
  since: Schema.Number,
  workspace: Schema.String,
  command: Schema.String,
})
type WaiterRecord = typeof WaiterRecord.Type

const decodeSlot = Schema.decodeUnknownOption(Schema.fromJsonString(SlotRecord))
const decodeWaiter = Schema.decodeUnknownOption(Schema.fromJsonString(WaiterRecord))

/** What a caller holds once `admit` answers. */
type Admission =
  /** This run took a slot: `token` names the file, and goes to its children as `NOTRECODE_HEAVY_SLOT`. */
  | { readonly _tag: 'Admitted'; readonly token: string; readonly running: number; readonly limit: number }
  /** Nested heavy work inside an admitted run: it holds the slot the run already has. */
  | { readonly _tag: 'Inherited'; readonly token: string }
  /** This platform, CI, a shard, or the variable that turns the queue off: it said so and ran. */
  | { readonly _tag: 'Skipped'; readonly reason: string }
  /** Both slots were taken past `waitMs`: nothing ran, and the caller reports the place it kept. */
  | { readonly _tag: 'Queued'; readonly position: number; readonly running: number; readonly limit: number }

/** What the machine says about memory, and how many heavy runs it may hold. */
export interface HeavyMachine {
  readonly cores: number
  readonly pressure: boolean
  /** How the verdict was reached, for `notre machine` and for a person reading a log: never an invented number. */
  readonly outcome: string
  readonly limit: number
}

/** The per-user directory the slots and the line live in: outside every checkout, shared by all of them. */
const directoryOf = (env: Readonly<Record<string, string | undefined>>): string => {
  const given = env[heavyQueueDirectoryVariable]
  if (given !== undefined && given !== '') return given
  const home = env['HOME'] ?? env['USERPROFILE'] ?? '.'

  return `${home}/.cache/notrecode/heavy-runs`
}

const pathsOf = (path: PathShape, directory: string) => ({
  slots: path.join(directory, 'slots'),
  waiting: path.join(directory, 'waiting'),
})

/** The fixed name of one slot: the exclusive create of this file is what claims it. */
const slotFile = (index: number) => `slot-${index}.json`

/**
 * One command's text output, waited for to its exit: `ps` and `sysctl`, nothing that runs for long. Its own scope, so a
 * caller needs no `Scope` of its own to read them, and a probe that outlives an answer is ended with it.
 */
const textOf = (spawner: ChildProcessSpawner.ChildProcessSpawner['Service'], file: string, args: ReadonlyArray<string>) =>
  Effect.scoped(
    Effect.gen(function* () {
      const child = yield* spawner.spawn(ParsedCommand.make(file, args, { stdin: 'ignore', stdout: 'pipe', stderr: 'ignore' }))
      const [text] = yield* Effect.all([child.stdout.pipe(Stream.decodeText, Stream.mkString), child.exitCode], { concurrency: 'unbounded' })

      return text.trim()
    }),
  ).pipe(Effect.orElseSucceed(() => ''))

const listOf = (fs: FileSystemShape, directory: string) => fs.readDirectory(directory).pipe(Effect.orElseSucceed(() => []))

const textIn = (fs: FileSystemShape, file: string) => fs.readFileString(file).pipe(Effect.orElseSucceed(() => ''))

/** Every record of one kind in a directory, decoded; a file nobody can read or decode is not a record. */
const recordsIn = <A>(input: {
  readonly fs: FileSystemShape
  readonly path: PathShape
  readonly directory: string
  readonly decode: (text: string) => Option.Option<A>
}) =>
  listOf(input.fs, input.directory).pipe(
    Effect.flatMap(files => Effect.forEach(files, file => textIn(input.fs, input.path.join(input.directory, file)), { concurrency: 'unbounded' })),
    Effect.map(texts => texts.flatMap(text => Option.toArray(input.decode(text)))),
  )

/**
 * Which of these pids still run, with the kernel's start time for each: one `ps` for all of them, because a waiting run
 * asks this every half second. A pid the kernel handed to a newer process keeps a different start time, so it does not
 * hold the slot its namesake did.
 */
const holdersOf = Effect.fn('process holders read')(function* (spawner: ChildProcessSpawner.ChildProcessSpawner['Service'], pids: ReadonlyArray<number>) {
  const asked = [...new Set(pids.filter(pid => pid > 0))]
  if (asked.length === 0) return new Map<number, string>()
  const text = yield* textOf(spawner, 'ps', ['-o', 'pid=,lstart=', '-p', asked.join(',')])
  const found = new Map<number, string>()
  for (const line of text.split('\n')) {
    const [pid, ...rest] = line.trim().split(/\s+/u)
    const parsed = Number(pid)
    if (Number.isInteger(parsed) && rest.length > 0) found.set(parsed, rest.join(' '))
  }

  return found
})

/** The slots that still have their owner: a dead pid, or a reused one, holds nothing. */
const liveSlots = Effect.fn('heavy slots read')(function* (input: {
  readonly fs: FileSystemShape
  readonly path: PathShape
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner['Service']
  readonly directory: string
}) {
  const slots = yield* recordsIn({ fs: input.fs, path: input.path, directory: input.directory, decode: decodeSlot })
  const holders = yield* holdersOf(
    input.spawner,
    slots.map(slot => slot.pid),
  )
  const live = slots.filter(slot => slot.holder !== '' && holders.get(slot.pid) === slot.holder)
  // A slot whose owner is gone is removed by whoever notices: the only cleanup a slot ever needs, and what frees its
  // fixed name for the next run.
  const dead = slots.filter(slot => !live.includes(slot))
  // The name may have been swept and claimed again since it was read, so only the file that still carries the dead token
  // goes: removing a fresh claim would let one run more than the limit in.
  yield* Effect.forEach(
    dead,
    slot =>
      Effect.gen(function* () {
        const file = input.path.join(input.directory, slotFile(slot.slot))
        const now = Option.getOrUndefined(decodeSlot(yield* textIn(input.fs, file)))
        if (now?.token === slot.token) yield* input.fs.remove(file).pipe(Effect.ignore)
      }),
    { discard: true },
  )

  return live
})

/**
 * The line in its order: the lowest ticket first, and two tickets written in the same millisecond ordered by key, so one
 * of them is always first and neither waits on the other. A ticket whose run is alive sorts ahead of a dead one with the
 * same ticket, because only live runs hold the line.
 */
const orderOf = (left: WaiterRecord, right: WaiterRecord): number => left.seq - right.seq || left.since - right.since || left.key.localeCompare(right.key)

/**
 * The line: every ticket whose run is still alive, plus the dead ones kept for a retry (marked `alive: false`, so they
 * keep a place without ever blocking a live run). A ticket past the grace with nobody behind it is removed, so the line
 * never grows into a backlog of commands nobody asked for again.
 */
const liveWaiters = Effect.fn('heavy waiters read')(function* (input: {
  readonly fs: FileSystemShape
  readonly path: PathShape
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner['Service']
  readonly directory: string
  readonly now: number
}) {
  const waiters = yield* recordsIn({ fs: input.fs, path: input.path, directory: input.directory, decode: decodeWaiter })
  const holders = yield* holdersOf(
    input.spawner,
    waiters.map(waiter => waiter.pid),
  )
  const alive = (waiter: WaiterRecord) => holders.get(waiter.pid) === waiter.holder
  const expired = waiters.filter(waiter => !alive(waiter) && input.now - waiter.since > waitingGraceMs)
  yield* Effect.forEach(
    expired,
    waiter => input.fs.remove(input.path.join(input.directory, `${String(waiter.seq).padStart(6, '0')}-${waiter.key}.json`)).pipe(Effect.ignore),
    {
      discard: true,
    },
  )

  return waiters
    .filter(waiter => !expired.includes(waiter))
    .sort((left, right) => orderOf(left, right))
    .map(record => ({ record, alive: alive(record) }))
})

/** The cores a machine without `sysctl` has: the `processor` lines of `/proc/cpuinfo` on Linux, else one. */
const coresOn = Effect.fn('heavy machine cores')(function* (input: { readonly fs: FileSystemShape; readonly platform: string }) {
  if (input.platform === 'linux') {
    const info = yield* textIn(input.fs, '/proc/cpuinfo')
    const counted = info.split('\n').filter(line => line.startsWith('processor')).length

    return counted > 0 ? counted : 1
  }

  return 1
})

// A machine with no swap uses none of it; a line this build cannot read is unknown, never 0 %.
const shareOf = (used: number, total: number) => (!Number.isFinite(used) || !Number.isFinite(total) ? undefined : total > 0 ? used / total : 0)
const percentOf = (used: number | undefined) => (used === undefined ? 'unknown' : `${Math.round(used * 100)}%`)

/**
 * Linux is short of memory when programs stand still waiting for it and little is available. Either alone is no reason:
 * a busy machine stalled 31 % of the time with 9 GB available (2026-12-24), and used swap is where idle programs belong. An
 * available figure nobody can read does not excuse a stall.
 *
 * `pressure` is `/proc/pressure/memory` (`some avg10=0.00 avg60=0.00 avg300=0.00 total=0`), `meminfo` `/proc/meminfo`.
 */
const linuxPressure = (input: { readonly pressure: string; readonly meminfo: string }) => {
  const kilobytes = (name: string) => Number(new RegExp(`^${name}:\\s+(\\d+)`, 'mu').exec(input.meminfo)?.[1])
  const stalled = Number(/some avg10=([\d.]+)/u.exec(input.pressure)?.[1])
  const available = Math.round(kilobytes('MemAvailable') / 1024)
  const swapTotal = kilobytes('SwapTotal')
  const enough = Number.isFinite(available) && available >= littleAvailableMb

  return {
    pressure: stalled > stalledAbove && !enough,
    outcome: `programs waited for memory ${Number.isFinite(stalled) ? `${stalled}%` : 'an unknown share'} of the last 10 s, ${Number.isFinite(available) ? `${available} MB` : 'an unknown amount'} available, swap used ${percentOf(shareOf(swapTotal - kilobytes('SwapFree'), swapTotal))}`,
  }
}

/**
 * What a Mac says about itself: `sysctl` prints a `name: value` line for each name it knows. Read by name, so an unknown one
 * leaves its own value unread and never moves another's into its place.
 */
const macMachine = (text: string) => {
  const valueOf = (name: string) =>
    text
      .split('\n')
      .find(line => line.startsWith(`${name}: `))
      ?.slice(name.length + 2) ?? ''
  // 1 normal, 2 warning, 4 critical.
  const level = Number.parseInt(valueOf('kern.memorystatus_vm_pressure_level'), 10)
  // `total = 4096.00M  used = 3072.00M  free = 1024.00M  (encrypted)`.
  const swap = valueOf('vm.swapusage')
  const used = shareOf(Number(/used = ([\d.]+)M/u.exec(swap)?.[1]), Number(/total = ([\d.]+)M/u.exec(swap)?.[1]))

  return {
    cores: Number(valueOf('hw.ncpu')) || 1,
    pressure: level > 1 || (used ?? 0) > 0.75,
    outcome: `memory pressure level ${Number.isFinite(level) ? level : 'unknown'}, swap used ${percentOf(used)}`,
  }
}

/** One process for all three values: a waiting run reads them every half second. */
const readMac = (spawner: ChildProcessSpawner.ChildProcessSpawner['Service']) =>
  textOf(spawner, 'sysctl', ['hw.ncpu', 'kern.memorystatus_vm_pressure_level', 'vm.swapusage']).pipe(Effect.map(macMachine))

/**
 * Whether the kernel is short of memory, and why. macOS reports a pressure level and its swap usage; Linux reports
 * how long programs stall for memory and how much is available (`linuxPressure`); anywhere else says so, and pressure reads false: holding the machine to one slot
 * on a guess is worse than not holding it.
 */
const pressureOn = Effect.fn('heavy machine pressure')(function* (input: {
  readonly fs: FileSystemShape
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner['Service']
  readonly platform: string
}) {
  if (input.platform === 'darwin') return yield* readMac(input.spawner)
  if (input.platform === 'linux') {
    const [pressure, meminfo] = yield* Effect.all([textIn(input.fs, '/proc/pressure/memory'), textIn(input.fs, '/proc/meminfo')])

    return linuxPressure({ pressure, meminfo })
  }

  return { pressure: false, outcome: 'no memory pressure reading on this platform' }
})

/** The machine as the queue sees it: its cores, whether it is short of memory, and the slots that leaves. */
const machine = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const host = yield* Host
  const read =
    host.platform === 'darwin'
      ? yield* readMac(spawner)
      : { cores: yield* coresOn({ fs, platform: host.platform }), ...(yield* pressureOn({ fs, spawner, platform: host.platform })) }

  return {
    cores: read.cores,
    pressure: read.pressure,
    outcome: read.outcome,
    limit: read.pressure ? slotsUnderPressure : slotsFree,
  } satisfies HeavyMachine
})

/** A worker cap for an admitted run: with two slots, a quarter of the cores each. Never below one. */
const workerCapOf = (input: { readonly cores: number }): number => Math.max(1, Math.floor(input.cores / 4))

/** The line a run reports when it gave up waiting: what happened, that it is not a failure, and the two ways forward. */
const queuedLine = (input: { readonly position: number; readonly running: number; readonly fleet: string }): string =>
  `Queued, position ${input.position}, not a failure: ${input.running} heavy runs are using this machine. Run the same command again to keep your place, or use the fleet: ${input.fleet}`

/** Workspace and command together: the same command in the same workspace is the same place in line. */
const keyOf = (input: { readonly workspace: string; readonly command: string }): string =>
  (Hash.string(`${input.workspace}\u0000${input.command}`) >>> 0).toString(36)

/** What makes this machine skip the queue, or nothing. A skip always says why: silence would look like a slot. */
const skipOf = (input: {
  readonly env: Readonly<Record<string, string | undefined>>
  readonly sharded: boolean
  readonly platform: string
}): string | undefined => {
  if (input.env[heavyQueueVariable] === 'off') return `${heavyQueueVariable}=off`
  if (input.env['CI'] !== undefined && input.env['CI'] !== '') return 'CI: a landing gate or a fleet host'
  if (input.sharded) return 'one shard of a run that belongs to the fleet'
  if (!platformsWithHolders.has(input.platform)) return `no process start time to free a slot on ${input.platform}`

  return undefined
}

const ensureDirectories = (fs: FileSystemShape, paths: ReturnType<typeof pathsOf>) =>
  Effect.forEach([paths.slots, paths.waiting], directory => fs.makeDirectory(directory, { recursive: true }).pipe(Effect.ignore), { discard: true })

/** A token nobody else holds: the pid and the millisecond, and a counter for a second claim in the same one. */
let claims = 0
const tokenOf = (input: { readonly pid: number; readonly since: number }): string => {
  claims += 1

  return `${input.pid}-${input.since.toString(36)}-${claims.toString(36)}`
}

/**
 * Claims one of the fixed names: `wx` on `slot-<n>.json` is the claim, so three runs that all read "one free" write at
 * most one file between them, and the two that lost try again on the next step. Names whose owner died are swept by
 * `liveSlots` before this is reached, which is what frees them.
 */
const claim = Effect.fn('heavy slot claim')(function* (input: {
  readonly fs: FileSystemShape
  readonly path: PathShape
  readonly paths: ReturnType<typeof pathsOf>
  readonly pid: number
  readonly holder: string
  readonly workspace: string
  readonly command: string
  readonly limit: number
}) {
  const since = yield* Clock.currentTimeMillis
  const token = tokenOf({ pid: input.pid, since })
  for (let index = 1; index <= input.limit; index += 1) {
    const record: SlotRecord = {
      token,
      slot: index,
      pid: input.pid,
      holder: input.holder,
      since,
      workspace: input.workspace,
      command: input.command,
    }
    const written = yield* input.fs
      .writeFileString(input.path.join(input.paths.slots, slotFile(index)), `${JSON.stringify(record)}\n`, { flag: 'wx', mode: 0o600 })
      .pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      )
    if (written) return Option.some(token)
  }

  return Option.none<string>()
})

/**
 * How many heavy runs this machine allows right now. Re-read on every step of a wait: the kernel can come under memory
 * pressure, or leave it, while a run waits, and one read at the door would hold a busy machine open for four minutes.
 */
const limitNow = Effect.fn('heavy slots allowed now')(function* () {
  const fs = yield* FileSystem.FileSystem
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const host = yield* Host
  const read = yield* pressureOn({ fs, spawner, platform: host.platform })

  return read.pressure ? slotsUnderPressure : slotsFree
})

/**
 * Frees the slot this run took, by token. A run whose process ends needs nothing: the next reader sweeps its slot. This
 * is for work inside one process that ends before the process does (a build that a watch mode runs again later).
 */
const release = Effect.fn('heavy slot release')(function* (input: { readonly env: Readonly<Record<string, string | undefined>>; readonly token: string }) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const directory = path.join(directoryOf(input.env), 'slots')
  const slots = yield* recordsIn({ fs, path, directory, decode: decodeSlot })
  const mine = slots.find(slot => slot.token === input.token)
  if (mine === undefined) return
  yield* fs.remove(path.join(directory, slotFile(mine.slot))).pipe(Effect.ignore)
})

/**
 * Takes a slot for one heavy run, or reports the place in line it kept. `waitMs` bounds the wait so an agent's shell is
 * never the thing that times out; `pollMs` and the directory are parameters so a test runs this in milliseconds.
 */
/** What a caller says about the heavy work it is about to start. */
interface AdmitInput {
  readonly env: Readonly<Record<string, string | undefined>>
  readonly command: string
  readonly workspace: string
  /** Whether this run is one shard of a fleet run: no shard ever waits for a slot on the machine that asked for it. */
  readonly sharded?: boolean | undefined
  readonly waitMs?: number | undefined
  readonly pollMs?: number | undefined
  /** The command that moves this work to the fleet, printed in the queued line. */
  readonly fleet: string
  /**
   * The machine as the caller already read it, so a run and the worker cap decided from it agree, and a test can say
   * "one slot" without making the machine short of memory. Omitted reads it here.
   */
  readonly quota?: HeavyMachine | undefined
}

const admit = Effect.fn('heavy run admit')(function* (input: AdmitInput) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const host = yield* Host
  const inherited = input.env[heavySlotVariable]
  if (inherited !== undefined && inherited !== '') {
    // The file has to exist and its owner has to be alive: a token copied from a dead run's environment is no admission,
    // and this run queues like any other.
    const held = yield* liveSlots({ fs, path, spawner, directory: path.join(directoryOf(input.env), 'slots') })
    if (held.some(slot => slot.token === inherited)) return { _tag: 'Inherited', token: inherited } as const
  }
  const skipped = skipOf({ env: input.env, sharded: input.sharded === true, platform: host.platform })
  if (skipped !== undefined) return { _tag: 'Skipped', reason: skipped } as const
  const paths = pathsOf(path, directoryOf(input.env))
  yield* ensureDirectories(fs, paths)
  const pid = host.pid
  const holder = yield* Effect.map(holdersOf(spawner, [pid]), found => found.get(pid) ?? '')
  const key = keyOf({ workspace: input.workspace, command: input.command })
  const waitMs = input.waitMs ?? defaultWaitMs
  const pollMs = input.pollMs ?? defaultPollMs
  const deadline = (yield* Clock.currentTimeMillis) + waitMs
  /**
   * My ticket: the one this workspace and command already holds, refreshed with this run's pid — which is what lets a
   * re-run keep its place — or a new one after the last ticket in line.
   */
  const takePlace = Effect.fn('heavy run place')(function* (waiting: ReadonlyArray<{ readonly record: WaiterRecord }>) {
    const now = yield* Clock.currentTimeMillis
    const mine = waiting.find(entry => entry.record.key === key)?.record
    const seq = mine?.seq ?? waiting.reduce((highest, entry) => Math.max(highest, entry.record.seq), 0) + 1
    const record: WaiterRecord = { key, seq, pid, holder, since: mine?.since ?? now, workspace: input.workspace, command: input.command }
    const file = path.join(paths.waiting, `${String(seq).padStart(6, '0')}-${key}.json`)
    // The same ticket, rewritten with this run's pid: it is alive again, at the place it already held.
    if (mine === undefined || mine.pid !== pid || mine.holder !== holder) {
      // A ticket written under an older place for the same command is gone with its run: this file holds the place now.
      if (mine !== undefined && mine.seq !== seq)
        yield* fs.remove(path.join(paths.waiting, `${String(mine.seq).padStart(6, '0')}-${key}.json`)).pipe(Effect.ignore)
      yield* fs.writeFileString(file, `${JSON.stringify(record)}\n`, { mode: 0o600 }).pipe(Effect.ignore)
    }

    return { record, file }
  })
  // One turn of the line: takes a slot when one is free and nothing alive stands ahead, or says where the place is now.
  const turn = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis
    const waiting = yield* liveWaiters({ fs, path, spawner, directory: paths.waiting, now })
    const mine = yield* takePlace(waiting)
    // Read every step: a machine that comes under pressure while a run waits allows one slot, not two.
    const limit = input.quota?.limit ?? (yield* limitNow())
    const running = yield* liveSlots({ fs, path, spawner, directory: paths.slots })
    // Only a live run holds the line: a dead ticket keeps its place for a retry and blocks nobody, or a killed waiter
    // would stop the whole queue with a slot free.
    const ahead = waiting.filter(entry => entry.alive && entry.record.key !== key && orderOf(entry.record, mine.record) < 0)
    if (running.length < limit && ahead.length === 0) {
      const token = yield* claim({ fs, path, paths, pid, holder, workspace: input.workspace, command: input.command, limit })
      if (Option.isSome(token)) {
        yield* fs.remove(mine.file).pipe(Effect.ignore)

        return { _tag: 'Admitted', token: token.value, running: running.length + 1, limit } as const
      }
    }

    return { _tag: 'Queued', position: ahead.length + 1, running: running.length, limit } as const
  })

  // A poll per `pollMs` until the deadline: a queued run never waits past the caller's own patience.
  let admitted: Admission | undefined
  while (admitted === undefined) {
    const turnNow = yield* turn
    if (turnNow._tag === 'Admitted') admitted = turnNow
    else if ((yield* Clock.currentTimeMillis) >= deadline) admitted = turnNow
    else yield* Effect.sleep(Duration.millis(pollMs))
  }

  return admitted
})

/** One reader for `notre machine` and for every entry point: who holds a slot, and who waits, from the same files. */
const read = Effect.fn('heavy runs read')(function* (input: { readonly env: Readonly<Record<string, string | undefined>> }) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const directory = directoryOf(input.env)
  const paths = pathsOf(path, directory)
  const now = yield* Clock.currentTimeMillis
  const slots = yield* liveSlots({ fs, path, spawner, directory: paths.slots })
  const waiting = (yield* liveWaiters({ fs, path, spawner, directory: paths.waiting, now })).map(entry => entry.record)
  const quota = yield* machine

  return { directory, slots, waiting, machine: quota } as const
})

export const HeavyRuns = {
  directoryOf,
  heavySlotVariable,
  heavyQueueVariable,
  heavyQueueDirectoryVariable,
  defaultWaitMs,
  slotsFree,
  slotsUnderPressure,
  workerCapOf,
  queuedLine,
  keyOf,
  linuxPressure,
  macMachine,
  machine,
  admit,
  read,
  release,
  slotFile,
} as const
