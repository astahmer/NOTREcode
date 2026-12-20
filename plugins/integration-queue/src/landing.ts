import { type Contribution, contribute } from '@notrecode/kernel/contribution'
import { CurrentInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { Config, Context, Effect, FileSystem, Option, Path, Schema } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import {
  type LandingFleet,
  LandingNotFound,
  landingDrop,
  landingEnqueue,
  landingEntry,
  landingFleetSetup,
  landingHistory,
  landingLog,
  landingQueue,
  landingReorder,
  landingRequeue,
  LandingQueueBusy,
  LandingQueueUnavailable,
  LandingWriteFailed,
} from './contracts.ts'
import { LandingQueueFiles } from './landing-fleet.ts'
import { unpushedBranches } from './landing-host-steps.ts'
import { LedgerFormat, type LedgerRow, makeLandingLedger } from './landing-ledger.ts'
import { readFleetLog } from './landing-log.ts'
import { detectFleetSetup } from './landing-setup.ts'
import { landedElsewhere } from './landed-elsewhere.ts'
import { gitDirOf, requireMergeable, run } from './mergeability.ts'
import { preflightIntake } from './landing-preflight.ts'
import { WorkStamp } from './work-stamp.ts'

/**
 * The fleet landing queue, read from the files the shell consumer owns and written under the same lock it pops with.
 * One concern, one system: there is no second queue here. `tooling/land-queue/landq.sh` still runs the batches and pushes;
 * this module makes its queue visible and drivable from NOTREcode. An enqueue writes the ledger `landq.sh` drains; a
 * reorder or a drop edits `land-queue.txt` under the `.qadd.lock` folder the scripts already use.
 */

/** Where the queue's files are, and what to run to append a line: the plugin's decoded `fleet` option. */
interface LandingDeps {
  readonly fs: FileSystem.FileSystem
  readonly path: Path.Path
  readonly fleet: LandingFleet | undefined
  readonly spawner: Context.Service.Shape<typeof ChildProcessSpawner.ChildProcessSpawner>
}

type Line = { readonly id: string; readonly bookmark: string }

const lockName = '.qadd.lock'
const tmpSuffix = '.tmp-notrecode'
const retries = 10

const setFleetCommand = `notre config set integration-queue.fleet '{"queue":"/path/to/land-queue.txt","ledger":"/path/to/ledger.tsv"}'`
const unsetHint = `Set both paths in the Fleet landing queue panel, or run \`${setFleetCommand}\`.`

const unset = () => new LandingQueueUnavailable({ message: 'the fleet landing queue is not configured', hint: unsetHint })

/** The decoded fleet paths, or the one refusal that says how to point the plugin at them. */
const fleetOf = (deps: LandingDeps) => (deps.fleet === undefined ? Effect.fail(unset()) : Effect.succeed(deps.fleet))

/** One of the queue's files as text; a missing or unreadable one is a refusal that names the setting, never an empty read. */
const readFile = (deps: LandingDeps, file: string, what: 'queue' | 'ledger') =>
  deps.fs.readFileString(file).pipe(
    Effect.mapError(
      () =>
        new LandingQueueUnavailable({
          message: `the queue’s ${what} could not be read at ${file}`,
          hint: `Check that this host can read ${file}, or set both fleet paths together: \`${setFleetCommand}\`.`,
        }),
    ),
  )

/** The queue as it now stands: what every read and every write answers, so a caller sees the file it just changed. */
const entriesNow = Effect.fn('fleet queue read')(function* (deps: LandingDeps) {
  const fleet = yield* fleetOf(deps)
  const [queue, ledger] = yield* Effect.all([readFile(deps, fleet.queue, 'queue'), readFile(deps, fleet.ledger, 'ledger')], { concurrency: 2 })

  return LandingQueueFiles.queueEntries({ queue, ledger })
})

/** Takes the queue folder's lock the way `qadd` does (`mkdir`), retrying briefly; the caller always gives it back. */
const acquireLock = (deps: LandingDeps, lock: string) => {
  const attempt = (left: number): Effect.Effect<void, LandingQueueBusy> =>
    Effect.result(deps.fs.makeDirectory(lock)).pipe(
      Effect.flatMap(result =>
        result._tag === 'Success'
          ? Effect.void
          : left <= 0
            ? Effect.fail(
                new LandingQueueBusy({
                  message: `the queue lock ${lock} is held`,
                  hint: 'The lead’s `qadd` or `land-runner` is popping or appending a line; retry in a moment (`notre landing queue` reads it without the lock).',
                }),
              )
            : Effect.sleep('100 millis').pipe(Effect.andThen(attempt(left - 1))),
      ),
    )
  return attempt(retries)
}

/** Runs one edit under the lock, writing a temp file in the queue's folder and renaming it over the queue. */
const editQueue = Effect.fn('fleet queue write')(function* (
  deps: LandingDeps,
  write: {
    /** The lines the file should hold after the write, in order. */
    readonly next: (lines: ReadonlyArray<Line>) => ReadonlyArray<Line>
    /** Refuses before any write when the file does not hold what the write names. */
    readonly require?: (lines: ReadonlyArray<Line>) => LandingNotFound | null
  },
) {
  const fleet = yield* fleetOf(deps)
  const lock = deps.path.join(deps.path.dirname(fleet.queue), lockName)
  return yield* Effect.acquireUseRelease(
    acquireLock(deps, lock),
    () =>
      Effect.gen(function* () {
        const lines = LandingQueueFiles.parseQueue(yield* readFile(deps, fleet.queue, 'queue'))
        const refused = write.require?.(lines) ?? null
        if (refused !== null) return yield* Effect.fail(refused)
        const temp = `${fleet.queue}${tmpSuffix}`
        yield* deps.fs.writeFileString(temp, LandingQueueFiles.serializeQueue(write.next(lines))).pipe(Effect.mapError(ioFailure(fleet.queue)))
        yield* deps.fs.rename(temp, fleet.queue).pipe(Effect.mapError(ioFailure(fleet.queue)))
        return yield* entriesNow(deps)
      }),
    () => deps.fs.remove(lock, { recursive: true }).pipe(Effect.ignore),
  )
})

const ioFailure = (file: string) => (error: { readonly message: string }) =>
  new LandingWriteFailed({
    message: `the queue file ${file} could not be written: ${error.message}`,
    hint: 'Check that this host can write the queue’s folder, then retry; nothing was changed.',
  })

const missing = (want: string) =>
  new LandingNotFound({
    bookmark: want,
    message: `${want} is not in the fleet landing queue`,
    hint: 'Run `notre landing queue` to see the lines it holds; enqueue with `notre landing enqueue <id12> <bookmark>`.',
  })

const requireBookmark =
  (bookmark: string, before?: string) =>
  (lines: ReadonlyArray<Line>): LandingNotFound | null => {
    if (!lines.some(line => line.bookmark === bookmark)) return missing(bookmark)
    if (before !== undefined && !lines.some(line => line.bookmark === before)) return missing(before)
    return null
  }

/** Moves `bookmark` in front of `before` (or first), leaving every other line where it was. */
const moveLine =
  (bookmark: string, before?: string) =>
  (lines: ReadonlyArray<Line>): ReadonlyArray<Line> => {
    const moving = lines.find(line => line.bookmark === bookmark)
    if (moving === undefined) return lines
    const rest = lines.filter(line => line.bookmark !== bookmark)
    if (before === undefined) return [moving, ...rest]
    const at = rest.findIndex(line => line.bookmark === before)
    return [...rest.slice(0, at), moving, ...rest.slice(at)]
  }

/** The ledger beside the configured `ledger.tsv`, the one the consumer drains, written as `landq.sh` writes it. */
const ledgerOf = Effect.fn('fleet ledger open')(function* (deps: LandingDeps) {
  const fleet = yield* fleetOf(deps)
  return yield* makeLandingLedger({ directory: deps.path.dirname(fleet.ledger) }).pipe(
    Effect.provideService(FileSystem.FileSystem, deps.fs),
    Effect.provideService(Path.Path, deps.path),
    Effect.mapError(ledgerFailure(fleet.ledger)),
  )
})

const ledgerFailure = (file: string) => (error: { readonly message: string }) =>
  new LandingWriteFailed({
    message: `the ledger ${file} could not be written: ${error.message}`,
    hint: 'Check that this host can write the ledger’s folder, then retry; nothing was changed.',
  })

/**
 * Queues the line in the ledger `landq.sh` drains, with `landq.sh enqueue`'s refusals (a branch origin does not have) and
 * the operation's own (an unmergeable commit, a red preflight stamp). `land-queue.txt` is never written: the consumer
 * does not read it, so a line there would wait forever.
 */
const enqueueLine = Effect.fn('fleet queue enqueue')(function* (deps: LandingDeps, input: { readonly id: string; readonly bookmark: string }) {
  const fleet = yield* fleetOf(deps)
  if (fleet.repo === undefined)
    return yield* Effect.fail(
      new LandingQueueUnavailable({
        message: 'enqueueing needs the checkout that holds the commit',
        hint: 'Set `integration-queue.fleet.repo` to the absolute path of the jj checkout the commit lives in.',
      }),
    )
  yield* requireMergeable({ spawner: deps.spawner, repo: fleet.repo, id: input.id })
  const unpushed = yield* unpushedBranches({ repo: fleet.repo, branches: [input.bookmark] }).pipe(
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, deps.spawner),
  )
  if (unpushed.length > 0)
    return yield* Effect.fail(
      new LandingWriteFailed({
        message: `${input.bookmark} is not on origin, nothing queued`,
        hint: `Push first, then enqueue again: \`jj git push -b ${input.bookmark}\`.`,
      }),
    )
  yield* preflightIntake({ fs: deps.fs, path: deps.path, spawner: deps.spawner, repo: fleet.repo, queue: fleet.queue, id: input.id, bookmark: input.bookmark })
  const ledger = yield* ledgerOf(deps)
  const thread = (yield* CurrentInvocation).scope.thread
  const work = yield* workOf(deps, { repo: fleet.repo, directory: deps.path.dirname(fleet.ledger), id: input.id, bookmark: input.bookmark, thread })
  yield* ledger.enqueue(input.bookmark, thread === undefined ? 'notrecode' : `thread-${thread}`).pipe(Effect.mapError(ledgerFailure(fleet.ledger)))

  return { entries: yield* entriesNow(deps), ...work }
})

const ThreadLinks = Schema.Struct({ nodes: Schema.Array(Schema.Struct({ id: Schema.String })) })
const decodeThreadLinks = Schema.decodeUnknownOption(ThreadLinks)

/** The ids the thread is linked to (`workstream.thread`, by id so the queue needs no workstream plugin); none without one. */
const linkedWork = (thread: string | undefined) =>
  thread === undefined
    ? Effect.succeed<ReadonlyArray<string>>([])
    : Effect.gen(function* () {
        const kernel = yield* Kernel
        const answer = yield* kernel.invokeEncoded('workstream.thread', { threadId: thread })

        return Option.match(decodeThreadLinks(answer), { onNone: () => [], onSome: links => links.nodes.map(node => node.id).filter(WorkStamp.isWorkId) })
      }).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))

/**
 * WH25: what the lander stamps on this line. Revisions that name no work get the thread's linked ids, carried to the
 * lander by the file beside the ledger; a line every revision of which names its own work, or a thread with no link,
 * leaves no file. A line attributed to nothing at all still queues, with a warning that says how to link it.
 */
const workOf = Effect.fn('fleet queue work stamp')(function* (
  deps: LandingDeps,
  input: { readonly repo: string; readonly directory: string; readonly id: string; readonly bookmark: string; readonly thread: string | undefined },
) {
  const file = WorkStamp.file({ join: deps.path.join, directory: input.directory, branch: input.bookmark })
  const gitDir = yield* gitDirOf({ spawner: deps.spawner, repo: input.repo })
  const log = yield* run({
    spawner: deps.spawner,
    command: 'git',
    args: ['--git-dir', gitDir, 'log', '--format=%B%x00', `refs/remotes/origin/main..${input.id}`],
  }).pipe(Effect.orElseSucceed(() => ({ exitCode: 1, stdout: '', stderr: '' })))
  const descriptions = log.stdout.split('\0').filter(text => text.trim() !== '')
  const unnamed = descriptions.filter(text => !WorkStamp.names(text)).length
  const linked = unnamed === 0 ? [] : yield* linkedWork(input.thread)
  const clear = deps.fs.remove(file, { force: true }).pipe(Effect.ignore)
  if (unnamed === 0 || linked.length === 0) {
    yield* clear
    if (unnamed === 0) return { workItems: [], warning: null }
    const who = input.thread === undefined ? 'no thread queued it' : `thread ${input.thread} is linked to no work`

    return {
      workItems: [],
      warning: `${String(unnamed)} of ${String(descriptions.length)} revisions of ${input.bookmark} name no work and ${who}, so the recap will list them unattributed. Link the thread with \`workstream.link\` (threadId, nodes) and enqueue again, or add \`Work-Item: <id>\` to the description.`,
    }
  }
  yield* deps.fs.makeDirectory(deps.path.dirname(file), { recursive: true }).pipe(Effect.ignore)
  yield* deps.fs.writeFileString(file, WorkStamp.write(linked)).pipe(Effect.mapError(ioFailure(file)))

  return { workItems: linked, warning: null }
})

/** Queues the line again under the owner who queued it last, so the thread that owns it stays its owner. */
const requeueLine = Effect.fn('fleet queue requeue')(function* (deps: LandingDeps, bookmark: string) {
  const fleet = yield* fleetOf(deps)
  const ledger = yield* ledgerOf(deps)
  const text = yield* readFile(deps, fleet.ledger, 'ledger')
  const owner = LandingQueueFiles.parseLedger(text).findLast(event => event.bookmark === bookmark && event.state === 'queued' && event.detail.startsWith('by='))
  if (owner === undefined)
    return yield* Effect.fail(
      new LandingNotFound({
        bookmark,
        message: `${bookmark} was never queued in the fleet ledger`,
        hint: 'Queue a new branch with `landq.sh enqueue <branch> --by <thread>`; requeue only takes a line the ledger already knows.',
      }),
    )
  yield* ledger.enqueue(bookmark, owner.detail.slice('by='.length).split(/\s/u)[0] ?? 'notrecode').pipe(Effect.mapError(ledgerFailure(fleet.ledger)))

  return yield* entriesNow(deps)
})

/**
 * Moves a line in front of another (or first). A file line moves in the file; a line the ledger alone holds (everything
 * `landing.enqueue` queues) gets a `moved order=<x>` event the consumer takes it by. Only a waiting line moves: a running
 * one is gating, and one held on an excuse would lose it.
 */
const reorderLine = Effect.fn('fleet queue reorder')(function* (deps: LandingDeps, input: { readonly bookmark: string; readonly before?: string | undefined }) {
  const fleet = yield* fleetOf(deps)
  const filed = LandingQueueFiles.parseQueue(yield* readFile(deps, fleet.queue, 'queue'))
  if (filed.some(line => line.bookmark === input.bookmark))
    return yield* editQueue(deps, { next: moveLine(input.bookmark, input.before), require: requireBookmark(input.bookmark, input.before) })
  const ledger = yield* ledgerOf(deps)
  const rows = yield* ledger.rows.pipe(Effect.mapError(ledgerFailure(fleet.ledger)))
  const place = LandingQueueFiles.places(rows.map(row => ({ n: row.seq, detail: row.detail })))
  const placeOf = (row: LedgerRow) => place.get(row.seq) ?? row.seq
  const waiting = LedgerFormat.inQueueOrder(rows).filter(row => row.state === 'queued')
  const moving = waiting.find(row => row.branch === input.bookmark)
  if (moving === undefined || moving.detail.startsWith('excused:')) {
    const now = LedgerFormat.latest(rows).findLast(row => row.branch === input.bookmark)
    if (now === undefined || now.state !== 'running') return yield* Effect.fail(missing(input.bookmark))
    return yield* Effect.fail(
      new LandingNotFound({
        bookmark: input.bookmark,
        message: `${input.bookmark} is running its gate`,
        hint: 'A running line lands or is refused on its own; move what is still queued.',
      }),
    )
  }
  const rest = waiting.filter(row => row.seq !== moving.seq)
  const at = input.before === undefined ? 0 : rest.findIndex(row => row.branch === input.before)
  if (at < 0) return yield* Effect.fail(missing(input.before ?? ''))
  const after = rest[at]
  const prior = rest[at - 1]
  const next = after === undefined ? placeOf(moving) : prior === undefined ? placeOf(after) - 1 : (placeOf(prior) + placeOf(after)) / 2
  yield* ledger.append(moving.seq, moving.branch, 'queued', LandingQueueFiles.movedDetail(next, 'notrecode')).pipe(Effect.mapError(ledgerFailure(fleet.ledger)))

  return yield* entriesNow(deps)
})

/** Drops a file line under the queue lock; a line only the ledger holds is cancelled there (`landq.sh cancel`). */
const dropLine = Effect.fn('fleet queue drop')(function* (deps: LandingDeps, bookmark: string) {
  const fleet = yield* fleetOf(deps)
  const filed = LandingQueueFiles.parseQueue(yield* readFile(deps, fleet.queue, 'queue')).some(line => line.bookmark === bookmark)
  const ledger = yield* ledgerOf(deps)
  const cancel = ledger.cancel(bookmark, 'notrecode').pipe(Effect.mapError(ledgerFailure(fleet.ledger)))
  if (filed) {
    yield* editQueue(deps, { next: lines => lines.filter(line => line.bookmark !== bookmark), require: requireBookmark(bookmark) })
    // The ledger still holding the line queued would list it again as a ledger-only line.
    yield* cancel

    return yield* entriesNow(deps)
  }
  const cancelled = yield* cancel
  if (cancelled._tag === 'Running')
    return yield* Effect.fail(
      new LandingNotFound({
        bookmark,
        message: `${bookmark} is running its gate`,
        hint: 'A running line lands or is refused on its own; drop what is still queued once it settles.',
      }),
    )
  if (cancelled._tag === 'NotQueued') return yield* Effect.fail(missing(bookmark))

  return yield* entriesNow(deps)
})

const setupEnv = Effect.gen(function* () {
  const names = ['LANDQ_CONFIG', 'NOTRECODE_FLEET_DIR', 'LANDQ_DIR', 'LANDQ_STATE'] as const
  const pairs = yield* Effect.forEach(
    names,
    name =>
      Config.option(Config.String(name)).pipe(
        Effect.orElseSucceed(() => Option.none<string>()),
        Effect.map(value => [name, Option.getOrUndefined(value)] as const),
      ),
    { concurrency: 'unbounded' },
  )

  const env: Record<string, string | undefined> = Object.fromEntries(pairs)
  return env
})

export const landingContributions = (deps: LandingDeps): ReadonlyArray<Contribution> => [
  contribute(landingQueue).impl({ name: 'fleet-files', run: () => entriesNow(deps) }),
  contribute(landingHistory).impl({
    name: 'fleet-ledger',
    run: input =>
      Effect.gen(function* () {
        const fleet = yield* fleetOf(deps)
        const ledger = yield* readFile(deps, fleet.ledger, 'ledger')
        const page = LandingQueueFiles.historyRows({ ledger, limit: input.limit ?? 20, bookmark: input.bookmark })
        const landed = fleet.repo === undefined ? [] : yield* landedElsewhere({ spawner: deps.spawner, repo: fleet.repo, rows: page.rows })

        return { rows: page.rows, total: page.total, landed }
      }),
  }),
  contribute(landingEntry).impl({
    name: 'fleet-ledger',
    run: input =>
      Effect.gen(function* () {
        const fleet = yield* fleetOf(deps)
        const ledger = yield* readFile(deps, fleet.ledger, 'ledger')

        return LandingQueueFiles.entryOf({ ledger, n: input.n })
      }),
  }),
  contribute(landingEnqueue).impl({ name: 'ledger', run: input => enqueueLine(deps, input) }),
  contribute(landingReorder).impl({ name: 'file-or-ledger', run: input => reorderLine(deps, input) }),
  contribute(landingDrop).impl({ name: 'file-or-ledger', run: input => dropLine(deps, input.bookmark) }),
  contribute(landingRequeue).impl({ name: 'ledger', run: input => requeueLine(deps, input.bookmark) }),
  contribute(landingFleetSetup).impl({
    name: 'detect',
    run: () => setupEnv.pipe(Effect.flatMap(env => detectFleetSetup({ fs: deps.fs, path: deps.path, cwd: deps.path.resolve('.'), env: name => env[name] }))),
  }),
  contribute(landingLog).impl({
    name: 'fleet-log',
    run: input =>
      Effect.gen(function* () {
        const fleet = yield* fleetOf(deps)

        return yield* readFleetLog({ fs: deps.fs, path: deps.path, fleet, bookmark: input.bookmark, gate: input.gate })
      }),
  }),
]
