import { captureProcess } from '@notrecode/kernel/bounded-output'
import { checkoutOf } from '@notrecode/kernel/checkout'
import { ToCompletion } from '@notrecode/kernel/command-to-completion'
import { Clock, Duration, Effect, FileSystem, Option, Path, PubSub, Stream } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import { notrecodeVersion, sourceRepository } from '@notrecode/runtime-contracts/build-stamp'
import type {
  IncomingRevision,
  PluginOperationFailed,
  InstallationVersion,
  LocalChangesDropped,
  LocalChangesKept,
  RestartPlan,
  UpdateApplied,
  UpdateCheckout,
  UpdateStatus,
} from './contracts.ts'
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

const gitHint = 'Check that git is installed and that the checkout is a git repository (`git status` in it), then try again.'

/** Runs a program in the checkout, never a shell, and never on a terminal prompt: a credential ask fails instead of hanging. */
const run = Effect.fn('checkout command')(function* (options: {
  readonly command: string
  readonly args: ReadonlyArray<string>
  readonly cwd: string
  readonly timeout?: Duration.Input
}) {
  const result = yield* captureProcess({
    command: options.command,
    args: options.args,
    cwd: options.cwd,
    env: { GIT_TERMINAL_PROMPT: '0' },
    timeout: options.timeout ?? '30 seconds',
    maxBytes: maxOutputBytes,
  }).pipe(Effect.mapError(error => Store.failed(`${options.command} could not run: ${error.message}`, gitHint)))
  if (result.timedOut) return yield* Store.failed(`${options.command} ${options.args[0] ?? ''} did not finish in time`, gitHint)

  const output: Output = { exitCode: result.exitCode ?? -1, stdout: result.stdout.trim(), stderr: result.stderr.trim() }
  return output
})

/** stdout of a command that must succeed. */
const text = (options: { readonly command: string; readonly args: ReadonlyArray<string>; readonly cwd: string; readonly timeout?: Duration.Input }) =>
  Effect.flatMap(run(options), output =>
    output.exitCode === 0
      ? Effect.succeed(output.stdout)
      : Effect.fail(Store.failed(`${options.command} ${options.args.join(' ')} exited with ${output.exitCode}: ${output.stderr || output.stdout}`, gitHint)),
  )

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
  /** The build that runs after every update of a checkout that holds the CLI's build script: what `notre-update` builds. */
  readonly build?: ReadonlyArray<string>
  /** When the server restarts by itself onto commits the checkout holds and it does not run yet. */
  readonly restartPlan?: Effect.Effect<RestartPlan | null> | undefined
}) {
  const install = options.install ?? ['pnpm', 'install', '--frozen-lockfile']
  const build = options.build ?? ['node', buildScript, '--no-binaries']
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const provide = <A, E>(effect: Effect.Effect<A, E, ChildProcessSpawner.ChildProcessSpawner>) =>
    Effect.provideService(effect, ChildProcessSpawner.ChildProcessSpawner, spawner)
  const tracking = `${options.remote}/${options.branch}`

  const git = (cwd: string, args: ReadonlyArray<string>) => provide(text({ command: 'git', args, cwd }))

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
    const args = ['diff', '--name-only', '-r', '@', ...(snapshot ? [] : ['--ignore-working-copy'])]
    return provide(text({ command: 'jj', args, cwd: directory })).pipe(
      Effect.map(output => output.split('\n').filter(line => line.length > 0)),
      // A server whose PATH has no jj still sees the edits git sees against the working copy's parent.
      Effect.catch(() => viaGit),
    )
  }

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
   * The build stamp when a release binary carries one, else the checkout's own HEAD; `unknown` when neither answers.
   * Read on the first ask and kept: a checkout that moves later does not change the code this process already runs.
   */
  const readVersion = Effect.fn('notrecode version read')(function* () {
    const stamped = globalThis.NOTRE_SOURCE_COMMIT
    // A release binary has no checkout: the repository it was built from, as its build stamp names it.
    if (stamped !== undefined) return versionOf(stamped, globalThis.NOTRE_SOURCE_TIME ?? null, 'build', sourceRepository)
    if (options.checkout === null || (yield* missingOf(options.checkout)) !== null) return versionOf(null, null, 'unknown', null)
    const line = yield* git(options.checkout, ['log', '-1', `--format=%H${field}%cI`, 'HEAD']).pipe(Effect.option)
    const [commit = '', time = ''] = Option.getOrElse(line, () => '')
      .trim()
      .split(field)
    const repository = yield* repositoryOf(options.checkout)

    return /^[0-9a-f]{40,64}$/u.test(commit) ? versionOf(commit, time === '' ? null : time, 'checkout', repository) : versionOf(null, null, 'unknown', null)
  })

  const version = yield* Effect.cached(readVersion())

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
      const changed = behind === 0 ? [] : yield* changedFiles(vcs, directory, snapshot)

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
        canApply: behind > 0 && blocked === null,
        blocked,
        changed,
        commands,
        unavailable: null,
      } satisfies UpdateStatus
    })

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
        ? provide(
            text({
              command: 'jj',
              args: ['--no-pager', '--color=never', 'git', 'fetch', '--remote', options.remote, '--branch', options.branch],
              cwd: directory,
              timeout: '2 minutes',
            }),
          )
        : provide(text({ command: 'git', args: ['fetch', '--quiet', options.remote, options.branch], cwd: directory, timeout: '2 minutes' })),
    )

  const fetch = Effect.fn('checkout updates fetch')(function* () {
    if (options.checkout === null) return unavailableStatus(notCheckout)
    const missing = yield* missingOf(options.checkout)
    if (missing !== null) return unavailableStatus(missing)
    yield* ToCompletion.shared(fetching, options.checkout, fetchIn(options.checkout))
    return yield* statusIn(options.checkout, true)
  })

  /**
   * The install (when the lockfile changed) and the build, in order, after the checkout moved. A step that fails stops
   * the rest: the update stays applied, and `next` names the failed step onward for a person to run by hand.
   */
  const finish = (directory: string, installs: boolean) =>
    Effect.gen(function* () {
      const hasBuild = yield* fs.exists(path.join(directory, buildScript)).pipe(Effect.orElseSucceed(() => false))
      const steps = [...(installs ? [install] : []), ...(hasBuild ? [build] : [])]
      const ran: Array<string> = []
      for (const [index, step] of steps.entries()) {
        const [command = '', ...args] = step
        const line = step.join(' ')
        const outcome = yield* provide(run({ command, args, cwd: directory, timeout: '10 minutes' })).pipe(Effect.result)
        const failure =
          outcome._tag === 'Failure'
            ? outcome.failure.message
            : outcome.success.exitCode === 0
              ? null
              : `${line} exited with ${outcome.success.exitCode}: ${(outcome.success.stderr || outcome.success.stdout).split('\n').slice(-5).join('\n')}`
        if (failure !== null) return { ran, problem: failure, next: [...steps.slice(index).map(rest => `cd ${directory} && ${rest.join(' ')}`), restart] }
        ran.push(line)
      }

      return { ran, problem: null, next: [restart] }
    })

  /**
   * `moved` hears the paths the update changed as soon as the checkout moved, before the install and the build: a `--hot`
   * server serves a plugin-only land from them without waiting for a bundle it does not run.
   */
  const apply = Effect.fn('checkout update apply')(function* (input?: {
    readonly moved?: ((input: { readonly directory: string; readonly files: ReadonlyArray<string> }) => Effect.Effect<void>) | undefined
  }) {
    if (options.checkout === null) return yield* Store.failed(notCheckout, 'Run `notre upgrade` for this kind of install.')
    const directory = options.checkout
    const missing = yield* missingOf(directory)
    if (missing !== null) return yield* Store.failed(missing, 'Set plugin-manager.updates.checkout to the NOTREcode checkout, then Check for updates.')
    // An update decides on the branch as it is now, never on the last fetch: a stale view said "already at" over new lands.
    // A fetch this one joined may have started before the newest land, so the update takes its own right after it.
    const first = yield* ToCompletion.shared(fetching, directory, fetchIn(directory))
    if (first[1]) yield* ToCompletion.shared(fetching, directory, fetchIn(directory))
    const before = yield* statusIn(directory, true)
    if (before.behind === 0) return yield* Store.failed(`The checkout is already at ${tracking}.`, 'Nothing landed since: there is nothing to apply.')
    if (before.blocked !== null) return yield* Store.failed(before.blocked, before.commands.join(' && '))
    // jj moves its working copy onto the fetched trunk itself; under jj a git fast-forward would leave it to reconcile.
    yield* ToCompletion.run(
      before.checkout?.vcs === 'jj'
        ? provide(text({ command: 'jj', args: ['new', `${options.branch}@${options.remote}`], cwd: directory }))
        : git(directory, ['merge', '--ff-only', '--quiet', tracking]),
    )
    const from = before.checkout?.head ?? ''
    // Unknown when git cannot name them: every reader then treats the land as touching everything.
    const files = yield* git(directory, ['diff', '--name-only', from, 'HEAD']).pipe(
      Effect.map((listing): ReadonlyArray<string> | null => listing.split('\n').filter(line => line !== '')),
      Effect.orElseSucceed(() => null),
    )
    if (input?.moved !== undefined && files !== null) yield* input.moved({ directory, files })
    const finished = yield* finish(directory, before.installs)
    const after = yield* statusIn(directory, false)

    const applied: UpdateApplied = {
      from,
      to: after.checkout?.head ?? '',
      count: before.behind,
      files,
      ran: finished.ran,
      problem: finished.problem,
      next: finished.next,
      status: after,
    }
    return applied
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
      yield* jj(['new', '@-'])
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
        return Stream.merge(
          fs.watch(path.join(common, 'refs'), { recursive: true }),
          fs.watch(common).pipe(Stream.filter(event => topLevel.has(path.basename(event.path)))),
        )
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
    fetch: () => touchingRefs(fetch()),
    apply: (input?: { readonly moved?: ((input: { readonly directory: string; readonly files: ReadonlyArray<string> }) => Effect.Effect<void>) | undefined }) =>
      touchingRefs(apply(input)),
    keep: () => changingWorkingCopy(keep()),
    drop: (input: { readonly confirm?: boolean | undefined }) => changingWorkingCopy(drop(input)),
    changes,
    version: () => version,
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
