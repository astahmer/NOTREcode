// oxlint-disable-next-line no-restricted-imports -- Effect's `FileSystem.Info` has no ctime and keeps mtime in milliseconds; only a bigint `lstat` gives the change stamp a content memo can trust.
import { type BigIntStats, lstatSync } from 'node:fs'
// oxlint-disable-next-line no-restricted-imports -- the same bigint `lstat`, off the main thread
import { lstat } from 'node:fs/promises'
import { Context, Effect, Layer, Option } from 'effect'

/**
 * What changes whenever a file's content may have changed: its identity, its size and both times in nanoseconds. A
 * writer can set mtime back (`touch -r`), but no user-space call sets ctime, so a write always moves the stamp.
 */
export interface FileChangeStamp {
  /** What the entry itself is: a link is never followed. */
  readonly kind: 'File' | 'Directory' | 'SymbolicLink' | 'Other'
  readonly dev: bigint
  readonly ino: bigint
  readonly size: bigint
  readonly mtimeNs: bigint
  readonly ctimeNs: bigint
}

export interface FileStampShape {
  /** The entry's own stamp, never following a link; none where the host cannot tell (a browser, a worker) or it is gone. */
  readonly stamp: (path: string) => Effect.Effect<Option.Option<FileChangeStamp>>
  /**
   * The same stamp at once, without Node's four file threads: for one small file read on a path callers wait on, where
   * the call takes microseconds and a queue behind other file work takes milliseconds. `Absent` is only answered when the
   * host knows there is no such entry; a host that cannot tell, or may not look, answers `Unknown`.
   */
  readonly stampNow: (path: string) => FileStampNow
  /** `stamp` for each path in order, for thousands at once: about a fifth of the processor time of asking one by one. */
  readonly stampAll: (paths: ReadonlyArray<string>) => Effect.Effect<ReadonlyArray<Option.Option<FileChangeStamp>>>
}

type FileStampNow = { readonly _tag: 'Present'; readonly stamp: FileChangeStamp } | { readonly _tag: 'Absent' } | { readonly _tag: 'Unknown' }

const kindOf = (info: { isFile: () => boolean; isDirectory: () => boolean; isSymbolicLink: () => boolean }): FileChangeStamp['kind'] => {
  if (info.isFile()) return 'File'
  if (info.isDirectory()) return 'Directory'
  if (info.isSymbolicLink()) return 'SymbolicLink'
  return 'Other'
}

const stampOf = (info: BigIntStats): FileChangeStamp => ({
  kind: kindOf(info),
  dev: info.dev,
  ino: info.ino,
  size: info.size,
  mtimeNs: info.mtimeNs,
  ctimeNs: info.ctimeNs,
})

/** Files asked for before the event loop gets its turn: under a millisecond of work on a local disk. */
const stampSlice = 256

const nodeFileStamp: FileStampShape = {
  stampAll: paths =>
    Effect.gen(function* () {
      const found: Array<Option.Option<FileChangeStamp>> = []
      while (found.length < paths.length) {
        for (const path of paths.slice(found.length, found.length + stampSlice)) {
          const now = nodeFileStamp.stampNow(path)
          found.push(now._tag === 'Present' ? Option.some(now.stamp) : Option.none())
        }

        yield* Effect.yieldNow
      }

      return found
    }),
  stamp: path =>
    Effect.tryPromise(() => lstat(path, { bigint: true })).pipe(
      Effect.map(info => Option.some(stampOf(info))),
      Effect.orElseSucceed(() => Option.none<FileChangeStamp>()),
    ),
  stampNow: path => {
    try {
      const info = lstatSync(path, { bigint: true, throwIfNoEntry: false })
      return info === undefined ? { _tag: 'Absent' } : { _tag: 'Present', stamp: stampOf(info) }
    } catch {
      return { _tag: 'Unknown' }
    }
  },
}

const noFileStamp: FileStampShape = {
  stamp: () => Effect.succeedNone,
  stampNow: () => ({ _tag: 'Unknown' }),
  stampAll: paths => Effect.succeed(paths.map(() => Option.none())),
}

/** File change stamps. Defaults to the Node adapter like `Host`; a browser or worker entry provides `layerNone`. */
export const FileStamp = Context.Reference<FileStampShape>('@notrecode/host/FileStamp', { defaultValue: () => nodeFileStamp })

export const sameFileStamp = (left: FileChangeStamp, right: FileChangeStamp) =>
  left.kind === right.kind &&
  left.dev === right.dev &&
  left.ino === right.ino &&
  left.size === right.size &&
  left.mtimeNs === right.mtimeNs &&
  left.ctimeNs === right.ctimeNs

/**
 * True while a write in the same timestamp tick could leave the stamp as it is: a content memo taken this close to the
 * file's last change is never reused. A window of zero asks for no such protection, so a stamp slightly ahead of the wall
 * clock (Linux stamps files from a clock that can run a tick ahead) never disables the memo.
 */
export const isRacyStamp = (stamp: FileChangeStamp, nowNanos: bigint, windowNanos: bigint) => {
  const changed = stamp.mtimeNs > stamp.ctimeNs ? stamp.mtimeNs : stamp.ctimeNs
  return windowNanos > 0n && nowNanos - changed < windowNanos
}

export class FileStamps {
  /** No stamps: every caller re-reads what it would have memoized. */
  static readonly layerNone: Layer.Layer<never> = Layer.succeed(FileStamp, noFileStamp)
}
