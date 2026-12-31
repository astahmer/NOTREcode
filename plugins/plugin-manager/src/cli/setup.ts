import { Caller, CliSettings, cliHost, defineCliCommand, failure, render } from '@notrecode/cli-plugin'
import { type OnboardingStepStatus, onboardingSkip } from '../contracts.ts'
import { runSteps, type StepCalls, SetupWalk } from './setup-walk.ts'
import { Effect, Schema, Stdio } from 'effect'

/**
 * `notre setup`: the routing of the guided onboarding — what to boot, which `--skip`/`--unskip` writes to make, and which
 * of a terminal, a pipe or `--yes` answers. The walk itself, its prompts, its prose and its last line live beside this
 * module (`./setup-walk.ts`), so `notre setup` and `notre plugins add` walk one engine.
 *
 * The row is the plugin manager's: it owns the onboarding steps, their status and their actions. What only the CLI app can
 * do — open the web UI's setup page with a one-use login link (`--web`) — reaches the command through `CliHost`; the rest
 * is the profile the row's capabilities boot.
 */

const keyOf = (step: { readonly plugin: string; readonly id: string }) => `${step.plugin}/${step.id}`

/**
 * `--yes`: every pending step whose `unattended` is `run` runs with its defaults; the others are left and listed, and so
 * is a step with a prompt nothing answers (no default, no choice: a model to pick before any account offers one).
 */
const unattendedDecision = (step: OnboardingStepStatus) => {
  if (step.unattended === 'leave') return SetupWalk.settle(step, 'left', `${keyOf(step)}: left for you (${step.command ?? step.hint})`)
  if (step.action === null) return SetupWalk.settle(step, 'left', `${keyOf(step)}: no action — ${step.hint}`)
  if (step.action.prompts.some(prompt => prompt.default === null && prompt.choices.length === 0))
    return SetupWalk.settle(step, 'left', `${keyOf(step)}: nothing to choose yet — ${step.hint}`)
  return SetupWalk.answer(SetupWalk.defaultsOf(step))
}

const runUnattended = (calls: StepCalls) => SetupWalk.walk({ calls, plugin: undefined, decide: step => Effect.succeed(unattendedDecision(step)) })

export interface SetupOptions {
  readonly yes: boolean
  readonly skip: ReadonlyArray<string>
  readonly unskip: ReadonlyArray<string>
}

const splitKey = (key: string) => {
  const at = key.indexOf('/')
  return at <= 0 ? undefined : { plugin: key.slice(0, at), id: key.slice(at + 1) }
}

/**
 * `notre setup`: on a terminal, the interactive wizard; `--yes`, the unattended run (with `--json`, the outcomes and the
 * final status as data); otherwise (a pipe) the one step that blocks and its action, so a reader gets the next thing to
 * do instead of a wall; `--json` alone prints the steps as data, so a script or another agent sees exactly what is
 * missing and which operation fixes each step. `--skip`/`--unskip` record the user's choice first. An installation that
 * is still incomplete exits non-zero, in every mode: `--json` writes its report to stdout first.
 */
const walk = Effect.fn('setup walk')(function* (options: SetupOptions) {
  const settings = yield* CliSettings
  const stdio = yield* Stdio.Stdio
  const calls: StepCalls = yield* Caller
  for (const [keys, skipped] of [
    [options.skip, true],
    [options.unskip, false],
  ] as const)
    for (const key of keys) {
      const step = splitKey(key)
      if (step === undefined) return yield* failure(`${key} is not a step`, 'Name a step as <plugin>/<id>; `notre setup --json` lists them.', 'invalid_value')
      yield* calls.invokeEncoded(onboardingSkip.id, { ...step, skipped })
    }
  if (options.yes) {
    const walked = yield* runUnattended(calls)
    yield* render(
      { outcomes: walked.outcomes, report: walked.report },
      Effect.andThen(SetupWalk.listSteps(walked.report), SetupWalk.summarize(walked.report, 'pipe')),
    )
    yield* SetupWalk.incomplete(walked.report, 'pipe')
    return walked.report
  }
  const interactive = !settings.json && (yield* stdio.stdinIsTerminal)
  if (interactive) {
    const report = yield* runSteps({ calls })
    yield* SetupWalk.incomplete(report, 'terminal')
    return report
  }
  const report = yield* SetupWalk.status(calls)
  yield* render(report, SetupWalk.nextStep(report))
  yield* SetupWalk.incomplete(report, 'pipe')

  return report
})

/**
 * `notre setup`: the guided onboarding, `--web` opening the same steps on the web UI's setup page instead. The row boots
 * this installation's profile with the two capabilities the steps act on (`sessions`, `ai-accounts`); `--web` boots none
 * and asks the CLI's host for the page, exactly as the hand-written command did.
 */
export const setupCommand = defineCliCommand({
  args: Schema.Struct({}),
  flags: Schema.Struct({
    yes: Schema.optionalKey(
      Schema.Boolean.annotate({
        description: "Run every pending step with its defaults, without asking; steps that read other tools' data or widen access are left.",
      }),
    ),
    skip: Schema.optionalKey(
      Schema.Array(Schema.String).annotate({ description: 'Skip a step (`<plugin>/<id>`, repeatable); `notre setup --json` lists them.' }),
    ),
    unskip: Schema.optionalKey(Schema.Array(Schema.String).annotate({ description: 'Offer a skipped step again (`<plugin>/<id>`, repeatable).' })),
    web: Schema.optionalKey(
      Schema.Boolean.annotate({
        description: "Open the web UI's setup page (<server>/?setup) with a one-use sign-in link; starts `notre serve` when this home runs none.",
      }),
    ),
    port: Schema.optionalKey(Schema.Int.annotate({ description: 'With --web, when it starts `notre serve`: the port to bind (default server.port).' })),
  }),
  prepare: ({ flags }) =>
    // `--web` hands the work to the CLI's host (the serve it may start and the page's link are the app's): booting a
    // profile here would run this home's triggers and schedules a second time beside the server that already serves them.
    Effect.succeed(flags.web === true ? { boot: 'none' as const, value: undefined } : { pluginLoad: 'once' as const, value: undefined }),
  run: ({ flags }) =>
    flags.web === true
      ? Effect.flatMap(cliHost, host => host.openSetupPage({ port: flags.port })).pipe(Effect.asVoid)
      : walk({ yes: flags.yes ?? false, skip: flags.skip ?? [], unskip: flags.unskip ?? [] }).pipe(Effect.asVoid),
})
