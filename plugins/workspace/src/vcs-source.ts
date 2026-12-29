import { contribute, type Contribution, type EachContribution } from '@notrecode/kernel/contribution'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { CurrentInvocation, Participants } from '@notrecode/kernel/invocation'
import { invoke, type Kernel } from '@notrecode/kernel/kernel-service'
import { leftoversDisown, leftoversOwn, leftoversOwnerGone } from '@notrecode/leftovers/contracts'
import { Clock, Effect, Exit, type FileSystem, Match, Option, type Path, Schema, Semaphore } from 'effect'
import { GitCommandFailed } from './command-errors.ts'
import { workspaceRepos, workspacesGet } from './contracts.ts'
import { fileAtContribution } from './file-at.ts'
import { FileChanges } from './file-changes.ts'
import type { Git } from './git.ts'
import type { Jj } from './jj.ts'
import { makePullRequestFetch } from './pull-request-fetch.ts'
import { type ForgeReads, tokenForge } from './pull-request-forge.ts'
import { type VcsKind, VcsPathNotFound, type VcsRepositoryNotFound, VcsRevisionNotFound, VcsUnsupported } from './vcs-contracts.ts'
import { type GitTarget, SnapshotCache, snapshotStore } from './vcs-snapshot.ts'
import {
  type CodeSource,
  PullRequestProviderMissing,
  type PullRequestRefs,
  type SnapshotOwner,
  type SourceFile,
  type SourceOrigin,
  type SourceRevision,
  VcsSideMissing,
  VcsSnapshotFailed,
  VcsSourceMultiRepo,
  vcsPullRequestList,
  vcsPullRequestRefs,
  vcsResolveSource,
  vcsSnapshot,
  vcsSnapshotRelease,
  vcsSourceTrust,
} from './vcs-source-contracts.ts'

/** git's empty tree: the base a source with no base side (a `File`, a root revision) is diffed against. */
const emptyTree = '4b825dc642cb6eb9a060e54bf8d69288fbee4904'

/** jj's virtual root commit, which no git store holds: a parent that is it means the revision has no base. */
const isRootCommit = (commitId: string) => /^0+$/.test(commitId)

const defaultFileLimit = 3000

/** A change set's file list over a whole monorepo: far above the runners' 64 KiB default. */
const diffOutputBytes = 32 * 1024 * 1024

/** How often a snapshot call looks for exports whose owners are all gone. */
const sweepEveryMs = 10 * 60 * 1000

/**
 * How long an owner with no thread (a panel or code-intel outside any thread) keeps an export nobody asked for since:
 * no thread can say it is gone, so a crash that skipped its release would otherwise keep the export forever.
 */
const threadlessOwnerMaxAgeMs = 24 * 60 * 60 * 1000

/** One changed path of `git diff -z --name-status -M`. */
interface NameStatus {
  readonly status: SourceFile['status']
  readonly path: string
  readonly oldPath: string | null
}

/** `git diff -z --name-status -M`: a status field, then one path, or a rename's or a copy's two. */
const parseNameStatus = (output: string): ReadonlyArray<NameStatus> => {
  const fields = output.split('\u0000')
  const changes: Array<NameStatus> = []
  let index = 0
  while (index < fields.length) {
    const code = fields[index] ?? ''
    if (code === '') {
      index += 1
      continue
    }
    const letter = code.slice(0, 1)
    if (letter === 'R' || letter === 'C') {
      changes.push({ status: FileChanges.statusOf(letter), oldPath: fields[index + 1] ?? '', path: fields[index + 2] ?? '' })
      index += 3
    } else {
      changes.push({ status: FileChanges.statusOf(letter), oldPath: null, path: fields[index + 1] ?? '' })
      index += 2
    }
  }
  return changes
}

/** One file's line counts; a binary file has none. */
interface LineCounts {
  readonly additions: number | null
  readonly deletions: number | null
  readonly binary: boolean
}

/** `git diff -z --numstat -M`: `added\tdeleted\tpath`, or `added\tdeleted\t` then the old and the new path; `-` is binary. */
const parseNumstat = (output: string): ReadonlyMap<string, LineCounts> => {
  const fields = output.split('\u0000')
  const counts = new Map<string, LineCounts>()
  let index = 0
  while (index < fields.length) {
    const field = fields[index] ?? ''
    if (field === '') {
      index += 1
      continue
    }
    const [added = '', deleted = '', ...rest] = field.split('\t')
    const named = rest.join('\t')
    const path = named === '' ? (fields[index + 2] ?? '') : named
    index += named === '' ? 3 : 1
    const binary = added === '-' && deleted === '-'
    counts.set(path, { additions: binary ? null : Number(added), deletions: binary ? null : Number(deleted), binary })
  }
  return counts
}

/** The files a source lists, at most `limit`, with their counts. */
const sourceFilesOf = (changes: ReadonlyArray<NameStatus>, counts: ReadonlyMap<string, LineCounts>, limit: number) => {
  const files: ReadonlyArray<SourceFile> = changes.slice(0, limit).map(change => {
    const count = counts.get(change.path)
    return {
      path: change.path,
      status: change.status,
      oldPath: change.oldPath,
      additions: count?.additions ?? null,
      deletions: count?.deletions ?? null,
      binary: count?.binary ?? false,
    }
  })
  return { files, truncated: changes.length > limit }
}

/** `Name <email>` as a revision records its author; empty when it records neither. */
const authorOf = (name: string, email: string) => {
  if (name !== '' && email !== '') return `${name} <${email}>`
  if (name !== '') return name
  return email === '' ? '' : `<${email}>`
}

/** The revset of the fork point of two jj revisions: the newest common ancestor, one revision even after a criss-cross merge. */
const jjForkPoint = (left: string, right: string) => `latest(fork_point(${left} | ${right}))`

/** The revision a thread's change set starts from when the thread has no workspace record: the trunk, else `main`. */
const jjTrunkFallback = 'latest(trunk() | present(main) | present(master))'
const gitTrunkFallbacks = ['refs/remotes/origin/main', 'refs/remotes/origin/master', 'refs/heads/main', 'refs/heads/master'] as const

/** Who holds a snapshot when the caller names no owner: the calling thread and participant. */
const defaultSnapshotOwner = (invocation: {
  readonly scope: { readonly thread?: string | undefined }
  readonly participant: { readonly id: string; readonly kind: string }
}): SnapshotOwner => ({ thread: invocation.scope.thread ?? null, by: `${invocation.participant.kind}:${invocation.participant.id}` })

const { isCommitId, snapshotCacheDirectory, snapshotLedgerId, snapshotLedgerKey, partialReasonOf, withOwner, withoutOwner } = SnapshotCache

/** How a source reads git's plumbing and names its revisions, apart from the repositories it runs in. */
export class SourceDiff {
  static readonly parseNameStatus = parseNameStatus
  static readonly parseNumstat = parseNumstat
  static readonly sourceFilesOf = sourceFilesOf
  static readonly authorOf = authorOf
  static readonly jjForkPoint = jjForkPoint
  static readonly jjTrunkFallback = jjTrunkFallback
  static readonly gitTrunkFallbacks = gitTrunkFallbacks
  static readonly defaultSnapshotOwner = defaultSnapshotOwner
}

const JjRevisionLine = Schema.fromJsonString(
  Schema.Struct({ changeId: Schema.String, commitId: Schema.String, name: Schema.String, email: Schema.String, parents: Schema.Array(Schema.String) }),
)
const decodeJjRevision = Schema.decodeUnknownOption(JjRevisionLine)
const jjRevisionTemplate = [
  '"{\\"changeId\\":" ++ json(change_id)',
  '",\\"commitId\\":" ++ json(commit_id)',
  '",\\"name\\":" ++ json(author.name())',
  '",\\"email\\":" ++ json(stringify(author.email()))',
  '",\\"parents\\":" ++ json(parents.map(|c| c.commit_id()))',
  '"}\\n"',
].join(' ++ ')

interface Located {
  readonly root: string
  readonly vcs: VcsKind
}

/** A source resolved to its pinned sides, before its files are listed. */
interface Ends {
  readonly located: Located
  readonly target: GitTarget
  readonly base: SourceRevision | null
  readonly head: SourceRevision
  readonly origin: SourceOrigin
  readonly trusted: boolean
  readonly pullRequest: PullRequestRefs | null
  /** A `File` source's one path. */
  readonly file: string | null
}

export interface VcsSourceDependencies {
  readonly jj: Jj
  readonly git: Git
  readonly fs: FileSystem.FileSystem
  readonly path: Path.Path
  readonly locate: (input: {
    readonly root?: string | undefined
    readonly thread?: string | undefined
  }) => Effect.Effect<Located, VcsRepositoryNotFound, Kernel>
  /** The snapshot cache folder; undefined reads `NOTRECODE_HOME`, else `~/.notrecode`. */
  readonly snapshotDirectory: string | undefined
  /** The forges this installation reads with a token; undefined when it configures none. */
  readonly pullRequests?: ForgeReads | undefined
  /** Where the refs fetched for pull requests are recorded (`pullRequestLedger`). */
  readonly pullRequestLedgerFile: string | undefined
}

/**
 * `vcs.resolveSource`, `vcs.snapshot`, `vcs.snapshot.release`, `vcs.source.trust` and the default `vcs.pullRequest.refs`:
 * what the code viewer and the language-server navigation read. Every side is pinned to a commit id, and every file
 * list and export is read through git's plumbing by commit id, for git and jj alike (jj's commits live in its backing
 * git store), so nothing here moves a working copy, a branch or an index.
 */
export const vcsSourceContributions = ({
  jj,
  git,
  fs,
  path,
  locate,
  snapshotDirectory,
  pullRequests,
  pullRequestLedgerFile,
}: VcsSourceDependencies): ReadonlyArray<Contribution | EachContribution> => {
  const cacheDirectory = snapshotCacheDirectory(snapshotDirectory)
  const exports = Semaphore.makeUnsafe(1)
  const pullRequestFetch = makePullRequestFetch({ fs, path, git, ledgerFile: pullRequestLedgerFile })
  let lastSweep = 0

  /** Where git reads a repository's objects: the checkout itself, or jj's backing store (`jj git root`). */
  const gitTarget = Effect.fn('vcs git target')(function* (located: Located) {
    if (located.vcs === 'git') return { cwd: located.root } satisfies GitTarget
    const store = yield* jj.text(['git', 'root'], { cwd: located.root, ignoreWorkingCopy: true })

    return { cwd: located.root, environment: { GIT_DIR: store } } satisfies GitTarget
  })

  const notFound = (located: Located, revision: string) =>
    new VcsRevisionNotFound({
      revision,
      message: `No revision ${revision} in ${located.root}.`,
      hint: 'Pick a revision the History panel lists (`notre vcs log`), or fetch first (`notre vcs fetch`).',
    })

  /** One jj revision with its parents; a revset naming several revisions is refused. */
  const jjRevision = Effect.fn('vcs source revision jj')(function* (located: Located, revision: string, label: string) {
    const output = yield* jj
      .text(['log', '--no-graph', '-r', revision, '--limit', '2', '-T', jjRevisionTemplate], {
        cwd: located.root,
        // Only a revset naming the working copy needs the snapshot that records its latest edits.
        ignoreWorkingCopy: !revision.includes('@'),
      })
      .pipe(
        Effect.catchIf(
          failed => failed.kind === 'missing-revision',
          () => Effect.fail(notFound(located, revision)),
        ),
      )
    const rows = output.split('\n').flatMap(line => Option.toArray(decodeJjRevision(line)))
    const [row] = rows
    if (row === undefined) return yield* notFound(located, revision)
    if (rows.length > 1)
      return yield* new VcsRevisionNotFound({
        revision,
        message: `${revision} names more than one revision in ${located.root}.`,
        hint: 'Name one revision: a change id, a commit id or a bookmark.',
      })

    const head: SourceRevision = { changeId: row.changeId, commitId: row.commitId, label, author: authorOf(row.name, row.email) }
    return { revision: head, parent: row.parents.find(parent => !isRootCommit(parent)) ?? null }
  })

  /** One git commit with its first parent; `@` (the uncommitted changes) is no commit, so it is refused. */
  const gitRevision = Effect.fn('vcs source revision git')(function* (located: Located, target: GitTarget, revision: string, label: string) {
    if (revision === '@')
      return yield* new VcsUnsupported({
        vcs: 'git',
        message: 'Uncommitted changes have no commit to pin, so they cannot be read as a source.',
        hint: 'Read HEAD instead, or commit the changes first.',
      })
    const parsed = yield* git.raw(['rev-parse', '--verify', '--quiet', '--end-of-options', `${revision}^{commit}`], target)
    if (parsed.exitCode !== 0) return yield* notFound(located, revision)
    const commitId = parsed.stdout.trim()
    const described = yield* git.text(['log', '-1', '--no-color', '--format=%P%x1f%an%x1f%ae', commitId, '--'], target)

    const [parents = '', name = '', email = ''] = described.split('\u001f')
    const head: SourceRevision = { changeId: commitId, commitId, label, author: authorOf(name, email) }
    return { revision: head, parent: parents.split(' ').find(parent => parent !== '') ?? null }
  })

  const revisionOf = (located: Located, target: GitTarget, revision: string, label: string) =>
    located.vcs === 'jj' ? jjRevision(located, revision, label) : gitRevision(located, target, revision, label)

  /** A commit id's author, read from git, for sides the forge named (a pull request's head and merge base). */
  const commitOf = Effect.fn('vcs source commit')(function* (located: Located, target: GitTarget, commitId: string, label: string) {
    return (yield* gitRevision(located, target, commitId, label)).revision
  })

  /** Where `head` forked from `base`: jj's `fork_point`, git's `merge-base`; null when they share no history. */
  const forkPoint = Effect.fn('vcs source fork point')(function* (located: Located, target: GitTarget, base: string, head: string, label: string) {
    if (located.vcs === 'jj') {
      const found = yield* jjRevision(located, jjForkPoint(base, head), label).pipe(
        Effect.map(Option.some),
        Effect.catchTag('VcsRevisionNotFound', () => Effect.succeed(Option.none())),
      )
      return Option.isNone(found) || isRootCommit(found.value.revision.commitId) ? null : found.value.revision
    }
    const merged = yield* git.raw(['merge-base', base, head], target)
    const commitId = merged.stdout.trim()
    if (merged.exitCode !== 0 || commitId === '') return null
    return yield* commitOf(located, target, commitId, label)
  })

  /** Where a thread's change set starts: its workspace record's base, else the trunk. */
  const changeSetStart = Effect.fn('vcs source change set')(function* (source: Extract<CodeSource, { readonly _tag: 'ChangeSet' }>) {
    const record = yield* invoke(workspacesGet, { thread: source.thread }).pipe(Effect.exit)
    if (Exit.isSuccess(record)) {
      const repositories = workspaceRepos(record.value)
      const wanted = source.root === undefined ? undefined : path.resolve(source.root)
      const chosen =
        wanted === undefined
          ? repositories.length === 1
            ? repositories[0]
            : undefined
          : repositories.find(repository => wanted === repository.path || wanted.startsWith(`${repository.path}/`))
      if (chosen === undefined && (wanted === undefined || repositories.length > 1))
        return yield* new VcsSourceMultiRepo({
          repositories: repositories.map(repository => repository.path),
          message: `Thread ${source.thread}'s workspace holds ${repositories.length} repositories; a thread's changes are read one repository at a time.`,
          hint: 'Pass `root` with one of the listed repositories.',
        })
      if (chosen !== undefined) return { located: yield* locate({ root: chosen.path }), base: chosen.base, label: chosen.base }
    }
    const located = yield* locate({ root: source.root, thread: source.thread })
    if (located.vcs === 'jj') return { located, base: jjTrunkFallback, label: 'trunk' }
    const target = yield* gitTarget(located)
    for (const ref of gitTrunkFallbacks) {
      const found = yield* git.raw(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], target)
      if (found.exitCode === 0) return { located, base: ref, label: ref.replace(/^refs\/(remotes|heads)\//, '') }
    }

    return { located, base: 'HEAD', label: 'HEAD' }
  })

  const trustedHead = (commitId: string) =>
    Effect.gen(function* () {
      const cache = yield* cacheDirectory
      if (cache === undefined || !isCommitId(commitId)) return false
      return yield* snapshotStore({ fs, path, git }, cache).trusted(commitId)
    })

  /**
   * Whether a commit named by a local source (a revision, a range, a change set, a file) may run a language server. Trust
   * follows the commit, not the source's tag: a commit reachable only from fetched pull-request refs (`refs/pr/*`) is a
   * pull request's code, possibly a fork's, so it needs the same trust file a fork's head needs. A commit a branch, a
   * remote branch, a tag, a jj ref or HEAD holds, or one no `refs/pr/*` ref holds, is local work.
   */
  const localTrust = (target: GitTarget, commitId: string) =>
    Effect.gen(function* () {
      const contains = (namespaces: ReadonlyArray<string>) =>
        git
          .raw(['for-each-ref', '--count=1', '--format=%(refname)', '--contains', commitId, ...namespaces], target)
          .pipe(Effect.map(found => found.exitCode === 0 && found.stdout.trim() !== ''))
      if (!(yield* contains(['refs/pr/']))) return true
      if (yield* contains(['refs/heads/', 'refs/remotes/', 'refs/tags/', 'refs/jj/'])) return true
      const atHead = yield* git.raw(['merge-base', '--is-ancestor', commitId, 'HEAD'], target)
      if (atHead.exitCode === 0) return true

      return yield* trustedHead(commitId)
    }).pipe(Effect.orElseSucceed(() => false))

  /** The identity and dates a git working-copy commit records: fixed, so the same tree always gives the same commit id. */
  const workingCopyEnvironment = {
    GIT_AUTHOR_NAME: 'notrecode',
    GIT_AUTHOR_EMAIL: 'notrecode@localhost',
    GIT_AUTHOR_DATE: '2000-01-01T00:00:00 +0000',
    GIT_COMMITTER_NAME: 'notrecode',
    GIT_COMMITTER_EMAIL: 'notrecode@localhost',
    GIT_COMMITTER_DATE: '2000-01-01T00:00:00 +0000',
  } as const

  /**
   * Git's working tree as a commit on top of `head`, or null when the tree holds nothing HEAD does not. It is built in a
   * temporary copy of the index (`GIT_INDEX_FILE`), never the checkout's own, so the person's index, HEAD, refs, stash
   * and files stay as they were; ignored files stay out, untracked files come in and deletions show. The copy knows
   * which files did not change, so git reads only the others. Its fixed identity, dates and message make a repeated
   * read answer the same commit id.
   */
  const workingCopyHead = Effect.fn('vcs source working copy')(function* (located: Located, target: GitTarget, head: string) {
    if (located.vcs !== 'git') return null
    const status = yield* git.text(['status', '--porcelain=v1', '--untracked-files=normal'], {
      cwd: located.root,
      // Without it `git status` rewrites the checkout's index, and holds its lock while an agent commits.
      environment: { GIT_OPTIONAL_LOCKS: '0' },
      maxOutputBytes: diffOutputBytes,
    })
    if (status === '') return null

    return yield* Effect.scoped(
      Effect.gen(function* () {
        const scratch = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-git-index-' }).pipe(
          Effect.mapError(
            error =>
              new GitCommandFailed({
                command: 'notrecode working copy index',
                exitCode: -1,
                stderr: error.message,
                hint: 'Check that TMPDIR is writable and has room for a temporary git index.',
              }),
          ),
        )
        const run = {
          cwd: target.cwd,
          environment: { ...target.environment, ...workingCopyEnvironment, GIT_INDEX_FILE: path.join(scratch, 'index') },
        }
        const own = yield* git.text(['rev-parse', '--path-format=absolute', '--git-path', 'index'], {
          cwd: target.cwd,
          ...(target.environment === undefined ? {} : { environment: target.environment }),
        })
        // Git skips a file whose times match the index, unless the index is no newer than the file: the copy keeps the
        // index's own age (in whole seconds, never later), or an edit made right after a commit would be missed.
        yield* Effect.gen(function* () {
          const modified = Option.getOrThrow((yield* fs.stat(own)).mtime)
          const wholeSecond = Math.floor(modified.getTime() / 1000)
          yield* fs.copyFile(own, run.environment.GIT_INDEX_FILE)
          yield* fs.utimes(run.environment.GIT_INDEX_FILE, wholeSecond, wholeSecond)
        }).pipe(Effect.catchCause(() => git.text(['read-tree', head], run)))
        yield* git.text(['add', '-A'], run)
        const tree = yield* git.text(['write-tree'], run)
        const headTree = yield* git.text(['rev-parse', `${head}^{tree}`], run)
        if (tree === headTree) return null
        const commitId = yield* git.text(['-c', 'commit.gpgsign=false', 'commit-tree', tree, '-p', head, '-m', 'Working copy'], run)
        const revision: SourceRevision = {
          changeId: commitId,
          commitId,
          label: '@',
          author: 'notrecode <notrecode@localhost>',
        }

        return revision
      }),
    )
  })

  /** A source pinned to its sides. A pull request is fetched first through the forge plugin (`vcs.pullRequest.refs`). */
  const resolveEnds = Effect.fn('vcs resolve-source')(function* (source: CodeSource) {
    const local = { origin: 'local' as const, pullRequest: null, file: null }
    return yield* Match.valueTags(source, {
      ChangeSet: source =>
        Effect.gen(function* () {
          const start = yield* changeSetStart(source)
          const target = yield* gitTarget(start.located)
          const headName = start.located.vcs === 'jj' ? '@' : 'HEAD'
          const headAt = (yield* revisionOf(start.located, target, headName, headName)).revision
          const head = (yield* workingCopyHead(start.located, target, headAt.commitId)) ?? headAt
          const startAt = start.located.vcs === 'jj' ? (yield* jjRevision(start.located, start.base, start.label)).revision.commitId : start.base
          const base = yield* forkPoint(start.located, target, startAt, headAt.commitId, start.label)

          return { ...local, trusted: yield* localTrust(target, headAt.commitId), located: start.located, target, base, head } satisfies Ends
        }),
      Revision: source =>
        Effect.gen(function* () {
          const located = yield* locate(source)
          const target = yield* gitTarget(located)
          const head = yield* revisionOf(located, target, source.revision, source.revision)
          const parentLabel = `${source.revision}${located.vcs === 'jj' ? '-' : '^'}`
          const base = head.parent === null ? null : (yield* revisionOf(located, target, head.parent, parentLabel)).revision

          return { ...local, trusted: yield* localTrust(target, head.revision.commitId), located, target, base, head: head.revision } satisfies Ends
        }),
      Range: source =>
        Effect.gen(function* () {
          const located = yield* locate(source)
          const target = yield* gitTarget(located)
          const from = (yield* revisionOf(located, target, source.from, source.from)).revision
          const head = (yield* revisionOf(located, target, source.to, source.to)).revision
          const base = yield* forkPoint(located, target, from.commitId, head.commitId, source.from)

          return { ...local, trusted: yield* localTrust(target, head.commitId), located, target, base, head } satisfies Ends
        }),
      File: source =>
        Effect.gen(function* () {
          const located = yield* locate(source)
          const target = yield* gitTarget(located)
          const head = (yield* revisionOf(located, target, source.revision, source.revision)).revision
          // `cat-file -e` dies with 128 on a missing path; `rev-parse --verify --quiet` answers 1, which `raw` keeps.
          const held = yield* git.raw(['rev-parse', '--verify', '--quiet', '--end-of-options', `${head.commitId}:${source.path}`], target)
          if (held.exitCode !== 0)
            return yield* new VcsPathNotFound({
              path: source.path,
              revision: source.revision,
              message: `${source.revision} holds no file ${source.path}.`,
              hint: 'Pick a path the revision lists (`notre vcs paths`), relative to the repository root.',
            })

          return { ...local, trusted: yield* localTrust(target, head.commitId), located, target, base: null, head, file: source.path } satisfies Ends
        }),
      PullRequest: source =>
        Effect.gen(function* () {
          const asked = {
            number: source.number,
            ...(source.root === undefined ? {} : { root: source.root }),
            ...(source.thread === undefined ? {} : { thread: source.thread }),
            ...(source.remote === undefined ? {} : { remote: source.remote }),
          }
          const fetched = yield* invoke(vcsPullRequestRefs, asked)
          const pullRequest = fetched.pullRequest
          const located = { root: fetched.root, vcs: fetched.vcs }
          const target = yield* gitTarget(located)
          const head = yield* commitOf(located, target, pullRequest.headCommitId, `PR #${pullRequest.number}`)
          const base = yield* commitOf(located, target, pullRequest.mergeBaseCommitId, `PR #${pullRequest.number} base`)
          const trusted = pullRequest.crossRepository ? yield* trustedHead(head.commitId) : true

          const origin: SourceOrigin = pullRequest.crossRepository ? 'fork-pull-request' : 'pull-request'
          return { located, target, base, head, origin, trusted, pullRequest, file: null } satisfies Ends
        }),
    })
  })

  /** The files between the two sides, through git's plumbing by commit id. */
  const filesOf = Effect.fn('vcs source files')(function* (ends: Ends, limit: number) {
    const base = ends.base?.commitId ?? emptyTree
    const scope = ends.file === null ? [] : ['--', ends.file]
    const options = { ...ends.target, maxOutputBytes: diffOutputBytes, untrimmed: true }
    const counts = parseNumstat(yield* git.text(['diff', '-z', '-M', '--numstat', '--no-color', '--no-ext-diff', base, ends.head.commitId, ...scope], options))
    if (ends.file !== null) {
      const count = counts.get(ends.file)
      const only: SourceFile = { path: ends.file, status: 'modified', oldPath: null, additions: null, deletions: null, binary: count?.binary ?? false }
      return { files: [only], truncated: false }
    }
    const changes = parseNameStatus(yield* git.text(['diff', '-z', '-M', '--name-status', '--no-color', '--no-ext-diff', base, ends.head.commitId], options))

    return sourceFilesOf(changes, counts, limit)
  })

  /** The commit is the live checkout's clean working copy: jj's `@`, or git's HEAD with nothing uncommitted. */
  const isLive = Effect.fn('vcs snapshot live')(function* (located: Located, commitId: string) {
    if (located.vcs === 'jj') {
      const current = yield* jj.text(['log', '--no-graph', '-r', '@', '-T', 'commit_id'], { cwd: located.root }).pipe(Effect.orElseSucceed(() => ''))
      return current.trim() === commitId
    }
    const head = yield* git.raw(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], { cwd: located.root })
    if (head.exitCode !== 0 || head.stdout.trim() !== commitId) return false
    const status = yield* git.text(['status', '--porcelain=v1', '--untracked-files=normal'], { cwd: located.root, maxOutputBytes: diffOutputBytes })

    return status.trim() === ''
  })

  /**
   * Releases, through the kernel, every owner whose thread `leftovers.ownerGone` says is gone, and every owner with no
   * thread once no snapshot call touched the commit for `threadlessOwnerMaxAgeMs`; doubts keep theirs.
   */
  const sweep = (cache: string) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis
      if (now - lastSweep < sweepEveryMs) return
      lastSweep = now
      const store = snapshotStore({ fs, path, git }, cache)
      for (const commitId of yield* store.ownedCommits) {
        const touched = yield* store.ownersTouched(commitId)
        for (const owner of yield* store.owners(commitId)) {
          if (owner.thread === null) {
            if (touched !== null && now - touched > threadlessOwnerMaxAgeMs) yield* invoke(vcsSnapshotRelease, { commitId, owner }).pipe(Effect.ignore)
            continue
          }
          const state = yield* invoke(leftoversOwnerGone, { thread: owner.thread, by: null, test: false, pid: null, since: 0 }).pipe(Effect.option)
          if (Option.isSome(state) && state.value.state === 'gone') yield* invoke(vcsSnapshotRelease, { commitId, owner }).pipe(Effect.ignore)
        }
      }
    }).pipe(Effect.ignore, Effect.withSpan('vcs snapshot sweep'))

  const snapshotFailed = (commitId: string, message: string, hint: string) => new VcsSnapshotFailed({ commitId, message, hint })

  return [
    // The graph also loads without the file tools, which declare this operation.
    whenLoaded(fileAtContribution({ git, fs, path, locate, gitTarget })),
    contribute(vcsResolveSource).impl({
      name: 'vcs-resolve-source',
      run: input =>
        Effect.gen(function* () {
          const ends = yield* resolveEnds(input.source)
          const listed = yield* filesOf(ends, input.limit ?? defaultFileLimit)

          return {
            root: ends.located.root,
            vcs: ends.located.vcs,
            source: input.source,
            base: ends.base,
            head: ends.head,
            files: listed.files,
            truncated: listed.truncated,
            origin: ends.origin,
            trusted: ends.trusted,
            pullRequest: ends.pullRequest,
          }
        }),
    }),

    contribute(vcsSnapshot).impl({
      name: 'vcs-snapshot',
      run: input =>
        Effect.gen(function* () {
          const invocation = yield* CurrentInvocation
          const ends = yield* resolveEnds(input.source)
          const side = input.side === 'base' ? ends.base : ends.head
          if (side === null)
            return yield* new VcsSideMissing({
              side: input.side,
              message:
                input.source._tag === 'File'
                  ? 'A file source has only a head side.'
                  : `${ends.head.label} is a root revision: it has no parent to read as a base.`,
              hint: 'Ask for the head side instead.',
            })
          const commitId = side.commitId
          // A local source's base can be a fork's commit too (the parent of a fork's head): each side's own commit decides.
          const trusted = input.side === 'head' ? ends.trusted : ends.origin === 'local' ? yield* localTrust(ends.target, commitId) : true
          const located = ends.located
          if (yield* isLive(located, commitId))
            return {
              root: located.root,
              vcs: located.vcs,
              commitId,
              side: input.side,
              path: located.root,
              live: true,
              partial: false,
              partialReason: null,
              trusted,
              owner: null,
            }

          const cache = yield* cacheDirectory
          if (cache === undefined)
            return yield* snapshotFailed(
              commitId,
              'Neither NOTRECODE_HOME nor HOME is set, so there is no cache folder to export into.',
              'Set NOTRECODE_HOME to the folder notrecode keeps its data in.',
            )
          if (!isCommitId(commitId)) return yield* snapshotFailed(commitId, `${commitId} is not a full commit id.`, 'Name the revision by its commit id.')
          const store = snapshotStore({ fs, path, git }, cache)
          const owner = input.owner ?? defaultSnapshotOwner(invocation)
          const ledgerId = snapshotLedgerId(commitId)

          const folder = yield* exports.withPermits(1)(
            Effect.gen(function* () {
              if (!(yield* store.exported(commitId))) {
                // A folder without its marker is a half-removed export: start over.
                yield* fs.remove(store.exportOf(commitId), { recursive: true, force: true }).pipe(Effect.ignore)
                yield* store.writeOwners(commitId, []).pipe(Effect.ignore)
                yield* store.exportCommit(ends.target, commitId, ledgerId)
              }
              yield* store
                .writeOwners(commitId, withOwner(yield* store.owners(commitId), owner))
                .pipe(
                  Effect.mapError(error =>
                    snapshotFailed(commitId, `Could not record the snapshot's owner: ${error.message}`, `Check that ${cache} is writable.`),
                  ),
                )

              return store.exportOf(commitId)
            }),
          )

          const entries = yield* store.treeOf(ends.target, commitId)
          const linked = yield* store.linkDependencies(located.root, commitId, entries)
          const differing = linked > 0 ? yield* store.differingLockfiles(ends.target, located.root, entries) : []
          const partialReason = partialReasonOf(differing)

          const at = yield* Clock.currentTimeMillis
          yield* invoke(leftoversOwn, {
            kind: 'scratch',
            key: snapshotLedgerKey(commitId),
            title: `Snapshot of ${commitId.slice(0, 12)}`,
            detail: `A read-only export of commit ${commitId} from ${located.root} that language servers read; removing it frees the disk, and asking again re-exports it.`,
            owner: { thread: owner.thread, by: { id: invocation.participant.id, kind: invocation.participant.kind }, test: false, pid: null, since: at },
            path: folder,
            marker: store.markerOf(commitId),
            copies: true,
          }).pipe(Effect.ignore)
          yield* sweep(cache)

          return {
            root: located.root,
            vcs: located.vcs,
            commitId,
            side: input.side,
            path: folder,
            live: false,
            partial: partialReason !== null,
            partialReason,
            trusted,
            owner: ledgerId,
          }
        }),
    }),

    contribute(vcsSnapshotRelease).impl({
      name: 'vcs-snapshot-release',
      run: input =>
        Effect.gen(function* () {
          const cache = yield* cacheDirectory
          if (cache === undefined || !isCommitId(input.commitId)) return { removed: false, path: null }
          const store = snapshotStore({ fs, path, git }, cache)
          const folder = store.exportOf(input.commitId)
          return yield* exports.withPermits(1)(
            Effect.gen(function* () {
              const held = yield* store.owners(input.commitId)
              const left = withoutOwner(held, input.owner)
              const present = yield* fs.exists(folder)
              if (left.length > 0) {
                yield* store.writeOwners(input.commitId, left)
                return { removed: false, path: present ? folder : null }
              }
              if (!present) {
                yield* store.writeOwners(input.commitId, [])
                return { removed: false, path: null }
              }
              const removed = yield* store.remove(input.commitId)
              yield* invoke(leftoversDisown, { id: snapshotLedgerId(input.commitId) }).pipe(Effect.ignore)

              return { removed, path: folder }
            }),
          )
        }).pipe(Effect.orElseSucceed(() => ({ removed: false, path: null }))),
    }),

    contribute(vcsSourceTrust).impl({
      name: 'vcs-source-trust',
      run: input =>
        Effect.gen(function* () {
          const invocation = yield* CurrentInvocation
          const ends = yield* resolveEnds(input.source)
          const commitId = ends.head.commitId
          if (ends.trusted) return { commitId, trusted: true }
          // Language servers run the head's build scripts on this machine: only a person decides that.
          if (!Participants.actsAsPerson(invocation.participant)) return { commitId, trusted: false }
          const cache = yield* cacheDirectory
          if (cache === undefined || !isCommitId(commitId)) return { commitId, trusted: false }
          const at = yield* Clock.currentTimeMillis
          yield* snapshotStore({ fs, path, git }, cache)
            .trust(commitId, { by: invocation.participant.id, at })
            .pipe(
              // The contract has no write failure for trust: a cache that cannot be written is a defect, still typed and with a hint.
              Effect.mapError(error =>
                snapshotFailed(commitId, `Could not record the trust of ${commitId}: ${error.message}`, `Check that ${cache} is writable.`),
              ),
              Effect.orDie,
            )

          return { commitId, trusted: true }
        }),
    }),

    contribute(vcsPullRequestRefs).impl({
      name: 'forge-token',
      strength: 'default',
      run: input =>
        Effect.gen(function* () {
          const target = yield* pullRequestFetch.targetOf(yield* locate(input), input.remote)
          const forge = yield* tokenForge(target.url, pullRequests)

          return yield* pullRequestFetch.fetch({ target, forge, number: input.number, thread: input.thread })
        }),
    }),

    contribute(vcsPullRequestList).impl({
      name: 'no-forge',
      strength: 'default',
      run: () =>
        Effect.fail(
          new PullRequestProviderMissing({
            message: 'The GitHub plugin is off, so pull requests cannot be listed.',
            hint: 'Enable the GitHub plugin: `notre plugins enable workstream-github`',
          }),
        ),
    }),
    ...pullRequestFetch.leftovers,
  ]
}
