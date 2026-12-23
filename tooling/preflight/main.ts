import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Array, Console, Effect, Path, Runtime, Schema, Stdio } from 'effect'
import { LintAll, type StepOutcome } from '../lint-all/main.ts'
import { Orchestrator } from '../test-remote/orchestrator.ts'
import { preflightSteps } from './steps.ts'

/**
 * `node --run preflight`: every static check a landing gate runs, at once, each to its end, and one verdict that names
 * every red step. `node --run test:remote -- preflight` runs it on a fleet host, on the line merged onto main@origin, so a
 * line is checked in about two minutes without a landing slot and without loading the machine that sent it.
 *
 * Why (2026-12-13): 30 of the day's 68 refused landings were red on a static step, and 12 of those repeated a step the
 * same gate had already seen red. A refusal round cost a median 17 min of fix and restage; this check costs ~2 min and
 * can run as often as the fixer likes.
 *
 * The verdict follows the gate: fmt, regen and map are regenerated and committed by the lander (land-git.sh derived_fix),
 * so they are reported as `lander fixes` and never fail the preflight. A red features is excused finding by finding
 * (`brokenFeatures`): a title or a file that does not exist is nobody's to regenerate, whatever else is red.
 *
 * Its typecheck step is this machine's (`stepsFor`): the fleet's whole-repository check where the machine sends its checks
 * to the fleet, the local affected check everywhere else. A preflight started by `node --run test:remote -- preflight`
 * runs ON a worker, where no worker list is configured and CI is set: it checks its own tree and never hands the step to
 * another host.
 */

const generators = new Set(['fmt', 'regen', 'map'])

/**
 * The findings of a red `features:check` that no generator repairs. The lander's `map --fix` writes one kind: an operation
 * the feature map does not list yet, which a red `map` names as unmapped. Everything else (a renamed test title, a missing
 * file, a cap) stays the line's own. An empty list with a red step means it printed no finding, which excuses nothing.
 */
const brokenFeatures = (outcomes: ReadonlyArray<StepOutcome>) => {
  const findings = (name: string) =>
    outcomes
      .filter(outcome => outcome.name === name && outcome.code !== 0)
      .flatMap(outcome => `${outcome.stdout}\n${outcome.stderr}`.split('\n'))
      .filter(line => line.startsWith('✗ '))
      .map(line => line.slice(2))
  const unmapped = findings('map').filter(line => line.startsWith('unmapped: '))
  const all = findings('features')
  const own = all.filter(line => {
    const operation = /: operation (\S+) is in no feature-map row$/u.exec(line)?.[1]
    return operation === undefined || !unmapped.some(row => row.includes(`\`${operation}\``))
  })
  return { own, excused: all.length > 0 && own.length === 0 }
}

/** Which red steps fail the preflight and which the lander repairs, with the features findings that are the line's own. */
const judge = (outcomes: ReadonlyArray<StepOutcome>) => {
  const red = outcomes.filter(outcome => outcome.code !== 0).map(outcome => outcome.name)
  const features = brokenFeatures(outcomes)
  const repaired = red.filter(name => generators.has(name) || (name === 'features' && features.excused))
  const failing = red.filter(name => !repaired.includes(name))
  return { failing, repaired, features: features.own }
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
  const lines = outcomes.flatMap(outcome => {
    const state = outcome.code === 0 ? 'ok  ' : verdict.repaired.includes(outcome.name) ? 'fix ' : 'red '
    // The check prints hundreds of advisory lines, so the excerpt above can cut the ones that made it red.
    const findings = outcome.name === 'features' ? verdict.features.map(finding => `    ${finding}`) : []
    return [`${state}${outcome.name} ${seconds(outcome.millis)}${ownSummary(outcome)}`, ...findings]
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

const mostAtOnce = 3

/** `--at-once <n>`: how many steps run side by side, for a host that gave this run fewer workers. Never more than three. */
const atOnce = (args: ReadonlyArray<string>): number => {
  const at = args.indexOf('--at-once')
  const asked = Number(at === -1 ? mostAtOnce : args[at + 1])

  return Number.isInteger(asked) && asked >= 1 ? Math.min(asked, mostAtOnce) : mostAtOnce
}

export const Preflight = { steps: preflightSteps, stepsFor, judge, report, excerpt, atOnce }

class PreflightRed extends Schema.TaggedError<PreflightRed>()('PreflightRed', { message: Schema.String }) {
  override readonly [Runtime.errorExitCode] = 1
  override readonly [Runtime.errorReported] = false
}

const program = Effect.gen(function* () {
  const path = yield* Path.Path
  const steps = stepsFor(yield* Orchestrator.typechecksOnFleet(path.resolve(import.meta.dirname, '..', '..')))
  const outcomes = yield* LintAll.runAll({ steps, concurrency: atOnce(yield* (yield* Stdio.Stdio).args) })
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
