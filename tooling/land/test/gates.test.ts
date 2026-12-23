import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { FanInGraph } from '../../fan-in/graph.ts'
import { generated } from '../../regen/generated.ts'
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

/** A git repository in a scratch folder that tracks these files: a land counts the system files git tracks. */
const checkout = Effect.fnUntraced(function* (files: ReadonlyArray<string>) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const root = yield* fs.makeTempDirectoryScoped()
  const git = (args: ReadonlyArray<string>) =>
    Effect.map(spawner.exitCode(ChildProcess.make('git', args, { cwd: root, stdin: 'ignore' })), code => assert.strictEqual(Number(code), 0))
  yield* git(['init', '-q'])
  yield* Effect.forEach(files, file =>
    Effect.andThen(fs.makeDirectory(path.dirname(path.join(root, file)), { recursive: true }), fs.writeFileString(path.join(root, file), '')),
  )
  yield* git(['add', '--all'])

  return root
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

  it.effect('names the tooling folders the generators import for the regen gate, no more and no fewer', () =>
    Effect.gen(function* () {
      const path = yield* Path.Path
      const root = path.resolve(import.meta.dirname, '../../..')
      const scripts = generated
        .flatMap(entry => [...entry.regenerate('scratch'), ...(entry.verify?.('scratch') ?? [])])
        .filter(argument => argument.endsWith('.ts') && !argument.startsWith('scratch/'))
      const entries = [...new Set(['tooling/regen/main.ts', ...scripts])]
      const loaded = yield* FanInGraph.closure({ root, entries })
      assert.includeMembers([...loaded], entries, 'a generator script the tree does not have')
      const imported = new Set(loaded.flatMap(file => /^tooling\/[^/]+(?=\/)/u.exec(file) ?? []))
      const regen = Gates.gateList({ regen: true, budgetRange: { base: 'a'.repeat(40), tip: 'b'.repeat(40) } }).find(gate => gate.name === 'regen')
      const listed = regen?.paths?.filter(path => path.startsWith('tooling/')) ?? []
      assert.deepStrictEqual(listed.toSorted(), [...imported].toSorted(), 'fix `regeneratedFrom` in tooling/land/gates.ts')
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
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      // A repository of its own, so the count is exact. Git still tracks the deleted file, as in a stack that removes one.
      const system = ['typed', 'changed', 'gone', 'other'].map(name => `a/test/${name}.system.test.ts`)
      const cwd = yield* checkout([...system, 'a/gates.ts'])
      yield* fs.remove(path.join(cwd, 'a/test/gone.system.test.ts'))
      const plan = yield* Gates.heavyPlanFor({
        cwd,
        files: ['./a/test/typed.system.test.ts'],
        changedFiles: ['a/test/gone.system.test.ts', 'a/test/changed.system.test.ts', 'a/gates.ts'],
        acceptFlaky: false,
        selection: planSelection({ localHeavy: false, workersConfigured: true }),
        budgetRange: { base: 'a'.repeat(40), tip: 'b'.repeat(40) },
        regen: false,
      })
      assert.deepStrictEqual(plan.gates[0]?.command.slice(4), ['system', 'a/test/changed.system.test.ts', 'a/test/typed.system.test.ts'])
      assert.include(plan.note, '(1 system file(s) are left to the system run on main)')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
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
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        // Two files and no config: the whole project's config is most of a start, and the report is the same.
        const root = yield* Effect.flatMap(fs.makeTempDirectoryScoped(), fs.realPath)
        yield* fs.writeFileString(path.join(root, 'green.test.js'), "test('holds', () => { expect(1).toBe(1) })\n")
        yield* fs.writeFileString(path.join(root, 'red.test.js'), "test('breaks', () => { expect(1).toBe(2) })\n")
        const run = (files: ReadonlyArray<string>) =>
          Gates.runVitest({
            cwd: path.resolve(import.meta.dirname, '../../..'),
            label: 'fixture files',
            args: ['run', ...files, '--root', root, '--globals'],
            timeout: '120 seconds',
          })
        const [green, both] = yield* Effect.all([run(['green.test.js']), run([])], { concurrency: 2 })
        assert.deepStrictEqual(green.failedFiles, [])
        assert.strictEqual(green.report.numTotalTests, 1)
        assert.strictEqual(green.report.success, true)
        assert.deepStrictEqual(both.failedFiles, [path.join(root, 'red.test.js')])
        assert.strictEqual(both.report.numTotalTests, 2)
        assert.strictEqual(both.report.success, false)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    120_000,
  )
})
