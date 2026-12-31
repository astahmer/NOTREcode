import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { presentation } from '@notrecode/cli-plugin/presentation'
import { Effect, Option, Queue, Ref, Schema, Terminal, type Cause, type Scope } from 'effect'
import { runSteps, type StepCalls } from '@notrecode/plugin-manager/cli/setup-walk'
import { cliErrors } from '../src/errors.ts'
import { bufferedOutput } from '../src/output.ts'
import { recordOutput } from '@notrecode/cli-testing/recording'

/**
 * What a step prints before it asks, on the terminal the person is actually on (QA 2026-12-01, findings 3 to 6): the pty
 * wrapped the hint itself, sometimes inside the command a reader copies; the first choice of the model step said `Use
 * this model` without saying which one; an empty adoption reported an internal verdict over a JSON path; and a terminal
 * run ended by telling its reader to find a terminal.
 *
 * The walk is driven on a buffered output with a terminal of the width this box had (80), so the assertions read the
 * characters a person saw. A prompt also asks for a `FileSystem` and a `Path` (its file pickers), which this walk never
 * reaches: the run provides the real Node services, as the binary does.
 */

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie))

/** One keypress, as the terminal parses it: a `Prompt.Select` only reads the key's name. */
const pressed = (name: 'down' | 'enter'): Terminal.UserInput => ({
  input: Option.some(name === 'down' ? '\u001b[B' : '\r'),
  key: { name, ctrl: false, meta: false, shift: false },
})

/** The keys that answer one `Prompt.Select`: one `down` per choice before the wanted one, then Enter. */
const choose = (index: number): ReadonlyArray<Terminal.UserInput> => [...Array.from({ length: index }, () => pressed('down')), pressed('enter')]

/** The first choice and Enter: run the action with what it offers, then take the one value it asks for. */
const runWithDefaults = [...choose(0), ...choose(0)]

/** `Later` is the third choice of a step that offers run, skip and later. */
const later = choose(2)

/** The terminal this box gave the walk: eighty columns, which is what `Terminal.columns` answered. */
const COLUMNS = 80

/** The hint that made the rule necessary: longer than the terminal, with the command it names inside it. */
const LONG_HINT =
  'The cheapest available model is offered first; with no account there is nothing to pick until you add one, which `notre accounts add --kind api --provider anthropic` does.'

/** A command longer than the terminal: it belongs on a line of its own, whole, never cut. */
const LONG_COMMAND = `notre plugins configure models '{"accounts":[{"id":"anthropic","provider":"anthropic","apiKey":"secret:ANTHROPIC_KEY"}]}'`

interface Fixture {
  readonly plugin: string
  readonly id: string
  readonly title: string
  readonly status?: 'done' | 'todo'
  readonly optional?: boolean
  readonly hint: string
  readonly command: string | null
  readonly label?: string
  readonly prompts?: ReadonlyArray<{ readonly key: string; readonly label: string; readonly default: string | null; readonly choices: ReadonlyArray<string> }>
}

/** The operation a step's action runs, as the scripted caller is keyed: `harness/default-model` → `harness.default.model`. */
const operationOf = (fixture: Fixture) => `${fixture.plugin}.${fixture.id.replaceAll('-', '.')}`

const stepOf = (fixture: Fixture): Schema.Json => ({
  plugin: fixture.plugin,
  id: fixture.id,
  title: fixture.title,
  status: fixture.status ?? 'todo',
  optional: fixture.optional ?? false,
  unattended: 'leave',
  hint: fixture.hint,
  command: fixture.command,
  action:
    fixture.label === undefined
      ? null
      : {
          operation: operationOf(fixture),
          input: {},
          label: fixture.label,
          prompts: (fixture.prompts ?? []).map(prompt => ({ ...prompt, multiple: false, labels: [] })),
        },
})

/** The model step as a home with one API account has it: one choice, and no other answer to give. */
const modelStep: Fixture = {
  plugin: 'harness',
  id: 'default-model',
  title: 'Pick a default model',
  hint: LONG_HINT,
  command: 'notre config set agent-loop.defaultModel anthropic/claude-haiku-4',
  label: 'Use this model',
  prompts: [{ key: 'model', label: 'Model', default: 'anthropic/claude-haiku-4', choices: ['anthropic/claude-haiku-4'] }],
}

/** An optional step a run leaves: it improves the setup without blocking it. */
const sourceStep: Fixture = {
  plugin: 'sessions',
  id: 'session-sources',
  title: 'Choose which agent sessions to search',
  optional: true,
  hint: 'Enable a source.',
  command: 'notre sessions enable claude',
}

/** The logins step of a machine where every detected login already has an account. */
const adoptStep: Fixture = {
  plugin: 'ai-accounts',
  id: 'adopt-logins',
  title: 'Use the CLI sign-ins already on this machine',
  optional: true,
  hint: 'Adopt a Claude Code, Codex or OpenCode login as an account.',
  command: 'notre accounts adopt',
  label: 'Adopt sign-ins',
}

/**
 * Drives `notre setup`'s walk against scripted status reports and step actions, on a terminal of `COLUMNS` that types the
 * given keys and keeps every frame it draws: `reports[0]` is what the first status read answers, `reports[1]` what the
 * read after the first action answers, and so on.
 */
const walk = (options: {
  readonly reports: ReadonlyArray<{ readonly complete: boolean; readonly steps: ReadonlyArray<Fixture> }>
  readonly actions: ReadonlyArray<Fixture>
  readonly keys: ReadonlyArray<Terminal.UserInput>
}) =>
  Effect.gen(function* () {
    const buffered = yield* bufferedOutput
    const answers = yield* Queue.unbounded<Terminal.UserInput, Cause.Done>()
    for (const key of options.keys) yield* Queue.offer(answers, key)
    yield* Queue.end(answers)
    const frames = yield* Ref.make<ReadonlyArray<string>>([])
    const round = yield* Ref.make(0)
    const steps = new Set(options.actions.map(operationOf))
    const calls: StepCalls = {
      invokeEncoded: operationId =>
        Effect.gen(function* () {
          if (operationId === 'onboarding.status') {
            const index = yield* Ref.get(round)
            const report = options.reports[Math.min(index, options.reports.length - 1)]
            return { complete: report?.complete ?? false, steps: (report?.steps ?? []).map(stepOf) } satisfies Schema.Json
          }
          if (!steps.has(operationId))
            return yield* Effect.fail(cliErrors.failure(`${operationId} is not a step this walk runs`, 'Fix the test.', 'operation_failed'))
          yield* Ref.update(round, count => count + 1)

          // What the action answered: adopting found nothing to adopt, everything else ran.
          return operationId === operationOf(adoptStep) ? ({ adopted: [] } satisfies Schema.Json) : ({} satisfies Schema.Json)
        }),
    }
    const report = yield* runSteps({ calls }).pipe(
      Effect.provide(buffered.layer),
      Effect.provideService(
        Terminal.Terminal,
        Terminal.make({
          columns: Effect.succeed(COLUMNS),
          rows: Effect.succeed(24),
          size: Effect.die('not a terminal'),
          readInput: Effect.succeed(answers),
          readLine: Effect.die('not a terminal'),
          display: text => Ref.update(frames, current => [...current, text]),
        }),
      ),
    )

    return { report, text: yield* buffered.text, frames: yield* Ref.get(frames) }
  })

const lines = (text: string) => text.split('\n').filter(line => line !== '')

describe('notre setup: what a step prints on the terminal it is on', () => {
  /**
   * QA 2026-12-01, finding 4: on an 80-column terminal the pty broke the hint wherever the column ended, so a sentence
   * lost its words and `notre accounts add --kind api --provider anthropic` was split across two lines a reader could not
   * copy. The walk wraps the prose itself now: it knows the columns, and it keeps a backticked command whole.
   */
  live('wraps a hint and its command inside the terminal, and keeps a backticked command whole', () =>
    Effect.gen(function* () {
      const walked = yield* walk({ reports: [{ complete: false, steps: [modelStep] }], actions: [modelStep], keys: later })
      const printed = lines(walked.text)
      assert.strictEqual(printed[0], '◻ Pick a default model')
      const commandAt = printed.findIndex(line => line.startsWith('  or: '))
      assert.isAbove(commandAt, 1, `the command follows the hint: ${walked.text}`)
      const hint = printed.slice(1, commandAt)
      // The hint is on screen over several lines, and none of them is wider than the terminal.
      assert.isAbove(hint.length, 1, `the hint has to wrap: ${walked.text}`)
      for (const line of hint) assert.isAtMost(presentation.cellWidth(line), COLUMNS, `wider than the terminal: ${line}`)
      // Every continuation line sits under the value it continues: two spaces in, the hint's own indent and no more.
      assert.isTrue(hint[0]?.startsWith('  The cheapest available model'), `the hint starts the block: ${hint[0]}`)
      for (const line of hint.slice(1)) assert.isTrue(line.startsWith('  ') && !line.startsWith('   '), `not a hanging indent: ${line}`)
      // The backticked command is one token: it is on one line as it is meant to be typed, never split.
      assert.isTrue(
        hint.some(line => presentation.cellWidth(line) < COLUMNS && line.includes('`notre accounts add --kind api --provider anthropic`')),
        `the command is whole on one line: ${walked.text}`,
      )
      // The step's own command keeps its `or:` prefix, and fits.
      assert.isAtMost(presentation.cellWidth(printed[commandAt] ?? ''), COLUMNS, printed[commandAt] ?? '')
      assert.strictEqual(printed[commandAt], '  or: notre config set agent-loop.defaultModel anthropic/claude-haiku-4')
      yield* recordOutput({
        directory: 'apps/cli/artifacts',
        name: 'setup-presentation',
        command: 'notre setup  # on an 80-column terminal',
        text: walked.text,
        replace: [],
      })
    }),
  )

  /**
   * A command longer than the terminal cannot be wrapped without cutting it, so it takes a line of its own: over the
   * width, whole, and alone on its line, rather than broken where a reader would copy half of it.
   */
  live('shows a command wider than the terminal on a line of its own, whole', () =>
    Effect.gen(function* () {
      const long: Fixture = { ...modelStep, hint: 'Add an account for a model provider.', command: LONG_COMMAND }
      const walked = yield* walk({ reports: [{ complete: false, steps: [long] }], actions: [long], keys: later })
      const printed = lines(walked.text)
      const own = printed.filter(line => line.includes(LONG_COMMAND))
      assert.strictEqual(own.length, 1, `the command is on one line: ${walked.text}`)
      assert.strictEqual(own[0], `  or: ${LONG_COMMAND}`, 'the long command is neither cut nor split')
      // Only that line goes past the terminal: the rest of what the step printed still fits.
      for (const line of printed.filter(each => each.startsWith('  ') && !each.includes(LONG_COMMAND)))
        assert.isAtMost(presentation.cellWidth(line), COLUMNS, `wider than the terminal: ${line}`)
    }),
  )

  /**
   * QA 2026-12-01, finding 5: the first choice said `Use this model` and the model it would make the default only
   * appeared at the prompt after it, so Enter asked a person to trust an answer they had not seen. The choice names the
   * answer Enter sends; the model selector and the action's input stay as they are.
   */
  live('names the model the first choice will set, before Enter is pressed', () =>
    Effect.gen(function* () {
      const walked = yield* walk({
        reports: [
          { complete: false, steps: [modelStep] },
          { complete: true, steps: [{ ...modelStep, status: 'done' }] },
        ],
        actions: [modelStep],
        keys: runWithDefaults,
      })
      // The frame that asked the step, read as it was drawn: the choice carries the answer Enter will send.
      const asked = walked.frames.filter(frame => frame.includes('Pick a default model?')).at(-1) ?? ''
      assert.include(asked, 'Use this model (anthropic/claude-haiku-4)', 'the first choice names the model it would set')
      // Enter ran the step with exactly that answer, and the model selector still asked for one value.
      assert.include(walked.text, '✓ Use this model: anthropic/claude-haiku-4')
      assert.include(walked.text.replaceAll('\u001b', ''), 'Model', 'the model selector is unchanged')
    }),
  )

  /**
   * QA 2026-12-01, finding 3: adopting with no new login answered
   * `Adopt sign-ins: no new login: did not take effect (accounts.detect adopted is 0) → notre accounts adopt` — an internal
   * verdict, a JSON path read as two facts, and a step that then asked again. The walk now says what the state is and
   * what to do about it, and leaves the step pending instead of reporting it as run. An empty adoption also means every
   * detected login already has an account, so it does not claim that nothing is signed in.
   */
  live('an empty adoption leaves the step pending, and says what to do about it', () =>
    Effect.gen(function* () {
      const walked = yield* walk({ reports: [{ complete: false, steps: [adoptStep] }], actions: [adoptStep], keys: choose(0) })
      assert.include(walked.text, '· Adopt sign-ins: No new CLI sign-in to adopt — if none is signed in, sign in, then run notre setup again')
      // No diagnostic: the sentence is the answer, and it names the one action.
      assert.notInclude(walked.text, 'still answers')
      assert.notInclude(walked.text, 'did not take effect')
      assert.notInclude(walked.text, 'accounts.detect')
      assert.notInclude(walked.text, '✓ Adopt sign-ins', 'an adoption that adopted nothing is not a step taken')
      // Pending, not settled: the step is still todo, so setup is still incomplete.
      assert.strictEqual(walked.report.steps[0]?.status, 'todo')
    }),
  )

  /**
   * QA 2026-12-01, finding 6: a terminal run ended with `setup complete; 7 recommended steps left (\`notre setup\` on a
   * terminal offers them)` — advice given to the terminal the person was already using. The line reads the surface it is
   * printed on; a pipe (and `--yes`, which is a script's run) keeps naming the terminal it is not.
   */
  live('a terminal run ends by saying the next run offers the left steps again', () =>
    Effect.gen(function* () {
      const walked = yield* walk({
        reports: [
          { complete: false, steps: [modelStep, sourceStep] },
          { complete: true, steps: [{ ...modelStep, status: 'done' }, sourceStep] },
        ],
        actions: [modelStep],
        keys: runWithDefaults,
      })
      assert.strictEqual(lines(walked.text).at(-1), 'setup complete; 1 recommended step left (`notre setup` offers them again)')
      assert.notInclude(walked.text, 'on a terminal', 'the walk does not tell a terminal to find one')
    }),
  )
})
