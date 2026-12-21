import { Config, Effect, type FileSystem, Option, type Path, Schema } from 'effect'
import type { Git } from './git.ts'
import { type SnapshotOwner, SnapshotOwner as SnapshotOwnerSchema, VcsSnapshotFailed } from './vcs-source-contracts.ts'

/**
 * The snapshot cache behind `vcs.snapshot`: one read-only export per commit under `<home>/cache/vcs-snapshots/<commit>`,
 * the owners that keep it, and the pull request heads a person trusted. Everything is keyed by commit id, so an export
 * never goes stale: a commit's tree never changes.
 *
 * Layout under the cache folder:
 * - `<commit>/` the export, with `.notrecode-snapshot` inside naming the leftovers record that owns it;
 * - `owners/<commit>.json` the owners still holding it (`SnapshotOwner[]`);
 * - `trusted/<commit>` one file per trusted pull request head.
 */

/** A full git or jj commit id (SHA-1 or SHA-256): the only names the cache accepts, so no input escapes the folder. */
const isCommitId = (value: string) => /^[0-9a-f]{40}$|^[0-9a-f]{64}$/.test(value)

/** The marker file inside an export, holding the leftovers record id: a sweep deletes a folder only while it is there. */
const snapshotMarker = '.notrecode-snapshot'

/** The leftovers ledger key and id of one commit's export (`leftovers.own` kind `scratch`). */
const snapshotLedgerKey = (commitId: string) => `vcs-snapshot/${commitId}`
const snapshotLedgerId = (commitId: string) => `owned:scratch/${snapshotLedgerKey(commitId)}`

/** Lockfiles whose difference means the linked dependency folders may hold other versions than the commit asks for. */
const lockfileNames = new Set(['pnpm-lock.yaml', 'package-lock.json', 'yarn.lock', 'bun.lock', 'bun.lockb', 'Cargo.lock'])

/** A manifest and the dependency folder its tool fills next to it. */
const dependencyFolders: ReadonlyArray<{ readonly manifest: string; readonly folder: string }> = [
  { manifest: 'package.json', folder: 'node_modules' },
  { manifest: 'Cargo.toml', folder: 'target' },
]

/**
 * Why a snapshot's answers may point at other dependency versions, in a person's words, or null when every lockfile the
 * commit holds matches the live checkout's.
 */
const partialReasonOf = (differing: ReadonlyArray<string>): string | null => {
  const names = [...new Set(differing)].sort()
  if (names.length === 0) return null
  if (names.length === 1) return `${names[0]} differs from the workspace's`
  return `${names.slice(0, -1).join(', ')} and ${names.at(-1)} differ from the workspace's`
}

/** One entry of `git ls-tree -r -z --full-tree`: `<mode> <type> <object>\t<path>`. */
export interface TreeEntry {
  readonly mode: string
  readonly type: string
  readonly object: string
  readonly path: string
}

const parseLsTree = (output: string): ReadonlyArray<TreeEntry> =>
  output.split('\u0000').flatMap(record => {
    const tab = record.indexOf('\t')
    if (tab <= 0) return []
    const [mode = '', type = '', object = ''] = record.slice(0, tab).split(' ')
    return [{ mode, type, object, path: record.slice(tab + 1) }]
  })

/** The read-only mode an exported file gets: executables stay executable, symbolic links and submodules are left alone. */
const readOnlyMode = (mode: string): number | null => (mode === '100755' ? 0o555 : mode === '100644' ? 0o444 : null)

const directoryOf = (file: string) => {
  const slash = file.lastIndexOf('/')
  return slash < 0 ? '' : file.slice(0, slash)
}
const baseNameOf = (file: string) => file.slice(file.lastIndexOf('/') + 1)

/** The dependency folders worth linking into an export: one next to each manifest the commit holds, relative to the root. */
const dependencyLinksOf = (entries: ReadonlyArray<TreeEntry>): ReadonlyArray<string> => {
  const links = new Set<string>()
  for (const entry of entries) {
    const kind = dependencyFolders.find(candidate => candidate.manifest === baseNameOf(entry.path))
    if (kind === undefined) continue
    const directory = directoryOf(entry.path)
    links.add(directory === '' ? kind.folder : `${directory}/${kind.folder}`)
  }
  return [...links].sort()
}

/** The lockfiles a commit holds, with their blob ids. */
const lockfilesOf = (entries: ReadonlyArray<TreeEntry>): ReadonlyArray<TreeEntry> =>
  entries.filter(entry => entry.type === 'blob' && lockfileNames.has(baseNameOf(entry.path)))

const OwnersFile = Schema.fromJsonString(Schema.Array(SnapshotOwnerSchema))
const decodeOwners = Schema.decodeUnknownOption(OwnersFile)

const sameOwner = (left: SnapshotOwner, right: SnapshotOwner) => left.thread === right.thread && left.by === right.by

/** The owners a file lists, with `owner` added once. */
const withOwner = (owners: ReadonlyArray<SnapshotOwner>, owner: SnapshotOwner): ReadonlyArray<SnapshotOwner> =>
  owners.some(held => sameOwner(held, owner)) ? owners : [...owners, owner]

/** The owners a file lists, without `owner`. */
const withoutOwner = (owners: ReadonlyArray<SnapshotOwner>, owner: SnapshotOwner): ReadonlyArray<SnapshotOwner> =>
  owners.filter(held => !sameOwner(held, owner))

/**
 * The cache folder: the plugin's `snapshotDirectory` option, else `$NOTRECODE_HOME/cache/vcs-snapshots`, else
 * `~/.notrecode/cache/vcs-snapshots`; undefined when neither variable is set.
 */
const snapshotCacheDirectory = Effect.fn('snapshot cache directory')(function* (configured: string | undefined) {
  if (configured !== undefined) return configured
  const home = yield* Config.option(Config.String('NOTRECODE_HOME')).pipe(Effect.orElseSucceed(() => Option.none<string>()))
  if (Option.isSome(home)) return `${home.value}/cache/vcs-snapshots`
  const user = yield* Config.option(Config.String('HOME')).pipe(Effect.orElseSucceed(() => Option.none<string>()))

  return Option.isSome(user) ? `${user.value}/.notrecode/cache/vcs-snapshots` : undefined
})

/** The cache's pure rules: names, owners, modes and the lockfile reason, apart from the folder they act on. */
export class SnapshotCache {
  static readonly isCommitId = isCommitId
  static readonly snapshotMarker = snapshotMarker
  static readonly snapshotLedgerKey = snapshotLedgerKey
  static readonly snapshotLedgerId = snapshotLedgerId
  static readonly partialReasonOf = partialReasonOf
  static readonly parseLsTree = parseLsTree
  static readonly readOnlyMode = readOnlyMode
  static readonly dependencyLinksOf = dependencyLinksOf
  static readonly lockfilesOf = lockfilesOf
  static readonly withOwner = withOwner
  static readonly withoutOwner = withoutOwner
  static readonly snapshotCacheDirectory = snapshotCacheDirectory
}

export interface SnapshotStoreDependencies {
  readonly fs: FileSystem.FileSystem
  readonly path: Path.Path
  readonly git: Git
}

/** Where git runs for one repository: its own checkout, or jj's backing git store through `GIT_DIR`. */
export interface GitTarget {
  readonly cwd: string
  readonly environment?: Readonly<Record<string, string | undefined>>
}

/** A tree listing as large as a monorepo's: far above the runners' 64 KiB default. */
const treeOutputBytes = 64 * 1024 * 1024

/** The cache's files and folders, and the reads and writes on them; every write stays inside `cache`. */
export const snapshotStore = ({ fs, path, git }: SnapshotStoreDependencies, cache: string) => {
  const exportOf = (commitId: string) => path.join(cache, commitId)
  const markerOf = (commitId: string) => path.join(exportOf(commitId), snapshotMarker)
  const ownersFile = (commitId: string) => path.join(cache, 'owners', `${commitId}.json`)
  const trustFile = (commitId: string) => path.join(cache, 'trusted', commitId)

  const failed = (commitId: string, message: string) =>
    new VcsSnapshotFailed({
      commitId,
      message,
      hint: `Check that ${cache} is writable and the disk has room, then ask again; the repository itself was not touched.`,
    })

  const owners = (commitId: string) =>
    fs.readFileString(ownersFile(commitId)).pipe(
      Effect.map(text => Option.getOrElse(decodeOwners(text), (): ReadonlyArray<SnapshotOwner> => [])),
      Effect.orElseSucceed((): ReadonlyArray<SnapshotOwner> => []),
    )

  const writeOwners = (commitId: string, list: ReadonlyArray<SnapshotOwner>) =>
    Effect.gen(function* () {
      if (list.length === 0) return yield* fs.remove(ownersFile(commitId), { force: true })
      yield* fs.makeDirectory(path.join(cache, 'owners'), { recursive: true })
      yield* fs.writeFileString(ownersFile(commitId), JSON.stringify(list))
    })

  /** The export holds its marker: it is complete (the marker is written last, before the rename makes it visible). */
  const exported = (commitId: string) => fs.exists(markerOf(commitId)).pipe(Effect.orElseSucceed(() => false))

  const treeOf = (target: GitTarget, commitId: string) =>
    git.text(['ls-tree', '-r', '-z', '--full-tree', commitId], { ...target, maxOutputBytes: treeOutputBytes, untrimmed: true }).pipe(Effect.map(parseLsTree))

  /**
   * Writes the commit's tree into a fresh folder beside the cache's exports, read-only, then renames it into place: a
   * private index (`GIT_INDEX_FILE`) and `checkout-index` read the object store only, so the repository's own index,
   * HEAD and working copy are never touched (no worktree and no jj workspace is created).
   */
  const exportCommit = Effect.fn('vcs snapshot export')(function* (target: GitTarget, commitId: string, ledgerId: string) {
    yield* fs.makeDirectory(cache, { recursive: true }).pipe(Effect.mapError(error => failed(commitId, `Could not create ${cache}: ${error.message}`)))
    const staging = yield* fs
      .makeTempDirectory({ directory: cache, prefix: `.tmp-${commitId.slice(0, 12)}-` })
      .pipe(Effect.mapError(error => failed(commitId, `Could not create a staging folder in ${cache}: ${error.message}`)))
    const index = `${staging}.index`
    const environment = { ...target.environment, GIT_INDEX_FILE: index }
    const cleanup = Effect.all([fs.remove(staging, { recursive: true, force: true }), fs.remove(index, { force: true })]).pipe(Effect.ignore)

    const written = yield* Effect.gen(function* () {
      yield* git.text(['read-tree', commitId], { cwd: target.cwd, environment })
      yield* git.text([`--work-tree=${staging}`, 'checkout-index', '--all', '--force'], { cwd: target.cwd, environment })
      const entries = yield* treeOf(target, commitId)
      yield* Effect.forEach(
        entries,
        entry => {
          const mode = readOnlyMode(entry.mode)
          return mode === null ? Effect.void : fs.chmod(path.join(staging, entry.path), mode).pipe(Effect.ignore)
        },
        { concurrency: 16, discard: true },
      )
      yield* fs.writeFileString(path.join(staging, snapshotMarker), `${ledgerId}\n`)
      yield* fs.rename(staging, exportOf(commitId))
    }).pipe(Effect.exit)
    yield* fs.remove(index, { force: true }).pipe(Effect.ignore)

    if (written._tag === 'Success') return exportOf(commitId)
    yield* cleanup
    // Another process exported the same commit first: its export is as good as ours.
    if (yield* exported(commitId)) return exportOf(commitId)
    const cause = written.cause
    return yield* failed(commitId, `Exporting ${commitId} failed: ${String(cause).split('\n')[0] ?? 'unknown failure'}`)
  })

  /**
   * Links each dependency folder the live checkout has (`node_modules`, `target`) into the export, so a language server
   * resolves imports; returns the links in place. Never copies: a link costs nothing and leaves the checkout's own.
   */
  const linkDependencies = Effect.fn('vcs snapshot link')(function* (live: string, commitId: string, entries: ReadonlyArray<TreeEntry>) {
    const root = exportOf(commitId)
    const linked = yield* Effect.forEach(dependencyLinksOf(entries), relative =>
      Effect.gen(function* () {
        const source = path.join(live, relative)
        const link = path.join(root, relative)
        if (!(yield* fs.exists(source).pipe(Effect.orElseSucceed(() => false)))) return false
        const existing = yield* fs.readLink(link).pipe(Effect.option)
        if (Option.isSome(existing)) return true
        if (!(yield* fs.exists(path.dirname(link)).pipe(Effect.orElseSucceed(() => false)))) return false
        return yield* fs.symlink(source, link).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        )
      }),
    )

    return linked.filter(Boolean).length
  })

  /** The lockfiles of the commit that differ from the live checkout's (a missing one differs). */
  const differingLockfiles = Effect.fn('vcs snapshot lockfiles')(function* (target: GitTarget, live: string, entries: ReadonlyArray<TreeEntry>) {
    const differing = yield* Effect.forEach(lockfilesOf(entries), entry =>
      git.raw(['hash-object', '--no-filters', '--', path.join(live, entry.path)], target).pipe(
        Effect.map(result => (result.exitCode === 0 && result.stdout.trim() === entry.object ? [] : [entry.path])),
        Effect.orElseSucceed(() => [entry.path]),
      ),
    )

    return differing.flat()
  })

  const trusted = (commitId: string) => fs.exists(trustFile(commitId)).pipe(Effect.orElseSucceed(() => false))

  const trust = (commitId: string, record: { readonly by: string; readonly at: number }) =>
    Effect.gen(function* () {
      yield* fs.makeDirectory(path.join(cache, 'trusted'), { recursive: true })
      yield* fs.writeFileString(trustFile(commitId), `${JSON.stringify(record)}\n`)
    })

  /** Removes the export and its owners file; true when the folder is gone afterwards. */
  const remove = (commitId: string) =>
    Effect.gen(function* () {
      yield* fs.remove(exportOf(commitId), { recursive: true, force: true })
      yield* fs.remove(ownersFile(commitId), { force: true })

      return !(yield* fs.exists(exportOf(commitId)))
    })

  /** When a snapshot call last wrote the commit's owners (every call does), in epoch milliseconds, or null when unknown. */
  const ownersTouched = (commitId: string) =>
    fs.stat(ownersFile(commitId)).pipe(
      Effect.map(info => Option.getOrNull(Option.map(info.mtime, date => date.getTime()))),
      Effect.orElseSucceed(() => null),
    )

  /** Every commit the cache holds an owners file for. */
  const ownedCommits = fs.readDirectory(path.join(cache, 'owners')).pipe(
    Effect.map(names => names.flatMap(name => (name.endsWith('.json') && isCommitId(name.slice(0, -5)) ? [name.slice(0, -5)] : []))),
    Effect.orElseSucceed((): ReadonlyArray<string> => []),
  )

  return {
    cache,
    exportOf,
    markerOf,
    owners,
    ownersTouched,
    writeOwners,
    exported,
    treeOf,
    exportCommit,
    linkDependencies,
    differingLockfiles,
    trusted,
    trust,
    remove,
    ownedCommits,
  }
}

export type SnapshotStore = ReturnType<typeof snapshotStore>
