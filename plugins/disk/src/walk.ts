/**
 * The walk behind `disk.usage`: one pass over every root, with a holder map per file that has more than one link, so a
 * byte hard-linked into the package store (or clone-shared, which the platform reports the same way) is counted once and
 * attributed only to the roots that could still release it. Order-independent: a root's unique bytes are the bytes whose
 * only holder is that root, whatever order the roots were walked in.
 *
 * On-disk bytes come from the platform's block count where it reports one, so a sparse file is measured as the space it
 * takes rather than as its logical length.
 */

import { Effect, FileSystem, Option, Path } from 'effect'
import type { DiskRoot, DiskRole, RoleBytes } from './contracts.ts'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

export interface DiskRootUsage {
  readonly root: DiskRoot
  readonly sizeBytes: number
  readonly uniqueBytes: number
  readonly sharedBytes: number
  readonly externalBytes: number
  readonly roles: RoleBytes
  readonly lastWriteMs: number | null
  readonly files: number
  /** False when the root hit its file budget: its bytes are a floor and its last write is unknown. */
  readonly complete: boolean
  /** True when its `node_modules` folders were left to the clone probe; `singleLinkBytes` is what the walk itself saw. */
  readonly dependenciesDeferred: boolean
  readonly singleLinkBytes: number
}

/**
 * One file with more than one link, as the walk saw it. `holders` counts the links this walk found per root, so
 * `links > holders.length` means part of the file is also held by a path outside every measured root.
 */
export interface DiskLink {
  readonly key: string
  readonly bytes: number
  readonly links: number
  readonly holders: ReadonlyArray<string>
}

export interface DiskWalkInput {
  readonly roots: ReadonlyArray<DiskRoot>
  /** Stop adding files to one root after this many and mark that root incomplete; the next root still gets its own. Default 2 000 000. */
  readonly maxFiles?: number | undefined
  /**
   * Leave `node_modules` folders unwalked. On a volume that clones, pnpm's copies are clones holding almost no bytes of
   * their own, yet they are most of a copy's files: the clone probe measures them in bulk far faster than a stat each.
   */
  readonly deferDependencies?: boolean | undefined
  /** How many files are measured at once. Default 16. */
  readonly concurrency?: number | undefined
  /** Called after each root finishes, for a progress line. */
  readonly onRoot?: ((usage: DiskRootUsage) => Effect.Effect<void>) | undefined
}

export interface DiskWalk {
  readonly roots: ReadonlyArray<DiskRootUsage>
  readonly links: ReadonlyArray<DiskLink>
  readonly files: number
  readonly dirs: number
  readonly elapsedMs: number
  readonly errors: ReadonlyArray<{ readonly path: string; readonly reason: string }>
  readonly truncated: boolean
}

const emptyRoles = () => ({ checkout: 0, dependencies: 0, scratch: 0, artifacts: 0 })

const dependencyFolders = new Set(['node_modules', '.venv', 'vendor', 'site-packages'])
const scratchFolders = new Set(['.tmp', 'tmp'])
const artifactFolders = new Set(['dist', 'build', 'out', '.next', 'coverage', 'target', '.turbo', 'artifacts', '.cache'])

/** Which role a file belongs to, from the folders between its root and itself. */
const roleOf = (kind: DiskRoot['kind'], segments: ReadonlyArray<string>): DiskRole => {
  if (kind === 'store') return 'artifacts'
  if (segments.some(segment => dependencyFolders.has(segment))) return 'dependencies'
  if (segments.some(segment => scratchFolders.has(segment))) return 'scratch'
  if (segments.some(segment => artifactFolders.has(segment))) return 'artifacts'
  return 'checkout'
}

const MAX_ERRORS = 50

const toSafe = (value: bigint): number => Number(value > BigInt(Number.MAX_SAFE_INTEGER) ? BigInt(Number.MAX_SAFE_INTEGER) : value)

const blocksOf = (info: FileSystem.File.Info): number | null => {
  const blocks = Option.getOrUndefined(info.blocks)
  return blocks === undefined ? null : toSafe(blocks)
}

const keyOf = (info: FileSystem.File.Info): string | null => {
  const ino = Option.getOrUndefined(info.ino)
  return ino === undefined ? null : `${info.dev}:${ino}`
}

const linksOf = (info: FileSystem.File.Info): number => {
  const links = Option.getOrUndefined(info.nlink)
  return links === undefined ? 1 : toSafe(links)
}

const mtimeOf = (info: FileSystem.File.Info): number | null => {
  const mtime = Option.getOrUndefined(info.mtime)
  return mtime === undefined ? null : mtime.getTime()
}

const onDisk = (info: FileSystem.File.Info): number => {
  const blocks = blocksOf(info)
  return blocks !== null && blocks > 0 ? blocks * 512 : Number(info.size)
}

const linkedTotals = (links: Map<string, { bytes: number; links: number; holders: Map<string, number> }>, rootId: string, seen: Set<string>) => {
  let unique = 0
  let shared = 0
  let external = 0
  let linkedBytes = 0
  for (const [key, link] of links) {
    const mine = link.holders.get(rootId) ?? 0
    if (mine === 0 || !seen.has(key)) continue
    linkedBytes += link.bytes
    const found = [...link.holders.values()].reduce((sum, count) => sum + count, 0)
    if (link.links > found) external += link.bytes
    if (link.holders.size > 1) shared += link.bytes
    else if (link.links === mine) unique += link.bytes
  }
  return { unique, shared, external, linkedBytes }
}

/**
 * Walks every root once. A root whose folder is missing is reported as an error and contributes nothing; a file that
 * cannot be read is counted in `errors` and skipped, so one permission problem never fails the whole reading.
 */
export const walkRoots = (input: DiskWalkInput) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const maxFiles = input.maxFiles ?? 2_000_000
    const concurrency = input.concurrency ?? 16
    const startedAt = WallClock.currentTimeMillis()
    const errors: Array<{ path: string; reason: string }> = []
    const links = new Map<string, { bytes: number; links: number; holders: Map<string, number> }>()
    const usages: Array<DiskRootUsage> = []
    const seenByRoot = new Map<string, Set<string>>()
    let files = 0
    let dirs = 0

    const noteError = (where: string, reason: string): void => {
      if (errors.length < MAX_ERRORS) errors.push({ path: where, reason })
    }

    // Roots are walked one at a time: the holder map is shared, and a root's walk reads what every earlier root found.
    // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- the holder map makes the roots one walk
    for (const root of input.roots) {
      const roleBytes = emptyRoles()
      const seenLinks = new Set<string>()
      let sizeBytes = 0
      let singleLinkBytes = 0
      let lastWriteMs: number | null = null
      let rootFiles = 0
      let complete = true
      let dependenciesDeferred = false
      const exists = yield* fs.exists(root.path).pipe(Effect.orElseSucceed(() => false))
      // A thread workspace whose folder is gone is not a walk error: `disk.usage` lists it as a record to forget.
      if (!exists) {
        if (root.kind !== 'thread') noteError(root.path, 'the folder does not exist any more; remove it with `notre disk roots remove`')
        continue
      }

      const stack: Array<{ dir: string; segments: ReadonlyArray<string> }> = [{ dir: root.path, segments: [] }]
      while (stack.length > 0 && complete) {
        const current = stack.pop()
        if (current === undefined) break
        dirs += 1
        const entries = yield* fs.readDirectoryEntries(current.dir).pipe(
          Effect.catch(error => {
            noteError(current.dir, `${error._tag}: the folder could not be read`)
            return Effect.succeed([])
          }),
        )
        const ordinaryFiles = entries.filter(entry => entry.type === 'File')
        for (const entry of entries) {
          if (entry.type !== 'Directory') continue
          if (input.deferDependencies === true && entry.name === 'node_modules') {
            dependenciesDeferred = true
            continue
          }
          stack.push({ dir: path.join(current.dir, entry.name), segments: [...current.segments, entry.name] })
        }
        const measured = yield* Effect.forEach(
          ordinaryFiles,
          entry =>
            fs.lstat(path.join(current.dir, entry.name)).pipe(
              Effect.map(info => ({
                role: roleOf(root.kind, current.segments),
                bytes: onDisk(info),
                key: keyOf(info),
                links: linksOf(info),
                mtime: mtimeOf(info),
              })),
              Effect.catch(error => {
                noteError(path.join(current.dir, entry.name), `${error._tag}: the file could not be read`)
                return Effect.succeed(null)
              }),
            ),
          { concurrency },
        )
        for (const file of measured) {
          if (file === null) continue
          if (rootFiles >= maxFiles) {
            complete = false
            break
          }
          files += 1
          rootFiles += 1
          // A hard link met twice in one root is one allocation: register the link, count its bytes once per root.
          const linked = file.key !== null && file.links > 1
          if (linked && file.key !== null && seenLinks.has(file.key)) {
            const known = links.get(file.key)
            if (known !== undefined) known.holders.set(root.id, (known.holders.get(root.id) ?? 0) + 1)
            continue
          }
          if (linked && file.key !== null) seenLinks.add(file.key)
          sizeBytes += file.bytes
          if (!linked) singleLinkBytes += file.bytes
          roleBytes[file.role] += file.bytes
          // jj rewrites .jj/working_copy whenever any command snapshots the workspace, so it says nothing about a session.
          const mtime = current.segments[0] === '.jj' ? null : file.mtime
          if (mtime !== null && (lastWriteMs === null || mtime > lastWriteMs)) lastWriteMs = mtime
          if (file.key !== null && file.links > 1) {
            const known = links.get(file.key)
            if (known === undefined) links.set(file.key, { bytes: file.bytes, links: file.links, holders: new Map([[root.id, 1]]) })
            else {
              known.links = Math.max(known.links, file.links)
              known.holders.set(root.id, (known.holders.get(root.id) ?? 0) + 1)
            }
          }
        }
      }

      const linked = linkedTotals(links, root.id, seenLinks)
      seenByRoot.set(root.id, seenLinks)
      const usage: DiskRootUsage = {
        root,
        sizeBytes,
        uniqueBytes: sizeBytes - linked.linkedBytes + linked.unique,
        sharedBytes: linked.shared,
        externalBytes: linked.external,
        roles: { ...roleBytes },
        lastWriteMs: complete ? lastWriteMs : null,
        files: rootFiles,
        complete,
        dependenciesDeferred,
        singleLinkBytes,
      }
      usages.push(usage)
      if (input.onRoot !== undefined) yield* input.onRoot(usage)
    }

    // Shared and external bytes are only knowable once every root has been walked: a holder found after this root
    // would otherwise be invisible to it, and the answer would depend on the order.
    const resolved = usages.map(usage => {
      const seen = seenByRoot.get(usage.root.id) ?? new Set<string>()
      const linked = linkedTotals(links, usage.root.id, seen)
      return {
        ...usage,
        uniqueBytes: usage.sizeBytes - linked.linkedBytes + linked.unique,
        sharedBytes: linked.shared,
        externalBytes: linked.external,
      } satisfies DiskRootUsage
    })

    return {
      roots: resolved,
      links: [...links.entries()].map(([key, link]) => ({
        key,
        bytes: link.bytes,
        links: link.links,
        holders: [...link.holders.keys()],
      })),
      files,
      dirs,
      elapsedMs: WallClock.currentTimeMillis() - startedAt,
      errors,
      truncated: usages.some(usage => !usage.complete),
    } satisfies DiskWalk
  }).pipe(Effect.withSpan('disk walk'))

/**
 * The bytes a removal of `selection` (root ids) really frees: each selected root's unique bytes (single-link files and
 * links whose only holder it is) plus every linked file whose holders are all in the selection and whose links the walk
 * found in full. A file another holder keeps, or one partly held outside every measured root, frees nothing here.
 */
export const reclaimableBytes = (walk: Pick<DiskWalk, 'roots' | 'links'>, selection: ReadonlySet<string>): number => {
  let bytes = 0
  for (const usage of walk.roots) if (selection.has(usage.root.id)) bytes += usage.uniqueBytes
  for (const link of walk.links) {
    if (link.holders.length < 2) continue
    const found = link.holders.reduce((sum, holder) => sum + (selection.has(holder) ? 1 : 0), 0)
    if (found === link.holders.length && link.links === link.holders.length) bytes += link.bytes
  }
  return bytes
}
