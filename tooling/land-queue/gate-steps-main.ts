import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Console, Effect, FileSystem, Runtime, Schema, Stdio } from 'effect'
import { GateSteps } from './gate-steps.ts'

const usage = `node tooling/land-queue/gate-steps-main.ts --changed <file> --deleted <file> [--toolchain-diff <file>] --oxlint-files <file>

Reads the batch's changed and deleted paths (one per line) and prints, as shell assignments for land-git.sh's eval,
the static steps they can reach: GATE_STEPS (the static steps to run), GATE_LINT_STEPS, GATE_LINT_SCOPED,
GATE_SYSTEM_ALWAYS and GATE_STEPS_NOTE. The files oxlint reads go to --oxlint-files. --toolchain-diff is the batch's diff
of ${GateSteps.oxlintVersionFiles.join(', ')}: when it leaves oxlint alone, oxlint reads the changed files only.
Without it, a change to one of them lints the whole tree.`

class UsageError extends Schema.TaggedError<UsageError>()('UsageError', { message: Schema.String }) {
  override readonly [Runtime.errorExitCode] = 2
  override readonly [Runtime.errorReported] = false
}

const quoted = (value: string) => `'${value.replaceAll("'", "'\\''")}'`

const program = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const args = yield* (yield* Stdio.Stdio).args
  const flag = (name: string) => {
    const value = args[args.indexOf(name) + 1]
    return args.includes(name) && value !== undefined && value !== ''
      ? Effect.succeed(value)
      : Effect.fail(new UsageError({ message: `missing ${name}\n\n${usage}` }))
  }
  const lines = (file: string) => Effect.map(fs.readFileString(file), text => text.split('\n').map(line => line.trim()))
  const changed = yield* lines(yield* flag('--changed'))
  const deleted = yield* lines(yield* flag('--deleted'))
  const oxlintMoved = args.includes('--toolchain-diff')
    ? GateSteps.oxlintMoved({ changed, diff: yield* fs.readFileString(yield* flag('--toolchain-diff')) })
    : undefined
  const plan = GateSteps.plan({ changed, deleted, oxlintMoved })
  yield* fs.writeFileString(yield* flag('--oxlint-files'), (plan.oxlintFiles ?? []).map(file => `${file}\n`).join(''))
  const bit = (value: boolean) => (value ? '1' : '0')
  yield* Console.log(
    [
      `GATE_STEPS=${quoted(plan.steps.join(' '))}`,
      `GATE_LINT_STEPS=${quoted(plan.lintSteps.join(','))}`,
      `GATE_LINT_SCOPED=${bit(plan.oxlintFiles !== undefined || plan.lintSteps.length < GateSteps.lintSteps.length)}`,
      `GATE_SYSTEM_ALWAYS=${bit(plan.systemAlways)}`,
      `GATE_STEPS_NOTE=${quoted(plan.why.join('; '))}`,
    ].join('\n'),
  )
})

if (import.meta.main)
  program.pipe(
    Effect.catchTag('UsageError', error => Console.error(error.message).pipe(Effect.andThen(Effect.fail(error)))),
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  )
