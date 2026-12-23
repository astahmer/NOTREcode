import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Clock, Console, Effect, FileSystem, Path, Runtime, Schema, Stdio, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { Orchestrator } from '../test-remote/orchestrator.ts'

/**
 * `node --run check`: the three checks a change needs, in the order that makes the cheapest one speak first.
 *
 * Iterating runs only on what changed: `node --run typecheck` reads the packages a change can reach, `node --run lint:changed`
 * judges the files it touched against the same paths at the parent revision, and the tests are the ones the change selects
 * (`node --run test:select`, U1) or the ones importing a changed file (`vitest related`). Nothing joined the three, so the
 * answer to "is this change green?" was a command line every agent retyped slightly differently. This is that join: each
 * step is one `node --run` (or the vitest binary, never `pnpm run`, which reinstalls the workspace first — AGENTS Toolchain 5),
 * the run stops at the first red because the next step's output is noise while the one before it is broken, and the exit code
 * is the code of the red step itself.
 *
 * A machine with fleet workers configured sends the typecheck step to the fleet instead of running it here, and reports
 * its result as that command's: the step is never skipped, so the run is never green for a typecheck it did not run.
 *
 * The full set stays `pnpm run test` and `node --run typecheck:all`, which is what `node --run land` runs before it pushes: a
 * change reads this while it is being written, not instead of the gate. One summary line per step (`ok typecheck 3.1 s`,
 * `red lint:changed: <first line>`), and `--json` prints the three outcomes for a script or an agent.
 *
 * The change is the whole stack since `fork_point(@ | main@origin)`, not `@` alone: an agent that committed its work and
 * sits on an empty `@` used to lint nothing and run the whole unit suite. `--working-copy` reads `@` alone, as before, and
 * a workspace with no `main@origin` falls back to it.
 */

/** The revset a stack is read from: where it left main, so commits main gained since are not this change's. */
const stackBase = 'fork_point(@ | main@origin)'

/** One check: the command that runs it, or the reason there is nothing to run. */
interface CheckStep {
  readonly name: string
  readonly command: ReadonlyArray<string>
  /** Set when the step has nothing to do: it is reported skipped, never spawned. */
  readonly skip?: string | undefined
}

/**
 * The three steps a change runs, from the workspace's own `scripts` and its changed paths. `test:select` is feature-detected
 * rather than imported (U1 lands it in `tooling/test-select`), so a repository without it still gets a third step: `vitest
 * related` over the paths `jj diff --name-only` prints, which is the focused test run AGENTS Toolchain 3 names.
 */
const checkSteps = (input: {
  readonly scripts: Readonly<Record<string, string | undefined>>
  readonly changed: ReadonlyArray<string>
  readonly vitest: string
  /** The revision the change is read against: the stack's fork point with main, or `@-` for the working copy alone. */
  readonly base: string
  /**
   * This machine sends its checks to the fleet: the typecheck step becomes `node --run test:remote -- typecheck`, because
   * a local one there is refused and a checker beside the agent threads it hosts is what that guard exists to stop.
   */
  readonly fleet: boolean
}): ReadonlyArray<CheckStep> => [
  { name: 'typecheck', command: Orchestrator.typecheckStep(input.fleet) },
  { name: 'lint:changed', command: ['node', '--run', 'lint:changed', '--', '--base', input.base] },
  input.scripts['test:select'] !== undefined
    ? { name: 'tests', command: ['node', '--run', 'test:select', '--', '--run', '--base', input.base] }
    : input.changed.length === 0
      ? { name: 'tests', command: [], skip: 'nothing changed, so nothing to select tests from' }
      : { name: 'tests', command: [input.vitest, 'related', ...input.changed, '--run'] },
]

/** What one step did: the summary line's shape, and the `--json` report's row. */
interface CheckOutcome {
  readonly step: string
  readonly status: 'ok' | 'red' | 'skipped'
  readonly millis: number
  readonly exit: number
  /** The first line a red step printed, or why a step was skipped. Empty when the step passed. */
  readonly detail: string
}

/** Seconds with one decimal: a step that takes 40 ms says `0.0 s` rather than borrowing a unit the reader has to convert. */
const seconds = (millis: number) => `${(millis / 1000).toFixed(1)} s`

/** One summary line per step: `ok typecheck 3.1 s`, `skip tests: <why>`, `red lint:changed: <first line>`. */
const summaryLine = (outcome: CheckOutcome): string => {
  if (outcome.status === 'ok') return `ok ${outcome.step} ${seconds(outcome.millis)}`
  if (outcome.status === 'skipped') return `skip ${outcome.step}: ${outcome.detail}`
  return `red ${outcome.step}: ${outcome.detail}`
}

interface Captured {
  readonly code: number
  readonly stdout: string
  readonly stderr: string
}

/**
 * The one line a red step is reported by. Stderr first because that is where a tool puts *why* it refused (typecheck's
 * failure message, lint's findings); stdout is the fallback for a step that only prints there; and a step that says nothing
 * at all is named by its exit code rather than by an empty line.
 */
const redLine = (captured: Captured): string => {
  const line = [...captured.stderr.split('\n'), ...captured.stdout.split('\n')].map(text => text.trim()).find(text => text !== '')
  return line ?? `exit ${captured.code}`
}

/** The parts this program's tests drive, and the only surface another caller should reach: no step spawns itself. */
export const Check = { steps: checkSteps, summaryLine, redLine }

/** A check this program cannot run at all: its own output is above, so only the way forward is left to say. */
class CheckFailed extends Schema.TaggedError<CheckFailed>()('CheckFailed', {
  message: Schema.String,
  hint: Schema.String,
  code: Schema.Int,
}) {
  override readonly [Runtime.errorExitCode] = this.code
  override readonly [Runtime.errorReported] = false
}

/** One process, captured whole; no `cwd` inherits the caller's, which is what `jj` needs to find the workspace. */
const capture = (input: { readonly command: string; readonly args: ReadonlyArray<string>; readonly cwd?: string | undefined }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const handle = yield* spawner.spawn(ChildProcess.make(input.command, [...input.args], { cwd: input.cwd }))
      const [code, stdout, stderr] = yield* Effect.all(
        [handle.exitCode, Stream.mkString(Stream.decodeText(handle.stdout)), Stream.mkString(Stream.decodeText(handle.stderr))],
        { concurrency: 'unbounded' },
      )

      return { code: Number(code), stdout, stderr } satisfies Captured
    }),
  )

/** A failure said out loud: `errorReported` is off, so the message and the way forward are this program's to print. */
const fail = Effect.fn('check-changed fail')(function* (failure: CheckFailed) {
  yield* Console.error(`check: ${failure.message}`)
  yield* Console.error(failure.hint)
  return yield* failure
})

const outsideWorkspace = (run: Captured) =>
  new CheckFailed({
    message: `\`jj root\` did not name a jj workspace: ${run.stderr.trim() === '' ? `exit ${run.code}` : run.stderr.trim()}`,
    hint: 'Run it inside a jj workspace, where it reads the changed paths the tests are selected from. `node --run lint:changed` needs the same workspace.',
    code: 1,
  })

/** The workspace's `manifest.scripts`: what decides whether the third step selects tests or falls back to `vitest related`. */
const Manifest = Schema.Struct({ scripts: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)) })

/**
 * Which vitest the fallback runs: the workspace's own when it has one installed, this checkout's otherwise. A jj workspace
 * checked out beside the repository shares no `node_modules`, so the second half is the common case and the first is a
 * workspace that installed its own.
 */
const vitestOf = Effect.fn('vitest of')(function* (input: { readonly root: string; readonly checkout: string }) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path

  const own = path.join(input.root, 'node_modules/.bin/vitest')
  return (yield* fs.exists(own)) ? own : path.join(input.checkout, 'node_modules/.bin/vitest')
})

const program = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const args = yield* (yield* Stdio.Stdio).args
  const json = args.includes('--json')
  const checkout = path.resolve(import.meta.dirname, '..', '..')

  const rooted = yield* capture({ command: 'jj', args: ['--no-pager', '--color=never', 'root'] })
  if (rooted.code !== 0) return yield* fail(outsideWorkspace(rooted))
  const root = rooted.stdout.trim()

  const manifestText = yield* fs.readFileString(path.join(root, 'package.json')).pipe(Effect.catchTag('PlatformError', () => Effect.succeed('')))
  const manifest = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Manifest))(manifestText).pipe(
    Effect.catchTag('SchemaError', () =>
      fail(
        new CheckFailed({
          message: `\`${path.join(root, 'package.json')}\` declares no \`scripts\` this program can read.`,
          hint: 'Run it from the repository it checks; the three steps come from that package.json.',
          code: 1,
        }),
      ),
    ),
  )
  const scripts = manifest.scripts ?? {}

  const forked = args.includes('--working-copy')
    ? undefined
    : yield* capture({ command: 'jj', args: ['--no-pager', '--color=never', 'log', '-r', stackBase, '--no-graph', '-T', 'commit_id'], cwd: root })
  const base = forked === undefined || forked.code !== 0 ? '@-' : forked.stdout.split('\n')[0]?.trim() || '@-'

  // Only the fallback reads the diff, and only it: `test:select` works out its own set from the same workspace.
  const changed =
    scripts['test:select'] !== undefined
      ? []
      : (yield* capture({ command: 'jj', args: ['--no-pager', '--color=never', 'diff', '--name-only', '--from', base, '--to', '@'], cwd: root })).stdout
          .split('\n')
          .map(line => line.trim())
          .filter(line => line !== '')

  const steps = checkSteps({ scripts, changed, vitest: yield* vitestOf({ root, checkout }), base, fleet: yield* Orchestrator.typechecksOnFleet(root) })
  const outcomes: Array<CheckOutcome> = []
  let stop = ''

  for (const step of steps) {
    if (stop !== '') {
      outcomes.push({ step: step.name, status: 'skipped', millis: 0, exit: 0, detail: `not run: ${stop} is red` })
    } else if (step.skip !== undefined) {
      outcomes.push({ step: step.name, status: 'skipped', millis: 0, exit: 0, detail: step.skip })
    } else {
      const [command = '', ...args] = step.command
      const started = yield* Clock.currentTimeMillis
      const run = yield* capture({ command, args, cwd: root })
      const millis = (yield* Clock.currentTimeMillis) - started
      // A step's output appears once it finishes, as the land's gates do: the run is sequential, so the order is the same.
      if (!json) {
        if (run.stdout.trim() !== '') yield* Console.log(run.stdout.trimEnd())
        if (run.stderr.trim() !== '') yield* Console.error(run.stderr.trimEnd())
      }
      outcomes.push(
        run.code === 0
          ? { step: step.name, status: 'ok', millis, exit: 0, detail: '' }
          : { step: step.name, status: 'red', millis, exit: run.code, detail: redLine(run) },
      )
      if (run.code !== 0) stop = step.name
    }
    const last = outcomes[outcomes.length - 1]
    if (!json && last !== undefined) yield* Console.log(summaryLine(last))
  }

  const red = outcomes.find(outcome => outcome.status === 'red')
  // The report is stdout's only job under `--json`, so the reason a run stopped goes to stderr and the report stays parseable.
  if (json) yield* Console.log(JSON.stringify({ outcomes }, null, 2))
  if (red === undefined) return
  return yield* fail(
    new CheckFailed({
      message: `stopped at ${red.step}: it exited ${red.exit}.`,
      hint: `Fix what \`${red.step}\` printed, then run \`node --run check\` again; the steps after it never ran.`,
      code: red.exit,
    }),
  )
})

if (import.meta.main) program.pipe(Effect.provide(NodeServices.layer), NodeRuntime.runMain)
