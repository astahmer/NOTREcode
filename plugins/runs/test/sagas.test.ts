import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { invoke, Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Deferred, Effect, Fiber, Ref, Schedule, Schema } from 'effect'
import { TestClock } from 'effect/testing'
import { activity, awaitApproval, runChild, runKind } from '../src/authoring.ts'
import {
  recoverRuns,
  runsApprove,
  runsCancel,
  runsChildren,
  runsCompensate,
  runsGet,
  runsReject,
  runsRetry,
  runsSkip,
  runsStart,
  runsTimeline,
} from '../src/index.ts'
import { fileLines, fixtureAppend, LinesInput, platform, restart, scratch } from './fixtures.ts'

const AppendResult = Schema.Struct({ idempotencyKey: Schema.String, outcome: Schema.Literals(['appended', 'reconciled']) })

class StepFailed extends Schema.TaggedError<StepFailed>()('StepFailed', { message: Schema.String }) {}

const SagaInput = Schema.Struct({
  path: Schema.String,
  steps: Schema.Array(Schema.String),
  failAt: Schema.optionalKey(Schema.String),
  approvalAfter: Schema.optionalKey(Schema.String),
})

/** One compensable append per step (its undo appends `undo:<step>`); `failAt` fails that step, `approvalAfter` parks after one. */
const sagaBody = (input: typeof SagaInput.Type) =>
  Effect.gen(function* () {
    let done = 0
    for (const step of input.steps) {
      yield* activity(
        `step:${step}`,
        ({ idempotencyKey }) =>
          Effect.gen(function* () {
            if (step === input.failAt) return yield* new StepFailed({ message: `${step} broke` })
            return yield* invoke(fixtureAppend, { path: input.path, line: step, idempotencyKey })
          }),
        {
          output: AppendResult,
          compensate: (_, context) => invoke(fixtureAppend, { path: input.path, line: `undo:${step}`, idempotencyKey: context.idempotencyKey }),
        },
      )
      done++
      if (step === input.approvalAfter) yield* awaitApproval(`continue after ${step}?`)
    }

    return { done }
  })

const Done = Schema.Struct({ done: Schema.Number })

/** One activity whose undo is two journaled steps; each writes `:cut-off` when an earlier process may have run it. */
const undoListBody = (input: { readonly path: string }) =>
  Effect.gen(function* () {
    const undo = (line: string) => (_: typeof AppendResult.Type, context: { readonly idempotencyKey: string; readonly cutOff: boolean }) =>
      invoke(fixtureAppend, { path: input.path, line: context.cutOff ? `${line}:cut-off` : line, idempotencyKey: context.idempotencyKey })
    yield* activity('work', ({ idempotencyKey }) => invoke(fixtureAppend, { path: input.path, line: 'work', idempotencyKey }), {
      output: AppendResult,
      compensate: [{ undo: undo('undo:1') }, { undo: undo('undo:2') }],
    })

    return yield* new StepFailed({ message: 'broke after its work' })
  })

/** Work whose two undos cannot tell whether they happened: one an earlier process may have run asks a person first. */
const undoAsksBody = (input: { readonly path: string }) =>
  Effect.gen(function* () {
    const undo = (line: string) => ({
      undo: (_: typeof AppendResult.Type, context: { readonly idempotencyKey: string; readonly cutOff: boolean }) =>
        context.cutOff
          ? Effect.fail(new StepFailed({ message: `${line} may already have happened` }))
          : invoke(fixtureAppend, { path: input.path, line, idempotencyKey: context.idempotencyKey }),
    })
    yield* activity('work', ({ idempotencyKey }) => invoke(fixtureAppend, { path: input.path, line: 'work', idempotencyKey }), {
      output: AppendResult,
      compensate: [undo('undo:1'), undo('undo:2')],
    })

    return yield* new StepFailed({ message: 'broke after its work' })
  })

/** One write by a plugin that says whether it may run twice; it writes `asked` when it is told its outcome was lost. */
const policyPlugin = (repeatable: boolean) =>
  definePlugin({
    id: 'fixture-policy',
    version: '1.0.0',
    setup: Effect.succeed(
      runKind({
        kind: 'fixture.policy',
        description: 'One append that may or may not run twice.',
        input: Schema.Struct({ path: Schema.String }),
        output: AppendResult,
        run: input =>
          activity('write', ({ idempotencyKey, cutOff }) => invoke(fixtureAppend, { path: input.path, line: cutOff ? 'asked' : 'write', idempotencyKey }), {
            output: AppendResult,
            repeatable,
          }),
      }),
    ),
  })

const ParentInput = Schema.Struct({ path: Schema.String, lines: Schema.Array(Schema.String), failAfterChild: Schema.optionalKey(Schema.Boolean) })

const FlakyInput = Schema.Struct({ failures: Schema.Number, hangFirst: Schema.optionalKey(Schema.Boolean) })

/** Saga, nested and flaky run kinds over the fixture append; `attempts` counts the flaky activity's attempts across restarts. */
const sagaPlugin = (attempts: Ref.Ref<number>) =>
  definePlugin({
    id: 'fixture-sagas',
    version: '1.0.0',
    setup: Effect.succeed([
      ...runKind({
        kind: 'fixture.saga',
        description: 'Compensable appends; opts in to compensating a failure on its own.',
        input: SagaInput,
        output: Done,
        compensateOn: ['failed', 'cancelled'],
        run: sagaBody,
      }),
      ...runKind({
        kind: 'fixture.saga-manual',
        description: 'Compensable appends with the default compensateOn: only a cancel compensates on its own, so a failure stays retryable.',
        input: SagaInput,
        output: Done,
        run: sagaBody,
      }),
      ...runKind({
        kind: 'fixture.undo-list',
        description: 'One append with a two-step undo, then a failure.',
        input: Schema.Struct({ path: Schema.String }),
        output: Done,
        compensateOn: ['failed'],
        run: undoListBody,
      }),
      ...runKind({
        kind: 'fixture.undo-asks',
        description: 'One append whose two undos ask a person when they may already have happened.',
        input: Schema.Struct({ path: Schema.String }),
        output: Done,
        compensateOn: ['failed'],
        run: undoAsksBody,
      }),
      ...runKind({
        kind: 'fixture.parent',
        description: 'Runs fixture.lines as a child, then appends `parent:done`.',
        input: ParentInput,
        output: Schema.Struct({ childAppended: Schema.Number }),
        run: input =>
          Effect.gen(function* () {
            const child = yield* runChild(
              'fixture.lines',
              { path: input.path, lines: input.lines },
              { input: LinesInput, output: Schema.Struct({ appended: Schema.Number }) },
            )
            yield* activity('parent:done', ({ idempotencyKey }) => invoke(fixtureAppend, { path: input.path, line: 'parent:done', idempotencyKey }), {
              output: AppendResult,
            })

            return { childAppended: child.appended }
          }),
      }),
      ...runKind({
        kind: 'fixture.saga-parent',
        description: 'Runs a compensable saga as a child, then fails: compensating the parent undoes the child.',
        input: ParentInput,
        output: Done,
        compensateOn: ['failed', 'cancelled'],
        run: input =>
          Effect.gen(function* () {
            const child = yield* runChild('fixture.saga', { path: input.path, steps: input.lines }, { input: SagaInput, output: Done })
            if (input.failAfterChild === true) yield* new StepFailed({ message: 'parent broke after its child' })

            return child
          }),
      }),
      ...runKind({
        kind: 'fixture.flaky',
        description: 'One activity that fails (or hangs) on its first attempts, with a timeout and a retry schedule.',
        input: FlakyInput,
        output: Schema.Struct({ attempt: Schema.Number }),
        run: input =>
          activity(
            'flaky',
            Effect.gen(function* () {
              const attempt = yield* Ref.updateAndGet(attempts, count => count + 1)
              if (attempt === 1 && input.hangFirst === true) return yield* Effect.never
              if (attempt <= input.failures) return yield* new StepFailed({ message: `attempt ${attempt} failed` })

              return { attempt }
            }),
            { output: Schema.Struct({ attempt: Schema.Number }), timeout: '1 second', retry: Schedule.recurs(2) },
          ),
      }),
    ]),
  })

/** Holds the append of `line` open until released; `reached` resolves once it is in flight. */
const gate = (line: string) =>
  Effect.gen(function* () {
    const reached = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()

    const plugin = definePlugin({
      id: 'gate',
      version: '1.0.0',
      setup: Effect.succeed([
        contribute(fixtureAppend).around({
          name: 'gate',
          band: 'outermost',
          wrap: next => input =>
            input.line === line ? Effect.andThen(Effect.andThen(Deferred.succeed(reached, undefined), Deferred.await(release)), next(input)) : next(input),
        }),
      ]),
    })
    return { plugin, reached: Deferred.await(reached) }
  })

const linesOf = (file: string) => Effect.map(fileLines(file), lines => lines.map(line => line.split('\t')[1]))

describe('sagas: compensation of committed activities', () => {
  it.live('a failed run undoes its committed activities newest first, once; it cannot be retried afterwards', () =>
    Effect.gen(function* () {
      const { db, file } = yield* scratch
      const attempts = yield* Ref.make(0)
      yield* restart({
        db,
        plugins: [sagaPlugin(attempts)],
        use: session =>
          Effect.gen(function* () {
            const run = yield* session.kernel.invoke(runsStart, {
              kind: 'fixture.saga',
              input: { path: file, steps: ['A', 'B', 'C'], failAt: 'C' },
              runId: 'saga-1',
            })
            assert.strictEqual(run.state, 'failed')
            assert.deepStrictEqual(run.compensation, { state: 'done', error: null })
            assert.deepStrictEqual(yield* linesOf(file), ['A', 'B', 'undo:B', 'undo:A'])
            const again = yield* session.kernel.invoke(runsCompensate, { runId: 'saga-1', confirm: true })
            assert.deepStrictEqual(again.compensation, { state: 'done', error: null })
            assert.deepStrictEqual(session.appended(), ['A:appended', 'B:appended', 'undo:B:appended', 'undo:A:appended'], 'a second compensate runs nothing')
            const retry = yield* Effect.flip(session.kernel.invoke(runsRetry, { runId: 'saga-1' }))
            assert.strictEqual(retry._tag, 'RunStateConflict')
            const timeline = yield* session.kernel.invoke(runsTimeline, { runId: 'saga-1' })
            const steps = timeline.entries
              .filter(entry => entry.kind === 'activity' || entry.kind === 'compensation')
              .map(entry => `${entry.name}:${entry.status}`)
            assert.deepStrictEqual(steps, [
              'step:A:committed',
              'step:B:committed',
              'step:C:failed',
              'saga:done',
              'compensate:step:B:committed',
              'compensate:step:A:committed',
            ])
          }),
      })
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.live('a crash inside a list of undos repeats none that finished, and tells the one it cut off', () =>
    Effect.gen(function* () {
      const { db, file } = yield* scratch
      const attempts = yield* Ref.make(0)
      const held = yield* gate('undo:2')
      yield* restart({
        db,
        plugins: [sagaPlugin(attempts), held.plugin],
        use: session =>
          Effect.gen(function* () {
            const run = yield* Effect.forkChild(session.kernel.invoke(runsStart, { kind: 'fixture.undo-list', input: { path: file }, runId: 'saga-list' }))
            yield* held.reached
            yield* Fiber.interrupt(run)
          }),
      })
      yield* restart({
        db,
        plugins: [sagaPlugin(attempts), (yield* gate('none')).plugin],
        use: session => recoverRuns().pipe(Effect.provideService(Kernel, session.kernel)),
      })
      assert.deepStrictEqual(yield* linesOf(file), ['work', 'undo:1', 'undo:2:cut-off'])
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.live('an undo that was cut off asks once: the next runs.compensate runs it and the ones after it', () =>
    Effect.gen(function* () {
      const { db, file } = yield* scratch
      const attempts = yield* Ref.make(0)
      const held = yield* gate('undo:1')
      yield* restart({
        db,
        plugins: [sagaPlugin(attempts), held.plugin],
        use: session =>
          Effect.gen(function* () {
            const run = yield* Effect.forkChild(session.kernel.invoke(runsStart, { kind: 'fixture.undo-asks', input: { path: file }, runId: 'saga-asks' }))
            yield* held.reached
            yield* Fiber.interrupt(run)
          }),
      })
      yield* restart({
        db,
        plugins: [sagaPlugin(attempts), (yield* gate('none')).plugin],
        use: session =>
          Effect.gen(function* () {
            yield* recoverRuns().pipe(Effect.provideService(Kernel, session.kernel))
            const asked = yield* session.kernel.invoke(runsGet, { runId: 'saga-asks' })
            assert.strictEqual(asked.compensation?.state, 'failed')
            assert.include(asked.compensation?.error ?? '', 'may already have happened')

            const continued = yield* session.kernel.invoke(runsCompensate, { runId: 'saga-asks', confirm: true })
            assert.strictEqual(continued.compensation?.state, 'done')
          }),
      })
      assert.deepStrictEqual(yield* linesOf(file), ['work', 'undo:1', 'undo:2'])
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  for (const [before, after, written] of [
    [true, true, 'write'],
    [true, false, 'asked'],
    [false, true, 'asked'],
  ] as const)
    it.live(`a write cut off while repeatable: ${before}, resumed while repeatable: ${after}, is told so unless both hold`, () =>
      Effect.gen(function* () {
        const { db, file } = yield* scratch
        const held = yield* gate('write')
        yield* restart({
          db,
          plugins: [policyPlugin(before), held.plugin],
          use: session =>
            Effect.gen(function* () {
              const run = yield* Effect.forkChild(session.kernel.invoke(runsStart, { kind: 'fixture.policy', input: { path: file }, runId: 'policy' }))
              yield* held.reached
              yield* Fiber.interrupt(run)
            }),
        })
        yield* restart({
          db,
          plugins: [policyPlugin(after), (yield* gate('none')).plugin],
          use: session => recoverRuns().pipe(Effect.provideService(Kernel, session.kernel)),
        })
        assert.deepStrictEqual(yield* linesOf(file), [written])
      }).pipe(Effect.scoped, Effect.provide(platform)),
    )

  it.live('a crash mid-saga: the next process continues it at boot without undoing a step twice', () =>
    Effect.gen(function* () {
      const { db, file } = yield* scratch
      const attempts = yield* Ref.make(0)
      const held = yield* gate('undo:A')
      yield* restart({
        db,
        plugins: [sagaPlugin(attempts), held.plugin],
        use: session =>
          Effect.gen(function* () {
            const run = yield* Effect.forkChild(
              session.kernel.invoke(runsStart, { kind: 'fixture.saga', input: { path: file, steps: ['A', 'B', 'C'], failAt: 'C' }, runId: 'saga-2' }),
            )
            yield* held.reached
            assert.deepStrictEqual(session.appended(), ['A:appended', 'B:appended', 'undo:B:appended'])
            yield* Fiber.interrupt(run)
          }),
      })
      const idle = yield* gate('none')
      const recovered = yield* restart({
        db,
        plugins: [sagaPlugin(attempts), idle.plugin],
        use: session =>
          Effect.gen(function* () {
            const report = yield* recoverRuns().pipe(Effect.provideService(Kernel, session.kernel))
            const run = yield* session.kernel.invoke(runsGet, { runId: 'saga-2' })

            return { report, run, appended: session.appended() }
          }),
      })
      assert.deepStrictEqual(recovered.appended, ['undo:A:appended'], 'undo:B is journaled and not run again')
      assert.deepStrictEqual(
        recovered.report.resumed.map(run => [run.runId, run.state, run.compensation?.state]),
        [['saga-2', 'failed', 'done']],
      )
      assert.deepStrictEqual(yield* linesOf(file), ['A', 'B', 'undo:B', 'undo:A'])
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.live('cancelling a parked run compensates it; the default compensateOn keeps a failed run retryable until runs.compensate', () =>
    Effect.gen(function* () {
      const { db, file } = yield* scratch
      const attempts = yield* Ref.make(0)
      yield* restart({
        db,
        plugins: [sagaPlugin(attempts)],
        use: session =>
          Effect.gen(function* () {
            const parked = yield* session.kernel.invoke(runsStart, {
              kind: 'fixture.saga',
              input: { path: file, steps: ['A', 'B'], approvalAfter: 'A' },
              runId: 'cancel-1',
            })
            assert.strictEqual(parked.state, 'waitingApproval')
            const cancelled = yield* session.kernel.invoke(runsCancel, { runId: 'cancel-1' })
            assert.strictEqual(cancelled.run.state, 'cancelled')
            assert.deepStrictEqual(cancelled.run.compensation, { state: 'done', error: null })

            const failed = yield* session.kernel.invoke(runsStart, {
              kind: 'fixture.saga-manual',
              input: { path: file, steps: ['M', 'N'], failAt: 'N' },
              runId: 'manual-1',
            })
            assert.strictEqual(failed.state, 'failed')
            assert.isUndefined(failed.compensation, 'a failure does not compensate this kind on its own')
            const retried = yield* session.kernel.invoke(runsRetry, { runId: 'manual-1' })
            assert.strictEqual(retried.state, 'failed', 'the failed run kept its work and was retried (N still fails)')
            assert.isUndefined(retried.compensation)
            const compensated = yield* session.kernel.invoke(runsCompensate, { runId: 'manual-1', confirm: true })
            assert.deepStrictEqual(compensated.compensation, { state: 'done', error: null })
            assert.deepStrictEqual(yield* linesOf(file), ['A', 'undo:A', 'M', 'undo:M'])
          }),
      })
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )
})

describe('nested runs', () => {
  it.live('a parent waits for a child parked on an approval across a restart; approving the child completes both', () =>
    Effect.gen(function* () {
      const { db, file } = yield* scratch
      const attempts = yield* Ref.make(0)
      const plugins = [sagaPlugin(attempts)]
      const parked = yield* restart({
        db,
        plugins,
        use: session =>
          Effect.gen(function* () {
            const parent = yield* session.kernel.invoke(runsStart, {
              kind: 'fixture.parent',
              input: { path: file, lines: ['one', 'deploy-x'] },
              runId: 'parent-1',
            })
            const children = yield* session.kernel.invoke(runsChildren, { runId: 'parent-1' })

            return { parent, children }
          }),
      })
      assert.strictEqual(parked.parent.state, 'waiting')
      assert.strictEqual(parked.parent.pendingWait?.kind, 'child')
      assert.deepStrictEqual(
        parked.children.map(child => [child.runId, child.state, child.parentRunId, child.depth]),
        [['parent-1/child:1', 'waitingApproval', 'parent-1', 1]],
      )

      const done = yield* restart({
        db,
        plugins,
        use: session =>
          Effect.gen(function* () {
            yield* session.kernel.invoke(runsApprove, { runId: 'parent-1/child:1' })
            const parent = yield* session.kernel.invoke(runsGet, { runId: 'parent-1' })
            const timeline = yield* session.kernel.invoke(runsTimeline, { runId: 'parent-1' })

            return { parent, timeline, appended: session.appended() }
          }),
      })
      assert.strictEqual(done.parent.state, 'completed')
      assert.deepStrictEqual(done.parent.output, { childAppended: 2 })
      assert.deepStrictEqual(done.appended, ['deploy-x:appended', 'parent:done:appended'])
      assert.deepStrictEqual(
        done.timeline.entries.filter(entry => entry.kind === 'child' || entry.kind === 'wait').map(entry => [entry.kind, entry.status, entry.childRunId]),
        [
          ['child', 'completed', 'parent-1/child:1'],
          ['wait', 'settled', 'parent-1/child:1'],
        ],
      )
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.live('a crash while the child runs after its approval: boot recovery finishes the child and the child wakes its waiting parent', () =>
    Effect.gen(function* () {
      const { db, file } = yield* scratch
      const attempts = yield* Ref.make(0)
      const idle = yield* gate('none')
      yield* restart({
        db,
        plugins: [sagaPlugin(attempts), idle.plugin],
        use: session => session.kernel.invoke(runsStart, { kind: 'fixture.parent', input: { path: file, lines: ['deploy-w'] }, runId: 'parent-6' }),
      })
      const held = yield* gate('deploy-w')
      yield* restart({
        db,
        plugins: [sagaPlugin(attempts), held.plugin],
        use: session =>
          Effect.gen(function* () {
            const approving = yield* Effect.forkChild(session.kernel.invoke(runsApprove, { runId: 'parent-6/child:1' }))
            yield* held.reached
            // The process dies with the child `running` and the parent still `waiting` for it.
            yield* Fiber.interrupt(approving)
          }),
      })
      const recovered = yield* restart({
        db,
        plugins: [sagaPlugin(attempts), idle.plugin],
        use: session =>
          Effect.gen(function* () {
            const report = yield* recoverRuns().pipe(Effect.provideService(Kernel, session.kernel))
            const parent = yield* session.kernel.invoke(runsGet, { runId: 'parent-6' })

            return { report, parent }
          }),
      })
      assert.deepStrictEqual(
        recovered.report.resumed.map(run => [run.runId, run.state]),
        [['parent-6/child:1', 'completed']],
      )
      assert.deepStrictEqual([recovered.parent.state, recovered.parent.output], ['completed', { childAppended: 1 }])
      assert.deepStrictEqual(yield* linesOf(file), ['deploy-w', 'parent:done'])
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.live('cancelling the parent cancels its parked child; a failed child fails the parent and a parent retry retries it', () =>
    Effect.gen(function* () {
      const { db, file } = yield* scratch
      const attempts = yield* Ref.make(0)
      yield* restart({
        db,
        plugins: [sagaPlugin(attempts)],
        use: session =>
          Effect.gen(function* () {
            yield* session.kernel.invoke(runsStart, { kind: 'fixture.parent', input: { path: file, lines: ['deploy-y'] }, runId: 'parent-2' })
            const cancelled = yield* session.kernel.invoke(runsCancel, { runId: 'parent-2' })
            assert.strictEqual(cancelled.run.state, 'cancelled')
            const child = yield* session.kernel.invoke(runsGet, { runId: 'parent-2/child:1' })
            assert.deepStrictEqual([child.state, child.reason], ['cancelled', 'parent parent-2 was cancelled'])

            const parent = yield* session.kernel.invoke(runsStart, { kind: 'fixture.saga-parent', input: { path: file, lines: ['S'] }, runId: 'parent-3' })
            assert.strictEqual(parent.state, 'completed')
            const failing = yield* session.kernel.invoke(runsStart, {
              kind: 'fixture.saga-parent',
              input: { path: file, lines: ['T'], failAfterChild: true },
              runId: 'parent-4',
            })
            assert.strictEqual(failing.state, 'failed')
            assert.deepStrictEqual(failing.compensation, { state: 'done', error: null }, 'the parent saga undid its completed child')
            assert.deepStrictEqual(yield* linesOf(file), ['S', 'T', 'undo:T'])
          }),
      })
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.live('a child that fails fails its parent; runs.retry on the parent retries the child', () =>
    Effect.gen(function* () {
      const { db, file } = yield* scratch
      const attempts = yield* Ref.make(0)
      yield* restart({
        db,
        plugins: [sagaPlugin(attempts)],
        use: session =>
          Effect.gen(function* () {
            yield* session.kernel.invoke(runsStart, { kind: 'fixture.parent', input: { path: file, lines: ['deploy-z'] }, runId: 'parent-5' })
            const rejected = yield* session.kernel.invoke(runsRetry, { runId: 'parent-5' }).pipe(Effect.flip)
            assert.strictEqual(rejected._tag, 'RunStateConflict', 'a waiting parent is not failed')
            yield* session.kernel.invoke(runsReject, { runId: 'parent-5/child:1', reason: 'not today' })
            const parent = yield* session.kernel.invoke(runsGet, { runId: 'parent-5' })
            assert.strictEqual(parent.state, 'failed')
            assert.include(parent.reason, 'child run parent-5/child:1 (fixture.lines) failed: not today')
            const retried = yield* session.kernel.invoke(runsRetry, { runId: 'parent-5' })
            assert.strictEqual(retried.state, 'waiting', 'the retried child asks for its approval again')
            yield* session.kernel.invoke(runsApprove, { runId: 'parent-5/child:1' })
            assert.strictEqual((yield* session.kernel.invoke(runsGet, { runId: 'parent-5' })).state, 'completed')
            assert.deepStrictEqual(yield* linesOf(file), ['deploy-z', 'parent:done'])
          }),
      })
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )
})

describe('runs.skip and per-activity timeouts', () => {
  it.live('runs.skip rejects a value of the wrong type and keeps the run failed; a typed value completes it as skipped', () =>
    Effect.gen(function* () {
      const { db, file } = yield* scratch
      const attempts = yield* Ref.make(0)
      yield* restart({
        db,
        plugins: [sagaPlugin(attempts)],
        use: session =>
          Effect.gen(function* () {
            const failed = yield* session.kernel.invoke(runsStart, {
              kind: 'fixture.saga-manual',
              input: { path: file, steps: ['A', 'B', 'C'], failAt: 'B' },
              runId: 'skip-1',
            })
            assert.strictEqual(failed.state, 'failed')
            const notFailed = yield* Effect.flip(session.kernel.invoke(runsSkip, { runId: 'skip-1', activity: 'step:A', value: null }))
            assert.strictEqual(notFailed._tag, 'RunStateConflict')
            const wrong = yield* Effect.flip(session.kernel.invoke(runsSkip, { runId: 'skip-1', activity: 'step:B', value: { outcome: 'maybe' } }))
            assert.strictEqual(wrong._tag, 'SkipRejected')
            assert.strictEqual((yield* session.kernel.invoke(runsGet, { runId: 'skip-1' })).state, 'failed')
            const skipped = yield* session.kernel.invoke(runsSkip, {
              runId: 'skip-1',
              activity: 'step:B',
              value: { idempotencyKey: 'by-hand', outcome: 'reconciled' },
            })
            assert.strictEqual(skipped.state, 'completed')
            assert.deepStrictEqual(yield* linesOf(file), ['A', 'C'])
            const timeline = yield* session.kernel.invoke(runsTimeline, { runId: 'skip-1' })
            assert.deepStrictEqual(
              timeline.entries.filter(entry => entry.kind === 'activity').map(entry => `${entry.name}:${entry.status}`),
              ['step:A:committed', 'step:B:skipped', 'step:C:committed'],
            )
            assert.deepStrictEqual(
              timeline.entries.filter(entry => entry.kind === 'signal').map(entry => `${entry.name}:${entry.status}`),
              ['skip:applied', 'skip:applied'],
            )
          }),
      })
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.effect('an activity attempt past its timeout is interrupted and retried by its schedule; each attempt is journaled', () =>
    Effect.gen(function* () {
      const { db } = yield* scratch
      const attempts = yield* Ref.make(0)
      yield* restart({
        db,
        plugins: [sagaPlugin(attempts)],
        use: session =>
          Effect.gen(function* () {
            const run = yield* Effect.forkChild(
              session.kernel.invoke(runsStart, { kind: 'fixture.flaky', input: { failures: 2, hangFirst: true }, runId: 'flaky-1' }),
            )
            yield* TestClock.adjust('1 second')
            const done = yield* Fiber.join(run)
            assert.strictEqual(done.state, 'completed')
            assert.deepStrictEqual((yield* session.kernel.invoke(runsGet, { runId: 'flaky-1' })).output, { attempt: 3 })
            const timeline = yield* session.kernel.invoke(runsTimeline, { runId: 'flaky-1' })
            const flaky = timeline.entries.find(entry => entry.name === 'flaky')
            assert.deepStrictEqual([flaky?.status, flaky?.attempts], ['committed', 3])

            yield* Ref.set(attempts, 0)
            const exhausted = yield* session.kernel.invoke(runsStart, { kind: 'fixture.flaky', input: { failures: 5 }, runId: 'flaky-2' })
            assert.strictEqual(exhausted.state, 'failed')
            assert.include(exhausted.reason, 'attempt 3 failed')
          }),
      })
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )
})
