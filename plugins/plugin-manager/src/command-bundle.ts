import { LaunchPriority } from '@notrecode/host'
import type { HeavyMachine } from '@notrecode/host/heavy-runs'
import { captureProcess, captureProcessTail } from '@notrecode/kernel/bounded-output'
import { processState } from '@notrecode/kernel/process-state'
import { Array, Clock, Duration, Effect, FileSystem, Option, Path, Ref, Semaphore } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import { LandPolicy } from './auto-restart.ts'

/**
 * The built `notre` command (`apps/cli/dist`) of a checkout whose server runs from source: the server does not need the
 * bundle, so an update may leave it for later (`updates.buildCommandLater`). What is owed is read from the disk, the
 * commit the bundle was built from against the checkout's own, never remembered: a restart, a reload or a crash forgets
 * nothing.
 */

const buildScript = 'apps/cli/build.ts'
const defaultBuild = ['node', buildScript, '--no-binaries']
const lockFile = 'notrecode-bundle.lock'
/** What the wrapper exits with when another build holds the lock (`EX_TEMPFAIL`). */
const lockHeld = 75
/** Yields to everything else on the machine. */
const lowest = 19

/** A bundle that is not built from what the checkout holds. */
export interface StaleBundle {
  /** The commit it was built from; `null` when it does not say, or there is no bundle. */
  readonly commit: string | null
  /** The commit the checkout is at; `null` when git cannot say. */
  readonly head: string | null
  /** How many commits it is behind; `null` when that cannot be counted. */
  readonly behind: number | null
  /** The changed files a process runs; `null` when they could not be listed. */
  readonly files: ReadonlyArray<string> | null
}

/**
 * Files that carry what the command and the server say to each other, or the database both open: the wire, the shared
 * contracts, the command itself and its generated tables, and the dependencies they are built from.
 */
const sharedFile = (file: string) =>
  /^(packages\/(transport|runtime-contracts|kernel|storage|host|sdk|cli-plugin)\/src\/|apps\/cli\/|tooling\/|pnpm-(lock|workspace)\.yaml$)/.test(file) ||
  /^plugins\/[^/]+\/src\/(.*\/)?[^/]*contract[^/]*\.ts$/.test(file) ||
  /(^|\/)package\.json$/.test(file)

/** An operation's schema or a table's shape, in a file whose name does not say so. */
const sharedContent = 'defineOperation\\(|CREATE TABLE|ALTER TABLE'

/** One lock per checkout for this process: a build never reads a tree an update is moving, whichever generation runs which. */
const treeLocks = processState({
  key: '@notrecode/plugin-manager/command-bundle#treeLocks',
  make: () => new Map<string, Semaphore.Semaphore>(),
})

const treeLockOf = (directory: string): Semaphore.Semaphore => {
  const known = treeLocks.get(directory)
  if (known !== undefined) return known
  const made = Semaphore.makeUnsafe(1)
  treeLocks.set(directory, made)

  return made
}

const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`

const make = Effect.fn('command bundle make')(function* (options: { readonly directory: string; readonly build?: ReadonlyArray<string> | undefined }) {
  const { directory } = options
  const build = options.build ?? defaultBuild
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const dist = path.join(directory, 'apps', 'cli', 'dist')

  const run = (command: string, args: ReadonlyArray<string>, timeout: Duration.Input = '30 seconds', whenCut?: 'tail') =>
    (whenCut === 'tail' ? captureProcessTail : captureProcess)({
      command,
      args,
      cwd: directory,
      env: { GIT_TERMINAL_PROMPT: '0' },
      timeout,
      maxBytes: 4 * 1024 * 1024,
    }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner))

  /** What git prints; none when it failed or printed more than fits, so no caller reads half a list as a whole one. */
  const git = (args: ReadonlyArray<string>) =>
    run('git', args).pipe(
      Effect.map(result => (result.exitCode === 0 ? Option.some(result.stdout.trim()) : Option.none<string>())),
      Effect.orElseSucceed(() => Option.none<string>()),
    )

  const exists = fs.exists(path.join(dist, 'notre.mjs')).pipe(Effect.orElseSucceed(() => false))
  const scriptExists = fs.exists(path.join(directory, buildScript)).pipe(Effect.orElseSucceed(() => false))

  /** `null` when the bundle matches the checkout, or differs from it only in files no process runs. */
  const stale = Effect.gen(function* () {
    if (!(yield* scriptExists)) return null
    const written = (yield* fs.readFileString(path.join(dist, '.source-commit')).pipe(Effect.orElseSucceed(() => ''))).trim()
    const commit = /^[\da-f]{40,64}$/u.test(written) ? written : null
    const head = Option.getOrNull(yield* git(['rev-parse', 'HEAD']))
    if (commit !== null && commit === head) return null
    const unknown: StaleBundle = { commit, head, behind: null, files: null }
    if (commit === null || head === null) return unknown
    const listing = yield* git(['diff', '--name-only', '--no-renames', '-z', commit, head])
    if (Option.isNone(listing)) return unknown
    const files = listing.value.split('\0').filter(file => file !== '' && !LandPolicy.inert(file))
    if (files.length === 0) return null
    const behind = Option.getOrNull(yield* git(['rev-list', '--count', `${commit}..${head}`]))

    return { commit, head, behind: behind === null ? null : Number(behind), files } satisfies StaleBundle
  })

  /**
   * Whether the command must be rebuilt before a server runs the checkout: a change to what the two say to each other,
   * counted from the commit the bundle was built from, so one an earlier update left out still counts. In doubt, yes.
   */
  const mustMatch = Effect.fn('command bundle must match')(function* (bundle: StaleBundle) {
    const { commit, head, files } = bundle
    if (commit === null || head === null || files === null || files.some(sharedFile)) return true
    // Both sides, so a contract that a change removed counts too.
    for (const revision of [commit, head]) {
      for (const some of Array.chunksOf(files, 200)) {
        const found = yield* run('git', ['--literal-pathspecs', 'grep', '-qE', '-e', sharedContent, revision, '--', ...some]).pipe(
          Effect.map(result => result.exitCode),
          Effect.orElseSucceed(() => null),
        )
        // `git grep` exits 1 when nothing matches.
        if (found !== 1) return true
      }
    }

    return false
  })

  const lockPath = Effect.map(
    git(['rev-parse', '--absolute-git-dir']),
    Option.map(gitDirectory => path.join(gitDirectory, lockFile)),
  )

  /**
   * The lock of a build that still runs, `null` when none does. A build outlives the server that started it, so its pid
   * is in the file: one that is gone, or that is another program now, holds nothing and its file is removed.
   */
  const running = Effect.gen(function* () {
    const lock = Option.getOrNull(yield* lockPath)
    if (lock === null) return null
    const pid = (yield* fs.readFileString(lock).pipe(Effect.orElseSucceed(() => ''))).trim()
    if (/^\d+$/u.test(pid)) {
      const held = yield* run('ps', ['-ww', '-o', 'command=', '-p', pid]).pipe(
        Effect.map(result => result.exitCode !== 1 && (result.exitCode !== 0 || result.stdout.includes(buildScript))),
        Effect.orElseSucceed(() => true),
      )
      if (held) return lock
    }
    yield* Effect.ignore(fs.remove(lock, { force: true }))

    return null
  })

  /**
   * Builds, holding the lock: the shell writes its pid into the file, which must not exist, and becomes the build. Answers
   * what went wrong, `null` when nothing did.
   */
  const buildNow = Effect.fn('command bundle build')(function* (input: { readonly yielding: boolean }) {
    const lock = Option.getOrNull(yield* lockPath)
    if (lock === null) return `git could not name the git directory of ${directory}`
    if ((yield* running) !== null) return `another build of the command still runs (${lock})`
    const script = `(set -C; echo $$ > ${quote(lock)}) 2>/dev/null || exit ${lockHeld}; exec ${build.map(quote).join(' ')}`
    const [command, args] = yield* LaunchPriority.shellCommand({
      priority: input.yielding ? lowest : null,
      script,
    })
    const line = build.join(' ')
    const result = yield* run(command, args, '10 minutes', 'tail').pipe(Effect.result)
    if (result._tag === 'Failure') return `${line} could not run: ${result.failure.message}`
    const { exitCode, timedOut, stderr, stdout } = result.success
    if (exitCode === lockHeld) return `another build of the command still runs (${lock})`
    yield* Effect.ignore(fs.remove(lock, { force: true }))
    if (timedOut) return `${line} did not finish in time`

    return exitCode === 0 ? null : `${line} exited with ${exitCode}: ${(stderr.trim() || stdout.trim()).split('\n').slice(-5).join('\n')}`
  })

  return {
    line: `cd ${directory} && ${build.join(' ')}`,
    /** Whether the checkout holds a built command at all. */
    exists,
    stale,
    mustMatch,
    running,
    buildNow,
    /** Held by whatever moves the checkout or builds from it. */
    treeLock: treeLockOf(directory),
  }
})

/** What the later build remembers between looks: the commit it waits on, and whether that commit's build failed. */
export interface Waiting {
  readonly head: string | null
  readonly since: number
  readonly failed: boolean
}

const waitingOf = processState({
  key: '@notrecode/plugin-manager/command-bundle#waiting',
  make: () => Ref.makeUnsafe<Waiting | null>(null),
})

/**
 * One look at the owed bundle: build it once the checkout stood still for `settle`, so a train of updates costs one build,
 * and only while the machine has room. A commit whose build failed waits for the next commit: the same source fails again.
 */
const look = Effect.fn('command bundle look')(function* <R>(input: {
  readonly waiting: Ref.Ref<Waiting | null>
  readonly stale: Effect.Effect<StaleBundle | null, never, R>
  readonly settle: Effect.Effect<Duration.Input, never, R>
  readonly room: Effect.Effect<boolean, never, R>
  /** What went wrong, `null` when the bundle is built. */
  readonly build: Effect.Effect<string | null, never, R>
  readonly report: (event: { readonly status: 'failed'; readonly problem: string } | { readonly status: 'recovered' }) => Effect.Effect<void, never, R>
}) {
  const bundle = yield* input.stale
  if (bundle === null) return yield* Ref.set(input.waiting, null)
  const now = yield* Clock.currentTimeMillis
  const before = yield* Ref.get(input.waiting)
  const waiting = before !== null && before.head === bundle.head ? before : { head: bundle.head, since: now, failed: false }
  yield* Ref.set(input.waiting, waiting)
  if (waiting.failed || now - waiting.since < Duration.toMillis(yield* input.settle)) return
  if (!(yield* input.room)) return
  const problem = yield* input.build
  if (problem === null) {
    yield* Ref.set(input.waiting, null)
    return yield* input.report({ status: 'recovered' })
  }
  yield* Ref.set(input.waiting, { ...waiting, failed: true })
  yield* input.report({ status: 'failed', problem })
})

/** Whether a build would fit beside what runs: no memory pressure, a free heavy slot and nobody in line for it. */
const hasRoom = (heavy: { readonly machine: HeavyMachine; readonly slots: ReadonlyArray<unknown>; readonly waiting: ReadonlyArray<unknown> }) =>
  !heavy.machine.pressure && heavy.waiting.length === 0 && heavy.slots.length < heavy.machine.limit

export class CommandBundle {
  static readonly make = make
  static readonly look = look
  static readonly hasRoom = hasRoom
  static readonly waiting = waitingOf
}
