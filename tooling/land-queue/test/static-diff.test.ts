import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { type Fingerprint, StaticDiff } from '../static-diff.ts'

/**
 * M3 (refusal-drop, `briefs/static-new-diagnostics.md`): a static step refuses only on a diagnostic the same step does not
 * show on the base. The comparison is keyed by path, rule, normalized message and symbol — never by line or column, which
 * move with every edit above them — and a scan the module cannot read whole is unknown, never a pass.
 *
 * The fixtures marked captured are real gate outputs (`landq/state/gate-logs`, 2026-12-14) and real tool runs; the
 * base/line pairs are cut to the shape those captures carry so each falsifiable case is one small file pair.
 */

const layer = NodeServices.layer
const fixtures = new URL('./fixtures/static-diff/', import.meta.url)

const load = (name: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    return yield* fs.readFileString(path.join(yield* path.fromFileUrl(fixtures), name))
  })

const keys = (rows: ReadonlyArray<Fingerprint>) => rows.map(row => `${row.file}|${row.rule}|${row.message}|${row.symbol}`)

const base = (step: 'lint' | 'typecheck' | 'fmt' | 'regen' | 'map' | 'features', text: string) =>
  StaticDiff.baseFromScan({ scan: StaticDiff.scanOf(step, text) })

describe('M3 static diff', () => {
  it.effect('case 1: a diagnostic whose line and column moved is the same diagnostic, so the step passes', () =>
    Effect.gen(function* () {
      const baseText = yield* load('typecheck-moved-base.txt')
      const lineText = yield* load('typecheck-moved-candidate.txt')
      const decision = StaticDiff.decide({ step: 'typecheck', candidate: StaticDiff.scanOf('typecheck', lineText), base: base('typecheck', baseText) })

      assert.strictEqual(decision.decision, 'pass')
      assert.deepStrictEqual(decision.difference.new, [])
      assert.strictEqual(decision.difference.same, 2, 'both moved findings are the same two findings')
      assert.strictEqual(decision.fallback, 'refuse', "today's behaviour still refuses the red step")
    }).pipe(Effect.provide(layer)),
  )

  it.effect('case 2: a diagnostic the line alone has refuses, and the report names file rule message', () =>
    Effect.gen(function* () {
      const baseText = yield* load('typecheck-new-base.txt')
      const lineText = yield* load('typecheck-new-candidate.txt')
      const decision = StaticDiff.decide({ step: 'typecheck', candidate: StaticDiff.scanOf('typecheck', lineText), base: base('typecheck', baseText) })

      assert.strictEqual(decision.decision, 'refuse')
      assert.deepStrictEqual(decision.difference.new, [
        { file: '<ws>/tooling/land-queue/probe.ts', rule: 'TS2322', message: "Type 'string' is not assignable to type 'number'.", symbol: '' },
      ])
      assert.include(StaticDiff.renderText(decision), "<ws>/tooling/land-queue/probe.ts\tTS2322\tType 'string' is not assignable to type 'number'.")
      assert.strictEqual(decision.difference.same, 1)
    }).pipe(Effect.provide(layer)),
  )

  it.effect('case 3: a diagnostic only the base has passes, and the report lists it as resolved', () =>
    Effect.gen(function* () {
      const baseText = yield* load('typecheck-resolved-base.txt')
      const lineText = yield* load('typecheck-new-base.txt')
      const decision = StaticDiff.decide({ step: 'typecheck', candidate: StaticDiff.scanOf('typecheck', lineText), base: base('typecheck', baseText) })

      assert.strictEqual(decision.decision, 'pass')
      assert.deepStrictEqual(keys(decision.difference.resolved), ["<ws>/tooling/land-queue/probe.ts|TS2322|Type 'string' is not assignable to type 'number'.|"])
      assert.deepStrictEqual(decision.difference.new, [])
    }).pipe(Effect.provide(layer)),
  )

  it.effect('case 4: the same file and rule with a different message refuses, because a new message is a new finding', () =>
    Effect.gen(function* () {
      const baseText = yield* load('typecheck-message-base.txt')
      const lineText = yield* load('typecheck-message-candidate.txt')
      const decision = StaticDiff.decide({ step: 'typecheck', candidate: StaticDiff.scanOf('typecheck', lineText), base: base('typecheck', baseText) })

      assert.strictEqual(decision.decision, 'refuse')
      assert.strictEqual(decision.difference.new.length, 1)
      assert.strictEqual(decision.difference.resolved.length, 1, 'the base message the line fixed is resolved, not silently dropped')
      assert.include(decision.difference.new[0]?.message ?? '', './palette-templates.ts')
    }).pipe(Effect.provide(layer)),
  )

  it.effect('case 5: a base set the record does not hold is unknown, and the decision is today’s behaviour, logged', () =>
    Effect.gen(function* () {
      const lineText = yield* load('typecheck-new-candidate.txt')
      const decision = StaticDiff.decide({
        step: 'typecheck',
        candidate: StaticDiff.scanOf('typecheck', lineText),
        base: StaticDiff.baseFromRecord({ step: 'typecheck', sha: 'e5637780', diagnostics: [] }),
      })

      assert.strictEqual(decision.decision, 'unknown')
      assert.strictEqual(decision.fallback, 'refuse', "today's behaviour refuses the red step")
      assert.include(decision.why, 'no typecheck diagnostic')
      const text = StaticDiff.renderText(decision)
      assert.include(text, 'unknown')
      assert.include(text, 'M3 would be unknown')
      assert.include(text, "falling back to today's behaviour: refuse")
      assert.strictEqual(StaticDiff.renderJson(decision).decision, 'unknown')
    }).pipe(Effect.provide(layer)),
  )

  it.effect('case 6: fmt and regen compare file sets by path, not by message or order', () =>
    Effect.gen(function* () {
      const fmtBase = yield* load('fmt-set-base.txt')
      const fmtLine = yield* load('fmt-set-candidate.txt')
      const fmt = StaticDiff.decide({ step: 'fmt', candidate: StaticDiff.scanOf('fmt', fmtLine), base: base('fmt', fmtBase) })
      assert.strictEqual(fmt.decision, 'pass', 'the same unformatted file with a different timing is the same finding')
      assert.deepStrictEqual(keys(fmt.difference.new), [])

      const regenBase = yield* load('regen-set-base.txt')
      const regenLine = yield* load('regen-set-candidate.txt')
      const regen = StaticDiff.decide({ step: 'regen', candidate: StaticDiff.scanOf('regen', regenLine), base: base('regen', regenBase) })
      assert.strictEqual(regen.decision, 'pass', 'the same stale files in another order are the same two findings')
      assert.strictEqual(regen.difference.same, 2)
      assert.deepStrictEqual(keys(StaticDiff.scanOf('regen', regenLine).fingerprints), [
        '<ws>/apps/cli/src/exposed/builtin-operations.gen.ts|stale|generated file is stale|',
        '<ws>/packages/sdk/src/generated/operations.ts|stale|generated file is stale|',
      ])
    }).pipe(Effect.provide(layer)),
  )

  it.effect('case 7: an absolute path, a space and unicode normalize like the repo-relative form', () =>
    Effect.gen(function* () {
      const absolute = yield* load('typecheck-unicode-absolute.txt')
      const relative = yield* load('typecheck-unicode-relative.txt')
      const fromAbsolute = StaticDiff.fingerprintsOf('typecheck', absolute, { root: '/ws' })
      const fromRelative = StaticDiff.fingerprintsOf('typecheck', relative, { root: '/ws' })

      assert.deepStrictEqual(fromAbsolute, fromRelative)
      assert.strictEqual(fromAbsolute[0]?.file, '<ws>/app s/ünïcode/pröbe file.ts')
      assert.strictEqual(fromAbsolute[0]?.rule, 'TS2307')
    }).pipe(Effect.provide(layer)),
  )

  it.effect('case 8: shuffling either side does not change the decision, and the report sorts by code point', () =>
    Effect.gen(function* () {
      const one = yield* load('typecheck-order-one.txt')
      const two = yield* load('typecheck-order-two.txt')
      const first = StaticDiff.scanOf('typecheck', one).fingerprints
      const second = StaticDiff.scanOf('typecheck', two).fingerprints

      assert.deepStrictEqual(StaticDiff.newOnly(first, second), { new: [], resolved: [], same: 3 })
      assert.deepStrictEqual(StaticDiff.newOnly(second, first), { new: [], resolved: [], same: 3 })
      assert.deepStrictEqual(keys(first), [
        "<ws>/apps/web/a.ts|TS2307|Cannot find module './a.ts'.|",
        "<ws>/tooling/Z.ts|TS2322|Type 'string' is not assignable to type 'number'.|",
        "<ws>/tooling/b.ts|TS2322|Type 'string' is not assignable to type 'number'.|",
      ])
      // Code point, not locale: uppercase sorts before lowercase under both, whatever LC_ALL says.
      assert.deepStrictEqual([...keys(first)].sort(), keys(first))
    }).pipe(Effect.provide(layer)),
  )

  it.effect('a result-cache record never passes: the findings are in the store, so the answer is unknown', () =>
    Effect.gen(function* () {
      const stored = yield* load('lint-cache-stored.txt')
      const scan = StaticDiff.scanOf('lint', stored)
      assert.isFalse(scan.complete, 'a cache record does not hold the diagnostics')
      const decision = StaticDiff.decide({ step: 'lint', candidate: scan, base: StaticDiff.baseFromRecord({ step: 'lint', sha: 'e5637780', diagnostics: [] }) })
      assert.strictEqual(decision.decision, 'unknown')
      assert.strictEqual(decision.fallback, 'pass', 'the cache said the step was green')
      assert.include(decision.why, 'result-cache record')
    }).pipe(Effect.provide(layer)),
  )

  it('a red lint step whose output names no parsed diagnostic is unknown, never a pass', () => {
    const text = "lint: 1 of 7 steps red: cycles. Each red step's own findings are above; fix them all before landing.\n"
    const scan = StaticDiff.scanOf('lint', text)
    assert.isTrue(scan.red)
    assert.isFalse(scan.complete)
    const decision = StaticDiff.decide({ step: 'lint', candidate: scan, base: StaticDiff.baseFromRecord({ step: 'lint', sha: 'e5637780', diagnostics: [] }) })
    assert.strictEqual(decision.decision, 'unknown')
    assert.include(decision.why, 'cycles')
  })

  it("a cycles red names its cycle: main's same cycle is excused, another cycle in the same step is refused", () => {
    const cyclesRed = (...findings: ReadonlyArray<string>) =>
      [...findings, 'lint steps: cycles 0.4 s', "lint: 1 of 7 steps red: cycles. Each red step's own findings are above; fix them all before landing."].join(
        '\n',
      )
    const mainCycle = 'cycle: @notrecode/a → @notrecode/b → @notrecode/a'
    const main = StaticDiff.scanOf('lint', cyclesRed(mainCycle, 'unused: @notrecode/c → @notrecode/d'))
    assert.isTrue(main.complete, main.why)
    const base = StaticDiff.baseFromRecord({ step: 'lint', sha: 'e5637780', diagnostics: StaticDiff.renderFindings('lint', main.fingerprints).split('\n') })
    const same = StaticDiff.decide({ step: 'lint', candidate: StaticDiff.scanOf('lint', cyclesRed(mainCycle)), base })
    assert.strictEqual(same.decision, 'pass', same.why)
    const other = StaticDiff.decide({
      step: 'lint',
      candidate: StaticDiff.scanOf('lint', cyclesRed(mainCycle, 'cycle: @notrecode/e → @notrecode/f → @notrecode/e')),
      base,
    })
    assert.strictEqual(other.decision, 'refuse', other.why)
    assert.match(other.difference.new.map(row => row.message).join('\n'), /@notrecode\/e/u)
  })

  it('a lint log cut shorter than the errors oxlint counted is unknown, never a pass (#2874: 3 errors, the log kept 1)', () => {
    const text = [
      '  x effect-traits-ui(render-optional-children-with-and): Write `!condition && child` instead of a ternary with an empty branch.',
      '      ,-[plugins/tools-core/src/ui/files.ts:2233:11]',
      '      `----',
      '',
      'Found 0 warnings and 3 errors.',
      'Finished in 61.1s on 7829 files with 152 rules using 12 threads.',
      "lint: 1 of 8 steps red: oxlint. Each red step's own findings are above; fix them all before landing.",
    ].join('\n')
    const scan = StaticDiff.scanOf('lint', text)
    assert.strictEqual(scan.fingerprints.length, 1)
    assert.isFalse(scan.complete)
    const decision = StaticDiff.decide({
      step: 'lint',
      candidate: scan,
      base: StaticDiff.baseFromRecord({ step: 'lint', sha: 'e5637780', diagnostics: StaticDiff.renderFindings('lint', scan.fingerprints).split('\n') }),
    })
    assert.strictEqual(decision.decision, 'unknown')
    assert.include(decision.why, '3 errors')
  })

  it.effect('an incomplete regen scan is unknown, never a pass', () =>
    Effect.gen(function* () {
      const text = yield* load('regen-incomplete.txt')
      const scan = StaticDiff.scanOf('regen', text)
      assert.isFalse(scan.complete)
      assert.include(scan.why, 'could not check')
      const decision = StaticDiff.decide({
        step: 'regen',
        candidate: scan,
        base: StaticDiff.baseFromRecord({ step: 'regen', sha: 'e5637780', diagnostics: [] }),
      })
      assert.strictEqual(decision.decision, 'unknown')
    }).pipe(Effect.provide(layer)),
  )

  it('multiset counts: a diagnostic the base shows once and the line shows twice is one new finding', () => {
    const one: Fingerprint = { file: '<ws>/tooling/a.ts', rule: 'TS2322', message: 'wrong type', symbol: '' }
    const diff = StaticDiff.newOnly([one], [one, one])
    assert.deepStrictEqual(diff.new, [one])
    assert.strictEqual(diff.same, 1)
    assert.deepStrictEqual(StaticDiff.newOnly([one, one], [one]), { new: [], resolved: [one], same: 1 })
  })

  it('rows under node_modules, dist and .tmp are not findings: the tree does not own them', () => {
    const text = [
      'node_modules/.pnpm/x/y.js(1,1): error TS2322: hidden',
      'dist/bundle.js(2,2): error TS2322: built',
      '.tmp/copy.ts(3,3): error TS2322: scratch',
      'tooling/land-queue/static-diff.ts(4,4): error TS2322: mine',
    ].join('\n')
    assert.deepStrictEqual(keys(StaticDiff.fingerprintsOf('typecheck', text)), ['<ws>/tooling/land-queue/static-diff.ts|TS2322|mine|'])
  })

  it('the findings a writer stores are one step-annotated tab row each, in the order the parser sorted them', () => {
    const text = ['tooling/b.ts(2,1): error TS2322: scratch', 'tooling/a.ts(1,3): error TS2307: Cannot find module "./x.ts".'].join('\n')
    const rows = StaticDiff.fingerprintsOf('typecheck', text)

    assert.strictEqual(
      StaticDiff.renderFindings('typecheck', rows),
      ['typecheck\t<ws>/tooling/a.ts\tTS2307\tCannot find module "./x.ts".', 'typecheck\t<ws>/tooling/b.ts\tTS2322\tscratch'].join('\n'),
    )
    assert.strictEqual(StaticDiff.renderFindings('lint', []), '')
  })

  it.effect('a stored knip finding keeps its symbol, so the same capture against its own record passes', () =>
    Effect.gen(function* () {
      const scan = StaticDiff.scanOf('lint', yield* load('lint-all-captured.txt'))
      const diagnostics = StaticDiff.renderFindings('lint', scan.fingerprints).split('\n')
      const decision = StaticDiff.decide({ step: 'lint', candidate: scan, base: StaticDiff.baseFromRecord({ step: 'lint', sha: 'e5637780', diagnostics }) })

      assert.deepStrictEqual([decision.decision, decision.why], ['pass', '0 new, 0 resolved, 4 same'])
    }).pipe(Effect.provide(layer)),
  )

  it.effect('the captured outputs parse: one real capture per step, with the shapes the gate prints', () =>
    Effect.gen(function* () {
      const lintGate = yield* load('lint-all-captured.txt')
      assert.deepStrictEqual(keys(StaticDiff.scanOf('lint', lintGate).fingerprints), [
        '<ws>/apps/cli|knip-cap|exports 1 > 0|',
        '<ws>/apps/cli/test/distributed-operations.ts|knip|unused exports distributedOperations|distributedOperations',
        '<ws>/packages/runtime|knip-cap|exports 1 > 0|',
        '<ws>/packages/runtime/test/distributed-operations.ts|knip|unused exports distributedOperations|distributedOperations',
      ])

      const oxlint = yield* load('lint-oxlint-captured.json')
      const oxlintScan = StaticDiff.scanOf('lint', oxlint)
      assert.isTrue(oxlintScan.red)
      assert.deepStrictEqual(oxlintScan.fingerprints, [], 'the only finding is under .tmp, which the tree does not own')

      const typecheck = yield* load('typecheck-gate-captured.txt')
      assert.deepStrictEqual(keys(StaticDiff.scanOf('typecheck', typecheck).fingerprints), [
        "<ws>/apps/web/src/web/views/palette-capture.ts|TS2307|Cannot find module './mention-templates.ts' or its corresponding type declarations.|",
        "<ws>/apps/web/src/web/views/palette-rows.ts|TS2307|Cannot find module './mention-templates.ts' or its corresponding type declarations.|",
      ])

      const fmt = yield* load('fmt-gate-captured.txt')
      assert.deepStrictEqual(keys(StaticDiff.scanOf('fmt', fmt).fingerprints), ['<ws>/plans/work/README.md|format|unformatted|'])

      const regen = yield* load('regen-captured.txt')
      assert.deepStrictEqual(keys(StaticDiff.scanOf('regen', regen).fingerprints), [
        '<ws>/packages/sdk/src/generated/operations.ts|stale|generated file is stale|',
      ])

      const map = yield* load('map-captured.txt')
      assert.deepStrictEqual(keys(StaticDiff.scanOf('map', map).fingerprints), [
        '<ws>/feature-map.md|map-unmapped|`runs.fence` `runs.lease`|`runs.fence` `runs.lease`',
        '<ws>/feature-map.md|map-unmapped|`workstream.sync.plan`|`workstream.sync.plan`',
      ])

      const features = yield* load('features-captured.txt')
      assert.deepStrictEqual(keys(StaticDiff.scanOf('features', features).fingerprints), [
        '<ws>/agent-loop/tools|features-broken|the model searches the catalog, the match is loaded into the next call and the agent calls it is not in plugins/agent-loop/test/tool-search.test.ts|agent-loop/tools',
        '<ws>/disk|features-cap|2 missing > 1|disk',
        '<ws>/disk/usage|features-broken|operation disk.scan is in no feature-map row|disk/usage',
        '<ws>/disk/usage|features-broken|operation disk.usage is in no feature-map row|disk/usage',
      ])
    }).pipe(Effect.provide(layer)),
  )

  it('the base reads the per-sha record: step-annotated lines from this CLI and the flat form a writer already holds', () => {
    const annotated = StaticDiff.baseFromRecord({
      step: 'lint',
      sha: 'e5637780',
      diagnostics: ["lint\ttooling/a.ts\teslint(no-unused-vars)\tVariable 'x' is declared but never used."],
    })
    assert.isTrue(annotated.complete)
    assert.deepStrictEqual(keys(annotated.fingerprints), ["<ws>/tooling/a.ts|eslint(no-unused-vars)|Variable 'x' is declared but never used.|"])

    const stored = StaticDiff.baseFromRecord({
      step: 'typecheck',
      sha: 'e5637780',
      diagnostics: ["typecheck\t<ws>/apps/web/a.ts\tTS2307\tCannot find module './a.ts'."],
    })
    assert.deepStrictEqual(
      keys(stored.fingerprints),
      ["<ws>/apps/web/a.ts|TS2307|Cannot find module './a.ts'.|"],
      "a record of the CLI's own lines round-trips",
    )

    const flat = StaticDiff.baseFromRecord({ step: 'typecheck', sha: 'e5637780', diagnostics: ["apps/web/a.ts TS2307 Cannot find module './a.ts'."] })
    assert.deepStrictEqual(keys(flat.fingerprints), ["<ws>/apps/web/a.ts|TS2307|Cannot find module './a.ts'.|"])

    const otherStep = StaticDiff.baseFromRecord({ step: 'fmt', sha: 'e5637780', diagnostics: ["apps/web/a.ts TS2307 Cannot find module './a.ts'."] })
    assert.isFalse(otherStep.complete, 'a record of another step never proves this step ran')
    assert.strictEqual(otherStep.kind, 'record')
  })

  it.effect('a red step with no parsed diagnostic is unknown even when the base is known, so a broken parser can never pass', () =>
    Effect.gen(function* () {
      const baseText = yield* load('typecheck-new-base.txt')
      const scan = StaticDiff.scanOf('typecheck', 'typecheck: whole repository\nsomething the parser does not read: error TS9999\n')
      const decision = StaticDiff.decide({ step: 'typecheck', candidate: scan, base: base('typecheck', baseText) })
      assert.strictEqual(decision.decision, 'unknown')
      assert.strictEqual(decision.fallback, 'refuse')
    }).pipe(Effect.provide(layer)),
  )
})
