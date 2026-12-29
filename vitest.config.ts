import { defineConfig } from 'vitest/config'
import { HeavyQueue } from './tooling/heavy-queue/admit.ts'
import { quarantinedFiles } from './tooling/quarantine/entries.ts'
import { ByEnvironment } from './tooling/vitest/by-environment.ts'
import { CacheKey } from './tooling/vitest/cache-key.ts'
import FailureLoadReporter from './tooling/vitest/load-reporter.ts'
import { FullRunGuard } from './tooling/vitest/full-run-guard.ts'
import { NoVaults } from './tooling/vitest/no-vaults.ts'
import { RedFirst } from './tooling/vitest/red-first.ts'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

/** Tests that start real processes, browsers or workerd. Everything else runs in-process. */
const system = ['poc/interop/test/*.test.ts', 'poc/machine-home-handoff/test/*.test.ts']

/**
 * The hook budget of a project whose hooks start a dev server, a browser, a daemon or workerd: the layer a block shares,
 * the setup a file pays once, the teardown of the file before it. On the two-core runner that teardown is still exiting
 * Chromium and a dev server when the next block's hook starts, so the 2 s unit budget expires before the hook does
 * ("Hook timed out in 2000ms", the test skipped before it ran). The tests keep their own, signal-based budgets; only
 * hooks get this one.
 */
const processHookTimeout = 30_000

/**
 * Every unit and system run ends by checking what it left behind (tooling/test-leaks/global.ts): a child naming a test
 * temporary home this run created, and a temporary home this run created and never removed, both fail the run with their
 * pid or path and the recovery. It kills nothing, and removes the run's own
 * temporary root once that is reported.
 */
const leakTeardown = './tooling/test-leaks/global.ts'

const shared = {
  // Tests must be fast and wait on signals, not time. Ten seconds is the budget of a test on a loaded machine, not a
  // licence to sleep; a test that needs longer sets its own timeout and says why.
  testTimeout: 10_000,
  hookTimeout: 2_000,
  slowTestThreshold: 300,
  // Test files share one module graph per worker: Effect and the kernel load once instead of once per file.
  isolate: false,
  // The address bar is page-global state a view writes (`url-state.ts`): a test that leaves its search behind would make
  // the next test boot on it, so every test starts on the bare page (`tooling/vitest/reset-url.ts`).
  // `NOTRECODE_TRACE_READS=1` (main-check's recording run) also traces what each file reads, lists and probes
  // (`tooling/vitest/trace-reads.ts`), the inputs no import records; every other run loads nothing extra.
  // `NOTRECODE_YIELD_TO_GATE=<lock>` (the same run) starts no test file while a landing gate holds this host; it goes
  // first, so nothing of the file has begun when it waits (`tooling/vitest/yield-to-gate.ts`).
  // The last one ends a file once the imports it started have settled (`tooling/vitest/settle-imports.ts`). Both places
  // count, so the list is loaded in order: Vitest's default loads all of them at once.
  sequence: { setupFiles: 'list' as const },
  setupFiles: [
    ...((process.env['NOTRECODE_YIELD_TO_GATE'] ?? '') === '' ? [] : ['./tooling/vitest/yield-to-gate.ts']),
    './tooling/vitest/reset-url.ts',
    './tooling/vitest/database-template.ts',
    ...(process.env['NOTRECODE_TRACE_READS'] === '1' ? ['./tooling/vitest/trace-reads.ts'] : []),
    ...(process.env['NOTRECODE_TRACE_COVERAGE'] === '1' ? ['./tooling/vitest/trace-coverage.ts'] : []),
    './tooling/vitest/settle-imports.ts',
  ],
  pool: 'threads' as const,
  // Six workers keeps the process-spawning files from thrashing each other on a loaded machine; inside each environment
  // the sequencer still runs the longer files first, from the durations the previous run cached. An admitted heavy run
  // lowers it to a quarter of the cores instead, so two slots leave half the machine for the person using it.
  maxWorkers: 6,
}

/**
 * This run's one stamp for the `notre` bundle the acceptance project builds: `test.env` reaches the workers, while the
 * project's `globalSetup` (the file that builds and later removes that bundle) runs in this, the main, process. Both read
 * `NOTRECODE_ACCEPTANCE_RUN`, so it is set here as well as forwarded.
 */
const acceptanceRun = `${WallClock.currentTimeMillis()}-${WallClock.randomFloat().toString(36).slice(2)}`
process.env['NOTRECODE_ACCEPTANCE_RUN'] = acceptanceRun

// Workers and every program a test starts inherit it: the machine's own password managers and tailnet are out of reach.
process.env['PATH'] = NoVaults.pathFor(process.env)

/** What the projects that start real processes add: one V8 compile cache for every Node child (`tooling/vitest/compile-cache.ts`). */
const processSetup = { setupFiles: [...shared.setupFiles, './tooling/vitest/compile-cache.ts'] }

const redFirst = RedFirst.named(process.env['LAND_RED_FIRST'])

/**
 * Every run of this config also writes host pressure beside each failure (tooling/vitest/load-reporter.ts): one JSON line
 * on stderr per red case with the 1 m load average over the CPUs this process may use, so a case that fails only under
 * load leaves evidence instead of a green-looking rerun. Nothing is sampled while tests pass.
 *
 * Two ways out, both deliberate. `NOTRECODE_TEST_LOAD_REPORT=0` appends no reporter. An explicit `--reporter` on the
 * command line replaces this list, so `pnpm exec vitest run --reporter=dot` records nothing; to keep the evidence, add it
 * by path as well (`--reporter=default --reporter=./tooling/vitest/load-reporter.ts`). A project with its own reporter
 * list gets no evidence unless it appends this one too, and an environment without `/proc` (macOS, CI containers without
 * it) records `unavailable` rather than an invented zero.
 */
const failureLoadReport = process.env['NOTRECODE_TEST_LOAD_REPORT'] === '0' ? [] : [new FailureLoadReporter()]

await FullRunGuard.assertAllowed({ argv: process.argv, ci: Boolean(process.env['CI']), cwd: process.cwd() })

/**
 * The heavy work this machine hosts is queued before it starts (orchestrator's decision, 2026-12-22; the owner may veto):
 * a `system` or `acceptance` run
 * starts hundreds of servers, browsers and daemons, and on a laptop the owner is using, two at a time is already all the
 * machine has to give. The gate is here, and not in the test files, because a project has no other place every entry
 * point passes through: `node --run test:system`, `pnpm exec vitest run --project acceptance <file>` and a test run from
 * another checkout all load this file before a single test starts, so the wait is never inside a test's own clock.
 *
 * A run of one or two unit files, or a `vitest related` run, is light and never waits. Nothing running is ever stopped,
 * and a queued run ends with the one line and code 75 rather than a failure, so the same command run again keeps the
 * place it already had.
 */
const heavyRun = HeavyQueue.isHeavyVitestRun(process.argv)

// A top-level await, so the config stays the object literal `defineConfig` (and every tool reading it) expects.
const admission = heavyRun
  ? await HeavyQueue.admitOrExit({
      command: `vitest:${process.argv.slice(2).join(' ')}`,
      workspace: process.cwd(),
      fleet: HeavyQueue.fleetOf(process.argv),
      sharded: process.argv.includes('--shard') || process.argv.some(argument => argument.startsWith('--shard=')),
    })
  : undefined
// A quarter of the cores per slot (two slots), for a run this machine admitted itself: a CI job, a landing gate or a
// fleet worker skipped the queue, so capping it would slow every gate for a machine it never queued on.
const workers = {
  maxWorkers: HeavyQueue.workersFor({
    admission,
    cores: admission === 'Admitted' ? await HeavyQueue.coresNow() : 0,
    fallback: shared.maxWorkers,
  }),
}

/** Each project needs it: an inline project does not take the plugins of the root config. */
const plugins = [CacheKey.plugin()]

export default defineConfig({
  // Vitest's results cache and the per-test-file record `tooling/test-select` answers from live here. Inside
  // `node_modules`, the cache belongs to the workspace that recorded it (a `jj workspace` has its own), and `git clean`
  // can never commit one.
  cacheDir: 'node_modules/.vitest',
  test: {
    /**
     * Vitest's own runtime map: the modules every test file loaded, written to `cacheDir` and read back by
     * `--changed`/`--sinceLastRun`. It is what `tooling/test-select` selects from, so any run of a project refreshes it.
     * Vitest reads this option from the global test config and applies it to every project, so it cannot be scoped to
     * `unit`; the selector only ever reads `projects.unit` (a `system` file spawns processes, and no record can see
     * what a child loaded, so a `system` file is never selected).
     */
    experimental: { recordDependencies: true },
    // The default reporter stays the reporter; the load one only adds stderr lines when something fails.
    reporters: ['default', ...failureLoadReport],
    // A configured sequencer overrides `--sequence.shuffle` (all its forms), so a run that asks for a shuffle keeps
    // Vitest's random sequencer; otherwise files run grouped by environment, red-first files first.
    ...(ByEnvironment.shuffleRequested(process.argv) ? {} : { sequence: { sequencer: ByEnvironment.sequencer(redFirst) } }),
    projects: [
      {
        plugins,
        test: {
          ...shared,
          ...workers,
          name: 'unit',
          // Only here: `node --run test:boot` records unit files, so a system proof boots what the product boots.
          setupFiles: [...shared.setupFiles, './tooling/vitest/test-boot.ts'],
          globalSetup: [leakTeardown, './apps/web/test/production-build-global.ts'],
          include: [
            'packages/*/test/**/*.test.ts',
            'plugins/*/test/**/*.test.ts',
            'apps/*/test/**/*.test.ts',
            'deploy/test/**/*.test.ts',
            'poc/*/test/**/*.test.ts',
            'docs/test/**/*.test.ts',
            'docs/guide/*/test/**/*.test.ts',
            'tooling/*/test/**/*.test.ts',
            'verification/test/**/*.test.ts',
          ],
          // A test directory that is its own package links its parent under node_modules: never collect through it.
          // A quarantined file (tooling/quarantine/quarantine.json) is the `quarantine` project's job: it runs and
          // reports, it never gates a landing.
          exclude: ['**/node_modules/**', 'verification/acceptance/**', ...system, '**/*.system.test.ts', ...quarantinedFiles],
        },
      },
      {
        plugins,
        test: {
          ...shared,
          ...workers,
          ...processSetup,
          name: 'system',
          hookTimeout: processHookTimeout,
          // The served web proofs share one `notre` bundle per run (`apps/web/test/served-app.ts`): this gives it a home.
          globalSetup: [leakTeardown, './apps/web/test/served-bundle-global.ts', './tooling/vitest/compile-cache-global.ts'],
          include: [
            ...system,
            'packages/*/test/**/*.system.test.ts',
            'plugins/*/test/**/*.system.test.ts',
            'apps/*/test/**/*.system.test.ts',
            'deploy/test/**/*.system.test.ts',
            'poc/*/test/**/*.system.test.ts',
            'docs/test/**/*.system.test.ts',
            'tooling/*/test/**/*.system.test.ts',
            'verification/test/**/*.system.test.ts',
            // Only the scripted dry run of the benchmark suite; a real model run is `pnpm run eval`.
            'verification/evals/test/**/*.system.test.ts',
          ],
          // The same list the `unit` project excludes, so a quarantined test leaves the gate whichever project collects it.
          exclude: ['**/node_modules/**', ...quarantinedFiles],
        },
      },
      // The quarantined files (`tooling/quarantine/quarantine.json`): CI's `quarantine` job runs them and is allowed to
      // fail, so a test that flakes reports instead of blocking a landing. `node --run test:quarantine` is the same list
      // on a laptop while the owner fixes one; an entry older than 14 days fails the unit suite, not this project.
      // A system test lands here too: it runs with this run's served-bundle home and the leak teardown, like the
      // `system` project, because that is the harness the case needs.
      {
        plugins,
        test: {
          ...shared,
          ...workers,
          ...processSetup,
          name: 'quarantine',
          hookTimeout: processHookTimeout,
          globalSetup: [leakTeardown, './apps/web/test/served-bundle-global.ts', './tooling/vitest/compile-cache-global.ts'],
          include: [...quarantinedFiles],
        },
      },
      // End-to-end milestone proofs over built bundles and real processes: `pnpm run test:acceptance`.
      {
        plugins,
        test: {
          ...shared,
          ...workers,
          name: 'acceptance',
          include: ['verification/acceptance/test/**/*.test.ts'],
          // One `notre` bundle for the whole run, keyed by this variable: twelve files used to build their own copy, each
          // queued on the web UI's build lock.
          env: { NOTRECODE_ACCEPTANCE_RUN: acceptanceRun },
          globalSetup: ['verification/acceptance/support/bundle-teardown.ts'],
        },
      },
    ],
  },
})
