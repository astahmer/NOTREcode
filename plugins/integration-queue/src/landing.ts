/* oxlint-disable antislop/no-export-bag -- one landing seam: the queue operations, its readers and the thread hand-over share these entry points. */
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
  type LandingMain,
  type LandingPlace,
  LandingNotFound,
  type LandingRepository,
  type LandingStats,
  type LandingWait,
  landingDrop,
  landingEntry,
  landingFleetSetup,
  landingHistory,
  landingInstallScripts,
  landingLanders,
  landingLog,
  landingMain,
  landingPlace,
  landingQueue,
  landingRefused,
  landingReorder,
  landingRequeue,
  landingScripts,
  landingStats,
  landingUnlock,
  landingWait,
  landingClaim,
  landingPushTurn,
  landingRenew,
  landingSettle,
  LandingPullRequestRefused,
  LandingQueueBusy,
  LandingQueueUnavailable,
  LandingWriteFailed,
  landingClosePullRequest,
} from './contracts.ts'
import { BaseStatusRules, makeBaseStatusStore } from './base-status.ts'
import { configEnvironmentNames, type QueueConfig, QueueConfigRules } from './landing-config.ts'
import { type FleetEvent, LandingQueueFiles } from './landing-fleet.ts'
import type { LedgerMirror } from './landing-ledger-mirror.ts'
import type { QueueState } from './landing-queue-state.ts'
import { makeStoredLandingLedger } from './landing-ledger-stored.ts'
import { ConsumerLockStatus, output, unpushedBranches } from './landing-host-steps.ts'
import { type SharedLedger, SharedMarkers } from './landing-ledger-shared.ts'
import { type HostLedger, LedgerFormat, type LedgerRow, makeLandingLedger } from './landing-ledger.ts'
import { readFleetLog } from './landing-log.ts'
import { installScripts, readScripts } from './landing-scripts-read.ts'
import { detectFleetSetup, findConf, findConfBeside } from './landing-setup.ts'
import { openSharedLedger, openSharedStore } from './landing-shared-queue.ts'
import type { LandingStore, LandingStoreUnavailable } from './landing-store.ts'
import { makeHttpLandingStore } from './landing-store-http.ts'
import { makeLocalLandingStore } from './landing-store-local.ts'
import { makePlaceReader } from './change-place.ts'
import { makeRefusalFacts, type RefusalFacts } from './landed-elsewhere.ts'
import { Refusals } from './landing-refusals.ts'
import { run } from './checkout-git.ts'
import { gitDirOf, requireMergeable } from './mergeability.ts'
import { checkGitPullRequests, gitDirAt } from './pull-request-check.ts'
import { closePullRequest } from './landing-close.ts'
import { type DropNote, OpenLinesRules, readOpenLines } from './open-lines.ts'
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
  /** E-mail addresses whose commits are the queue's own, beside the checkout's own address. */
  readonly ownAuthors?: ReadonlyArray<string> | undefined
  /** The remote the queue fetches from and pushes to; `origin` when unset. */
  readonly remote?: string | undefined
  readonly spawner: Context.Service.Shape<typeof ChildProcessSpawner.ChildProcessSpawner>
  /**
   * R3a: the ledger mirrored into plugin storage, built only when `fleet` is set. Every reader answers from it, so an
   * unchanged ledger is parsed once for all of them and a verdict already in the file is never missing from a reply.
   */
  readonly mirror?: LedgerMirror | undefined
  /** R3b-3: the lanes and the local lease book in plugin storage, built only with `fleet.state: storage`. */
  readonly queueState?: QueueState | undefined
  /** This queue's name in `integration-queue.queues`; absent for the fleet's own. */
  readonly name?: string | undefined
  /** The queues of other repositories by name, one object per queue for the plugin's life (`refusalReadings` keys on it). */
  readonly queues?: ReadonlyMap<string, LandingDeps> | undefined
}

type Line = { readonly id: string; readonly bookmark: string }

const lockName = '.qadd.lock'
const tmpSuffix = '.tmp-notrecode'
const retries = 10

const setFleetCommand = `notre config set integration-queue.fleet '{"queue":"/path/to/land-queue.txt","ledger":"/path/to/ledger.tsv"}'`
const unsetHint = `Set both paths in the Fleet landing queue panel, or run \`${setFleetCommand}\`.`

const setQueuesCommand = (name: string) =>
  `notre config set integration-queue.queues '{"${name}":{"ledger":"/path/to/landq/ledger.tsv","repo":"/path/to/checkout"}}'`

/** The queues of other repositories (`integration-queue.queues`), beside the fleet's own. */
export class NamedQueues {
  /**
   * Each on its own files: its ledger stays a file, its lines live in that ledger alone, and its `landq.conf` is the one
   * kept beside it.
   */
  static of(
    services: Pick<LandingDeps, 'fs' | 'path' | 'spawner' | 'ownAuthors' | 'remote'>,
    repositories: Readonly<Record<string, LandingRepository>> | undefined,
  ): ReadonlyMap<string, LandingDeps> {
    return new Map(
      Object.entries(repositories ?? {}).map(([name, repository]): readonly [string, LandingDeps] => [
        name,
        { ...services, name, fleet: { ...repository, queue: services.path.join(services.path.dirname(repository.ledger), 'land-queue.txt') } },
      ]),
    )
  }

  /** The queue an input names, or the fleet's own when it names none. */
  static find(deps: LandingDeps, name: string | undefined): Effect.Effect<LandingDeps, LandingQueueUnavailable> {
    if (name === undefined) return Effect.succeed(deps)
    const found = deps.queues?.get(name)
    if (found !== undefined) return Effect.succeed(found)
    const known = [...(deps.queues?.keys() ?? [])]

    return Effect.fail(
      new LandingQueueUnavailable({
        message: `no landing queue is named ${name}`,
        hint:
          known.length === 0
            ? `Leave the queue out for the fleet’s own, or add this one: \`${setQueuesCommand(name)}\`.`
            : `Known: ${known.join(', ')}. Leave the queue out for the fleet’s own, or add ${name} beside them in \`integration-queue.queues\`.`,
      }),
    )
  }
}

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
          hint:
            deps.name === undefined
              ? `Check that this machine can read ${file}, or set both fleet paths together: \`${setFleetCommand}\`.`
              : `The file appears with the first line queued (\`landq.sh enqueue <branch>\`, or land a thread of that repository). If it lives elsewhere, correct \`ledger\` under \`integration-queue.queues.${deps.name}\`.`,
        }),
    ),
  )

/** `land-queue.txt` as text. Only the fleet's own queue has one: another repository's lines are all in its ledger. */
const queueText = (deps: LandingDeps, fleet: LandingFleet) => (deps.name === undefined ? readFile(deps, fleet.queue, 'queue') : Effect.succeed(''))

/** The queue as it now stands: what every read and every write answers, so a caller sees the file it just changed. */
const entriesNow = Effect.fn('fleet queue read')(function* (deps: LandingDeps) {
  const fleet = yield* fleetOf(deps)
  const [queue, { events, version }] = yield* Effect.all([queueText(deps, fleet), ledgerNow(deps)], { concurrency: 2 })
  const reading = yield* refusalReader(deps).read({ events, version })

  return LandingQueueFiles.queueEntries({ queue, events }).map(entry => ({ ...entry, attention: reading.attention.get(entry.bookmark) ?? null }))
})

/**
 * The queue with the stopped lines whose work main does not have, as the consumer last compared them. The reasons written
 * since then are ledger notes: they are read once per ledger version, and not at all while no line is open.
 */
const makeQueueReader = (deps: LandingDeps) => {
  let current: { readonly version: string; readonly drops: ReadonlyArray<DropNote> } | undefined

  return Effect.fn('fleet queue and open lines read')(function* () {
    const fleet = yield* fleetOf(deps)
    const [entries, found] = yield* Effect.all([entriesNow(deps), onFiles(deps, readOpenLines(deps.path.dirname(fleet.ledger)))], { concurrency: 2 })
    if (Option.isNone(found) || found.value.lines.length === 0) return { entries, open: [] }
    const { version } = yield* ledgerNow(deps)
    const kept = version !== null && current?.version === version ? current.drops : undefined
    const drops = kept ?? OpenLinesRules.drops(LandingQueueFiles.notes(yield* deps.fs.readFileString(fleet.ledger).pipe(Effect.orElseSucceed(() => ''))))
    if (version !== null) current = { version, drops }

    return { entries, open: OpenLinesRules.standing(found.value.lines, drops) }
  })
}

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
    hint: 'Check that this machine can write the queue’s folder, then retry; nothing was changed.',
  })

const missing = (want: string, queue?: string) =>
  new LandingNotFound({
    bookmark: want,
    message: queue === undefined ? `${want} is not in the fleet landing queue` : `${want} is not in the landing queue ${queue}`,
    hint:
      queue === undefined
        ? 'Run `notre landing queue` to see the lines it holds; enqueue a thread with `notre landing enqueue --thread <thread>`, or a revision with `notre landing enqueue <id12> <bookmark>`.'
        : `Run \`notre landing queue --queue ${queue}\` to see the lines it holds.`,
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

/** This queue on the shared store: its landq.conf, once `landq.sh share` put its ledger there. None while it keeps its own. */
const sharedConfigOf = Effect.fnUntraced(function* (deps: LandingDeps) {
  const fleet = yield* fleetOf(deps)
  const directory = deps.path.dirname(fleet.ledger)
  const marker = yield* onFiles(deps, SharedMarkers.read(directory))
  if (Option.isNone(marker)) return Option.none<QueueConfig>()

  return Option.some<QueueConfig>({ ...(yield* queueConfigOf(deps)).config, directory })
})

const onFiles = <A, E>(deps: LandingDeps, effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>) =>
  effect.pipe(Effect.provideService(FileSystem.FileSystem, deps.fs), Effect.provideService(Path.Path, deps.path))

/** The shared ledger the server's consumer gates from, with its leases. */
export const sharedLedgerOf = Effect.fn('fleet shared ledger open')(function* (deps: LandingDeps) {
  const config = yield* sharedConfigOf(deps)

  return Option.isNone(config) ? Option.none<SharedLedger>() : yield* onFiles(deps, openSharedLedger(config.value))
})

/** The ledger the consumer drains: the shared store's once this queue is on it, else the configured `ledger.tsv`, written as `landq.sh` writes it. */
export const ledgerOf = Effect.fn('fleet ledger open')(function* (
  deps: LandingDeps,
): Effect.fn.Return<HostLedger, LandingQueueUnavailable | LandingWriteFailed> {
  const shared = yield* sharedLedgerOf(deps)
  // The table follows the file, and the file follows the store: `landing.history` reads the same rows either way.
  if (Option.isSome(shared)) return shared.value
  const fleet = yield* fleetOf(deps)
  if (fleet.state === 'storage') {
    if (deps.mirror === undefined)
      return yield* new LandingQueueUnavailable({
        message: 'the fleet ledger is set to plugin storage, and this process has none',
        hint: 'Run the landing operations on a `notre serve` machine, or set `integration-queue.fleet.state` back to `files`.',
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
    hint: 'Check that this machine can write the ledger’s folder, then retry; nothing was changed.',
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
  const base = yield* baseOf(deps)
  yield* requireMergeable({ spawner: deps.spawner, repo: fleet.repo, id: input.id, base })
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
  yield* requireGitPullRequests({
    spawner: deps.spawner,
    repo: fleet.repo,
    base,
    target: input.id,
    ownAuthors: deps.ownAuthors,
    remote: deps.remote,
  })
  // The preflight stamp is this repository's own check; another one is gated by the checks its lander names.
  if (deps.name === undefined)
    yield* preflightIntake({
      fs: deps.fs,
      path: deps.path,
      spawner: deps.spawner,
      repo: fleet.repo,
      queue: fleet.queue,
      id: input.id,
      bookmark: input.bookmark,
    })
  const ledger = yield* ledgerOf(deps)
  const thread = (yield* CurrentInvocation).scope.thread
  const work = yield* workOf(deps, { repo: fleet.repo, directory: deps.path.dirname(fleet.ledger), id: input.id, bookmark: input.bookmark, thread })
  yield* ledger.enqueue(input.bookmark, thread === undefined ? 'notrecode' : `thread-${thread}`).pipe(Effect.mapError(ledgerFailure(fleet.ledger)))
  if (thread !== undefined) yield* ownPushedLine(deps, { repo: fleet.repo, bookmark: input.bookmark, thread })

  const entries = yield* entriesNow(deps)

  return {
    integration: null,
    entry: entries.findLast(entry => entry.bookmark === input.bookmark) ?? null,
    queueLength: entries.length,
    workItems: work.workItems,
    warning: work.warning,
  }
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

/** WH25: what the lander stamps on this line (`WorkStamp.intake`), from the descriptions of the commits its base branch lacks. */
const workOf = Effect.fn('fleet queue work stamp')(function* (
  deps: LandingDeps,
  input: { readonly repo: string; readonly directory: string; readonly id: string; readonly bookmark: string; readonly thread: string | undefined },
) {
  const gitDir = yield* gitDirOf({ spawner: deps.spawner, repo: input.repo })
  const log = yield* run({
    spawner: deps.spawner,
    command: 'git',
    args: ['--git-dir', gitDir, 'log', '--format=%B%x00', `refs/remotes/origin/${yield* baseOf(deps)}..${input.id}`],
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

/**
 * The pull request and author checks of one revision or branch: read the commits in the queue repository's git store,
 * refuse before anything is written, and never turn an unreadable or cut log into an empty list.
 */
const requireGitPullRequests = Effect.fn('fleet queue pull requests')(function* (input: {
  readonly spawner: Context.Service.Shape<typeof ChildProcessSpawner.ChildProcessSpawner>
  readonly repo: string
  readonly base: string
  readonly target: string
  readonly ownAuthors?: ReadonlyArray<string> | undefined
  readonly remote?: string | undefined
  readonly fetchBase?: boolean | undefined
  readonly skipIfAncestor?: boolean | undefined
}) {
  const gitDir = yield* gitDirAt({ spawner: input.spawner, repo: input.repo })
  if (Option.isNone(gitDir))
    return yield* Effect.fail(
      new LandingPullRequestRefused({
        message: `The commits of ${input.target} could not be read, so nothing of it lands: ${input.repo} has no git store this host can read.`,
        hint: `Check that git answers in ${input.repo}, then enqueue again.`,
      }),
    )
  const refused = yield* checkGitPullRequests({
    spawner: input.spawner,
    gitDir: gitDir.value,
    repo: input.repo,
    base: input.base,
    target: input.target,
    ownAuthors: input.ownAuthors,
    remote: input.remote,
    fetchBase: input.fetchBase,
    skipIfAncestor: input.skipIfAncestor,
  })
  if (Option.isSome(refused)) return yield* Effect.fail(new LandingPullRequestRefused({ message: refused.value.message, hint: refused.value.hint }))
})

/** Queues the line again under the owner who queued it last, so the thread that owns it stays its owner. */
const requeueLine = Effect.fn('fleet queue requeue')(function* (deps: LandingDeps, bookmark: string) {
  const fleet = yield* fleetOf(deps)
  const ledger = yield* ledgerOf(deps)
  const { events } = yield* ledgerNow(deps)
  const owner = events.findLast(event => event.bookmark === bookmark && event.state === 'queued' && event.detail.startsWith('by='))
  if (owner === undefined)
    return yield* Effect.fail(
      new LandingNotFound({
        bookmark,
        message: `${bookmark} was never queued in the fleet ledger`,
        hint: 'Queue a new branch with `landq.sh enqueue <branch> --by <thread>`; requeue only takes a line the ledger already knows.',
      }),
    )
  // Requeue only writes the ledger: a host that can read the checkout and its base refuses a foreign commit here already,
  // and any other leaves it to the push, which reads the same rules before it publishes anything.
  const base = yield* baseOf(deps).pipe(Effect.option)
  const gitDir = fleet.repo === undefined ? Option.none() : yield* gitDirAt({ spawner: deps.spawner, repo: fleet.repo })
  if (fleet.repo !== undefined && Option.isSome(base) && Option.isSome(gitDir))
    yield* requireGitPullRequests({
      spawner: deps.spawner,
      repo: fleet.repo,
      base: base.value,
      target: `refs/remotes/${deps.remote ?? 'origin'}/${bookmark}`,
      ownAuthors: deps.ownAuthors,
      remote: deps.remote,
    })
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
  const filed = LandingQueueFiles.parseQueue(yield* queueText(deps, fleet))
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
    if (now === undefined || now.state !== 'running') return yield* Effect.fail(missing(input.bookmark, deps.name))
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
  if (at < 0) return yield* Effect.fail(missing(input.before ?? '', deps.name))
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
 * A line whose last record is `cancelled` is not queued any more: the answer says how
 * to bring it back rather than repeating "not in the queue" about a line the ledger still holds in full.
 */
const cancelledAlready = (bookmark: string) =>
  new LandingNotFound({
    bookmark,
    message: `${bookmark} already left the queue`,
    hint: 'Its verdicts stay in the history; queue it again with `landing.requeue` (or `notre landing requeue --bookmark <branch>`) when you want it to land, or give its work up with a `reason`.',
  })

const withoutReason = (bookmark: string) =>
  new LandingNotFound({
    bookmark,
    message: `${bookmark} already stopped, so there is nothing to take out of the queue: a drop gives its work up, and needs a \`reason\``,
    hint: 'Say why the work is given up in `reason`, or queue it again with `landing.requeue`. Until then it stays listed under `open` in `landing.queue`.',
  })

const commitOfStopped = (bookmark: string) =>
  new LandingNotFound({
    bookmark,
    message: `one commit of ${bookmark} can be closed only once the line stopped, and with a \`reason\``,
    hint: 'Read `landing.queue`: its `open` list names each stopped line and the commits main does not have.',
  })

/**
 * Drops a file line under the queue lock; a line only the ledger holds is cancelled there (`landq.sh cancel`), and one whose
 * gate runs is withdrawn: no later gate takes the line, and a green one lands it only when `withdraw` says `replaced`;
 * otherwise a gate with no other line in it is stopped. A line its gate stopped (refused, or a machine that failed) is only
 * given up, so it needs the reason: one `cancelled` record naming who is appended and nothing is deleted. Its verdicts stay
 * in the history, `landing.requeue` queues the line again and the branch is left alone. The state stays one every reader
 * of the ledger already knows (`landq.sh` reads `cancelled` as it reads `cancel`'s).
 */
const dropLine = Effect.fn('fleet queue drop')(function* (deps: LandingDeps, { bookmark, withdraw, reason, commit }: typeof landingDrop.input.Type) {
  const fleet = yield* fleetOf(deps)
  const filed = LandingQueueFiles.parseQueue(yield* queueText(deps, fleet)).some(line => line.bookmark === bookmark)
  const ledger = yield* ledgerOf(deps)
  const cancel = ledger.cancel(bookmark, yield* byNow, withdraw).pipe(Effect.mapError(ledgerFailure(fleet.ledger)))
  const standing = (yield* ledger.latest.pipe(Effect.mapError(ledgerFailure(fleet.ledger)))).toReversed().find(row => row.branch === bookmark)
  /** The reason closes the line's work for good; one that already stopped needs nothing else. */
  const kept = reason === undefined ? Option.none() : yield* onFiles(deps, readOpenLines(deps.path.dirname(fleet.ledger)))
  /** The bookmark's earlier stopped lines main still lacks: a branch queued twice has one sequence for each. */
  const earlier = Option.match(kept, { onNone: () => [], onSome: file => file.lines.filter(line => line.bookmark === bookmark) })
  const close = (seq: number | null, only?: string) =>
    reason === undefined
      ? Effect.void
      : Effect.flatMap(byNow, by =>
          Effect.forEach(
            new Set([
              ...(seq === null ? [] : [seq]),
              ...earlier.filter(line => only === undefined || line.commits.some(each => each.sha.startsWith(only))).map(line => line.seq),
            ]),
            each => ledger.note({ seq: each, branch: bookmark, detail: OpenLinesRules.dropped({ by, reason, commit: only }) }),
            { discard: true },
          ),
        ).pipe(Effect.mapError(ledgerFailure(fleet.ledger)))
  const stoppedSeq = standing !== undefined && OpenLinesRules.stopped(standing.state) ? standing.seq : null
  if (commit !== undefined) {
    if (reason === undefined || (stoppedSeq === null && earlier.length === 0)) return yield* Effect.fail(commitOfStopped(bookmark))
    yield* close(stoppedSeq, commit)

    return yield* entriesNow(deps)
  }
  const failed = standing?.state === 'refused' || standing?.state === 'host-failed' ? standing : undefined
  if (failed !== undefined && reason === undefined) return yield* Effect.fail(withoutReason(bookmark))
  // A file line is edited under the queue lock before anything else is read, as it always was: a lock another writer
  // holds refuses the whole drop, so a refused line takes the same lock below rather than a second path around it.
  if (filed && failed === undefined) {
    yield* editQueue(deps, { next: lines => lines.filter(line => line.bookmark !== bookmark), require: requireBookmark(bookmark) })
    // The ledger still holding the line queued would list it again as a ledger-only line.
    const ended = yield* cancel
    if (ended._tag !== 'NotQueued') yield* close(ended.row.seq)

    return yield* entriesNow(deps)
  }
  if (failed !== undefined) {
    if (filed) yield* editQueue(deps, { next: lines => lines.filter(line => line.bookmark !== bookmark), require: requireBookmark(bookmark) })
    yield* ledger.drop({ seq: failed.seq, branch: bookmark, by: yield* byNow }).pipe(Effect.mapError(ledgerFailure(fleet.ledger)))
    yield* close(failed.seq)

    return yield* entriesNow(deps)
  }
  // A line that landed since still has its earlier stopped ones closed here; a refused or failed one took the branch above.
  if (reason !== undefined && (stoppedSeq !== null || (standing?.state === 'pushed' && earlier.length > 0))) {
    yield* close(stoppedSeq)

    return yield* entriesNow(deps)
  }
  if (standing?.state === 'cancelled') return yield* Effect.fail(cancelledAlready(bookmark))
  const cancelled = yield* cancel
  if (cancelled._tag === 'NotQueued') return yield* Effect.fail(missing(bookmark, deps.name))
  yield* close(cancelled.row.seq)

  return yield* entriesNow(deps)
})

/** The shared landing store beside the ledger, when the fleet setting `leases` opts in; refused otherwise. */
const httpStoreOf = Effect.fn('fleet landing store http open')(function* (leases: { readonly url: string; readonly token: string }) {
  const secrets = yield* Effect.serviceOption(Secrets)
  if (Option.isNone(secrets))
    return yield* new LandingQueueUnavailable({
      message: `the fleet’s landing store token ${leases.token} cannot be resolved: no Secrets service is loaded`,
      hint: 'Run the landing operations on a `notre serve` machine, which provides Secrets at boot.',
    })
  const token = yield* secrets.value
    .resolve(leases.token)
    .pipe(Effect.mapError(error => new LandingQueueUnavailable({ message: error.message, hint: error.hint })))
  return yield* makeHttpLandingStore({ url: leases.url, token }).pipe(Effect.provide(FetchHttpClient.layer))
})

const storeOf = Effect.fn('fleet landing store open')(function* (
  deps: LandingDeps,
): Effect.fn.Return<LandingStore, LandingQueueUnavailable | LandingWriteFailed> {
  const fleet = yield* fleetOf(deps)
  const config = yield* sharedConfigOf(deps)
  const named = Option.flatMap(config, found => found.sharedStore)
  // One queue, one store: the one its consumers land through answers `landing.claim` too.
  if (Option.isSome(named)) return yield* onFiles(deps, openSharedStore(named.value))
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

/** An answer and what git had said when it was built. */
interface KeptAnswer {
  readonly answer: HistoryAnswer
  readonly facts: RefusalFacts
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
  /** What git had said when this was decided. */
  readonly facts: RefusalFacts
}

/**
 * The refusal rule's answer for one ledger. The two facts only git can give (main already holds the line, origin lost
 * its branch) are the last known ones: no read waits for git, and a check goes on behind it when the ledger moved.
 */
const makeRefusalReading = (deps: LandingDeps) => {
  const git = makeRefusalFacts(deps.spawner)

  const read = Effect.fn('fleet refusal reading')(function* (input: { readonly events: ReadonlyArray<FleetEvent>; readonly version: string | null }) {
    const fleet = yield* fleetOf(deps)
    const bookmarks = Refusals.refusalBookmarks(input.events)
    const facts =
      fleet.repo === undefined || bookmarks.length === 0
        ? git.known()
        : yield* git.read({ repo: fleet.repo, bookmarks, base: yield* baseOf(deps), version: input.version })
    const attention = Refusals.refusalAttention({
      events: input.events,
      landed: facts.landed,
      gone: facts.gone,
      now: yield* Clock.currentTimeMillis,
      staysFor: fleet.refusedStaysFor ?? refusedStaysForDefault,
    })

    return { attention, landed: bookmarks.filter(name => facts.landed.has(name)), facts } satisfies RefusalReading
  })

  return { read, known: git.known }
}

/**
 * One reading per deps generation: `landing.queue` and `landing.history` answer from the same facts, and a reloaded
 * copy of the plugin (`notre serve`) reaches the one the boot copy made, so a redraw never spawns git twice.
 */
const refusalReadings = processState({
  key: '@notrecode/integration-queue/landing#refusalReaders',
  make: () => new WeakMap<LandingDeps, ReturnType<typeof makeRefusalReading>>(),
})

const refusalReader = (deps: LandingDeps) => {
  const made = refusalReadings.get(deps)
  const reader = made ?? makeRefusalReading(deps)
  if (made === undefined) refusalReadings.set(deps, reader)

  return reader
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
  let current: { readonly version: string; readonly events: ReadonlyArray<FleetEvent>; readonly answers: Map<string, KeptAnswer> } | undefined

  return (input: { readonly limit?: number | undefined; readonly bookmark?: string | undefined }) =>
    Effect.gen(function* () {
      const fleet = yield* fleetOf(deps)
      const reads = yield* ledgerNow(deps)
      if (reads.version === null) {
        current = undefined

        return (yield* historyAnswer({ deps, fleet, events: reads.events, version: reads.version, input })).answer
      }
      if (current?.version !== reads.version) current = { version: reads.version, events: reads.events, answers: new Map() }
      // oxlint-disable-next-line antislop/no-passthrough-variable -- snapshot: a concurrent read may swap `current` for a newer version while this answer is computed
      const cache = current
      const key = `${String(input.limit ?? 20)}\t${input.bookmark ?? ''}`
      const known = cache.answers.get(key)
      // Built before the check behind it ended: the ledger did not move, what git says about its refusals did.
      if (known !== undefined && known.facts === refusalReader(deps).known()) return known.answer
      const made = yield* historyAnswer({ deps, fleet, events: cache.events, version: cache.version, input })
      cache.answers.set(key, made)

      return made.answer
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
  const reading = yield* refusalReader(options.deps).read({ events: options.events, version: options.version })
  const rows = page.rows.map(row => ({ ...row, attention: reading.attention.get(row.bookmark) ?? null }))
  const answer: HistoryAnswer = { rows, total: page.total, landed: reading.landed }

  return { answer, facts: reading.facts }
})

const statsLimitDefault = 120

/**
 * The branch this queue lands on, as its landq.conf names it. The fleet's own is `main` where this host has no landq.conf
 * to read; another repository's is never guessed, since its base decides what counts as landed there.
 */
export const baseOf = (deps: LandingDeps) => {
  const named = queueConfigOf(deps).pipe(Effect.map(found => found.config.base))

  return deps.name === undefined ? named.pipe(Effect.orElseSucceed(() => 'main')) : named
}

/** The landq.conf of another repository's queue, decoded without this host's `LANDQ_*`, which describe the fleet's own. */
const namedConfigOf = Effect.fn('named queue config')(function* (input: { readonly deps: LandingDeps; readonly name: string }) {
  const { deps, name } = input
  const fleet = yield* fleetOf(deps)
  const directory = deps.path.dirname(fleet.ledger)
  const conf = yield* findConfBeside({ fs: deps.fs, path: deps.path, directory })
  const setup = 'write it with `node tooling/land-queue/setup-lander.ts --queue` (tooling/land-queue/README.md, "Land another repository")'
  if (conf === undefined)
    return yield* new LandingQueueUnavailable({
      message: `the landing queue ${name} has no landq.conf in ${directory} or the folder above it`,
      hint: `Give the queue its own: ${setup}, or correct \`ledger\` under \`integration-queue.queues.${name}\`.`,
    })
  const text = yield* deps.fs
    .readFileString(conf)
    .pipe(
      Effect.mapError(
        () => new LandingQueueUnavailable({ message: `the landing queue ${name}’s ${conf} could not be read`, hint: 'Check that this machine can read it.' }),
      ),
    )
  const decoded = QueueConfigRules.decode(conf, text, () => Option.none())
  if (QueueConfigRules.problem(decoded)) return yield* new LandingQueueUnavailable({ message: decoded.message, hint: `Correct ${conf}, or ${setup}.` })
  // Its consumer drains the ledger the conf names: a line queued in another file would wait forever.
  if (deps.path.resolve(decoded.directory) !== deps.path.resolve(directory))
    return yield* new LandingQueueUnavailable({
      message: `${conf} keeps its ledger in ${decoded.directory}, and the landing queue ${name} names ${fleet.ledger}`,
      hint: `Set \`ledger\` under \`integration-queue.queues.${name}\` to ${deps.path.join(decoded.directory, 'ledger.tsv')}.`,
    })

  return { fleet, config: decoded }
})

export const queueConfigOf = Effect.fn('fleet queue config')(function* (deps: LandingDeps) {
  if (deps.name !== undefined) return yield* namedConfigOf({ deps, name: deps.name })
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
          hint: 'Check that this machine can read it, or point LANDQ_CONFIG at the landq.conf to read.',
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
  const { config } = yield* queueConfigOf(deps)
  const running = runningLanders((yield* ledgerNow(deps)).events)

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
  const { events } = yield* ledgerNow(deps)
  const rows = LandingQueueFiles.historyRows({ events, limit: input.limit ?? statsLimitDefault }).rows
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

const mainNow = Effect.fn('fleet main read')(function* (deps: LandingDeps) {
  const { config } = yield* queueConfigOf(deps)
  const sha = LandingQueueFiles.newestPushedSha((yield* ledgerNow(deps)).events)
  if (sha === null) return { sha, status: 'unknown', reds: [], checkedAt: null } satisfies LandingMain
  const store = yield* makeBaseStatusStore({ directory: config.state }).pipe(
    Effect.provideService(FileSystem.FileSystem, deps.fs),
    Effect.provideService(Path.Path, deps.path),
  )
  const record = yield* store.read(sha)
  const answer = BaseStatusRules.answer(record)

  return {
    sha,
    status: answer === 'green' || answer === 'unknown' ? answer : 'red',
    reds: Option.match(record, { onNone: () => [], onSome: found => [...found.reds, ...found.diagnostics] }),
    checkedAt: Option.getOrNull(Option.map(record, found => found.at)),
  } satisfies LandingMain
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

/** A queue line still settled by its last verdict; a refused one the file kept is waiting for its next gate. */
const settledStatus: ReadonlySet<string> = new Set(['pushed', 'cancelled'])

/** One per deps generation, shared with a reloaded copy of the plugin, so all waits on one queue ask together. */
const placeReaders = processState({
  key: '@notrecode/integration-queue/landing#placeReaders',
  make: () => new WeakMap<LandingDeps, ReturnType<typeof makePlaceReader>>(),
})

const placeReader = (deps: LandingDeps) => {
  const made = placeReaders.get(deps)
  const reader = made ?? makePlaceReader(deps.spawner)
  if (made === undefined) placeReaders.set(deps, reader)

  return reader
}

/** Without a checkout (`fleet.repo`) no name can be followed, so the answer is the one an unknown name gets. */
const placeNow = Effect.fn('fleet place read')(function* (deps: LandingDeps, input: { readonly name: string; readonly commit?: string | undefined }) {
  const fleet = yield* fleetOf(deps)
  const nowhere: LandingPlace = { commit: null, title: null, main: null, lines: [] }
  if (fleet.repo === undefined) return nowhere
  const open = (yield* entriesNow(deps)).filter(entry => !settledStatus.has(entry.status)).map(entry => entry.bookmark)
  const place = yield* placeReader(deps)({
    repo: fleet.repo,
    base: yield* baseOf(deps),
    names: [input.name, ...(input.commit === undefined ? [] : [input.commit])],
    open,
  }).pipe(
    Effect.mapError(
      error =>
        new LandingQueueUnavailable({
          message: `the queue’s checkout could not say where ${input.name} stands: ${error.message}`,
          hint: `Check that \`git\` and \`jj\` answer in ${fleet.repo}, then retry.`,
        }),
    ),
  )

  return place ?? nowhere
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

const onHost = <A, E>(deps: LandingDeps, effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner>) =>
  onFiles(deps, Effect.provideService(effect, ChildProcessSpawner.ChildProcessSpawner, deps.spawner))

/** `landq.sh unlock`: the consumer lock goes only when its owner is gone; a live one is named and kept. */
const unlockNow = Effect.fn('fleet consumer unlock')(function* (deps: LandingDeps) {
  const { config } = yield* queueConfigOf(deps)
  const status = yield* onHost(
    deps,
    Effect.flatMap(output('hostname', ['-s']), hostname => ConsumerLockStatus.of(config, hostname)),
  )

  return yield* onHost(deps, status.unlock())
})

/**
 * The `landing.*` operations. Each answers for the queue its input names, the fleet's own when it names none; the leases
 * are the shared store's, which the fleet's own queue configures.
 */
export const landingContributions = (deps: LandingDeps): ReadonlyArray<Contribution> => {
  const readers = new Map([deps, ...(deps.queues?.values() ?? [])].map(queue => [queue, makeHistoryReader(queue)]))
  const queues = new Map([...readers.keys()].map(queue => [queue, makeQueueReader(queue)]))
  const on = <A, E, R>(input: { readonly queue?: string | undefined }, use: (queue: LandingDeps) => Effect.Effect<A, E, R>) =>
    Effect.flatMap(NamedQueues.find(deps, input.queue), use)

  return [
    contribute(landingQueue).impl({ name: 'fleet-files', run: input => on(input, queue => (queues.get(queue) ?? makeQueueReader(queue))()) }),
    contribute(landingHistory).impl({
      name: 'fleet-ledger',
      run: input => on(input, queue => (readers.get(queue) ?? makeHistoryReader(queue))(input)),
    }),
    contribute(landingEntry).impl({
      name: 'fleet-ledger',
      run: input => on(input, queue => Effect.map(ledgerNow(queue), ({ events }) => LandingQueueFiles.entryOf({ events, n: input.n }))),
    }),
    contribute(landingReorder).impl({ name: 'file-or-ledger', run: input => on(input, queue => reorderLine(queue, input)) }),
    contribute(landingDrop).impl({ name: 'file-or-ledger', run: input => on(input, queue => dropLine(queue, input)) }),
    contribute(landingClosePullRequest).impl({
      name: 'fleet-close',
      run: input =>
        Effect.gen(function* () {
          const fleet = yield* fleetOf(deps)
          if (fleet.repo === undefined)
            return yield* Effect.fail(
              new LandingQueueUnavailable({
                message: 'closing a pull request needs the queue repository checkout',
                hint: 'Set `integration-queue.fleet.repo` to the absolute path of the jj checkout the queue lands from.',
              }),
            )
          return yield* closePullRequest({ spawner: deps.spawner, repo: fleet.repo, base: yield* baseOf(deps), remote: deps.remote, request: input })
        }),
    }),
    contribute(landingRequeue).impl({ name: 'ledger', run: input => on(input, queue => requeueLine(queue, input.bookmark)) }),
    contribute(landingClaim).impl({ name: 'leases', run: input => onStore(deps, store => store.claim(input)) }),
    contribute(landingRenew).impl({ name: 'leases', run: input => onStore(deps, store => store.renew(input)) }),
    contribute(landingPushTurn).impl({ name: 'leases', run: input => onStore(deps, store => store.pushTurn(input)) }),
    contribute(landingSettle).impl({ name: 'leases', run: input => onStore(deps, store => store.settle(input)) }),
    contribute(landingFleetSetup).impl({
      name: 'detect',
      run: () =>
        setupEnv.pipe(
          Effect.flatMap(env => detectFleetSetup({ fs: deps.fs, path: deps.path, cwd: deps.path.resolve('.'), env: name => env.get(name) })),
          Effect.map(found => ({ ...found, queues: [...(deps.queues?.keys() ?? [])] })),
        ),
    }),
    contribute(landingLog).impl({
      name: 'fleet-log',
      run: input =>
        on(input, queue =>
          Effect.gen(function* () {
            const fleet = yield* fleetOf(queue)

            return yield* readFleetLog({ fs: queue.fs, path: queue.path, fleet, bookmark: input.bookmark, gate: input.gate })
          }),
        ),
    }),
    contribute(landingLanders).impl({ name: 'fleet-config', run: input => on(input, landersNow) }),
    contribute(landingStats).impl({ name: 'fleet-ledger', run: input => on(input, queue => statsNow(queue, input)) }),
    contribute(landingMain).impl({ name: 'base-status', run: input => on(input, mainNow) }),
    contribute(landingWait).impl({ name: 'fleet-ledger', run: input => on(input, queue => waitNow(queue, input)) }),
    contribute(landingPlace).impl({ name: 'fleet-checkout', run: input => on(input, queue => placeNow(queue, input)) }),
    contribute(landingRefused).impl({ name: 'fleet-notes', run: input => on(input, refusedNow) }),
    contribute(landingUnlock).impl({ name: 'fleet-lock', run: input => on(input, unlockNow) }),
    contribute(landingScripts).impl({
      name: 'fleet-scripts',
      run: input => on(input, queue => Effect.flatMap(queueConfigOf(queue), ({ config }) => onHost(queue, readScripts(config)))),
    }),
    contribute(landingInstallScripts).impl({
      name: 'fleet-scripts',
      run: input => on(input, queue => Effect.flatMap(queueConfigOf(queue), ({ config }) => onHost(queue, installScripts({ config, hosts: input.hosts })))),
    }),
  ]
}
