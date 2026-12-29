import { TestSelectCore } from '@notrecode/project-checks/test-select'
import { Cause, Config, Console, Effect, Path } from 'effect'
import { ChildProcess } from 'effect/process'
import { PreflightStamp } from '../preflight/stamp.ts'
import { type Ending, ending } from './after.ts'
import { ChangedFiles } from './changed.ts'
import { detached, detachedUsage, detachedVerbs } from './detached-main.ts'
import { RemoteTestFailure } from './failure.ts'
import { allowLocalFrom, fromSelection, localSteps, parseRequest, queuedRuns, routeWithoutWorkers, type TestRequest, usage } from './route.ts'

const sshHint = 'Check `ssh <host> true`, then the worker setup in verification/README.md.'

/** No worker answered: by default refuse with the workers tried and how to retry; only an explicit opt-in runs here. */
const runHere = Effect.fn('remote tests local fallback')(function* (input: {
  readonly request: TestRequest
  readonly reason: string
  readonly workersTried: ReadonlyArray<string>
  readonly contextHint?: string | undefined
  readonly allowLocal: boolean
  readonly root: string
}) {
  const route = routeWithoutWorkers({
    request: input.request,
    reason: input.reason,
    workersTried: input.workersTried,
    contextHint: input.contextHint,
    allowLocal: input.allowLocal,
  })
  if (route._tag === 'Refuse') return yield* new RemoteTestFailure({ message: route.message, hint: route.hint })
  yield* Console.error(route.note)
  let exitCode = 0
  for (const step of localSteps(input.request)) {
    const child = yield* ChildProcess.make(step.binary, [...step.args], {
      cwd: input.root,
      // The opt-in that led here, for the child's own guard (`tooling/vitest/full-run-guard.ts`): Vitest takes no `--allow-local`.
      env: { NOTRECODE_TEST_REMOTE_ALLOW_LOCAL: '1' },
      extendEnv: true,
      stdin: 'ignore',
      stdout: 'inherit',
      stderr: 'inherit',
    })
    const code = Number(yield* child.exitCode)
    yield* Console.error(`[local] ${step.label} exited ${code}`)
    if (exitCode === 0) exitCode = code
  }

  return exitCode
})

const selectFailure = (failure: { readonly message: string; readonly hint?: string }) =>
  new RemoteTestFailure({ message: failure.message, hint: failure.hint ?? 'Run `node --run test:select` here to see why the selection cannot be read.' })

/** `--changed`: the unit files the workspace's change needs, and what was left out of them. */
const selectChanged = Effect.fn('remote tests select')(function* (input: { readonly request: TestRequest; readonly root: string }) {
  const changed = yield* ChangedFiles.of({ root: input.root, guards: 'touched' }).pipe(Effect.mapError(selectFailure))
  const chosen = fromSelection({ request: input.request, files: changed.files })
  yield* Console.error(chosen.note)

  return { request: chosen.request, left: changed.left, seconds: changed.seconds }
})

/** The preflight's test plan: the unit files the change needs, cut as a landing gate cuts them, plus every tree guard. */
const gatePlan = Effect.fn('remote tests preflight plan')(function* (root: string) {
  const { files: selected, left, seconds } = yield* ChangedFiles.of({ root, guards: 'all' }).pipe(Effect.mapError(selectFailure))
  const picked = TestSelectCore.treeGuardsIn(selected)
  const guards = picked.length > 0 ? picked : TestSelectCore.treeGuardsIn(yield* TestSelectCore.unitFiles(root).pipe(Effect.mapError(selectFailure)))
  const files = [...new Set([...selected, ...guards])]
  const note = `[preflight] the gate's test plan: ${String(files.length)} unit files, ${String(guards.length)} of them tree guards`

  return { files, guards, note, left, seconds }
})

/** The small check chooses its files on the host (`tooling/preflight/nearby.ts`), so nothing is selected here. */
const smallPlan = { files: [], guards: [], note: undefined, left: undefined, seconds: {} }

/**
 * What a line passes before it is queued, on the line merged onto main@origin: the tree its stamp names. The small check,
 * or with `--full` every static landing check and the gate's test plan. On 2026-12-24 the full one, then the only one,
 * took half of the hosts' time, for checks the gate then ran again.
 */
const preflight = Effect.fn('remote tests preflight')(function* (input: { readonly request: TestRequest; readonly root: string }) {
  const { root } = input
  // Read before anything else: a line that conflicts with main stops here, and one edited during the run cannot borrow its verdict.
  const line = yield* PreflightStamp.merge(root)
  const tested = `line ${line.commit.slice(0, 12)} merged onto main@origin ${line.base.slice(0, 12)}`
  const full = input.request.full === true
  const plan = full ? yield* gatePlan(root) : smallPlan
  if (plan.note !== undefined) yield* Console.error(plan.note)
  yield* Console.error(`[preflight] testing ${tested}`)
  const identity = yield* PreflightStamp.identify({ root, plan: { ...plan, steps: full ? PreflightStamp.fullSteps : ['precheck'] }, line })
  const files = plan.files.length === 0 ? plan.files : yield* PreflightStamp.present({ root, tree: identity.tree, files: plan.files })
  if (files.length < plan.files.length)
    yield* Console.error(`[preflight] ${String(plan.files.length - files.length)} of them no longer exist on main@origin and are left out`)
  const steps = !full ? ['precheck'] : files.length === 0 ? ['preflight'] : ['unit', 'preflight']
  const ends: Ending = { _tag: 'preflight', tested, identity, steps, full, left: plan.left }
  const code = yield* detached({ runs: queuedRuns({ ...input.request, files }, plan.seconds), note: plan.left, merged: identity, ending: ends }).pipe(
    Effect.catchTag('NoHostTakesIt', none =>
      runHere({ request: input.request, reason: none.message, workersTried: none.tried, contextHint: none.hint, allowLocal: false, root }),
    ),
  )

  return yield* ending(ends, code)
})

/**
 * The one check of a line with code before its handover (`tooling/preflight/handover.ts`), on the line merged onto
 * main@origin as the preflight is. It leaves no stamp: the stamp vouches for the preflight's plan.
 */
const handover = Effect.fn('remote tests handover')(function* (input: { readonly request: TestRequest; readonly root: string }) {
  const { request, root } = input
  const line = yield* PreflightStamp.merge(root)
  const tested = `line ${line.commit.slice(0, 12)} merged onto main@origin ${line.base.slice(0, 12)}`
  yield* Console.error(`[handover] testing ${tested}`)
  const ends: Ending = { _tag: 'handover', tested }
  const code = yield* detached({ runs: queuedRuns(request), merged: line, ending: ends }).pipe(
    Effect.catchTag('NoHostTakesIt', none =>
      runHere({ request, reason: none.message, workersTried: none.tried, contextHint: none.hint, allowLocal: false, root }),
    ),
  )

  return yield* ending(ends, code)
})

const run = Effect.fn('test:remote')(function* (words: ReadonlyArray<string>) {
  const args = words.filter((arg, at) => !(at === 0 && arg === '--'))
  if (detachedVerbs.includes(args[0] ?? '')) return yield* detached(args)
  const parsedRequest = parseRequest(args)
  if (parsedRequest._tag === 'Help') return yield* Console.log(`${usage}\n\n${detachedUsage}`).pipe(Effect.as(0))
  if (parsedRequest._tag === 'Usage') return yield* new RemoteTestFailure({ message: parsedRequest.message, hint: usage })
  const path = yield* Path.Path
  const root = path.resolve('.')
  const { changed, ...asked } = parsedRequest
  if (asked.report !== undefined) return yield* detached({ report: asked.report, fresh: asked.fresh === true })
  if (asked.project === 'handover') return yield* handover({ request: asked, root })
  if (asked.project === 'preflight') return yield* preflight({ request: asked, root })
  const { request, left, seconds } = changed ? yield* selectChanged({ request: asked, root }) : { request: asked, left: undefined, seconds: {} }
  if (request.project === 'none' && !request.typecheck) return 0
  const allowed = yield* Config.String('NOTRECODE_TEST_REMOTE_ALLOW_LOCAL').pipe(Config.withDefault(''))
  const allowLocal = allowLocalFrom({ flag: request.allowLocal, env: allowed })
  const ends: Ending = { _tag: 'plain', left }
  const code = yield* detached({ runs: queuedRuns(request, seconds), note: left, ending: ends }).pipe(
    Effect.catchTag('NoHostTakesIt', none => runHere({ request, reason: none.message, workersTried: none.tried, contextHint: none.hint, allowLocal, root })),
  )

  return yield* ending(ends, code)
})

/** The words after `node --run test:remote`, to their exit code; a failure has said what to do next. */
export const testRemote = (words: ReadonlyArray<string>) =>
  run(words).pipe(
    Effect.scoped,
    // The entry reports nothing itself, so a crash would end this command without a word.
    Effect.tapDefect(defect => Console.error(Cause.pretty(Cause.die(defect)))),
    Effect.tapError(error => Console.error('hint' in error ? `${error.message}\n${error.hint}` : `${error.message}\n${sshHint}`)),
  )
