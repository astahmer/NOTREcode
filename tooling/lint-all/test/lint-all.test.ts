import * as NodeServices from '@effect/platform-node/NodeServices'
import { it } from '@effect/vitest'
import { Effect } from 'effect'
import { expect } from 'vitest'
import { LintAll } from '../main.ts'

/**
 * `node --run lint` was an `&&` chain: the first red step hid every step after it, and one landing line was refused four
 * times in a row at `lint`, once per hidden step (2026-12-13). Every step must run to its end and the summary must name
 * each red one.
 */

const exit = (code: number, text: string) => ['node', '-e', `console.error(${JSON.stringify(text)}); process.exit(${code})`]

it.effect('a red step does not hide the steps after it', () =>
  Effect.gen(function* () {
    const outcomes = yield* LintAll.runAll({
      steps: [
        { name: 'ratchet', command: exit(1, 'over cap: rule-a 3 > 2') },
        { name: 'cycles', command: exit(0, 'no cycle') },
        { name: 'unused', command: exit(1, 'knip: cap exceeded') },
      ],
      concurrency: 2,
    })
    expect(outcomes.map(outcome => [outcome.name, outcome.code, outcome.stderr.trim()])).toEqual([
      ['ratchet', 1, 'over cap: rule-a 3 > 2'],
      ['cycles', 0, 'no cycle'],
      ['unused', 1, 'knip: cap exceeded'],
    ])
    expect(LintAll.summaryLine(outcomes)).toMatch(/^lint: 2 of 3 steps red: ratchet, unused\./u)
  }).pipe(Effect.provide(NodeServices.layer)),
)

/**
 * oxlint obeys every .gitignore above the checkout, also outside a git repository: on a fleet host whose home .gitignore
 * listed `/.cache`, the preflight's lint step read no file under `~/.cache/…/runs` and proved nothing (2026-12-13).
 */
const oxlintSays = (code: number, summary: string) => ['node', '-e', `console.log(${JSON.stringify(summary)}); process.exit(${code})`]

it.effect('a lint step that read no file is red and names the ignore file above the checkout', () =>
  Effect.gen(function* () {
    const [outcome] = yield* LintAll.runAll({
      steps: [{ name: 'oxlint', command: oxlintSays(0, 'Finished in 1ms on 0 files using 10 threads.'), mustReadFiles: true }],
      concurrency: 1,
    })
    expect(outcome?.code).toBe(1)
    expect(outcome?.stderr).toMatch(/^lint read no files: an ignore file above the checkout hides it/mu)
  }).pipe(Effect.provide(NodeServices.layer)),
)

it.effect('a lint step that read files keeps its own exit code and says how many', () =>
  Effect.gen(function* () {
    const outcomes = yield* LintAll.runAll({
      steps: [{ name: 'oxlint', command: oxlintSays(0, 'Finished in 9s on 6612 files with 512 rules using 10 threads.'), mustReadFiles: true }],
      concurrency: 1,
    })
    expect(outcomes.map(outcome => [outcome.code, outcome.stderr])).toEqual([[0, '']])
    expect(LintAll.summaryLine(outcomes)).toBe('lint: all 1 steps green; oxlint read 6612 files')
  }).pipe(Effect.provide(NodeServices.layer)),
)

it('the oxlint step must read files', () => {
  expect(LintAll.steps.find(step => step.name === 'oxlint')?.mustReadFiles).toBe(true)
})

it('an all-green run says so', () => {
  expect(LintAll.summaryLine([{ name: 'ratchet', code: 0, millis: 1, stdout: '', stderr: '' }])).toBe('lint: all 1 steps green')
})

it('runs the steps the old chain ran, in its order, then the tree rule the gate used to run as a test', () => {
  // `commands` lists apps/cli's own command files: a whole-tree rule, so it runs here instead of as a vitest file.
  expect(LintAll.steps.map(step => step.name)).toEqual(['oxlint', 'cycles', 'unused', 'boundaries', 'toolchain-pin', 'dependency-pins', 'plans', 'commands'])
})

it('`node --run lint` is this runner, not an `&&` chain', async () => {
  const manifest: { readonly scripts: Readonly<Record<string, string>> } = await import('../../../package.json', { with: { type: 'json' } }).then(
    module => module.default,
  )
  expect(manifest.scripts['lint']).toBe('node tooling/lint-all/main.ts')
})

/** The landing gate runs only the lint steps a batch reaches, oxlint on its changed files (tooling/land-queue/gate-steps.ts). */
it('a step selection keeps the named steps and hands oxlint the changed files without the read-nothing guard', () => {
  const selected = LintAll.selectSteps({ names: ['oxlint', 'plans'], files: ['plugins/x/src/a.ts'] })
  expect(selected.map(step => [step.name, step.command.at(-1), step.mustReadFiles])).toEqual([
    ['oxlint', 'plugins/x/src/a.ts', false],
    ['plans', 'plans:check', undefined],
  ])
  expect(LintAll.selectSteps({ names: undefined, files: [] })).toEqual(LintAll.steps)
})
