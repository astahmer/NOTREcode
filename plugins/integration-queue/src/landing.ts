import { type Contribution, contribute } from '@notrecode/kernel/contribution'
import { CurrentInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { processState } from '@notrecode/kernel/process-state'
import { Secrets } from '@notrecode/runtime-contracts/secrets'
import { Clock, Config, Context, Effect, FileSystem, Option, Path, Schema } from 'effect'
import { FetchHttpClient } from 'effect/http'
import { ChildProcessSpawner } from 'effect/process'
import {
  type LandingAttention,
  type LandingFleet,
  type LandingHistoryRow,
  type LandingLander,
  LandingNotFound,
  type LandingStats,
  type LandingWait,
  landingDrop,
  landingEntry,
  landingFleetSetup,
  landingHistory,
  landingLanders,
  landingLog,
  landingQueue,
  landingRefused,
  landingReorder,
  landingRequeue,
  landingStats,
  landingUnlock,
  landingWait,
  landingClaim,
  landingPushTurn,
  landingRenew,
  landingSettle,
  LandingQueueBusy,
  LandingQueueUnavailable,
  LandingWriteFailed,
} from './contracts.ts'
import { configEnvironmentNames, QueueConfigRules } from './landing-config.ts'
import { type FleetEvent, LandingQueueFiles } from './landing-fleet.ts'
import type { LedgerMirror } from './landing-ledger-mirror.ts'
import type { QueueState } from './landing-queue-state.ts'
import { makeStoredLandingLedger } from './landing-ledger-stored.ts'
import { ConsumerLockStatus, output, unpushedBranches } from './landing-host-steps.ts'
import { LedgerFormat, type LedgerRow, makeLandingLedger } from './landing-ledger.ts'
import { readFleetLog } from './landing-log.ts'
import { detectFleetSetup, findConf } from './landing-setup.ts'
import type { LandingStore, LandingStoreUnavailable } from './landing-store.ts'
import { makeHttpLandingStore } from './landing-store-http.ts'
import { makeLocalLandingStore } from './landing-store-local.ts'
import { landedElsewhere } from './landed-elsewhere.ts'
import { Refusals } from './landing-refusals.ts'
import { gitDirOf, requireMergeable, run } from './mergeability.ts'
import { preflightIntake } from './landing-preflight.ts'
import { RefusedNote, makeRefusedNotes } from './refused.ts'
import { WorkStamp } from './work-stamp.ts'

/**
 * The fleet landing queue, read from the files the shell consumer owns and written under the same lock it pops with.
 * One concern, one system: there is no second queue here. `tooling/land-queue/landq.sh` still runs the batches and pushes;
 * this module makes its queue visible and drivable from NOTREcode. An enqueue writes the ledger `landq.sh` drains; a
 * reorder or a drop edits `land-queue.txt` under the `.qadd.lock` folder the scripts already use.
 */

/** Where the queue's files are, and what to run to append a line: the plugin's decoded `fleet` option. */
export interface LandingDeps {
  readonly fs: FileSystem.FileSystem
  readonly path: Path.Path
  readonly fleet: LandingFleet | undefined
  readonly spawner: Context.Service.Shape<typeof ChildProcessSpawner.ChildProcessSpawner>
  /**
   * R3a: the ledger mirrored into plugin storage, built only when `fleet` is set. The two readers answer from it, so a
   * verdict already in the file is never missing from a reply; `landing.queue` stays on the files themselves.
   */
  readonly mirror?: LedgerMirror | undefined
  /** R3b-3: the lanes and the local lease book in plugin storage, built only with `fleet.state: storage`. */
  readonly queueState?: QueueState | undefined
}

type Line = { readonly id: string; readonly bookmark: string }

const lockName = '.qadd.lock'
const tmpSuffix = '.tmp-notrecode'
const retries = 10

const setFleetCommand = `notre config set integration-queue.fleet '{"queue":"/path/to/land-queue.txt","ledger":"/path/to/ledger.tsv"}'`
const unsetHint = `Set both paths in the Fleet landing queue panel, or run \`${setFleetCommand}\`.`

const unset = () => new LandingQueueUnavailable({ message: 'the fleet landing queue is not configured', hint: unsetHint })

/** The decoded fleet paths, or the one refusal that says how to point the plugin at them. */
export const fleetOf = (deps: LandingDeps) => (deps.fleet === undefined ? Effect.fail(unset()) : Effect.succeed(deps.fleet))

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
  const events = LandingQueueFiles.parseLedger(ledger)
  const version = yield* deps.fs.stat(fleet.ledger).pipe(
    Effect.map(versionOf),
    Effect.orElseSucceed(() => null),
  )
  const reading = yield* refusalReading(deps, { events, version })

  return LandingQueueFiles.queueEntries({ queue, events }).map(entry => ({ ...entry, attention: reading.attention.get(entry.bookmark) ?? null }))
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
    hint: 'Run `notre landing queue` to see the lines it holds; enqueue a thread with `notre landing enqueue --thread <thread>`, or a revision with `notre landing enqueue <id12> <bookmark>`.',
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
export const ledgerOf = Effect.fn('fleet ledger open')(function* (deps: LandingDeps) {
  const fleet = yield* fleetOf(deps)
  if (fleet.state === 'storage') {
    if (deps.mirror === undefined)
      return yield* new LandingQueueUnavailable({
        message: 'the fleet ledger is set to plugin storage, and this process has none',
        hint: 'Run the landing operations on a `notre serve` host, or set `integration-queue.fleet.state` back to `files`.',
      })
    return yield* makeStoredLandingLedger({ directory: deps.path.dirname(fleet.ledger), mirror: deps.mirror }).pipe(
      Effect.provideService(FileSystem.FileSystem, deps.fs),
      Effect.provideService(Path.Path, deps.path),
      Effect.mapError(ledgerFailure(fleet.ledger)),
    )
  }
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
export const enqueueLandingRevision = Effect.fn('fleet queue enqueue')(function* (
  deps: LandingDeps,
  input: { readonly id: string; readonly bookmark: string },
) {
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
  if (thread !== undefined) yield* ownPushedLine(deps, { repo: fleet.repo, bookmark: input.bookmark, thread })

  return { integration: null, entries: yield* entriesNow(deps), workItems: work.workItems, warning: work.warning }
})

/**
 * Records the pushed line under the thread that queued it, at the commit origin holds, so that thread's cleanup deletes
 * it on origin once its commits are proven on main, when the lander did not. By operation id: the queue needs no
 * leftovers plugin, and without one nothing is recorded and the enqueue stands.
 */
const ownPushedLine = (deps: LandingDeps, input: { readonly repo: string; readonly bookmark: string; readonly thread: string }) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    const invocation = yield* CurrentInvocation
    const gitDir = yield* gitDirOf({ spawner: deps.spawner, repo: input.repo })
    const tip = yield* run({
      spawner: deps.spawner,
      command: 'git',
      args: ['--git-dir', gitDir, 'rev-parse', '--verify', `refs/remotes/origin/${input.bookmark}`],
    })
    if (tip.exitCode !== 0) return yield* Effect.logWarning('integration-queue: the landing line has no origin ref to record', { branch: input.bookmark })
    yield* kernel.invokeEncoded('leftovers.own', {
      kind: 'remote-branch',
      key: `origin/${input.bookmark}`,
      title: input.bookmark,
      detail: `the landing line ${input.bookmark} on origin`,
      owner: {
        thread: input.thread,
        by: { id: invocation.participant.id, kind: invocation.participant.kind },
        test: false,
        pid: null,
        since: yield* Clock.currentTimeMillis,
      },
      path: gitDir,
      revision: tip.stdout.trim(),
    })
  }).pipe(
    Effect.catch(error =>
      Effect.logWarning('integration-queue: the landing line was not recorded for cleanup', { branch: input.bookmark, error: String(error) }),
    ),
  )

const decodeThreadLinks = Schema.decodeUnknownOption(WorkStamp.ThreadLinks)

/** The ids the thread is linked to (`workstream.thread`, by id so the queue needs no workstream plugin); none without one. */
const linkedWork = (thread: string) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    const answer = yield* kernel.invokeEncoded('workstream.thread', { threadId: thread })

    return WorkStamp.linkedIds(decodeThreadLinks(answer))
  }).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))

/** WH25: what the lander stamps on this line (`WorkStamp.intake`), from the descriptions of `origin/main..id`. */
const workOf = Effect.fn('fleet queue work stamp')(function* (
  deps: LandingDeps,
  input: { readonly repo: string; readonly directory: string; readonly id: string; readonly bookmark: string; readonly thread: string | undefined },
) {
  const gitDir = yield* gitDirOf({ spawner: deps.spawner, repo: input.repo })
  const log = yield* run({
    spawner: deps.spawner,
    command: 'git',
    args: ['--git-dir', gitDir, 'log', '--format=%B%x00', `refs/remotes/origin/main..${input.id}`],
  }).pipe(Effect.orElseSucceed(() => ({ exitCode: 1, stdout: '', stderr: '' })))
  const file = WorkStamp.file({ join: deps.path.join, directory: input.directory, branch: input.bookmark })

  return yield* WorkStamp.intake({
    directory: input.directory,
    branch: input.bookmark,
    descriptions: log.stdout.split('\0').filter(text => text.trim() !== ''),
    thread: input.thread,
    linked: linkedWork,
  }).pipe(Effect.provideService(FileSystem.FileSystem, deps.fs), Effect.provideService(Path.Path, deps.path), Effect.mapError(ioFailure(file)))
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

/** A held line keeps its excuse only while no event replaces it, so it is not moved: the refusal says why and until when. */
const heldLine = (row: LedgerRow) => {
  const until = /held until (.+?)(?: key=\S+)?$/u.exec(row.detail)?.[1]
  const reason = row.detail.replace(/;? ?held until .*$/u, '')
  return new LandingNotFound({
    bookmark: row.branch,
    message: `${row.branch} is held${until === undefined ? '' : ` until ${until}`}${reason === '' ? '' : ` (${reason})`}`,
    hint: 'It takes its place again once the hold ends; moving it now would drop the excuse. Drop and enqueue it again to gate it at once.',
  })
}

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
    if (now !== undefined && (now.state === 'held' || now.detail.startsWith('excused:'))) return yield* Effect.fail(heldLine(now))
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

/** The who a write records: the thread that asked (`thread-<id>`), else the plugin itself, as an enqueue records it. */
const byNow = Effect.gen(function* () {
  const thread = (yield* CurrentInvocation).scope.thread

  return thread === undefined ? 'notrecode' : `thread-${thread}`
})

/**
 * A line whose last record is `cancelled` is not queued any more (a drop, or a discard of a refusal): the answer says how
 * to bring it back rather than repeating "not in the queue" about a line the ledger still holds in full.
 */
const cancelledAlready = (bookmark: string, detail: string) =>
  new LandingNotFound({
    bookmark,
    message: `${bookmark} was ${detail.startsWith('discarded by=') ? 'already discarded' : 'already dropped'}`,
    hint: 'Its verdicts stay in the history; queue it again with `landing.requeue` (or `notre landing requeue --bookmark <branch>`) when you want it to land.',
  })

const runningItsGate = (bookmark: string) =>
  new LandingNotFound({
    bookmark,
    message: `${bookmark} is running its gate`,
    hint: 'A running line lands or is refused on its own; Discard it once it settles, and the ledger records who and when.',
  })

/**
 * Drops a file line under the queue lock; a line only the ledger holds is cancelled there (`landq.sh cancel`). A refused
 * line is discarded instead (2026-12-22): one `cancelled` record naming who let it go is appended, so nothing is deleted
 * — the refusal stays in the history, `landing.requeue` queues the line again and the branch is left alone — and the
 * state stays one every reader of the ledger already knows (`landq.sh` reads `cancelled` as it reads `cancel`'s).
 */
const dropLine = Effect.fn('fleet queue drop')(function* (deps: LandingDeps, bookmark: string) {
  const fleet = yield* fleetOf(deps)
  const filed = LandingQueueFiles.parseQueue(yield* readFile(deps, fleet.queue, 'queue')).some(line => line.bookmark === bookmark)
  const ledger = yield* ledgerOf(deps)
  const cancel = ledger.cancel(bookmark, 'notrecode').pipe(Effect.mapError(ledgerFailure(fleet.ledger)))
  const standing = (yield* ledger.latest.pipe(Effect.mapError(ledgerFailure(fleet.ledger)))).toReversed().find(row => row.branch === bookmark)
  // A file line is edited under the queue lock before anything else is read, as it always was: a lock another writer
  // holds refuses the whole drop, so a refused line takes the same lock below rather than a second path around it.
  if (filed && standing?.state !== 'refused') {
    yield* editQueue(deps, { next: lines => lines.filter(line => line.bookmark !== bookmark), require: requireBookmark(bookmark) })
    // The ledger still holding the line queued would list it again as a ledger-only line.
    const cancelled = yield* cancel
    if (cancelled._tag === 'Running') return yield* Effect.fail(runningItsGate(bookmark))

    return yield* entriesNow(deps)
  }
  if (standing?.state === 'refused') {
    if (filed) yield* editQueue(deps, { next: lines => lines.filter(line => line.bookmark !== bookmark), require: requireBookmark(bookmark) })
    yield* ledger.discard({ seq: standing.seq, branch: bookmark, by: yield* byNow }).pipe(Effect.mapError(ledgerFailure(fleet.ledger)))

    return yield* entriesNow(deps)
  }
  if (standing?.state === 'cancelled') return yield* Effect.fail(cancelledAlready(bookmark, standing.detail))
  if (standing?.state === 'running') return yield* Effect.fail(runningItsGate(bookmark))
  const cancelled = yield* cancel
  if (cancelled._tag === 'Running') return yield* Effect.fail(runningItsGate(bookmark))
  if (cancelled._tag === 'NotQueued') return yield* Effect.fail(missing(bookmark))

  return yield* entriesNow(deps)
})

/** The shared landing store beside the ledger, when the fleet setting `leases` opts in; refused otherwise. */
const httpStoreOf = Effect.fn('fleet landing store http open')(function* (leases: { readonly url: string; readonly token: string }) {
  const secrets = yield* Effect.serviceOption(Secrets)
  if (Option.isNone(secrets))
    return yield* new LandingQueueUnavailable({
      message: `the fleet’s landing store token ${leases.token} cannot be resolved: no Secrets service is loaded`,
      hint: 'Run the landing operations on a `notre serve` host, which provides Secrets at boot.',
    })
  const token = yield* secrets.value
    .resolve(leases.token)
    .pipe(Effect.mapError(error => new LandingQueueUnavailable({ message: error.message, hint: error.hint })))
  return yield* makeHttpLandingStore({ url: leases.url, token }).pipe(Effect.provide(FetchHttpClient.layer))
})

const storeOf = Effect.fn('fleet landing store open')(function* (deps: LandingDeps) {
  const fleet = yield* fleetOf(deps)
  if (fleet.leases === undefined)
    return yield* Effect.fail(
      new LandingQueueUnavailable({
        message: 'landing leases are off: the central consumer alone lands',
        hint: 'Set `leases: "local"` in the fleet setting once every lander runs the shared-store worker (plans/work/shared-landing-store.md).',
      }),
    )
  if (fleet.leases !== 'local') return yield* httpStoreOf(fleet.leases)
  const stored = fleet.state === 'storage' && deps.queueState !== undefined ? { ledger: yield* ledgerOf(deps), state: deps.queueState } : undefined
  return yield* makeLocalLandingStore({ directory: deps.path.dirname(fleet.ledger), stored }).pipe(
    Effect.provideService(FileSystem.FileSystem, deps.fs),
    Effect.provideService(Path.Path, deps.path),
    Effect.mapError(ledgerFailure(fleet.ledger)),
  )
})

const onStore = <A>(deps: LandingDeps, use: (store: LandingStore) => Effect.Effect<A, LandingStoreUnavailable>) =>
  Effect.flatMap(storeOf(deps), store => use(store).pipe(Effect.mapError(error => new LandingQueueBusy({ message: error.message, hint: error.hint }))))

/** Every `landq.conf` / `LANDQ_*` variable the queue config decoder reads, from this host's environment. */
const setupEnv = Effect.gen(function* () {
  const found = yield* Config.all(configEnvironmentNames.map(name => Config.String(name).pipe(Config.option)))
  const env = new Map<string, string>()
  configEnvironmentNames.forEach((name, index) => {
    const value = found[index]
    if (value !== undefined && Option.isSome(value)) env.set(name, value.value)
  })

  return env
}).pipe(Effect.orElseSucceed(() => new Map<string, string>()))

interface HistoryAnswer {
  readonly rows: ReadonlyArray<LandingHistoryRow>
  readonly total: number
  readonly landed: ReadonlyArray<string>
}

const versionOf = (info: FileSystem.File.Info): string =>
  `${String(
    Option.getOrElse(
      Option.map(info.mtime, date => date.getTime()),
      () => 0,
    ),
  )}:${String(info.size)}:${String(Option.getOrElse(info.ino, () => 0n))}`

/** The ledger file parsed as it stands: the source of truth, and the answer when the mirror cannot give one. */
const ledgerFromFile = Effect.fn('fleet ledger read')(function* (deps: LandingDeps) {
  const fleet = yield* fleetOf(deps)
  const version = yield* deps.fs.stat(fleet.ledger).pipe(
    Effect.map(versionOf),
    Effect.orElseSucceed(() => null),
  )
  const events = LandingQueueFiles.parseLedger(yield* readFile(deps, fleet.ledger, 'ledger'))

  return { version, events }
})

/** Seconds a refused line asks for attention when `refusedStaysFor` is unset: one day. */
const refusedStaysForDefault = 86_400

interface RefusalReading {
  /** Why each refusal still asks for attention, or why it stopped, keyed by bookmark (`landing-refusals.ts`). */
  readonly attention: ReadonlyMap<string, LandingAttention>
  /** The refused lines main@origin already holds under other commits, the answer `landing.history` gives beside its rows. */
  readonly landed: ReadonlyArray<string>
}

/**
 * The refusal rule's answer for one ledger, cached until the ledger moves: the two facts only git can give (main already
 * holds the line, origin lost its branch) cost one run over every refused line, and the panel redraws every few seconds,
 * so a redraw pays no spawn at all. A ledger that cannot be stat'ed (a null version) is read again, never cached.
 */
const makeRefusalReading = (deps: LandingDeps) => {
  let current: { readonly version: string; readonly bookmarks: string; readonly landed: ReadonlySet<string>; readonly gone: ReadonlySet<string> } | undefined

  /** Both git answers for every refused line at once: one run each, never one per row. */
  const factsOf = Effect.fn('fleet refusal facts')(function* (input: {
    readonly version: string | null
    readonly bookmarks: ReadonlyArray<string>
    readonly repo: string | undefined
  }) {
    if (input.repo === undefined || input.bookmarks.length === 0) return { landed: new Set<string>(), gone: new Set<string>() }
    const key = input.bookmarks.join('\t')
    if (input.version !== null && current !== undefined && current.version === input.version && current.bookmarks === key)
      return { landed: current.landed, gone: current.gone }
    const [landed, gone] = yield* Effect.all(
      [
        landedElsewhere({ spawner: deps.spawner, repo: input.repo, bookmarks: input.bookmarks }),
        Refusals.branchesGone({ spawner: deps.spawner, repo: input.repo, bookmarks: input.bookmarks }),
      ],
      { concurrency: 2 },
    )
    if (input.version !== null) current = { version: input.version, bookmarks: key, landed, gone }

    return { landed, gone }
  })

  return Effect.fn('fleet refusal reading')(function* (input: { readonly events: ReadonlyArray<FleetEvent>; readonly version: string | null }) {
    const fleet = yield* fleetOf(deps)
    const bookmarks = Refusals.refusalBookmarks(input.events)
    const facts = yield* factsOf({ version: input.version, bookmarks, repo: fleet.repo })
    const attention = Refusals.refusalAttention({
      events: input.events,
      landed: facts.landed,
      gone: facts.gone,
      now: yield* Clock.currentTimeMillis,
      staysFor: fleet.refusedStaysFor ?? refusedStaysForDefault,
    })

    return { attention, landed: [...facts.landed] } satisfies RefusalReading
  })
}

/**
 * One reading per deps generation: `landing.queue` and `landing.history` answer from the same cache, and a reloaded
 * copy of the plugin (`notre serve`) reaches the one the boot copy made, so a redraw never spawns git twice.
 */
const refusalReadings = processState({
  key: '@notrecode/integration-queue/landing#refusalReadings',
  make: () => new WeakMap<LandingDeps, ReturnType<typeof makeRefusalReading>>(),
})

const refusalReading = (deps: LandingDeps, input: { readonly events: ReadonlyArray<FleetEvent>; readonly version: string | null }) => {
  const known = refusalReadings.get(deps)
  const reader = known ?? makeRefusalReading(deps)
  if (known === undefined) refusalReadings.set(deps, reader)

  return reader(input)
}

/**
 * The ledger's events as they stand. With the mirror built (R3a) the pass imports every line the file gained before the
 * events come back, so a verdict already in the file is never missing from a read; without it the file is parsed itself.
 * `version` moves whenever the ledger did, and is null when the file cannot be stat'ed (read again, never cached).
 */
const ledgerNow = (
  deps: LandingDeps,
): Effect.Effect<{ readonly version: string | null; readonly events: ReadonlyArray<FleetEvent> }, LandingQueueUnavailable> =>
  deps.mirror === undefined
    ? ledgerFromFile(deps)
    : deps.mirror.events.pipe(
        // The file is the source of truth: a mirror whose database fails is skipped, not trusted, and said so. Only the
        // mirror's failure falls back; a defect or an interruption still ends the read.
        Effect.catchTag('LandingQueueUnavailable', error =>
          Effect.as(Effect.logWarning(`integration queue: the ledger mirror failed, reading the ledger file instead: ${error.message}`), undefined),
        ),
        // A ledger the import could not read (missing, unreadable or empty) answers as the file does: a refusal naming
        // the file, or no events, never the rows of a file that is gone.
        Effect.flatMap(reads =>
          reads === undefined || reads.report.reason !== null ? ledgerFromFile(deps) : Effect.succeed({ version: reads.version, events: reads.events }),
        ),
      )

/**
 * Every `landing` trigger polls `landing.history` for its own bookmark, so dozens of them read, parsed and ran git over
 * the same unchanged ledger every few seconds, blocking the event loop the other reads wait on. One parse and one answer
 * per ledger version (mtime, size, inode, or the mirror's own) serve them all; the next append is a new version.
 */
const makeHistoryReader = (deps: LandingDeps) => {
  let current: { readonly version: string; readonly events: ReadonlyArray<FleetEvent>; readonly answers: Map<string, HistoryAnswer> } | undefined

  return (input: { readonly limit?: number | undefined; readonly bookmark?: string | undefined }) =>
    Effect.gen(function* () {
      const fleet = yield* fleetOf(deps)
      const reads = yield* ledgerNow(deps)
      if (reads.version === null) {
        current = undefined

        return yield* historyAnswer({ deps, fleet, events: reads.events, version: reads.version, input })
      }
      if (current?.version !== reads.version) current = { version: reads.version, events: reads.events, answers: new Map() }
      // oxlint-disable-next-line antislop/no-passthrough-variable -- snapshot: a concurrent read may swap `current` for a newer version while this answer is computed
      const cache = current
      const key = `${String(input.limit ?? 20)}\t${input.bookmark ?? ''}`
      const known = cache.answers.get(key)
      if (known !== undefined) return known
      const answer = yield* historyAnswer({ deps, fleet, events: cache.events, version: cache.version, input })
      cache.answers.set(key, answer)

      return answer
    })
}

const historyAnswer = Effect.fn(function* (options: {
  readonly deps: LandingDeps
  readonly fleet: LandingFleet
  readonly events: ReadonlyArray<FleetEvent>
  readonly version: string | null
  readonly input: { readonly limit?: number | undefined; readonly bookmark?: string | undefined }
}) {
  const page = LandingQueueFiles.historyRows({ events: options.events, limit: options.input.limit ?? 20, bookmark: options.input.bookmark })
  const reading = yield* refusalReading(options.deps, { events: options.events, version: options.version })
  const rows = page.rows.map(row => ({ ...row, attention: reading.attention.get(row.bookmark) ?? null }))
  const answer: HistoryAnswer = { rows, total: page.total, landed: reading.landed }

  return answer
})

const statsLimitDefault = 120

export const queueConfigOf = Effect.fn('fleet queue config')(function* (deps: LandingDeps) {
  const fleet = yield* fleetOf(deps)
  const env = yield* setupEnv
  const conf = yield* findConf({
    fs: deps.fs,
    path: deps.path,
    cwd: deps.path.resolve('.'),
    env: name => env.get(name),
    beside: [deps.path.dirname(fleet.ledger), deps.path.dirname(fleet.queue)],
  })
  if (conf === undefined)
    return yield* Effect.fail(
      new LandingQueueUnavailable({
        message: 'the fleet landing queue config (landq.conf) was not found',
        hint: 'Write landq.conf with node tooling/land-queue/setup-lander.ts --queue --host <name>,config=…,cmd=…, or point LANDQ_CONFIG at it.',
      }),
    )
  const text = yield* deps.fs.readFileString(conf).pipe(
    Effect.mapError(
      () =>
        new LandingQueueUnavailable({
          message: `the fleet landing queue config ${conf} could not be read`,
          hint: 'Check that this host can read it, or point LANDQ_CONFIG at the landq.conf to read.',
        }),
    ),
  )
  const decoded = QueueConfigRules.decode(conf, text, name => Option.fromNullishOr(env.get(name)))
  if (QueueConfigRules.problem(decoded))
    return yield* Effect.fail(
      new LandingQueueUnavailable({
        message: decoded.message,
        hint: 'Write landq.conf with node tooling/land-queue/setup-lander.ts --queue, or point LANDQ_CONFIG at a usable one.',
      }),
    )

  return { fleet, config: decoded }
})

interface RunningLander {
  readonly seq: number
  readonly bookmark: string
  readonly lane: number | null
  readonly since: string
  readonly detail: string
}

/** Each lander whose line's last ledger event is `running`, with the seq, bookmark and lane it holds. */
const runningLanders = (events: ReadonlyArray<FleetEvent>): ReadonlyMap<string, RunningLander> => {
  const latestBySeq = new Map<number, FleetEvent>()
  for (const event of events) if (event.n !== null) latestBySeq.set(event.n, event)
  const running = new Map<string, RunningLander>()
  for (const event of latestBySeq.values()) {
    if (event.state !== 'running' || event.n === null) continue
    const lander = /batch of \d+ on ([A-Za-z0-9._-]+)/u.exec(event.detail)?.[1]
    if (lander === undefined) continue
    const lane = /\(lane (\d+)\)/u.exec(event.detail)?.[1]
    running.set(lander, {
      seq: event.n,
      bookmark: event.bookmark,
      lane: lane === undefined ? null : Number.parseInt(lane, 10),
      since: event.at,
      detail: event.detail,
    })
  }

  return running
}

const landersNow = Effect.fn('fleet landers read')(function* (deps: LandingDeps) {
  const { fleet, config } = yield* queueConfigOf(deps)
  const ledger = yield* readFile(deps, fleet.ledger, 'ledger')
  const running = runningLanders(LandingQueueFiles.parseLedger(ledger))

  return config.landers.map((name): LandingLander => {
    const host = config.hosts.get(name) ?? { name, ssh: name, config: '', command: '' }
    const busy = running.get(name)
    return {
      name,
      ssh: host.ssh,
      config: host.config,
      command: host.command,
      never: config.never.includes(name),
      state: busy === undefined ? 'idle' : 'running',
      seq: busy?.seq ?? null,
      bookmark: busy?.bookmark ?? null,
      lane: busy?.lane ?? null,
      since: busy?.since ?? null,
      detail: busy?.detail ?? null,
    }
  })
})

const gateTextOf = (seconds: number | null) => {
  if (seconds === null) return null
  const total = Math.round(seconds)
  if (total < 60) return `${String(total)}s`

  return `${String(Math.floor(total / 60))}m${String(total % 60).padStart(2, '0')}s`
}

const medianOf = (values: ReadonlyArray<number>): number | null => {
  if (values.length === 0) return null
  const sorted = values.toSorted((left, right) => left - right)
  const middle = Math.floor(sorted.length / 2)
  if (sorted.length % 2 === 1) return sorted[middle] ?? null

  return ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2
}

const statsNow = Effect.fn('fleet stats read')(function* (deps: LandingDeps, input: { readonly limit?: number | undefined }) {
  const fleet = yield* fleetOf(deps)
  const ledger = yield* readFile(deps, fleet.ledger, 'ledger')
  const rows = LandingQueueFiles.historyRows({ events: LandingQueueFiles.parseLedger(ledger), limit: input.limit ?? statsLimitDefault }).rows
  const counts = { pushed: 0, refused: 0, hostFailed: 0, cancelled: 0 }
  for (const row of rows) {
    if (row.verdict === 'pushed') counts.pushed += 1
    else if (row.verdict === 'refused') counts.refused += 1
    else if (row.verdict === 'host-failed') counts.hostFailed += 1
    else counts.cancelled += 1
  }
  const gates = rows.flatMap(row => (row.gateSeconds === null ? [] : [row.gateSeconds]))
  const median = medianOf(gates)
  const answer: LandingStats = { total: rows.length, ...counts, medianGateSeconds: median, medianGateText: gateTextOf(median) }

  return answer
})

export const waitNow = Effect.fn('fleet wait read')(function* (
  deps: LandingDeps,
  input: { readonly seq?: number | undefined; readonly bookmark?: string | undefined },
) {
  // A verdict needs a configured queue either way: the mirror is only built when `fleet` is set.
  yield* fleetOf(deps)
  const events = (yield* ledgerNow(deps)).events
  const history = LandingQueueFiles.historyRows({ events, limit: Number.MAX_SAFE_INTEGER })
  const verdictOf = (event: FleetEvent | undefined): LandingHistoryRow | null => {
    if (event === undefined) return null
    if (event.state !== 'pushed' && event.state !== 'refused' && event.state !== 'host-failed' && event.state !== 'cancelled') return null
    return (
      history.rows.find(row => row.bookmark === event.bookmark && row.n === event.n && row.verdict === event.state) ??
      history.rows.find(row => row.bookmark === event.bookmark && row.at === event.at && row.verdict === event.state) ??
      null
    )
  }
  const answer = (line: {
    readonly seq: number | null
    readonly bookmark: string | null
    readonly known: boolean
    readonly event: FleetEvent | undefined
  }): LandingWait => {
    const verdict = verdictOf(line.event)
    const status = verdict === null ? 'pending' : verdict.verdict
    const exitCode = status === 'pushed' ? 0 : status === 'refused' ? 1 : 2

    return { status, exitCode, known: line.known, seq: line.seq, bookmark: line.bookmark, verdict }
  }
  if (input.seq !== undefined) {
    const last = events.filter(event => event.n === input.seq).at(-1)
    if (last === undefined) return answer({ seq: input.seq, bookmark: null, known: false, event: undefined })
    return answer({ seq: input.seq, bookmark: last.bookmark, known: true, event: last })
  }
  const bookmark = input.bookmark ?? ''
  const last = events.filter(event => event.bookmark === bookmark).at(-1)
  if (last === undefined) return answer({ seq: null, bookmark, known: false, event: undefined })

  return answer({ seq: last.n, bookmark, known: true, event: last })
})

/** `landq.sh refused`: the bookmarks whose latest verdict left a refusal note, and where each note is. */
const refusedNow = Effect.fn('fleet refused notes')(function* (deps: LandingDeps) {
  const { config } = yield* queueConfigOf(deps)
  const notes = yield* makeRefusedNotes({ directory: config.directory, state: config.state }).pipe(
    Effect.provideService(FileSystem.FileSystem, deps.fs),
    Effect.provideService(Path.Path, deps.path),
  )

  return (yield* notes.list).map(bookmark => ({ bookmark, note: RefusedNote.file({ path: deps.path, directory: config.directory, branch: bookmark }) }))
})

/** `landq.sh unlock`: the consumer lock goes only when its owner is gone; a live one is named and kept. */
const unlockNow = Effect.fn('fleet consumer unlock')(function* (deps: LandingDeps) {
  const { config } = yield* queueConfigOf(deps)
  const provide = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner>) =>
    effect.pipe(
      Effect.provideService(FileSystem.FileSystem, deps.fs),
      Effect.provideService(Path.Path, deps.path),
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, deps.spawner),
    )
  const status = yield* provide(Effect.flatMap(output('hostname', ['-s']), hostname => ConsumerLockStatus.of(config, hostname)))

  return yield* provide(status.unlock())
})

export const landingContributions = (deps: LandingDeps): ReadonlyArray<Contribution> => {
  const readHistory = makeHistoryReader(deps)

  return [
    contribute(landingQueue).impl({ name: 'fleet-files', run: () => entriesNow(deps) }),
    contribute(landingHistory).impl({ name: 'fleet-ledger', run: input => readHistory(input) }),
    contribute(landingEntry).impl({
      name: 'fleet-ledger',
      run: input =>
        Effect.gen(function* () {
          const fleet = yield* fleetOf(deps)
          const ledger = yield* readFile(deps, fleet.ledger, 'ledger')

          return LandingQueueFiles.entryOf({ ledger, n: input.n })
        }),
    }),
    contribute(landingReorder).impl({ name: 'file-or-ledger', run: input => reorderLine(deps, input) }),
    contribute(landingDrop).impl({ name: 'file-or-ledger', run: input => dropLine(deps, input.bookmark) }),
    contribute(landingRequeue).impl({ name: 'ledger', run: input => requeueLine(deps, input.bookmark) }),
    contribute(landingClaim).impl({ name: 'leases', run: input => onStore(deps, store => store.claim(input)) }),
    contribute(landingRenew).impl({ name: 'leases', run: input => onStore(deps, store => store.renew(input)) }),
    contribute(landingPushTurn).impl({ name: 'leases', run: input => onStore(deps, store => store.pushTurn(input)) }),
    contribute(landingSettle).impl({ name: 'leases', run: input => onStore(deps, store => store.settle(input)) }),
    contribute(landingFleetSetup).impl({
      name: 'detect',
      run: () =>
        setupEnv.pipe(Effect.flatMap(env => detectFleetSetup({ fs: deps.fs, path: deps.path, cwd: deps.path.resolve('.'), env: name => env.get(name) }))),
    }),
    contribute(landingLog).impl({
      name: 'fleet-log',
      run: input =>
        Effect.gen(function* () {
          const fleet = yield* fleetOf(deps)

          return yield* readFleetLog({ fs: deps.fs, path: deps.path, fleet, bookmark: input.bookmark, gate: input.gate })
        }),
    }),
    contribute(landingLanders).impl({ name: 'fleet-config', run: () => landersNow(deps) }),
    contribute(landingStats).impl({ name: 'fleet-ledger', run: input => statsNow(deps, input) }),
    contribute(landingWait).impl({ name: 'fleet-ledger', run: input => waitNow(deps, input) }),
    contribute(landingRefused).impl({ name: 'fleet-notes', run: () => refusedNow(deps) }),
    contribute(landingUnlock).impl({ name: 'fleet-lock', run: () => unlockNow(deps) }),
  ]
}
