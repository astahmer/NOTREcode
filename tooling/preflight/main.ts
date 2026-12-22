import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Array, Console, Effect, Path, Runtime, Schema } from 'effect'
import { LintAll, type StepOutcome } from '../lint-all/main.ts'
import { Orchestrator } from '../test-remote/orchestrator.ts'
import { preflightSteps } from './steps.ts'

/**
 * `node --run preflight`: every static check a landing gate runs, at once, each to its end, and one verdict that names
 * every red step. `node --run test:remote -- preflight` runs it on a fleet worker, so a line is checked in about two
 * minutes without a landing slot and without loading the machine that sent it.
 *
 * Why (2026-12-13): 30 of the day's 68 refused landings were red on a static step, and 12 of those repeated a step the
 * same gate had already seen red. A refusal round cost a median 17 min of fix and restage; this check costs ~2 min and
 * can run as often as the fixer likes.
 *
 * The verdict follows the gate: fmt, regen and map are regenerated and committed by the lander (land-git.sh derived_fix),
 * and so is a features red beside one of them, so they are reported as `lander fixes` and never fail the preflight.
 *
 * Its typecheck step is this machine's (`stepsFor`): the fleet's whole-repository check where the machine sends its checks
 * to the fleet, the local affected check everywhere else. A preflight started by `node --run test:remote -- preflight`
 * runs ON a worker, where no worker list is configured and CI is set: it checks its own tree and never hands the step to
 * another host.
 */

const generators = new Set(['fmt', 'regen', 'map'])

/** Which red steps fail the preflight and which the lander repairs, as land-git.sh's derived_owned decides. */
const judge = (outcomes: ReadonlyArray<StepOutcome>) => {
  const red = outcomes.filter(outcome => outcome.code !== 0).map(outcome => outcome.name)
  const generatorRed = red.some(name => generators.has(name))
  const repaired = red.filter(name => generators.has(name) || (name === 'features' && generatorRed))
  const failing = red.filter(name => !repaired.includes(name))
  return { failing, repaired }
}

const seconds = (millis: number) => `${(millis / 1000).toFixed(1)} s`

/**
 * The red step's own output in at most 40 lines, so the verdict is readable without a log file: its first 15 lines (a
 * ratchet names the rule over its cap before listing every finding) and its last 25 (where a tool sums up).
 */
const excerpt = (output: string): string => {
  const lines = output.split('\n').filter(line => line.trim() !== '')
  if (lines.length <= 40) return lines.join('\n')
  return [...lines.slice(0, 15), `… ${lines.length - 40} lines …`, ...lines.slice(-25)].join('\n')
}

/** A step's own last line when it sums itself up as `<name>: …` (`lint: all 6 steps green; oxlint read 6612 files`). */
const ownSummary = (outcome: StepOutcome): string => {
  const last = outcome.stdout.trimEnd().split('\n').at(-1) ?? ''
  return outcome.code === 0 && last.startsWith(`${outcome.name}: `) ? ` (${last})` : ''
}

const report = (outcomes: ReadonlyArray<StepOutcome>): ReadonlyArray<string> => {
  const verdict = judge(outcomes)
  const lines = outcomes.map(outcome => {
    const state = outcome.code === 0 ? 'ok  ' : verdict.repaired.includes(outcome.name) ? 'fix ' : 'red '
    return `${state}${outcome.name} ${seconds(outcome.millis)}${ownSummary(outcome)}`
  })
  const failing = Array.isReadonlyArrayEmpty(verdict.failing)
    ? 'preflight: green'
    : `preflight: red ${verdict.failing.join(', ')}; fix them all, then run it again`
  const repaired = Array.isReadonlyArrayEmpty(verdict.repaired) ? '' : `; the lander regenerates and commits ${verdict.repaired.join(', ')} at landing`
  return [...lines, `${failing}${repaired}`]
}

/**
 * The steps this machine runs: the same eight in the same order, with the typecheck command `Orchestrator.typecheckStep`
 * picks (the one `node --run check` runs there too), so the two runners cannot drift into different homes.
 */
const stepsFor = (fleet: boolean) => preflightSteps.map(step => (step.name === 'typecheck' ? { ...step, command: Orchestrator.typecheckStep(fleet) } : step))

export const Preflight = { steps: preflightSteps, stepsFor, judge, report, excerpt }

class PreflightRed extends Schema.TaggedError<PreflightRed>()('PreflightRed', { message: Schema.String }) {
  override readonly [Runtime.errorExitCode] = 1
  override readonly [Runtime.errorReported] = false
}

const program = Effect.gen(function* () {
  const path = yield* Path.Path
  const steps = stepsFor(yield* Orchestrator.typechecksOnFleet(path.resolve(import.meta.dirname, '..', '..')))
  const outcomes = yield* LintAll.runAll({ steps, concurrency: 3 })
  for (const outcome of outcomes) {
    if (outcome.code === 0) continue
    yield* Console.error(`== ${outcome.name} (exit ${outcome.code})\n${excerpt(`${outcome.stdout}\n${outcome.stderr}`)}`)
  }
  const lines = report(outcomes)
  for (const line of lines) yield* Console.error(line)
  if (Array.isReadonlyArrayEmpty(judge(outcomes).failing)) return
  return yield* new PreflightRed({ message: lines.at(-1) ?? 'preflight: red' })
})

if (import.meta.main) program.pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain)
