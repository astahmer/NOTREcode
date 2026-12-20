#!/usr/bin/env -S node --max-semi-space-size=2 --heap-growing-percent=50 --memory-saver-mode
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
import { claimProcessName, titleProcess } from '@notrecode/host/process-name'
import { versionLabel } from './version.ts'
import { supervisorEntryOf } from './supervisor-entry.ts'

/** A system monitor shows `notre <command>` from the first millisecond, before the command's own module loads. */
const titleFromArgs = (args: ReadonlyArray<string>): string => {
  const [command] = args
  // A leading global flag (`notre -p … tui`) names no command, and its value is not one either.
  if (command === undefined || command.startsWith('-')) return 'notre'
  if (command === '__supervisor') return 'notre supervisor'
  if (command === '__keeper') return 'notre keeper'
  return `notre ${command}`
}

/** Whether what the `supervisor` entry answered is the daemon this entry runs: one function, `runSupervisor`. */
const isSupervisor = (module: unknown): module is { readonly runSupervisor: () => void } =>
  typeof module === 'object' && module !== null && 'runSupervisor' in module && typeof module.runSupervisor === 'function'

/**
 * `notre __supervisor`: the processes plugin's daemon, loaded by the name its manifest declares (`notrecode.entries`) from the
 * generated table instead of by its package, so this entry names no plugin and a build that ships a different set answers
 * with a hint rather than an import it cannot resolve. A compiled binary has no source supervisor to spawn, so it runs
 * the daemon from inside the bundle instead: `notre __supervisor --home <NOTRECODE_HOME>`.
 */
const startSupervisor = () =>
  import('./contributed-entries.gen.ts')
    .then(table => {
      const load = supervisorEntryOf(table.contributedEntries)
      return load()
    })
    .then(module => {
      if (!isSupervisor(module)) throw new Error('the "supervisor" entry answered a module without runSupervisor')
      module.runSupervisor()
    })

/** Whether what the `keeper` entry answered is the keeper this entry runs: one function, `runKeeper`. */
const isKeeper = (module: unknown): module is { readonly runKeeper: () => void } =>
  typeof module === 'object' && module !== null && 'runKeeper' in module && typeof module.runKeeper === 'function'

/**
 * `notre __keeper`: the agent runtimes' per-turn keeper (`notrecode.entries` "keeper"), re-entered from a bundle or a compiled
 * binary that has no `keeper-main.ts` to spawn. It reads its spec on stdin, like the source entry.
 */
const startKeeper = () =>
  import('./contributed-entries.gen.ts')
    .then(table => {
      const load = table.contributedEntries.get('keeper')
      if (load === undefined)
        throw new Error('this build ships no keeper: no plugin declares the "keeper" entry; enable agent-runtimes (notre plugins enable agent-runtimes)')
      return load()
    })
    .then(module => {
      if (!isKeeper(module)) throw new Error('the "keeper" entry answered a module without runKeeper')
      module.runKeeper()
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
titleProcess(titleFromArgs(args), globalThis.process?.platform === 'darwin' ? { afterMs: 250 } : {})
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
  // name the plugin's manifest gives it (`startSupervisor`).
  else if (args[0] === '__supervisor') startSupervisor().then(leaseDaemonBuild, bootFailed)
  else if (args[0] === '__keeper') startKeeper().then(leaseDaemonBuild, bootFailed)
  else import('./start.ts').then(module => module.start({ onBootFailure: bootFailed, bootTrace }), bootFailed)
}

// No top-level await: the bundler would then split every module the entry shares with a lazy chunk into chunks of their
// own, and `notre --version` would parse them (apps/cli/test/entry-chunk.test.ts).
boot()
