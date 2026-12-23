import { Array, Effect } from 'effect'
import type { Selection } from './contracts.ts'
import { treeGuardsIn } from './tree-guards.ts'

/**
 * A landing's unit run under a time budget (owner, 2026-12-08: "a landing (a batch of 4) must take 3–6 minutes at most;
 * we don't need to run all these tests every time"). The record says what a test file loaded, not what it checks: a test
 * that boots the runtime loads every built-in plugin, so 863 modules each reach 500 or more unit files and a line over
 * five packages selects 700–2,000 of them (tooling/land-queue/README.md). The gate runs what is closest to
 * the change until the budget is spent; the rest is `deferred` to the whole unit project main-check runs after every push.
 *
 * Order, each tier shortest first:
 * 1. test files the change touched, and files no record knows (Vitest runs a file without a record);
 * 2. the tree guards, which read the tree and so are near every change;
 * 3. test files an earlier gate refused a line for (`redBefore`);
 * 4. test files of a workspace package the change touched (`plugins/x`, `apps/y`);
 * 5. test files whose own source imports a changed module by name;
 * 6. the rest.
 *
 * Tiers 1 and 2 always run. A file whose recorded time is over `maxFileSeconds` never runs in a gate whatever its tier:
 * it is deferred and named in `slow`, so the slowest file in a gate is the cap, not a 296 s site build.
 *
 * Each file costs its recorded time plus `fileOverheadSeconds`: Vitest's recorded `duration` leaves out the file's
 * import, transform and setup, which were 52 % of the lander's worker time (2026-12-08, m1 shard: 855 files, 124.76 s,
 * tests 48 %). Without it the shortest-first fill packs the budget with tiny files: the first budgeted gate ran 1,862
 * files for 1,095 recorded s and its tests step still took 405 s, against 503–643 s for the whole 2,080 files.
 */

/** A recorded time in seconds per test file (main-check's `results.json`), and the time assumed for a file it lacks. */
interface Durations {
  readonly seconds: ReadonlyMap<string, number>
  readonly unknownSeconds: number
}

interface BudgetInput {
  readonly selection: Extract<Selection, { _tag: 'Selected' }>
  /** The paths the change touched, relative to the checkout. */
  readonly changed: ReadonlyArray<string>
  readonly durations: Durations
  /** Test files that were a new red in an earlier gate: they come before the rest of the selection. */
  readonly redBefore?: ReadonlySet<string> | undefined
  /** The seconds tiers 3–6 may spend: recorded time plus `fileOverheadSeconds` per file. */
  readonly budgetSeconds: number
  /**
   * A wall-time bound over these hosts instead (owner, 2026-12-13: a gate's tests take at most 10 minutes): the whole
   * run, every tier, is split over the hosts by duration, and what the wall cannot hold is deferred. `budgetSeconds` then
   * caps tiers 3–6 on top of it.
   */
  readonly wall?: { readonly seconds: number; readonly hosts: ReadonlyArray<TestHost> } | undefined
  readonly maxFileSeconds: number
  /** What one more file costs beyond its recorded time (import, transform, setup). */
  readonly fileOverheadSeconds: number
  /**
   * Leaves tier 6 out however much budget is left (default: it fills the budget). For a run an agent waits for: when the
   * record cannot answer, that tier is the whole project, and nothing connects it to the change.
   */
  readonly deferOthers?: boolean | undefined
  /** A test file's source, by path relative to the checkout (`''` when unreadable). */
  readonly text: (file: string) => Effect.Effect<string>
}

/**
 * One test host as the shard plan reads it (`<name> <target> <port> <cores> <max-workers> <speed>` in the lander's shard
 * hosts file): its workers and its speed per worker, in recorded (reference host) seconds per wall second.
 */
interface TestHost {
  readonly name: string
  readonly workers: number
  readonly speed: number
}

/**
 * What share of `workers × speed` a host delivers in a gate: measured 2026-12-07, the whole project (4 745 recorded s) ran
 * sharded over the three fleet hosts (38.8 nominal) in 215 s, 25.6 per second, and the lander alone (19.2 nominal) at 12.7.
 */
const hostEfficiency = 2 / 3

/** Shipping the tree, installing and starting Vitest before the first file runs (the same 2026-12-07 sharded gate). */
const startupSeconds = 40

/** The shard hosts file: one host per line, `#` comments; a line that does not read is skipped, never guessed. */
const parseHosts = (text: string): ReadonlyArray<TestHost> =>
  text
    .split('\n')
    .map(line => line.trim())
    .filter(line => line !== '' && !line.startsWith('#'))
    .flatMap(line => {
      const [name = '', , , , workers = '', speed = ''] = line.split(/\s+/u)
      const host = { name, workers: Number(workers), speed: Number(speed) }
      return Number.isFinite(host.workers) && Number.isFinite(host.speed) && host.workers > 0 && host.speed > 0 ? [host] : []
    })

/** Recorded seconds the hosts run per wall second together. */
const capacityOf = (hosts: ReadonlyArray<TestHost>) => hosts.reduce((sum, host) => sum + host.workers * host.speed * hostEfficiency, 0)

/**
 * The files split over the hosts by duration, longest first onto the host that would finish it soonest (LPT), and the
 * wall time that predicts: the startup plus the slowest host's share. Every file is on exactly one host.
 */
const planShards = (input: { readonly files: ReadonlyArray<string>; readonly costOf: (file: string) => number; readonly hosts: ReadonlyArray<TestHost> }) => {
  const loads = input.hosts.map(host => ({ name: host.name, workers: host.workers, rate: host.workers * host.speed * hostEfficiency, files: 0, seconds: 0 }))
  for (const file of [...input.files].sort((left, right) => input.costOf(right) - input.costOf(left) || left.localeCompare(right))) {
    const host = loads.reduce((best, each) => ((each.seconds + input.costOf(file)) / each.rate < (best.seconds + input.costOf(file)) / best.rate ? each : best))
    host.files += 1
    host.seconds += input.costOf(file)
  }
  const wall = loads.reduce((slowest, host) => Math.max(slowest, host.seconds / host.rate), 0)
  return {
    wallSeconds: Math.round(startupSeconds + wall),
    hosts: loads.map(host => ({ name: host.name, workers: host.workers, files: host.files, seconds: Math.round(host.seconds) })),
  }
}

/**
 * A refusal as a selection to cut (owner, 2026-12-13: nothing ever selects the whole project): every unit file, each
 * selected because the record could not carry the change, with the reason kept in `bounded`. `budgeted` then runs the
 * touched files and the tree guards first and defers the rest to main-check's run after the push.
 */
const boundedFrom = (input: {
  readonly refused: Extract<Selection, { _tag: 'Full' }>
  readonly universe: ReadonlyArray<string>
}): Extract<Selection, { _tag: 'Selected' }> => ({
  _tag: 'Selected',
  files: [...input.universe].sort(),
  recorded: input.universe.length,
  unrecorded: [],
  why: Object.fromEntries(input.universe.map(file => [file, [`bounded ${input.refused.reason} ${input.refused.paths.slice(0, 3).join(', ')}`.trim()]])),
  bounded: { reason: input.refused.reason, paths: input.refused.paths },
})

/** The workspace package a path belongs to: its first two segments (`plugins/threads`), or the path itself at the root. */
const packageOf = (path: string) => path.split('/').slice(0, 2).join('/')

const moduleStem = (path: string) => {
  const base = path.slice(path.lastIndexOf('/') + 1)
  return /\.(ts|tsx|mts|cts|js|mjs)$/u.test(base) && !base.endsWith('.d.ts') && !base.includes('.test.') ? base.replace(/\.[^.]+$/u, '') : undefined
}

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')

/**
 * `selection` cut to the budget: `files` is what the gate runs, `deferred` what it leaves to main's full run. Nothing is
 * dropped silently: every selected file is in exactly one of the two.
 */
export const budgeted = Effect.fn('test-select budget')(function* (input: BudgetInput) {
  const { selection, durations } = input
  const secondsOf = (file: string) => durations.seconds.get(file) ?? durations.unknownSeconds
  const costOf = (file: string) => secondsOf(file) + input.fileOverheadSeconds
  const shortestFirst = (files: ReadonlyArray<string>) => [...files].sort((left, right) => secondsOf(left) - secondsOf(right) || left.localeCompare(right))
  const changed = new Set(input.changed)
  const packages = new Set(input.changed.map(packageOf))
  const stems = [...new Set(input.changed.flatMap(path => moduleStem(path) ?? []))].filter(stem => stem !== 'index')
  const importsChanged =
    stems.length === 0 ? undefined : new RegExp(`(?:from|import)\\s*\\(?\\s*['"][^'"]*/(?:${stems.map(escaped).join('|')})(?:\\.[a-z]+)?['"]`, 'u')
  const guards = new Set(treeGuardsIn(selection.files))
  const unrecorded = new Set(selection.unrecorded)
  const slow = selection.files.filter(file => (durations.seconds.get(file) ?? 0) > input.maxFileSeconds)
  const candidates = selection.files.filter(file => !slow.includes(file))

  const always = candidates.filter(file => changed.has(file) || unrecorded.has(file) || guards.has(file))
  const rest = candidates.filter(file => !always.includes(file))
  const redBefore = rest.filter(file => input.redBefore?.has(file) === true)
  const near = rest.filter(file => !redBefore.includes(file) && packages.has(packageOf(file)))
  const pending = rest.filter(file => !redBefore.includes(file) && !near.includes(file))
  const importers =
    importsChanged === undefined
      ? []
      : (yield* Effect.forEach(pending, file => Effect.map(input.text(file), text => (importsChanged.test(text) ? [file] : [])), { concurrency: 32 })).flat()
  const others = pending.filter(file => !importers.includes(file))

  // The wall bound in recorded seconds: what the hosts run together after startup, every tier included. The touched
  // files, the unrecorded ones and the guards come first; a wall too short even for them defers the slowest of them too.
  const wallSeconds =
    input.wall === undefined || Array.isReadonlyArrayEmpty(input.wall.hosts)
      ? Infinity
      : Math.max(0, input.wall.seconds - startupSeconds) * capacityOf(input.wall.hosts)
  const run: Array<string> = []
  const deferred = [...slow]
  let total = 0
  for (const file of shortestFirst(always)) {
    if (total + costOf(file) <= wallSeconds) {
      run.push(file)
      total += costOf(file)
    } else deferred.push(file)
  }
  let spent = 0
  if (input.deferOthers === true) deferred.push(...others)
  const fill = [redBefore, near, importers, input.deferOthers === true ? [] : others]
  for (const file of fill.flatMap(shortestFirst)) {
    if (spent + costOf(file) <= input.budgetSeconds && total + costOf(file) <= wallSeconds) {
      run.push(file)
      spent += costOf(file)
      total += costOf(file)
    } else deferred.push(file)
  }
  const runUnrecorded = selection.unrecorded.filter(file => run.includes(file))
  const hosts = input.wall?.hosts ?? []
  const cut: Extract<Selection, { _tag: 'Selected' }> = {
    ...selection,
    files: run.sort(),
    recorded: run.length - runUnrecorded.length,
    unrecorded: runUnrecorded,
  }
  const answer: Extract<Selection, { _tag: 'Selected' }> = Array.isReadonlyArrayNonEmpty(hosts)
    ? { ...cut, estimate: planShards({ files: run, costOf, hosts }) }
    : cut
  if (deferred.length === 0) return answer
  return {
    ...answer,
    deferred: {
      files: deferred.sort(),
      seconds: Math.round(deferred.reduce((sum, file) => sum + secondsOf(file), 0)),
      slow: slow.sort(),
      budgetSeconds: Math.round(Math.min(input.budgetSeconds, wallSeconds)),
    },
  }
})

/** The shard hosts a wall bound reads, and the plan and the bounded answer built from them. */
export class TestShards {
  static readonly startupSeconds = startupSeconds
  static readonly parseHosts = parseHosts
  static readonly planShards = planShards
  static readonly boundedFrom = boundedFrom
}
