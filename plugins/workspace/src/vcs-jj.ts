import { Effect } from 'effect'
import { JjBase } from './base.ts'
import { WorkspaceIoFailure, WorkspaceRevisionMissing } from './contracts.ts'
import { FileChanges } from './file-changes.ts'
import { fileListLimit } from './ignored-files.ts'
import type { Jj } from './jj.ts'
import { makeLandedCopies } from './landed-copies.ts'
import { truncatedListing, type VcsBackend } from './vcs-backend.ts'

/** A repository-relative path as a jj fileset naming exactly that file, whatever characters it holds. */
const exactFile = (file: string) => `root-file:"${file.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`

/**
 * Whether what `tip` changed since it forked from `base` already reads the same at `base`. The land queue rewrites and
 * squashes, so landed work keeps no ancestry link to the base and `base..tip` still lists it. Comparing each touched path's
 * content is the sound test: a path the base later changed again, or a range with no net change to compare, stays pending.
 */
export const jjContentReachedBase = Effect.fn('jj content reached base')(function* (
  jj: Jj,
  options: { readonly cwd: string; readonly base: string; readonly tip: string; readonly ignoreWorkingCopy: boolean },
) {
  const run = { cwd: options.cwd, ignoreWorkingCopy: options.ignoreWorkingCopy }
  const touched = FileChanges.exactFromJjSummary(
    yield* jj.text(['diff', '--summary', '--from', `fork_point((${options.base}) | (${options.tip}))`, '--to', options.tip], run),
  ).flatMap(change => (change.previousPath === null ? [change.path] : [change.path, change.previousPath]))
  if (touched.length === 0) return false
  const differing = yield* jj.text(['diff', '--summary', '--from', options.base, '--to', options.tip, ...touched.map(exactFile)], run)

  return differing.length === 0
})

/**
 * The revisions among `revisions` no remote bookmark reaches: a pushed commit survives the workspace that made it, so it is
 * not work a removal would lose. A failed read keeps them all.
 */
export const jjUnpushed = Effect.fn('jj unpushed')(function* <R extends { readonly commitId: string }>(
  jj: Jj,
  options: { readonly cwd: string; readonly revisions: ReadonlyArray<R> },
) {
  if (options.revisions.length === 0) return options.revisions
  const pushed = yield* jj
    .text(
      ['log', '--no-graph', '-r', `(${options.revisions.map(revision => revision.commitId).join(' | ')}) & ::remote_bookmarks()`, '-T', 'commit_id ++ "\\n"'],
      {
        cwd: options.cwd,
        ignoreWorkingCopy: true,
      },
    )
    .pipe(Effect.orElseSucceed(() => ''))
  const ids = pushed.split('\n').filter(id => id.length > 0)

  return options.revisions.filter(revision => !ids.some(id => id.startsWith(revision.commitId)))
})

/**
 * The jj implementation of the workspace VCS seam: each verb is one scripted `jj` command over the repository, with the
 * working-copy snapshot taken where a read has to see edits no command recorded yet. Every verb that names the recorded
 * base reads through `JjBase.readThrough`, so a conflicted local `main` still answers from `main@origin`.
 */
export const jjVcsBackend = (jj: Jj, landedCopies = makeLandedCopies(jj)): VcsBackend => ({
  vcs: 'jj',
  status: repo => jj.text(['status'], { cwd: repo.cwd, whenCut: 'tail' }),
  // From where the workspace left its base, as `changedFiles` reads it: the base's newer commits are not deletions here.
  diff: repo =>
    JjBase.readThrough(jj, repo, base => jj.text(['diff', '--git', '--from', `fork_point((${base}) | @)`, '--to', '@'], { cwd: repo.cwd, whenCut: 'tail' })),
  revisionDiff: ({ cwd }, revision) => jj.text(['diff', '--git', '-r', revision], { cwd, ignoreWorkingCopy: true, whenCut: 'tail' }),
  snapshot: ({ cwd, message }) =>
    Effect.gen(function* () {
      const [current] = yield* jj.log('@', { cwd })

      if (current === undefined)
        return yield* new WorkspaceRevisionMissing({
          message: `jj log -r @ returned no revision for the existing workspace ${cwd}`,
          hint: 'Run `jj st` in that workspace and fix the revision its `@` names, then retry.',
        })
      // The change id survives the describe, so the described revision is exactly what was just recorded.
      yield* jj.text(['describe', '-m', message], { cwd })
      yield* jj.text(['new'], { cwd })

      return { changeId: current.changeId, description: message }
    }),
  log: (repo, options) => JjBase.readThrough(jj, repo, base => jj.logAgainst(base, { cwd: repo.cwd, ignoreWorkingCopy: options?.ignoreWorkingCopy === true })),
  landedCopies: (repo, revisions) =>
    JjBase.readThrough(jj, repo, base =>
      Effect.map(
        landedCopies({
          cwd: repo.cwd,
          base,
          candidates: revisions.flatMap(revision => (revision.empty ? [] : [{ commitId: revision.commitId, subject: revision.description }])),
        }),
        copies => new Set(revisions.flatMap(revision => (copies.has(revision.commitId) ? [revision.changeId] : []))),
      ),
    ),
  reachedBase: (repo, options) =>
    JjBase.readThrough(jj, repo, base => jjContentReachedBase(jj, { cwd: repo.cwd, base, tip: '@', ignoreWorkingCopy: options?.ignoreWorkingCopy === true })),
  revision: ({ cwd }) =>
    Effect.map(jj.text(['log', '--no-graph', '-r', '@', '-T', String.raw`change_id ++ "\t" ++ commit_id`], { cwd }), line => {
      const [changeId = '', commitId = ''] = line.split('\t')

      return { changeId, commitId }
    }),
  // From where the workspace left its base, not from the base's tip: a base that moved on is not this workspace's change.
  changedFiles: (repo, options) =>
    JjBase.readThrough(jj, repo, base =>
      Effect.map(
        jj.text(['diff', '--summary', '--from', `fork_point((${base}) | ${options?.at ?? '@'})`, '--to', options?.at ?? '@'], {
          cwd: repo.cwd,
          ignoreWorkingCopy: options?.ignoreWorkingCopy === true,
        }),
        output => FileChanges.fromJjSummary(output).map(file => ({ ...file, additions: null, deletions: null })),
      ),
    ),
  exactChangedFiles: ({ cwd }, from) =>
    JjBase.readThrough(jj, { cwd, base: from }, base =>
      Effect.map(jj.text(['diff', '--summary', '--from', base, '--to', '@'], { cwd }), FileChanges.exactFromJjSummary),
    ),
  trackedFiles: ({ project }) =>
    Effect.gen(function* () {
      const root = yield* jj.root({ cwd: project })
      const listed = yield* jj.files('@', { cwd: project, maxOutputBytes: fileListLimit, whenCut: 'tail' })

      if (listed[0]?.startsWith(truncatedListing))
        return yield* Effect.fail(
          new WorkspaceIoFailure({
            path: project,
            message: '`jj file list` prints more tracked paths than the plugin reads, so it cannot tell a tracked file from an untracked one',
            hint: `The recipe's copy rules cannot be checked in ${root} while the listing is cut short. Remove \`copy\` from the workspace recipe (or narrow it) and call workspaces.create again, or run \`jj file list -r @\` there to see the whole list.`,
          }),
        )

      return { root, tracked: new Set(listed) }
    }),
})
