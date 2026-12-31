import { Changelog } from '@notrecode/runtime-contracts/changelog'
import { captureProcess } from '@notrecode/kernel/bounded-output'
import { checkoutOf } from '@notrecode/kernel/checkout'
import { ToCompletion } from '@notrecode/kernel/command-to-completion'
import { processState } from '@notrecode/kernel/process-state'
import { Array, Clock, Duration, Effect, FileSystem, Option, Path, type PlatformError, PubSub, Schedule, Stream } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import { notrecodeVersion, sourceRepository } from '@notrecode/runtime-contracts/build-stamp'
import type {
  IncomingRevision,
  InstalledChange,
  PluginOperationFailed,
  InstallationVersion,
  LocalChangesDropped,
  LocalChangesKept,
  RestartPlan,
  UpdateApplied,
  UpdateCheckout,
  UpdateStatus,
} from './contracts.ts'
import type { Hold } from './auto-restart.ts'
import { CommandBundle } from './command-bundle.ts'
import { CutMove } from './cut-move.ts'
import { Store } from './store.ts'
import { TextKit } from '@notrecode/runtime-contracts/text'

/**
 * Updating the NOTREcode checkout an installation runs from (owner round 9, ported from dshfiles' Settings › Update DSH):
 * read how far the checkout is behind its remote branch as last fetched, fetch on a person's request, and move onto it:
 * a git checkout fast-forwards, a jj one starts a new working-copy revision on the fetched trunk (`jj new main@origin`,
 * what nixfiles' `notre-update` does). Then it installs when the lockfile changed and rebuilds the bundle, leaving the
 * restart to the plugin's `updates.autoRestart` (`./auto-restart.ts`). Nothing here pushes, restarts or rewrites local
 * history: a diverged branch or local edits get the commands to update by hand instead.
 */

const field = '\u001f'
const record = '\u001e'
/** The panel lists the newest revisions; `behind` still counts every one. */
const listed = 50
const buildScript = 'apps/cli/build.ts'

interface Output {
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
}

/** A `git log` of the newest revisions is far below this; it bounds a checkout that prints something else. */
const maxOutputBytes = 1024 * 1024

/** The most revisions one What's new read goes through: about two weeks of a busy line. */
const historyLimit = 6_000
const maxHistoryBytes = 16 * 1024 * 1024
/** How far back What's new shows changes already read. */
const historyWindow = 14 * 86_400_000

/** What `plugins.whatsNew` reads of the build: `build` is null when the checkout has no history to read. */
export interface InstalledHistory {
  readonly build: string | null
  readonly changes: ReadonlyArray<InstalledChange>
  readonly historyHint: string
}

/**
 * `jj new` with no description, whatever `templates.new_description` a person set: jj drops an empty revision once the
 * working copy moves off it only while nothing describes it, so each update would leave one behind.
 */
const undescribed = ['--config', 'templates.new_description=""']

const gitHint = 'Check that git is installed and that the checkout is a git repository (`git status` in it), then try again.'

const stillRunning = 'Another git or jj command may hold the repository. Try again in a few minutes: the command goes on meanwhile.'

/** Runs a program in the checkout, never a shell, and never on a terminal prompt: a credential ask fails instead of hanging. */
const run = Effect.fn('checkout command')(function* (options: {
  readonly command: string
  readonly args: ReadonlyArray<string>
  readonly cwd: string
  readonly timeout?: Duration.Input
  /** It moves refs or the checkout: past `timeout` it is left to finish (`captureProcess`). */
  readonly writes?: boolean
  readonly maxBytes?: number
}) {
  const result = yield* captureProcess({
    command: options.command,
    args: options.args,
    cwd: options.cwd,
    env: { GIT_TERMINAL_PROMPT: '0' },
    timeout: options.timeout ?? '30 seconds',
    maxBytes: options.maxBytes ?? maxOutputBytes,
    writes: options.writes,
  }).pipe(Effect.mapError(error => Store.failed(`${options.command} could not run: ${error.message}`, gitHint)))
  if (result.timedOut)
    return yield* options.writes === true
      ? Store.failed(`${options.command} ${options.args[0] ?? ''} did not finish in time and is left to finish`, stillRunning)
      : Store.failed(`${options.command} ${options.args[0] ?? ''} did not finish in time`, gitHint)

  const output: Output = { exitCode: result.exitCode ?? -1, stdout: result.stdout.trim(), stderr: result.stderr.trim() }
  return output
})

/** stdout of a command that must succeed. */
const text = (options: {
  readonly command: string
  readonly args: ReadonlyArray<string>
  readonly cwd: string
  readonly timeout?: Duration.Input
  readonly maxBytes?: number
}) =>
  Effect.flatMap(run(options), output =>
    output.exitCode === 0
      ? Effect.succeed(output.stdout)
      : Effect.fail(Store.failed(`${options.command} ${options.args.join(' ')} exited with ${output.exitCode}: ${output.stderr || output.stdout}`, gitHint)),
  )

/**
 * What git and jj print when another process holds a lock of the repository: `cannot lock ref`, `Could not lock packed
 * refs`, `The lock for resource "…" could not be obtained`. jj prints the last one as a warning and exits 0 when only the
 * git refs or HEAD could not be written, so the exit code alone reads as a fetch that brought nothing.
 */
const lockBusy = (output: Output) => /cannot lock ref|could not lock|could not be obtained after|\.lock': File exists/iu.test(output.stderr)

/** About eight seconds: a busy repository holds a lock for well under one. */
const whileBusy = Schedule.max([Schedule.exponential('250 millis'), Schedule.recurs(5)])

const parseLog = (output: string): ReadonlyArray<IncomingRevision> =>
  output
    .split(record)
    .map(entry => entry.trim())
    .filter(entry => entry.length > 0)
    .flatMap(entry => {
      const [commit, at, author, subject, trailer = ''] = entry.split(field)
      const changelog = trailer.trim()
      return commit === undefined || at === undefined || author === undefined || subject === undefined
        ? []
        : [{ commit, short: commit.slice(0, 8), subject, author, at: Number(at) * 1000, ...(changelog === '' ? {} : { changelog }) }]
    })

const unavailableStatus = (unavailable: string): UpdateStatus => ({
  checkout: null,
  behind: 0,
  ahead: 0,
  restart: 0,
  notRunning: [],
  restartPlan: null,
  incoming: [],
  files: 0,
  installs: false,
  fetchedAt: null,
  canApply: false,
  blocked: null,
  changed: [],
  commands: [],
  unavailable,
})

const notCheckout =
  'This notrecode does not run from a checkout, so there is nothing to fetch here: `notre upgrade` names the command that updates this kind of install.'

/** The owner and repository a GitHub remote names, from any of the URL shapes git accepts; `null` for another host. */
const githubPath = (remote: string): string | null => {
  const url = remote.trim()
  // `git@github.com:owner/repo(.git)`, scp's own shorthand.
  const scp = /^(?:[A-Za-z0-9._-]+@)?github\.com:(?<path>.+)$/u.exec(url)?.groups?.['path']
  // `https://github.com/owner/repo(.git)`, `ssh://git@github.com/owner/repo`, `git://github.com/…`.
  const absolute = /^[a-z][a-z0-9+.-]*:\/\/(?:[^@/]+@)?github\.com(?::\d+)?\/(?<path>.+)$/iu.exec(url)?.groups?.['path']
  const path = scp ?? absolute
  if (path === undefined) return null
  const trimmed = path.replace(/\/+$/u, '').replace(/\.git$/u, '')
  return /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/u.test(trimmed) ? trimmed : null
}

/** The page of the repository a remote URL names, `https://github.com/<owner>/<repo>`: `null` when it is not GitHub's. */
const webRepository = (remote: string): string | null => {
  const path = githubPath(remote)
  return path === null ? null : `https://github.com/${path}`
}

/** At most this many local files or revisions are named in a refusal; the rest are counted. */
const named = 5

const nameSome = (items: ReadonlyArray<string>) =>
  items.length <= named ? items.join(', ') : `${items.slice(0, named).join(', ')} and ${items.length - named} more`

const restart = 'notre serve   # the new build takes the port over; turns in progress finish first'

/** pnpm counts `modulesCacheMaxAge` in minutes: a hundred years is never. */
const installOf = (keepOldPackages: boolean): ReadonlyArray<string> => [
  'pnpm',
  'install',
  '--frozen-lockfile',
  ...(keepOldPackages ? ['--config.modulesCacheMaxAge=52560000'] : []),
]

/**
 * The commit of each checkout a server that stays on its revision has taken so far, for the whole process: an update can
 * retire the generation it runs in, and the next one must not take the same commit again.
 */
const takenCommits = processState({ key: '@notrecode/plugin-manager/checkout-update#takenCommits', make: () => new Map<string, string>() })

type Moved = (input: { readonly directory: string; readonly files: ReadonlyArray<string> }) => Effect.Effect<void>

/** What a look for a move made outside the server found. */
type OutsideMove =
  | { readonly kind: 'none' }
  /** The checkout moved, and something must end before a server may follow it. */
  | { readonly kind: 'waits'; readonly hold: Hold }
  | { readonly kind: 'taken'; readonly move: Pick<UpdateApplied, 'from' | 'to' | 'files' | 'problem'> }

/** What pnpm writes when an install ends. */
const installRecords = ['.pnpm-workspace-state-v1.json', '.modules.yaml']

/**
 * The checkout reader and updater. `checkout` is the directory notrecode runs from (`null`: not a checkout); `remote` and
 * `branch` are what it follows (`origin`, `main`).
 */
const makeCheckoutUpdate = Effect.fn('checkout updates make')(function* (options: {
  readonly checkout: string | null
  readonly remote: string
  readonly branch: string
  /** The install that runs when the update changes the lockfile. */
  readonly install?: ReadonlyArray<string>
  /**
   * Keeps the package folders the new lockfile no longer names: a server that stays on its revision still loads from them.
   * pnpm otherwise clears them on an install a week after its last clean-up; the next install by hand does it then.
   */
  readonly keepOldPackages?: boolean | undefined
  /** The commit a server that stays on its revision started on; `followOutside` and the next update count from it. */
  readonly startedOn?: string | undefined
  /** The build that runs after every update of a checkout that holds the CLI's build script: what `notre-update` builds. */
  readonly build?: ReadonlyArray<string>
  /** Leaves that build for later (`buildCommand`), unless the change alters what the command and the server say to each other. */
  readonly buildLater?: boolean | undefined
  /** When the server restarts by itself onto commits the checkout holds and it does not run yet. */
  readonly restartPlan?: Effect.Effect<RestartPlan | null> | undefined
  /** How a fetch or a move waits for a lock another process holds. */
  readonly whileBusy?: Schedule.Schedule<unknown> | undefined
  /** Seconds the repair of a cut move watches a lock before it looks for the holder (`./cut-move.ts`). */
  readonly lockWait?: number | undefined
}) {
  const install = options.install ?? installOf(options.keepOldPackages === true)
  const build = options.build ?? ['node', buildScript, '--no-binaries']
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const provide = <A, E>(effect: Effect.Effect<A, E, ChildProcessSpawner.ChildProcessSpawner>) =>
    Effect.provideService(effect, ChildProcessSpawner.ChildProcessSpawner, spawner)
  const tracking = `${options.remote}/${options.branch}`
  const buildLater = options.buildLater === true
  const takenIn = (directory: string) => (options.startedOn === undefined ? undefined : (takenCommits.get(directory) ?? options.startedOn))
  const take = (directory: string, commit: string) =>
    Effect.sync(() => {
      if (options.startedOn !== undefined) takenCommits.set(directory, commit)
    })
  const bundle = options.checkout === null ? null : yield* CommandBundle.make({ directory: options.checkout, build })

  const git = (cwd: string, args: ReadonlyArray<string>) => provide(text({ command: 'git', args, cwd }))

  /** A command that writes refs, run again while another process holds one of the repository's locks. */
  const writeRefs = (step: { readonly command: string; readonly args: ReadonlyArray<string>; readonly cwd: string; readonly timeout?: Duration.Input }) =>
    provide(run({ ...step, writes: true })).pipe(
      Effect.flatMap(output => {
        const busy = lockBusy(output)
        if (output.exitCode === 0 && !busy) return Effect.void
        const failed = Store.failed(
          `${step.command} ${step.args.join(' ')} ${busy ? 'found the repository locked by another process' : `exited with ${output.exitCode}`}: ${output.stderr || output.stdout}`,
          busy ? 'Try again in a moment. If no git or jj command runs in that checkout, a crashed one left the lock file named above: delete it.' : gitHint,
        )
        return Effect.fail({ busy, failed })
      }),
      // A program that could not run or did not end in time is no lock.
      Effect.mapError(error => ('failed' in error ? error : { busy: false, failed: error })),
      Effect.retry({ schedule: options.whileBusy ?? whileBusy, while: error => error.busy }),
      Effect.mapError(error => error.failed),
    )

  /** jj keeps its own view of the history: a fast-forward through git would leave it to reconcile. */
  const vcsOf = (directory: string) =>
    Effect.map(fs.exists(path.join(directory, '.jj')).pipe(Effect.orElseSucceed(() => false)), (jj): UpdateCheckout['vcs'] => (jj ? 'jj' : 'git'))

  /** The page of the repository the checkout follows (`git remote get-url <remote>`), `null` when that is not GitHub's. */
  const repositoryOf = (directory: string): Effect.Effect<string | null> =>
    git(directory, ['remote', 'get-url', options.remote]).pipe(
      Effect.map(webRepository),
      Effect.orElseSucceed(() => null),
    )

  const handCommands = (vcs: UpdateCheckout['vcs'], directory: string) =>
    vcs === 'jj'
      ? [`cd ${directory}`, `jj git fetch --remote ${options.remote}`, `jj new ${options.branch}@${options.remote}`, 'pnpm install', restart]
      : [`cd ${directory}`, `git fetch ${options.remote} ${options.branch}`, `git merge --ff-only ${tracking}`, 'pnpm install', restart]

  /** The newest `jj git fetch` in jj's operation log (epoch ms): jj writes no `FETCH_HEAD`. */
  const jjFetchedAt = (directory: string) =>
    provide(
      text({
        command: 'jj',
        args: [
          'op',
          'log',
          '--ignore-working-copy',
          '--no-graph',
          '-n',
          '500',
          '-T',
          'if(description.starts_with("fetch from git remote"), time.end().format("%s") ++ "\\n")',
        ],
        cwd: directory,
      }),
    ).pipe(Effect.map(output => Number(output.split('\n')[0]) * 1000))

  /** When the remote was last fetched: jj's own fetch operation, else the `FETCH_HEAD` git touches on each fetch. */
  const fetchedAtOf = (vcs: UpdateCheckout['vcs'], directory: string) =>
    Effect.gen(function* () {
      if (vcs === 'jj') {
        const at = yield* jjFetchedAt(directory).pipe(Effect.orElseSucceed(() => 0))
        if (at > 0) return at
      }
      const gitDir = yield* git(directory, ['rev-parse', '--absolute-git-dir'])
      const info = yield* fs.stat(path.join(gitDir, 'FETCH_HEAD'))

      return Option.getOrNull(Option.map(info.mtime, date => date.getTime()))
    }).pipe(Effect.orElseSucceed(() => null))

  /**
   * The files the working copy changes. jj reads its working-copy revision; `snapshot` lets it record edits made since
   * its last command first, which only a person's check or update does: a read never writes jj's operation log.
   */
  const changedFiles = (vcs: UpdateCheckout['vcs'], directory: string, snapshot: boolean) => {
    const viaGit = Effect.map(git(directory, ['diff', '--name-only', 'HEAD']), output => output.split('\n').filter(line => line.length > 0))
    if (vcs === 'git') return viaGit
    const args = ['diff', '-T', 'status_char ++ " " ++ path.display() ++ "\n"', '-r', '@', ...(snapshot ? [] : ['--ignore-working-copy'])]
    return provide(text({ command: 'jj', args, cwd: directory })).pipe(
      Effect.flatMap(output => withoutGenerated(directory, output)),
      // A server whose PATH has no jj still sees the edits git sees against the working copy's parent.
      Effect.catch(() => viaGit),
    )
  }

  /**
   * The paths of jj's `<status> <path>` lines, without the new files the checkout's ignore rules cover. jj records every new file
   * it is not told to ignore, and keeps it once recorded: a list one of our tools wrote before its rule landed held the
   * installed checkout back for six hours. The update leaves such a file in the revision it was recorded in.
   */
  const withoutGenerated = (directory: string, changes: string) =>
    Effect.gen(function* () {
      const lines = changes.split('\n').filter(line => line.length > 0)
      const added = lines.filter(line => line.startsWith('A ')).map(line => line.slice(2))
      const ignored = added.length === 0 ? [] : yield* ignoredOf(directory, added)

      return lines.map(line => line.slice(2)).filter(file => !ignored.includes(file))
    })

  /** Which of these files the ignore rules cover, tracked or not; none when git cannot say, so a doubt keeps the refusal. */
  const ignoredOf = (directory: string, files: ReadonlyArray<string>) =>
    Effect.map(
      Effect.forEach(Array.chunksOf(files, 200), some =>
        // `check-ignore` exits 1 when no file is ignored.
        provide(run({ command: 'git', args: ['-c', 'core.quotePath=false', 'check-ignore', '--no-index', '--', ...some], cwd: directory })).pipe(
          Effect.map(output => (output.exitCode === 0 ? output.stdout.split('\n') : [])),
          Effect.orElseSucceed((): ReadonlyArray<string> => []),
        ),
      ),
      found => found.flat(),
    )

  /** Why the update cannot move the checkout itself, in the order a person would fix it. */
  const blockerOf = (state: {
    readonly vcs: UpdateCheckout['vcs']
    readonly ahead: number
    /** The newest local revisions, at most `named`. */
    readonly local: ReadonlyArray<string>
    readonly changed: ReadonlyArray<string>
  }) => {
    if (state.ahead > 0) {
      const more = state.ahead > state.local.length ? ` and ${state.ahead - state.local.length} more` : ''
      return `The checkout has ${TextKit.plural({ count: state.ahead, one: 'revision' })} ${tracking} does not (${state.local.join(', ')}${more}): rebase or merge them by hand with the commands below.`
    }
    if (state.changed.length === 0) return null
    return `The checkout has local changes in ${nameSome(state.changed)}: set them aside (\`notre installation keep-local-changes\`) or drop them (\`notre installation drop-local-changes --confirm\`), then Update.`
  }

  /**
   * The build stamp when a release binary carries one, else the revision this process pinned at its start, else the checkout's own HEAD; `unknown` when neither answers.
   * Read on the first ask and kept: a checkout that moves later does not change the code this process already runs.
   */
  const readVersion = Effect.fn('notrecode version read')(function* () {
    const stamped = globalThis.NOTRE_SOURCE_COMMIT
    // A release binary has no checkout: the repository it was built from, as its build stamp names it.
    if (stamped !== undefined) return versionOf(stamped, globalThis.NOTRE_SOURCE_TIME ?? null, 'build', sourceRepository)
    if (options.checkout === null || (yield* missingOf(options.checkout)) !== null) return versionOf(null, null, 'unknown', null)
    const line = yield* git(options.checkout, ['log', '-1', `--format=%H${field}%cI`, options.startedOn ?? 'HEAD']).pipe(Effect.option)
    const [commit = '', time = ''] = Option.getOrElse(line, () => '')
      .trim()
      .split(field)
    const repository = yield* repositoryOf(options.checkout)

    return /^[0-9a-f]{40,64}$/u.test(commit) ? versionOf(commit, time === '' ? null : time, 'checkout', repository) : versionOf(null, null, 'unknown', null)
  })

  const version = yield* Effect.cached(readVersion())

  /** The running build's first-parent line over `range`, newest first, one more than `historyLimit` when it goes on. */
  const revisionsIn = Effect.fn('installed revisions read')(function* (checkout: string, range: ReadonlyArray<string>) {
    // The whole message: git's own trailers drop a `Changelog:` sentence wrapped over two lines, about one in thirty.
    const args = ['log', '--first-parent', '--no-show-signature', '-z', '--format=%H%n%P%n%ct%n%B', `--max-count=${historyLimit + 1}`, ...range]
    const output = yield* provide(text({ command: 'git', cwd: checkout, maxBytes: maxHistoryBytes, args }))

    return output.split('\0').flatMap(entry => {
      const [, commit = '', parents = '', seconds = '', body = ''] = /^([0-9a-f]+)\n([0-9a-f ]*)\n(\d+)\n([\s\S]*)$/u.exec(entry) ?? []
      if (commit === '') return []
      const decision = Changelog.of(body)
      return [
        {
          commit,
          parent: parents.split(' ')[0] ?? '',
          at: Number(seconds) * 1_000,
          area: Changelog.area(body.split('\n')[0] ?? '') ?? 'Other',
          lines: decision._tag === 'Lines' ? decision.lines : [],
        },
      ]
    })
  })

  type Revisions = Effect.Success<ReturnType<typeof revisionsIn>>

  /** The two weeks before the running build, kept once read: this process runs one build, and its history never changes. */
  let recent: Revisions | undefined
  const recentIn = Effect.fn('recent installed revisions read')(function* (checkout: string, build: string, builtAt: string | null) {
    if (recent !== undefined) return recent
    const since = builtAt === null ? [] : [`--since=${new Date(Date.parse(builtAt) - historyWindow).toISOString()}`]
    const read = yield* revisionsIn(checkout, [...since, build])
    recent = read

    return read
  })

  /**
   * The running build's own changes, newest first, down to `cursor` (the build a person last read) and, with `seen`, at
   * least two weeks before the build. Only its first-parent line: a moving checkout may already hold the next update.
   * Without `seen` it asks git for the unread revisions alone, so a build already read costs nothing.
   */
  const history = Effect.fn('installed changes read')(function* (input: { readonly cursor: string | undefined; readonly seen: boolean }) {
    const { cursor, seen } = input
    const { commit: build, releasedAt } = yield* version
    const unavailable: InstalledHistory = { build: null, changes: [], historyHint: 'Local update history is unavailable. Open the release notes on GitHub.' }
    if (build === null || options.checkout === null) return unavailable
    if (cursor === build && !seen) return { build, changes: [], historyHint: '' } satisfies InstalledHistory
    const listOf = (revisions: Revisions, unreadEnd: number) =>
      revisions.flatMap(({ commit, at, area, lines }, index) =>
        lines.map((line, position) => ({ id: `${commit.slice(0, 12)}.${position}`, text: Changelog.sentence(line), area, at, unread: index < unreadEnd })),
      )

    if (cursor === undefined || seen) {
      // Nobody read a build here yet, so nothing is unread: one revision proves the checkout holds the build.
      const window = yield* (seen ? recentIn(options.checkout, build, releasedAt) : revisionsIn(options.checkout, ['--max-count=1', build])).pipe(Effect.option)
      if (Option.isNone(window) || window.value[0]?.commit !== build) return unavailable
      const read = cursor === undefined ? 0 : window.value.findIndex(revision => revision.commit === cursor)
      if (read >= 0) return { build, changes: seen ? listOf(window.value.slice(0, historyLimit), read) : [], historyHint: '' } satisfies InstalledHistory
    }
    // Every unread revision, which holds the two weeks when the cursor is older than they are.
    const unread = yield* revisionsIn(options.checkout, [`${cursor}..${build}`]).pipe(Effect.option)
    if (Option.isNone(unread)) return unavailable
    const cut = unread.value.length > historyLimit
    // The line does not come down to the cursor: another branch's build, so nothing here says what is new.
    if (!cut && unread.value.at(-1)?.parent !== cursor) return unavailable

    return {
      build,
      changes: listOf(unread.value.slice(0, historyLimit), historyLimit),
      historyHint: cut ? 'Older changes are in the release notes on GitHub.' : '',
    } satisfies InstalledHistory
  })

  const statusIn = (directory: string, snapshot: boolean): Effect.Effect<UpdateStatus, ReturnType<typeof Store.failed>> =>
    Effect.gen(function* () {
      const vcs = yield* vcsOf(directory)
      const head = yield* git(directory, ['rev-parse', '--short=8', 'HEAD'])
      const running = (yield* version).commit
      // A commit the checkout does not hold (another clone's build) counts none rather than failing the read.
      const notRunning =
        running === null || running.startsWith(head)
          ? []
          : parseLog(
              yield* git(directory, [
                'log',
                `--max-count=${listed}`,
                `--format=%H${field}%ct${field}%an${field}%s${field}%(trailers:key=Changelog,valueonly,separator=%x20)${record}`,
                '--diff-filter=ACDMRTUXB',
                `${running}..HEAD`,
              ]).pipe(Effect.orElseSucceed(() => '')),
            )
      const restart =
        running === null || running.startsWith(head)
          ? 0
          : yield* git(directory, ['log', '--format=%H', '--diff-filter=ACDMRTUXB', `${running}..HEAD`]).pipe(
              Effect.map(output => output.split('\n').filter(line => line.trim() !== '').length),
              Effect.orElseSucceed(() => 0),
            )
      const restartPlan = restart === 0 ? null : yield* options.restartPlan ?? Effect.succeed(null)
      const known = yield* provide(run({ command: 'git', args: ['rev-parse', '--verify', '--quiet', `refs/remotes/${tracking}`], cwd: directory }))
      const repositoryUrl = yield* repositoryOf(directory)
      const headAt = yield* git(directory, ['log', '-1', '--format=%ct', 'HEAD']).pipe(
        Effect.map(seconds => Number(seconds) * 1000),
        Effect.orElseSucceed(() => null),
      )
      const checkout: UpdateCheckout = { directory, vcs, remote: options.remote, branch: options.branch, head, headAt, repositoryUrl }
      const commands = handCommands(vcs, directory)
      const fetchedAt = yield* fetchedAtOf(vcs, directory)
      if (known.exitCode !== 0)
        return {
          ...unavailableStatus(`${tracking} is not fetched yet: Check for updates fetches it.`),
          checkout,
          commands,
          fetchedAt,
          restart,
          notRunning,
          restartPlan,
        } satisfies UpdateStatus
      const counts = yield* git(directory, ['rev-list', '--left-right', '--count', `HEAD...${tracking}`])
      const [ahead = 0, behind = 0] = counts.split(/\s+/u).map(Number)
      const incoming =
        behind === 0
          ? []
          : parseLog(
              yield* git(directory, [
                'log',
                `--max-count=${listed}`,
                `--format=%H${field}%ct${field}%an${field}%s${field}%(trailers:key=Changelog,valueonly,separator=%x20)${record}`,
                `HEAD..${tracking}`,
              ]),
            )
      const incomingFiles =
        behind === 0 ? [] : (yield* git(directory, ['diff', '--name-only', `HEAD...${tracking}`])).split('\n').filter(line => line.length > 0)
      const local = ahead === 0 ? [] : (yield* git(directory, ['log', `--max-count=${named}`, '--format=%h %s', `${tracking}..HEAD`])).split('\n')
      // A cut move's half-written files are no local changes: the next update finishes that move first.
      const cut = (yield* cutMoveOf(directory)).script !== null
      const changed = behind === 0 || cut ? [] : yield* changedFiles(vcs, directory, snapshot)

      const blocked = behind === 0 ? null : blockerOf({ vcs, ahead, local, changed })
      return {
        checkout,
        behind,
        ahead,
        restart,
        notRunning,
        restartPlan,
        incoming,
        files: incomingFiles.length,
        installs: incomingFiles.includes('pnpm-lock.yaml'),
        fetchedAt,
        // A timed-out jj move can reach the target after its caller stopped waiting.
        canApply: (behind > 0 || cut) && blocked === null,
        blocked,
        changed,
        commands,
        unavailable: null,
      } satisfies UpdateStatus
    })

  /** The marker of a move that did not finish (`./cut-move.ts`), and where this checkout keeps it. */
  const cutMoveOf = Effect.fn('checkout cut move read')(function* (directory: string) {
    const marker = path.join(yield* git(directory, ['rev-parse', '--absolute-git-dir']), CutMove.file)
    const script = yield* fs.exists(marker).pipe(
      Effect.flatMap((there): Effect.Effect<string | null, PlatformError.PlatformError> => (there ? fs.readFileString(marker) : Effect.succeed(null))),
      Effect.mapError(error => Store.failed(`${marker} could not be read: ${error.message}`, `Finish the update by hand: sh ${marker}`)),
    )

    return { marker, script }
  })

  /** Written whole or not at all: a half-written marker would be a half-written repair. */
  const markMove = (marker: string, content: string) =>
    fs.writeFileString(`${marker}.tmp`, content).pipe(
      Effect.andThen(fs.rename(`${marker}.tmp`, marker)),
      Effect.mapError(error =>
        Store.failed(`The update could not write ${marker}: ${error.message}`, 'Nothing moved. Make that directory writable, then Update.'),
      ),
    )

  /**
   * One at a time over the checkout, for the whole process: a second press would take the first one's marker for a cut
   * update, and a build would read files a move is rewriting.
   */
  const alone = <A, E, R>(effect: Effect.Effect<A, E, R>) => (bundle === null ? effect : bundle.treeLock.withPermits(1)(effect))

  const pointAt = `point Update NOTREcode at the checkout with \`notre config set plugin-manager.updates '{"checkout":"<directory>"}'\``

  /** Whether git sees a work tree there: an unpacked release or a copied directory is not one, and git's error is no answer. */
  const isWorkTree = (directory: string) =>
    provide(run({ command: 'git', args: ['rev-parse', '--is-inside-work-tree'], cwd: directory })).pipe(
      Effect.map(result => result.exitCode === 0),
      Effect.orElseSucceed(() => false),
    )

  /** Why the configured checkout cannot be read at all, with the setting that names it; `null` when it can. */
  const missingOf = (directory: string) =>
    Effect.gen(function* () {
      if (!(yield* fs.exists(directory).pipe(Effect.orElseSucceed(() => false)))) return `${directory} does not exist: ${pointAt}.`
      if (!(yield* isWorkTree(directory)))
        return `${directory} is not a git checkout, so there is nothing to fetch there: ${pointAt}, or run \`notre upgrade\` for this kind of install.`

      return null
    })

  const status = Effect.fn('checkout updates read')(function* () {
    if (options.checkout === null) return unavailableStatus(notCheckout)
    const missing = yield* missingOf(options.checkout)
    if (missing !== null) return unavailableStatus(missing)
    return yield* statusIn(options.checkout, false)
  })

  /**
   * One fetch at a time per checkout, shared by everyone who asks while it runs: the land watcher and a person's Check for
   * updates must not run two `jj git fetch`es on one repository, where the second fails on the lock the first holds. The
   * run itself is `shared`'s detached one, so a caller going away cannot kill a fetch that is rewriting refs.
   */
  const fetching = yield* ToCompletion.slots<void, PluginOperationFailed>()

  /** `jj git fetch` updates jj's view and the colocated git refs together; a bare `git fetch` would leave jj to import them. */
  const fetchIn = (directory: string) =>
    Effect.flatMap(vcsOf(directory), vcs =>
      vcs === 'jj'
        ? writeRefs({
            command: 'jj',
            args: ['--no-pager', '--color=never', 'git', 'fetch', '--remote', options.remote, '--branch', options.branch],
            cwd: directory,
            timeout: Duration.infinity,
          })
        : writeRefs({ command: 'git', args: ['fetch', '--quiet', options.remote, options.branch], cwd: directory, timeout: Duration.infinity }),
    )

  /**
   * Whether jj and git both already name the commit the remote's branch points at now. The question goes to the remote, so
   * the answer is never an old one, and it takes no lock: a `jj git fetch` that brings nothing still holds the lock every
   * workspace of the repository waits on. Git is asked too: a jj that found git's refs locked fetched without telling it.
   */
  const upToDate = (directory: string) =>
    Effect.gen(function* () {
      const branch = `${JSON.stringify(options.branch)}@${JSON.stringify(options.remote)}`
      const [remote, inGit, inJj] = yield* Effect.all(
        [
          git(directory, ['ls-remote', '--exit-code', options.remote, `refs/heads/${options.branch}`]),
          git(directory, ['rev-parse', '--verify', '--quiet', `refs/remotes/${tracking}`]),
          provide(
            text({
              command: 'jj',
              args: ['--ignore-working-copy', '--no-pager', '--color=never', 'log', '--no-graph', '-r', branch, '-T', 'commit_id'],
              cwd: directory,
            }),
          ),
        ],
        { concurrency: 'unbounded' },
      )
      const at = remote.split('\t')[0]?.trim() ?? ''

      return at !== '' && inGit.trim() === at && inJj.trim() === at
      // No answer is no reason to skip: the fetch then says what is wrong.
    }).pipe(Effect.orElseSucceed(() => false))

  /**
   * `fetchIn` through `fetching`, unless a jj checkout already has the newest commit: `true` when it joined a run already
   * going. A caller waits two minutes at most, while the key stays taken until the fetch itself ends, so a slow one never
   * gets a second beside it.
   */
  const sharedFetch = Effect.fnUntraced(function* (directory: string) {
    if ((yield* vcsOf(directory)) === 'jj' && (yield* upToDate(directory))) return false

    return yield* ToCompletion.shared(fetching, directory, fetchIn(directory)).pipe(
      Effect.timeoutOption('2 minutes'),
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.fail(Store.failed('The fetch did not finish in two minutes and is left to finish', stillRunning)),
          onSome: ([, joined]) => Effect.succeed(joined),
        }),
      ),
    )
  })

  const fetch = Effect.fn('checkout updates fetch')(function* () {
    if (options.checkout === null) return unavailableStatus(notCheckout)
    const missing = yield* missingOf(options.checkout)
    if (missing !== null) return unavailableStatus(missing)
    yield* sharedFetch(options.checkout)
    return yield* statusIn(options.checkout, true)
  })

  /**
   * The install (when the lockfile changed) and the build, in order, after the checkout moved. A step that fails stops
   * the rest: the update stays applied, and `next` names the failed step onward for a person to run by hand. `installed`
   * runs once the checkout and its dependencies agree, before the build: a failed build leaves the source whole.
   */
  const finish = (directory: string, installs: boolean, builds: boolean, installed: Effect.Effect<void, PluginOperationFailed>) =>
    Effect.gen(function* () {
      const hasBuild = builds && (yield* fs.exists(path.join(directory, buildScript)).pipe(Effect.orElseSucceed(() => false)))
      const steps = [...(installs ? [install] : []), ...(hasBuild ? [build] : [])]
      const ran: globalThis.Array<string> = []
      if (!installs) yield* installed
      for (const [index, step] of steps.entries()) {
        const [command = '', ...args] = step
        const line = step.join(' ')
        const failure =
          buildLater && step === build && bundle !== null
            ? yield* bundle.buildNow({ yielding: false })
            : yield* provide(run({ command, args, cwd: directory, timeout: '10 minutes' })).pipe(
                Effect.match({
                  onFailure: error => error.message,
                  onSuccess: output =>
                    output.exitCode === 0
                      ? null
                      : `${line} exited with ${output.exitCode}: ${(output.stderr || output.stdout).split('\n').slice(-5).join('\n')}`,
                }),
              )
        if (failure !== null) return { ran, problem: failure, next: [...steps.slice(index).map(rest => `cd ${directory} && ${rest.join(' ')}`), restart] }
        ran.push(line)
        if (step === install) yield* installed
      }

      return { ran, problem: null, next: [restart] }
    })

  /** The paths that differ between two commits; `null` when git cannot name them: every reader then treats them as touching everything. */
  const filesBetween = (directory: string, from: string, to: string) =>
    git(directory, ['diff', '--name-only', from, to]).pipe(
      Effect.map((listing): ReadonlyArray<string> | null => listing.split('\n').filter(line => line !== '')),
      Effect.orElseSucceed(() => null),
    )

  /**
   * Whether the packages of the checked-out lockfile are not installed yet: the lockfile is still being written, or pnpm
   * finished no install since. An install that runs now looks the same as one nobody started.
   */
  const owesInstall = Effect.fn('checkout install owed')(function* (directory: string, files: ReadonlyArray<string> | null) {
    if (files !== null && !files.includes('pnpm-lock.yaml')) return false
    const lockfile = path.join(directory, 'pnpm-lock.yaml')
    if (!(yield* fs.exists(lockfile).pipe(Effect.orElseSucceed(() => false)))) return false
    const written = yield* provide(run({ command: 'git', args: ['diff', '--quiet', 'HEAD', '--', 'pnpm-lock.yaml'], cwd: directory }))
    if (written.exitCode !== 0) return true
    const changedAt = (file: string) =>
      fs.stat(file).pipe(
        Effect.map(info => Option.match(info.mtime, { onNone: () => 0, onSome: date => date.getTime() })),
        Effect.orElseSucceed(() => 0),
      )
    const installs = yield* Effect.forEach(installRecords, name => changedAt(path.join(directory, 'node_modules', name)))

    return Math.max(...installs) < (yield* changedAt(lockfile))
  })

  /**
   * Takes a move this server did not make (`notre-update`, or `jj new main@origin` by hand) as if it were its own update.
   * Only a server that stays on its revision needs it: no file event reaches it. It waits until the packages, and a command
   * that must match the server, are those of the new commit; local revisions on top of the branch are a person's work.
   */
  const followOutside = Effect.fn('checkout outside move')(function* (input: { readonly moved: Moved }) {
    const none: OutsideMove = { kind: 'none' }
    const directory = options.checkout
    const taken = directory === null ? undefined : takenIn(directory)
    if (directory === null || taken === undefined) return none
    const head = yield* git(directory, ['rev-parse', 'HEAD'])
    if (head === taken) return none
    const landed = yield* provide(run({ command: 'git', args: ['merge-base', '--is-ancestor', head, `refs/remotes/${tracking}`], cwd: directory }))
    if (landed.exitCode !== 0) return none
    const waits = (reason: string, action: string): OutsideMove => ({
      kind: 'waits',
      hold: { reason: `The checkout moved to ${head.slice(0, 8)} and the server still runs ${taken.slice(0, 8)}. ${reason}`, action },
    })
    const { marker, script } = yield* cutMoveOf(directory)
    if (script !== null)
      return waits('The update that moved it did not finish.', `Run \`sh ${marker}\`: it finishes the update, and the server follows by itself.`)
    const files = yield* filesBetween(directory, taken, head)
    if (yield* owesInstall(directory, files))
      return waits('Its packages are not installed.', `Run \`cd ${directory} && ${install.join(' ')}\`: the server follows by itself once it ends.`)
    const stale = buildLater && bundle !== null && (yield* bundle.exists) ? yield* bundle.stale : null
    if (bundle !== null && stale !== null && (yield* bundle.mustMatch(stale)))
      return waits('The `notre` command is not built for it.', `Run \`${bundle.line}\`: the server follows by itself once it ends.`)
    yield* take(directory, head)
    if (files !== null) yield* input.moved({ directory, files })
    const answer: OutsideMove = { kind: 'taken', move: { from: taken, to: head, files, problem: null } }

    return answer
  })

  /**
   * `moved` hears the paths the update changed as soon as the checkout moved, before the install and the build: a `--hot`
   * server serves a plugin-only land from them without waiting for a bundle it does not run. With `buildLater`, a change to
   * what the command and the server say to each other is heard only after the build, so the server never speaks it first.
   */
  const apply = Effect.fn('checkout update apply')(function* (input?: { readonly moved?: Moved | undefined }) {
    if (options.checkout === null) return yield* Store.failed(notCheckout, 'Run `notre upgrade` for this kind of install.')
    const directory = options.checkout
    const missing = yield* missingOf(directory)
    if (missing !== null) return yield* Store.failed(missing, 'Set plugin-manager.updates.checkout to the NOTREcode checkout, then Check for updates.')
    // A build that outlived the server that started it still reads this tree.
    const building = buildLater && bundle !== null ? yield* bundle.running : null
    if (building !== null)
      return yield* Store.failed(
        'The `notre` command is still being built from this checkout, so nothing moved.',
        `Update again in a minute. If no build runs, delete ${building}.`,
      )
    // An update decides on the branch as it is now, never on the last fetch: a stale view said "already at" over new lands.
    // A fetch this one joined may have started before the newest land, so the update takes its own right after it.
    if (yield* sharedFetch(directory)) yield* sharedFetch(directory)
    // A move an earlier process did not finish is finished first, install included, by the script it left.
    const { marker, script: cut } = yield* cutMoveOf(directory)
    if (cut !== null) {
      const repaired = yield* provide(run({ command: 'sh', args: [marker], cwd: directory, timeout: '10 minutes', writes: true }))
      if (repaired.exitCode !== 0)
        return yield* Store.failed(
          `An earlier update was cut short and could not be finished: ${repaired.stderr || repaired.stdout}`,
          `Fix what it names, then Update again, or finish it by hand: sh ${marker}`,
        )
    }
    const before = yield* statusIn(directory, true)
    if (before.behind === 0 && cut === null)
      return yield* Store.failed(`The checkout is already at ${tracking}.`, 'Nothing landed since: there is nothing to apply.')
    if (before.blocked !== null) return yield* Store.failed(before.blocked, before.commands.join(' && '))
    const head = yield* git(directory, ['rev-parse', 'HEAD'])
    const from = (cut === null ? null : CutMove.fromOf(cut)) ?? head
    const vcs = before.checkout?.vcs ?? 'git'
    // A move from outside that this server has not taken yet belongs to this update, its missing install included.
    const taken = takenIn(directory)
    const missed = taken === undefined || taken === from ? [] : yield* filesBetween(directory, taken, from)
    const installs = before.installs || (yield* owesInstall(directory, missed))
    if (before.behind > 0) {
      const to = yield* git(directory, ['rev-parse', `refs/remotes/${tracking}`])
      yield* markMove(marker, CutMove.script({ directory, marker, vcs, from: head, to, install: installs ? install : null, lockWait: options.lockWait }))
      // jj moves its working copy onto the fetched trunk itself; under jj a git fast-forward would leave it to reconcile.
      // Both name the revision the marker does, whatever another workspace fetches in between.
      yield* ToCompletion.run(
        vcs === 'jj'
          ? writeRefs({ command: 'jj', args: ['new', ...undescribed, to], cwd: directory })
          : writeRefs({ command: 'git', args: ['merge', '--ff-only', '--quiet', to], cwd: directory }),
      )
    }
    const reached = yield* git(directory, ['rev-parse', 'HEAD'])
    const files = yield* filesBetween(directory, taken ?? from, reached)
    const stale = buildLater && bundle !== null ? yield* bundle.stale : null
    const postponed = cut === null && buildLater && (stale === null || bundle === null || !(yield* bundle.mustMatch(stale)))
    const heard = input?.moved !== undefined && files !== null ? input.moved({ directory, files }) : Effect.void
    const buildsFirst = buildLater && !postponed
    if (!buildsFirst) yield* heard
    const unmark = fs
      .remove(marker, { force: true })
      .pipe(Effect.mapError(error => Store.failed(`The update could not remove ${marker}: ${error.message}`, `Finish it by hand: sh ${marker}`)))
    const finished = yield* finish(directory, before.behind > 0 && installs, !postponed, Effect.andThen(unmark, take(directory, reached)))
    if (buildsFirst) yield* heard
    const after = yield* statusIn(directory, false)

    const applied: UpdateApplied = {
      from: from.slice(0, before.checkout?.head.length ?? 8),
      to: after.checkout?.head ?? '',
      count: cut === null ? before.behind : Number(yield* git(directory, ['rev-list', '--count', `${from}..HEAD`])),
      files,
      ran: finished.ran,
      problem: finished.problem,
      next: finished.next,
      status: after,
    }

    return applied
  })

  /**
   * Builds the command an update left for later, at the lowest priority and with the checkout to itself: `null` once it
   * matches the checkout, else what went wrong. The build runs to its end whoever asked: cut while it publishes, it would
   * leave no command at all.
   */
  const buildCommand =
    bundle === null
      ? Effect.succeed(null)
      : ToCompletion.run(alone(Effect.flatMap(bundle.stale, stale => (stale === null ? Effect.succeed(null) : bundle.buildNow({ yielding: true })))))

  /** Whether a build could start: none runs, and no update was cut in the middle of its move. */
  const canBuildCommand =
    bundle === null || options.checkout === null
      ? Effect.succeed(false)
      : Effect.zipWith(
          bundle.running,
          Effect.orElseSucceed(cutMoveOf(options.checkout), () => null),
          (running, cut) => running === null && cut !== null && cut.script === null,
        )

  /** What this installation runs, and how far the built command is behind the checkout, read anew on each ask. */
  const versionNow = Effect.gen(function* () {
    const running = yield* version
    const stale = bundle === null ? null : yield* bundle.stale
    // A checkout whose command was never built has none to be older.
    if (bundle === null || stale === null || !(yield* bundle.exists)) return running
    const next = buildLater
      ? `It is built again by itself once updates pause and memory is free. To build it now: ${bundle.line}`
      : `Build it again: ${bundle.line}`

    return { ...running, command: { commit: stale.commit, behind: stale.behind, next } }
  })

  /** The checkout a keep or a drop acts on, with its local changes as a person's check would see them. */
  const changesIn = Effect.fn('checkout changes read')(function* () {
    if (options.checkout === null) return yield* Store.failed(notCheckout, 'Run `notre upgrade` for this kind of install.')
    const directory = options.checkout
    const missing = yield* missingOf(directory)
    if (missing !== null) return yield* Store.failed(missing, 'Set plugin-manager.updates.checkout to the NOTREcode checkout, then Check for updates.')
    const vcs = yield* vcsOf(directory)
    const files = yield* changedFiles(vcs, directory, true)
    if (files.length === 0) return yield* Store.failed('The checkout has no local changes.', 'Check for updates, then Update.')

    return { directory, vcs, files }
  })

  /**
   * Sets the local changes aside without dropping any: jj describes the working-copy revision and starts an empty one on
   * its parent, so the changes stay a revision of their own beside it; git stashes them.
   */
  const keep = Effect.fn('checkout changes keep')(function* () {
    const { directory, vcs, files } = yield* changesIn()
    const message = 'wip: local changes set aside to update NOTREcode'
    if (vcs === 'jj') {
      const jj = (args: ReadonlyArray<string>) => provide(text({ command: 'jj', args: ['--no-pager', '--color=never', ...args], cwd: directory }))
      const kept = yield* jj(['log', '--no-graph', '-r', '@', '-T', 'change_id.short(12)'])
      yield* jj(['describe', '-m', message])
      yield* jj(['new', ...undescribed, '@-'])
      const result: LocalChangesKept = { files, kept, reapply: `jj squash --from ${kept} --into @`, status: yield* statusIn(directory, false) }

      return result
    }
    yield* git(directory, ['stash', 'push', '--quiet', '-m', message])
    const kept = yield* git(directory, ['rev-parse', '--short=8', 'stash@{0}'])
    const result: LocalChangesKept = { files, kept: `stash ${kept}`, reapply: `git stash apply ${kept}`, status: yield* statusIn(directory, false) }

    return result
  })

  /** Drops the local changes, only with `confirm`: without it, the files it would drop and nothing else. */
  const drop = Effect.fn('checkout changes drop')(function* (input: { readonly confirm?: boolean | undefined }) {
    const { directory, vcs, files } = yield* changesIn()
    if (input.confirm !== true) {
      const preview: LocalChangesDropped = { applied: false, files, status: yield* statusIn(directory, false) }

      return preview
    }
    yield* vcs === 'jj'
      ? provide(text({ command: 'jj', args: ['--no-pager', '--color=never', 'restore'], cwd: directory }))
      : git(directory, ['restore', '--staged', '--worktree', '--', ...files])
    const dropped: LocalChangesDropped = { applied: true, files, status: yield* statusIn(directory, false) }

    return dropped
  })

  /**
   * A fetch or an update here may have moved refs: a nudge to compare them again, never an event of its own, since a fetch
   * that brought nothing, or a build that finished after the checkout already moved, changes nothing `status` reads.
   */
  const refsTouched = yield* PubSub.unbounded<void>()
  const touchingRefs = <A, E>(effect: Effect.Effect<A, E>) => Effect.tap(effect, () => PubSub.publish(refsTouched, undefined))
  /** Local changes set aside or dropped here: the working copy moved, which no ref shows. */
  const workingCopyChanged = yield* PubSub.unbounded<void>()
  const changingWorkingCopy = <A, E>(effect: Effect.Effect<A, E>) => Effect.tap(effect, () => PubSub.publish(workingCopyChanged, undefined))

  /** The two commits the counts in `status` come from; `''` while either cannot be read. */
  const countedFrom = (checkout: string) => git(checkout, ['rev-parse', 'HEAD', `refs/remotes/${tracking}`]).pipe(Effect.orElseSucceed(() => ''))

  /**
   * What `status` reads moves when a ref does: the remote branch on a fetch (this server's, or another workspace's of the
   * same repository), HEAD and the local branch on a commit or an update. Git writes each through a lock file renamed
   * into place, which every platform's watcher reports. A shared repository rewrites refs all the time (jj writes HEAD
   * on every operation of every workspace, other bookmarks and keep refs move), so a move counts only when HEAD or the
   * tracked branch now names another commit. A checkout git cannot read has no refs to follow.
   */
  const refsWritten = (checkout: string): Stream.Stream<unknown> =>
    Stream.unwrap(
      Effect.map(git(checkout, ['rev-parse', '--path-format=absolute', '--git-common-dir']), output => {
        const common = output.trim()
        const topLevel = new Set(['HEAD', 'FETCH_HEAD', 'packed-refs'])
        // A ref that moved before the watchers were on wrote nothing they saw: one count once they are.
        return Stream.mergeAll({ concurrency: 'unbounded' })([
          fs.watch(path.join(common, 'refs'), { recursive: true }),
          fs.watch(common).pipe(Stream.filter(event => topLevel.has(path.basename(event.path)))),
          Stream.make(undefined),
        ])
      }),
    ).pipe(
      Stream.catchCause(cause =>
        Stream.fromEffectDrain(
          Effect.logWarning('plugin-manager: the checkout refs are not watched; installation.watch follows only fetches and updates run here', cause),
        ),
      ),
    )

  const refsMoved = (checkout: string): Stream.Stream<void> =>
    Stream.merge(refsWritten(checkout), Stream.fromPubSub(refsTouched)).pipe(
      Stream.debounce('200 millis'),
      Stream.mapEffect(() => countedFrom(checkout)),
      stream => Stream.concat(Stream.fromEffect(countedFrom(checkout)), stream),
      Stream.changes,
      Stream.drop(1),
      Stream.as(undefined),
    )

  const changes = Stream.merge(Stream.fromPubSub(workingCopyChanged), options.checkout === null ? Stream.empty : refsMoved(options.checkout)).pipe(
    Stream.debounce('200 millis'),
    Stream.mapEffect(() => Effect.map(Clock.currentTimeMillis, at => ({ at }))),
  )

  return {
    status,
    readyToRestart: alone(
      Effect.gen(function* () {
        if (options.checkout === null || bundle === null) return true
        if ((yield* cutMoveOf(options.checkout)).script !== null) return false

        return (yield* bundle.stale) === null
      }).pipe(Effect.orElseSucceed(() => false)),
    ),
    fetch: () => touchingRefs(fetch()),
    apply: (input?: { readonly moved?: Moved | undefined }) => touchingRefs(alone(apply(input))),
    followOutside: (input: { readonly moved: Moved }) => alone(followOutside(input)),
    keep: () => changingWorkingCopy(keep()),
    drop: (input: { readonly confirm?: boolean | undefined }) => changingWorkingCopy(drop(input)),
    changes,
    history,
    version: () => versionNow,
    commandBundle: bundle === null ? null : { stale: bundle.stale, canBuild: canBuildCommand, build: buildCommand },
  }
})

const versionOf = (
  commit: string | null,
  releasedAt: string | null,
  source: InstallationVersion['source'],
  repository: string | null,
): InstallationVersion => ({
  version: notrecodeVersion,
  commit,
  commitUrl: commit === null || repository === null ? null : `${repository}/commit/${commit}`,
  releasedAt,
  source,
})

/** The checkout this code runs from, or `null` for a release or npm install. */
const runningCheckout = checkoutOf(import.meta.url)

export class CheckoutUpdate {
  static readonly make = makeCheckoutUpdate
  static readonly running = runningCheckout
  static readonly webRepository = webRepository
}
