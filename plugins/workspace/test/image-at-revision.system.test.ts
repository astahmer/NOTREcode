import { assert, describe, it } from '@effect/vitest'
import { fsReadImage } from '@notrecode/tools-core/contracts'
import { withInvocation } from '@notrecode/kernel/invocation'
import { Effect, FileSystem, Path } from 'effect'
import { Base64 } from 'effect/encoding'
import { workspacesCreate } from '../src/contracts.ts'
import { vcsResolveSource } from '../src/vcs-source-contracts.ts'
import { asThread, initGitRepo, initRepo, services, workspaceKernel } from './harness.ts'

/** Bytes no text decoder keeps: a PNG's signature, then every byte value. */
const picture = (last: number) => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...Array.from({ length: 256 }, (_, index) => index), last])

const encoded = (last: number) => Base64.encode(picture(last))

/**
 * The picture before a change (VISION 5.17): `fs.readImage` with the change set's base commit answers the bytes that
 * commit held, for a file the workspace changed, renamed or deleted, against the installed `jj` and `git`.
 */
describe('an image at a revision', () => {
  it.live(
    'jj: a thread workspace answers the base bytes of a changed and of a deleted picture, exactly',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const { root, jj } = yield* initRepo
        yield* fs.makeDirectory(path.join(root, 'shots'))
        yield* fs.writeFile(path.join(root, 'shots', 'été [1].png'), picture(1))
        yield* fs.writeFile(path.join(root, 'gone.png'), picture(2))
        yield* jj.text(['describe', '-m', 'pictures'], { cwd: root })
        yield* jj.text(['bookmark', 'set', 'main', '-r', '@'], { cwd: root })
        yield* jj.text(['new'], { cwd: root })
        const kernel = yield* workspaceKernel()
        const thread = 'image-base'
        const made = yield* kernel.invoke(workspacesCreate, { thread, project: root }).pipe(withInvocation(asThread(thread)))
        yield* fs.writeFile(path.join(made.path, 'shots', 'été [1].png'), picture(3))
        yield* fs.remove(path.join(made.path, 'gone.png'))
        const { base } = yield* kernel.invoke(vcsResolveSource, { source: { _tag: 'ChangeSet', thread } })
        const revision = base?.commitId ?? ''
        const read = (file: string, at?: string) =>
          kernel.invoke(fsReadImage, { path: file, ...(at === undefined ? {} : { revision: at }) }).pipe(withInvocation(asThread(thread)))

        assert.strictEqual((yield* read('shots/été [1].png')).base64, encoded(3), 'without a revision: the workspace file')
        assert.deepStrictEqual(yield* read('shots/été [1].png', revision), {
          path: 'shots/été [1].png',
          mediaType: 'image/png',
          bytes: 265,
          base64: encoded(1),
        })
        assert.strictEqual((yield* read('gone.png', revision)).base64, encoded(2))
        assert.strictEqual((yield* Effect.flip(read('never.png', revision)))._tag, 'FileNotFound')
      }).pipe(Effect.provide(services)),
    60_000,
  )

  it.live(
    'git: reads from a subfolder of the repository, and refuses a folder, a link, a large file, an LFS pointer and an unknown commit',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const scratch = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-image-at-' })
        const { root, git } = yield* initGitRepo(path.join(scratch, 'repo'))
        const app = path.join(root, 'app')
        yield* fs.makeDirectory(path.join(app, 'folder.png'), { recursive: true })
        yield* fs.writeFile(path.join(app, 'logo.png'), picture(1))
        yield* fs.writeFile(path.join(app, 'folder.png', 'in.png'), picture(1))
        yield* fs.symlink('logo.png', path.join(app, 'link.png'))
        yield* fs.writeFile(path.join(app, 'large.png'), new Uint8Array(10 * 1024 * 1024 + 1))
        yield* fs.writeFileString(path.join(app, 'stored.png'), `version https://git-lfs.github.com/spec/v1\noid sha256:${'a'.repeat(64)}\nsize 12345\n`)
        yield* git.text(['add', '-A'], { cwd: root })
        yield* git.text(['-c', 'commit.gpgsign=false', 'commit', '--no-verify', '-m', 'pictures'], { cwd: root })
        const revision = yield* git.text(['rev-parse', 'HEAD'], { cwd: root })
        yield* fs.remove(path.join(app, 'logo.png'))
        yield* fs.remove(path.join(app, 'link.png'))
        const kernel = yield* workspaceKernel()
        const read = (file: string, at = revision) =>
          kernel.invoke(fsReadImage, { path: file, revision: at }).pipe(withInvocation({ ...asThread('git'), scope: { project: app } }))

        assert.strictEqual((yield* read('logo.png')).base64, encoded(1))
        assert.strictEqual((yield* Effect.flip(read('folder.png')))._tag, 'NotAFile')
        assert.strictEqual((yield* Effect.flip(read('link.png')))._tag, 'NotAFile')
        const large = yield* Effect.flip(read('large.png'))
        assert.isTrue(large._tag === 'FileTooLarge' && large.bytes === 10 * 1024 * 1024 + 1 && large.limit === 10 * 1024 * 1024)
        const stored = yield* Effect.flip(read('stored.png'))
        assert.isTrue(stored._tag === 'FsFailure' && stored.message.includes('Git LFS'))
        const unknown = yield* Effect.flip(read('logo.png', 'b'.repeat(40)))
        assert.isTrue(unknown._tag === 'FsFailure' && unknown.message.includes('bbbb'))
      }).pipe(Effect.provide(services)),
    60_000,
  )
})
