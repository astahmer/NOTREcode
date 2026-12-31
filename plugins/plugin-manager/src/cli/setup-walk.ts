import { type CliFailure, failure, Output } from '@notrecode/cli-plugin'
import { presentation } from '@notrecode/cli-plugin/presentation'
import { Effect, Option, Ref, Schema, Terminal } from 'effect'
import { Prompt } from 'effect/cli'
import { fillTemplate, onboardingSkip, onboardingStatus, type OnboardingReport, type OnboardingStepStatus } from '../contracts.ts'
import { TextKit } from '@notrecode/runtime-contracts/text'

/**
 * The guided onboarding walk: the engine `notre setup` and the plugin manager's `add` share. It lives here, in the plugin
 * that owns the onboarding operations, so the walk is one implementation; the CLI hands it a caller and the answers, and
 * keeps the boot, the `--skip`/`--unskip` writes and the routing between a terminal, a pipe and `--yes`.
 */

const marks = { done: '✓', todo: '◻', unavailable: '–', skipped: '↷' } as const
const mark = (step: OnboardingStepStatus) => marks[step.status]
const keyOf = (step: { readonly plugin: string; readonly id: string }) => `${step.plugin}/${step.id}`

/** What one step's action did: `done` (it ran and the check passes), `failed` (with the error) or `left` for the user. */
interface StepOutcome {
  readonly step: string
  readonly outcome: 'done' | 'ran' | 'failed' | 'left' | 'skipped'
  readonly message: string
}

/**
 * One encoded call by operation id: a step names the operation that finishes it, so the walk does not import every
 * action's Schema, and the side that runs the walk decodes the input. Local it is this process's kernel; a
 * `--remote` parent hands over its caller, so the steps run on the installation's server.
 */
export interface StepCalls {
  readonly invokeEncoded: (operationId: string, input: Schema.Json) => Effect.Effect<Schema.Json, CliFailure>
}

const ask = <A>(prompt: Prompt.Prompt<A>) =>
  Prompt.run(prompt).pipe(
    Effect.catchTag('QuitError', () => Effect.fail(failure('setup stopped', 'Run `notre setup` again to continue where you left off.', 'cancelled'))),
  )

const status = (calls: StepCalls, plugin?: string) =>
  calls
    .invokeEncoded(onboardingStatus.id, plugin === undefined ? {} : { plugin })
    .pipe(
      Effect.flatMap(report =>
        Schema.decodeUnknownEffect(Schema.toCodecJson(onboardingStatus.output))(report).pipe(
          Effect.mapError(() => failure('onboarding.status answered an unexpected shape', 'Check `notre ops describe onboarding.status`.', 'operation_failed')),
        ),
      ),
    )

const Adopted = Schema.Struct({ adopted: Schema.Array(Schema.Struct({ id: Schema.String })), runtimesEnabled: Schema.optionalKey(Schema.Boolean) })
const Created = Schema.Struct({ id: Schema.String, title: Schema.String })

/**
 * What an action changed, in a few words (dogfooding F12: `✓ Adopt logins` said neither which logins nor, for `✓ Use
 * this model`, which model): the answers it ran with, and the accounts or thread its output names.
 *
 * `pending` is an action that had nothing to do, so the step it ran for is still owed: adopting when there is no new
 * login to adopt. It answered `no new login: did not take effect (accounts.detect adopted is 0) → notre accounts adopt`
 * before — an internal verdict over a JSON path read as two facts, for someone who has no Claude Code, Codex, OpenCode,
 * Copilot or Vibe login yet and needs to know that signing in to one is the way forward (QA 2026-12-01, finding 3). An
 * empty adoption also means every detected login already has an account, so the sentence says what to do when none is
 * signed in instead of claiming none is.
 */
const describeRun = (label: string, answers: Readonly<Record<string, string>>, output: Schema.Json) => {
  const chosen = Object.values(answers).filter(answer => answer !== '')
  const adopted = Schema.decodeUnknownOption(Adopted)(output)
  const created = Schema.decodeUnknownOption(Created)(output)
  const pending = Option.isSome(adopted) && adopted.value.adopted.length === 0
  const detail = Option.isSome(adopted)
    ? pending
      ? 'No new CLI sign-in to adopt — if none is signed in, sign in, then run notre setup again'
      : `${adopted.value.adopted.map(account => account.id).join(', ')}${adopted.value.runtimesEnabled === true ? '; agent CLIs enabled' : ''}`
    : Option.isSome(created)
      ? `"${created.value.title}" (${created.value.id})`
      : chosen.join(', ')
  return { message: detail === '' ? label : `${label}: ${detail}`, pending }
}

/**
 * A prompt that takes several choices (the recommended plugins): one row per choice with its name and pitch, the
 * default ones ticked, Space toggles and Enter answers (Raycast's onboarding list).
 */
const multiSelect = (prompt: NonNullable<OnboardingStepStatus['action']>['prompts'][number]) => {
  const picked = new Set((prompt.default ?? '').split(',').filter(each => each !== ''))
  const labels = new Map(prompt.labels.map(each => [each.value, each] as const))
  return Prompt.MultiSelect({
    message: `${prompt.label} (space toggles, enter confirms)`,
    choices: prompt.choices.map(value => {
      const label = labels.get(value)
      const title = label?.label ?? value
      const selected = picked.has(value)
      return label?.detail === null || label?.detail === undefined ? { title, value, selected } : { title, value, selected, description: label.detail }
    }),
  })
}

/** One choice of a single-answer prompt: its name and pitch when the choices carry them (the model new threads start with). */
const choiceRow = (prompt: NonNullable<OnboardingStepStatus['action']>['prompts'][number], value: string) => {
  const label = prompt.labels.find(each => each.value === value)
  const title = label?.label ?? value
  return label?.detail === null || label?.detail === undefined ? { title, value } : { title, value, description: label.detail }
}

/** Calls a step's action through the caller with these answers, like any other channel would. */
const runAction = Effect.fn('action run')(function* (calls: StepCalls, step: OnboardingStepStatus, answers: Readonly<Record<string, string>>) {
  const action = step.action
  if (action === null) return { step: keyOf(step), outcome: 'left', message: 'no action: follow the hint' } satisfies StepOutcome
  const result = yield* Effect.result(calls.invokeEncoded(action.operation, fillTemplate(action.input, answers)))

  if (result._tag === 'Success') {
    const described = describeRun(action.label, answers, result.success)
    // A step whose action had nothing to do is left for the user, not reported as taken.
    return { step: keyOf(step), outcome: described.pending ? 'left' : 'ran', message: described.message } satisfies StepOutcome
  }
  return { step: keyOf(step), outcome: 'failed', message: `${result.failure.message} — ${result.failure.hint}` } satisfies StepOutcome
})

/** What `decide` says about one step: run its action with these answers, or this outcome without running anything. */
type Decision = { readonly _tag: 'Answers'; readonly answers: Readonly<Record<string, string>> } | { readonly _tag: 'Outcome'; readonly outcome: StepOutcome }
const answer = (answers: Readonly<Record<string, string>>): Decision => ({ _tag: 'Answers', answers })
const settle = (step: OnboardingStepStatus, outcome: StepOutcome['outcome'], message: string): Decision => ({
  _tag: 'Outcome',
  outcome: { step: keyOf(step), outcome, message },
})

const defaultsOf = (step: OnboardingStepStatus): Record<string, string> =>
  Object.fromEntries((step.action?.prompts ?? []).map(prompt => [prompt.key, prompt.default ?? '']))

/**
 * `accounts.detect still answers 0`: what the step's check answered, JSON cut short so the line stays readable. The
 * operation id stays (it is the one thing a reader can re-run); the JSON path it used to print beside it went, because
 * `accounts.detect adopted is 0` reads as two facts and only one of them is (QA 2026-12-01, finding 3).
 */
const observedText = (step: OnboardingStepStatus) => {
  if (step.observed === undefined) return 'the check did not answer'
  const json = JSON.stringify(step.observed.value) ?? 'null'
  const value = json.length > 80 ? `${json.slice(0, 79)}…` : json
  return `${step.observed.operation} still answers ${value}`
}

/**
 * Walks the pending steps one at a time, reading the status again after each action: an earlier step (adopting a login)
 * changes what a later one offers (the models to pick from). `decide` answers one step, or leaves it.
 */
const walk = Effect.fn('plugin-manager walk')(function* <R>(options: {
  readonly calls: StepCalls
  readonly plugin: string | undefined
  readonly decide: (step: OnboardingStepStatus) => Effect.Effect<Decision, CliFailure, R>
  /** The step a saved place names (`onboarding.place`): asked first when it is still to do. */
  readonly first?: string | undefined
}) {
  const out = yield* Output
  const seen = new Set<string>()
  const outcomes: Array<StepOutcome> = []
  for (;;) {
    const report = yield* status(options.calls, options.plugin)
    const pending = report.steps.filter(step => step.status === 'todo' && !seen.has(keyOf(step)))
    const next = pending.find(step => seen.size === 0 && keyOf(step) === options.first) ?? pending[0]
    if (next === undefined) return { report, outcomes }
    seen.add(keyOf(next))
    const decision = yield* options.decide(next)
    const outcome = decision._tag === 'Outcome' ? decision.outcome : yield* runAction(options.calls, next, decision.answers)
    const checked = outcome.outcome === 'ran' ? yield* status(options.calls, options.plugin) : undefined
    const after = checked?.steps.find(step => keyOf(step) === keyOf(next))
    const final: StepOutcome =
      outcome.outcome === 'ran'
        ? after?.status === 'done' || after === undefined
          ? { ...outcome, outcome: 'done' }
          : {
              ...outcome,
              message: `${outcome.message}: the step is still to do — ${observedText(after)}; ${next.command ?? next.hint}`,
            }
        : outcome
    outcomes.push(final)
    yield* out.status(`  ${final.outcome === 'done' ? '✓' : final.outcome === 'failed' ? '✕' : '·'} ${final.message}`)
  }
})

/**
 * The steps an installation still owes: required ones that are `todo`, or that were skipped. Skipping records that the
 * walk stops asking; it never settles the step, so an installation that skipped its default model or its approval mode
 * is still incomplete and still exits non-zero (QA 2026-11-29, setup on Linux: skipping both required steps ended the
 * walk with `setup complete` and exit 0, while nothing answered but the offline demo and no approval mode was set).
 */
const requiredLeft = (report: OnboardingReport) => report.steps.filter(step => !step.optional && (step.status === 'todo' || step.status === 'skipped'))

/** The recommended steps still todo: they improve the setup without blocking it (connecting a real model, say). */
const recommendedLeft = (report: OnboardingReport) => report.steps.filter(step => step.status === 'todo' && step.optional)

/** The one next action of a step, as a command a person or a script can type. */
const nextAction = (step: OnboardingStepStatus) => step.command ?? step.hint

/**
 * What offers a left step next: a skipped step is not offered by a run, so the action that puts it back in the walk
 * comes first and its own command follows.
 */
const nextMove = (step: OnboardingStepStatus) => (step.status === 'skipped' ? `notre setup --unskip ${keyOf(step)}` : nextAction(step))

/**
 * An incomplete installation is a failure (exit 1), so a script or an installer can tell: the hint names the one next
 * step, never the list (QA 2026-11-28, M6 / linux 10: `notre setup` piped exited 0 while incomplete). The last sentence
 * says what this surface does next: a pipe names the walk a terminal offers, and a terminal — where the walk just
 * happened — says to run it again, since telling a person on a terminal to use a terminal was the one thing they were
 * already doing (QA 2026-11-29, setup on Linux).
 */
const incomplete = Effect.fn('plugin-manager incomplete')(function* (report: OnboardingReport, ran: 'terminal' | 'pipe') {
  const left = requiredLeft(report)
  const next = left[0]
  if (next === undefined) return
  const skipped = next.status === 'skipped' ? ` Skipping only stopped the walk asking; the step's own action is \`${nextAction(next)}\`.` : ''
  const rest =
    ran === 'terminal'
      ? 'Run `notre setup` again to continue where you left off, or `notre --json setup` for the whole list.'
      : 'Run `notre setup` on a terminal to be walked through them in order, or `notre --json setup` for the whole list.'
  return yield* Effect.fail(
    failure(
      `setup is not complete: ${TextKit.plural({ count: left.length, one: 'required step' })} left`,
      `Do the next one: ${nextMove(next)}.${skipped} ${rest}`,
    ),
  )
})

/** The state a step is in, as a word a reader greps and a pipe keeps: only the word carries the meaning, never a glyph. */
const stateWord = (name: 'blocking' | 'recommended') => `${name.padEnd(11)} `

/**
 * What a pipe prints: how many steps block, would improve the setup, and are already done; then every blocking step
 * with its own action, the next one first. A blocking step fails the run; with none left, the recommended one it names
 * does not. Naming only the first and counting the rest (`1 more blocking step, in order`) hid a step a reader had no
 * other way to learn but `--json` (QA 2026-12-01, CLI: a fresh home blocks on the default model and the approval mode).
 */
const nextStep = Effect.fn('next step')(function* (report: OnboardingReport) {
  const out = yield* Output
  const blocking = requiredLeft(report)
  const recommended = recommendedLeft(report)
  const ready = report.steps.filter(step => step.status === 'done')
  const next = blocking[0] ?? recommended[0]
  if (next === undefined) return yield* out.line(`setup complete: ${TextKit.plural({ count: ready.length, one: 'step' })} ready`)
  yield* out.line(
    `setup: ${blocking.length === 0 ? 'nothing blocking' : `${blocking.length} blocking`}, ${recommended.length} recommended, ${ready.length} ready`,
  )
  const state = blocking.length === 0 ? 'recommended' : 'blocking'
  for (const step of state === 'blocking' ? blocking : [next]) {
    yield* out.line(`${stateWord(state)}${keyOf(step)}\t${step.title}${step.status === 'skipped' ? ' (skipped)' : ''}`)
    yield* out.line(`  next: ${nextMove(step)}`)
  }
})

/**
 * The last line of a run. The recommended steps a walk leaves behind are offered again by the next `notre setup`, and
 * which sentence says so depends on who is reading: a terminal run walked them already, so telling it to find a terminal
 * was the one thing that reader was doing (QA 2026-12-01, finding 6 — the line is shared by `--yes`, which really is a
 * script). `--json` carries the same facts as data, so this line is the text surface's alone.
 */
const summaryText = (report: OnboardingReport, ran: 'terminal' | 'pipe') => {
  const left = requiredLeft(report)
  const optional = recommendedLeft(report)
  if (report.complete && left.length === 0) {
    if (optional.length === 0) return 'setup complete'
    const count = `${TextKit.plural({ count: optional.length, one: 'recommended step' })} left`
    return `setup complete; ${count} (${ran === 'terminal' ? '`notre setup` offers them again' : '`notre setup` on a terminal offers them'})`
  }
  return `${TextKit.plural({ count: left.length, one: 'step' })} left: run \`notre setup\` again when ready (\`--skip <plugin>/<id>\` stops asking)`
}

const summarize = Effect.fn('plugin-manager summarize')(function* (report: OnboardingReport, ran: 'terminal' | 'pipe') {
  const out = yield* Output
  yield* out.line(summaryText(report, ran))
})

/**
 * The tokens a line wraps by: a backticked span is one token whatever spaces it holds, since it is the command a reader
 * copies, and every other run of non-spaces is one too.
 */
const tokensOf = (text: string) => text.match(/`[^`]*`|\S+/gu) ?? []

/**
 * `text` broken into lines of at most `width` cells at its spaces, a token wider than the line left whole on a line of
 * its own: a command or a path is shown as it is meant to be typed, never cut.
 */
const wrapped = (text: string, width: number, atomic: boolean): ReadonlyArray<string> => {
  const lines: Array<string> = []
  let current = ''
  for (const token of atomic ? [text] : tokensOf(text)) {
    if (current === '') {
      current = token
      continue
    }
    if (presentation.cellWidth(`${current} ${token}`) <= width) {
      current = `${current} ${token}`
      continue
    }
    lines.push(current)
    current = token
  }
  if (current !== '') lines.push(current)
  return lines.length === 0 ? [''] : lines
}

/**
 * One line of prose a step prints, wrapped to the terminal and every continuation line indented under the value it
 * continues: on an 80-column terminal the pty used to break the hint wherever the column ended, splitting the words of a
 * sentence and the middle of the command it named (QA 2026-12-01, finding 4). `atomic` is for a line that *is* one value
 * (a step's command): it only wraps before or after that value, never inside it.
 */
const prose = (prefix: string, text: string, width: number, atomic: boolean): ReadonlyArray<string> => {
  const [first = '', ...rest] = wrapped(text, Math.max(1, width - presentation.cellWidth(prefix)), atomic)
  const indent = ' '.repeat(presentation.cellWidth(prefix))
  return [`${prefix}${first}`, ...rest.map(line => `${indent}${line}`)]
}

/**
 * The label of a step's first choice, naming the answer Enter sends when the action asks one question with a set of
 * choices: `Use this model (offline/default)` says which model it makes the default, where `Use this model` left that to
 * the prompt after it (QA 2026-12-01, finding 5). A step that asks several things names none, because no single answer
 * would be the truth, and a free-text answer is not a choice to announce.
 */
const actionChoice = (action: NonNullable<OnboardingStepStatus['action']>) => {
  const only = action.prompts.length === 1 ? action.prompts[0] : undefined
  const answer = only?.default ?? null
  if (answer === null || only === undefined || !only.choices.includes(answer)) return action.label
  return `${action.label} (${only.labels.find(each => each.value === answer)?.label ?? answer})`
}

/**
 * The guided setup on a terminal: each pending step shows its hint and offers its action (asking for the values it
 * needs), skip, or later; skipped and finished steps are listed once. Re-running resumes where it stopped. A prompt is
 * titled by its step, since two steps can offer the same action (`ai-accounts/adopt-logins` and `harness/model-source`
 * both adopt logins), and one answer leaves every optional step that would follow, so a first run is not eleven
 * questions about extras. The prose is wrapped to the terminal's own width, so a command it names stays whole.
 */
export const runSteps = Effect.fn('steps run')(function* (options: { readonly calls: StepCalls; readonly plugin?: string }) {
  const out = yield* Output
  const terminal = yield* Terminal.Terminal
  /**
   * The terminal's own width, or eighty when it cannot say: a pty driver that never set a window size answers 0, and
   * one word per line is not what "let the terminal wrap it" meant either.
   */
  const columns = yield* terminal.columns.pipe(
    Effect.orElseSucceed(() => 80),
    Effect.map(width => (width > 0 ? width : 80)),
  )
  /** Set by `Later, and the remaining optional steps`: every optional step after it is left without asking again. */
  const rest = yield* Ref.make(false)
  /** Setup's own state, best effort: an installation without it still walks. */
  const remember = (operation: string, input: Schema.Json) => options.calls.invokeEncoded(operation, input).pipe(Effect.ignore)
  const opening = yield* status(options.calls, options.plugin)
  // Owner round 37: a setup left unfinished (here or on the web) picks up there, after checking the accounts again.
  const place = opening.resume?.screen
  if (place !== undefined) {
    yield* remember('accounts.refresh', {})
    const named = opening.steps.find(step => keyOf(step) === place)
    yield* out.line(named === undefined ? 'Picking up where you left off.' : `Picking up where you left off: ${named.title}`)
  }
  for (const step of opening.steps) if (step.status !== 'todo') yield* out.line(`${mark(step)} ${step.title}${step.status === 'skipped' ? ' (skipped)' : ''}`)
  const walked = yield* walk({
    calls: options.calls,
    plugin: options.plugin,
    first: place,
    decide: step =>
      Effect.gen(function* () {
        // Each step asked is where the next visit opens, whichever answer it gets.
        yield* remember('onboarding.place', { screen: keyOf(step) })
        yield* out.line(`${mark(step)} ${step.title}${step.optional ? ' (optional)' : ''}`)
        if (step.optional && (yield* Ref.get(rest))) return settle(step, 'left', 'left for later')
        for (const line of prose('  ', step.hint, columns, false)) yield* out.line(line)
        if (step.command !== null) for (const line of prose('  or: ', step.command, columns, true)) yield* out.line(line)
        if (step.action === null) return settle(step, 'left', 'follow the hint above')
        const action = step.action
        const choice = yield* ask(
          Prompt.Select({
            message: `${step.title}?`,
            choices: [
              // The action's own label is the first choice: the prompt already says which step this is.
              { title: actionChoice(action), value: 'run' as const },
              { title: 'Skip (stop asking)', value: 'skip' as const },
              { title: 'Later', value: 'later' as const },
              ...(step.optional ? [{ title: 'Later, and the remaining optional steps', value: 'rest' as const }] : []),
            ],
          }),
        )
        if (choice === 'rest') {
          yield* Ref.set(rest, true)
          return settle(step, 'left', 'left for later')
        }
        if (choice === 'later') return settle(step, 'left', 'left for later')
        if (choice === 'skip') {
          yield* options.calls.invokeEncoded(onboardingSkip.id, { plugin: step.plugin, id: step.id })
          return settle(step, 'skipped', `skipped (notre setup --unskip ${keyOf(step)} offers it again)`)
        }
        const answers: Record<string, string> = {}
        for (const prompt of action.prompts)
          answers[prompt.key] =
            prompt.multiple && prompt.choices.length > 0
              ? (yield* ask(multiSelect(prompt))).join(',')
              : prompt.choices.length > 0
                ? yield* ask(
                    Prompt.Select({
                      message: prompt.label,
                      // The default first: Enter takes it.
                      choices: [...prompt.choices]
                        .toSorted((left, right) => Number(right === prompt.default) - Number(left === prompt.default))
                        .map(each => choiceRow(prompt, each)),
                    }),
                  )
                : yield* ask(Prompt.String({ message: prompt.label, ...(prompt.default === null ? {} : { default: prompt.default }) }))

        return answer(answers)
      }),
  })
  // Nothing left to ask: setup is finished, and the next visit starts fresh.
  if (!walked.report.steps.some(step => step.status === 'todo')) yield* remember('onboarding.place', { screen: '' })
  yield* summarize(walked.report, 'terminal')

  return walked.report
})

const listSteps = Effect.fn('steps list')(function* (report: OnboardingReport) {
  const out = yield* Output
  for (const step of report.steps) {
    yield* out.line(`${mark(step)} ${keyOf(step)}\t${step.title}${step.optional ? ' (optional)' : ''}${step.status === 'skipped' ? ' (skipped)' : ''}`)
    if (step.status === 'done' || step.status === 'skipped') continue
    yield* out.line(`    ${step.hint}`)
    if (step.command !== null) yield* out.line(`    ${step.command}`)
    if (step.action !== null) yield* out.line(`    operation: ${step.action.operation} ${JSON.stringify(step.action.input)}`)
  }
})

/**
 * The walk and its reporting, for the two callers that drive it: `notre setup`'s own routing (terminal, pipe, `--yes`) and
 * the plugin manager's `add`, which walks one plugin's steps right after it installs it. The engine reads no runtime of
 * its own — a caller hands it the encoded calls, which is why the same walk runs here and on a `--remote` server.
 */
export class SetupWalk {
  static readonly walk = walk
  static readonly status = status
  static readonly summary = summaryText
  static readonly summarize = summarize
  static readonly nextStep = nextStep
  static readonly listSteps = listSteps
  static readonly incomplete = incomplete
  static readonly defaultsOf = defaultsOf
  static readonly settle = settle
  static readonly answer = answer
}
