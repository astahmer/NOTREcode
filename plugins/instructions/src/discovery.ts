import { Effect, FileSystem, Path } from 'effect'
import {
  type InstructionEntry,
  type InstructionMatch,
  type InstructionReason,
  InstructionsError,
  type InstructionScope,
  type ResolveInput,
} from './contracts.ts'
import { type FileRead, makeDocumentCache } from './document-cache.ts'
import type { Frontmatter } from './frontmatter.ts'
import { Glob } from './glob.ts'
import type { NativeHarness } from './native-rules.ts'

export interface DiscoveryOptions {
  /** Directories searched for `fileNames` before the project; `~/` expands to `home`. */
  readonly globalRoots: ReadonlyArray<string>
  /** The shared rules file every agent reads, between the global roots and the project. */
  readonly globalRules: string | undefined
  /** Instruction file names checked in each directory, in this order. */
  readonly fileNames: ReadonlyArray<string>
  /** Directories, relative to each project directory, whose `.md` files (recursively) are rules. */
  readonly ruleDirectories: ReadonlyArray<string>
  /** Entries whose presence marks the workspace root. */
  readonly workspaceMarkers: ReadonlyArray<string>
  /** Import hops allowed below a discovered document. */
  readonly maxImportDepth: number
  /**
   * Whether a project or directory document may import a file outside the workspace and the global roots. `'trusted'`
   * asks the runtime's project-trust floor (`trust.status`) through the `projectTrust` hook, once per discovery and only
   * when an import actually leaves the workspace; a global document is the user's own and imports anything either way.
   */
  readonly externalImports: 'deny' | 'allow' | 'trusted'
  readonly maxBytes: number
  readonly cacheCapacity: number
  readonly racyWindowMillis: number
  /** Expands `~/`; global roots and imports starting with `~/` are skipped without it. */
  readonly home: string | undefined
  /**
   * The global rules file of the harness whose model a native turn runs on, from its `<provider>/<name>`; `undefined`
   * when the model names no harness this installation knows. The file is the outermost document, before every global
   * root, and absent when it does not exist — the user never wrote one.
   */
  readonly nativeRules: (model: string) => { readonly harness: NativeHarness; readonly file: string } | undefined
}

interface DiscoveredEntry {
  readonly entry: InstructionEntry
  /** Present exactly when the entry loaded. */
  readonly content?: string
}

/** One discovery, with the trust floor `externalImports: 'trusted'` asks; without it, nothing outside loads. */
type DiscoveryFor = (input: ResolveInput, projectTrust?: ProjectTrust) => Effect.Effect<DiscoveryView, InstructionsError>

/**
 * Whether the runtime trusts the project it runs in, for `externalImports: 'trusted'`. Discovery has no kernel: the
 * plugin closes over its own and passes the thunk in, and it is called at most once per discovery, only when an import
 * actually leaves the workspace, so a resolve with no imports pays nothing.
 */
export type ProjectTrust = () => Effect.Effect<boolean>

/** How a discovery resolves an import that leaves the workspace: loaded, refused, or refused for want of trust. */
type OutsideImports = 'allow' | 'deny' | 'untrusted'

/** What an import that leaves the workspace is skipped with, by the policy that refused it. */
const refusals = {
  deny: {
    problem: 'imports a file outside the workspace and the global roots',
    recovery: "move the file into the workspace, or set the plugin option externalImports: 'allow'",
  },
  untrusted: {
    problem: 'imports a file outside the workspace, in a project the runtime does not trust',
    recovery:
      "run `notre trust` in the project, then `notre trust grant`; or move the file into the workspace, or set the plugin option externalImports: 'allow' to lose the trust check",
  },
} as const

/** The answer to one discovery: what loaded and why, which the operations turn into their contracts. */
export interface DiscoveryView {
  readonly workspaceRoot: string
  readonly entries: ReadonlyArray<DiscoveredEntry>
  readonly diagnostics: ReadonlyArray<string>
}

interface Candidate {
  readonly path: string
  readonly scope: InstructionScope
  readonly reason: InstructionReason
  /** Directory `applyTo` patterns are relative to. */
  readonly base: string
  readonly depth: number
}

/**
 * Reads the instruction files through one `FileSystem` and one `Path`. `makeDiscovery` resolves both once, and a host
 * that has neither does not load the plugin rather than answering that it found no files.
 */
const discoveryWith = (options: DiscoveryOptions, fs: FileSystem.FileSystem, path: Path.Path) => {
  const documents = makeDocumentCache({ capacity: options.cacheCapacity, racyWindowMillis: options.racyWindowMillis, maxBytes: options.maxBytes })
  const toPosix = (value: string, path: Path.Path) => value.split(path.sep).join('/')
  const isWithin = (root: string, candidate: string, path: Path.Path) => {
    const relative = path.relative(root, candidate)
    return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
  }
  const expandHome = (value: string, path: Path.Path): string | undefined => {
    if (value !== '~' && !value.startsWith('~/')) return value
    return options.home === undefined ? undefined : path.join(options.home, value.slice(1))
  }
  const isDirectory = (fs: FileSystem.FileSystem, directory: string) =>
    fs.stat(directory).pipe(
      Effect.map(info => info.type === 'Directory'),
      Effect.orElseSucceed(() => false),
    )
  const realOrSelf = (fs: FileSystem.FileSystem, value: string) => fs.realPath(value).pipe(Effect.orElseSucceed(() => value))

  const findWorkspaceRoot = (fs: FileSystem.FileSystem, path: Path.Path, cwd: string) =>
    Effect.gen(function* () {
      let directory = cwd
      while (true) {
        for (const marker of options.workspaceMarkers)
          if (yield* fs.exists(path.join(directory, marker)).pipe(Effect.orElseSucceed(() => false))) return directory
        const parent = path.dirname(directory)
        if (parent === directory) return cwd
        directory = parent
      }
    })

  /** Directories from `root` down to `leaf`, both included. `leaf` must be within `root`. */
  const chain = (path: Path.Path, root: string, leaf: string): Array<string> => {
    const directories: Array<string> = []
    let directory = leaf
    while (isWithin(root, directory, path)) {
      directories.unshift(directory)
      if (directory === root) break
      directory = path.dirname(directory)
    }
    return directories
  }

  const ruleFiles = (fs: FileSystem.FileSystem, path: Path.Path, directory: string) =>
    Effect.forEach(options.ruleDirectories, relative => {
      const rulesDirectory = path.join(directory, relative)
      return fs.readDirectory(rulesDirectory, { recursive: true }).pipe(
        Effect.map(names =>
          names
            .filter(name => name.endsWith('.md'))
            .map(name => path.join(rulesDirectory, name))
            .toSorted(),
        ),
        Effect.orElseSucceed((): Array<string> => []),
      )
    }).pipe(Effect.map(lists => lists.flat()))

  const candidatesIn = (fs: FileSystem.FileSystem, path: Path.Path, directory: string, scope: InstructionScope, reason: InstructionReason, base: string) =>
    Effect.gen(function* () {
      const rules = scope === 'global' ? [] : yield* ruleFiles(fs, path, directory)

      return [...options.fileNames.map(name => path.join(directory, name)), ...rules].map((file): Candidate => ({
        path: file,
        scope,
        reason,
        base,
        depth: 0,
      }))
    })

  const discoverInner = Effect.fn('instructions discover')(function* (input: ResolveInput, projectTrust: ProjectTrust) {
    /** The cache reads through the FileSystem this discovery was made with, not one asked back from the kernel. */
    const readDocument = (file: string): Effect.Effect<FileRead> => Effect.provideServiceEffect(documents.read(file), FileSystem.FileSystem, Effect.succeed(fs))
    if (!path.isAbsolute(input.cwd))
      return yield* new InstructionsError({
        message: `cwd must be an absolute path, got ${input.cwd}`,
        hint: 'pass the absolute folder the work happens in',
      })
    const cwd = path.resolve(input.cwd)
    if (!(yield* isDirectory(fs, cwd)))
      return yield* new InstructionsError({ message: `cwd ${cwd} is not a folder`, hint: 'pass an existing folder as cwd' })
    const workspaceRoot = input.workspaceRoot === undefined ? yield* findWorkspaceRoot(fs, path, cwd) : path.resolve(cwd, input.workspaceRoot)
    if (!isWithin(workspaceRoot, cwd, path))
      return yield* new InstructionsError({
        message: `cwd ${cwd} is outside the workspace root ${workspaceRoot}`,
        hint: 'pass a workspaceRoot that contains cwd, or omit it to detect the root from .jj/.git',
      })
    const touched = (input.paths ?? []).map(file => path.resolve(cwd, file))

    const globalRoots = options.globalRoots.flatMap(configured => {
      const root = expandHome(configured, path)
      return root === undefined ? [] : [root]
    })
    const knownNative = input.model === undefined ? undefined : options.nativeRules(input.model)
    const native =
      input.model === undefined || knownNative === undefined
        ? undefined
        : ({
            path: knownNative.file,
            scope: 'global',
            reason: { _tag: 'NativeGlobal', harness: knownNative.harness, model: input.model },
            base: workspaceRoot,
            depth: 0,
          } satisfies Candidate)
    const globalRulesFile: Candidate | undefined =
      options.globalRules === undefined
        ? undefined
        : {
            path: options.globalRules,
            scope: 'global',
            reason: { _tag: 'GlobalRoot', root: path.dirname(options.globalRules) },
            base: workspaceRoot,
            depth: 0,
          }
    const globalRulesRoot = globalRulesFile === undefined ? [] : [path.dirname(globalRulesFile.path)]
    const nativeRoot = native === undefined ? [] : [path.dirname(native.path)]
    const trustedRoots = yield* Effect.forEach([workspaceRoot, ...globalRoots, ...globalRulesRoot, ...nativeRoot], value => realOrSelf(fs, value), {
      concurrency: 'unbounded',
    })
    const ancestors = chain(path, workspaceRoot, cwd)

    const leaves = yield* Effect.forEach(
      touched,
      file => Effect.map(isDirectory(fs, file), directory => ({ file, leaf: directory ? file : path.dirname(file) })),
      { concurrency: 'unbounded' },
    )
    const nested = new Map<string, string>()
    for (const { file, leaf } of leaves) {
      if (!isWithin(workspaceRoot, leaf, path)) continue
      for (const directory of chain(path, workspaceRoot, leaf)) if (!ancestors.includes(directory) && !nested.has(directory)) nested.set(directory, file)
    }
    const nestedOrder = [...nested.keys()].toSorted(
      (left, right) => chain(path, workspaceRoot, left).length - chain(path, workspaceRoot, right).length || left.localeCompare(right),
    )

    const groups = yield* Effect.forEach(
      [
        ...(native === undefined ? [] : [Effect.succeed([native])]),
        ...globalRoots.map(root => candidatesIn(fs, path, root, 'global', { _tag: 'GlobalRoot', root }, workspaceRoot)),
        ...(globalRulesFile === undefined ? [] : [Effect.succeed([globalRulesFile])]),
        ...ancestors.map(directory => candidatesIn(fs, path, directory, 'project', { _tag: 'Ancestor', directory, cwd }, directory)),
        ...nestedOrder.map(directory =>
          candidatesIn(fs, path, directory, 'directory', { _tag: 'Nested', directory, touched: nested.get(directory) ?? directory }, directory),
        ),
      ],
      group => group,
      { concurrency: 'unbounded' },
    )
    const candidates = groups.flat()

    const entries: Array<DiscoveredEntry> = []
    const diagnostics: Array<string> = []
    const seen = new Set<string>()

    /**
     * Decided once per discovery and only when an import first leaves the workspace: `deny` and `allow` as configured,
     * `trusted` by asking the runtime's trust floor. Nothing outside the workspace loads before that answer lands, so a
     * verdict that never arrives is a refusal, not an opening.
     */
    let outsideImports: OutsideImports | undefined
    const outsideImportPolicy = (): Effect.Effect<OutsideImports> => {
      if (outsideImports !== undefined) return Effect.succeed(outsideImports)
      if (options.externalImports !== 'trusted') {
        outsideImports = options.externalImports
        return Effect.succeed(outsideImports)
      }
      return Effect.map(projectTrust(), trusted => {
        outsideImports = trusted ? 'allow' : 'untrusted'
        return outsideImports
      })
    }

    const applicability = (frontmatter: Frontmatter, base: string): InstructionMatch | 'always' | 'none' => {
      if (frontmatter.applyTo.length === 0 || frontmatter.alwaysApply) return 'always'
      if (frontmatter.applyTo.some(Glob.matchesEverything)) return 'always'
      for (const pattern of frontmatter.applyTo) {
        const matches = Glob.compile(pattern)
        for (const file of touched) {
          if (!isWithin(base, file, path)) continue
          if (matches(toPosix(path.relative(base, file), path))) return { pattern, path: file }
        }
      }
      return 'none'
    }

    const skip = (candidate: Candidate, problem: string, recovery: string) =>
      entries.push({ entry: { path: candidate.path, scope: candidate.scope, reason: candidate.reason, status: { _tag: 'Skipped', problem, recovery } } })

    const visit = (candidate: Candidate, stack: ReadonlyArray<string>): Effect.Effect<void> =>
      Effect.gen(function* () {
        // The cache reads through the FileSystem this discovery was made with, so no read escapes it.
        const read = yield* readDocument(candidate.path)
        if (read._tag === 'Absent') {
          if (candidate.depth > 0)
            skip(candidate, 'imported file not found', 'fix the @path, create the file, or wrap the text in backticks to keep it literal')
          return
        }
        if (read._tag === 'Problem') return skip(candidate, read.problem, read.recovery)
        if (seen.has(read.realPath)) {
          if (stack.includes(read.realPath))
            diagnostics.push(
              `import cycle: ${candidate.reason._tag === 'Imported' ? candidate.reason.by : candidate.path} imports ${candidate.path} again; ignored`,
            )
          return
        }
        seen.add(read.realPath)
        const document = read.document
        const frontmatter = document.parsed.frontmatter
        if (document.parsed.frontmatterProblem !== undefined)
          diagnostics.push(`${candidate.path}: frontmatter ignored (${document.parsed.frontmatterProblem}); the file loads unfiltered`)
        const applies = applicability(frontmatter, candidate.base)
        // Each header field is only present when the file set it: `instructions.list` shows what the file said, not defaults.
        const header: { -readonly [Key in 'applyTo' | 'alwaysApply' | 'description' | 'matched']?: InstructionEntry[Key] } = {}
        if (frontmatter.applyTo.length > 0) {
          header.applyTo = frontmatter.applyTo
          header.alwaysApply = frontmatter.alwaysApply
        }
        if (frontmatter.description !== undefined) header.description = frontmatter.description
        if (typeof applies === 'object') header.matched = applies
        const entry: InstructionEntry = {
          path: candidate.path,
          scope: candidate.scope,
          reason: candidate.reason,
          status: applies === 'none' ? { _tag: 'NotApplicable' } : { _tag: 'Loaded' },
          hash: document.hash,
          bytes: read.bytes,
          fromCache: read.fromCache,
          ...header,
        }
        if (applies === 'none') {
          entries.push({ entry })
          return
        }
        entries.push({ entry, content: document.parsed.body })
        const directory = path.dirname(candidate.path)
        for (const reference of document.imports) {
          const expanded = expandHome(reference, path)
          const importReason: InstructionReason = { _tag: 'Imported', by: candidate.path, depth: candidate.depth + 1 }
          const target = expanded === undefined ? reference : path.resolve(directory, expanded)
          const imported: Candidate = { path: target, scope: candidate.scope, reason: importReason, base: candidate.base, depth: candidate.depth + 1 }
          if (expanded === undefined) {
            skip(imported, 'home folder unknown', 'set the plugin option home, or use a path relative to the importing file')
            continue
          }
          if (candidate.depth + 1 > options.maxImportDepth) {
            skip(
              imported,
              `import depth limit (${options.maxImportDepth}) reached`,
              'import the file from a shallower document, or raise the plugin option maxImportDepth',
            )
            continue
          }
          const resolvedTarget = yield* realOrSelf(fs, target)
          if (candidate.scope !== 'global' && !seen.has(resolvedTarget) && !trustedRoots.some(root => isWithin(root, resolvedTarget, path))) {
            const policy = yield* outsideImportPolicy()
            if (policy !== 'allow') {
              skip(imported, refusals[policy].problem, refusals[policy].recovery)
              continue
            }
          }
          yield* visit(imported, [...stack, read.realPath])
        }
      })

    for (const candidate of candidates) yield* visit(candidate, [])
    yield* Effect.annotateCurrentSpan({ candidates: candidates.length, loaded: entries.filter(item => item.content !== undefined).length })

    return { workspaceRoot, entries, diagnostics } satisfies DiscoveryView
  })

  // The operations ask the kernel for no service: `fs` and `path` are the ones this discovery was made with, so the
  // kernel entry resolves both once, in the plugin's setup.
  const discover: DiscoveryFor = (input, projectTrust = () => Effect.succeed(false)) => discoverInner(input, projectTrust)
  return { discover }
}

/**
 * Discovery over the `FileSystem` and `Path` in the environment, resolved once here: both are declared, so a caller
 * without them fails to compile instead of silently skipping every instruction file.
 */
export const makeDiscovery = (options: DiscoveryOptions) =>
  Effect.map(Effect.all([FileSystem.FileSystem, Path.Path]), ([fs, path]) => discoveryWith(options, fs, path))
