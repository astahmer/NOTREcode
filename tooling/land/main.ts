import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { installationHomeOf } from '@notrecode/runtime-contracts/cli-settings'
import { Cause, Clock, Config, Console, Effect, Exit, FileSystem, Option, Path, Ref, Schema, Stdio } from 'effect'
import { type GateOutcome, Gates, GatesFailed } from './gates.ts'
import { type BaseMove, type Commit, type Context, exitCodes, Land, type Prepared, StepRefused, trunk, trunkBookmark } from './jj.ts'
import { LandLockUnknown, withLock } from './queue.ts'
import { localHeavyWarning, planSelection } from './selection.ts'

/**
 * `node --run land -- <workspace> [test paths…] [--accept-flaky] [--no-push] [--keep-workspace] [--local-heavy]`
 * replaces `/tmp/notre-land-one.sh`: one lock, every jj write verified, generated files restored from main@origin and
 * regenerated once at the tip, every gate read structurally, and a push the tool proves with a fresh fetch before it
 * reports success. The system suite stays off this machine unless `--local-heavy` says otherwise.
 * A base that moves while the gates run is read again before the push, rebased onto, and only the gates whose own paths
 * the intervening commits touched run a second time.
 */

const usage =
  'Usage: node --run land -- <workspace> [test paths…] [--accept-flaky] [--no-push] [--keep-workspace] [--local-heavy] [--help]\n' +
  'Lands the commits above main@origin that `<workspace>@` holds, gated, then pushes main. The fast gates and the unit\n' +
  'tests run here; the system suite goes to the configured remote workers or stays with CI, unless --local-heavy runs it\n' +
  'on this machine. Exit codes: 1 no tip, ' +
  '2 conflicts, 3 bad description, 4 rebase, 5 push, 6 gates, 7 jj command, 8 usage.'

class LandUsage extends Schema.TaggedError<LandUsage>()('LandUsage', { message: Schema.String, hint: Schema.String }) {}

interface Options {
  readonly workspace: string
  readonly testFiles: ReadonlyArray<string>
  readonly acceptFlaky: boolean
  readonly push: boolean
  readonly removeWorkspace: boolean
  /** Run the system suite on this machine: off by default, because it loads the host for the whole land. */
  readonly localHeavy: boolean
}

const parseArgs = Effect.fn('args parse')(function* (args: ReadonlyArray<string>) {
  const positional = args.filter(argument => !argument.startsWith('--'))
  const workspace = positional[0]
  if (workspace === undefined) {
    return yield* new LandUsage({ message: 'Missing the agent workspace to land.', hint: usage })
  }

  return {
    workspace,
    testFiles: positional.slice(1),
    acceptFlaky: args.includes('--accept-flaky'),
    push: !args.includes('--no-push'),
    removeWorkspace: !args.includes('--keep-workspace'),
    localHeavy: args.includes('--local-heavy'),
  } satisfies Options
})

const formatError = (error: unknown): string => {
  if (error instanceof StepRefused) {
    return [`${error.step}: ${error.message}`, `  hint: ${error.hint}`, ...(error.detail === undefined ? [] : [indent(error.detail)])].join('\n')
  }
  if (error instanceof GatesFailed) {
    return [error.message, `  hint: ${error.hint}`, ...error.failures.map(failure => indent(failure))].join('\n')
  }
  if (error instanceof LandLockUnknown) return `${error.message}\n  hint: ${error.hint}`
  if (error instanceof LandUsage) return `${error.message}\n${error.hint}`
  if (error !== null && typeof error === 'object' && 'message' in error && typeof error.message === 'string') {
    const hint = 'hint' in error && typeof error.hint === 'string' ? `\n  hint: ${error.hint}` : ''
    const observed = 'observed' in error && typeof error.observed === 'string' ? `\n  observed: ${error.observed}` : ''
    return `${error.message}${hint}${observed}`
  }
  return String(error)
}

const indent = (text: string) =>
  text
    .split('\n')
    .map(line => `  ${line}`)
    .join('\n')

const scriptOf = Effect.fn('script of')(function* (fs: FileSystem.FileSystem, path: Path.Path, cwd: string, name: string) {
  const manifest = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Struct({ scripts: Schema.Record(Schema.String, Schema.String) })))(
    yield* fs.readFileString(path.join(cwd, 'package.json')),
  )

  return manifest.scripts[name]
})

/**
 * Whether a remote worker is configured: `NOTRECODE_TEST_REMOTE_WORKERS` names one or several, or the untracked workspace
 * `.notrecode/test-workers.json`, or the user-level `$NOTRECODE_HOME/test-workers.json`. Read before the gates so the land
 * knows which half of the suite it may run here.
 */
const remoteWorkersConfigured = Effect.fn('remote workers configured')(function* (context: Context) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const listed = yield* Config.String('NOTRECODE_TEST_REMOTE_WORKERS').pipe(Config.withDefault(''))
  if (listed.trim() !== '') return true
  if (yield* fs.exists(path.join(context.cwd, '.notrecode/test-workers.json'))) return true
  const notrecodeHome = yield* Config.String('NOTRECODE_HOME').pipe(Config.withDefault(''))
  const userHome = yield* Config.String('HOME').pipe(Config.withDefault(''))
  const home = installationHomeOf({ env: { NOTRECODE_HOME: notrecodeHome, HOME: userHome }, path })
  if (home === undefined) return false

  return yield* fs.exists(path.join(home, 'test-workers.json'))
})

/**
 * Regenerate the outputs the stack does not own. `node --run regen` (chunk A) once it exists; until then the three
 * commands the shell script ran, in the order that resolves the lockfile before the docs read the CLI.
 */
const regenerationCommands = Effect.fn('regeneration commands')(function* (fs: FileSystem.FileSystem, path: Path.Path, cwd: string) {
  const regen = yield* scriptOf(fs, path, cwd, 'regen')

  if (regen !== undefined) return [['node', '--run', 'regen']] satisfies ReadonlyArray<ReadonlyArray<string>>
  // Older stacks may not have the `regen` script yet; the same generated-path fence still applies.
  return [
    ['pnpm', 'install', '--lockfile-only', '--prefer-offline'],
    ['node', '--run', 'sdk:gen'],
    ['node', '--run', 'docs:build'],
  ] satisfies ReadonlyArray<ReadonlyArray<string>>
})

/** One pipeline step: a JSON line, and the failure re-raised with its own exit code. */
const trace = Effect.fn('land trace')(function* <A, E, R>(step: string, effect: Effect.Effect<A, E, R>, detail: (value: A) => string) {
  const started = yield* Clock.currentTimeMillis
  const exit = yield* Effect.exit(effect)
  const millis = (yield* Clock.currentTimeMillis) - started
  if (Exit.isFailure(exit)) {
    const error = Exit.isFailure(exit) ? Option.getOrUndefined(Cause.findErrorOption(exit.cause)) : undefined
    yield* Land.report(step, false, millis, formatError(error).split('\n')[0] ?? '')
    return yield* Effect.failCause(exit.cause)
  }
  yield* Land.report(step, true, millis, detail(exit.value))

  return exit.value
})

const regenerate = Effect.fn('land regenerate')(function* (context: Context, tip: Commit) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const commands = yield* regenerationCommands(fs, path, context.cwd)
  for (const command of commands) {
    const [name = '', ...args] = command
    const result = yield* Gates.runCommand({ command: name, args, cwd: context.cwd, env: context.env, timeout: '900 seconds' })
    if (result.code !== 0 || result.timedOut) {
      return yield* new StepRefused({
        step: 'regen',
        code: exitCodes.gates,
        message: `${command.join(' ')} exited ${result.code}${result.timedOut ? ' (timed out)' : ''}.`,
        hint: 'Run it by hand in the land workspace and fix what it reports; generated files are never merged by hand.',
        detail: (result.stderr === '' ? result.stdout : result.stderr).trim().split('\n').slice(-8).join('\n'),
      })
    }
  }
  return yield* Land.foldRegeneratedOutput(context, tip.changeId)
})

const summarize = (input: {
  readonly outcomes: ReadonlyArray<GateOutcome>
  readonly flaky: ReadonlyArray<string>
  readonly prepared: Prepared
  readonly published: boolean
  readonly workspace: string
  readonly millis: number
  readonly moved?: { readonly base: string; readonly paths: number; readonly reran: ReadonlyArray<string> } | undefined
}) => {
  const gates = input.outcomes.map(outcome => `${outcome.name}${outcome.ok ? '' : '✗'}`).join(' ')
  const seconds = (input.millis / 1000).toFixed(1)
  const flaky = input.flaky.length === 0 ? '' : ` · FLAKY_UNDER_LOAD accepted: ${input.flaky.join(', ')}`
  const push = input.published ? ' · pushed' : ' · NOT pushed (--no-push)'
  const rebased =
    input.moved === undefined
      ? ''
      : ` · ${trunk} moved to ${input.moved.base.slice(0, 12)} (${input.moved.paths} path(s) touched), reran ${input.moved.reran.join(', ')}`
  return `land: ${input.workspace} · ${input.prepared.stack.length} commit(s) at ${input.prepared.tip.changeId} · ${seconds} s · ${gates}${flaky}${rebased}${push}`
}

/** After a verified push only: forget the agent workspace, then delete its folder (fail closed on any doubt). */
const removeLandedWorkspace = Effect.fn('landed workspace remove')(function* (context: Context, workspace: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const listed = yield* Land.workspaces(context)
  const holder = listed.find(entry => entry.name === workspace)
  if (holder === undefined) {
    yield* Console.error(`land: workspace ${workspace} is not listed; leaving its folder alone.`)
    return
  }
  const real = (directory: string) => fs.realPath(directory).pipe(Effect.catchTag('PlatformError', () => Effect.succeed('')))
  const expected = path.join(path.dirname(yield* real(context.cwd)), Land.agentFolder(workspace))
  const actual = yield* real(holder.root)
  if (actual === '' || path.resolve(actual) !== path.resolve(expected)) {
    yield* Console.error(`land: ${holder.root} is not ${expected} (not created by this tooling); leaving it in place.`)
    return
  }
  yield* Land.forgetWorkspace(context, workspace)
  yield* fs.remove(actual, { recursive: true, force: true })
})

/**
 * `owned` is the working copy the land itself checked out, set after every checkout and fold: a refused run abandons it
 * only while it is still that change and still empty.
 */
const land = Effect.fn('land land')(
  function* (options: Options, context: Context, owned: Ref.Ref<string>) {
    const claimCheckout = Effect.flatMap(Land.changeIdOf(context, '@'), id => Ref.set(owned, id))
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const started = yield* Clock.currentTimeMillis
    yield* Land.fetchMain(context)
    const prepared = yield* trace(
      'prepare',
      Land.prepareStack(context, options.workspace),
      value => `${value.stack.length} commit(s), ${value.restored.length} generated file(s) restored`,
    )
    yield* trace('checkout', Land.checkoutTip(context, prepared.tip.changeId), () => `@ on ${prepared.tip.changeId}, empty`)
    yield* claimCheckout
    let regenerated = yield* trace('regen', regenerate(context, prepared.tip), changed => `${changed.length} file(s) folded into the tip`)
    yield* claimCheckout
    const changedFiles = yield* Land.changedPaths(context, `main@origin..${prepared.tip.changeId}`)
    const regen = yield* scriptOf(fs, path, context.cwd, 'regen')
    const base = yield* Land.mainAtOrigin(context)
    if (options.localHeavy) yield* Console.error(localHeavyWarning)
    const selection = planSelection({ localHeavy: options.localHeavy, workersConfigured: yield* remoteWorkersConfigured(context) })
    const gateInput = {
      cwd: context.cwd,
      env: context.env,
      files: options.testFiles,
      changedFiles,
      acceptFlaky: options.acceptFlaky,
      selection,
      budgetRange: { base, tip: yield* Land.commitIdOf(context, prepared.tip.changeId) },
      regen: regen !== undefined,
    }
    const gates = yield* trace('gates', Gates.runAll(gateInput), value =>
      value.outcomes.map(outcome => `${outcome.name}:${outcome.ok ? 'ok' : 'fail'}`).join(' '),
    )
    let proved = gates
    let moved: BaseMove | undefined = undefined
    let reran: ReadonlyArray<string> = []
    if (options.push) {
      // The base was read before the gates ran, and a land takes tens of minutes: read it again before pushing anything.
      moved = yield* trace('base', Land.refetchBase(context, { tip: prepared.tip.changeId, since: base }), value =>
        value.moved ? `main@origin moved to ${value.base}, ${value.changed.length} path(s) touched` : 'main@origin did not move',
      )
      if (moved.moved) {
        reran = Gates.reusable({ previous: gates.outcomes, movedPaths: moved.changed, declared: Gates.gateList(gateInput) }).rerun
        if (reran.some(name => name === 'regen' || name === 'docs' || name === 'sdk')) {
          // A rebase leaves the working copy where the previous fold put it; a regeneration folds through an empty child.
          if ((yield* Land.changeIdOf(context, '@')) === prepared.tip.changeId) {
            yield* trace('checkout', Land.checkoutTip(context, prepared.tip.changeId), () => `@ on ${prepared.tip.changeId}, empty`)
            yield* claimCheckout
          }
          regenerated = yield* trace('regen', regenerate(context, prepared.tip), changed => `${changed.length} file(s) folded into the tip`)
          yield* claimCheckout
        }
        proved = yield* trace(
          'gates',
          Gates.runAgain({
            ...gateInput,
            budgetRange: { base: moved.base, tip: yield* Land.commitIdOf(context, prepared.tip.changeId) },
            previous: gates.outcomes,
            movedPaths: moved.changed,
          }),
          value => value.outcomes.map(outcome => `${outcome.name}:${outcome.ok ? 'ok' : 'fail'}`).join(' '),
        )
      }
      yield* trace('bookmark', Land.setBookmark(context, trunkBookmark, prepared.tip.changeId), () => `${trunkBookmark} -> ${prepared.tip.changeId}`)
      const pushed = yield* trace('push', Land.pushBookmark(context, trunkBookmark), result => `jj git push exited ${result.code}`)
      yield* trace('publish', Land.verifyPushed(context, { tip: prepared.tip.changeId }), () => `${trunkBookmark}@origin = tip`)
      if (pushed.code !== 0) {
        yield* Console.error(`land: jj git push exited ${pushed.code}, but the remote holds the tip (${pushed.stderr.trim()}).`)
      }
    }
    if (options.push && options.removeWorkspace) yield* removeLandedWorkspace(context, options.workspace)
    const millis = (yield* Clock.currentTimeMillis) - started
    yield* Console.log(
      summarize({
        outcomes: proved.outcomes,
        flaky: proved.flaky,
        prepared,
        published: options.push,
        workspace: options.workspace,
        millis,
        moved: moved?.moved === true ? { base: moved.base, paths: moved.changed.length, reran } : undefined,
      }),
    )
    if (regenerated.length === 0) yield* Console.log('land: the regeneration changed nothing at the tip.')

    return proved.flaky
  },
  (effect, _options, context, owned) =>
    Effect.onError(effect, () => Effect.flatMap(Ref.get(owned), id => (id === '' ? Effect.void : Effect.ignore(Land.releaseOwnCheckout(context, id))))),
)

const program = Effect.gen(function* () {
  const path = yield* Path.Path
  const args = yield* (yield* Stdio.Stdio).args
  if (args.includes('--help') || args.includes('-h')) {
    yield* Console.log(usage)
    return
  }
  const options = yield* parseArgs(args)
  const cwd = path.resolve('.')
  // Resolve the workspace root from jj, then pin every later call to it with `-R`: a shell sitting somewhere else in the
  // tree (or another checkout) cannot make the land snapshot, restore or rewrite a repository it was not given.
  const root = yield* Land.repositoryRoot({ cwd })
  const sharedJj = yield* Land.sharedJjDirectory({ cwd })
  const rootSharedJj = yield* Land.sharedJjDirectory({ cwd: root })
  if (path.resolve(sharedJj) !== path.resolve(rootSharedJj)) {
    return yield* new StepRefused({
      step: 'setup',
      code: exitCodes.usage,
      message: `Refusing to land: ${cwd} and ${root} belong to different repositories (${sharedJj} against ${rootSharedJj}).`,
      hint: 'Run the tool from the workspace it should land, or pass that workspace as the argument.',
    })
  }
  const context: Context = { cwd: root, root }
  yield* withLock({ directory: sharedJj, label: `land ${options.workspace} (${cwd})` }, lock =>
    Effect.gen(function* () {
      if (lock.waitedMillis > 0) yield* Console.error(`land: waited ${(lock.waitedMillis / 1000).toFixed(1)} s for the land lock.`)
      yield* land(options, context, yield* Ref.make(''))
    }),
  )
})

// Print the recovery hint with the message; the default error log shows a stack unlike anything a lead can act on.
NodeRuntime.runMain(
  program.pipe(
    Effect.tapError(error => Console.error(`\n${formatError(error)}\n`)),
    Effect.provide(NodeServices.layer),
  ),
  {
    disableErrorReporting: true,
    teardown: (exit, onExit) => {
      const error = Exit.isFailure(exit) ? Option.getOrUndefined(Cause.findErrorOption(exit.cause)) : undefined
      const code = Exit.isSuccess(exit) ? 0 : error instanceof LandUsage ? exitCodes.usage : Land.exitCodeOf(error)
      onExit(code)
    },
  },
)
