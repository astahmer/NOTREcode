import { contribute } from '@notrecode/kernel/contribution'
import { FileNotFound, FileTooLarge, FsFailure, NotAFile, workspaceFileAt } from '@notrecode/tools-core/contracts'
import type { Kernel } from '@notrecode/kernel/kernel-service'
import { Effect, type FileSystem, type Path } from 'effect'
import { Base64 } from 'effect/encoding'
import type { GitCommandFailed, JjCommandFailed } from './command-errors.ts'
import type { Git } from './git.ts'
import type { VcsRepositoryNotFound } from './vcs-contracts.ts'
import type { GitTarget } from './vcs-snapshot.ts'

/** One `git ls-tree -l` row: mode, type, object id, size (`-` for what is no blob), then the path. */
const treeRow = /^(\d+) (\w+) ([0-9a-f]+) +(\d+|-)\t/

/** What a Git LFS checkout commits instead of a large file: a few lines naming it (git-lfs/docs/spec.md). */
const lfsPointer = 'version https://git-lfs'

/**
 * `workspace.fileAt` over git and jj: `fs.readImage` with `revision` reads a picture as its commit held it. git reads the
 * commit's tree and the blob by their ids (jj's from its backing store), so no working copy, index or operation log
 * moves. The size comes from the tree, so a file over the limit is refused without reading it.
 */
export const fileAtContribution = <Located extends { readonly root: string }>({
  git,
  fs,
  path,
  locate,
  gitTarget,
}: {
  readonly git: Git
  readonly fs: FileSystem.FileSystem
  readonly path: Path.Path
  readonly locate: (input: { readonly root: string }) => Effect.Effect<Located, VcsRepositoryNotFound, Kernel>
  readonly gitTarget: (located: Located) => Effect.Effect<GitTarget, GitCommandFailed | JjCommandFailed>
}) =>
  contribute(workspaceFileAt).impl({
    name: 'git-tree',
    strength: 'normal',
    run: ({ root, path: file, revision, maxBytes }) =>
      Effect.gen(function* () {
        const failed = (error: GitCommandFailed | JjCommandFailed) => new FsFailure({ path: file, message: error.stderr, hint: error.hint })
        const located = yield* locate({ root }).pipe(
          Effect.mapError(
            () =>
              new FsFailure({ path: file, message: 'no version history: the workspace is in no git or jj repository', hint: 'Open the file as it is now.' }),
          ),
        )
        const target = yield* gitTarget(located).pipe(Effect.mapError(failed))
        // The workspace may be a folder of the repository, and either may be named through a link (/home, macOS's /tmp).
        const real = (folder: string) => fs.realPath(folder).pipe(Effect.orElseSucceed(() => folder))
        const inRepository = path.join(path.relative(yield* real(located.root), yield* real(root)), file)
        const listed = yield* git
          .text(['ls-tree', '-z', '-l', '--full-tree', `${revision}^{commit}`, '--', inRepository], {
            ...target,
            // A name is a name: brackets, stars and a leading colon match themselves.
            environment: { ...target.environment, GIT_LITERAL_PATHSPECS: '1' },
            untrimmed: true,
          })
          .pipe(
            Effect.mapError(
              () =>
                new FsFailure({
                  path: file,
                  message: `commit ${revision} could not be read`,
                  hint: 'It was collected or never fetched: reload the changes, or fetch the repository.',
                }),
            ),
          )
        const [, mode = '', type, object = '', size = ''] = treeRow.exec(listed) ?? []
        if (type === undefined)
          return yield* new FileNotFound({ path: file, hint: `Commit ${revision.slice(0, 12)} holds no ${file}: check the path it had then.` })
        // A link's blob is the name it leads to, not a picture.
        if (type !== 'blob' || mode === '120000')
          return yield* new NotAFile({ path: file, hint: `${file} was no plain file in commit ${revision.slice(0, 12)}.` })
        const bytes = Number(size)
        if (bytes > maxBytes)
          return yield* new FileTooLarge({ path: file, bytes, limit: maxBytes, hint: 'Open it from a checkout of that commit on the machine.' })
        const blob = yield* git.bytes(['cat-file', 'blob', object], target).pipe(Effect.mapError(failed))
        if (new TextDecoder().decode(blob.subarray(0, lfsPointer.length)) === lfsPointer)
          return yield* new FsFailure({
            path: file,
            message: 'that version is stored in Git LFS, not in the repository',
            hint: 'Check that commit out on the machine to see it.',
          })

        return { bytes, base64: Base64.encode(blob) }
      }),
  })
