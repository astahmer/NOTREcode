import { Clock, Effect, FileSystem, Glob, Option, Path, type PlatformError } from 'effect'

/** VCS metadata: never walked and never listed. */
export const vcsDirectories: ReadonlySet<string> = new Set(['.git', '.jj', '.hg', '.svn'])
/** Never walked, ignored or not: VCS metadata and dependency trees dominate a walk and are never what a search wants. */
const skippedDirectories = new Set([...vcsDirectories, 'node_modules'])
/** A dependency tree: listed as ignored even where no .gitignore names it. */
export const isDependencyDirectory = (name: string) => name === 'node_modules'

interface IgnoreRule {
  /** The line and the directory it was read in: two rules with the same source hide the same files. */
  readonly source: string
  readonly glob: Glob.Glob
  readonly negate: boolean
  readonly directoryOnly: boolean
}

/**
 * The common subset of .gitignore: comments, `!` negation, a trailing `/` for directories, a leading or inner `/`
 * anchoring to the file's directory, and globs. The last matching rule wins, as in git.
 */
const parseGitignore = (text: string, base: string): ReadonlyArray<IgnoreRule> =>
  text.split(/\r?\n/u).flatMap(raw => {
    const line = raw.trimEnd()
    if (line === '' || line.startsWith('#')) return []
    const negate = line.startsWith('!')
    let pattern = negate ? line.slice(1) : line
    const directoryOnly = pattern.endsWith('/')
    if (directoryOnly) pattern = pattern.slice(0, -1)
    const anchored = pattern.includes('/')
    if (pattern.startsWith('/')) pattern = pattern.slice(1)
    if (pattern === '') return []
    const prefix = base === '' ? '' : `${base}/`
    return [{ source: `${base}\n${line}`, glob: Glob.make(anchored ? `${prefix}${pattern}` : `${prefix}**/${pattern}`, { dot: true }), negate, directoryOnly }]
  })

export const isIgnored = (rules: ReadonlyArray<IgnoreRule>, relative: string, directory: boolean): boolean => {
  let ignored = false
  for (const rule of rules) if ((!rule.directoryOnly || directory) && Glob.match(rule.glob, relative)) ignored = !rule.negate
  return ignored
}

export interface WalkOptions {
  /** Absolute workspace root. */
  readonly root: string
  /** `/`-separated directory to walk, relative to the root (`''` for the root). */
  readonly base: string
}

/** What a walk listed, and whether it stopped at its file cap before seeing the whole tree. */
interface Walked {
  readonly files: ReadonlyArray<string>
  readonly complete: boolean
}

/** One folder as the last walk read it: what it listed after the ignore rules, and the stamps that say it still holds. */
interface KeptFolder {
  /** The rules from the folders above: the same array while none of them changed. */
  readonly inherited: ReadonlyArray<IgnoreRule>
  /** The folder's own stamp: an entry added, removed or renamed moves it. */
  readonly stamp: string | null
  /** Its ignore files and their stamps: an edit in place moves these and not the folder's. */
  readonly ignoreFiles: ReadonlyArray<string>
  readonly ignoreStamp: string | null
  /** The rules over its entries, handed down to its subfolders. */
  readonly rules: ReadonlyArray<IgnoreRule>
  readonly files: ReadonlyArray<string>
  readonly directories: ReadonlyArray<string>
}

/** A finished walk, kept so the next one of the same place reads only the folders that changed. */
interface KeptWalk {
  readonly rules: ReadonlyArray<IgnoreRule>
  readonly folders: ReadonlyMap<string, KeptFolder>
}

/** How many walks are kept, the latest used first: about 17,000 paths each for a checkout of this repository. */
const keptWalks = 8

/** A stamp this young proves nothing: a second change in the same tick of the file system's clock leaves it as it is (git's "racy" rule). */
const settledAfterMs = 2_000

const sameRules = (left: ReadonlyArray<IgnoreRule>, right: ReadonlyArray<IgnoreRule>) =>
  left.length === right.length && left.every((rule, index) => rule.source === right[index]?.source)

/** Per-directory ignore files, in ripgrep's order: a rule in `.ignore` wins over one in `.gitignore`. */
const ignoreFileNames = ['.gitignore', '.ignore']

/** Build output and scratch folders, skipped only in a workspace that has no ignore file of its own (a home folder). */
const defaultExcludes = ['dist', 'build', 'coverage', 'target', '.next', '.turbo', '.cache', '.vite', '__pycache__', '.venv', '.tmp']
const defaultRules = parseGitignore(defaultExcludes.map(name => `${name}/`).join('\n'), '')

/** `core.excludesFile` from a `.gitconfig`, `~/` expanded; `undefined` when it names none. */
const configuredExcludesFile = (input: { readonly gitconfig: string; readonly home: string; readonly join: (...parts: Array<string>) => string }) => {
  const value = /^\s*excludesfile\s*=\s*(.+?)\s*$/imu.exec(input.gitconfig)?.[1]?.replace(/^"(.*)"$/u, '$1')
  if (value === undefined) return undefined
  return value.startsWith('~/') ? input.join(input.home, value.slice(2)) : value
}

/**
 * The search walk and the ignore rules `fs.list` marks entries with, both reading the gitignore family: each directory's
 * `.gitignore` and `.ignore`, the repository's `.git/info/exclude` and the user's global gitignore (`core.excludesFile`,
 * else `~/.config/git/ignore`). A workspace with none of its own also skips build output and scratch folders.
 */
export const makeWorkspaceWalk = Effect.fn('workspace walk make')(function* (options: { readonly home?: Effect.Effect<string> | undefined }) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path

  const rulesIn = (file: string, base: string) =>
    fs.readFileString(file).pipe(
      Effect.map(text => parseGitignore(text, base)),
      Effect.catchReason('PlatformError', 'NotFound', () => Effect.succeed([])),
    )

  const directoryRules = (input: { readonly directory: string; readonly relative: string; readonly names?: ReadonlyArray<string> }) =>
    Effect.map(
      Effect.forEach(
        ignoreFileNames.filter(name => input.names === undefined || input.names.includes(name)),
        name => rulesIn(path.join(input.directory, name), input.relative),
      ),
      rules => rules.flat(),
    )

  const globalRules = (home: string) =>
    fs.readFileString(path.join(home, '.gitconfig')).pipe(
      Effect.map(gitconfig => configuredExcludesFile({ gitconfig, home, join: path.join })),
      Effect.orElseSucceed(() => undefined),
      Effect.flatMap(file => rulesIn(file ?? path.join(home, '.config', 'git', 'ignore'), '')),
    )

  /** Rules over the whole workspace, lowest precedence first; a global file that cannot be read adds nothing. */
  const workspaceRules = (root: string) =>
    Effect.gen(function* () {
      const global =
        options.home === undefined
          ? []
          : yield* options.home.pipe(
              Effect.flatMap(globalRules),
              Effect.orElseSucceed(() => []),
            )
      // A worktree's `.git` is a file: its exclude is not here, which reads as none.
      const exclude = yield* rulesIn(path.join(root, '.git', 'info', 'exclude'), '').pipe(Effect.orElseSucceed(() => []))
      const ownFiles = yield* Effect.forEach(ignoreFileNames, name => fs.exists(path.join(root, name)))
      const hasOwn = exclude.length > 0 || ownFiles.some(Boolean)

      return [...(hasOwn ? [] : defaultRules), ...global, ...exclude]
    })

  /** The rules over `base`'s entries: the workspace's, then every ancestor directory's from the root down, then its own. */
  const ancestorRules = (input: WalkOptions, withBase: boolean) =>
    Effect.gen(function* () {
      const segments = input.base === '' ? [] : input.base.split('/')
      const directories = [...segments.map((_, index) => segments.slice(0, index).join('/')), ...(withBase ? [input.base] : [])]
      const nested = yield* Effect.forEach(directories, relative => directoryRules({ directory: path.join(input.root, relative), relative }), {
        concurrency: 'unbounded',
      })

      return [...(yield* workspaceRules(input.root)), ...nested.flat()]
    })

  const ignoreRules = (input: WalkOptions) => ancestorRules(input, true)

  const kept = new Map<string, KeptWalk>()

  /** When and how a file or folder last changed, or null when that cannot be told apart from a change made right now. */
  const stampOf = (file: string) =>
    Effect.gen(function* () {
      const info = yield* fs.stat(file)
      const changed = Option.getOrUndefined(info.mtime)?.getTime()
      const settled = changed !== undefined && changed < (yield* Clock.currentTimeMillis) - settledAfterMs

      return settled ? `${changed}:${info.size}` : null
    }).pipe(Effect.orElseSucceed(() => null))

  const stampsOf = (directory: string, names: ReadonlyArray<string>) =>
    Effect.map(
      Effect.forEach(names, name => stampOf(path.join(directory, name))),
      stamps => (stamps.includes(null) ? null : stamps.join('\n')),
    )

  /** A folder's entries after the ignore rules: the kept ones while its stamps hold, else read again. Stamps are read before what they vouch for. */
  const folderAt = (input: {
    readonly directory: string
    readonly relative: string
    readonly inherited: ReadonlyArray<IgnoreRule>
    readonly before: KeptFolder | undefined
  }): Effect.Effect<KeptFolder, PlatformError.PlatformError> =>
    Effect.gen(function* () {
      const { directory, relative, inherited } = input
      const before = input.before?.inherited === inherited ? input.before : undefined
      const stamp = yield* stampOf(directory)
      if (before !== undefined && stamp !== null && stamp === before.stamp) {
        const ignoreStamp = yield* stampsOf(directory, before.ignoreFiles)
        if (ignoreStamp !== null && ignoreStamp === before.ignoreStamp) return before
      }
      const entries = yield* fs.readDirectoryEntries(directory)
      const ignoreFiles = ignoreFileNames.filter(name => entries.some(entry => entry.name === name))
      const ignoreStamp = yield* stampsOf(directory, ignoreFiles)
      // The same rules stay the same array, so a file added here does not make every folder below read again.
      const sameOwn = before !== undefined && ignoreStamp !== null && ignoreStamp === before.ignoreStamp && ignoreFiles.join() === before.ignoreFiles.join()
      const own = sameOwn ? [] : yield* directoryRules({ directory, relative, names: ignoreFiles })
      const rules = sameOwn ? before.rules : own.length === 0 ? inherited : [...inherited, ...own]
      const files: Array<string> = []
      const directories: Array<string> = []
      for (const entry of entries) {
        const child = relative === '' ? entry.name : `${relative}/${entry.name}`
        const directoryEntry = entry.type === 'Directory'
        if (directoryEntry && skippedDirectories.has(entry.name)) continue
        if (!isIgnored(rules, child, directoryEntry)) (directoryEntry ? directories : files).push(child)
      }

      return { inherited, stamp, ignoreFiles, ignoreStamp, rules, files, directories }
    })

  /**
   * Lists the non-ignored files under `base` as root-relative `/`-separated paths, sorted. Symbolic links are listed,
   * never followed, so a walk cannot leave the workspace. The walk stops at `maxFiles`: a huge tree is never listed
   * whole into memory on a search.
   *
   * A finished walk is kept, and the next one of the same place asks each folder for its stamp and reads only those that
   * changed, as git's untracked cache does: the answer is the one a whole walk gives, with no watcher to hold open.
   */
  const walk = Effect.fn('workspace walk')(function* (input: WalkOptions & { readonly maxFiles: number }) {
    const files: Array<string> = []
    let complete = true
    const place = `${input.root}\n${input.base}`
    const before = kept.get(place)
    const read = yield* ancestorRules(input, false)
    const outer = before !== undefined && sameRules(before.rules, read) ? before.rules : read
    const folders = new Map<string, KeptFolder>()

    const visit = (directory: string, relative: string, inherited: ReadonlyArray<IgnoreRule>): Effect.Effect<void, PlatformError.PlatformError> =>
      Effect.gen(function* () {
        if (!complete) return
        const folder = yield* folderAt({ directory, relative, inherited, before: before?.folders.get(relative) })
        folders.set(relative, folder)
        const room = input.maxFiles - files.length
        for (const file of folder.files.slice(0, room)) files.push(file)
        if (folder.files.length > room) {
          complete = false
          return
        }
        yield* Effect.forEach(folder.directories, child => visit(path.join(input.root, child), child, folder.rules), {
          concurrency: 16,
          discard: true,
        })
      })

    yield* visit(path.join(input.root, input.base), input.base, outer)
    kept.delete(place)
    if (complete) kept.set(place, { rules: outer, folders })
    for (const oldest of [...kept.keys()].slice(0, Math.max(0, kept.size - keptWalks))) kept.delete(oldest)

    return { files: files.sort(), complete } satisfies Walked
  })

  return { walk, ignoreRules }
})
