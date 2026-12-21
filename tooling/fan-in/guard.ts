import { type FanInCounts, FanInGraph, type ImportGraph } from './graph.ts'

/**
 * G15: no module becomes a hub most unit test files load. Every module above `hubShare` of the unit suite is frozen with
 * its fan-in; a frozen module may not grow, and a module off the list may not cross the threshold.
 *
 * Fan-in is compared as a share of the suite, so adding test files at today's mix moves nothing, while a new edge from a
 * widely loaded module (the way a hub is born) moves its target by tens of points at once.
 *
 * The line has a band. A module off the list boards only above `hubShare + hysteresisShare` (39 %), and a frozen hub drops
 * only under `hubShare - hysteresisShare` (35 %): a module resting on the line keeps its row instead of being deleted and
 * re-boarded by the next test file, which is what flapped two modules on 2026-12-14 (plans/09-decisions.md).
 */

/**
 * The threshold, as a share of the unit test files. Measured 2026-12-13 (2,308 unit files, 3,126 loaded modules): the
 * builtin loader table (`packages/runtime/src/builtins.ts`, 580 files) puts every builtin plugin module on a plateau at
 * 25 % (810 modules within 575–600), and the plugin-wide clusters above it reach 26–36 %. The first sparse band is
 * 850–925 (two to eleven modules per 25), so 37 % sits there: a builtin plugin module has twelve points of headroom, and
 * what crosses is a module that joined the kernel-level reach.
 */
const hubShare = 0.37

/** How far a frozen module may drift before it counts as grown or shrunk: two points of the suite, about 46 files today. */
const driftShare = 0.02

/**
 * The band around the line: a module boards above 39 % and a frozen hub drops under 35 %, so a module that touches the
 * line (usage.ts at 36.9 % on 2026-12-14) keeps its cap until it really leaves the hub band.
 */
const hysteresisShare = 0.02

/** The meta keys the frozen list carries beside the modules: the suite size it was frozen at, and the total budget. */
const suiteKey = '(unit test files)'
const meanKey = '(mean modules per unit test file)'

/** How far the total budget may rise before it fails: 2 % of the frozen mean. */
const meanDrift = 0.02

/**
 * Modules every unit file loads by construction, not by an import a change could add or remove. Nothing else is
 * excluded: a test kit that most files load is a hub like any other.
 */
const excluded: ReadonlyMap<string, string> = new Map([
  ['tooling/vitest/reset-url.ts', '`vitest.config.ts` lists it in `setupFiles`: Vitest loads it before every unit file, and it imports only `@effect/vitest`'],
])

/** One frozen list: module path or meta key → number. */
type FrozenFanIn = ReadonlyMap<string, number>

interface FanInVerdict {
  /**
   * What `--write` freezes: every frozen module still above the threshold at the lower of its frozen and found value, a
   * moved one under its new path. A new hub and a grown cap are never written, so `--write` cannot turn the guard green.
   */
  readonly found: ReadonlyMap<string, number>
  readonly grown: ReadonlyArray<string>
  readonly stale: ReadonlyArray<string>
  readonly grownKeys: ReadonlySet<string>
  readonly staleKeys: ReadonlySet<string>
}

const percent = (value: number) => `${(value * 100).toFixed(1)} %`

/** The guard's verdict on one graph against one frozen list. Pure, so a fixture graph proves every branch. */
const judgeFanIn = (options: { readonly graph: ImportGraph; readonly frozen: FrozenFanIn; readonly counts?: FanInCounts }): FanInVerdict => {
  const counts = options.counts ?? FanInGraph.count(options.graph)
  const tests = counts.tests
  const frozenTests = options.frozen.get(suiteKey) ?? tests
  /** Above this share a module off the list is a new hub: the line plus the band. */
  const boarding = Math.ceil((hubShare + hysteresisShare) * tests)
  /** Under this share a frozen hub leaves the list: the line minus the band. */
  const dropping = (hubShare - hysteresisShare) * tests
  const drift = Math.ceil(driftShare * tests)
  const testFiles = new Set(options.graph.tests.map(at => options.graph.modules[at]))
  /** A frozen count in today's suite: the same share of a suite that grew or shrank. */
  const scaled = (value: number) => (frozenTests === 0 ? value : Math.round((value * tests) / frozenTests))
  /** A today count back at the frozen suite size, which `--write` keeps so adding tests never rewrites the denominator. */
  const atFrozenSuite = (value: number) => (frozenTests === 0 ? value : Math.round((value * frozenTests) / tests))
  /**
   * The witness: a chain from a unit file through the module's most widely loaded importer, the edge that gives it its
   * reach (a shortest chain would usually be one test that imports it directly).
   */
  const chain = (module: string) => {
    const target = options.graph.index.get(module) ?? -1
    const importers = options.graph.modules.filter((_, at) => options.graph.imports[at]?.includes(target) === true)
    const widest = importers.toSorted((left, right) => (counts.byModule.get(right) ?? 0) - (counts.byModule.get(left) ?? 0))[0]
    if (widest === undefined || testFiles.has(widest)) return FanInGraph.chainTo({ graph: options.graph, module }).join(' → ')
    return [...FanInGraph.chainTo({ graph: options.graph, module: widest }), module].join(' → ')
  }

  /** `packages/kernel/src/hash.ts` → `packages/kernel`: a move keeps its cap only inside one workspace package. */
  const packageOf = (module: string) => module.split('/').slice(0, 2).join('/')
  const isFrozenModule = (key: string) => key !== suiteKey && key !== meanKey
  /** Frozen modules whose file is gone: each may hand its cap to one new path of its package (a move, never a copy). */
  const vanished = [...options.frozen.keys()].filter(key => isFrozenModule(key) && !options.graph.index.has(key))
  const moves = new Map<string, string>()
  for (const [module, count] of counts.byModule) {
    if (options.frozen.has(module) || count <= boarding || excluded.has(module) || testFiles.has(module)) continue
    const from = vanished.find(key => !moves.has(key) && packageOf(key) === packageOf(module) && count <= scaled(options.frozen.get(key) ?? 0) + drift)
    if (from !== undefined) moves.set(from, module)
  }
  const movedTo = new Map([...moves].map(([from, to]) => [to, from] as const))

  const grown: Array<string> = []
  const stale: Array<string> = []
  const grownKeys = new Set<string>()
  const staleKeys = new Set<string>()
  const found = new Map<string, number>()
  const candidates = new Set([...counts.byModule.keys(), ...options.frozen.keys()])
  for (const module of [...candidates].toSorted()) {
    if (!isFrozenModule(module) || excluded.has(module) || testFiles.has(module) || moves.has(module)) continue
    const count = counts.byModule.get(module) ?? 0
    const movedFrom = movedTo.get(module)
    const before = options.frozen.get(movedFrom ?? module)
    const label = (limit: number) =>
      `${module}: ${count} of ${tests} unit files (${percent(count / Math.max(tests, 1))}), limit ${limit} — via ${chain(module)}`
    if (before === undefined) {
      if (count <= boarding) continue
      grown.push(label(boarding))
      grownKeys.add(module)
      // Only a first freeze (no list yet) takes today's hubs; after it, accepting a new hub is a reviewed edit of the list.
      if (options.frozen.size === 0) found.set(module, count)
      continue
    }
    const allowed = scaled(before)
    if (movedFrom !== undefined) {
      stale.push(`${movedFrom}: moved to ${module}, ${count} of ${tests} unit files: --write carries its cap`)
      staleKeys.add(movedFrom)
      staleKeys.add(module)
      found.set(module, atFrozenSuite(Math.min(count, allowed)))
      continue
    }
    if (count > allowed + drift) {
      grown.push(label(allowed + drift))
      grownKeys.add(module)
      found.set(module, before)
      continue
    }
    const shrunk = count < allowed - drift || count < dropping
    if (shrunk) {
      stale.push(`${module}: ${count} of ${tests} unit files, frozen ${before} of ${frozenTests}`)
      staleKeys.add(module)
    }
    if (count >= dropping) found.set(module, shrunk ? atFrozenSuite(count) : Math.min(count, allowed))
  }

  const mean = Math.round(counts.meanClosure * 10) / 10
  const frozenMean = options.frozen.get(meanKey)
  if (frozenMean !== undefined && mean > frozenMean * (1 + meanDrift)) {
    grown.push(`${meanKey}: ${mean}, frozen ${frozenMean} (+${percent(meanDrift)} allowed): the suite as a whole loads more per file`)
    grownKeys.add(meanKey)
  }
  found.set(meanKey, frozenMean === undefined ? mean : Math.min(mean, frozenMean))
  found.set(suiteKey, tests)

  return { found, grown, stale, grownKeys, staleKeys }
}

/** G15's threshold, drift, meta keys and judge. */
export class FanInGuard {
  static readonly hubShare = hubShare
  static readonly suiteKey = suiteKey
  static readonly meanKey = meanKey
  static readonly excluded = excluded
  static readonly judge = judgeFanIn
}
