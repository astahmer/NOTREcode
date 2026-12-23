import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Stream } from 'effect'
import { ChildProcess } from 'effect/process'
import { packSnapshot, SnapshotPackFailed } from '../snapshot.ts'

/** Runs one program to its end, answering its stdout; a non-zero exit dies, since a fixture that cannot build is a bug. */
const run = (cwd: string, command: string, args: ReadonlyArray<string>, stdin?: Uint8Array) =>
  Effect.gen(function* () {
    const child = yield* ChildProcess.make(command, [...args], {
      cwd,
      stderr: 'inherit',
      ...(stdin === undefined ? {} : { stdin: Stream.make(stdin) }),
    })
    const stdout = yield* Stream.mkString(Stream.decodeText(child.stdout))
    const code = yield* child.exitCode
    if (code !== 0) return yield* Effect.die(new Error(`${command} exited ${code} in ${cwd}`))

    return stdout
  })

/**
 * A scratch repository: three tracked files, a `.env` the repository ignores, and a `node_modules` directory. Its tracked
 * list is what `git ls-files` answers, the same question `tooling/test-remote/inventory.ts` asks `jj` for a workspace.
 */
const scratchRepo = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-snapshot-' })
  const project = path.join(root, 'project')
  yield* fs.makeDirectory(path.join(project, 'src'), { recursive: true })
  yield* fs.makeDirectory(path.join(project, 'node_modules', 'left-pad'), { recursive: true })
  yield* fs.writeFileString(path.join(project, '.gitignore'), '.env\nnode_modules/\n')
  yield* fs.writeFileString(path.join(project, 'README.md'), '# project\n')
  yield* fs.writeFileString(path.join(project, 'src', 'main.ts'), 'export const answer = 42\n')
  yield* fs.writeFileString(path.join(project, 'node_modules', 'left-pad', 'index.js'), 'module.exports = 1\n')
  // The secret a snapshot must never carry: the repository ignores it, so no inventory of the workspace names it either.
  yield* fs.writeFileString(path.join(project, '.env'), 'NOTRECODE_API_KEY=sk-live-never-ship-this\n')
  yield* run(project, 'git', ['init', '-q'])
  yield* run(project, 'git', ['add', '-A'])
  const listed = yield* run(project, 'git', ['ls-files', '-z'])

  return { project, tracked: listed.split('\0').filter(Boolean) }
})

describe('snapshot packing', () => {
  /**
   * Integration: GNU tar reads the archive, so the claim is not that our own writer agrees with itself. A `system` test
   * is not needed: no server and no daemon, one short-lived `tar` on a temporary file's bytes.
   */
  it.live(
    'packs the tracked files of a repository, never an ignored .env or node_modules',
    () =>
      Effect.gen(function* () {
        const repo = yield* scratchRepo
        const packed = yield* packSnapshot({ root: repo.project, files: repo.tracked })
        assert.deepStrictEqual(
          packed.files.map(file => file.path),
          [...repo.tracked].sort(),
        )
        assert.deepStrictEqual(packed.skipped, [])
        // `tar -tf -` lists what an extraction would write, from the bytes a paired server would receive.
        const listed = yield* run(repo.project, 'tar', ['-tf', '-'], packed.bytes)
        assert.deepStrictEqual(listed.split('\n').filter(Boolean), [...repo.tracked].sort())
        const text = new TextDecoder().decode(packed.bytes)
        assert.notInclude(text, 'sk-live-never-ship-this')
        assert.notInclude(text, 'node_modules/left-pad/index.js')
      }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
    // A real repository and a real `tar`.
    20_000,
  )

  it.live('skips a denied path the inventory names anyway, and says which ones', () =>
    Effect.gen(function* () {
      const repo = yield* scratchRepo
      const packed = yield* packSnapshot({
        root: repo.project,
        files: [...repo.tracked, '.env', 'node_modules/left-pad/index.js', '.jj/repo/store/commit'],
      })
      assert.deepStrictEqual(
        packed.files.map(file => file.path),
        [...repo.tracked].sort(),
      )
      assert.deepStrictEqual(packed.skipped, ['.env', '.jj/repo/store/commit', 'node_modules/left-pad/index.js'])
      assert.notInclude(new TextDecoder().decode(packed.bytes), 'sk-live-never-ship-this')
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  )

  it.live('refuses a path that would land outside the workspace', () =>
    Effect.gen(function* () {
      const repo = yield* scratchRepo
      const outcome = yield* packSnapshot({ root: repo.project, files: ['../outside.txt', 'README.md'] }).pipe(Effect.flip)
      assert.instanceOf(outcome, SnapshotPackFailed)
      assert.strictEqual(outcome.path, '../outside.txt')
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  )

  /**
   * Containment: the inventory is a list of names, so a name can still reach outside the workspace through a link. The
   * refusal has to land before any byte exists, and the target's content must never appear in what a server receives.
   */
  it.live('refuses a link the inventory names, and packs none of what it points at', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const repo = yield* scratchRepo
      const outside = path.join(path.dirname(repo.project), 'outside.txt')
      yield* fs.writeFileString(outside, 'outside-never-ship-this\n')
      yield* fs.symlink(outside, path.join(repo.project, 'link.txt'))
      const outcome = yield* packSnapshot({ root: repo.project, files: [...repo.tracked, 'link.txt'] }).pipe(Effect.flip)
      assert.instanceOf(outcome, SnapshotPackFailed)
      assert.strictEqual(outcome.path, 'link.txt')
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  )

  it.live('refuses a link at any component of an inventory path, not only at its leaf', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const repo = yield* scratchRepo
      const elsewhere = path.join(path.dirname(repo.project), 'elsewhere')
      yield* fs.makeDirectory(elsewhere, { recursive: true })
      yield* fs.writeFileString(path.join(elsewhere, 'secret.ts'), 'export const leaked = true\n')
      yield* fs.symlink(elsewhere, path.join(repo.project, 'linked'))
      const outcome = yield* packSnapshot({ root: repo.project, files: [...repo.tracked, 'linked/secret.ts'] }).pipe(Effect.flip)
      assert.instanceOf(outcome, SnapshotPackFailed)
      assert.strictEqual(outcome.path, 'linked/secret.ts')
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  )

  it.live('refuses an inventory that names the same archive entry twice', () =>
    Effect.gen(function* () {
      const repo = yield* scratchRepo
      const outcome = yield* packSnapshot({ root: repo.project, files: [...repo.tracked, 'README.md'] }).pipe(Effect.flip)
      assert.instanceOf(outcome, SnapshotPackFailed)
      assert.strictEqual(outcome.path, 'README.md')
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  )

  it.live('refuses a path that is not already the canonical name the archive would store', () =>
    Effect.gen(function* () {
      const repo = yield* scratchRepo
      const outcome = yield* packSnapshot({ root: repo.project, files: ['./README.md'] }).pipe(Effect.flip)
      assert.instanceOf(outcome, SnapshotPackFailed)
      assert.strictEqual(outcome.path, './README.md')
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  )

  /**
   * The cap is what the wire carries, not what the files hold: one byte of content still costs a header block, a padded
   * content block and the two closing blocks, so counting content alone lets a tiny snapshot past its limit.
   */
  it.live('measures the byte cap over the wire framing, not over content alone', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const repo = yield* scratchRepo
      yield* fs.writeFileString(path.join(repo.project, 'tiny.txt'), 'x')
      const outcome = yield* packSnapshot({ root: repo.project, files: ['tiny.txt'], maxBytes: 1536 }).pipe(Effect.flip)
      assert.instanceOf(outcome, SnapshotPackFailed)
      // 512 header + 512 padded content + 2 x 512 closing blocks for one byte of content.
      assert.match(outcome.message, /2048 bytes/)
      const packed = yield* packSnapshot({ root: repo.project, files: ['tiny.txt'], maxBytes: 2048 })
      assert.strictEqual(packed.bytes.length, 2048)
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  )

  it.live('answers the same bytes for the same workspace twice', () =>
    Effect.gen(function* () {
      const repo = yield* scratchRepo
      const first = yield* packSnapshot({ root: repo.project, files: repo.tracked })
      const second = yield* packSnapshot({ root: repo.project, files: [...repo.tracked].reverse() })
      assert.deepStrictEqual(second.bytes, first.bytes)
      assert.deepStrictEqual(second.files, first.files)
    }).pipe(Effect.provide(NodeServices.layer), Effect.scoped),
  )
})
