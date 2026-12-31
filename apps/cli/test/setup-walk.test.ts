import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Option, Queue, Ref, Schema, Terminal, type Cause, type Scope } from 'effect'
import { runSteps, type StepCalls } from '@notrecode/plugin-manager/cli/setup-walk'
import { cliErrors } from '../src/errors.ts'
import { bufferedOutput } from '../src/output.ts'

/**
 * A prompt also asks for a `FileSystem` and a `Path` (its file pickers), which this walk never reaches: the run provides
 * the real Node services, as the binary does.
 */
const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie))

/**
 * CLI finding 7 (quality-cli-2026-12-01): the walk asked each step with `? <action.label>?`, so two steps whose action is
 * `Adopt sign-ins` — `ai-accounts/adopt-logins` and `harness/model-source` — asked the same question, and no prompt said
 * which step it belonged to. A prompt is now titled by its step, and its action's label is only the first choice.
 */
interface Fixture {
  readonly plugin: string
  readonly id: string
  readonly title: string
  readonly optional: boolean
  readonly status?: 'done' | 'todo'
  readonly label: string
}

/** The report a fresh installation answers with: the real titles and action labels, in the order `notre setup` walks them. */
const freshInstallation: ReadonlyArray<Fixture> = [
  { plugin: 'harness', id: 'trust', title: 'Trust this project', optional: false, status: 'done', label: 'Trust project' },
  { plugin: 'ai-accounts', id: 'adopt-logins', title: 'Use the CLI sign-ins already on this machine', optional: true, label: 'Adopt sign-ins' },
  { plugin: 'ai-accounts', id: 'agent-runtimes', title: 'Enable the agent CLI of your signed-in subscription', optional: true, label: 'Enable the agent CLIs' },
  { plugin: 'sessions', id: 'session-sources', title: 'Choose which agent sessions to search', optional: true, label: 'Enable a source' },
  // The collision: a second step whose action offers to adopt logins, so its label repeats the first one's.
  { plugin: 'harness', id: 'model-source', title: 'Add an account', optional: true, label: 'Adopt sign-ins' },
  { plugin: 'harness', id: 'approvals', title: 'Choose what agents may do unasked', optional: false, label: 'Set approvals' },
  { plugin: 'harness', id: 'first-thread', title: 'Explain this project', optional: true, label: 'Explain this project' },
]

const stepOf = (fixture: Fixture): Schema.Json => ({
  plugin: fixture.plugin,
  id: fixture.id,
  title: fixture.title,
  status: fixture.status ?? 'todo',
  optional: fixture.optional,
  unattended: 'leave',
  hint: `${fixture.title}: do it by hand.`,
  command: `notre ${fixture.id}`,
  action: { operation: `${fixture.plugin}.${fixture.id.replaceAll('-', '.')}`, input: {}, label: fixture.label, prompts: [] },
})

/** One keypress, as the terminal parses it: a `Prompt.Select` only reads the key's name. */
const pressed = (name: 'down' | 'enter'): Terminal.UserInput => ({
  input: Option.some(name === 'down' ? '\u001b[B' : '\r'),
  key: { name, ctrl: false, meta: false, shift: false },
})

/** The keys that answer one `Prompt.Select`: one `down` per choice before the wanted one, then Enter. */
const choose = (index: number): ReadonlyArray<Terminal.UserInput> => [...Array.from({ length: index }, () => pressed('down')), pressed('enter')]

/** `Later` is the third choice; `Later, and the remaining optional steps` the fourth, on a step that offers it. */
const later = choose(2)
const laterEveryTime = (count: number): ReadonlyArray<Terminal.UserInput> => Array.from({ length: count }, () => later).flat()

/** ESC, the byte every escape sequence a prompt draws with starts from. */
const ESC = String.fromCharCode(27)
const ESCAPE = new RegExp(`${ESC}\\[[0-9;?]*[A-Za-z]`, 'gu')
/** The escape sequence that erases a line: only a redraw of a prompt already on screen carries it. */
const ERASE = `${ESC}[2K`

/**
 * The questions a terminal was asked: one per prompt, read off its first frame, which nothing has to clear yet. A
 * redraw of the same prompt erases the lines it drew before drawing again. With the escapes stripped, a prompt's first
 * line is `? <message> ›`.
 */
const questionsOf = (frames: ReadonlyArray<string>): ReadonlyArray<string> =>
  frames
    .filter(frame => !frame.includes(ERASE))
    .map(frame => (frame.split('\n')[0] ?? '').replace(ESCAPE, ''))
    .map(line => /^\? (.*) ›/u.exec(line)?.[1])
    .filter((question): question is string => question !== undefined)

/**
 * Drives the walk against a scripted `onboarding.status` and a terminal that types the given keys: each `Prompt.Select`
 * takes its keystrokes off one queue, and every frame it draws is kept, so the test reads the questions asked. The queue
 * ends after the last key, so a prompt the test did not expect fails the walk instead of waiting for a key that never
 * comes.
 */
const walk = (keys: ReadonlyArray<Terminal.UserInput>, options: { readonly resume?: string } = {}) =>
  Effect.gen(function* () {
    const called = yield* Ref.make<ReadonlyArray<string>>([])
    const buffered = yield* bufferedOutput
    const answers = yield* Queue.unbounded<Terminal.UserInput, Cause.Done>()
    for (const one of keys) yield* Queue.offer(answers, one)
    yield* Queue.end(answers)
    const frames = yield* Ref.make<ReadonlyArray<string>>([])
    const calls: StepCalls = {
      invokeEncoded: (operationId, input) =>
        Ref.update(called, current => [...current, operationId === 'onboarding.status' ? operationId : `${operationId} ${JSON.stringify(input)}`]).pipe(
          Effect.andThen(
            operationId === 'onboarding.status'
              ? Effect.succeed(
                  options.resume === undefined
                    ? ({ complete: false, steps: freshInstallation.map(stepOf) } satisfies Schema.Json)
                    : ({ complete: false, steps: freshInstallation.map(stepOf), resume: { screen: options.resume, savedAt: 0 } } satisfies Schema.Json),
                )
              : Effect.fail(cliErrors.failure(`${operationId} is not a step this walk runs`, 'Fix the test.', 'operation_failed')),
          ),
        ),
    }
    const report = yield* runSteps({ calls }).pipe(
      Effect.provide(buffered.layer),
      Effect.provideService(
        Terminal.Terminal,
        Terminal.make({
          columns: Effect.succeed(200),
          rows: Effect.succeed(24),
          size: Effect.die('not a terminal'),
          readInput: Effect.succeed(answers),
          readLine: Effect.die('not a terminal'),
          display: text => Ref.update(frames, current => [...current, text]),
        }),
      ),
    )

    return {
      report,
      questions: questionsOf(yield* Ref.get(frames)),
      text: yield* buffered.text,
      called: (yield* Ref.get(called)).filter(call => call !== 'onboarding.status'),
    }
  })

const pending = freshInstallation.filter(fixture => fixture.status !== 'done')
const question = (fixture: Fixture) => `${fixture.title}?`
const blocking = pending.filter(fixture => !fixture.optional)
const firstOptional = pending.find(fixture => fixture.optional)

describe('notre setup: the guided walk asks one question per step', () => {
  /**
   * Two steps whose action offers `Adopt sign-ins` asked `? Adopt sign-ins?` twice, so a person answering the eleventh prompt
   * could not tell which step they were answering.
   */
  live('never asks two steps the same question', () =>
    Effect.gen(function* () {
      const { questions } = yield* walk(laterEveryTime(pending.length))
      assert.strictEqual(questions.length, pending.length, `one question per pending step: ${questions.join(' | ')}`)
      assert.deepStrictEqual(questions, pending.map(question), 'each prompt is titled by its step, not by its action')
      assert.strictEqual(new Set(questions).size, questions.length, `two steps asked the same question: ${questions.join(' | ')}`)
    }),
  )

  /**
   * Eleven steps is a long walk for the ones that only improve the setup: one answer leaves them all, and the steps that
   * block the installation are still asked one by one.
   */
  live('one answer leaves every remaining optional step without asking again', () =>
    Effect.gen(function* () {
      assert.isDefined(firstOptional, 'a fresh installation has an optional step to leave the rest from')
      const rest = choose(3)
      const { questions, text } = yield* walk([...rest, ...laterEveryTime(blocking.length)])
      assert.deepStrictEqual(
        questions,
        [question(firstOptional), ...blocking.map(question)],
        'the first optional step offered to leave the rest, and only the blocking steps were asked afterwards',
      )
      // The steps it did not ask are still reported as left for later, so a reader sees which ones are still open.
      const left = text.split('\n').filter(line => line === '  · left for later').length
      assert.strictEqual(left, pending.length, 'every step was left for later, the unasked optional ones among them')
    }),
  )

  /**
   * Owner round 37 (council: resumable onboarding): setup remembers where it was left, on the web or here. A walk that
   * finds a saved place says so, checks the accounts again (a login may have signed out since), starts at that step,
   * and records each step it asks, so Later leaves the next visit there.
   */
  live('picks up where it was left: says so, re-checks the accounts, starts at that step and records each one', () =>
    Effect.gen(function* () {
      const { questions, text, called } = yield* walk(laterEveryTime(pending.length), { resume: 'harness/approvals' })
      assert.include(text, 'Picking up where you left off: Choose what agents may do unasked')
      assert.strictEqual(questions[0], 'Choose what agents may do unasked?', 'the saved step is asked first')
      assert.strictEqual(called[0], 'accounts.refresh {}', 'the accounts are checked again before anything is asked')
      assert.include(called, 'onboarding.place {"screen":"harness/approvals"}', 'each step asked is the new place')
      assert.include(called, 'onboarding.place {"screen":"harness/first-thread"}')
    }),
  )
})
