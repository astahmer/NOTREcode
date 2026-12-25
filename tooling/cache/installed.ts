import { Effect, FileSystem, Option, Path } from 'effect'
import { Digest } from 'effect/crypto'
import { Base64 } from 'effect/encoding'
import { type FileChangeStamp, FileStamp } from '@notrecode/host'
import { digest } from './inputs.ts'

/**
 * What a test named that git does not track, as it is on disk: a file a build left (`docs/reference`, a `dist`), and
 * everything under a workspace package's own `node_modules`. The installed lockfile in every key says what should be
 * there, not what is: an edited file, a package a stopped install left out and a folder a tool added all keep the
 * lockfile. A package a test only imports is not traced, nor is a read under the root `node_modules`: there the lockfile
 * still speaks alone.
 */
export type Installed = (input: { readonly path: string; readonly names: boolean }) => Effect.Effect<string>

export const isInstalledPath = (path: string) => /\/node_modules(?:\/|$)/u.test(path)

const recentStamp = (found: FileChangeStamp, since: number) => [found.mtimeNs, found.ctimeNs].some(time => Number(time / 1_000_000n) >= since)

/**
 * Whether what is at a path changed at or after `since` (milliseconds): a test may have seen what was there before. The
 * change time counts beside the write time, because a file put back with its old write time is still another file. Where
 * nothing is, the nearest folder above answers: a name that went changes the time of the folder that held it. With `names`
 * the folders below count too.
 */
export const changedSince = Effect.fn('cache changed since')(function* (input: { readonly at: string; readonly names: boolean; readonly since: number }) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const { stamp } = yield* FileStamp
  const recent = (found: FileChangeStamp) => recentStamp(found, input.since)
  const changed = (at: string): Effect.Effect<boolean> =>
    Effect.gen(function* () {
      const found = yield* stamp(at)
      if (Option.isNone(found)) {
        const above = path.dirname(at)

        return above !== at && (yield* stampedRecently(above))
      }
      if (recent(found.value)) return true
      if (found.value.kind === 'SymbolicLink') return yield* Effect.flatMap(fs.realPath(at), changed)
      if (!input.names || found.value.kind !== 'Directory') return false
      for (const name of yield* fs.readDirectory(at)) {
        const below = path.join(at, name)
        if (Option.exists(yield* stamp(below), entry => entry.kind === 'Directory') && (yield* changed(below))) return true
      }

      return false
      // What cannot be read cannot be vouched for.
    }).pipe(Effect.orElseSucceed(() => true))
  const stampedRecently = (folder: string): Effect.Effect<boolean> =>
    Effect.flatMap(stamp(folder), found => {
      if (Option.isSome(found)) {
        if (recent(found.value) || found.value.kind !== 'SymbolicLink') return Effect.succeed(recent(found.value))

        return fs.realPath(folder).pipe(
          Effect.flatMap(stampedRecently),
          Effect.orElseSucceed(() => true),
        )
      }
      const above = path.dirname(folder)

      return above === folder ? Effect.succeed(false) : stampedRecently(above)
    })

  return yield* changed(input.at)
})

/** More links in a row than any system follows. */
const mostLinks = 40

/**
 * Whether another folder or link took a place on the way to `named` at or after `since`: a rename and a new link both
 * change the entry's own change time, while the file behind it keeps its old one. They change the time of the folder that
 * holds the entry too: where that one is old, a neighbour only came or went inside. Each link is followed by hand, so the
 * places on the way it leads to count too. Only what git does not track counts: the key holds the rest, and other tests
 * write into tracked folders all day. So does Vitest into the root `node_modules`, for which the lockfile speaks.
 */
export const replacedSince = Effect.fn('cache replaced since')(function* (input: {
  /** The checkout's real path. */
  readonly root: string
  readonly named: string
  readonly untracked: (path: string) => boolean
  readonly since: number
}) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const { stamp } = yield* FileStamp
  const inside = (at: string) => at.startsWith(`${input.root}/`)
  const replaced = (target: string, links: number): Effect.Effect<boolean> =>
    Effect.gen(function* () {
      if (links > mostLinks) return true
      // A link may name the checkout by another path (`/tmp` for `/private/tmp`).
      const to = inside(target) ? target : yield* fs.realPath(target).pipe(Effect.orElseSucceed(() => target))
      if (!inside(to)) return false
      const names = path.relative(input.root, to).split('/')
      const holder = yield* stamp(input.root)
      let holderChanged = Option.isNone(holder) || recentStamp(holder.value, input.since)
      for (const index of names.keys()) {
        const place = names.slice(0, index + 1).join('/')
        const at = path.join(input.root, place)
        const found = yield* stamp(at)
        // Where nothing is, `changedSince` asks the folder above.
        if (Option.isNone(found)) return false
        const placeChanged = recentStamp(found.value, input.since)
        if (place !== 'node_modules' && input.untracked(place) && placeChanged && holderChanged) return true
        holderChanged = placeChanged
        if (found.value.kind === 'SymbolicLink')
          return yield* replaced(path.resolve(path.dirname(at), yield* fs.readLink(at), ...names.slice(index + 1)), links + 1)
      }

      return false
      // What cannot be read cannot be vouched for.
    }).pipe(Effect.orElseSucceed(() => true))

  return yield* replaced(path.join(input.root, input.named), 0)
})

/** One reader per look at the checkout: it remembers its answers, so a run asks a fresh one afterwards. */
export const installedIn = Effect.fn('cache installed reader')(function* (cwd: string) {
  const services = yield* Effect.context<FileSystem.FileSystem | Path.Path | Digest.Digest>()
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path

  /** Every name under a folder with the target of each link: a link is named, never followed. */
  const namesUnder = (folder: string): Effect.Effect<ReadonlyArray<string>> =>
    Effect.gen(function* () {
      const entries = yield* fs.readDirectory(folder)
      const found = yield* Effect.forEach(entries, name =>
        Effect.gen(function* () {
          const at = path.join(folder, name)
          const target = yield* Effect.option(fs.readLink(at))
          if (Option.isSome(target)) return [`${name} -> ${target.value}`]
          if ((yield* fs.stat(at)).type !== 'Directory') return [name]

          return [`${name}/`, ...(yield* namesUnder(at)).map(inner => `${name}/${inner}`)]
        }),
      )

      return found.flat().sort()
    }).pipe(Effect.orElseSucceed(() => ['unreadable']))

  const stateOf = Effect.fn('cache installed state')(function* (input: { readonly path: string; readonly names: boolean }) {
    const at = path.join(cwd, input.path)
    const info = yield* Effect.option(fs.stat(at))
    if (Option.isNone(info)) return 'absent'
    if (info.value.type === 'Directory') return input.names ? `folder ${yield* digest(yield* namesUnder(at))}` : 'folder'
    if (info.value.type !== 'File') return info.value.type
    const bytes = yield* Effect.option(fs.readFile(at))

    return Option.isNone(bytes) ? 'unreadable' : `file ${yield* digest([Base64.encode(bytes.value)])}`
  })
  const seen = new Map<string, string>()

  const installed: Installed = input =>
    Effect.gen(function* () {
      const id = `${input.names} ${input.path}`
      const known = seen.get(id)
      if (known !== undefined) return known
      const state = yield* stateOf(input).pipe(Effect.provideContext(services), Effect.orDie)
      seen.set(id, state)

      return state
    })
  return installed
})
