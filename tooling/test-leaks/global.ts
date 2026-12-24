import * as NodeServices from '@effect/platform-node/NodeServices'
import { testOwnerVariable } from '@notrecode/host/test-owner'
import { Effect, Fiber, Path } from 'effect'
import type { TestProject } from 'vitest/node'
import { TestLeaks, TestLeakScanFailed, type TemporaryEntry } from './leaks.ts'
import { RunProcesses } from './run-processes.ts'
import { RunRoot } from './run-root.ts'

/**
 * The vitest global teardown every unit and system run ends with: a process still alive after the run whose command line
 * names a test temporary home the run created is a leak, and so is a temporary home the run created and never removed. One
 * night of test runs left 39 orphaned supervisor daemons (~3 GB) that way, one per deleted `NOTRECODE_HOME`, so a run that
 * leaves either behind must not look green.
 *
 * It ends no process but those still working in the run's own temporary root (`run-processes.ts`), and deletes nothing but
 * that root (`run-root.ts`): the message names each pid and path, the tests that make such a directory, and the exact recovery. A
 * scan that cannot read the process list or a temporary root fails the run with its reason instead of passing blind — the
 * "doubt is a blocker" rule.
 *
 * What predates the run is another run's leftover. A directory that appeared outside the run's own root is nobody's: the
 * gate's steps and other agents' runs make directories of the same names there, and one of them refused a green landing
 * (2026-12-24). A process is this run's when its files sit in this checkout or its home in this run's root: several agents
 * run their web tests in their own trees on this machine, and each names a `notrecode-web-…` home of the shape ours makes.
 * All of these are still named, as warnings, so they stay visible.
 *
 * Every run also makes its temporary directories in a root of its own: setup points TMPDIR (and `NOTRECODE_TEST_RUN_TMPDIR`)
 * at a fresh `mtr-…` directory before any worker or child starts, so a home left in it is this run's, however young, and
 * no shard or checkout sharing the machine's temporary root is ever blamed for it (2026-12-07: shards on the lander failed
 * on homes nobody could place). The root is removed when the run ends, green, red or stopped by a signal, after what it
 * holds was reported; `NOTRECODE_TEST_KEEP_TMP=1` keeps it for inspection. What a killed run left goes with a later run.
 */

/** `tooling/test-leaks/global.ts` → `tooling/test-leaks` → `tooling` → the repository root. */
const repoRoot = [import.meta.dirname ?? '.', '..', '..'].join('/')

const runFailure = (what: string) => (error: TestLeakScanFailed) => new Error(`${what}: ${error.message} ${error.hint}`.trim())

const runRootVariable = 'NOTRECODE_TEST_RUN_TMPDIR'
const keepsRoot = () => (globalThis.process.env['NOTRECODE_TEST_KEEP_TMP'] ?? '') !== ''

/** What cuts a run short: a stop on a fleet host or a timeout, Ctrl+C, a closed terminal. */
const cuts = ['SIGTERM', 'SIGINT', 'SIGHUP'] as const

/**
 * The projects of one run share one root: each project's setup runs in this main process, so the first one makes it, and
 * the last teardown judges what is left and removes it. Only the last can judge: vitest sets projects up in the order their
 * file searches happen to finish and tears them down in the reverse order of the config, so an earlier teardown can still
 * see a folder another project made in its setup and removes in its own teardown. Kept on `globalThis`, not in the
 * environment: a test that starts a nested vitest passes its environment on, and that run must make a root of its own
 * inside this one.
 */
const runRootKey = Symbol.for('notrecode.test-leaks.run-root')
interface HeldRoot {
  readonly path: string
  users: number
  /** What was there before the first project's setup made anything. */
  before?: Snapshot
  readonly sweeping: Fiber.Fiber<unknown, unknown>
  readonly handBackSignals: () => void
}
// SAFETY: only this module writes the key, always a HeldRoot, and an absent key reads as undefined as the type says.
const shared = globalThis as typeof globalThis & { [runRootKey]?: HeldRoot }

/**
 * A signal ends vitest's main process with no teardown, and vitest's own handler exits 1 ms after it: too soon to remove
 * anything. So its handlers are held back while the run has a root: a signal removes the root, puts them back and is sent
 * again, and the run ends as it would have. Bounded: a stop is followed by a KILL (2 s on a fleet host), and a later run
 * finishes the rest. Answers what puts the handlers back when the run ends by itself.
 */
const removeWhenCut = (path: string) => {
  const { process } = globalThis
  // SAFETY: only signals are asked for, and Node calls every listener of one with that signal.
  const held = cuts.map(cut => ({ cut, listeners: process.rawListeners(cut) as Array<NodeJS.SignalsListener> }))
  const handBack = () => {
    for (const { cut, listeners } of held) {
      process.off(cut, onCut)
      for (const listener of listeners) process.on(cut, listener)
    }
  }
  const onCut = (signal: NodeJS.Signals) => {
    handBack()
    // A second signal ends the run at once, through the handlers just put back.
    const removed = Effect.all([RunProcesses.end(path), keepsRoot() ? Effect.void : Effect.ignore(RunRoot.remove(path))], {
      concurrency: 'unbounded',
      discard: true,
    }).pipe(Effect.timeout('1500 millis'), Effect.ignore)
    void Effect.runPromise(removed.pipe(Effect.provide(NodeServices.layer))).finally(() => process.kill(process.pid, signal))
  }
  for (const { cut, listeners } of held) {
    for (const listener of listeners) process.off(cut, listener)
    process.on(cut, onCut)
  }

  return handBack
}

const claimRunRoot = () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const held = shared[runRootKey]
      if (held !== undefined) {
        held.users += 1
        return held
      }
      const { dirname } = yield* Path.Path
      const path = yield* RunRoot.claim

      // Beside the tests, not before them: a killed run can leave gigabytes, and none of it is in this run's way.
      const sweeping = Effect.runFork(RunRoot.sweep(dirname(path)).pipe(Effect.provide(NodeServices.layer)))
      const claimed: HeldRoot = { path, users: 1, sweeping, handBackSignals: removeWhenCut(path) }
      shared[runRootKey] = claimed
      globalThis.process.env[runRootVariable] = path
      globalThis.process.env['TMPDIR'] = path
      // Every `notre serve` and dev server a test spawns watches this pid and stops once it is gone: a run killed before its
      // finalizers ran left them reparented to init, ~6 GB in swap for days (2026-12-10).
      globalThis.process.env[testOwnerVariable] = String(globalThis.process.pid)
      return claimed
    }).pipe(
      Effect.mapError(error => new Error(`the test-leak check could not make this run's temporary root: ${error.message} Check TMPDIR and free space.`)),
      Effect.provide(NodeServices.layer),
    ),
  )

/** Removes the run's root with all it holds; the report has already named what leaked. */
const releaseRunRoot = (held: HeldRoot) =>
  Effect.runPromise(
    Effect.gen(function* () {
      held.handBackSignals()
      // A sweep that is still going has a lot to remove: the next run goes on with it.
      yield* Fiber.await(held.sweeping).pipe(Effect.timeout('5 seconds'), Effect.ignore)
      const ended = yield* RunProcesses.end(held.path)
      if (ended.length > 0)
        console.warn(
          `[test-leaks] ended ${ended.length} process(es) this run left working in its own temporary folder: ${ended
            .slice(0, 5)
            .map(({ name, pid }) => `${name} (${pid})`)
            .join(', ')}${ended.length > 5 ? ', …' : ''}. The test that starts one should end it.`,
        )
      if (keepsRoot()) return console.warn(`[test-leaks] kept ${held.path} (NOTRECODE_TEST_KEEP_TMP); a run started an hour from now removes it.`)
      yield* RunRoot.removeOwn(held.path).pipe(
        Effect.catch(error => Effect.sync(() => console.warn(`[test-leaks] could not remove ${held.path}: ${error.message} A later run tries again.`))),
      )
    }).pipe(Effect.provide(NodeServices.layer)),
  )

/** The pids and the temporary paths at one moment. */
interface Snapshot {
  readonly pids: ReadonlySet<number>
  readonly paths: ReadonlySet<string>
}

const pathOf = (entry: TemporaryEntry) => `${entry.root}/${entry.name}`

/** The pids and every name under the temporary roots right now, or a failure naming what could not be read. */
const snapshot = () =>
  Effect.runPromise(
    Effect.all([TestLeaks.pids, TestLeaks.entries], { concurrency: 'unbounded' }).pipe(
      Effect.map(([pids, listed]) => ({ pids, paths: new Set(listed.entries.map(pathOf)) })),
      Effect.mapError(runFailure('the test-leak check cannot read what the run started with')),
      Effect.provide(NodeServices.layer),
    ),
  )

/**
 * What the run left, read from two listings. Which of it is a test home takes reading every harness source for its
 * prefix (~4,000 files, 0.3 s on an idle machine and 2 s on a busy one, and it was read three times a run), so the
 * sources are read once, and only when some path outlived the run or some process names a temporary home. With neither,
 * no prefix could change the answer: nothing leaked.
 */
const found = (known: Snapshot, runRoot: string, ran: ReadonlyArray<string>) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { roots, entries } = yield* TestLeaks.entries
      const output = yield* TestLeaks.processes
      const fresh = entries.filter(entry => !known.paths.has(pathOf(entry)))
      const { own, elsewhere } = yield* TestLeaks.outlived({ fresh: fresh.map(pathOf), runRoot })
      if (own.size + elsewhere.size === 0 && !TestLeaks.namesTemporaryHome({ output, roots }))
        return { leaked: [], foreign: [], unplaced: [], leftovers: [], strays: [] }
      const sources = yield* TestLeaks.prefixSources(repoRoot)
      const prefixes = [...sources.keys()]
      const homes = TestLeaks.temporaryHomes({ entries: fresh, prefixes })
      const attributed = yield* TestLeaks.scan({ repoRoot, output, roots, prefixes, createdByRun: new Set(homes.map(home => home.path)), runRoot })
      const namedByLive = new Set([...attributed.leaked, ...attributed.foreign, ...attributed.unplaced].map(entry => entry.home))
      const unnamed = homes.filter(home => !namedByLive.has(home.path))
      const leftovers = unnamed.filter(home => own.has(home.path))
      const strays = unnamed.filter(home => elsewhere.has(home.path)).map(home => home.path)

      return { ...attributed, strays, leftovers: yield* Effect.forEach(leftovers, home => TestLeaks.described({ home, sources, ran, repoRoot })) }
    }).pipe(Effect.mapError(runFailure('the test-leak check could not finish')), Effect.provide(NodeServices.layer)),
  )

const judge = async (known: Snapshot, runRoot: string, ran: ReadonlyArray<string>) => {
  const { leaked: named, foreign, unplaced, leftovers, strays } = await found(known, runRoot, ran)
  const leaked = named.filter(entry => !known.pids.has(entry.pid))
  const stale = named.filter(entry => known.pids.has(entry.pid))
  const reports = [
    ...(leftovers.length > 0 ? [TestLeaks.homeReport({ homes: leftovers, removedWith: keepsRoot() ? undefined : runRoot })] : []),
    ...(leaked.length > 0 ? [TestLeaks.leakReport(leaked)] : []),
  ]
  if (reports.length > 0) throw new Error(reports.join('\n\n'))
  // Old leaks are named so they stay visible, but they are not this run's failure: no test run can clean a process that
  // predates it, and failing every run on a shared machine would hide the leak that this run actually added.
  if (stale.length > 0)
    console.warn(
      `[test-leaks] ${stale.length} process(es) from earlier runs still name a test temporary home (pids: ${stale
        .slice(0, 5)
        .map(entry => entry.pid)
        .join(', ')}${stale.length > 5 ? ', …' : ''}); this run did not leak one.`,
    )
  // A parallel agent's run in another worktree names temp homes of the same shape, and this machine runs several at
  // once: those pids are that run's to stop, so they are named here and never fail this one.
  if (foreign.length > 0)
    console.warn(
      `[test-leaks] ${foreign.length} process(es) from another checkout name a test temporary home this run saw appear (pids: ${foreign
        .slice(0, 5)
        .map(entry => entry.pid)
        .join(', ')}${foreign.length > 5 ? ', …' : ''}); that run leaked them, not this one.`,
    )
  const newcomers = unplaced.filter(entry => !known.pids.has(entry.pid))
  if (newcomers.length > 0)
    console.warn(
      `[test-leaks] ${newcomers.length} process(es) name a test temporary home outside this run's folder, and no checkout that says who started them (pids: ${newcomers
        .slice(0, 5)
        .map(entry => entry.pid)
        .join(', ')}${newcomers.length > 5 ? ', …' : ''}); this run is not blamed. Read one with \`ps -p <pid> -o command=\`.`,
    )
  if (strays.length > 0)
    console.warn(
      `[test-leaks] ${strays.length} test temporary home(s) appeared outside this run's folder while it ran: ${strays.slice(0, 5).join(', ')}${
        strays.length > 5 ? ', …' : ''
      }. Another run or a step of the gate may still use them, so this run is not blamed.`,
    )
}

export const setup = async (project: TestProject) => {
  const held = await claimRunRoot()
  // Finished before the first test runs: another run's leftover is not this run's leak, and what a quick test leaves must
  // not pass for older than the run because the listing was still going (one `ps`, 20 to 40 ms).
  const before = (held.before ??= await snapshot())
  return async () => {
    held.users -= 1
    if (held.users > 0) return
    try {
      await judge(before, held.path, project.vitest.state.getFilepaths())
    } finally {
      await releaseRunRoot(held)
    }
  }
}
