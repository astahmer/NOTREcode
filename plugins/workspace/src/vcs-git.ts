import { Effect } from 'effect'
import { WorkspaceIoFailure } from './contracts.ts'
import { FileChanges } from './file-changes.ts'
import type { Git } from './git.ts'
import { fileListLimit } from './ignored-files.ts'
import { truncatedListing, type VcsBackend } from './vcs-backend.ts'

/** The paths git reports as untracked, which a patch and a display list both include. */
const untrackedFiles = (git: Git, cwd: string) =>
  Effect.map(git.text(['ls-files', '--others', '--exclude-standard'], { cwd }), output =>
    output
      .split('\n')
      .map(line => line.trim())
      .filter(line => line.length > 0),
  )

/**
 * The git implementation of the workspace VCS seam: a plain git worktree, where a snapshot is a commit, a change id is a
 * commit id, and untracked files are part of the thread's work so every read adds them back.
 */
export const gitVcsBackend = (git: Git): VcsBackend => ({
  vcs: 'git',
  status: repo => git.status(repo.cwd),
  // From the fork point, as `changedFiles` reads it: commits the base gained since are not this branch's deletions.
  diff: repo => Effect.flatMap(git.text(['merge-base', repo.base, 'HEAD'], { cwd: repo.cwd }), forkPoint => git.diff({ cwd: repo.cwd, base: forkPoint })),
  revisionDiff: ({ cwd }, revision) => git.text(['show', '--format=', '--patch', '--find-renames', revision], { cwd, whenCut: 'tail' }),
  snapshot: ({ cwd, message }) =>
    Effect.map(git.snapshot({ cwd, message }), committed => ({
      changeId: committed?.commitId ?? '',
      description: message,
    })).pipe(
      Effect.flatMap(value => (value.changeId === '' ? Effect.map(git.head(cwd), head => ({ changeId: head, description: message })) : Effect.succeed(value))),
    ),
  log: (repo, _options) => Effect.all({ revisions: git.revisions(repo), behind: git.behind(repo) }, { concurrency: 2 }),
  // Git work that landed rewritten is read by `reachedBase`, over the whole range.
  landedCopies: () => Effect.succeed(new Set<string>()),
  reachedBase: repo =>
    Effect.gen(function* () {
      if ((yield* untrackedFiles(git, repo.cwd)).length > 0) return false
      const forkPoint = yield* git.text(['merge-base', repo.base, 'HEAD'], { cwd: repo.cwd })
      const touched = FileChanges.exactFromGitNameStatus(yield* git.text(['diff', '--name-status', '-M', forkPoint], { cwd: repo.cwd })).flatMap(change =>
        change.previousPath === null ? [change.path] : [change.path, change.previousPath],
      )
      if (touched.length === 0) return false
      const differing = yield* git.text(['diff', '--name-only', repo.base, '--', ...touched.map(file => `:(literal)${file}`)], { cwd: repo.cwd })

      return differing.length === 0
    }),
  revision: ({ cwd }) => Effect.map(git.head(cwd), head => ({ changeId: head, commitId: head })),
  changedFiles: repo =>
    Effect.gen(function* () {
      // From where the branch left its base, as `reachedBase` reads it: a base that moved on is not this branch's change.
      const forkPoint = yield* git.text(['merge-base', repo.base, 'HEAD'], { cwd: repo.cwd })
      const tracked = FileChanges.fromGitNameStatus(yield* git.text(['diff', '--name-status', '-M', forkPoint], { cwd: repo.cwd }))
      const untracked = (yield* untrackedFiles(git, repo.cwd)).map(path => ({ path, status: FileChanges.statusOf('A') }))

      return [...tracked, ...untracked].map(file => ({ ...file, additions: null, deletions: null }))
    }),
  exactChangedFiles: ({ cwd }, from) =>
    Effect.gen(function* () {
      const tracked = FileChanges.exactFromGitNameStatus(yield* git.text(['diff', '--name-status', '-M', from], { cwd }))
      const untracked = (yield* untrackedFiles(git, cwd)).map(path => ({ path, previousPath: null, status: FileChanges.statusOf('A') }))

      return [...tracked, ...untracked]
    }),
  trackedFiles: ({ project }) =>
    Effect.gen(function* () {
      const listed = (yield* git.text(['ls-files'], { cwd: project, maxOutputBytes: fileListLimit, whenCut: 'tail' }))
        .split('\n')
        .map(line => line.trim())
        .filter(line => line.length > 0)

      if (listed[0]?.startsWith(truncatedListing))
        return yield* Effect.fail(
          new WorkspaceIoFailure({
            path: project,
            message: '`git ls-files` prints more tracked paths than the plugin reads, so it cannot tell a tracked file from an untracked one',
            hint: `The recipe's copy rules cannot be checked in ${project} while the listing is cut short. Remove \`copy\` from the workspace recipe (or narrow it) and call workspaces.create again, or run \`git ls-files\` there to see the whole list.`,
          }),
        )

      return { root: project, tracked: new Set(listed) }
    }),
})
