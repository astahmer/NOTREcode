import { contribute, type Contribution } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { threadsGet } from '@notrecode/threads/contracts'
import { Effect, Exit, type FileSystem, type Path } from 'effect'
import type { GitCommandFailed, JjCommandFailed } from './command-errors.ts'
import type { Workspace, WorkspaceNotFound, WorkspaceStorageFailure } from './contracts.ts'
import {
  FolderRefused,
  folderCommit,
  folderPullRequest,
  folderPush,
  folderStatus,
  type FolderBusy,
  type FolderFile,
  type FolderStatus,
} from './folder-vcs-contracts.ts'
import type { Git } from './git.ts'
import type { Jj } from './jj.ts'
import { makeKeptRead } from './known-answer.ts'
import { ForgeReads, type makePullRequestPublisher } from './pull-requests.ts'

/**
 * Git and jj for one project folder a thread works in directly: read its state, commit exactly the files the person
 * saw, push without force. It never removes, resets, rebases or lands anything; every write first reads the state and
 * refuses a conflict or a half-done git operation with the one next step.
 */

/** One repository found from a folder: its root and the system that owns it. */
export interface FolderRepository {
  readonly root: string
  readonly vcs: 'git' | 'jj'
}

export interface FolderVcsDependencies {
  readonly git: Git
  readonly jj: Jj
  readonly fs: FileSystem.FileSystem
  readonly path: Path.Path
  /** A jj repository (colocated or not) reads through jj; off, only git is asked. */
  readonly jjBackend: boolean
}

const refused = (message: string, hint: string) => new FolderRefused({ message, hint })

/** A failed command as a refusal: the command's own words, then its hint. */
const commandRefusal = (error: GitCommandFailed | JjCommandFailed) =>
  refused(`${error.command} failed: ${error.stderr.trim().split('\n')[0] ?? ''}`.trim(), error.hint)

/** A git half-done operation and the marker git leaves in its directory while it waits. */
const busyMarkers: ReadonlyArray<readonly [FolderBusy, ReadonlyArray<string>]> = [
  ['rebase', ['rebase-merge', 'rebase-apply']],
  ['merge', ['MERGE_HEAD']],
  ['cherry-pick', ['CHERRY_PICK_HEAD']],
  ['revert', ['REVERT_HEAD']],
  ['bisect', ['BISECT_LOG']],
]

const busyHints = {
  rebase: 'Finish the rebase in a terminal (`git rebase --continue`) or stop it (`git rebase --abort`), then look again.',
  merge: 'Finish the merge in a terminal (`git commit`) or stop it (`git merge --abort`), then look again.',
  'cherry-pick': 'Finish the cherry-pick in a terminal (`git cherry-pick --continue`) or stop it (`git cherry-pick --abort`), then look again.',
  revert: 'Finish the revert in a terminal (`git revert --continue`) or stop it (`git revert --abort`), then look again.',
  bisect: 'End the bisect in a terminal (`git bisect reset`), then look again.',
} satisfies Record<FolderBusy, string>

/**
 * `git status --porcelain=v2 --branch -z --untracked-files=all` as branch, upstream, ahead, behind and files. A rename's
 * record is followed by its old path as a record of its own.
 */
const parseGitStatus = (output: string) => {
  const records = output.split('\u0000')
  const files: Array<FolderFile> = []
  let branch: string | null = null
  let upstream: string | null = null
  let ahead = 0
  let behind = 0
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index] ?? ''
    if (record.length === 0) continue
    if (record.startsWith('# branch.head ')) {
      const head = record.slice('# branch.head '.length)
      branch = head === '(detached)' ? null : head
    } else if (record.startsWith('# branch.upstream ')) upstream = record.slice('# branch.upstream '.length)
    else if (record.startsWith('# branch.ab ')) {
      const [plus, minus] = record.slice('# branch.ab '.length).split(' ')
      ahead = Math.abs(Number.parseInt(plus ?? '0', 10)) || 0
      behind = Math.abs(Number.parseInt(minus ?? '0', 10)) || 0
    } else if (record.startsWith('? ')) files.push({ path: record.slice(2), change: 'untracked', from: null })
    else if (record.startsWith('1 ') || record.startsWith('2 ') || record.startsWith('u ')) {
      const fields = record.split(' ')
      const kind = fields[0]
      const xy = fields[1] ?? '..'
      const before = kind === '1' ? 8 : kind === '2' ? 9 : 10
      const path = fields.slice(before).join(' ')
      if (kind === 'u') files.push({ path, change: 'conflicted', from: null })
      else if (kind === '2') {
        index += 1
        files.push({ path, change: 'renamed', from: records[index] ?? null })
      } else files.push({ path, change: xy.includes('D') ? 'deleted' : xy.includes('A') ? 'added' : 'modified', from: null })
    }
  }
  return { branch, upstream, ahead, behind, files }
}

const jjChanges = new Map<string, FolderFile['change']>([
  ['A', 'added'],
  ['M', 'modified'],
  ['D', 'deleted'],
  ['R', 'renamed'],
  ['C', 'added'],
])

/** `jj diff --summary` as files; a rename reads `R dir/{old => new}` or `R {old => new}`. */
const parseJjSummary = (output: string): ReadonlyArray<FolderFile> =>
  output
    .split('\n')
    .filter(line => line.length > 2)
    .map(line => {
      const change = jjChanges.get(line[0] ?? '') ?? 'modified'
      const rest = line.slice(2)
      const braces = /^(.*)\{(.*) => (.*)\}(.*)$/.exec(rest)
      if (braces !== null) {
        const [, head = '', from = '', to = '', tail = ''] = braces
        const join = (middle: string) => `${head}${middle}${tail}`.replaceAll('//', '/')
        return { path: join(to), change, from: join(from) }
      }
      const arrow = rest.split(' => ')
      if (arrow.length === 2) return { path: arrow[1] ?? rest, change, from: arrow[0] ?? null }
      return { path: rest, change, from: null }
    })

/** A string as a jj revset or fileset literal. */
const jjString = (value: string) => `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`

/** Every path a commit of `files` has to name: a rename needs its old path too, or the old file stays. */
const pathsOf = (files: ReadonlyArray<FolderFile>) => [...new Set(files.flatMap(file => (file.from === null ? [file.path] : [file.path, file.from])))]

const sameFiles = (seen: ReadonlyArray<string>, files: ReadonlyArray<FolderFile>) => {
  const now = new Set(files.map(file => file.path))
  const shown = new Set(seen)
  return now.size === shown.size && [...now].every(file => shown.has(file))
}

const stateOf = (files: ReadonlyArray<FolderFile>, busy: FolderBusy | null, conflicted: boolean): Pick<FolderStatus, 'state' | 'hint'> => {
  if (busy !== null) return { state: 'busy', hint: busyHints[busy] }
  if (conflicted || files.some(file => file.change === 'conflicted'))
    return { state: 'conflicts', hint: 'Resolve the conflicted files in your editor (git: then `git add` each), then look again.' }
  return { state: files.length === 0 ? 'clean' : 'changes', hint: null }
}

/** Terminal escape sequences (colors, cursor moves, titles) and the other control characters a remote may print. */
// oxlint-disable-next-line no-control-regex -- these are exactly the characters to remove
const terminalEscapes = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[@-_]|[\u0000-\u0008\u000b-\u001f\u007f]/gu

/** The most of a remote's own words a refusal repeats. */
const remoteWordsLimit = 300

const remoteWords = (text: string) => {
  const clean = text.replace(terminalEscapes, '').replace(/\s+/gu, ' ').trim()

  return clean.length > remoteWordsLimit ? `${clean.slice(0, remoteWordsLimit - 1).trimEnd()}…` : clean
}

const fetchFirst = 'Fetch in a terminal (`git fetch`, jj: `jj git fetch`), bring the remote’s commits into your branch, then push again: this never forces.'

/**
 * Why a push failed, from git's or jj's own words: a remote that moved gets the fetch hint; a remote that declined (a
 * hook, a protected branch) is quoted, its `remote:` lines first, else the reason git or jj gives; anything else keeps
 * the first error line.
 */
/** A failed push as a person reads it: whether the remote moved, declined or something else went wrong. */
interface PushRefusal {
  readonly kind: 'moved' | 'declined' | 'other'
  readonly message: string
  readonly hint: string
}

const parsePushRefusal = (output: string): PushRefusal => {
  const lines = output.replace(terminalEscapes, '').split('\n')
  if (/\((?:fetch first|non-fast-forward)\)|unexpectedly moved on the remote|stale info/u.test(output))
    return { kind: 'moved', message: 'The push was refused: the remote’s branch moved to commits you do not have.', hint: fetchFirst }
  if (/remote rejected|hook declined|\(reason: /u.test(output)) {
    const said = lines
      .filter(line => line.trim().startsWith('remote:'))
      .map(line =>
        line
          .trim()
          .replace(/^remote:/u, '')
          .trim(),
      )
      .filter(line => line.length > 0)
    const reason = lines
      .filter(line => /remote rejected|\(reason: /u.test(line))
      .map(line => /\((?:reason: )?([^()]+)\)\s*$/u.exec(line)?.[1])
      .find(found => found !== undefined)
    const words = remoteWords(said.length > 0 ? said.join(' ') : (reason ?? 'no reason given'))

    return { kind: 'declined', message: `The remote declined the push: ${words}`, hint: 'Fix what the remote names, then push again: this never forces.' }
  }
  const first = lines.find(line => /rejected|error/iu.test(line)) ?? output

  return {
    kind: 'other',
    message: `The push was refused: ${remoteWords(first)}`,
    hint: 'Read the words above: the remote may need credentials, then push again.',
  }
}

/** The status readers, one per version control system, and the reader of a failed push. */
export class FolderStatusParse {
  static readonly git = parseGitStatus
  static readonly jj = parseJjSummary
  static readonly pushRefusal = parsePushRefusal
}

export const makeFolderVcs = ({ git, jj, fs, path, jjBackend }: FolderVcsDependencies) => {
  /** The repository a folder is in: jj when it is jj's and the jj backend is on, else git. */
  const locate = Effect.fn('folder locate')(function* (folder: string) {
    if (jjBackend) {
      const root = yield* jj.root({ cwd: folder }).pipe(Effect.option)
      if (root._tag === 'Some') return { root: root.value, vcs: 'jj' } satisfies FolderRepository
    }
    const top = yield* git.answer(['rev-parse', '--show-toplevel'], { cwd: folder }).pipe(Effect.mapError(commandRefusal))
    if (top.exitCode === 0) return { root: top.stdout.trim(), vcs: 'git' } satisfies FolderRepository
    return yield* refused(`${folder} is not in a git or jj repository.`, 'Start one in a terminal (`git init` or `jj git init`), then look again.')
  })

  const gitBusy = Effect.fn('folder git busy')(function* (root: string) {
    const gitDir = yield* git.text(['rev-parse', '--absolute-git-dir'], { cwd: root })
    for (const [busy, markers] of busyMarkers)
      for (const marker of markers) if (yield* fs.exists(path.join(gitDir, marker)).pipe(Effect.orElseSucceed(() => false))) return busy

    return null
  })

  const gitStatus = (repository: FolderRepository) =>
    Effect.gen(function* () {
      const output = yield* git.text(['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=all'], {
        cwd: repository.root,
        untrimmed: true,
      })
      const parsed = parseGitStatus(output)
      const busy = yield* gitBusy(repository.root)
      const state = stateOf(parsed.files, busy, false)
      const hint = state.hint ?? (parsed.branch === null ? 'Check out a branch in a terminal (`git switch <branch>`) before committing or pushing.' : null)

      return { root: repository.root, vcs: 'git', ...parsed, busy, ...state, hint } satisfies FolderStatus
    })

  /** The single bookmark of the working copy's parent, which a jj folder commits onto and pushes: a workspace's own read. */
  const jjBookmark = (root: string) => ForgeReads.branch({ git, jj }, { vcs: 'jj', path: root, repos: [] })

  const jjCount = (root: string, revset: string) =>
    Effect.map(jj.text(['log', '--no-graph', '-r', revset, '-T', '"x"'], { cwd: root, ignoreWorkingCopy: true }), marks => marks.length)

  const jjRemote = (bookmark: string) => `remote_bookmarks(exact:${jjString(bookmark)}, exact:"origin")`
  const jjLocal = (bookmark: string) => `bookmarks(exact:${jjString(bookmark)})`

  const jjStatus = (repository: FolderRepository) =>
    Effect.gen(function* () {
      const root = repository.root
      // The one read that records the working copy: the files listed are the ones on disk now.
      const files = parseJjSummary(yield* jj.text(['diff', '--summary', '-r', '@'], { cwd: root }))
      const conflicted = (yield* jj.text(['log', '--no-graph', '-r', '@', '-T', 'conflict'], { cwd: root, ignoreWorkingCopy: true })) === 'true'
      const branch = yield* jjBookmark(root)
      const tracked = branch === null ? 0 : yield* jjCount(root, jjRemote(branch))
      const upstream = branch !== null && tracked > 0 ? `origin/${branch}` : null
      const ahead = upstream === null || branch === null ? 0 : yield* jjCount(root, `${jjRemote(branch)}..${jjLocal(branch)}`)
      const behind = upstream === null || branch === null ? 0 : yield* jjCount(root, `${jjLocal(branch)}..${jjRemote(branch)}`)
      const state = stateOf(files, null, conflicted)
      const hint = state.hint ?? (branch === null ? 'Name the revision to push in a terminal (`jj bookmark create <name> -r @-`), then look again.' : null)

      return { root, vcs: 'jj', branch, upstream, ahead, behind, files, busy: null, ...state, hint } satisfies FolderStatus
    })

  const status = (repository: FolderRepository): Effect.Effect<FolderStatus, FolderRefused> => {
    const read: Effect.Effect<FolderStatus, GitCommandFailed | JjCommandFailed> = repository.vcs === 'jj' ? jjStatus(repository) : gitStatus(repository)
    return read.pipe(Effect.mapError(commandRefusal), Effect.withSpan('folder status', { attributes: { vcs: repository.vcs } }))
  }

  /** A write refuses a folder in the middle of something: a conflict or a half-done git operation. */
  const writable = (found: FolderStatus) =>
    found.state === 'busy' || found.state === 'conflicts'
      ? Effect.fail(
          refused(
            found.state === 'busy' ? `A ${found.busy ?? 'git operation'} is in progress in ${found.root}.` : `${found.root} has conflicts.`,
            found.hint ?? '',
          ),
        )
      : Effect.void

  const commit = Effect.fn('folder commit')(function* (
    repository: FolderRepository,
    input: { readonly message: string; readonly files: ReadonlyArray<string> },
  ) {
    const found = yield* status(repository)
    yield* writable(found)
    if (found.files.length === 0) return yield* refused(`${found.root} has nothing to commit.`, 'Change a file first, then look again.')
    if (!sameFiles(input.files, found.files))
      return yield* refused('The folder’s changed files are not the ones you saw, so nothing was committed.', 'Look at the changed files again, then commit.')
    const paths = pathsOf(found.files)
    const root = repository.root
    if (repository.vcs === 'git') {
      if (found.branch === null) return yield* refused(`${root} has no branch checked out.`, found.hint ?? '')
      yield* git.text(['add', '-A', '--', ...paths.map(file => `:(literal)${file}`)], { cwd: root }).pipe(Effect.mapError(commandRefusal))
      yield* git.text(['commit', '--quiet', '-m', input.message], { cwd: root }).pipe(Effect.mapError(commandRefusal))
      const head = yield* git.text(['rev-parse', 'HEAD'], { cwd: root }).pipe(Effect.mapError(commandRefusal))
      return { commit: head, branch: found.branch, files: found.files.map(file => file.path) }
    }
    yield* jj
      .text(['commit', '-m', input.message, '--', ...paths.map(file => `root-file:${jjString(file)}`)], { cwd: root })
      .pipe(Effect.mapError(commandRefusal))
    // The bookmark git would have advanced: it moves forward only (jj refuses a sideways or backwards move).
    if (found.branch !== null)
      yield* jj.text(['bookmark', 'move', found.branch, '--to', '@-'], { cwd: root, ignoreWorkingCopy: true }).pipe(Effect.mapError(commandRefusal))
    const made = yield* jj
      .text(['log', '--no-graph', '-r', '@-', '-T', 'commit_id'], { cwd: root, ignoreWorkingCopy: true })
      .pipe(Effect.mapError(commandRefusal))

    return { commit: made, branch: found.branch, files: found.files.map(file => file.path) }
  })

  const push = Effect.fn('folder push')(function* (repository: FolderRepository) {
    const found = yield* status(repository)
    yield* writable(found)
    const branch = found.branch
    if (branch === null) return yield* refused(`${found.root} has no branch to push.`, found.hint ?? '')
    const root = repository.root
    if (repository.vcs === 'git') {
      const upstream = yield* git
        .answer(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'], { cwd: root })
        .pipe(Effect.mapError(commandRefusal))
      const remoteOf = yield* git.answer(['config', '--get', `branch.${branch}.remote`], { cwd: root }).pipe(Effect.mapError(commandRefusal))
      const mergeOf = yield* git.answer(['config', '--get', `branch.${branch}.merge`], { cwd: root }).pipe(Effect.mapError(commandRefusal))
      const tracked = upstream.exitCode === 0 && remoteOf.exitCode === 0 && mergeOf.exitCode === 0
      if (!tracked) {
        const origin = yield* git.answer(['remote', 'get-url', 'origin'], { cwd: root }).pipe(Effect.mapError(commandRefusal))
        if (origin.exitCode !== 0)
          return yield* refused(`${root} has no origin remote to push to.`, 'Add one in a terminal (`git remote add origin <address>`), then push again.')
      }
      const remote = tracked ? remoteOf.stdout.trim() : 'origin'
      const target = tracked ? mergeOf.stdout.trim() : `refs/heads/${branch}`
      const args = ['push', ...(tracked ? [] : ['--set-upstream']), remote, `refs/heads/${branch}:${target}`]
      const pushed = yield* git.answer(args, { cwd: root }).pipe(Effect.mapError(commandRefusal))
      const output = [pushed.stdout, pushed.stderr]
        .map(stream => stream.trim())
        .filter(stream => stream.length > 0)
        .join('\n')
      if (pushed.exitCode !== 0) {
        const why = parsePushRefusal(output)

        return yield* refused(why.message, why.hint)
      }
      return { branch, upstream: `${remote}/${target.replace(/^refs\/heads\//, '')}`, output }
    }
    // jj pushes a bookmark that moved sideways with a lease; a folder push never does, so it first asks whether the
    // remote's commit is still under the local one.
    const remote = jjRemote(branch)
    const sideways = refused(`origin/${branch} moved to commits your ${branch} does not have.`, fetchFirst)
    // After a fetch jj marks a bookmark that went two ways as conflicted: only its local entry can be.
    const marks = yield* jj
      .text(['bookmark', 'list', '-T', 'if(conflict, "c", "")', `exact:${branch}`], { cwd: root, ignoreWorkingCopy: true })
      .pipe(Effect.mapError(commandRefusal))
    if (marks.includes('c')) return yield* sideways
    if ((yield* jjCount(root, remote).pipe(Effect.mapError(commandRefusal))) > 0) {
      const under = yield* jjCount(root, `${remote} & ::${jjLocal(branch)}`).pipe(Effect.mapError(commandRefusal))
      if (under === 0) return yield* sideways
    }
    // A remote that moved or declined is read like git's; any other failure keeps jj's own first line and hint.
    const output = yield* jj.report(['git', 'push', '--remote', 'origin', '--bookmark', `exact:${branch}`], { cwd: root }).pipe(
      Effect.mapError(error => {
        const why = parsePushRefusal(error.stderr)

        return why.kind === 'other' ? commandRefusal(error) : refused(why.message, why.hint)
      }),
    )

    return { branch, upstream: `origin/${branch}`, output }
  })

  /** The branch a pull request merges into when none is named: the remote's default branch, else `main`. */
  const defaultBase = Effect.fn('folder default base')(function* (repository: FolderRepository) {
    const root = repository.root
    if (repository.vcs === 'jj') {
      const trunk = yield* jj
        .text(['bookmark', 'list', '-r', 'trunk()', '-T', 'name ++ "\\n"'], { cwd: root, ignoreWorkingCopy: true })
        .pipe(Effect.orElseSucceed(() => ''))
      return (
        trunk
          .split('\n')
          .find(name => name.trim().length > 0)
          ?.trim() ?? 'main'
      )
    }
    const head = yield* git.answer(['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'], { cwd: root }).pipe(Effect.option)

    return head._tag === 'Some' && head.value.exitCode === 0 ? head.value.stdout.trim().replace(/^origin\//, '') : 'main'
  })

  return { locate, status, commit, push, defaultBase }
}

export interface FolderVcsContributionDependencies extends FolderVcsDependencies {
  /** The thread's own workspace record: a thread that has one is refused, so these actions never reach its project folder. */
  readonly load: (thread: string) => Effect.Effect<Workspace, WorkspaceNotFound | WorkspaceStorageFailure>
  readonly publisher: ReturnType<typeof makePullRequestPublisher>
}

const quoted = (value: string) => `'${value.replaceAll("'", "'\\''")}'`

/** `folder.status`, `folder.commit`, `folder.push` and `folder.pullRequest` for a thread with no workspace of its own. */
export const folderVcsContributions = (deps: FolderVcsContributionDependencies): ReadonlyArray<Contribution> => {
  const folderVcs = makeFolderVcs(deps)

  /** The project folder the thread works in directly, refused for a thread that has its own workspace or no folder. */
  const folderOf = Effect.fn('folder of thread')(function* (thread: string) {
    const recorded = yield* deps.load(thread).pipe(Effect.exit)
    if (Exit.isSuccess(recorded))
      return yield* refused(
        `Thread ${thread} works in its own workspace (${recorded.value.path}), not in the project folder.`,
        `Use the workspace's own actions: \`notre workspaces pr open ${quoted(thread)} --title <title> --confirm\` or \`notre workspaces integrate ${quoted(thread)}\`.`,
      )
    if (recorded.cause.reasons.some(reason => reason._tag === 'Fail' && reason.error._tag === 'WorkspaceStorageFailure'))
      return yield* refused('The workspace records could not be read.', 'Run `notre doctor` to see why, then look again.')
    const kernel = yield* Kernel
    const read = yield* kernel.invoke(threadsGet, { thread }).pipe(Effect.exit)
    const project = Exit.isSuccess(read) ? read.value.project : null
    if (project === null || !deps.path.isAbsolute(project))
      return yield* refused(`Thread ${thread} has no project folder.`, 'Start the thread in a project folder, then look again.')

    return project
  })

  // A status read starts git or jj: it answers within a second with the fresh state, else the last known one and its age,
  // else "not known yet", and the read goes on behind the answer.
  const keptStatus = makeKeptRead((folder: string) => Effect.flatMap(folderVcs.locate(folder), folderVcs.status))

  const repositoryOf = (thread: string) => Effect.flatMap(folderOf(thread), folderVcs.locate)

  return [
    contribute(folderStatus).impl({
      name: 'folder-status',
      run: input =>
        Effect.gen(function* () {
          const folder = yield* folderOf(input.thread)
          const last = yield* keptStatus(folder)

          return last === null
            ? { folder, state: 'unknown' as const, checkedAt: null, status: null }
            : { folder, state: 'known' as const, checkedAt: last.at, status: last.value }
        }),
    }),
    contribute(folderCommit).impl({
      name: 'folder-commit',
      run: input => Effect.flatMap(repositoryOf(input.thread), repository => folderVcs.commit(repository, input)),
    }),
    contribute(folderPush).impl({
      name: 'folder-push',
      run: input => Effect.flatMap(repositoryOf(input.thread), folderVcs.push),
    }),
    contribute(folderPullRequest).impl({
      name: 'folder-pull-request',
      run: input =>
        Effect.gen(function* () {
          const publisher = deps.publisher
          const repository = yield* repositoryOf(input.thread)
          const found = yield* folderVcs.status(repository)
          const head = found.branch
          if (head === null) return yield* refused(`${found.root} has no branch to publish.`, found.hint ?? '')
          if (found.upstream === null || found.ahead > 0)
            return yield* refused(
              found.upstream === null ? `${head} was never pushed.` : `${head} has ${found.ahead} commit(s) its upstream lacks.`,
              'Push it first, then open the pull request.',
            )
          const base = input.base ?? (yield* folderVcs.defaultBase(repository))
          const workspace: Workspace = {
            thread: input.thread,
            project: repository.root,
            name: repository.root,
            path: repository.root,
            base,
            vcs: repository.vcs,
            createdAt: 0,
            repos: [],
          }
          const remote = yield* publisher.originOf(workspace).pipe(Effect.catch(error => Effect.fail(commandRefusal(error))))
          const opened = publisher
            .forgeOf(remote)
            .pipe(Effect.flatMap(({ forge, target }) => publisher.open({ forge, target, workspace, head, base, title: input.title, body: input.body })))
          return yield* opened.pipe(Effect.mapError(error => refused(error.message, error.hint)))
        }).pipe(Effect.withSpan('folder pull request open')),
    }),
  ]
}
