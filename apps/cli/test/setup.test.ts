import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path, Schema, type Scope } from 'effect'
import { writeFixtureHome } from '../../../plugins/sessions/test/fixtures.ts'
import { SetupWalk } from '@notrecode/plugin-manager/cli/setup-walk'
import { cliErrors } from '../src/errors.ts'
import { bufferedOutput } from '../src/output.ts'
import { runCliIn } from '@notrecode/cli-testing'
import { fixtureClis, onlyOnPath } from '@notrecode/cli-testing/fixture-clis'
import { recordOutput } from '@notrecode/cli-testing/recording'
import { scratch } from '@notrecode/cli-testing/scratch'

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout?: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

interface Step {
  readonly plugin: string
  readonly id: string
  readonly status: string
  readonly optional: boolean
  readonly command: string | null
  readonly hint: string
  readonly action: {
    readonly operation: string
    readonly prompts: ReadonlyArray<{ readonly key: string; readonly default: string | null; readonly choices: ReadonlyArray<string> }>
  } | null
}

const statusOf = (steps: ReadonlyArray<Step>) => Object.fromEntries(steps.map(step => [`${step.plugin}/${step.id}`, step.status]))

// Sixteen in-process `notre` calls, each booting the full CLI profile (SQLite, every capability), and the setup walk reads
// its status again after every action: 21 s at load 30, so 60 s leaves room.
const boots = 60_000

describe('notre setup: a real first run', () => {
  live(
    'detects the CLI logins in a fresh HOME, runs every safe step with --yes, resumes and skips, and asks no account anything',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        // A HOME where Claude Code, Codex and OpenCode have been used: their default profiles and session archives exist.
        yield* writeFixtureHome(dirs.home)
        yield* fs.makeDirectory(path.join(dirs.home, '.codex'), { recursive: true })
        // Checking an adopted login runs its CLI's status command, which the setup walks by name: the fixture CLIs answer
        // it on a PATH holding nothing else, so a real install on this machine never decides what the run settles.
        // Only the OpenCode login is signed in, so the runtimes step applies: no runtime serves opencode at all.
        const bin = yield* fixtureClis({
          root: dirs.root,
          home: dirs.home,
          profiles: { claude: { loggedIn: false }, codex: { loggedIn: false }, opencode: { loggedIn: true } },
        })
        yield* onlyOnPath(bin)
        const notre = (...args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args })
        const replace = [
          [dirs.home, '<home>'],
          [dirs.project, '<project>'],
        ] as const

        const listed = yield* notre('setup')
        assert.isFalse(listed.success, 'an incomplete installation exits non-zero, so an installer can tell')
        assert.strictEqual(listed.exitCode, 1, listed.output)
        // The three states, counted first: how much blocks, what would improve it, and what is already done.
        assert.match(listed.stdout, /^setup: \d+ blocking, \d+ recommended, \d+ ready$/mu, listed.output)
        assert.include(listed.stdout, 'blocking    harness/model-source', 'the first required step still to do')
        // The one next action is a command, not a placeholder: it is copyable as printed.
        assert.include(listed.stdout, 'next: notre accounts adopt', 'one next action, not the whole list')
        assert.notInclude(listed.stdout, 'offline/default', 'a live install never offers the offline demo')
        assert.notInclude(listed.stdout, '<provider/model>', 'no unresolved placeholder in the command setup prints')
        assert.notInclude(listed.stdout, 'operation: plugins.configure', 'the wall of rows is what --json prints')
        yield* recordOutput({ directory: 'apps/cli/artifacts', name: 'setup-first-run', command: 'notre setup', text: listed.output, replace })

        const freshRun = yield* notre('--json', 'setup')
        assert.isFalse(freshRun.success, 'the report goes to stdout, the exit code still says incomplete')
        const fresh = JSON.parse(freshRun.stdout)
        assert.deepInclude(statusOf(fresh.steps), {
          'harness/trust': 'done',
          'harness/serve-web': 'todo',
          'ai-accounts/adopt-logins': 'todo',
          'sessions/session-sources': 'todo',
          'sessions/import-recent': 'todo',
          'harness/model-source': 'todo',
          'harness/approvals': 'todo',
          'harness/first-thread': 'todo',
        })
        const order = fresh.steps.map((step: Step) => `${step.plugin}/${step.id}`)
        // Owner round 37: no step asks for a default model; a new thread starts on what the connected accounts offer.
        assert.notInclude(order, 'harness/default-model', 'nobody picks an abstract default model')
        // The essentials (a usable model, approvals) come before the optional extras (archive sources, profiles).
        assert.isBelow(order.indexOf('ai-accounts/adopt-logins'), order.indexOf('sessions/session-sources'), 'logins are adopted before the archive sources')
        assert.isBelow(
          order.indexOf('harness/model-source'),
          order.indexOf('sessions/session-sources'),
          'a usable model is asked for before the optional extras',
        )
        assert.isBelow(order.indexOf('harness/model-source'), order.indexOf('harness/first-thread'))
        const modelSource = fresh.steps.find((step: Step) => step.id === 'model-source')
        assert.strictEqual(modelSource?.optional, false, 'required: nothing answers a turn without a model (the offline demo is a test model)')
        const serveWeb = fresh.steps.find((step: Step) => step.id === 'serve-web')
        assert.strictEqual(serveWeb?.action?.operation, 'server.ownerToken', 'the serve step mints the same owner token as `notre serve`')
        // The first task (owner round 37): Explain this repo, one command that opens the thread and asks the account.
        const firstThread = fresh.steps.find((step: Step) => step.id === 'first-thread')
        assert.strictEqual(firstThread?.action?.operation, 'onboarding.explainRepo')
        assert.strictEqual(firstThread?.command, 'notre onboarding explain-repo', 'no account to name yet: the command asks what new threads start with')
        assert.notInclude(listed.stdout, '<codex|claude-code>', 'the retired agent placeholder is gone from the text too')
        assert.isFalse(fresh.complete)

        const yes = yield* notre('--json', 'setup', '--yes')
        assert.isTrue(yes.success, 'the unattended run settles every required step: the signed-in opencode login answers turns')
        const unattended = JSON.parse(yes.stdout)
        const outcomes = Object.fromEntries(unattended.outcomes.map((each: { step: string; outcome: string }) => [each.step, each.outcome]))
        // Each step the run settles, named one by one instead of compared as a whole map. Adopting the logins turned the
        // runtimes on in the same step (daily-drive P3), so `ai-accounts/agent-runtimes` is already satisfied: no outcome.
        const settled = {
          'ai-accounts/adopt-logins': 'done',
          'ai-accounts/agent-runtimes': undefined,
          'harness/approvals': 'done',
          // It spends the account's tokens: an unattended run leaves the first task for the person.
          'harness/first-thread': 'left',
          'harness/serve-web': 'left',
          'sessions/session-sources': 'left',
          'sessions/import-recent': 'left',
          'config/profile': 'done',
          'config/own-profile': 'left',
          // A signed-in subscription answers, so the optional API-key step is done: recommending a paid key a
          // subscription makes unnecessary was the QA 2026-12-09 finding 3.
          'harness/model-account': undefined,
        }
        for (const [step, outcome] of Object.entries(settled)) assert.strictEqual(outcomes[step], outcome, step)
        // A run that adopted a signed-in login is complete: its agent answers turns, and no paid key is recommended.
        assert.isTrue(unattended.report.complete)
        assert.strictEqual(statusOf(unattended.report.steps)['harness/model-account'], 'done', 'a subscription answers: no API key is asked for')
        // Dogfooding F12: each line says what was adopted, which model and which thread, not only the action's label.
        const messages = Object.fromEntries(unattended.outcomes.map((each: { step: string; message: string }) => [each.step, each.message]))
        assert.strictEqual(messages['ai-accounts/adopt-logins'], 'Adopt logins: opencode-default; agent runtimes turned on')
        assert.include(messages['harness/serve-web'] ?? '', 'left for you', 'minting a credential is the owner’s decision')
        // The first task offers the adopted subscription, never a paid API model.
        assert.include(messages['harness/first-thread'] ?? '', '--route opencode')
        // No turn ran: the unattended run spent no tokens, so there is no thread yet.
        // SAFETY: `threads list --json` prints `threads.list`'s own output, `{ threads, next }`.
        const page = JSON.parse((yield* notre('threads', 'list', '--json')).stdout) as { threads: ReadonlyArray<unknown> }
        assert.deepStrictEqual(page.threads, [], 'an unattended run asks no account anything')
        const text = yield* notre('setup', '--yes')
        assert.include(text.stdout, 'setup complete', 'the last line says it is complete')
        assert.include(text.stdout, 'recommended step', 'and how many are left to improve it, the model account among them')
        assert.strictEqual(text.exitCode, 0, 'a model account is recommended, so leaving it does not fail the run')
        yield* recordOutput({ directory: 'apps/cli/artifacts', name: 'setup-yes', command: 'notre --json setup --yes', text: yes.output, replace })

        const accounts = JSON.parse((yield* notre('--json', 'ops', 'run', 'accounts.list', '{}')).stdout)
        assert.deepStrictEqual(
          accounts.map((view: { account: { id: string; profileDir: string } }) => [view.account.id, view.account.profileDir]),
          [['opencode-default', path.join(dirs.home, '.local', 'share', 'opencode')]],
        )
        assert.notInclude((yield* notre('config', 'get', 'agent-loop.defaultModel')).stdout, 'offline/default')
        assert.include((yield* notre('config', 'get', 'approvals.mode')).stdout, 'ask')

        // The native loop has no model of its own here: it names how to connect one instead of answering on a test model.
        const reply = yield* notre('-p', 'What does this project do?', '--agent', 'default')
        assert.isFalse(reply.success, reply.output)
        assert.include(reply.failure?.hint ?? '', 'Run `notre setup` to connect a model')

        // Skipping is recorded and reversible; a skipped step never blocks completion.
        const skipped = JSON.parse((yield* notre('--json', 'setup', '--skip', 'sessions/session-sources')).stdout)
        assert.strictEqual(statusOf(skipped.steps)['sessions/session-sources'], 'skipped')
        const offered = JSON.parse((yield* notre('--json', 'setup', '--unskip', 'sessions/session-sources')).stdout)
        assert.strictEqual(statusOf(offered.steps)['sessions/session-sources'], 'todo')
        const bad = yield* notre('setup', '--skip', 'nope')
        assert.isFalse(bad.success)
        assert.include(bad.failure?.hint ?? '', '<plugin>/<id>')

        // The import step, run by hand: enable a source, then import the most recent sessions as threads.
        assert.isTrue((yield* notre('sessions', 'enable', 'claude')).success)
        const imported = JSON.parse((yield* notre('--json', 'ops', 'run', 'sessions.importRecent', '{"limit":3}')).stdout)
        assert.isAbove(imported.imported.length, 0)
        const done = JSON.parse((yield* notre('--json', 'setup')).stdout)
        assert.deepInclude(statusOf(done.steps), { 'sessions/session-sources': 'done', 'sessions/import-recent': 'done' })
      }),
    boots,
  )

  /**
   * Owner round 37: a signed-in subscription whose runtime is loaded is the model: no step asks which model new threads
   * start with (the step printed `notre agents set-default codex`, and before it `notre config set agent-loop.defaultAgent
   * <codex|claude-code>`, which nobody could paste). Connecting it is enough.
   */
  live(
    'a signed-in subscription connects the model, and no step asks for a default model',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* writeFixtureHome(dirs.home)
        const bin = yield* fixtureClis({
          root: dirs.root,
          home: dirs.home,
          // The fixture keys its profiles by the basename of the directory each CLI reads: `.codex` is signed in.
          profiles: { '.claude': { loggedIn: false }, '.codex': { loggedIn: true }, opencode: { loggedIn: false } },
        })
        yield* onlyOnPath(bin)
        const notre = (...args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args })
        const detected = JSON.parse((yield* notre('accounts', 'detect', '--json')).stdout)
        assert.strictEqual(detected.pending, 1)
        assert.deepInclude(detected.logins[0], { kind: 'claude', adoptable: false })
        assert.include(detected.logins[0].hint, 'signed out')
        // The two steps a first run settles before these: adopt the login, then load the runtime it runs turns as.
        assert.isTrue((yield* notre('accounts', 'adopt')).success)
        assert.isTrue((yield* notre('plugins', 'enable', 'agent-runtimes')).success)
        const report = JSON.parse((yield* notre('--json', 'setup')).stdout)
        assert.deepInclude(statusOf(report.steps), { 'harness/model-source': 'done' }, 'the subscription answers turns')
        assert.notInclude(
          report.steps.map((step: Step) => step.id),
          'default-model',
          'each account starts on its CLI’s own model',
        )
        const listed = yield* notre('setup')
        assert.notInclude(listed.stdout, 'agent-loop.defaultModel offline/default')
        assert.notInclude(listed.stdout, 'set-default')
      }),
    boots,
  )

  /**
   * The other side of `ai-accounts/agent-runtimes`: it exists for a signed-in subscription whose runtime is not loaded.
   * The profiles here are all signed out (the fixture CLIs answer `logged out`), so `runtimesMissing` is
   * empty, the check passes on its own, and the walk never touches the step: it is absent from the outcomes, and done.
   */
  live(
    'a signed-out login leaves the runtimes step out of the run, and setup stays incomplete until a model is connected',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* writeFixtureHome(dirs.home)
        const bin = yield* fixtureClis({
          root: dirs.root,
          home: dirs.home,
          profiles: { claude: { loggedIn: false }, codex: { loggedIn: false }, opencode: { loggedIn: false } },
        })
        yield* onlyOnPath(bin)
        const ran = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['--json', 'setup', '--yes'] })
        assert.isFalse(ran.success, 'nothing answers a turn yet: an installer must see it')
        assert.strictEqual(ran.exitCode, 1, ran.output)
        const unattended = JSON.parse(ran.stdout)
        assert.isFalse(unattended.report.complete)
        const outcomes = Object.fromEntries(unattended.outcomes.map((each: { step: string; outcome: string }) => [each.step, each.outcome]))
        // There is no login to adopt until the owner signs in.
        assert.strictEqual(outcomes['ai-accounts/adopt-logins'], 'left')
        assert.isUndefined(outcomes['ai-accounts/agent-runtimes'], 'nothing waits for a runtime, so the step does not settle')
        assert.strictEqual(statusOf(unattended.report.steps)['ai-accounts/agent-runtimes'], 'done')
        // Signing in is the owner's: the run leaves it and names it.
        assert.strictEqual(outcomes['harness/model-source'], 'left')
        assert.include(ran.failure?.hint ?? '', 'notre accounts adopt')
      }),
    boots,
  )

  /**
   * With a model connected, what is left is recommended, not blocking: a pipe says what to do next and exits 0. A step
   * that really blocks (trust, a model, approvals) keeps the non-zero exit, so an installer still tells "usable, could be
   * better" from "cannot answer yet".
   */
  live(
    'a pipe exits 0 when only recommended steps are left and 1 while one still blocks, naming one action either way',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['trust', '--yes'] })
        // An API account and approvals settled: a turn has a model, so only recommended steps remain.
        yield* fs.writeFileString(
          path.join(dirs.home, 'config.json'),
          JSON.stringify({
            approvals: { mode: 'ask' },
            plugins: { builtin: { models: { config: { accounts: [{ id: 'a', provider: 'anthropic', apiKey: 'secret:ANTHROPIC' }] } } } },
          }),
        )
        const recommended = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['setup'] })
        assert.isTrue(recommended.success, recommended.output)
        assert.strictEqual(recommended.exitCode, 0, 'recommended steps do not fail the run')
        assert.include(recommended.stdout, 'next: ', 'the recommended step still names its one action')

        // Forgetting the approval mode makes a step block again: the same pipe fails, and names that step.
        yield* fs.writeFileString(path.join(dirs.home, 'config.json'), JSON.stringify({ plugins: { builtin: {} } }))
        const blocked = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['setup'] })
        assert.isFalse(blocked.success, 'a blocking step keeps the non-zero exit')
        assert.strictEqual(blocked.exitCode, 1, blocked.output)
        assert.include(blocked.stdout, 'blocking    harness/model-source', 'the step that blocks, not the recommended one')
        assert.include(blocked.stdout, 'next: ', 'its one action, not the whole list')
      }),
    boots,
  )

  /**
   * QA 2026-12-01 (CLI, this box): a fresh home with no default model and no approval mode blocks on two steps, and the
   * pipe printed the first one plus `1 more blocking step, in order` — the second step's name and command lived only in
   * `--json setup`. A reader who came to a pipe for the next thing to do could not see it, and a script that wanted both
   * commands had to parse JSON for a sentence the screen already owned.
   */
  live(
    'a pipe names every blocking step with its own action, not a count of the ones it hides',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['trust', '--yes'] })
        // No model is connected and no approval mode chosen: `harness/model-source` and `harness/approvals` both block.
        yield* fs.writeFileString(path.join(dirs.home, 'config.json'), JSON.stringify({ plugins: { builtin: {} } }))
        const listed = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['setup'] })
        assert.isFalse(listed.success, listed.output)
        assert.strictEqual(listed.exitCode, 1, listed.output)
        assert.include(listed.stdout, 'blocking    harness/model-source\tConnect a model', listed.output)
        assert.include(listed.stdout, 'next: notre accounts adopt', listed.output)
        // The second blocking step, by name and by the command that settles it.
        assert.include(listed.stdout, 'blocking    harness/approvals\tChoose what agents may do unasked', listed.output)
        assert.include(listed.stdout, 'next: notre config set approvals.mode ask', listed.output)
        assert.notInclude(listed.stdout, 'more blocking step', 'a count is not a name')
      }),
    boots,
  )

  /**
   * QA 2026-11-29 (setup, Linux): pressing `Skip (stop asking)` on the two required steps — `Pick a default model` and
   * `Choose what agents may do unasked` — ended the walk with `setup complete; 7 recommended steps left` and exit 0,
   * with no default model and no approval mode set. `--skip harness/default-model --skip harness/approvals` in a pipe
   * did the same. A skipped step stops being *offered*; it is still owed, so the installation is not complete and an
   * installer script still sees the failure.
   */
  live(
    'a skipped required step still leaves setup incomplete, and the hint says how to be offered it again',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const notre = (...args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args })
        const recorded = yield* notre('--json', 'setup', '--skip', 'harness/model-source', '--skip', 'harness/approvals')
        assert.deepInclude(statusOf(JSON.parse(recorded.stdout).steps), {
          'harness/model-source': 'skipped',
          'harness/approvals': 'skipped',
        })
        const listed = yield* notre('setup')
        assert.notInclude(listed.stdout, 'setup complete', 'a skipped required step is still owed')
        assert.isFalse(listed.success, 'so an installer still sees a failure')
        assert.strictEqual(listed.exitCode, 1, listed.output)
        assert.include(listed.stdout, 'blocking    harness/model-source\tConnect a model (skipped)', 'the step that is owed, marked as stopped asking')
        assert.include(listed.failure?.hint ?? '', 'notre setup --unskip harness/model-source', 'the one action that offers it again')
        assert.include(listed.failure?.hint ?? '', 'notre accounts adopt', 'and the step’s own action')
        assert.isFalse((yield* notre('--json', 'setup')).success, 'the JSON run exits non-zero too')
        // The action of a skipped step still finishes it by hand: the skip is a record of what was offered, not a wall.
        const configured = yield* notre(
          'plugins',
          'configure',
          'models',
          JSON.stringify({ accounts: [{ id: 'a', provider: 'anthropic', apiKey: 'secret:ANTHROPIC' }] }),
        )
        assert.isTrue(configured.success, configured.output)
        assert.strictEqual(statusOf(JSON.parse((yield* notre('--json', 'setup')).stdout).steps)['harness/model-source'], 'done')
      }),
    boots,
  )

  /**
   * Dogfooding F7: setup printed `<label>: ran, but the check still fails — <static hint>`, which never said what the
   * check saw, so a step whose action did not take effect left the user guessing. The walk reports the check's own
   * operation, path and value (its `observed` field), then the command that fixes it.
   */
  live(
    'a step that ran without taking effect reports the value its check saw and the command that fixes it',
    () =>
      Effect.gen(function* () {
        const buffered = yield* bufferedOutput
        const step = {
          plugin: 'stepper',
          id: 'never',
          title: 'A step that never takes effect',
          status: 'todo' as const,
          optional: false,
          unattended: 'run' as const,
          hint: 'The check never passes.',
          command: 'notre config set stepper.done true',
          action: { operation: 'stepper.run', input: {}, label: 'Step it', prompts: [] },
          observed: { operation: 'stepper.done', path: 'done', value: false },
        }
        const invoked: Array<string> = []
        const calls = {
          invokeEncoded: (operationId: string) => {
            invoked.push(operationId)
            // The action runs; the check answers the same value before and after it.
            if (operationId === 'stepper.run') return Effect.succeed({ ran: true } satisfies Schema.Json)
            if (operationId === 'onboarding.status') return Effect.succeed({ complete: false, steps: [step] } satisfies Schema.Json)
            return Effect.fail(cliErrors.failure(`unexpected ${operationId}`, 'Fix the test.', 'operation_failed'))
          },
        }
        const walked = yield* SetupWalk.walk({ calls, plugin: undefined, decide: () => Effect.succeed({ _tag: 'Answers' as const, answers: {} }) }).pipe(
          Effect.provide(buffered.layer),
        )
        const output = yield* buffered.text
        assert.deepStrictEqual(
          {
            message: walked.outcomes[0]?.message,
            outcome: walked.outcomes[0]?.outcome,
          },
          {
            message: 'Step it: the step is still to do — stepper.done still answers false; notre config set stepper.done true',
            outcome: 'ran',
          },
        )
        assert.include(output, 'the step is still to do — stepper.done still answers false; notre config set stepper.done true')
        // No JSON path, no `did not take effect`: the line a person reads *is* the sentence, and the check it reports is
        // named in words a reader can repeat (`stepper.done still answers false`, not `stepper.done done is false`).
        assert.notInclude(output, 'did not take effect')
        assert.notInclude(output, 'done is false')
        assert.notInclude(output, 'ran, but the check still fails')
        assert.deepStrictEqual(invoked, ['onboarding.status', 'stepper.run', 'onboarding.status', 'onboarding.status'])
        yield* recordOutput({
          directory: 'apps/cli/artifacts',
          name: 'setup-step-did-not-take-effect',
          command: 'notre setup --yes',
          text: output,
          replace: [],
        })
      }),
    10_000,
  )

  /**
   * The last line of a run that settled every required step. A terminal run used to end with
   * `setup complete; 7 recommended steps left (\`notre setup\` on a terminal offers them)` — telling the person who just
   * walked it on a terminal to use a terminal (QA 2026-12-01, finding 6). A pipe keeps it, because that reader really is
   * not on one: `--yes` included, since that run is a script's.
   */
  it('a terminal run says how to be offered the remaining recommended steps again; a pipe names the terminal', () => {
    const report = {
      complete: true,
      steps: [
        {
          plugin: 'harness',
          id: 'trust',
          title: 'Trust this project',
          status: 'done' as const,
          optional: false,
          unattended: 'run' as const,
          hint: 'Trust the project.',
          command: 'notre trust',
          action: null,
        },
        {
          plugin: 'harness',
          id: 'model-account',
          title: 'Add an API-key model account',
          status: 'todo' as const,
          optional: true,
          unattended: 'leave' as const,
          hint: 'Add an account.',
          command: 'notre accounts add --kind api',
          action: null,
        },
      ],
    }
    assert.strictEqual(SetupWalk.summary(report, 'terminal'), 'setup complete; 1 recommended step left (`notre setup` offers them again)')
    assert.strictEqual(SetupWalk.summary(report, 'pipe'), 'setup complete; 1 recommended step left (`notre setup` on a terminal offers them)')
  })
})
