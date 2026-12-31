import { Config, Effect, FileSystem, Option, Path, Schema } from 'effect'
import { deniedDirectory, deniedFile } from './snapshot.ts'

/**
 * The archive a paired server receives from a peer, read back into the files a test can run.
 *
 * This module reads exactly one flavour of archive: the regular-file `ustar` subset `tooling/test-remote/snapshot.ts`
 * already writes — one header per regular file, that file's content padded to a block, then two zero blocks. Everything
 * else is refused before a byte reaches the filesystem: another magic or version, a record that is a link or a
 * directory, a header whose checksum does not add up, content that runs past the bytes that arrived, a missing
 * terminator, a name that is not the canonical portable spelling of a path inside the stage, a path stored twice or
 * stored as both a file and a directory, a denied name, or a size the limits do not allow. No `tar` binary is invoked on
 * received bytes.
 */

export class ReceivedSnapshotFailed extends Schema.TaggedError<ReceivedSnapshotFailed>()('ReceivedSnapshotFailed', {
  path: Schema.String,
  message: Schema.String,
  hint: Schema.String,
}) {}

/**
 * What a receiver accepts, stated by the caller and never relaxed by a default: the archive's wire bytes, one file's
 * content, and how many files an archive may hold.
 */
export interface ReceivedSnapshotLimits {
  /** Bytes of archive accepted: headers, content, padding and terminator included. */
  readonly maxBytes: number
  /** Bytes one file's content may occupy. */
  readonly maxFileBytes: number
  /** Regular files one archive may hold. */
  readonly maxFiles: number
}

/** The shared contract limits both ends start from: a change to one reaches the sender in the same revision. */
export const receivedSnapshotLimits: ReceivedSnapshotLimits = {
  maxBytes: 128 * 1024 ** 2,
  maxFileBytes: 32 * 1024 ** 2,
  maxFiles: 32_768,
}

/** One regular file the archive was validated to hold. */
interface StagedFile {
  /** `/`-separated, relative to the stage root: exactly the name the header stored. */
  readonly path: string
  readonly size: number
}

/** A validated archive materialized in a private stage the caller's scope owns and removes. */
interface StagedSnapshot {
  /** The stage's directory: `0700`, outside the installation home, removed when the caller's scope closes. */
  readonly root: string
  /** The regular files the stage holds, sorted by path. */
  readonly files: ReadonlyArray<StagedFile>
  /** The archive's wire bytes, which is what a caller counts against its transfer budget. */
  readonly bytes: number
  /** The content bytes the stage holds: the archive minus headers, padding and terminator. */
  readonly contentBytes: number
}

export interface StageReceivedSnapshotInput {
  readonly archive: Uint8Array
  /** Stated by the caller: `receivedSnapshotLimits` unless the run configures otherwise. Never optional. */
  readonly limits: ReceivedSnapshotLimits
  /**
   * The installation home a stage must never sit inside: `NOTRECODE_HOME`, else `$HOME/.notrecode`. Defaults to this
   * process's; a test passes the home it built.
   */
  readonly notrecodeHome?: string | undefined
}

/** One tar block. Every header is a block, every file's content is padded to a multiple of it. */
const block = 512
const nameLength = 100
const sizeOffset = 124
const sizeLength = 12
const checksumOffset = 148
const checksumLength = 8
const typeOffset = 156
const magicOffset = 257
const versionOffset = 263
const prefixOffset = 345
const prefixLength = 155
const terminatorBlocks = 2

/** A scratch stage is named for its owner, so a leftover is traceable and a test can count what a refusal left. */
const stagePrefix = 'notrecode-received-'

/** `0700` for the stage and its directories, `0600` for its files: nobody else on the machine reads a received tree. */
const stageDirectoryMode = 0o700
const stagedFileMode = 0o600

const decoder = new TextDecoder('utf-8', { fatal: true })

const refusal = (path: string, message: string, hint: string) => new ReceivedSnapshotFailed({ path, message, hint })

const closingHint = 'Ask the sending machine to send the whole archive again, with its two closing zero blocks: an incomplete upload is never staged.'

const headerHint = 'Ask the sending machine to pack the snapshot again: a header this receiver cannot read is not staged.'

const writeHint = 'Remove whatever filled the temporary folder and run the test again: a received tree is staged in full or not at all.'

const decodeText = (bytes: Uint8Array) => {
  try {
    return decoder.decode(bytes)
  } catch {
    return undefined
  }
}

/** A header field's value: the bytes before its first NUL, since every name field is NUL-terminated. */
const field = (head: Uint8Array, offset: number, length: number) => {
  const bytes = head.subarray(offset, offset + length)
  const end = bytes.indexOf(0)
  return bytes.subarray(0, end === -1 ? bytes.length : end)
}

/** A header field read, or the refusal that says why its bytes are not what it claims to be. */
type Read = { readonly of: number } | { readonly refused: ReceivedSnapshotFailed }

const read = (of: number): Read => ({ of })
const refused = (error: ReceivedSnapshotFailed): Read => ({ refused: error })

/** A tar numeric field: octal digits, space or NUL padded. Anything else refuses, so a lie never becomes a number. */
const readOctal = (bytes: Uint8Array, path: string, label: string): Read => {
  let digits = ''
  for (const byte of bytes) {
    if (byte === 0x20 || byte === 0x00) continue
    if (byte < 0x30 || byte > 0x37) return refused(refusal(path, `the header's ${label} field is not octal`, headerHint))
    digits += String.fromCharCode(byte)
  }
  if (digits === '') return refused(refusal(path, `the header's ${label} field is empty`, headerHint))
  return read(Number.parseInt(digits, 8))
}

/**
 * The checksum a header promises against the one it computes: its bytes summed with the checksum field read as spaces.
 * A header that fails this is a corrupted or forged block, never a file to write.
 */
const readChecksum = (head: Uint8Array, path: string): Read => {
  const promised = readOctal(head.subarray(checksumOffset, checksumOffset + checksumLength), path, 'checksum')
  if ('refused' in promised) return promised
  let computed = 0
  for (let index = 0; index < head.length; index += 1)
    computed += index >= checksumOffset && index < checksumOffset + checksumLength ? 0x20 : (head[index] ?? 0)
  if (computed !== promised.of)
    return refused(
      refusal(
        path,
        `the header's checksum does not add up: it promises ${promised.of}, its bytes sum to ${computed}`,
        'Ask the sending machine to send the snapshot again: an archive that arrived corrupted is never staged.',
      ),
    )
  return read(computed)
}

/**
 * The canonical portable form of a stored name, or `undefined` when it has none. A name that would need normalizing, or
 * that a `/`-separated path could spell two ways, is refused instead of repaired: what a stage writes is exactly the name
 * the archive stored.
 */
const canonicalPath = (stored: string) => {
  const portable = stored.replaceAll('\\', '/')
  const segments = portable.split('/')
  const canonical =
    portable === stored && portable !== '' && !portable.startsWith('/') && segments.every(segment => segment !== '' && segment !== '.' && segment !== '..')
  return canonical ? portable : undefined
}

const isDenied = (file: string) => file.split('/').some(segment => deniedDirectory(segment)) || deniedFile(file.slice(file.lastIndexOf('/') + 1))

/** One regular file a validated archive holds: the name it stores and where its content sits in the received bytes. */
interface AssessedFile {
  readonly path: string
  readonly size: number
  readonly offset: number
}

const zeroBlock = (head: Uint8Array) => {
  for (const byte of head) if (byte !== 0) return false
  return true
}

/**
 * Reads the archive's headers and proves every claim they make before a directory exists: the magic and version this
 * receiver reads, each checksum, each offset against the bytes that actually arrived, the closing zero blocks, and for
 * each name its canonical form, its uniqueness, its place among the directories the archive implies, the deny-list and
 * the limits. It answers the files it validated, sorted by path.
 */
const assess = Effect.fn('fleet received snapshot assess')(function* (archive: Uint8Array, limits: ReceivedSnapshotLimits) {
  const size = archive.length
  if (size > limits.maxBytes)
    return yield* refusal(
      '',
      `the archive is ${size} bytes, over the ${limits.maxBytes} bytes a receiver accepts`,
      'Raise the transfer limit on both machines, or send fewer paths: nothing was staged.',
    )

  const files: Array<AssessedFile> = []
  const named = new Set<string>()
  const directories = new Set<string>()
  let offset = 0
  let closed = false
  while (offset + block <= size) {
    const head = archive.subarray(offset, offset + block)
    if (zeroBlock(head)) {
      const rest = archive.subarray(offset)
      if (rest.length < block * terminatorBlocks) return yield* refusal('', 'the archive closes with one zero block instead of its terminator', closingHint)
      if (!zeroBlock(rest)) return yield* refusal('', 'the archive carries bytes after its terminator blocks', closingHint)
      closed = true
      break
    }
    const magic = decodeText(field(head, magicOffset, 6))
    const version = decodeText(field(head, versionOffset, 2))
    if (magic !== 'ustar' || version !== '00')
      return yield* refusal(
        '',
        'the archive is not the ustar flavour a receiver reads',
        'Pack a snapshot with this harness: an archive from another tool, or the GNU flavour, is refused rather than guessed at.',
      )
    const typeflag = head[typeOffset] ?? 0
    const name = decodeText(field(head, 0, nameLength))
    const prefix = decodeText(field(head, prefixOffset, prefixLength))
    if (name === undefined || prefix === undefined)
      return yield* refusal(
        '',
        'a header name is not valid UTF-8',
        'Ask the sending machine to pack the snapshot again: a name this receiver cannot read is not staged.',
      )
    const stored = prefix === '' ? name : `${prefix}/${name}`
    if (typeflag !== 0x30 && typeflag !== 0x00)
      return yield* refusal(
        stored,
        `${stored} is not a regular file: its header stores typeflag ${String.fromCharCode(typeflag)}`,
        'A receiver stages regular files only: links, folders and long-name records are refused, never followed or created.',
      )
    const checksum = readChecksum(head, stored)
    if ('refused' in checksum) return yield* checksum.refused
    const path = canonicalPath(stored)
    if (path === undefined)
      return yield* refusal(
        stored,
        `${stored} is not a canonical path inside the stage`,
        'Name a `/`-separated path relative to the stage root, with no empty, `.` or `..` segment and no backslash: a name that needs normalizing is refused.',
      )
    if (named.has(path))
      return yield* refusal(
        path,
        `the archive stores ${path} twice`,
        'Ask the sending machine to pack the snapshot again: one archive holds one entry per path.',
      )
    if (directories.has(path))
      return yield* refusal(
        path,
        `the archive stores ${path} as a file and as a folder`,
        'Ask the sending machine to pack the snapshot again: a path cannot be both an entry and a parent folder.',
      )
    for (let cut = path.lastIndexOf('/'); cut > 0; cut = path.lastIndexOf('/', cut - 1)) {
      const ancestor = path.slice(0, cut)
      if (named.has(ancestor))
        return yield* refusal(
          path,
          `the archive stores ${ancestor} as a file, so ${path} cannot also be a folder`,
          'Ask the sending machine to pack the snapshot again: a path cannot be both an entry and a parent folder.',
        )
      directories.add(ancestor)
    }
    if (isDenied(path))
      return yield* refusal(
        path,
        `${path} is never carried: a snapshot refuses that name`,
        'Ship a file like this as an explicit input instead: credentials, environment files, databases and VCS internals never cross machines.',
      )
    const contentSize = readOctal(head.subarray(sizeOffset, sizeOffset + sizeLength), path, 'size')
    if ('refused' in contentSize) return yield* contentSize.refused
    if (contentSize.of > limits.maxFileBytes)
      return yield* refusal(
        path,
        `${path} is ${contentSize.of} bytes, over the ${limits.maxFileBytes} bytes a file may hold`,
        'Send fewer or smaller files, or raise the per-file limit on both machines: nothing was staged.',
      )
    if (offset + block + contentSize.of > size)
      return yield* refusal(
        path,
        `the archive is truncated before the content ${path} promises`,
        'Ask the sending machine to send the snapshot again: an incomplete archive is never staged.',
      )
    if (files.length + 1 > limits.maxFiles)
      return yield* refusal(
        path,
        `the archive holds more than the ${limits.maxFiles} files a receiver accepts`,
        'Send fewer paths, or raise the file-count limit on both machines: nothing was staged.',
      )
    named.add(path)
    files.push({ path, size: contentSize.of, offset: offset + block })
    offset += block + Math.ceil(contentSize.of / block) * block
  }
  if (!closed)
    return yield* refusal('', offset >= size ? 'the archive has no terminator blocks' : 'the archive is truncated: a header block never completes', closingHint)

  return [...files].sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0))
})

const homeVariable = (name: string) =>
  Config.option(Config.String(name)).pipe(
    Effect.mapError(() => refusal(name, `${name} could not be read`, 'Check the environment the receiver runs in, then run the test again.')),
  )

/** The installation home this process belongs to (`NOTRECODE_HOME`, else `$HOME/.notrecode`), when it is knowable. */
const notrecodeHomeOf = Effect.gen(function* () {
  const path = yield* Path.Path
  const explicit = yield* homeVariable('NOTRECODE_HOME')
  if (Option.isSome(explicit)) return path.resolve(explicit.value)
  const userHome = yield* homeVariable('HOME')

  return Option.isSome(userHome) ? path.join(path.resolve(userHome.value), '.notrecode') : undefined
})

/** True when `target` is `base` or a descendant of it. */
const related = (path: Path.Path, base: string, target: string) => {
  const relative = path.relative(base, target)
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
}

/**
 * Refuses a stage that would sit in, or above, the installation home. The stage's location is the system's temporary
 * directory and nothing a caller names, so this guard only fires on a machine whose temporary directory is the
 * installation itself or its parent; it fails closed rather than write a received tree beside the installation's data.
 */
const refuseInstallationHome = Effect.fn('fleet received snapshot home guard')(function* (root: string, notrecodeHome: string | undefined) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const configured = notrecodeHome ?? (yield* notrecodeHomeOf)
  if (configured === undefined) return
  const resolved = (target: string) => fs.realPath(target).pipe(Effect.option, Effect.map(Option.getOrElse(() => path.resolve(target))))
  const home = yield* resolved(configured)
  const candidate = yield* resolved(root)
  if (!related(path, candidate, home) && !related(path, home, candidate)) return
  return yield* refusal(
    root,
    `the stage ${candidate} overlaps the NOTREcode home ${home}`,
    'A received snapshot is staged outside the installation, never in or above it: point TMPDIR at a folder outside the home and run the test again.',
  )
})

/** Writes one validated file into the stage, its directories at `0700` and the file at `0600`. */
const materialize = Effect.fn('fleet received snapshot materialize')(function* (root: string, archive: Uint8Array, files: ReadonlyArray<AssessedFile>) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const made = new Set<string>()
  for (const file of files) {
    for (let cut = file.path.lastIndexOf('/'); cut > 0; cut = file.path.lastIndexOf('/', cut - 1)) {
      const ancestor = file.path.slice(0, cut)
      if (made.has(ancestor)) continue
      yield* fs
        .makeDirectory(path.join(root, ancestor), { recursive: true, mode: stageDirectoryMode })
        .pipe(Effect.mapError(() => refusal(file.path, `the stage could not hold the folder ${ancestor}`, writeHint)))
      made.add(ancestor)
    }
    yield* fs
      .writeFile(path.join(root, file.path), archive.subarray(file.offset, file.offset + file.size), { mode: stagedFileMode })
      .pipe(Effect.mapError(() => refusal(file.path, 'the file could not be written into the stage', writeHint)))
  }
})

/**
 * Validates a received archive, then stages it in a private (`0700`) directory under the system's temporary directory,
 * outside the installation home, whose removal is registered on the caller's scope before the first file is written: the
 * caller owns that scope, and an interrupted stage takes only its own directory with it. Files are written `0600`, and
 * the inventory says exactly which regular files the stage holds.
 */
export const stageReceivedSnapshot = Effect.fn('fleet received snapshot stage')(function* (input: StageReceivedSnapshotInput) {
  const fs = yield* FileSystem.FileSystem
  const files = yield* assess(input.archive, input.limits)
  const root = yield* fs
    .makeTempDirectoryScoped({ prefix: stagePrefix })
    .pipe(Effect.mapError(() => refusal('', 'a private stage folder could not be created', writeHint)))
  yield* refuseInstallationHome(root, input.notrecodeHome)
  yield* fs.chmod(root, stageDirectoryMode).pipe(Effect.mapError(() => refusal(root, 'the stage could not be made private', writeHint)))
  yield* materialize(root, input.archive, files)
  yield* Effect.annotateCurrentSpan({ files: files.length })

  return {
    root,
    files: files.map(file => ({ path: file.path, size: file.size })),
    bytes: input.archive.length,
    contentBytes: files.reduce((total, file) => total + file.size, 0),
  } satisfies StagedSnapshot
})
