#!/usr/bin/env -S node --max-semi-space-size=2
/**
 * The entry imports only `version.ts` eagerly (import-free, so the bundler inlines it): the CLI loads from `start.ts` on
 * demand, so a build whose modules fail to load or evaluate still reaches the last-known-good fallback instead of a bare
 * stack trace (README "Last known good build"). If even the fallback cannot load (the breakage is in a chunk it
 * shares), the hint is printed without it. A bare `notre --version` answers here, loading no chunk; `--json --version`,
 * a build `notre-lkg` started and everything else take the full path. It also turns on Node's module compile cache before
 * it loads its first chunk: a source checkout pays the TypeScript strip on every run, and a bundle pays a chunk graph's
 * compile, and the cache drops most of either (`@notrecode/host/compile-cache`).
 */
import { enableCompileCache } from '@notrecode/host/compile-cache'
import { capHeapGrowth } from '@notrecode/host/heap-growth'
import { claimProcessName, titleProcess } from '@notrecode/host/process-name'
import type { contributedEntries } from './contributed-entries.gen.ts'
import { supervisorEntryOf } from './supervisor-entry.ts'
import { versionLabel } from './version.ts'

/** A system monitor shows `notre <command>` from the first millisecond, before the command's own module loads. */
const titleFromArgs = (args: ReadonlyArray<string>): string => {
  const [command] = args
  // A leading global flag (`notre -p … tui`) names no command, and its value is not one either.
  if (command === undefined || command.startsWith('-')) return 'notre'
  if (command === '__supervisor') return 'notre supervisor'
  if (command === '__keeper') return 'notre keeper'

  return `notre ${command}`
}

/* oxlint-disable antislop/no-unsafe-dictionary-type, antislop/require-safety-comment-for-type-assertion -- the boundary of an
   entry module: its namespace has no static export types, so the one function this entry runs is narrowed by `typeof`
   before it is called, as `distribution-entries.ts` narrows its own. */

/** The generated table's own types: one loader per `notrecode.entries` name, and the module each answers. */
type EntryTable = typeof contributedEntries
type EntryModule = Awaited<ReturnType<EntryTable extends ReadonlyMap<string, infer Load> ? Load : never>>
/** Finds one entry's loader in that table, or raises the hint that names the plugin which would declare it. */
type EntryLookup = (table: EntryTable) => () => Promise<EntryModule>

/**
 * A hidden entry named by `notrecode.entries`, loaded from the generated table instead of by its package, so this entry
 * names no plugin and a build that ships a different set answers with a hint rather than an import it cannot resolve. A
 * bundle and a compiled binary re-enter themselves this way, because they hold no source file to spawn
 * (`notre __keeper`, `notre __backup`, `notre __check-archive`, `notre __browser-sidecar`): `run` is the one function the
 * entry exports.
 */
const startContributed = (input: { readonly name: string; readonly run: string; readonly lookup: EntryLookup }) =>
  import('./contributed-entries.gen.ts')
    .then(table => input.lookup(table.contributedEntries)())
    .then(module => {
      const run = runOf(module, input.run)
      if (run === undefined) throw new Error(`the "${input.name}" entry answered a module without ${input.run}`)

      return run()
    })

/** The one function an entry exports (`runKeeper`, `runBackupChild`, …), or `undefined` when the module carries none. */
const runOf = (module: EntryModule, name: string): (() => void) | undefined => {
  const value = (module as Record<string, unknown>)[name]

  return typeof value === 'function' ? (value as () => void) : undefined
}

/** The loader of a hidden entry by name, or the one error that says which plugin would declare it. */
const entryNamed =
  (input: { readonly name: string; readonly missing: string }) =>
  (table: EntryTable): (() => Promise<EntryModule>) => {
    const load = table.get(input.name)
    if (load === undefined) throw new Error(input.missing)

    return load
  }

/* oxlint-enable antislop/no-unsafe-dictionary-type, antislop/require-safety-comment-for-type-assertion */

/**
 * `notre __supervisor`: the processes plugin's daemon. A compiled binary has no source supervisor to spawn, so it runs the
 * daemon from inside the bundle instead: `notre __supervisor --home <NOTRECODE_HOME>`.
 */
const startSupervisor = () => startContributed({ name: 'supervisor', run: 'runSupervisor', lookup: table => supervisorEntryOf(table) })

/**
 * `notre __keeper`: the agent runtimes' per-turn keeper, re-entered from a bundle or a compiled binary that has no
 * `keeper-main.ts` to spawn. It reads its spec on stdin, like the source entry.
 */
const startKeeper = () =>
  startContributed({
    name: 'keeper',
    run: 'runKeeper',
    lookup: entryNamed({
      name: 'keeper',
      missing: 'this build ships no keeper: no plugin declares the "keeper" entry; enable agent-runtimes (notre plugins enable agent-runtimes)',
    }),
  })

/**
 * `notre __backup`: one gate backup, re-entered from a bundle or a compiled binary that has no `backup-main.ts` to spawn
 * (`plugins/backup/src/child-command.ts`). It reads its paths from its arguments, like the source entry.
 */
const startBackupChild = () =>
  startContributed({
    name: 'backup',
    run: 'runBackupChild',
    lookup: entryNamed({
      name: 'backup',
      missing: 'this build ships no backup child: no plugin declares the "backup" entry; enable backup (notre plugins enable backup)',
    }),
  })

/** `notre __check-archive`: the full check of one archive, re-entered the same way, and printing its JSON line. */
const startArchiveCheck = () =>
  startContributed({
    name: 'check-archive',
    run: 'runCheckArchive',
    lookup: entryNamed({
      name: 'check-archive',
      missing: 'this build ships no archive check: no plugin declares the "check-archive" entry; enable backup (notre plugins enable backup)',
    }),
  })

/** `notre __grep`: one `fs.grep` search the server can kill (`plugins/tools-core/src/grep-child.ts`), re-entered the same way. */
const startGrep = () =>
  startContributed({
    name: 'grep',
    run: 'runGrep',
    lookup: entryNamed({
      name: 'grep',
      missing: 'this build ships no search child: no plugin declares the "grep" entry; enable tools (notre plugins enable tools)',
    }),
  })

/** `notre __disk-walk`: one disk scan outside the server (`plugins/disk/src/walk-child.ts`), re-entered the same way. */
const startDiskWalk = () =>
  startContributed({
    name: 'disk-walk',
    run: 'runDiskWalk',
    lookup: entryNamed({
      name: 'disk-walk',
      missing: 'this build ships no disk walk: no plugin declares the "disk-walk" entry; enable disk (notre plugins enable disk)',
    }),
  })

/** `notre __database-reader <file>`: the server's long reads (`packages/runtime/src/database-reader.ts`), re-entered the same way. */
const startDatabaseReader = () => import('@notrecode/runtime/database-reader-main').then(module => module.runDatabaseReader())

/** `notre __browser-sidecar <profile>`: one thread's browser (`plugins/agent-browser/src/supervisor.ts`), re-entered the same way. */
const startBrowserSidecar = () =>
  startContributed({
    name: 'browser-sidecar',
    run: 'runSidecar',
    lookup: entryNamed({
      name: 'browser-sidecar',
      missing: 'this build ships no browser: no plugin declares the "browser-sidecar" entry; enable agent-browser (notre plugins enable agent-browser)',
    }),
  })

/** A daemon entry leases the build it started on, as `start.ts` does for every other command (`entry-lease.ts`). */
const leaseDaemonBuild = () =>
  import('./entry-lease.ts').then(
    module => module.leaseEntryBuild(10_000),
    () => undefined,
  )

const bootFailed = (error: unknown) =>
  import('./lkg/boot-failure.ts').then(
    module => module.handleBootFailure(error),
    () => {
      console.error('hint: notre and its last-known-good fallback both failed to load; run the pinned build directly: notre-lkg <same arguments>')
      throw error
    },
  )

const args = globalThis.process?.argv.slice(2) ?? []
// Named before anything else loads: `ps -o comm=` and a desktop monitor read the kernel's name, not argv, so an unnamed
// process shows `MainThread` (Node's main thread) or the executable's file name (Bun). Each command refines this once it
// knows its port, project or plugin. This entry owns the name: a test runner that imports a command keeps its own.
// On macOS the setter costs ~10 ms, so a command is named there once it outlives a brief run (`afterMs`).
claimProcessName()
/**
 * The backup plugin's two children keep the argv they were started with: their server proves that a recorded pid is still
 * the live attempt by reading the command line `ps` prints (`plugins/backup/src/gate-backup.ts`), and a title rewrites
 * argv in place (`@notrecode/host/process-name`), which would hide `__backup` and make a running backup look dead — its
 * working copies reaped under it. The browser sidecar keeps its own too: the profile directory in it says which browser a
 * process serves. Every other command is named as before.
 */
const keepsArgv = ['__backup', '__check-archive', '__browser-sidecar'].includes(args[0] ?? '')
if (!keepsArgv) titleProcess(titleFromArgs(args), globalThis.process?.platform === 'darwin' ? { afterMs: 250 } : {})
// A process still running after this long is a server, a screen or a wait: it keeps its heap small from here on.
capHeapGrowth({ afterMs: 10_000 })
// The build `notre-lkg` starts takes the full path even here: its boot warns when the installation's data is newer.
const launchedAsLkg = (globalThis.process?.env.NOTRECODE_LKG_ID ?? '') !== ''
/** The opt-in boot trace is armed here: its first row predates the runtime it measures (`start.ts`). */
const bootTrace = (globalThis.process?.env.NOTRECODE_BOOT_TRACE ?? '') === '1'
/** `notre --version` answers from argv and loads no module, so a compile cache would cost it a directory and save nothing. */
const bareVersion = args.length === 1 && args[0] === '--version' && !launchedAsLkg

/**
 * Where this run keeps Node's module compile cache, or `undefined` where it must not enable one.
 *
 * From a source checkout Node strips TypeScript (amaro, compiled to wasm) and compiles every module on every run: 678 ms
 * of strip in a `threads list`, 1 180 ms in a `notre tui`. The compile cache keeps the compiled bytes on disk keyed by each
 * file's content hash, so it drops the strip and most of the compile and an edited file simply misses. It only covers
 * modules compiled after the call, so it is enabled here, before the first chunk loads.
 *
 * A shipped bundle enables it too, under the build id `apps/cli/build.ts` stamps into every chunk that names it, so an
 * update reads an empty directory instead of the previous build's entries and deletes those; the owner reopened the
 * 2026-11-27 opt-in decision on 2026-12-08 for the measured gain (`apps/cli/bench/ccache-bundle.py`). Bun compiles its own way and
 * has no such cache. `NOTRECODE_COMPILE_CACHE=off` turns it off, which is what a benchmark measuring the strip wants. The
 * directory sits under the installation, so `rm -rf $NOTRECODE_HOME/cache` clears it with everything else a run caches.
 */
const compileCacheRoot = (): string | undefined => {
  const env = globalThis.process?.env
  if (env === undefined) return undefined
  const versions = globalThis.process?.versions
  if (versions !== undefined && 'bun' in versions) return undefined
  if (env.NOTRECODE_COMPILE_CACHE === 'off') return undefined
  const explicit = env.NOTRECODE_HOME
  if (explicit !== undefined && explicit !== '') return `${explicit}/cache/node-compile`
  const home = env.HOME
  if (home === undefined || home === '') return undefined
  return `${home}/.notrecode/cache/node-compile`
}

// The checkout updater prints shell completions unattended; it must not create or migrate an installation.
const printingCompletions = args[0] === 'completions'

const boot = () => {
  const compileCache = bareVersion || printingCompletions ? undefined : compileCacheRoot()
  if (compileCache !== undefined) {
    // Before the first chunk loads: the cache only covers the modules compiled after this call.
    const directory = enableCompileCache({ root: compileCache, build: globalThis.NOTRE_BUILD_ID })
    // The opt-in trace names the directory a startup number read, so a profile says which cache it measured. It is written
    // here rather than into the table: the table's own module loads with the runtime below, and loading it this early would
    // time that load as the row.
    if (bootTrace) console.error(`compile cache ${directory}`)
  }
  if (bareVersion) console.log(`notre ${versionLabel}`)
  // A compiled binary embeds its modules in `$bunfs`, so the supervisor, a `.ts` entry the processes plugin spawns through
  // `node` from a source checkout, cannot start there. It runs the same daemon module from inside the bundle instead, by the
  // name the plugin's manifest gives it (`startSupervisor`). The per-turn keeper, the backup plugin's two children
  // and the browser sidecar are re-entered the same way, and each leases the build it started on: they can outlive a rebuild.
  else if (args[0] === '__supervisor') startSupervisor().then(leaseDaemonBuild, bootFailed)
  else if (args[0] === '__keeper') startKeeper().then(leaseDaemonBuild, bootFailed)
  else if (args[0] === '__backup') startBackupChild().then(leaseDaemonBuild, bootFailed)
  else if (args[0] === '__check-archive') startArchiveCheck().then(leaseDaemonBuild, bootFailed)
  // It ends within seconds, so it leases no build.
  else if (args[0] === '__grep') startGrep().catch(bootFailed)
  else if (args[0] === '__disk-walk') startDiskWalk().catch(bootFailed)
  // It ends with the server that started it, which leases the build.
  else if (args[0] === '__database-reader') startDatabaseReader().catch(bootFailed)
  else if (args[0] === '__browser-sidecar') startBrowserSidecar().then(leaseDaemonBuild, bootFailed)
  else if (args[0] === 'serve' && args.includes('--pinned') && globalThis.NOTRE_BUILD_ID === undefined) startPinned()
  else start()
}

const start = () => import('./start.ts').then(module => module.start({ onBootFailure: bootFailed, bootTrace }), bootFailed)

/**
 * `notre serve --pinned`: nothing else loads before the checkout is known to be whole and this process is fixed on its
 * revision. A refusal is printed and ends here: the last-known-good build is another program, not a way to finish an update.
 */
const startPinned = () =>
  import('@notrecode/host/source-revision')
    .then(module => module.SourcePin.start({ root: decodeURIComponent(new URL('../../..', import.meta.url).pathname) }))
    .then(start, (error: Error) => {
      console.error(`notre serve --pinned: ${error.message}`)
      process.exitCode = 1
    })

// No top-level await: the bundler would then split every module the entry shares with a lazy chunk into chunks of their
// own, and `notre --version` would parse them (apps/cli/test/entry-chunk.test.ts).
boot()
