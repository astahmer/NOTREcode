import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { parseRequest } from '../../test-remote/route.ts'
import { Gates, testReportSchema } from '../gates.ts'
import { planSelection } from '../selection.ts'

/**
 * Gate parsing reads vitest's own JSON report. The two fixtures are real captured reports: `report-passing.json` from
 * `tooling/obvious/test/hints.test.ts` and `report-failing.json` from a throwaway file whose second test threw (one
 * failure with its message). Parsing is proven here; the reporter invocation itself is proven by the live test below.
 */
const fixtures = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path

  const read = (name: string) =>
    Effect.flatMap(fs.readFileString(path.join(import.meta.dirname, 'fixtures', name)), text =>
      Schema.decodeUnknownEffect(Schema.fromJsonString(testReportSchema))(text),
    )
  return { passing: yield* read('report-passing.json'), failing: yield* read('report-failing.json') }
})

describe('gates', () => {
  it.effect('reads a passing report as no failing file', () =>
    Effect.gen(function* () {
      const reports = yield* fixtures
      assert.deepStrictEqual(Gates.failingFilesOf(reports.passing), [])
      assert.strictEqual(reports.passing.success, true)
      assert.match(Gates.describeReport(reports.passing), /^\d+\/\d+ tests passed$/u)
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('reads a failing report as its failing file, never as success', () =>
    Effect.gen(function* () {
      const reports = yield* fixtures
      const failed = Gates.failingFilesOf(reports.failing)
      assert.strictEqual(failed.length, 1)
      assert.match(failed[0] ?? '', /failing\.test\.ts$/u)
      assert.strictEqual(reports.failing.success, false)
      assert.isAbove(reports.failing.numFailedTests, 0)
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('reuses the gate results a moved base does not invalidate', () =>
    Effect.sync(() => {
      const declared = Gates.gateList({ regen: true, budgetRange: { base: 'a'.repeat(40), tip: 'b'.repeat(40) } })
      const previous = declared.map(gate => ({ name: gate.name, ok: true, millis: 1_000, detail: '' }))
      assert.strictEqual(declared.length, 8)
      // A move that only touched docs invalidates the one gate that reads docs, and nothing else.
      const docs = Gates.reusable({ previous, movedPaths: ['docs/architecture/decision.md'], declared })
      assert.deepStrictEqual(docs.rerun, ['regen'])
      assert.deepStrictEqual(
        docs.kept.map(outcome => outcome.name),
        ['budget-ratchet', 'typecheck', 'lint', 'fmt', 'map', 'features', 'obvious'],
      )
      // The feature map is an input of both registry gates, so a move that only touches it earns both again.
      const featureMap = Gates.reusable({
        previous,
        movedPaths: ['.agents/skills/verify-notrecode/references/feature-map.md'],
        declared,
      })
      assert.deepStrictEqual(featureMap.rerun, ['map', 'features'])
      assert.deepStrictEqual(
        featureMap.kept.map(outcome => outcome.name),
        ['budget-ratchet', 'typecheck', 'lint', 'fmt', 'regen', 'obvious'],
      )
      // `features:check` also reads VISION.md and the catalog front matter; no other gate reads either.
      const vision = Gates.reusable({ previous, movedPaths: ['VISION.md'], declared })
      assert.deepStrictEqual(vision.rerun, ['features'])
      const catalog = Gates.reusable({ previous, movedPaths: ['docs/catalog/agent-loop.md'], declared })
      assert.deepStrictEqual(catalog.rerun, ['regen', 'features'])
      // The map's neighbours are not its inputs: another reference file invalidates nothing, so the fix is the one file
      // the gates read, never the whole `.agents` tree.
      const neighbour = Gates.reusable({
        previous,
        movedPaths: ['.agents/skills/verify-notrecode/references/workflow.md'],
        declared,
      })
      assert.deepStrictEqual(neighbour.rerun, [])
      // A move through a code tree invalidates every gate that reads it; the ratchet's six budget files are untouched.
      const code = Gates.reusable({ previous, movedPaths: ['packages/transport/src/no-node.ts'], declared })
      assert.deepStrictEqual(code.rerun, ['typecheck', 'lint', 'fmt', 'regen', 'map', 'features', 'obvious'])
      assert.deepStrictEqual(
        code.kept.map(outcome => outcome.name),
        ['budget-ratchet'],
      )
      // Reuse is only ever of a result that exists: a gate with no recorded outcome runs again.
      const missing = Gates.reusable({ previous: previous.filter(outcome => outcome.name !== 'fmt'), movedPaths: ['docs/architecture/decision.md'], declared })
      assert.include(missing.rerun, 'fmt')
      assert.notInclude(
        missing.kept.map(outcome => outcome.name),
        'fmt',
      )
    }),
  )

  it.effect('matches gate paths on whole segments and reruns a gate that declares none', () =>
    Effect.sync(() => {
      const declared = Gates.gateList({ regen: true, budgetRange: { base: 'a'.repeat(40), tip: 'b'.repeat(40) } })
      // `packages` covers `packages/src/a.ts`, never `packages-other/a.ts`: no globs, and no accidental prefix hits.
      assert.deepStrictEqual(Gates.selectGates({ changedPaths: ['packages-other/x.ts'], declared }).invalidated, [])
      assert.deepStrictEqual(
        Gates.selectGates({ changedPaths: ['packages/transport/src/x.ts'], declared }).invalidated.map(gate => gate.name),
        ['typecheck', 'lint', 'fmt', 'regen', 'map', 'features', 'obvious'],
      )
      // A gate that declares no paths reads the whole tree, so any move invalidates it.
      const wholeTree = { name: 'whole-tree', command: ['true'], timeout: '1 second', hint: 'nothing to fix' } as const
      assert.deepStrictEqual(
        Gates.selectGates({ changedPaths: ['docs/notes.md'], declared: [wholeTree] }).invalidated.map(gate => gate.name),
        ['whole-tree'],
      )
    }),
  )

  it.effect('plans the affected gate from the checks selector, deduplicated against the batch', () =>
    Effect.sync(() => {
      const base = 'a'.repeat(40)
      const files = ['src/a.test.ts', 'src/b.test.ts', 'src/c.test.ts']
      const recorded = { _tag: 'Selected' as const, files, recorded: files.length, unrecorded: [] }
      // The batch already runs `b`, by that exact path: the affected gate adds the other two and says who answered.
      const selected = Gates.affectedPlan({ selection: recorded, alreadyRunning: ['src/b.test.ts'], base })
      assert.strictEqual(selected.kind, 'selected')
      assert.deepStrictEqual(selected.kind === 'selected' ? selected.files : [], ['src/a.test.ts', 'src/c.test.ts'])
      assert.match(selected.why, /checks\.select/u)
      assert.include(selected.why, base.slice(0, 12))
      // A near-duplicate is not a duplicate: the batch names what the lead typed, the selector a checkout-relative path.
      assert.strictEqual(
        Gates.affectedPlan({ selection: { ...recorded, files: ['./src/b.test.ts'] }, alreadyRunning: ['src/b.test.ts'], base }).kind,
        'selected',
      )
      // Nothing left to add is an explicit skip, never an unfiltered run.
      const none = Gates.affectedPlan({ selection: { ...recorded, files: ['src/b.test.ts'] }, alreadyRunning: ['src/b.test.ts'], base })
      assert.strictEqual(none.kind, 'none')
      assert.match(none.why, /no unit file this batch does not already run/u)
      // A refusal no record can carry runs every unit file and names the reason and the paths that decided it.
      const full = Gates.affectedPlan({ selection: { _tag: 'Full', reason: 'toolchain', paths: ['vitest.config.ts'] }, alreadyRunning: [], base })
      assert.strictEqual(full.kind, 'full')
      assert.match(full.why, /every unit file.*full run \(toolchain\): vitest\.config\.ts/u)
    }),
  )

  it.effect('sends the workers the system files the stack changes, in a request they accept, and counts the rest', () =>
    Effect.sync(() => {
      const known = ['a/test/x.system.test.ts', 'a/test/y.system.test.ts', 'a/test/z.system.test.ts', 'a/test/x.test.ts']
      const plan = Gates.heavyPlan({ heavy: 'remote', files: ['a/test/y.system.test.ts', 'a/test/x.test.ts', 'a/test/y.system.test.ts'], known })
      const command = plan.gates[0]?.command ?? []
      assert.deepStrictEqual(command.slice(0, 4), ['node', '--run', 'test:remote', '--'])
      const request = parseRequest(command.slice(4))
      assert.strictEqual(request._tag, 'Request')
      assert.deepStrictEqual(request._tag === 'Request' ? [request.project, request.files] : [], ['system', ['a/test/y.system.test.ts']])
      assert.include(plan.note, '1 run; files that only depend on the change run after the push (2 system file(s) are left to the system run on main)')
      // Nothing selected is no gate and one line that says so, never a request the workers refuse.
      const none = Gates.heavyPlan({ heavy: 'remote', files: ['a/test/x.test.ts'], known })
      assert.deepStrictEqual(none.gates, [])
      assert.include(none.note, 'no remote-system gate')
      assert.include(none.note, '0; files that only depend on the change run after the push (3 system file(s) are left')
      assert.deepStrictEqual(Gates.heavyPlan({ heavy: 'ci', files: known, known }), { gates: [], note: '' })
    }),
  )

  it.effect('reads the stack in its checkout: a deleted system file is not sent, a typed one is', () =>
    Effect.gen(function* () {
      const path = yield* Path.Path
      const plan = yield* Gates.heavyPlanFor({
        cwd: path.resolve(import.meta.dirname, '../../..'),
        files: ['./tooling/land/test/land.system.test.ts'],
        changedFiles: ['tooling/land/test/gone.system.test.ts', 'tooling/land/test/land-select.system.test.ts', 'tooling/land/gates.ts'],
        acceptFlaky: false,
        selection: planSelection({ localHeavy: false, workersConfigured: true }),
        budgetRange: { base: 'a'.repeat(40), tip: 'b'.repeat(40) },
        regen: false,
      })
      assert.deepStrictEqual(plan.gates[0]?.command.slice(4), [
        'system',
        'tooling/land/test/land-select.system.test.ts',
        'tooling/land/test/land.system.test.ts',
      ])
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('calls a file that passes alone FLAKY_UNDER_LOAD and keeps one that still fails red', () =>
    Effect.gen(function* () {
      const classified = yield* Gates.classifyReruns({
        failedFiles: ['a.test.ts', 'b.test.ts'],
        rerun: file => Effect.succeed(file === 'a.test.ts' ? [] : ['b.test.ts: suite fails\nAssertionError: still red']),
      })
      assert.deepStrictEqual(classified.flaky, ['a.test.ts'])
      assert.deepStrictEqual(classified.stillFailing, ['b.test.ts: suite fails\nAssertionError: still red'])
    }),
  )

  it.live(
    'runs vitest for real and parses its report',
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path
        const cwd = path.resolve(import.meta.dirname, '../../..')
        const run = yield* Gates.runVitest({
          cwd,
          label: 'fixture file',
          args: ['run', 'tooling/obvious/test/hints.test.ts', '--project', 'unit', '--project', 'system'],
          timeout: '120 seconds',
        })
        assert.deepStrictEqual(run.failedFiles, [])
        assert.isAbove(run.report.numTotalTests, 0)
        assert.strictEqual(run.report.success, true)
      }).pipe(Effect.provide(NodeServices.layer)),
    120_000,
  )
})
