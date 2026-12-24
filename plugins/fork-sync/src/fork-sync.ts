import { checkoutOf } from '@notrecode/kernel/checkout'
import { ToCompletion } from '@notrecode/kernel/command-to-completion'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { type Duration, Effect, FileSystem, Option, Path, type PlatformError, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { type ForkRemote, type ForkStatus, ForkSyncFailed, type SyncDone, type SyncMethod, type SyncPreview, type UpstreamRevision } from './contracts.ts'
import { ForkRules } from './fork-rules.ts'
import { canonicalUpstream } from './settings.ts'

/**
 * A notrecode fork against its upstream (owner round 26; GitHub's Sync fork: "N commits ahead of, M behind upstream:main",
 * Compare, Update branch, and a pull request instead when it conflicts). Reads go through the git store under the
 * checkout, which a jj checkout keeps too, so one reader serves both; the sync itself is a merge for git and a rebase of
 * the working copy for jj. Nothing here pushes, restarts or resolves a conflict.
 */

const decoder = new TextDecoder()
const field = '\u001f'
const record = '\u001e'
/** The changelog lists this many upstream revisions; `behind` still counts every one. */
const listed = 200
const restart = 'notre serve   # the new build takes the port over; turns in progress finish first'
const hint = 'Check that git (and jj for a jj checkout) is installed and that the checkout is a repository, then try again.'

const failed = (message: string, next = hint) => new ForkSyncFailed({ message, hint: next })

interface Output {
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
}

const collect = (stream: Stream.Stream<Uint8Array, PlatformError.PlatformError>) =>
  Stream.runFold(
    stream,
    () => '',
    (text, chunk) => text + decoder.decode(chunk),
  )

/** Runs a program in the checkout, never a shell, never on a terminal prompt: a credential ask fails instead of hanging. */
const run = (options: { readonly command: string; readonly args: ReadonlyArray<string>; readonly cwd: string; readonly timeout: Duration.Input }) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const once = Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(
          ChildProcess.make(options.command, options.args, {
            cwd: options.cwd,
            env: { GIT_TERMINAL_PROMPT: '0' },
            extendEnv: true,
            stdin: 'ignore',
            forceKillAfter: '1 second',
          }),
        )
        return yield* Effect.all([handle.exitCode, collect(handle.stdout), collect(handle.stderr)], { concurrency: 'unbounded' })
      }),
    ).pipe(Effect.mapError(error => failed(`${options.command} could not run: ${error.message}`)))
    // jj records the working copy on every call here, and these git commands move refs: past the timeout they are left to
    // finish, because a killed one leaves the repository locked for everyone.
    const writes = options.command === 'jj' || ['fetch', 'merge', 'remote'].includes(options.args[0] ?? '')
    const result = yield* (writes ? ToCompletion.within(once, options.timeout) : Effect.timeoutOption(once, options.timeout)).pipe(
      Effect.flatMap(
        Option.match({
          onNone: () => Effect.fail(failed(`${options.command} ${options.args[0] ?? ''} did not finish in time`)),
          onSome: Effect.succeed,
        }),
      ),
    )

    const [exitCode, stdout, stderr] = result
    const output: Output = { exitCode: Number(exitCode), stdout: stdout.trim(), stderr: stderr.trim() }
    return output
  }).pipe(Effect.withSpan(`${options.command} run`, { attributes: { subcommand: options.args[0] ?? '' } }))

const ok = (output: Output, label: string) =>
  output.exitCode === 0 ? Effect.succeed(output.stdout) : Effect.fail(failed(`${label} exited with ${output.exitCode}: ${output.stderr || output.stdout}`))

const parseLog = (output: string): ReadonlyArray<UpstreamRevision> =>
  output
    .split(record)
    .map(entry => entry.trim())
    .filter(entry => entry.length > 0)
    .flatMap(entry => {
      const [commit, at, author, subject] = entry.split(field)
      if (commit === undefined || at === undefined || author === undefined || subject === undefined) return []
      return [{ commit, short: commit.slice(0, 8), subject, author, at: Number(at) * 1000, ...ForkRules.kindOf(subject) }]
    })

/** `git remote -v`: one row per remote, its fetch url. */
const parseRemotes = (output: string): ReadonlyArray<ForkRemote> =>
  output
    .split('\n')
    .map(line => /^(?<name>\S+)\s+(?<url>\S+)\s+\(fetch\)$/u.exec(line.trim())?.groups)
    .flatMap(groups => (groups?.['name'] === undefined || groups['url'] === undefined ? [] : [{ name: groups['name'], url: groups['url'] }]))

/** How a sync brings the fork forward: nothing to do, a fast-forward, a git merge or a jj rebase. */
const methodOf = (input: { readonly behind: number; readonly ahead: number; readonly vcs: 'git' | 'jj' }): SyncMethod => {
  if (input.behind === 0) return 'up-to-date'
  if (input.ahead === 0) return 'fast-forward'
  return input.vcs === 'jj' ? 'rebase' : 'merge'
}

/** The one command a sync runs for its method. */
const commandFor = (input: { readonly method: SyncMethod; readonly upstream: string; readonly jjUpstream: string }) => {
  if (input.method === 'rebase') return `jj rebase -b @ -d ${input.jjUpstream}`
  if (input.method === 'fast-forward') return `git merge --ff-only ${input.upstream}`
  return `git merge --no-edit ${input.upstream}`
}

/** Why the sync cannot run now, in the order a person would fix it; `null` when it can. */
const blockerOf = (input: { readonly status: ForkStatus; readonly dirty: boolean; readonly conflicts: ReadonlyArray<string> }) => {
  const tracking = `${input.status.upstream.remote}/${input.status.upstream.branch}`
  if (!input.status.fetched) return input.status.next ?? 'Fetch upstream first.'
  if (input.status.behind === 0) return `Already up to date with ${tracking}.`
  if (input.dirty) return 'The checkout has uncommitted edits: commit or stash them (`git stash`), then sync.'
  if (input.conflicts.length > 0)
    return `${TextKit.plural({ count: input.conflicts.length, one: 'file' })} would conflict: ${input.conflicts.join(', ')}. Sync by hand with the commands below and resolve them.`
  return null
}

interface ForkSyncConfig {
  readonly checkout: string | null
  readonly upstreamRemote: string
  readonly upstreamUrl: string
  readonly branch: string
  readonly suggestOnRelease: boolean
  readonly suggestOnSecurity: boolean
  readonly suggestAfterChanges: number
}

/** The reader and syncer of one checkout (`null`: notrecode runs from none, and the plugin is off). */
const makeForkSync = Effect.fn('fork sync make')(function* (config: ForkSyncConfig) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  /** Every jj call is scripted here, once: never a pager, never color, and never a snapshot it does not ask for. */
  const exec = (command: string, cwd: string, args: ReadonlyArray<string>, timeout: Duration.Input = '30 seconds') =>
    Effect.provideService(
      run({ command, args: command === 'jj' ? ['--no-pager', '--color=never', ...args] : args, cwd, timeout }),
      ChildProcessSpawner.ChildProcessSpawner,
      spawner,
    )
  const text = (command: string, cwd: string, args: ReadonlyArray<string>, timeout: Duration.Input = '30 seconds') =>
    Effect.flatMap(exec(command, cwd, args, timeout), output => ok(output, `${command} ${args.join(' ')}`))

  /**
   * Where the checkout is, which VCS drives it, its git store and the revision it holds (jj: the working copy, or its parent while empty).
   * `lastSnapshot` reads what jj last recorded: a query runs at every page load, and a snapshot there writes an operation into the checkout.
   */
  const repositoryOf = (directory: string, options?: { readonly lastSnapshot: boolean }) =>
    Effect.gen(function* () {
      const jj = yield* fs.exists(path.join(directory, '.jj')).pipe(Effect.orElseSucceed(() => false))
      const gitDir = jj
        ? yield* text('jj', directory, ['--ignore-working-copy', 'git', 'root'])
        : yield* text('git', directory, ['rev-parse', '--absolute-git-dir'])
      const head = jj
        ? yield* text('jj', directory, [
            ...(options?.lastSnapshot === true ? ['--ignore-working-copy'] : []),
            'log',
            '--no-graph',
            '-r',
            'coalesce(@ ~ empty(), @-)',
            '-T',
            'commit_id',
          ])
        : yield* text('git', directory, ['rev-parse', 'HEAD'])

      const store = (args: ReadonlyArray<string>) => exec('git', directory, [`--git-dir=${gitDir}`, ...args])
      return {
        directory,
        vcs: jj ? ('jj' as const) : ('git' as const),
        head,
        store,
        storeText: (args: ReadonlyArray<string>) => Effect.flatMap(store(args), out => ok(out, `git ${args[0] ?? ''}`)),
      }
    })
  type Repository = Effect.Success<ReturnType<typeof repositoryOf>>

  const handCommands = (repository: Repository, upstream: { readonly remote: string; readonly present: boolean }) => {
    const add = upstream.present
      ? []
      : [repository.vcs === 'jj' ? `jj git remote add ${upstream.remote} ${config.upstreamUrl}` : `git remote add ${upstream.remote} ${config.upstreamUrl}`]
    return repository.vcs === 'jj'
      ? [
          `cd ${repository.directory}`,
          ...add,
          `jj git fetch --remote ${upstream.remote}`,
          `jj rebase -b @ -d ${config.branch}@${upstream.remote}`,
          'pnpm install',
          restart,
        ]
      : [`cd ${repository.directory}`, ...add, `git fetch ${upstream.remote}`, `git merge ${upstream.remote}/${config.branch}`, 'pnpm install', restart]
  }

  const offStatus = (next: string): ForkStatus => ({
    kind: 'none',
    checkout: null,
    remotes: [],
    upstream: { remote: config.upstreamRemote, url: config.upstreamUrl, branch: config.branch, present: false },
    fetched: false,
    ahead: 0,
    behind: 0,
    base: null,
    releases: [],
    changes: [],
    userVisible: 0,
    due: false,
    reasons: [],
    next,
    commands: [],
  })

  const notCheckout =
    'This notrecode does not run from a checkout, so there is no fork to sync. Point it at one with `notre config set fork-sync.checkout <directory>`.'

  /** The checkout, or why there is none in the person's words. */
  const located = Effect.gen(function* () {
    if (config.checkout === null) return Option.none<string>()
    const exists = yield* fs.exists(config.checkout).pipe(Effect.orElseSucceed(() => false))

    return exists ? Option.some(config.checkout) : Option.none<string>()
  })

  const statusOf = (repository: Repository) =>
    Effect.gen(function* () {
      const remotes = parseRemotes(yield* repository.storeText(['remote', '-v']))
      const upstream = ForkRules.classify({ remotes, upstreamRemote: config.upstreamRemote, upstreamUrl: config.upstreamUrl })
      const url = remotes.find(remote => remote.name === upstream.remote)?.url ?? config.upstreamUrl
      const tracking = `refs/remotes/${upstream.remote}/${config.branch}`
      const known = upstream.present ? yield* repository.store(['rev-parse', '--verify', '--quiet', tracking]) : null
      const base = {
        kind: upstream.kind,
        checkout: { directory: repository.directory, vcs: repository.vcs, head: repository.head.slice(0, 8) },
        remotes,
        upstream: { remote: upstream.remote, url, branch: config.branch, present: upstream.present },
        commands: handCommands(repository, upstream),
      }
      if (known === null || known.exitCode !== 0) {
        const next = upstream.present
          ? `${upstream.remote}/${config.branch} is not fetched yet: \`notre fork fetch\` fetches it.`
          : `Upstream is not a remote here yet: \`notre fork fetch\` adds ${url} as ${upstream.remote} and fetches it.`
        return { ...offStatus(next), ...base } satisfies ForkStatus
      }
      const up = known.stdout
      const [ahead = 0, behind = 0] = (yield* repository.storeText(['rev-list', '--left-right', '--count', `${repository.head}...${up}`]))
        .split(/\s+/u)
        .map(Number)
      const merged = yield* repository.store(['merge-base', repository.head, up])
      const releases = ForkRules.releases(
        behind === 0
          ? []
          : (yield* repository.storeText(['tag', '--merged', up, '--no-merged', repository.head, '--sort=-creatordate'])).split('\n').filter(tag => tag !== ''),
      )
      const changes =
        behind === 0
          ? []
          : parseLog(
              yield* repository.storeText([
                'log',
                '--no-merges',
                `--max-count=${listed}`,
                `--format=%H${field}%ct${field}%an${field}%s${record}`,
                `${repository.head}..${up}`,
              ]),
            )

      const userVisible = changes.filter(change => change.visible).length
      const reasons = ForkRules.suggest({
        behind,
        releases,
        security: changes.filter(change => change.kind === 'security').length,
        userVisible,
        onRelease: config.suggestOnRelease,
        onSecurity: config.suggestOnSecurity,
        afterChanges: config.suggestAfterChanges,
      })
      return {
        ...base,
        fetched: true,
        ahead,
        behind,
        base: merged.exitCode === 0 ? merged.stdout.slice(0, 8) : null,
        releases,
        changes,
        userVisible,
        due: reasons.length > 0,
        reasons,
        next: null,
      } satisfies ForkStatus
    })

  const status = Effect.fn('fork status read')(function* () {
    const directory = yield* located
    if (Option.isNone(directory)) return offStatus(config.checkout === null ? notCheckout : `${config.checkout} does not exist. ${notCheckout}`)
    return yield* statusOf(yield* repositoryOf(directory.value, { lastSnapshot: true }))
  })

  const fetch = Effect.fn('fork fetch')(function* () {
    const directory = yield* located
    if (Option.isNone(directory)) return offStatus(notCheckout)
    const repository = yield* repositoryOf(directory.value)
    const before = yield* statusOf(repository)
    const remote = before.upstream.remote
    if (!before.upstream.present)
      yield* repository.vcs === 'jj'
        ? text('jj', repository.directory, ['git', 'remote', 'add', remote, config.upstreamUrl])
        : text('git', repository.directory, ['remote', 'add', remote, config.upstreamUrl])
    // `jj git fetch` updates jj's view and the git refs together; a bare `git fetch` would leave jj to import them.
    yield* repository.vcs === 'jj'
      ? text('jj', repository.directory, ['git', 'fetch', '--remote', remote, '--branch', config.branch], '2 minutes')
      : text('git', repository.directory, ['fetch', '--quiet', '--tags', remote, config.branch], '2 minutes')
    return yield* statusOf(yield* repositoryOf(repository.directory))
  })

  /** The sync's plan and why it cannot run, read from the store without touching the checkout. */
  const previewOf = (repository: Repository, current: ForkStatus) =>
    Effect.gen(function* () {
      const remote = current.upstream.remote
      const method = methodOf({ behind: current.behind, ahead: current.ahead, vcs: repository.vcs })
      const up = `refs/remotes/${remote}/${config.branch}`
      const changed =
        current.behind === 0 || current.base === null
          ? []
          : (yield* repository.storeText(['diff', '--name-only', current.base, up])).split('\n').filter(line => line !== '')
      // git's merge-tree merges in memory: exit 1 lists the conflicted files after the tree id, and nothing is written.
      const merged =
        current.behind === 0 || current.ahead === 0
          ? null
          : yield* repository.store(['merge-tree', '--write-tree', '--name-only', '--no-messages', repository.head, up])
      if (merged !== null && merged.exitCode > 1) return yield* Effect.fail(failed(`git merge-tree exited with ${merged.exitCode}: ${merged.stderr}`))
      const conflicts =
        merged === null || merged.exitCode === 0
          ? []
          : merged.stdout
              .split('\n')
              .slice(1)
              .filter(line => line !== '')
      const dirty = repository.vcs === 'git' && (yield* text('git', repository.directory, ['status', '--porcelain', '--untracked-files=no'])) !== ''

      const blocked = blockerOf({ status: current, dirty, conflicts })
      const plan = method === 'up-to-date' ? [] : [commandFor({ method, upstream: `${remote}/${config.branch}`, jjUpstream: `${config.branch}@${remote}` })]
      const preview: SyncPreview = {
        method,
        ahead: current.ahead,
        behind: current.behind,
        files: changed.length,
        installs: changed.includes('pnpm-lock.yaml'),
        conflicts,
        blocked,
        plan: [...plan, ...(changed.includes('pnpm-lock.yaml') ? ['pnpm install'] : [])],
      }
      return preview
    })

  const preview = Effect.fn('fork sync preview')(function* () {
    const directory = yield* located
    if (Option.isNone(directory)) return yield* Effect.fail(failed(notCheckout, 'Set fork-sync.checkout to a NOTREcode checkout.'))
    const repository = yield* repositoryOf(directory.value)
    return yield* previewOf(repository, yield* statusOf(repository))
  })

  const sync = Effect.fn('fork sync apply')(function* () {
    const directory = yield* located
    if (Option.isNone(directory)) return yield* Effect.fail(failed(notCheckout, 'Set fork-sync.checkout to a NOTREcode checkout.'))
    const repository = yield* repositoryOf(directory.value)
    const before = yield* statusOf(repository)
    const plan = yield* previewOf(repository, before)
    if (plan.blocked !== null) return yield* Effect.fail(failed(plan.blocked, before.commands.join(' && ')))
    const remote = before.upstream.remote
    if (repository.vcs === 'jj') yield* text('jj', repository.directory, ['rebase', '-b', '@', '-d', `${config.branch}@${remote}`])
    else if (plan.method === 'fast-forward') yield* text('git', repository.directory, ['merge', '--ff-only', '--quiet', `${remote}/${config.branch}`])
    else yield* text('git', repository.directory, ['merge', '--no-edit', '--quiet', `${remote}/${config.branch}`])
    const after = yield* statusOf(yield* repositoryOf(repository.directory))

    const done: SyncDone = {
      method: plan.method,
      from: before.checkout?.head ?? '',
      to: after.checkout?.head ?? '',
      count: before.behind,
      next: [...(plan.installs ? [`cd ${repository.directory} && pnpm install`] : []), restart],
      status: after,
    }
    return done
  })

  return { status, fetch, preview, sync }
})

/** The checkout this code runs from, or `null` for a release or npm install. */
const runningCheckout = checkoutOf(import.meta.url)

export class ForkSync {
  static readonly make = makeForkSync
  static readonly running = runningCheckout
  static readonly canonical = canonicalUpstream
}
