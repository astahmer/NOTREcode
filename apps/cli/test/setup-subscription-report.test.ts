import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Path, Schema, type Scope } from 'effect'
import { runCliIn } from '@notrecode/cli-testing'
import { fixtureClis, onlyOnPath } from '@notrecode/cli-testing/fixture-clis'
import { scratch } from '@notrecode/cli-testing/scratch'

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout?: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

const StepRow = Schema.Struct({
  plugin: Schema.String,
  id: Schema.String,
  status: Schema.String,
  hint: Schema.String,
  action: Schema.NullOr(Schema.Struct({ operation: Schema.String })),
})

const SetupReport = Schema.Struct({ steps: Schema.Array(StepRow) })

const stepOf = (steps: ReadonlyArray<typeof StepRow.Type>, key: string) => steps.find(step => `${step.plugin}/${step.id}` === key)

/**
 * Quality session (setup, Linux, vibe-linux): `notre setup` reported `ai-accounts/agent-runtimes` ✓ while printing the
 * prose that asks the user to turn runtimes on, as if they had just done it. On a machine with nothing signed in the check
 * answers an empty list, so the row must say that no subscription work is owed, and the first task is Explain this project.
 * Both boots on the same pinned environment: the report may not flip between two runs that read the same logins.
 */
describe('notre setup: a subscription check that found nothing reports no action', () => {
  live(
    'the done subscription row says no action is needed, and the first task explains the repo',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const path = yield* Path.Path
        // Nothing is signed in: the fixture CLIs answer `logged out`, so both checks resolve to an empty list and both
        // rows are done for having nothing to offer.
        const bin = yield* fixtureClis({
          root: dirs.root,
          home: dirs.home,
          profiles: { claude: { loggedIn: false }, codex: { loggedIn: false }, opencode: { loggedIn: false } },
        })
        yield* onlyOnPath(bin)
        // Every variable a driver reads to find a login, pinned under the one scratch root: neither boot may answer from
        // the logins this machine's owner has.
        const env = {
          HOME: dirs.home,
          CODEX_HOME: path.join(dirs.home, '.codex'),
          CLAUDE_CONFIG_DIR: path.join(dirs.home, '.claude'),
          COPILOT_HOME: path.join(dirs.home, '.copilot'),
          VIBE_HOME: path.join(dirs.home, '.vibe'),
          XDG_DATA_HOME: path.join(dirs.home, '.local', 'share'),
        }
        const boot = () =>
          runCliIn({ home: dirs.home, project: dirs.project, args: ['--json', 'setup'], env }).pipe(
            Effect.map(result => Schema.decodeUnknownSync(SetupReport)(JSON.parse(result.stdout)).steps),
          )

        const first = yield* boot()
        const second = yield* boot()

        const runtimes = { first: stepOf(first, 'ai-accounts/agent-runtimes'), second: stepOf(second, 'ai-accounts/agent-runtimes') }
        // The check found nothing waiting, so the row is done: the report keeps saying what the check read, and a done row
        // may not ask for the work it just reported as unnecessary.
        assert.strictEqual(runtimes.first?.status, 'done', 'no signed-in subscription waits for a runtime')
        assert.strictEqual(runtimes.first?.hint, 'No subscription needs its runtime enabled.')
        // The same environment twice, the same answer: nothing about the report depends on which boot read it.
        assert.strictEqual(runtimes.second?.hint, runtimes.first?.hint, 'two boots on the same pinned logins report the same no-action row')

        // The first task (owner round 37): Explain this project, read-only, on the account the person picks.
        const firstThread = stepOf(first, 'harness/first-thread')
        assert.strictEqual(firstThread?.action?.operation, 'onboarding.explainRepo', 'one call opens the thread and asks the account')
      }),
    // Two full CLI boots (SQLite, every built-in) on a scratch home: seconds, not milliseconds.
    60_000,
  )
})
