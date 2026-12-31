import { assert, it } from '@effect/vitest'
import { Deferred, Effect, Fiber, FileSystem, Path } from 'effect'
import { packSnapshot } from '../../../tooling/test-remote/snapshot.ts'
import { ReceivedSnapshotFailed, receivedSnapshotLimits, stageReceivedSnapshot } from '../src/received-snapshot.ts'
import { platformLayer } from './cluster.ts'

/**
 * A pair's archive, received. The bytes below are what the sender already emits (`tooling/test-remote/snapshot.ts`): the
 * receiver reads that one `ustar` subset and nothing else, refuses everything it cannot prove about it, and writes only
 * after every check passed. No `tar` binary runs anywhere in this file.
 */

const block = 512
const utf8 = new TextEncoder()

const write = (target: Uint8Array, offset: number, bytes: Uint8Array) => {
  target.set(bytes.subarray(0, Math.max(0, target.length - offset)), offset)
}

const writeOctal = (target: Uint8Array, offset: number, length: number, value: number) => {
  write(target, offset, utf8.encode(`${value.toString(8).padStart(length - 1, '0')}\0`))
}

/** The padding a file's content carries so the next header lands on a block boundary. */
const padLength = (size: number) => (block - (size % block)) % block

interface FrameOptions {
  /** The stored name; over 100 bytes splits into name and prefix at a `/`, as the sender does. */
  readonly path: string
  readonly content?: Uint8Array | undefined
  /** The `typeflag` byte; `'0'` is a regular file, everything else is a record the receiver refuses. */
  readonly typeflag?: number | undefined
  readonly magic?: string | undefined
  readonly version?: string | undefined
  /** Written into the size field instead of the content length, to make a header lie about its content. */
  readonly sizeText?: string | undefined
  /** Added to the computed checksum, so a header no longer adds up. */
  readonly checksumDelta?: number | undefined
  /** Overrides the mode octals a header carries. */
  readonly mode?: number | undefined
}

const splitName = (file: string) => {
  const whole = utf8.encode(file)
  if (whole.length <= 100) return { name: whole, prefix: new Uint8Array(0) }
  for (let index = file.length - 1; index >= 0; index -= 1) {
    if (file[index] !== '/') continue
    const prefix = utf8.encode(file.slice(0, index))
    const name = utf8.encode(file.slice(index + 1))
    if (prefix.length <= 155 && name.length <= 100) return { name, prefix }
  }
  return undefined
}

/** One `ustar` header block exactly as the sender writes it, with the fields a malformed-archive case needs to bend. */
const headerBlock = (options: FrameOptions) => {
  const split = splitName(options.path)
  const size = (options.content ?? new Uint8Array(0)).length
  const head = new Uint8Array(block)
  if (split !== undefined) {
    write(head, 0, split.name)
    write(head, 345, split.prefix)
  }
  writeOctal(head, 100, 8, options.mode ?? 0o644)
  writeOctal(head, 108, 8, 0)
  writeOctal(head, 116, 8, 0)
  if (options.sizeText === undefined) writeOctal(head, 124, 12, size)
  else write(head, 124, utf8.encode(options.sizeText))
  writeOctal(head, 136, 12, 0)
  head.fill(0x20, 148, 156)
  head[156] = options.typeflag ?? 0x30
  write(head, 257, utf8.encode(options.magic ?? 'ustar\0'))
  write(head, 263, utf8.encode(options.version ?? '00'))
  const sum = head.reduce((total, byte) => total + byte, 0) + (options.checksumDelta ?? 0)
  write(head, 148, utf8.encode(`${sum.toString(8).padStart(6, '0')}\0 `))
  return head
}

const entry = (options: FrameOptions) => {
  const content = options.content ?? new Uint8Array(0)
  const framed = new Uint8Array(block + content.length + padLength(content.length))
  framed.set(headerBlock(options), 0)
  framed.set(content, block)
  return framed
}

/** Two zero blocks close an archive, as the sender writes them. */
const terminator = () => new Uint8Array(block * 2)

/** A terminator that is followed by one stray byte: an upload that kept writing past its own end. */
const trailingBytes = () => {
  const closing = new Uint8Array(block * 2 + 1)
  closing[closing.length - 1] = 0x41
  return closing
}

const archiveOf = (entries: ReadonlyArray<Uint8Array>, closing: Uint8Array = terminator()) => {
  const total = entries.reduce((count, bytes) => count + bytes.length, closing.length)
  const archive = new Uint8Array(total)
  let at = 0
  for (const bytes of [...entries, closing]) {
    archive.set(bytes, at)
    at += bytes.length
  }
  return archive
}

const bytesOf = (text: string) => utf8.encode(text)

/** The staged bytes of one file, so a case compares content rather than its shape. */
const readStaged = (root: string, file: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    return yield* fs.readFile(path.join(root, file))
  })

const stage = (archive: Uint8Array, limits = receivedSnapshotLimits) => stageReceivedSnapshot({ archive, limits })

/**
 * The stage directory prefix, so a case can prove no directory was created for an archive that failed validation: the
 * system's temporary directory is where a stage may appear, and nothing else in this file uses that prefix.
 */
const stagePrefix = 'notrecode-received-'

const scratchParent = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const probe = yield* fs.makeTempDirectory({ prefix: 'notrecode-received-probe-' })
  yield* fs.remove(probe, { recursive: true }).pipe(Effect.orDie)

  return path.dirname(probe)
})

const stagesPresent = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const parent = yield* scratchParent
  const names = yield* fs.readDirectory(parent)

  return new Set(names.filter(name => name.startsWith(stagePrefix)))
})

it.live('stages a checked regular archive and keeps every file byte for byte', () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-home-' })
    const workspace = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-workspace-' })
    // A long directory name takes the prefix field, and the content is not text: a byte lost in staging shows up.
    const deep = 'd'.repeat(120)
    const binary = new Uint8Array(1024)
    for (let index = 0; index < binary.length; index += 1) binary[index] = index % 256
    yield* fs.makeDirectory(path.join(workspace, deep, 'nested'), { recursive: true })
    yield* fs.writeFileString(path.join(workspace, 'README.md'), '# project\n')
    yield* fs.writeFile(path.join(workspace, deep, 'nested', 'payload.bin'), binary)
    yield* fs.writeFileString(path.join(workspace, 'src.ts'), 'export const answer = 42\n')

    const packed = yield* packSnapshot({ root: workspace, files: ['README.md', `${deep}/nested/payload.bin`, 'src.ts'] })
    const staged = yield* stageReceivedSnapshot({ archive: packed.bytes, limits: receivedSnapshotLimits, notrecodeHome: home })

    assert.deepStrictEqual(
      staged.files.map(file => file.path),
      packed.files.map(file => file.path),
    )
    assert.deepStrictEqual(
      staged.files.map(file => file.size),
      packed.files.map(file => file.size),
    )
    assert.strictEqual(staged.bytes, packed.bytes.length)
    assert.deepStrictEqual(yield* readStaged(staged.root, 'README.md'), bytesOf('# project\n'))
    assert.deepStrictEqual(yield* readStaged(staged.root, 'src.ts'), bytesOf('export const answer = 42\n'))
    assert.deepStrictEqual(yield* readStaged(staged.root, `${deep}/nested/payload.bin`), binary)

    // A private stage outside the installation home, files readable by their owner only.
    const realHome = yield* fs.realPath(home)
    const realRoot = yield* fs.realPath(staged.root)
    assert.isFalse(realRoot === realHome || realRoot.startsWith(`${realHome}${path.sep}`))
    assert.strictEqual((yield* fs.stat(realRoot)).mode & 0o777, 0o700)
    for (const file of staged.files) {
      const info = yield* fs.stat(path.join(realRoot, file.path))
      assert.strictEqual(info.mode & 0o777, 0o600)
    }
  }).pipe(Effect.scoped, Effect.provide(platformLayer)),
)

it.live('refuses a malformed or truncated archive before it creates a stage', () =>
  Effect.gen(function* () {
    const sound = { path: 'kept.txt', content: bytesOf('kept\n') }
    const whole = archiveOf([entry(sound)])
    const cases: ReadonlyArray<readonly [string, Uint8Array, string]> = [
      ['a header cut in half', whole.subarray(0, 300), 'truncated'],
      ['a content block cut short', whole.subarray(0, block + 2), 'truncated'],
      ['an archive with no closing blocks', whole.subarray(0, block + padLength(5) + 5), 'terminator'],
      ['bytes after the closing blocks', archiveOf([entry(sound)], trailingBytes()), 'terminator'],
      ['a header whose checksum does not add up', archiveOf([entry({ ...sound, checksumDelta: 7 })]), 'checksum'],
      ['a header with no ustar magic', archiveOf([entry({ ...sound, magic: 'ustar ' })]), 'ustar'],
      ['a header with another ustar version', archiveOf([entry({ ...sound, version: '01' })]), 'ustar'],
      ['a header whose size is not octal', archiveOf([entry({ ...sound, sizeText: '00000000zzz\0' })]), 'size'],
      ['a symlink record', archiveOf([entry({ path: 'link', typeflag: 0x32 })]), 'regular file'],
      ['a directory record', archiveOf([entry({ path: 'dir/', typeflag: 0x35 })]), 'regular file'],
      ['a hard link record', archiveOf([entry({ path: 'link', typeflag: 0x31 })]), 'regular file'],
      ['a GNU long-name record', archiveOf([entry({ path: 'long', typeflag: 0x4c })]), 'regular file'],
    ]
    const before = yield* stagesPresent
    for (const [label, bytes, expected] of cases) {
      const refused = yield* Effect.flip(stage(bytes)).pipe(Effect.map(error => ({ error, label })))
      assert.strictEqual(refused.error._tag, 'ReceivedSnapshotFailed', label)
      assert.isTrue(refused.error instanceof ReceivedSnapshotFailed, label)
      assert.include(refused.error.message, expected, label)
      assert.isAbove(refused.error.hint.length, 0, label)
    }
    assert.deepStrictEqual(yield* stagesPresent, before)
  }).pipe(Effect.provide(platformLayer)),
)

it.live('refuses a duplicate, non-canonical or conflicting path before it creates a stage', () =>
  Effect.gen(function* () {
    const cases: ReadonlyArray<readonly [string, ReadonlyArray<string>, string]> = [
      ['the same path twice', ['twice.txt', 'twice.txt'], 'twice'],
      ['a path that climbs out', ['../outside.txt'], 'canonical'],
      ['a path with a dot segment', ['./dotted.txt'], 'canonical'],
      ['a path with an empty segment', ['a//b.txt'], 'canonical'],
      ['an absolute path', ['/etc/passwd'], 'canonical'],
      ['a path that needs normalizing', ['a/../b.txt'], 'canonical'],
      ['a path that names a directory and a file', ['dir', 'dir/child.txt'], 'folder'],
    ]
    const before = yield* stagesPresent
    for (const [label, paths, expected] of cases) {
      const archive = archiveOf(paths.map(path => entry({ path, content: bytesOf(path.length.toString()) })))
      const refused = yield* Effect.flip(stage(archive)).pipe(Effect.map(error => ({ error, label })))
      assert.strictEqual(refused.error._tag, 'ReceivedSnapshotFailed', label)
      assert.include(refused.error.message, expected, label)
    }
    assert.deepStrictEqual(yield* stagesPresent, before)
  }).pipe(Effect.provide(platformLayer)),
)

it.live('refuses a denied file or directory an archive still holds', () =>
  Effect.gen(function* () {
    const before = yield* stagesPresent
    for (const path of ['.env', '.env.local', 'node_modules/left-pad/index.js', 'id_rsa', 'secret.pem', '.git/config', 'data/app.sqlite', '.jj/repo/store']) {
      const refused = yield* Effect.flip(stage(archiveOf([entry({ path, content: bytesOf('secret') })]))).pipe(Effect.map(error => ({ error, path })))
      assert.strictEqual(refused.error._tag, 'ReceivedSnapshotFailed', path)
      assert.include(refused.error.message, 'never carried', path)
    }
    assert.deepStrictEqual(yield* stagesPresent, before)
  }).pipe(Effect.provide(platformLayer)),
)

it.live('refuses an archive over the shared limits, and the contract limits are the stated ones', () =>
  Effect.gen(function* () {
    assert.deepStrictEqual(receivedSnapshotLimits, { maxBytes: 128 * 1024 ** 2, maxFileBytes: 32 * 1024 ** 2, maxFiles: 32_768 })
    const before = yield* stagesPresent
    const twoFiles = archiveOf([entry({ path: 'a.txt', content: bytesOf('aaaa') }), entry({ path: 'b.txt', content: bytesOf('bbbbbbbbbb') })])
    const cases: ReadonlyArray<readonly [string, Uint8Array, typeof receivedSnapshotLimits, string]> = [
      ['an archive larger than the byte limit', twoFiles, { ...receivedSnapshotLimits, maxBytes: 1024 }, 'bytes'],
      ['a file larger than the per-file limit', twoFiles, { ...receivedSnapshotLimits, maxFileBytes: 9 }, 'b.txt'],
      ['more files than the file limit', twoFiles, { ...receivedSnapshotLimits, maxFiles: 1 }, 'files'],
    ]
    for (const [label, archive, limits, expected] of cases) {
      const refused = yield* Effect.flip(stage(archive, limits)).pipe(Effect.map(error => ({ error, label })))
      assert.strictEqual(refused.error._tag, 'ReceivedSnapshotFailed', label)
      assert.include(refused.error.message, expected, label)
    }
    assert.deepStrictEqual(yield* stagesPresent, before)
  }).pipe(Effect.provide(platformLayer)),
)

/**
 * A stage belongs to the caller's scope: an interrupted materialization leaves no directory behind, and nothing else on
 * disk moves. The sibling is the fixture a caller built; a stage that cleaned up too much would take it with it.
 */
it.live('an interrupted stage removes only its scoped stage', () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const sibling = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-sibling-' })
    yield* fs.writeFileString(path.join(sibling, 'kept.txt'), 'kept\n')
    const archive = archiveOf([entry({ path: 'src/app.ts', content: bytesOf('export {}\n') })])
    // The stage's root crosses to this fiber through the deferred, so the staged tree can be inspected before it goes.
    const published = yield* Deferred.make<string>()

    const fiber = yield* Effect.forkChild(
      Effect.scoped(
        Effect.gen(function* () {
          const staged = yield* stage(archive)
          yield* Deferred.succeed(published, staged.root)
          return yield* Effect.never
        }),
      ),
      // Started now, not at the next yield: the stage must exist before the assertion below runs.
      { startImmediately: true },
    )
    const root = yield* Deferred.await(published)
    assert.isTrue(yield* fs.exists(root))
    yield* Fiber.interrupt(fiber)

    assert.isFalse(yield* fs.exists(root))
    assert.strictEqual(yield* fs.readFileString(path.join(sibling, 'kept.txt')), 'kept\n')
  }).pipe(Effect.scoped, Effect.provide(platformLayer)),
)
