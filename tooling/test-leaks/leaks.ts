import { Effect, FileSystem, Option, Path, Result, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { Host } from '@notrecode/host/host'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

/**
 * Finds what a test run leaked: a pid alive after the run whose command line names a temporary home the test harnesses
 * created (39 orphaned supervisor daemons, ~3 GB, survived one night that way — the incident behind the supervisor fix),
 * and a temporary home the run created and never removed. It only reports: nothing in this file signals, kills or removes a
 * process or a directory (executor rule 10), and a scan that cannot read the process list, the temp root or a prefix
 * source fails closed instead of passing blind.
 */

/** One line of a process snapshot: the pid and the command line as the OS reports it. */
export interface NamedProcess {
  readonly pid: number
  readonly command: string
}

/** A child that outlived its test, still naming a temporary home whose directory is gone. */
export interface LeakedProcess extends NamedProcess {
  readonly home: string
}

/**
 * What one snapshot attributes: `leaked` is a process this run left behind, `foreign` one a run of another checkout did
 * and `unplaced` one nobody can say who started; this run only names those two. Several agents test in their own worktrees
 * on this machine, and each of them starts web dev servers naming `notrecode-web-…` homes of the shape this repo's
 * harnesses make.
 */
export interface LeakAttribution {
  readonly leaked: ReadonlyArray<LeakedProcess>
  readonly foreign: ReadonlyArray<LeakedProcess>
  readonly unplaced: ReadonlyArray<LeakedProcess>
}

/** The new paths that are still there after a run: `own` sits in the run's temporary root, `elsewhere` is anybody's. */
export interface Outlived {
  readonly own: ReadonlySet<string>
  readonly elsewhere: ReadonlySet<string>
}

/** One directory directly under a temporary root that carries a harness prefix: a test home, or a run directory. */
export interface TestTemporaryHome {
  readonly path: string
}

/** A test home a run left, with what is needed to find its test once the directory itself is gone. */
export interface LeftHome extends TestTemporaryHome {
  /** The first names inside it. */
  readonly holds: ReadonlyArray<string>
  /** The files that make directories of this name: the ones this run ran when any did, otherwise every one. */
  readonly madeBy: ReadonlyArray<string>
}

/** One name a temporary root lists: what the scan matches against the harness prefixes. */
export interface TemporaryEntry {
  readonly root: string
  readonly name: string
}

/** How to read one snapshot: where test homes live, how the harnesses name them, and which pids predate the run. */
export interface LeakLookup {
  readonly output: string
  readonly roots: ReadonlyArray<string>
  readonly prefixes: ReadonlyArray<string>
  /** `false` once the home is gone: a home that still exists belongs to a test that is still running. */
  readonly gone: (home: string) => boolean
  /** Pids present before this run started: another run's leftovers are not this run's leak. */
  readonly known?: ReadonlySet<number> | undefined
  /**
   * Directories that appeared after this run started: a pid that names one of them, or a home below one, leaked even
   * while the directory still exists, because the run that made it is over and nothing it left should still be running.
   */
  readonly createdByRun?: ReadonlySet<string> | undefined
  /**
   * The temporary root of this run alone. A command that names no checkout is this run's when its home is in there, and
   * nobody's anywhere else: an agent's tree without a `.git` refused a landing twice (2026-12-24). Without a root to go
   * by, such a command counts as this run's.
   */
  readonly runRoot?: string | undefined
  /**
   * The checkout this run tests, and the one each named command runs (`undefined` when its paths sit in none). This
   * machine runs several agents at once, each in its own worktree, and another one's web dev servers name temporary
   * homes of exactly the shape this repo's harnesses make: a process running another checkout is that run's leak.
   */
  readonly checkouts?:
    | {
        readonly root: string
        readonly of: (command: string) => string | undefined
      }
    | undefined
}

/** The scan itself failed: the run fails with the reason instead of reporting "nothing leaked" from a partial view. */
export class TestLeakScanFailed extends Schema.TaggedError<TestLeakScanFailed>()('TestLeakScanFailed', {
  message: Schema.String,
  hint: Schema.String,
}) {}

/** Outside the run's own root a younger directory is not even named: a parallel run is most likely still using it. */
const graceMs = 60_000

const pathSeparator = /[\\/]/u
const processLine = /^\s*(\d+)\s+(.+?)\s*$/u
const homeFlag = /--home(?:=|\s+)(?:"([^"]+)"|'([^']+)'|(\S+))/gu
const prefixLiteral = /prefix:\s*['"`]([^'"`$]*)/gu

const pathSegments = (path: string): ReadonlyArray<string> => path.split(pathSeparator).filter(segment => segment !== '')

/**
 * True when `child` is `parent` or lies below it, comparing whole path segments: `/tmp-old` is not below `/tmp` however
 * much text the two share, and a root spelled with either separator still matches.
 */
const isBelow = (child: string, parent: string): boolean => {
  const below = pathSegments(parent)
  const segments = pathSegments(child)
  return segments.length >= below.length && below.every((segment, index) => segments[index] === segment)
}

/** The first segment `child` adds below `parent`, and `undefined` when it adds none. */
const firstSegment = (child: string, parent: string): string | undefined =>
  isBelow(child, parent) ? pathSegments(child)[pathSegments(parent).length] : undefined

/** True when `home` is a directory this run created, or sits below one: a live daemon names the `home` child of it. */
const namedByRun = (created: ReadonlySet<string> | undefined, home: string): boolean => {
  if (created === undefined) return false
  for (const entry of created) if (isBelow(home, entry)) return true
  return false
}

/**
 * The absolute paths one command line names, quoted or not: the files a process runs, which is where the checkout it
 * belongs to shows. A command with none (`/bin/sh -c 'exec daemon'`) names no checkout.
 */
const commandPaths = (command: string): ReadonlyArray<string> => [...command.matchAll(/(?:^|[\s"'=])(\/[^\s"']*)/gu)].map(match => match[1] ?? '')

const lastSegment = (child: string) => pathSegments(child).at(-1) ?? ''

const readText = Effect.fn('text read')(function* (file: string) {
  const fs = yield* FileSystem.FileSystem
  return yield* fs.readFileString(file).pipe(
    Effect.mapError(
      error =>
        new TestLeakScanFailed({
          message: `could not read ${file} while finding the test temporary-home prefixes: ${error.message}`,
          hint: 'Keep the test directories readable; a prefix the scan cannot read is a home it cannot recognize, so the run must not pass.',
        }),
    ),
  )
})

const filesMatching = Effect.fn('files matching')(function* (root: string, pattern: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const found = yield* fs.glob(pattern, { root }).pipe(
    Effect.mapError(
      error =>
        new TestLeakScanFailed({
          message: `could not list ${pattern} under ${root} while finding the test temporary-home prefixes: ${error.message}`,
          hint: 'Keep the test directories readable; a prefix the scan cannot read is a home it cannot recognize, so the run must not pass.',
        }),
    ),
  )

  return found.map(file => path.join(root, file))
})

const listProcesses = Effect.scoped(
  Effect.gen(function* () {
    const host = yield* Host
    if (host.platform !== 'darwin' && host.platform !== 'linux')
      return yield* new TestLeakScanFailed({
        message: `the test-leak check has no process listing for ${host.platform}`,
        hint: 'Add the platform command to tooling/test-leaks/leaks.ts. Until then a run on it cannot prove what it left behind, so it fails instead of passing.',
      })
    const failure = (reason: string) =>
      new TestLeakScanFailed({
        message: `could not list the running processes with \`ps\`: ${reason}`,
        hint: 'A run whose leftovers the check cannot see is not a pass; fix `ps` on this machine and re-run.',
      })
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const handle = yield* spawner.spawn(ChildProcess.make('ps', ['-A', '-ww', '-o', 'pid=', '-o', 'command='], { forceKillAfter: '2 seconds' })).pipe(
      Effect.timeout('30 seconds'),
      Effect.mapError(error => failure(String(error))),
    )
    const [exitCode, output] = yield* Effect.all([handle.exitCode, Stream.mkString(Stream.decodeText(handle.stdout))], {
      concurrency: 'unbounded',
    }).pipe(
      Effect.timeout('30 seconds'),
      Effect.mapError(error => failure(String(error))),
    )
    if (Number(exitCode) !== 0) return yield* failure(`it exited ${Number(exitCode)}`)

    return output
  }),
)

/** The `mkdtemp` parents a test home can sit under: the process's temp directory, its real path, and the usual roots. */
const temporaryRoots = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const probe = yield* fs.makeTempDirectory({ prefix: 'notrecode-test-leaks-' }).pipe(
    Effect.mapError(
      error =>
        new TestLeakScanFailed({
          message: `could not create a temporary directory to find the temporary root: ${error.message}`,
          hint: 'Check TMPDIR and free space; without a temporary root the leak check has nothing to scan and must not pass.',
        }),
    ),
  )
  const root = path.dirname(probe)
  const real = yield* fs.realPath(root).pipe(Effect.orElseSucceed(() => root))
  yield* fs.remove(probe, { recursive: true, force: true }).pipe(Effect.ignore)

  // Each once: the root is often its own real path, and a directory listed twice is reported twice.
  return [...new Set([root, real, '/tmp', '/private/tmp', '/var/tmp', '/private/var/tmp'])]
})

/** The test temporary-home prefixes, each with the files that name it: every `prefix: '…-'` of a test, a test harness, or the verification checks. */
const prefixSourcesOf = Effect.fn('prefix sources of')(function* (repoRoot: string) {
  const path = yield* Path.Path
  const groups: ReadonlyArray<readonly [string, string]> = [
    [repoRoot, 'verification/acceptance/test/**/*.ts'],
    [repoRoot, 'verification/evals/test/**/*.ts'],
    [repoRoot, 'deploy/test/**/*.ts'],
    [repoRoot, 'docs/test/**/*.ts'],
    [repoRoot, 'docs/guide/*/test/**/*.ts'],
    [repoRoot, 'verification/test/**/*.ts'],
    [repoRoot, 'verification/src/**/*.ts'],
    [repoRoot, 'tooling/*/test/**/*.ts'],
    [repoRoot, 'poc/*/test/**/*.ts'],
    ...[path.join(repoRoot, 'packages'), path.join(repoRoot, 'plugins'), path.join(repoRoot, 'apps')].map(directory => [directory, '*/test/**/*.ts'] as const),
  ]
  const files = yield* Effect.forEach(groups, ([root, pattern]) => filesMatching(root, pattern), { concurrency: 4 }).pipe(
    Effect.map(found => [...new Set(found.flat())]),
  )
  const sources = yield* Effect.forEach(files, file => Effect.map(readText(file), text => ({ file, text })), { concurrency: 16 })

  const prefixes = new Map<string, Set<string>>()
  for (const { file, text } of sources)
    for (const prefix of TestLeaks.tempPrefixesNamed(text)) prefixes.set(prefix, (prefixes.get(prefix) ?? new Set()).add(file))
  return prefixes
})

/** The process snapshot a test run is judged by: pids at the start, then the leaks it left behind. */
export class TestLeaks {
  /** `ps -A -o pid= -o command=` output, one process per pid line; a header or an empty line is not a process. */
  static readonly namedProcesses = (output: string): ReadonlyArray<NamedProcess> =>
    output.split('\n').flatMap(line => {
      const match = processLine.exec(line)
      const pid = Number(match?.[1] ?? Number.NaN)
      const command = match?.[2]
      return command === undefined || Number.isNaN(pid) ? [] : [{ pid, command }]
    })

  /** The values a command line passes to `--home`: how a supervisor names the installation whose control files it polls. */
  static readonly homesNamed = (command: string): ReadonlyArray<string> =>
    [...command.matchAll(homeFlag)].flatMap(match => {
      const home = match[1] ?? match[2] ?? match[3]
      return home === undefined ? [] : [home]
    })

  /**
   * The literal start of each `prefix: '…'` a source file names for a temporary directory. A template keeps its literal
   * part (`notre-share-${name}-` → `notre-share-`), which is the part a `mkdtemp` directory name keeps. Only a prefix ending
   * with `-` names a temporary directory: `mkdtemp` appends its six random characters with no separator, so a prefix
   * without that boundary cannot be told apart from an ordinary name that merely begins alike. Every other `prefix:` in
   * a test is some other setting — a palette scope's `prefix: 'm'` claimed `/tmp/mistralai-vibe-login-shell-…` for a
   * temporary home and failed a system run on another program's directory.
   */
  static readonly tempPrefixesNamed = (source: string): ReadonlyArray<string> =>
    [...source.matchAll(prefixLiteral)].flatMap(match => {
      const prefix = match[1]
      return prefix === undefined || !prefix.endsWith('-') ? [] : [prefix]
    })

  /**
   * True when `home` is a temporary home a test harness made (`/var/folders/…/T/notrecode-cli-JehgtG/home`): it sits under
   * a temporary root, and either the `mkdtemp` directory or the home's own leaf carries one of the harnesses' prefixes.
   */
  static readonly isTestTemporaryHome = (options: {
    readonly home: string
    readonly roots: ReadonlyArray<string>
    readonly prefixes: ReadonlyArray<string>
  }): boolean =>
    options.roots.some(root => {
      const created = firstSegment(options.home, root)
      if (created === undefined) return false
      const leaf = lastSegment(options.home)
      return options.prefixes.some(prefix => created.startsWith(prefix) || leaf.startsWith(prefix))
    })

  /**
   * The processes one snapshot names, split by the checkout they run: `leaked` is this run's, `unplaced` names neither a
   * checkout nor a home in this run's root, and `foreign` is another checkout's — a web dev server of a parallel agent
   * names a temporary home of the same shape, and blaming it here would fail this run for that one's work. Known pids are skipped, live homes are skipped, one row per pid and home.
   */
  static readonly attributedOf = (lookup: LeakLookup): LeakAttribution => {
    const seen = new Set<string>()
    const leaked: Array<LeakedProcess> = []
    const foreign: Array<LeakedProcess> = []
    const unplaced: Array<LeakedProcess> = []
    for (const named of TestLeaks.namedProcesses(lookup.output)) {
      if (lookup.known?.has(named.pid) === true) continue
      for (const home of TestLeaks.homesNamed(named.command)) {
        if (!TestLeaks.isTestTemporaryHome({ home, roots: lookup.roots, prefixes: lookup.prefixes })) continue
        const createdByThisRun = namedByRun(lookup.createdByRun, home)
        if (!createdByThisRun && !lookup.gone(home)) continue
        const key = `${named.pid}:${home}`
        if (seen.has(key)) continue
        seen.add(key)
        const runs = lookup.checkouts?.of(named.command)
        const elsewhere = runs !== undefined && lookup.checkouts !== undefined && runs !== lookup.checkouts.root
        const nobodys = runs === undefined && lookup.runRoot !== undefined && !isBelow(home, lookup.runRoot)
        ;(elsewhere ? foreign : nobodys ? unplaced : leaked).push({ pid: named.pid, command: named.command, home })
      }
    }
    return { leaked, foreign, unplaced }
  }

  /**
   * The new paths that outlived a run. In its own root every one is the run's, however young. Anywhere else the same names
   * are made by other runs and by the gate's own steps, which keep a folder for minutes and name it on no command line, so
   * a path there is only one to mention, once it is old and still there.
   */
  static readonly outlived = Effect.fn('test-leaks outlived')(function* (options: { readonly fresh: ReadonlyArray<string>; readonly runRoot: string }) {
    const fs = yield* FileSystem.FileSystem
    const now = WallClock.currentTimeMillis()
    const inRoot = (path: string) => isBelow(path, options.runRoot)
    const isOld = (path: string) =>
      fs.stat(path).pipe(
        Effect.map(info => Option.exists(info.mtime, date => now - date.getTime() >= graceMs)),
        Effect.orElseSucceed(() => false),
      )
    const present = (path: string) => fs.exists(path).pipe(Effect.orElseSucceed(() => false))

    return {
      own: new Set(yield* Effect.filter(options.fresh.filter(inRoot), present, { concurrency: 8 })),
      elsewhere: new Set(
        yield* Effect.filter(
          options.fresh.filter(path => !inRoot(path)),
          isOld,
          { concurrency: 8 },
        ),
      ),
    } satisfies Outlived
  })

  /** The process(es) this run left behind: the ones that run this checkout. */
  static readonly leakedOf = (lookup: LeakLookup): ReadonlyArray<LeakedProcess> => TestLeaks.attributedOf(lookup).leaked

  /** The process(es) a run of another checkout left behind: named, never this run's failure. */
  static readonly foreignOf = (lookup: LeakLookup): ReadonlyArray<LeakedProcess> => TestLeaks.attributedOf(lookup).foreign

  /** The failure a run ends with: every pid, why it matters, and how to stop exactly what leaked (never a wildcard). */
  static readonly leakReport = (leaked: ReadonlyArray<LeakedProcess>): string =>
    [
      `${leaked.length} process(es) survived this test run, still naming a test temporary home this run deleted:`,
      ...leaked.map(named => `  ${named.pid}  ${named.command}`),
      '',
      'A leaked child keeps its memory, ports and file handles alive (one night of test runs left 39 supervisor daemons, ~3 GB, one per deleted NOTRECODE_HOME). The fix makes that supervisor exit when its home is gone; any other process kind still needs a finalizer that stops it.',
      'Recovery: read each pid with `ps -p <pid> -o command=`, then stop only the pids you started with `kill <pid>` — never a pattern or a wildcard.',
      'This check only reports. It kills nothing, and it fails closed when it cannot read the process list.',
    ].join('\n')

  /** The temporary homes a listing names: the first segment or the leaf carries a harness prefix. */
  static readonly temporaryHomes = (options: {
    readonly entries: ReadonlyArray<TemporaryEntry>
    readonly prefixes: ReadonlyArray<string>
  }): ReadonlyArray<TestTemporaryHome> =>
    options.entries.flatMap(entry => (options.prefixes.some(prefix => entry.name.startsWith(prefix)) ? [{ path: `${entry.root}/${entry.name}` }] : []))

  /** What a report says of one leftover home. Its longest prefix is the closest name: `notrecode-web-` makes no `notrecode-web-build-lock-…`. */
  static readonly described = Effect.fn('leftover home describe')(function* (options: {
    readonly home: TestTemporaryHome
    readonly sources: ReadonlyMap<string, ReadonlySet<string>>
    readonly ran: ReadonlyArray<string>
    readonly repoRoot: string
  }) {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const holds = yield* fs.readDirectory(options.home.path).pipe(Effect.orElseSucceed(() => []))
    const name = path.basename(options.home.path)
    const prefix = [...options.sources.keys()].filter(candidate => name.startsWith(candidate)).sort((one, other) => other.length - one.length)[0]
    const files = [...(options.sources.get(prefix ?? '') ?? [])].map(file => path.relative(options.repoRoot, file)).sort()
    const ran = new Set(options.ran.map(file => path.relative(options.repoRoot, file)))
    const here = files.filter(file => ran.has(file))

    return { path: options.home.path, holds: holds.slice(0, 5), madeBy: here.length > 0 ? here : files } satisfies LeftHome
  })

  /**
   * The failure a run ends with when it left a directory behind: every path, what it held and which files make one. The
   * run's own root (`removedWith`) goes when the run ends, so only a home outside it is left for a person to remove.
   */
  static readonly homeReport = (options: { readonly homes: ReadonlyArray<LeftHome>; readonly removedWith?: string | undefined }): string => {
    const { homes, removedWith } = options
    const staying = homes.filter(home => removedWith === undefined || !isBelow(home.path, removedWith))
    const shown = 5
    return [
      `${homes.length} test temporary home(s) survived this test run (this run created them, and only they are named):`,
      ...homes.flatMap(home => [
        `  ${home.path}`,
        `    holds ${home.holds.length === 0 ? 'nothing' : home.holds.join(', ')}`,
        ...(home.madeBy.length === 0
          ? []
          : [`    made by ${home.madeBy.slice(0, shown).join(', ')}${home.madeBy.length > shown ? ` and ${home.madeBy.length - shown} more` : ''}`]),
      ]),
      '',
      'A harness that fails between creating its installation home and removing it leaves a full `NOTRECODE_HOME` behind: databases, logs, and whatever the test wrote. Make the directory with `makeTempDirectoryScoped`, or remove it in a finalizer.',
      ...(staying.length < homes.length
        ? [`What was in ${removedWith} is removed with it. To read it, run the file again with NOTRECODE_TEST_KEEP_TMP=1, which keeps the directory.`]
        : []),
      ...(staying.length > 0
        ? [
            `Recovery: read each path, keep anything you recognize, then remove only these with \`rm -rf <path>\` — never a prefix or a wildcard: ${staying.map(home => home.path).join(', ')}`,
          ]
        : []),
      'It fails closed when it cannot list the temporary roots.',
    ].join('\n')
  }

  /** Every live pid: a pid present before the run is another run's leftover, not this run's leak. */
  static readonly pids = Effect.map(listProcesses, output => new Set(TestLeaks.namedProcesses(output).map(named => named.pid)))

  /** The process list as `ps` prints it. */
  static readonly processes = listProcesses

  /** The prefixes the harnesses use for test temporary homes, read from their sources. */
  static readonly prefixes = (repoRoot: string) => Effect.map(prefixSourcesOf(repoRoot), sources => [...sources.keys()])

  /** The same prefixes, each with the files that name it: which test a leftover home belongs to. */
  static readonly prefixSources = prefixSourcesOf

  /**
   * The names directly under one temporary root. A root this run can neither list nor create anything in (a host whose
   * sandbox keeps test runs to one folder) holds nothing of the run, so it counts as empty. One it can write but not list
   * could hide a leftover, and fails the scan.
   */
  static readonly namesIn = Effect.fn('test-leaks names in root')(function* (root: string) {
    const fs = yield* FileSystem.FileSystem

    return yield* fs.readDirectory(root).pipe(
      Effect.map(names => names.map((name): TemporaryEntry => ({ root, name }))),
      Effect.catch(error =>
        Effect.gen(function* () {
          const probe = yield* fs.makeTempDirectory({ directory: root, prefix: 'notrecode-test-leaks-' }).pipe(Effect.result)
          if (Result.isFailure(probe) && probe.failure.reason._tag === 'PermissionDenied') return []
          if (Result.isSuccess(probe)) yield* fs.remove(probe.success, { recursive: true, force: true }).pipe(Effect.ignore)
          return yield* new TestLeakScanFailed({
            message: `could not list the temporary root ${root}: ${error.message}`,
            hint: 'A run whose leftover directories the check cannot see is not a pass: fix that directory permission and re-run.',
          })
        }),
      ),
    )
  })

  /**
   * Every name directly under a temporary root, whoever made it: listing is cheap, while telling a test home apart reads
   * every harness source. A root the run can write but not read fails the scan instead of hiding what it holds.
   */
  static readonly entries = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const roots = yield* temporaryRoots
    const existing = yield* Effect.filter(roots, root => fs.exists(root).pipe(Effect.orElseSucceed(() => false)), { concurrency: 4 })
    if (existing.length === 0)
      return yield* new TestLeakScanFailed({
        message: `none of the temporary roots exists (${roots.join(', ')})`,
        hint: 'Without a temporary root the leak check has nothing to scan, so it must not pass: check TMPDIR on this machine.',
      })
    const listed = yield* Effect.forEach(existing, TestLeaks.namesIn, { concurrency: 4 })

    return { roots, entries: listed.flat() }
  })

  /** Whether any process names a `--home` below a temporary root: without one, no process can be a leak of any run. */
  static readonly namesTemporaryHome = (options: { readonly output: string; readonly roots: ReadonlyArray<string> }): boolean =>
    TestLeaks.namedProcesses(options.output).some(named =>
      TestLeaks.homesNamed(named.command).some(home => options.roots.some(root => firstSegment(home, root) !== undefined)),
    )

  /**
   * The checkout each command runs, read from the files it names: the nearest ancestor of one of its absolute paths that
   * holds a `.git` (a worktree's `.git` is a file, a clone's is a directory, and both count). A command whose paths sit
   * in no checkout, or whose ancestors cannot be read, gets `undefined` and stays unjudged.
   */
  static readonly checkoutsOf = (options: { readonly root: string; readonly commands: ReadonlyArray<string> }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      /** How far above a file its checkout can sit: `apps/web/src/dev.ts` is three below the root, a vendored tool deeper. */
      const depth = 12
      const rootOf = (file: string) =>
        Effect.gen(function* () {
          let current = path.dirname(file)
          for (let up = 0; up < depth; up += 1) {
            const found = yield* fs.exists(path.join(current, '.git')).pipe(Effect.orElseSucceed(() => false))
            if (found) return current
            const parent = path.dirname(current)
            if (parent === current) return undefined
            current = parent
          }

          return undefined
        })
      const commands = [...new Set(options.commands)]
      const answers = yield* Effect.forEach(
        commands,
        command =>
          Effect.gen(function* () {
            for (const candidate of commandPaths(command)) {
              const found = yield* rootOf(candidate)
              if (found !== undefined) return [command, found] as const
            }

            return [command, undefined] as const
          }),
        { concurrency: 8 },
      )

      const resolved = new Map(answers.filter(([, found]) => found !== undefined))
      return { root: options.root, of: (command: string) => resolved.get(command) }
    })

  /**
   * The processes a snapshot names, split by the checkout they run: a pid in `known` predates the run, and a home that
   * still exists belongs to a live test unless this run created it (`createdByRun`).
   */
  static readonly scan = (options: {
    readonly repoRoot: string
    readonly output: string
    readonly roots: ReadonlyArray<string>
    readonly prefixes: ReadonlyArray<string>
    readonly known?: ReadonlySet<number>
    readonly createdByRun?: ReadonlySet<string>
    readonly runRoot?: string
  }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const { output, roots, prefixes } = options
      const processes = TestLeaks.namedProcesses(output)
      const named = [
        ...new Set(processes.flatMap(entry => TestLeaks.homesNamed(entry.command)).filter(home => TestLeaks.isTestTemporaryHome({ home, roots, prefixes }))),
      ]
      const existence = yield* Effect.forEach(
        named,
        home =>
          fs.exists(home).pipe(
            Effect.mapError(
              error =>
                new TestLeakScanFailed({
                  message: `could not check whether the test temporary home ${home} still exists: ${error.message}`,
                  hint: 'The leak check fails closed when it cannot tell a live test home from a deleted one.',
                }),
            ),
            Effect.map(present => [home, present] as const),
          ),
        { concurrency: 16 },
      )
      const live = new Set(existence.filter(([, present]) => present).map(([home]) => home))
      const checkouts = yield* TestLeaks.checkoutsOf({
        root: options.repoRoot,
        commands: processes.filter(entry => TestLeaks.homesNamed(entry.command).length > 0).map(entry => entry.command),
      })

      const lookup: LeakLookup = {
        output,
        roots,
        prefixes,
        gone: home => !live.has(home),
        known: options.known,
        createdByRun: options.createdByRun,
        runRoot: options.runRoot,
        checkouts,
      }
      return TestLeaks.attributedOf(lookup)
    })
}
