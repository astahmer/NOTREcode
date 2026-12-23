import { assert, describe, it } from '@effect/vitest'
import type { StepOutcome } from '../../lint-all/main.ts'
import { QuickPreflight } from '../quick.ts'

const outcome = (name: string, code = 0, stdout = ''): StepOutcome => ({ name, code, millis: 10, stdout, stderr: '' })
const passed = ' Test Files  40 passed (40)\n      Tests  310 passed (310)\n'
const names = (changed: ReadonlyArray<string>) => QuickPreflight.steps({ changed, deleted: [] }).map(step => step.name)

describe('the quick preflight', () => {
  it('runs the rule tests whatever changed, and the type checker only where source changed', () => {
    assert.include(names(['plans/README.md']), 'rules')
    assert.notInclude(names(['plans/README.md']), 'typecheck')
    const source = names(['plugins/threads/src/index.ts'])
    for (const step of ['typecheck', 'rules', 'fmt', 'agents', 'tree-rules']) assert.include(source, step)
  })

  it('runs the generators only to judge a red features step', () => {
    const source = names(['plugins/threads/src/index.ts'])
    for (const step of ['regen', 'map']) assert.notInclude(source, step)
    assert.deepStrictEqual(QuickPreflight.generatorsFor([outcome('features'), outcome('typecheck', 1)]), [])
    const needed = QuickPreflight.generatorsFor([outcome('features', 1)]).map(step => step.name)
    assert.sameMembers([...needed], ['regen', 'map'])
    const renamed = 'broken a/b: a title is not in plugins/a/test/b.test.ts'
    const operation = 'broken a/b: operation a.open is in no feature-map row'
    const judged = (finding: string) =>
      QuickPreflight.verdictOf({
        outcomes: [
          outcome('rules', 0, passed),
          outcome('features', 1, `✗ ${finding}\n`),
          outcome('map', 1, '✗ unmapped: `a.open` is registered but the feature map does not list it\n'),
        ],
        millis: 5,
      })
    assert.deepStrictEqual(judged(renamed).reds, [`features: ${renamed}`])
    assert.isTrue(judged(operation).green)
  })

  it('takes another command for the rule tests', () => {
    const steps = QuickPreflight.steps({ changed: ['plans/README.md'], deleted: [], rules: ['node', 'rules.ts'] })
    assert.deepStrictEqual(steps.find(step => step.name === 'rules')?.command, ['node', 'rules.ts'])
  })

  it('names every red at once, and each failing rule test', () => {
    const rules =
      ' FAIL  |unit| tooling/a.test.ts > one\n FAIL  |unit| tooling/b.test.ts > two\n Test Files  2 failed | 38 passed (40)\n      Tests  2 failed | 308 passed (310)\n'
    const verdict = QuickPreflight.verdictOf({ outcomes: [outcome('typecheck', 2), outcome('rules', 1, rules), outcome('oxlint', 1)], millis: 5 })
    assert.isFalse(verdict.green)
    assert.deepStrictEqual(verdict.reds, ['typecheck', 'rules: tooling/a.test.ts > one', 'rules: tooling/b.test.ts > two', 'oxlint'])
    assert.deepStrictEqual(verdict.rules, { files: 38, tests: 308 })
  })

  it('calls a run with a rule test out of time neither red nor green, and still names the one that failed', () => {
    const late = ' FAIL  |unit| tooling/a.test.ts > one\n FAIL  |unit| tooling/b.test.ts > two\nError: Test timed out in 10000ms.\n'
    const counts = ' Test Files  1 failed | 39 passed (40)\n      Tests  2 failed | 308 passed (310)\n'
    const slow = QuickPreflight.verdictOf({ outcomes: [outcome('rules', 1, `${late}${counts}`)], millis: 5 })
    assert.isFalse(slow.green)
    assert.deepStrictEqual(slow.reds, [])
    assert.strictEqual(QuickPreflight.exitCode(slow), 2)
    assert.include(QuickPreflight.late(slow), 'tooling/b.test.ts > two')
    assert.deepStrictEqual(slow.unchecked, ['tooling/a.test.ts > one (out of time)', 'tooling/b.test.ts > two (out of time)'])
    const broken = QuickPreflight.verdictOf({
      outcomes: [outcome('rules', 1, `${late}\n FAIL  |unit| tooling/c.test.ts > three\nAssertionError: expected 1 to equal 2\n${counts}`)],
      millis: 5,
    })
    assert.deepStrictEqual(broken.reds, ['rules: tooling/c.test.ts > three'])
    assert.strictEqual(QuickPreflight.exitCode(broken), 1)
    assert.strictEqual(QuickPreflight.exitCode(QuickPreflight.verdictOf({ outcomes: [outcome('rules', 0, passed)], millis: 5 })), 0)
  })

  it('names each tree rule and file that is red, and spells the report out', () => {
    const reds = [
      { rule: 'vocabulary', file: 'plugins/a/ui/view.ts', message: 'line 3 says "chat"' },
      { rule: 'vocabulary', file: 'plugins/a/ui/view.ts', message: 'line 9 says "chat"' },
      { rule: 'G12', file: 'tooling/b.ts', message: 'imports another root' },
    ]
    const tree = outcome('tree-rules', 1, `${JSON.stringify({ green: false, rulesRun: 24, reds })}\n`)
    const verdict = QuickPreflight.verdictOf({ outcomes: [outcome('rules', 0, passed), tree], millis: 5 })
    assert.deepStrictEqual(verdict.reds, ['tree-rules: vocabulary plugins/a/ui/view.ts', 'tree-rules: G12 tooling/b.ts'])
    assert.strictEqual(QuickPreflight.stepOf(verdict.reds[0] ?? ''), 'tree-rules')
    assert.include(QuickPreflight.outputOf(tree), 'G12 tooling/b.ts: imports another root')
    const crashed = QuickPreflight.verdictOf({ outcomes: [outcome('rules', 0, passed), outcome('tree-rules', 1, 'boom')], millis: 5 })
    assert.deepStrictEqual(crashed.reds, ['tree-rules'])
  })

  it('never calls tree rules that judged nothing green', () => {
    const report = (rulesRun: number) => JSON.stringify({ green: true, rulesRun, reds: [] })
    const of = (tree: StepOutcome) => QuickPreflight.verdictOf({ outcomes: [outcome('rules', 0, passed), tree], millis: 5 })
    for (const tree of [outcome('tree-rules', 2), outcome('tree-rules', 0, 'nothing to do'), outcome('tree-rules', 0, report(0))]) {
      const verdict = of(tree)
      assert.isFalse(verdict.green)
      assert.strictEqual(QuickPreflight.exitCode(verdict), 2)
      assert.include(QuickPreflight.late(verdict), 'tree-rules')
    }
    assert.strictEqual(QuickPreflight.exitCode(of(outcome('tree-rules', 0, report(24)))), 0)
  })

  it('is red when the rule tests exit 0 without running one', () => {
    const verdict = QuickPreflight.verdictOf({ outcomes: [outcome('rules', 0, 'nothing to do')], millis: 5 })
    assert.deepStrictEqual(verdict.reds, ['rules: no test ran'])
  })

  it('stays green for what the lander regenerates by itself', () => {
    const verdict = QuickPreflight.verdictOf({ outcomes: [outcome('rules', 0, passed), outcome('regen', 1), outcome('fmt', 1)], millis: 5 })
    assert.isTrue(verdict.green)
    assert.sameMembers([...verdict.repaired], ['regen', 'fmt'])
  })

  it('says what it leaves to the gate: the slow tests, and the generated files unless both generators ran', () => {
    const [generated = '', slow = ''] = QuickPreflight.uncovered([outcome('rules'), outcome('typecheck')])
    assert.match(generated, /^not checked: regen, map /u)
    assert.match(slow, /^not checked: .*render-parity/u)
    assert.deepStrictEqual(QuickPreflight.uncovered([outcome('regen'), outcome('map')]), [slow])
    const rules = QuickPreflight.steps({ changed: ['plans/README.md'], deleted: [] }).find(step => step.name === 'rules')?.command ?? []
    assert.notInclude(rules, 'apps/cli/test/render-parity.test.ts')
    assert.include(rules, 'plugins/ui-kit/test/kit-reuse.test.ts')
    assert.notInclude(rules, 'tooling/tree-rules/test/tree-rules.test.ts')
  })

  it('holds a line only for the reds main does not have', () => {
    const line = ['rules: a.test.ts > one', 'rules: b.test.ts > two', 'oxlint']
    assert.deepStrictEqual(QuickPreflight.ownReds({ line, main: ['rules: a.test.ts > one'] }), ['rules: b.test.ts > two', 'oxlint'])
    assert.strictEqual(QuickPreflight.stepOf('rules: a.test.ts > one'), 'rules')
  })
})
