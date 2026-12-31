import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { Clock, Deferred, Effect, Fiber, Layer, Option, Queue, Ref, Schedule, Stream, Supervisor } from 'effect'
import { TestClock } from 'effect/testing'
import { SqlClient } from 'effect/sql'
import { migrate } from '@notrecode/storage'
import { human } from '@notrecode/kernel-test/invocation'
import { makeJournal, migrations } from '../src/journal.ts'
import { RunLifecycle } from '../src/run-machine.ts'
import {
  recoverRuns,
  runsApprove,
  runsStop,
  runsGet,
  runsKinds,
  runsList,
  runsPause,
  runsPlugin,
  runsRecover,
  runsReject,
  runsResume,
  runsRetry,
  runsStart,
  runsWatch,
} from '../src/index.ts'
import { approvalPlugin, clockAhead, fileLines, fixtureAppend, linesPlugin, platform, restart, scratch } from './fixtures.ts'
import { elsewhereActiveStates } from '../src/contracts.ts'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

const lines = (file: string, ...values: ReadonlyArray<string>) => ({ kind: 'fixture.lines', input: { path: file, lines: values }, runId: 'run-1' })

/** The project a call acts on: what the CLI's local invocation and the daemon's token carry. */
const inProject = (project: string) => withInvocation(human('local', { scope: { project }, correlationId: `test:${project}` }))

/** Holds the append of `line` open until released, so a signal lands while that activity is in flight. */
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
    return { plugin, reached: Deferred.await(reached), release: Deferred.succeed(release, undefined) }
  })

describe.concurrent('durable runs across in-process restarts', () => {
  it.live('a restart before a selected write asks again and a committed write stays committed', () =>
    Effect.gen(function* () {
      const { db, file } = yield* scratch
      const held = yield* gate('deploy-selected')
      const answer = { runId: 'run-1', approval: 'approval:1' }
      yield* restart({
        db,
        plugins: [held.plugin],
        use: session =>
          Effect.gen(function* () {
            const parked = yield* session.kernel.invoke(runsStart, lines(file, 'deploy-selected'))
            assert.strictEqual(parked.pendingApproval?.key, answer.approval)
            const drive = yield* Effect.forkChild(session.kernel.invoke(runsApprove, answer))
            yield* held.reached
            assert.deepStrictEqual(yield* fileLines(file), [])
            yield* Fiber.interrupt(drive)
          }),
      })
      const idle = yield* gate('none')
      yield* restart({
        db,
        plugins: [idle.plugin],
        use: session =>
          Effect.gen(function* () {
            yield* recoverRuns().pipe(Effect.provideService(Kernel, session.kernel))
            assert.deepStrictEqual(yield* fileLines(file), [])
            const pending = yield* session.kernel.invoke(runsGet, { runId: answer.runId })
            assert.strictEqual(pending.state, 'waitingApproval')
            assert.notStrictEqual(pending.pendingApproval?.key, answer.approval)
            const repeat = yield* session.kernel.invoke(runsApprove, answer)
            assert.isFalse(repeat.recorded)
            const fresh = yield* session.kernel.invoke(runsApprove, { runId: answer.runId, approval: pending.pendingApproval?.key ?? '' })
            assert.strictEqual(fresh.run.state, 'completed')
            assert.deepStrictEqual(session.appended(), ['deploy-selected:appended'])

            return fresh
          }),
      })
      yield* restart({
        db,
        plugins: [idle.plugin],
        use: session => recoverRuns().pipe(Effect.provideService(Kernel, session.kernel)),
      })
      assert.deepStrictEqual(yield* fileLines(file), ['run-1/line:deploy-selected\tdeploy-selected'])
    }).pipe(Effect.provide(platform)),
  )

  it.live('a restart skips committed activities: recovery at boot runs only what was left', () =>
    Effect.gen(function* () {
      const { db, file } = yield* scratch
      const held = yield* gate('B')
      yield* restart({
        db,
        plugins: [held.plugin],
        use: session =>
          Effect.gen(function* () {
            const run = yield* Effect.forkChild(session.kernel.invoke(runsStart, lines(file, 'A', 'B')))
            yield* held.reached
            assert.deepStrictEqual(session.appended(), ['A:appended'])
            // The process "dies" here: the kernel scope closes with the run mid-flight and its state left `running`.
            yield* Fiber.interrupt(run)
          }),
      })
      // Same plugin set as before the crash (the gate included), so the pinned plan identity matches.
      const idle = yield* gate('none')
      const recovered = yield* restart({
        db,
        plugins: [idle.plugin],
        use: session =>
          Effect.gen(function* () {
            const report = yield* recoverRuns().pipe(Effect.provideService(Kernel, session.kernel))

            return { report, appended: session.appended() }
          }),
      })
      assert.deepStrictEqual(recovered.appended, ['B:appended'])
      assert.deepStrictEqual(
        recovered.report.resumed.map(run => [run.runId, run.state]),
        [['run-1', 'completed']],
      )
      assert.deepStrictEqual(yield* fileLines(file), ['run-1/line:A\tA', 'run-1/line:B\tB'])
    }).pipe(Effect.provide(platform)),
  )

  it.live('an approval wait survives restart; approving from another kernel resumes the run once', () =>
    Effect.gen(function* () {
      const { db, file } = yield* scratch
      const parked = yield* restart({ db, use: session => session.kernel.invoke(runsStart, lines(file, 'build', 'deploy')) })
      assert.deepInclude(parked, { state: 'waitingApproval', pendingApproval: { key: 'approval:1', reason: 'deploy needs a human' } })

      const early = yield* restart({
        db,
        use: session => Effect.map(session.kernel.invoke(runsResume, { runId: 'run-1' }), run => ({ run, appended: session.appended() })),
      })
      assert.deepStrictEqual([early.run.state, early.appended], ['waitingApproval', []])

      const approved = yield* restart({
        db,
        use: session => Effect.map(session.kernel.invoke(runsApprove, { runId: 'run-1' }), result => ({ result, appended: session.appended() })),
      })
      assert.isTrue(approved.result.recorded)
      assert.strictEqual(approved.result.run.state, 'completed')
      assert.deepStrictEqual(approved.appended, ['deploy:appended'])

      const again = yield* restart({ db, use: session => session.kernel.invoke(runsApprove, { runId: 'run-1', approval: 'approval:1' }) })
      assert.isFalse(again.recorded)
      const detail = yield* restart({ db, use: session => session.kernel.invoke(runsGet, { runId: 'run-1' }) })
      assert.deepStrictEqual(detail.output, { appended: 2 })
      assert.deepStrictEqual(
        detail.activities.map(entry => entry.name),
        ['line:build', 'approval:1', 'line:deploy'],
      )
      assert.deepStrictEqual(yield* fileLines(file), ['run-1/line:build\tbuild', 'run-1/line:deploy\tdeploy'])
    }).pipe(Effect.provide(platform)),
  )

  it.live('a rejected approval fails the run; retry asks again and completes after approval', () =>
    Effect.gen(function* () {
      const { db, file } = yield* scratch
      yield* restart({
        db,
        use: session =>
          Effect.gen(function* () {
            yield* session.kernel.invoke(runsStart, lines(file, 'deploy'))
            const rejected = yield* session.kernel.invoke(runsReject, { runId: 'run-1', reason: 'not on a friday' })
            assert.deepInclude(rejected.run, { state: 'failed', reason: 'not on a friday' })
            const duplicate = yield* session.kernel.invoke(runsReject, { runId: 'run-1', approval: 'approval:1', reason: 'not on a friday' })
            assert.isFalse(duplicate.recorded)
            const retried = yield* session.kernel.invoke(runsRetry, { runId: 'run-1' })
            assert.strictEqual(retried.state, 'waitingApproval')
            const approved = yield* session.kernel.invoke(runsApprove, { runId: 'run-1' })
            assert.strictEqual(approved.run.state, 'completed')
            assert.deepStrictEqual(session.appended(), ['deploy:appended'])
          }),
      })
    }).pipe(Effect.provide(platform)),
  )

  it.live('a rejection a body returns continues the run; the journaled decision answers the wait once', () =>
    Effect.gen(function* () {
      const { db } = yield* scratch
      yield* restart({
        db,
        plugins: [approvalPlugin()],
        use: session =>
          Effect.gen(function* () {
            const parked = yield* session.kernel.invoke(runsStart, { kind: 'fixture.approval', input: {}, runId: 'run-1' })
            assert.deepStrictEqual(parked.state, 'waitingApproval')
            assert.deepStrictEqual(parked.pendingApproval, { key: 'approval:1', reason: 'soft approval', onReject: 'return' })

            const rejected = yield* session.kernel.invoke(runsReject, { runId: 'run-1', reason: 'not on a friday' })
            assert.deepInclude(rejected.run, { state: 'completed', reason: null })
            const detail = yield* session.kernel.invoke(runsGet, { runId: 'run-1' })
            assert.deepStrictEqual(detail.output, { decision: 'rejected', by: 'local', reason: 'not on a friday' })
            assert.deepStrictEqual(
              detail.activities.map(entry => entry.name),
              ['approval:1'],
              'the decision is journaled under the wait key',
            )

            // The decision settles the wait: a late approve or another reject is a redelivery, not a new question.
            assert.isFalse((yield* session.kernel.invoke(runsApprove, { runId: 'run-1' })).recorded)
            assert.isFalse((yield* session.kernel.invoke(runsReject, { runId: 'run-1', approval: 'approval:1', reason: 'again' })).recorded)
            assert.strictEqual((yield* session.kernel.invoke(runsResume, { runId: 'run-1' })).state, 'completed')
          }),
      })
    }).pipe(Effect.provide(platform)),
  )

  it.live('a returned rejection without a reason is replayed on retry instead of being asked again', () =>
    Effect.gen(function* () {
      const { db } = yield* scratch
      yield* restart({
        db,
        plugins: [approvalPlugin({ failAfterRejection: 1 })],
        use: session =>
          Effect.gen(function* () {
            const parked = yield* session.kernel.invoke(runsStart, { kind: 'fixture.approval-retry', input: {}, runId: 'run-1' })
            assert.strictEqual(parked.state, 'waitingApproval')

            const failed = yield* session.kernel.invoke(runsReject, { runId: 'run-1' })
            assert.deepInclude(failed.run, { state: 'failed', reason: 'defect: failed after the rejection' })

            const retried = yield* session.kernel.invoke(runsRetry, { runId: 'run-1' })
            assert.strictEqual(retried.state, 'completed', 'the replay reads the journaled rejection, it does not park again')
            const detail = yield* session.kernel.invoke(runsGet, { runId: 'run-1' })
            assert.deepStrictEqual(detail.output, { decision: 'rejected', by: 'local' })
            assert.deepStrictEqual(detail.pendingApproval, null)
          }),
      })
    }).pipe(Effect.provide(platform)),
  )

  it.live('an approval on a returned wait resumes the body with Approved and the approver', () =>
    Effect.gen(function* () {
      const { db } = yield* scratch
      yield* restart({
        db,
        plugins: [approvalPlugin()],
        use: session =>
          Effect.gen(function* () {
            yield* session.kernel.invoke(runsStart, { kind: 'fixture.approval', input: {}, runId: 'run-1' })
            const approved = yield* session.kernel.invoke(runsApprove, { runId: 'run-1' })
            assert.strictEqual(approved.run.state, 'completed')
            const detail = yield* session.kernel.invoke(runsGet, { runId: 'run-1' })
            assert.deepStrictEqual(detail.output, { decision: 'approved', by: 'local' })
          }),
      })
    }).pipe(Effect.provide(platform)),
  )

  it.live('cancel takes effect at the next activity boundary; a parked run is cancelled at once', () =>
    Effect.gen(function* () {
      const { db, file } = yield* scratch
      const held = yield* gate('A')
      yield* restart({
        db,
        plugins: [held.plugin],
        use: session =>
          Effect.gen(function* () {
            const run = yield* Effect.forkChild(session.kernel.invoke(runsStart, lines(file, 'A', 'B')))
            yield* held.reached
            const cancel = yield* session.kernel.invoke(runsStop, { runId: 'run-1', reason: 'changed my mind' })
            assert.deepStrictEqual([cancel.recorded, cancel.run.state], [true, 'running'])
            yield* held.release
            assert.deepInclude(yield* Fiber.join(run), { state: 'cancelled', reason: 'changed my mind' })
            assert.deepStrictEqual(session.appended(), ['A:appended'])
            assert.strictEqual((yield* session.kernel.invoke(runsResume, { runId: 'run-1' })).state, 'cancelled')
            assert.isFalse((yield* session.kernel.invoke(runsStop, { runId: 'run-1' })).recorded)

            const parked = yield* session.kernel.invoke(runsStart, { ...lines(file, 'deploy'), runId: 'run-2' })
            assert.strictEqual(parked.state, 'waitingApproval')
            const cancelled = yield* session.kernel.invoke(runsStop, { runId: 'run-2' })
            assert.strictEqual(cancelled.run.state, 'cancelled')
          }),
      })
      assert.deepStrictEqual(yield* fileLines(file), ['run-1/line:A\tA'])
    }).pipe(Effect.provide(platform)),
  )

  it.live('the elsewhere probe lists a paused run: a peer paused on a turn is never called idle', () =>
    Effect.gen(function* () {
      const { db, file } = yield* scratch
      const held = yield* gate('A')
      yield* restart({
        db,
        plugins: [held.plugin],
        use: session =>
          Effect.gen(function* () {
            const run = yield* Effect.forkChild(session.kernel.invoke(runsStart, lines(file, 'A')))
            yield* held.reached
            assert.isTrue((yield* session.kernel.invoke(runsPause, { runId: 'run-1' })).recorded)
            yield* held.release
            assert.strictEqual((yield* Fiber.join(run)).state, 'paused')
            // `runs.elsewhere` asks a peer exactly this: the active states, one row. A paused turn is work in progress
            // waiting for a person, so a listing that drops it reads as `idle` on a machine that holds unfinished work.
            const listed = yield* session.kernel.invoke(runsList, { states: [...elsewhereActiveStates], limit: 1 })
            assert.deepStrictEqual(
              listed.map(row => row.state),
              ['paused'],
            )
          }),
      })
    }).pipe(Effect.provide(platform)),
  )

  it.live('pause holds the run at the next activity boundary; resume after a restart continues it', () =>
    Effect.gen(function* () {
      const { db, file } = yield* scratch
      const held = yield* gate('A')
      yield* restart({
        db,
        plugins: [held.plugin],
        use: session =>
          Effect.gen(function* () {
            const run = yield* Effect.forkChild(session.kernel.invoke(runsStart, lines(file, 'A', 'B')))
            yield* held.reached
            assert.isTrue((yield* session.kernel.invoke(runsPause, { runId: 'run-1' })).recorded)
            yield* held.release
            assert.strictEqual((yield* Fiber.join(run)).state, 'paused')
            assert.deepStrictEqual(session.appended(), ['A:appended'])
          }),
      })
      const idle = yield* gate('none')
      const report = yield* restart({ db, plugins: [idle.plugin], use: session => recoverRuns().pipe(Effect.provideService(Kernel, session.kernel)) })
      assert.deepStrictEqual([report.resumed, report.drifted], [[], []], 'recovery leaves a paused run paused')
      const resumed = yield* restart({
        db,
        plugins: [idle.plugin],
        use: session => Effect.map(session.kernel.invoke(runsResume, { runId: 'run-1' }), run => ({ run, appended: session.appended() })),
      })
      assert.deepStrictEqual([resumed.run.state, resumed.appended], ['completed', ['B:appended']])
    }).pipe(Effect.provide(platform)),
  )

  it.live('a run pinned to plugin versions refuses to resume on others (PlanDrift) until rePin is explicit', () =>
    Effect.gen(function* () {
      const { db, file } = yield* scratch
      yield* restart({ db, use: session => session.kernel.invoke(runsStart, lines(file, 'deploy')) })

      const drift = yield* restart({ db, version: '2.0.0', use: session => Effect.flip(session.kernel.invoke(runsResume, { runId: 'run-1' })) })
      assert.strictEqual(drift._tag, 'PlanDrift')

      const repinned = yield* restart({
        db,
        version: '2.0.0',
        use: session =>
          Effect.gen(function* () {
            yield* session.kernel.invoke(runsResume, { runId: 'run-1', rePin: true })
            const signalled = yield* session.kernel.invoke(runsApprove, { runId: 'run-1' })
            const detail = yield* session.kernel.invoke(runsGet, { runId: 'run-1' })

            return { run: signalled.run, plugins: detail.pin.plugins }
          }),
      })
      assert.strictEqual(repinned.run.state, 'completed')
      assert.include(repinned.plugins, 'fixture-lines@2.0.0')
    }).pipe(Effect.provide(platform)),
  )

  it.live('a run pinned to plugin versions refuses to resume or approve on others, and the owning generation still answers it', () =>
    Effect.gen(function* () {
      const { db, file } = yield* scratch
      yield* restart({ db, use: session => session.kernel.invoke(runsStart, lines(file, 'deploy')) })

      const drift = yield* restart({ db, version: '2.0.0', use: session => Effect.flip(session.kernel.invoke(runsResume, { runId: 'run-1' })) })
      if (drift._tag !== 'PlanDrift') return assert.fail(`expected PlanDrift, got ${drift._tag}`)
      assert.deepStrictEqual([drift.added, drift.removed], [['fixture-lines@2.0.0'], ['fixture-lines@1.0.0']])

      const approvedOnDrift = yield* restart({ db, version: '2.0.0', use: session => Effect.flip(session.kernel.invoke(runsApprove, { runId: 'run-1' })) })
      if (approvedOnDrift._tag !== 'RunStateConflict') return assert.fail(`expected RunStateConflict, got ${approvedOnDrift._tag}`)
      assert.include(approvedOnDrift.message, 'different plugins in another process', 'the refusal says why it cannot drive the run')
      assert.include(approvedOnDrift.hint, 'terminal that started it', 'the hint names where to approve it')
      const waiting = yield* restart({ db, version: '2.0.0', use: session => session.kernel.invoke(runsGet, { runId: 'run-1' }) })
      assert.strictEqual(waiting.state, 'waitingApproval', 'the refused approval changed nothing')
      assert.deepStrictEqual(yield* fileLines(file), [])

      // The generation the run pinned is still the one that may answer it: the refusal left the decision open.
      const owned = yield* restart({
        db,
        version: '1.0.0',
        use: session =>
          Effect.gen(function* () {
            const signalled = yield* session.kernel.invoke(runsApprove, { runId: 'run-1' })
            const detail = yield* session.kernel.invoke(runsGet, { runId: 'run-1' })

            return { run: signalled.run, plugins: detail.pin.plugins }
          }),
      })
      assert.strictEqual(owned.run.state, 'completed', 'the owning generation approves and completes it')
      assert.include(owned.plugins, 'fixture-lines@1.0.0')
      assert.isAbove((yield* fileLines(file)).length, 0, 'the approved run performed its side effect')
    }).pipe(Effect.provide(platform)),
  )

  it.live('a run parked before a hot reload is approved on the generation it pinned; new runs use the new one', () =>
    Effect.gen(function* () {
      const { db, file } = yield* scratch
      /** Labels every appended line, so the file shows which plugin version performed the side effect. */
      const label = (version: string) =>
        definePlugin({
          id: 'label',
          version,
          setup: Effect.succeed([
            contribute(fixtureAppend).prepare({ name: 'label', map: input => Effect.succeed({ ...input, line: `${version}:${input.line}` }) }),
          ]),
        })
      const runs = runsPlugin()
      const services = yield* Layer.build(SqlitePlatform.node({ filename: db }))
      const base = [runs, linesPlugin()]
      const kernel = yield* makeKernel([...base, label('v1')]).pipe(Effect.provideContext(services))
      const parked = yield* kernel.invoke(runsStart, lines(file, 'deploy'))
      assert.strictEqual(parked.state, 'waitingApproval')

      yield* kernel.reload([...base, label('v2')])
      const approved = yield* kernel.invoke(runsApprove, { runId: 'run-1' })
      assert.strictEqual(approved.run.state, 'completed', 'no PlanDrift: the parked run kept its generation alive')
      const fresh = yield* kernel.invoke(runsStart, { ...lines(file, 'after'), runId: 'run-2' })
      assert.strictEqual(fresh.state, 'completed')
      assert.deepStrictEqual(
        (yield* fileLines(file)).map(line => line.split('\t')[1]),
        ['v1:deploy', 'v2:after'],
      )
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.live('recovery leaves a run another generation drives in this process alone, even after a config apply rebuilt the runs plugin', () =>
    Effect.gen(function* () {
      const { db, file } = yield* scratch
      const arrivals = yield* Queue.unbounded<string>()
      const release = yield* Deferred.make<void>()
      const gateB = definePlugin({
        id: 'gate',
        version: '1.0.0',
        setup: Effect.succeed([
          contribute(fixtureAppend).around({
            name: 'gate',
            band: 'outermost',
            wrap: next => input =>
              input.line === 'B'
                ? Effect.andThen(Effect.andThen(Queue.offer(arrivals, input.idempotencyKey), Deferred.await(release)), next(input))
                : next(input),
          }),
        ]),
      })
      const services = yield* Layer.build(SqlitePlatform.node({ filename: db }))
      const kernel = yield* makeKernel([runsPlugin(), linesPlugin(), gateB]).pipe(Effect.provideContext(services))
      const started = yield* Effect.forkChild(Effect.result(kernel.invoke(runsStart, lines(file, 'A', 'B'))))
      yield* Queue.take(arrivals)
      // A config apply resolves the builtins again: the next generation carries a new runs plugin instance.
      yield* kernel.reload([runsPlugin(), linesPlugin(), gateB])
      const recovery = yield* Effect.forkChild(kernel.invoke(runsRecover, {}))
      const first = yield* Effect.raceFirst(
        Effect.map(Fiber.join(recovery), report => ({ _tag: 'recovered' as const, report })),
        Effect.as(Queue.take(arrivals), { _tag: 'stolen' as const }),
      )
      yield* Deferred.succeed(release, undefined)
      assert.strictEqual(first._tag, 'recovered', 'recovery claimed the run and drove it a second time')
      if (first._tag === 'recovered') assert.deepStrictEqual(first.report, { resumed: [], drifted: [], failed: [], leased: [], parked: [] })
      const outcome = yield* Fiber.join(started)
      assert.strictEqual(outcome._tag === 'Success' ? outcome.success.state : `${outcome.failure._tag}`, 'completed')
      assert.deepStrictEqual(yield* fileLines(file), ['run-1/line:A\tA', 'run-1/line:B\tB'])
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.live('a failed activity fails the run; runs.retry re-runs it and skips what was committed', () =>
    Effect.gen(function* () {
      const { db, file } = yield* scratch
      const failures = yield* Ref.make(1)
      const flaky = definePlugin({
        id: 'flaky',
        version: '1.0.0',
        setup: Effect.succeed([
          contribute(fixtureAppend).around({
            name: 'flaky',
            wrap: next => input =>
              input.line === 'B'
                ? Effect.flatMap(
                    Ref.getAndUpdate(failures, left => Math.max(0, left - 1)),
                    left => (left > 0 ? Effect.die('disk full') : next(input)),
                  )
                : next(input),
          }),
        ]),
      })
      yield* restart({
        db,
        plugins: [flaky],
        use: session =>
          Effect.gen(function* () {
            const failed = yield* session.kernel.invoke(runsStart, lines(file, 'A', 'B'))
            assert.deepInclude(failed, { state: 'failed', reason: 'defect: disk full' })
            const retried = yield* session.kernel.invoke(runsRetry, { runId: 'run-1' })
            assert.strictEqual(retried.state, 'completed')
            assert.deepStrictEqual(session.appended(), ['A:appended', 'B:appended'])
            const conflict = yield* Effect.flip(session.kernel.invoke(runsRetry, { runId: 'run-1' }))
            assert.strictEqual(conflict._tag, 'RunStateConflict')
          }),
      })
      assert.deepStrictEqual(yield* fileLines(file), ['run-1/line:A\tA', 'run-1/line:B\tB'])
    }).pipe(Effect.provide(platform)),
  )

  it.live('runs.retry after an update runs the failed run on the current plugins unless rePin is false', () =>
    Effect.gen(function* () {
      const { db, file } = yield* scratch
      const broken = definePlugin({
        id: 'broken',
        version: '1.0.0',
        setup: Effect.succeed([
          contribute(fixtureAppend).around({ name: 'broken', wrap: next => input => (input.line === 'B' ? Effect.die('disk full') : next(input)) }),
        ]),
      })
      const failed = yield* restart({ db, plugins: [broken], use: session => session.kernel.invoke(runsStart, lines(file, 'A', 'B')) })
      assert.strictEqual(failed.state, 'failed')

      const pinned = yield* restart({ db, version: '2.0.0', use: session => Effect.flip(session.kernel.invoke(runsRetry, { runId: 'run-1', rePin: false })) })
      assert.strictEqual(pinned._tag, 'PlanDrift', 'rePin: false keeps the pinned plugins')

      const retried = yield* restart({
        db,
        version: '2.0.0',
        use: session =>
          Effect.gen(function* () {
            const run = yield* session.kernel.invoke(runsRetry, { runId: 'run-1' })
            const detail = yield* session.kernel.invoke(runsGet, { runId: 'run-1' })

            return { state: run.state, plugins: detail.pin.plugins }
          }),
      })
      assert.strictEqual(retried.state, 'completed')
      assert.include(retried.plugins, 'fixture-lines@2.0.0')
      assert.deepStrictEqual(yield* fileLines(file), ['run-1/line:A\tA', 'run-1/line:B\tB'])
    }).pipe(Effect.provide(platform)),
  )
})

describe.concurrent('runs operations', () => {
  it.effect('a snapshot persisted by machine version 2 still applies after the version bump', () =>
    Effect.sync(() => {
      const legacy = JSON.parse(RunLifecycle.initial('run-1').persisted)
      legacy.machine.version = '2'
      const step = RunLifecycle.apply(JSON.stringify(legacy), { type: 'start' })
      assert.deepInclude(step.view, { state: 'running' })
    }),
  )

  it.live('watch replays lifecycle and activity events and resumes after a cursor without gaps or repeats', () =>
    Effect.gen(function* () {
      const { db, file } = yield* scratch
      yield* restart({
        db,
        use: session =>
          Effect.gen(function* () {
            const live = yield* Effect.forkChild(Stream.runCollect(session.kernel.stream(runsWatch, { runId: 'run-1' }).pipe(Stream.take(7))))
            yield* session.kernel.invoke(runsStart, lines(file, 'A', 'B'))
            const events = yield* Fiber.join(live)
            const describe = events.map(entry =>
              entry.event._tag === 'Lifecycle'
                ? entry.event.state
                : entry.event._tag === 'Activity'
                  ? `${entry.event.name}:${entry.event.status}`
                  : entry.event._tag === 'Compensation'
                    ? entry.event.state
                    : entry.event.phase,
            )
            assert.deepStrictEqual(describe, ['queued', 'running', 'line:A:started', 'line:A:committed', 'line:B:started', 'line:B:committed', 'completed'])
            const cursor = events[3]?.cursor ?? 0
            const rest = yield* Stream.runCollect(session.kernel.stream(runsWatch, { runId: 'run-1', after: cursor }).pipe(Stream.take(3)))
            assert.deepStrictEqual(
              rest.map(entry => entry.cursor),
              events.slice(4, 7).map(entry => entry.cursor),
            )
          }),
      })
    }).pipe(Effect.provide(platform)),
  )

  it.live('a thread watch carries its runs and the runs they started, never another thread’s', () =>
    Effect.gen(function* () {
      const { db, file } = yield* scratch
      yield* restart({
        db,
        use: session =>
          Effect.gen(function* () {
            const start = (runId: string, threadId: string, parentRunId?: string) =>
              session.kernel.invoke(runsStart, {
                kind: 'fixture.lines',
                input: { path: file, lines: [runId] },
                runId,
                threadId,
                ...(parentRunId === undefined ? {} : { parentRunId }),
              })
            yield* start('run-mine', 'thread-mine')
            yield* start('run-other', 'thread-other')
            yield* start('run-subagent', 'thread-subagent', 'run-mine')
            const events = yield* Stream.runCollect(session.kernel.stream(runsWatch, { threadId: 'thread-mine' }).pipe(Stream.take(10)))
            assert.deepStrictEqual([...new Set(events.map(entry => entry.runId))], ['run-mine', 'run-subagent'])
            const after = events.at(-1)?.cursor ?? 0
            const live = yield* Effect.forkChild(Stream.runCollect(session.kernel.stream(runsWatch, { threadId: 'thread-mine', after }).pipe(Stream.take(1))))
            yield* start('run-other-2', 'thread-other')
            yield* start('run-mine-2', 'thread-mine')
            assert.deepStrictEqual(
              (yield* Fiber.join(live)).map(entry => entry.runId),
              ['run-mine-2'],
            )
          }),
      })
    }).pipe(Effect.provide(platform)),
  )

  // 2026-12-19: the thread list's facts listed hundreds of runs a few times a second on a busy serve, and every row decoded
  // its snapshot and input through sync decoders, one fiber each (megabytes a second of garbage). A list decodes its rows
  // in one pass, so the fibers one list starts do not grow with its rows.
  it.live('a list decodes its rows in one pass, not one fiber per row', () =>
    Effect.gen(function* () {
      const { db, file } = yield* scratch
      yield* restart({
        db,
        use: session =>
          Effect.gen(function* () {
            yield* Effect.forEach(
              Array.from({ length: 40 }, (_, index) => index),
              index =>
                session.kernel.invoke(runsStart, {
                  kind: 'fixture.lines',
                  input: { path: file, lines: [], agent: 'codex', model: 'gpt-6.2-sol', account: 'codex-alan2', execution: { workerId: 'm1' } },
                  runId: `run-${index}`,
                }),
            )
            // A supervisor counts the fibers of the region it is given and nothing else: the process id counter this used
            // to read also counted the fibers another test file's timers and watchers started while the list ran, which
            // is how m1 read 27 here (2026-12-22).
            let started = 0
            const counting: Supervisor.Supervisor = {
              onStart: () => {
                started += 1
              },
              onEnd: () => {},
              onBlock: () => {},
              onUnblock: () => {},
            }
            // Noise of the same shape: fibers forked by other work while the list runs, outside the region, so the count
            // below cannot grow with them.
            const noise = yield* Effect.forkChild(
              Effect.forEach(
                Array.from({ length: 40 }, (_, index) => index),
                () => Effect.forkChild(Effect.void),
                { discard: true },
              ),
            )
            const listed = yield* session.kernel.invoke(runsList, { limit: 100 }).pipe(Effect.provideService(Supervisor.Supervisor, counting))
            yield* Fiber.join(noise)

            assert.strictEqual(listed.length, 40)
            assert.deepInclude(listed[0], { state: 'completed', agent: { id: 'codex', model: 'gpt-6.2-sol', account: 'codex-alan2' }, host: 'm1' })
            assert.isBelow(started, 20, `listing 40 runs started ${started} fibers`)
          }),
      })
    }).pipe(Effect.provide(platform)),
  )

  it.live('start validates the kind; list and get read the journal; the encoded boundary speaks JSON', () =>
    Effect.gen(function* () {
      const { db, file } = yield* scratch
      yield* restart({
        db,
        use: session =>
          Effect.gen(function* () {
            assert.deepStrictEqual(yield* session.kernel.invoke(runsKinds, {}), [
              { kind: 'fixture.lines', description: 'Appends lines to a file, one activity per line.' },
            ])
            const unknown = yield* Effect.flip(session.kernel.invoke(runsStart, { kind: 'nope', input: null }))
            assert.deepInclude(unknown, { _tag: 'UnknownRunKind', known: ['fixture.lines'] })

            const invalid = yield* session.kernel.invoke(runsStart, { kind: 'fixture.lines', input: { path: 1 }, runId: 'bad' })
            assert.strictEqual(invalid.state, 'failed')
            assert.match(invalid.reason ?? '', /invalid input for fixture.lines/)
            assert.isUndefined(invalid.agent, 'an input that names no agent summarizes to none')
            // A turn's input names its agent and model: the summary carries them, so a composer reopens the thread on them.
            const turn = yield* session.kernel.invoke(runsStart, {
              kind: 'fixture.lines',
              input: { agent: 'codex', selectedModel: 'gpt-6.2-sol' },
              runId: 'turn',
            })
            assert.deepStrictEqual(turn.agent, { id: 'codex', model: 'gpt-6.2-sol' })

            const encoded = yield* session.kernel.invokeEncoded('runs.start', { ...lines(file, 'A'), threadId: 'thread-1' }).pipe(inProject('/pa'))
            yield* session.kernel
              .invokeEncoded('runs.start', { kind: 'fixture.lines', input: { path: file, lines: ['C'] }, runId: 'run-2' })
              .pipe(inProject('/pb'))
            assert.deepInclude(encoded, { runId: 'run-1', state: 'completed', threadId: 'thread-1' })
            const byThread = yield* session.kernel.invoke(runsList, { threadId: 'thread-1' })
            assert.deepStrictEqual(
              byThread.map(run => run.runId),
              ['run-1'],
            )
            const byProject = yield* session.kernel.invoke(runsList, { project: '/pa' })
            assert.deepStrictEqual(
              byProject.map(run => run.runId),
              ['run-1'],
              "a project filter leaves another project's run out",
            )
            assert.deepStrictEqual((yield* session.kernel.invoke(runsList, {})).map(run => run.runId).sort(), ['bad', 'run-1', 'run-2', 'turn'])
            // Owner 2026-12-18: the browser's facts poll listed runs dozens of times a request, each row decoding its pinned
            // plugins (three quarters of a row's bytes) for a summary that never shows them. A list reads only what it shows.
            yield* Effect.flatMap(SqlClient.SqlClient, sql => sql`UPDATE runs SET pin_plugins = 'unread', output = 'unread' WHERE run_id = 'run-2'`).pipe(
              Effect.provide(SqlitePlatform.node({ filename: db })),
            )
            assert.deepInclude((yield* session.kernel.invoke(runsList, { project: '/pb' }))[0], { runId: 'run-2', state: 'completed' })
            const failed = yield* session.kernel.invoke(runsList, { states: ['failed'] })
            assert.deepStrictEqual(failed.map(run => run.runId).sort(), ['bad', 'turn'])
            // Each thread's newest run only, among the runs the other filters keep; a run with no thread is in none.
            yield* session.kernel.invoke(runsStart, { kind: 'fixture.lines', input: { path: file, lines: ['D'] }, runId: 'run-3', threadId: 'thread-1' })
            yield* session.kernel.invoke(runsStart, { kind: 'fixture.lines', input: { path: 1 }, runId: 'bad-2', threadId: 'thread-2' })
            assert.deepStrictEqual((yield* session.kernel.invoke(runsList, { perThread: 1 })).map(run => run.runId).sort(), ['bad-2', 'run-3'])
            assert.deepStrictEqual(
              (yield* session.kernel.invoke(runsList, { perThread: 1, states: ['completed'] })).map(run => run.runId),
              ['run-3'],
            )
            assert.deepStrictEqual(
              (yield* session.kernel.invoke(runsList, { perThread: 1, threadId: 'thread-1', states: ['failed'] })).map(run => run.runId),
              [],
            )
            assert.deepStrictEqual(
              (yield* session.kernel.invoke(runsList, { runIds: ['run-1', 'bad-2', 'missing'] })).map(run => run.runId).sort(),
              ['bad-2', 'run-1'],
              'a batch of known runs reads in one call; an unknown id is left out',
            )
            assert.deepStrictEqual(yield* session.kernel.invoke(runsList, { runIds: [] }), [])
            const everyRun = yield* session.kernel.invoke(runsList, {})
            assert.deepStrictEqual(
              yield* session.kernel.invoke(runsList, { kinds: ['fixture.none', 'fixture.lines'], limit: 2 }),
              everyRun.filter(run => run.kind === 'fixture.lines').slice(0, 2),
              'several kinds read as one list, newest first',
            )
            assert.deepStrictEqual(yield* session.kernel.invoke(runsList, { kinds: ['fixture.none'] }), [])
            assert.deepStrictEqual(yield* session.kernel.invoke(runsList, { kinds: [] }), [])
            const missing = yield* Effect.flip(session.kernel.invoke(runsGet, { runId: 'missing' }))
            assert.strictEqual(missing._tag, 'RunNotFound')
          }),
      })
    }).pipe(Effect.provide(platform)),
  )

  it.live('a superseded driver cannot commit: journal writes are fenced on the claim epoch', () =>
    Effect.gen(function* () {
      const { db } = yield* scratch
      yield* Effect.gen(function* () {
        yield* migrate({ plugin: 'runs', migrations })
        const journal = yield* makeJournal({ onEvent: Effect.void, onSignal: Effect.void })
        yield* journal.createRun({
          runId: 'run-1',
          kind: 'k',
          threadId: null,
          input: null,
          snapshot: RunLifecycle.initial('run-1').persisted,
          pin: { identity: 'x', plugins: [] },
        })
        const claim = (owner: string) =>
          Effect.map(journal.claim({ runId: 'run-1', owner, leaseMillis: 1_000, respectLease: false }), claimed => Option.getOrThrow(claimed).epoch)
        const stale = yield* claim('a')
        const fresh = yield* claim('b')
        const error = yield* Effect.flip(journal.commitActivity({ runId: 'run-1', epoch: stale, name: 'a', idempotencyKey: 'k', result: '{}' }))
        assert.strictEqual(error._tag, 'StaleEpoch')
        yield* journal.commitActivity({ runId: 'run-1', epoch: fresh, name: 'a', idempotencyKey: 'k', result: '{}' })
        const sql = yield* SqlClient.SqlClient
        yield* sql`UPDATE runs SET state = 'running' WHERE run_id = 'run-1'`
        const progress = { _tag: 'Progress' as const, key: 'call-1', label: 'tool', phase: 'started' as const }
        yield* journal.appendProgress('run-1', stale, progress)
        yield* journal.appendProgress('run-1', fresh, progress)
        const events = yield* journal.events({ runId: 'run-1', after: 0, limit: 100 })
        assert.strictEqual(events.filter(event => event.body._tag === 'Progress').length, 1)
      }).pipe(Effect.provide(SqlitePlatform.node({ filename: db })))
    }).pipe(Effect.provide(platform)),
  )

  // 2026-12-24, 113 of 1,858 turns of one day were listed under the account their thread's earlier session ran as.
  it.effect('a run is listed under the account its drive runs on, and a superseded drive changes nothing', () =>
    Effect.gen(function* () {
      const { db } = yield* scratch
      yield* Effect.gen(function* () {
        yield* migrate({ plugin: 'runs', migrations })
        const journal = yield* makeJournal({ onEvent: Effect.void, onSignal: Effect.void })
        yield* journal.createRun({
          runId: 'run-1',
          kind: 'k',
          threadId: null,
          input: { agent: 'claude-code', sessionAccount: 'before' },
          snapshot: RunLifecycle.initial('run-1').persisted,
          pin: { identity: 'x', plugins: [] },
        })
        const claim = (owner: string) => Effect.map(journal.claim({ runId: 'run-1', owner, leaseMillis: 1_000, respectLease: false }), Option.getOrThrow)
        const listed = Effect.map(journal.listRunSummaries({ runIds: ['run-1'], limit: 1 }), rows => rows[0]?.agent_account)

        const first = yield* claim('a')
        assert.strictEqual(yield* listed, 'before', 'until the drive says, the account its input names')
        yield* journal.setAccount({ runId: 'run-1', epoch: first.epoch, account: 'refused' })
        yield* journal.setAccount({ runId: 'run-1', epoch: first.epoch, account: 'ran' })
        assert.strictEqual(yield* listed, 'ran')

        const second = yield* claim('b')
        yield* journal.setAccount({ runId: 'run-1', epoch: first.epoch, account: 'late' })
        assert.strictEqual(yield* listed, 'ran')
        yield* journal.setAccount({ runId: 'run-1', epoch: second.epoch, account: 'after' })
        assert.strictEqual(yield* listed, 'after')
      }).pipe(Effect.provide(SqlitePlatform.node({ filename: db })))
    }).pipe(Effect.provide(platform)),
  )

  // 2026-12-19, "at work" read "just now" on runs idle for hours: each re-drive replays a turn's progress, which is no new work.
  it.effect('a run’s last activity moves on new progress, not on a re-drive or a replayed step', () =>
    Effect.gen(function* () {
      const { db } = yield* scratch
      yield* Effect.gen(function* () {
        yield* migrate({ plugin: 'runs', migrations })
        const journal = yield* makeJournal({ onEvent: Effect.void, onSignal: Effect.void })
        yield* journal.createRun({
          runId: 'run-1',
          kind: 'k',
          threadId: null,
          input: null,
          snapshot: RunLifecycle.initial('run-1').persisted,
          pin: { identity: 'x', plugins: [] },
        })
        const claim = (owner: string) =>
          Effect.map(journal.claim({ runId: 'run-1', owner, leaseMillis: 1_000, respectLease: false }), claimed => Option.getOrThrow(claimed).epoch)
        const sql = yield* SqlClient.SqlClient
        const step = (key: string) => ({ _tag: 'Progress' as const, key, label: 'tool', phase: 'started' as const })
        const summary = Effect.map(journal.listRunSummaries({ runIds: ['run-1'], limit: 1 }), rows => rows[0])

        const first = yield* claim('a')
        yield* sql`UPDATE runs SET state = 'running' WHERE run_id = 'run-1'`
        yield* TestClock.adjust('1 second')
        yield* journal.appendProgress('run-1', first, step('call-1'))
        const worked = yield* Clock.currentTimeMillis

        yield* TestClock.adjust('1 hour')
        const redriven = yield* claim('b')
        yield* journal.appendProgress('run-1', redriven, step('call-1'))
        const replayed = yield* summary
        assert.deepStrictEqual([replayed?.last_activity_at, replayed?.updated_at], [worked, yield* Clock.currentTimeMillis])

        yield* TestClock.adjust('1 second')
        yield* journal.appendProgress('run-1', redriven, step('call-2'))
        assert.strictEqual((yield* summary)?.last_activity_at, yield* Clock.currentTimeMillis)
      }).pipe(Effect.provide(SqlitePlatform.node({ filename: db })))
    }).pipe(Effect.provide(platform)),
  )

  it.effect('a hold whose check keeps failing asks for a person after five checks, and each step is told once', () =>
    Effect.gen(function* () {
      const { db } = yield* scratch
      yield* Effect.gen(function* () {
        yield* migrate({ plugin: 'runs', migrations })
        const journal = yield* makeJournal({ onEvent: Effect.void, onSignal: Effect.void })
        yield* journal.createRun({
          runId: 'run-1',
          kind: 'k',
          threadId: null,
          input: null,
          snapshot: RunLifecycle.initial('run-1').persisted,
          pin: { identity: 'x', plugins: [] },
        })
        const told = Effect.map(journal.takeHoldsToShow({ runId: 'run-1', owner: 'a' }), rows => rows.map(row => row.held_shown))
        yield* journal.holdBack({
          runId: 'run-1',
          owner: 'a',
          reason: 'unread',
          why: 'Unread.',
          command: 'notre runs resume run-1',
          project: null,
          untrusted: false,
          again: true,
          queued: false,
        })
        assert.deepStrictEqual(yield* told, [1], 'the reason shows at once')
        assert.deepStrictEqual(yield* told, [], 'and is told once')

        const levels: Array<ReadonlyArray<number>> = []
        for (let check = 1; check <= 6; check += 1) {
          yield* TestClock.adjust('5 minutes')
          const due = yield* journal.takeDueHolds({ now: yield* Clock.currentTimeMillis, limit: 10, only: undefined })
          assert.strictEqual(due.length, 1)
          levels.push(yield* told)
        }
        assert.deepStrictEqual(levels, [[], [], [], [], [2], []])
      }).pipe(Effect.provide(SqlitePlatform.node({ filename: db })))
    }).pipe(Effect.provide(platform)),
  )

  it.effect('a lease: a live one keeps recovery out, a heartbeat extends it, a release or its lapse lets another owner claim', () =>
    Effect.gen(function* () {
      const { db } = yield* scratch
      yield* Effect.gen(function* () {
        yield* migrate({ plugin: 'runs', migrations })
        const journal = yield* makeJournal({ onEvent: Effect.void, onSignal: Effect.void })
        yield* journal.createRun({
          runId: 'run-1',
          kind: 'k',
          threadId: null,
          input: null,
          snapshot: RunLifecycle.initial('run-1').persisted,
          pin: { identity: 'x', plugins: [] },
        })
        const recover = (owner: string) => journal.claim({ runId: 'run-1', owner, leaseMillis: 100, respectLease: true })
        const { epoch } = Option.getOrThrow(yield* journal.claim({ runId: 'run-1', owner: 'a', leaseMillis: 100, respectLease: false }))
        assert.isTrue(Option.isNone(yield* recover('b')), 'a live lease of another owner')

        yield* TestClock.adjust('60 millis')
        assert.isTrue(yield* journal.heartbeat({ runId: 'run-1', epoch, leaseMillis: 100 }))
        yield* TestClock.adjust('60 millis')
        assert.isTrue(Option.isNone(yield* recover('b')), 'the heartbeat moved the lease past the first deadline')
        assert.isTrue(Option.isSome(yield* recover('a')), 'the owner itself may claim again')

        yield* TestClock.adjust('101 millis')
        const taken = yield* recover('b')
        assert.isTrue(Option.isSome(taken), 'the lease lapsed')
        assert.isFalse(yield* journal.heartbeat({ runId: 'run-1', epoch, leaseMillis: 100 }), 'a superseded driver cannot extend it')

        yield* journal.releaseLease({ runId: 'run-1', epoch: Option.getOrThrow(taken).epoch })
        assert.isTrue(Option.isSome(yield* recover('c')), 'released: free at once')
      }).pipe(Effect.provide(SqlitePlatform.node({ filename: db })))
    }).pipe(Effect.provide(platform)),
  )

  it.live('recovery in another process skips a run whose lease is live and takes it once the lease lapsed', () =>
    Effect.gen(function* () {
      const { db, file } = yield* scratch
      const held = yield* gate('B')
      // Process A drives run-1 and blocks inside activity B; its heartbeat would come long after this test.
      const services = yield* Layer.build(SqlitePlatform.node({ filename: db }))
      const driver = yield* makeKernel([runsPlugin({ lease: 1_000, heartbeat: 3_600_000 }), linesPlugin(), held.plugin]).pipe(Effect.provideContext(services))
      const driving = yield* Effect.forkChild(driver.invoke(runsStart, lines(file, 'A', 'B')))
      yield* held.reached

      // Process B: its own connection, so its own lease owner. Same plugin ids, so the pin matches.
      const idle = yield* gate('none')
      const other = yield* Layer.build(SqlitePlatform.node({ filename: db }))
      const recovering = yield* makeKernel([runsPlugin({ lease: 1_000 }), linesPlugin(), idle.plugin]).pipe(Effect.provideContext(other))
      const early = yield* recovering.invoke(runsRecover, {})
      assert.deepStrictEqual([early.resumed, early.leased.map(lease => lease.runId)], [[], ['run-1']])

      // A clock past the lease: process A stopped heartbeating (as after a crash), so B takes the run and finishes it.
      const late = yield* recovering.invoke(runsRecover, {}).pipe(Effect.provideService(Clock.Clock, yield* clockAhead(2_000)))
      assert.deepStrictEqual(
        late.resumed.map(run => [run.runId, run.state]),
        [['run-1', 'completed']],
      )
      yield* Fiber.interrupt(driving)
      assert.deepStrictEqual(yield* fileLines(file), ['run-1/line:A\tA', 'run-1/line:B\tB'])
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )
})

describe('a driving process keeps its lease through a failed heartbeat', () => {
  /**
   * x1-subagents: a CLI turn failed "never started" because a second process drove it while the first was still about to
   * launch. Another `notre` process writing to the same home holds SQLite's write lock past the driver's busy wait, one
   * heartbeat fails, and the heartbeat fiber ended for good: the lease lapsed and the next recovery took a live run.
   * The driver here waits 200 ms for a lock instead of its default 15 s, so a heartbeat fails while the lock is held.
   */
  it.live('a heartbeat that fails once is retried, so the lease is extended again', () =>
    Effect.gen(function* () {
      const { db, file } = yield* scratch
      const held = yield* gate('B')
      const services = yield* Layer.build(SqlitePlatform.node({ filename: db, busyWait: '200 millis' }))
      const driver = yield* makeKernel([runsPlugin({ lease: 1_000, heartbeat: 100 }), linesPlugin(), held.plugin]).pipe(Effect.provideContext(services))
      const driving = yield* Effect.forkChild(driver.invoke(runsStart, { ...lines(file, 'A', 'B'), runId: 'run-1' }))
      yield* held.reached

      // Another process writing to the same home: its exclusive lock outlasts the driver's busy wait, so it is held until
      // the lease is half a second past due, by which time a heartbeat waited out the busy wait and failed.
      const other = yield* Layer.build(SqlitePlatform.node({ filename: db }))
      const sql = yield* SqlClient.SqlClient.pipe(Effect.provideContext(other))
      const leaseUntil = sql<{ readonly lease_until: number | null }>`SELECT lease_until FROM runs WHERE run_id = 'run-1'`.pipe(
        Effect.map(rows => rows[0]?.lease_until ?? 0),
      )
      yield* sql`BEGIN EXCLUSIVE`
      yield* Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis

        return now > (yield* leaseUntil) + 500
      }).pipe(Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: failed => failed }))
      yield* sql`COMMIT`

      const extended = yield* Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis

        return (yield* leaseUntil) > now + 500
      }).pipe(Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: live => live }), Effect.timeoutOption('2 seconds'))
      assert.isTrue(Option.isSome(extended), 'the driver extended its lease again once the lock was gone')
      yield* Fiber.interrupt(driving)
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )
})

describe('a run id read accepts the prefix a list prints', () => {
  it.live('runs.get finds the run from the first 8 characters, and runs.approve without an id answers the one waiting', () =>
    Effect.gen(function* () {
      const { db, file } = yield* scratch
      const runId = WallClock.randomId()
      yield* restart({
        db,
        use: session =>
          Effect.gen(function* () {
            const parked = yield* session.kernel.invoke(runsStart, { kind: 'fixture.lines', input: { path: file, lines: ['deploy'] }, runId })
            assert.strictEqual(parked.state, 'waitingApproval')

            const found = yield* session.kernel.invoke(runsGet, { runId: runId.slice(0, 8) })
            assert.strictEqual(found.runId, runId, 'the prefix a list prints reads the run')

            const approved = yield* session.kernel.invoke(runsApprove, {})
            assert.isTrue(approved.recorded)
            assert.strictEqual(approved.run.state, 'completed')
          }),
      })
    }).pipe(Effect.provide(platform)),
  )

  it.live('a prefix that names two runs is refused with both ids; approving without an id names the waiting runs', () =>
    Effect.gen(function* () {
      const { db, file } = yield* scratch
      const first = 'deadbeef-1111-4000-8000-000000000001'
      const second = 'deadbeef-2222-4000-8000-000000000002'
      yield* restart({
        db,
        use: session =>
          Effect.gen(function* () {
            for (const runId of [first, second])
              yield* session.kernel.invoke(runsStart, { kind: 'fixture.lines', input: { path: file, lines: ['deploy'] }, runId })

            const ambiguous = yield* Effect.flip(session.kernel.invoke(runsGet, { runId: 'deadbeef' }))
            assert.strictEqual(ambiguous._tag, 'RunStateConflict')
            assert.include(ambiguous.message, first)
            assert.include(ambiguous.message, second)

            const unnamed = yield* Effect.flip(session.kernel.invoke(runsApprove, {}))
            assert.strictEqual(unnamed._tag, 'RunStateConflict')
            assert.include(unnamed.hint, 'notre runs approve')

            const answered = yield* session.kernel.invoke(runsApprove, { runId: first.slice(0, 10) })
            assert.strictEqual(answered.run.runId, first)
            assert.isTrue(answered.recorded)
          }),
      })
    }).pipe(Effect.provide(platform)),
  )
})

describe('runs.list takes the short thread id the runs table prints (qs-2026-12-11b G)', () => {
  it.live('a thread prefix of 8 characters lists that thread’s runs; a prefix two threads share is refused with both', () =>
    Effect.gen(function* () {
      const { db, file } = yield* scratch
      const thread = 'feedface-1111-4000-8000-000000000001'
      const sibling = 'feedface-2222-4000-8000-000000000002'
      yield* restart({
        db,
        use: session =>
          Effect.gen(function* () {
            yield* session.kernel.invoke(runsStart, { ...lines(file, 'A'), runId: 'on-thread', threadId: thread })
            yield* session.kernel.invoke(runsStart, { ...lines(file, 'B'), runId: 'elsewhere', threadId: 'cafe0000-0000-4000-8000-000000000000' })
            const listed = yield* session.kernel.invoke(runsList, { threadId: thread.slice(0, 8) })
            assert.deepStrictEqual(
              listed.map(run => run.runId),
              ['on-thread'],
            )
            assert.deepStrictEqual(
              (yield* session.kernel.invoke(runsList, { threadId: thread })).map(run => run.runId),
              ['on-thread'],
            )
            yield* session.kernel.invoke(runsStart, { ...lines(file, 'C'), runId: 'on-sibling', threadId: sibling })
            const ambiguous = yield* Effect.flip(session.kernel.invoke(runsList, { threadId: 'feedface' }))
            assert.strictEqual(ambiguous._tag, 'RunStateConflict')
            assert.include(ambiguous.message, thread)
            assert.include(ambiguous.message, sibling)
          }),
      })
    }).pipe(Effect.provide(platform)),
  )
})

describe('runs.list filters by the word the approval prompts use', () => {
  it.live('--state parked selects the runs waiting for approval or paused, not the settled ones', () =>
    Effect.gen(function* () {
      const { db, file } = yield* scratch
      yield* restart({
        db,
        use: session =>
          Effect.gen(function* () {
            yield* session.kernel.invoke(runsStart, { ...lines(file, 'A'), runId: 'done' })
            yield* session.kernel.invoke(runsStart, { kind: 'fixture.lines', input: { path: file, lines: ['deploy'] }, runId: 'parked' })
            const parked = yield* session.kernel.invoke(runsList, { states: ['parked'] })
            assert.deepStrictEqual(
              parked.map(run => run.runId),
              ['parked'],
              '`parked` is waitingApproval or paused, never a settled run',
            )
            const waiting = yield* session.kernel.invoke(runsList, { states: ['waitingApproval'] })
            assert.deepStrictEqual(
              waiting.map(run => run.runId),
              ['parked'],
            )
          }),
      })
    }).pipe(Effect.provide(platform)),
  )
})

describe('approval race', () => {
  it.live('an approve and a reject on one wait: the first answer wins and the loser learns who won', () =>
    Effect.gen(function* () {
      const { db, file } = yield* scratch
      yield* restart({
        db,
        use: session =>
          Effect.gen(function* () {
            const parked = yield* session.kernel.invoke(runsStart, lines(file, 'deploy'))
            assert.strictEqual(parked.state, 'waitingApproval')
            const [approved, rejected] = yield* Effect.all(
              [
                session.kernel.invoke(runsApprove, { runId: 'run-1' }).pipe(withInvocation(human('alice'))),
                session.kernel.invoke(runsReject, { runId: 'run-1', reason: 'not on a friday' }).pipe(withInvocation(human('bob'))),
              ],
              { concurrency: 'unbounded' },
            )
            assert.strictEqual(Number(approved.recorded) + Number(rejected.recorded), 1, 'exactly one answer is recorded')
            const winner = approved.recorded
              ? { kind: 'approve' as const, by: 'alice', result: approved }
              : { kind: 'reject' as const, by: 'bob', result: rejected }
            const loser = approved.recorded ? rejected : approved
            assert.isFalse(loser.recorded, 'the second answer changes nothing')
            assert.deepInclude(loser.decision, { kind: winner.kind, by: winner.by }, 'the loser learns which answer won')
            const final = yield* session.kernel.invoke(runsGet, { runId: 'run-1' })
            assert.strictEqual(
              final.state,
              winner.kind === 'approve' ? 'completed' : 'failed',
              'the run follows the winner, not whichever signal the driver read first',
            )
            assert.deepStrictEqual(
              yield* fileLines(file),
              winner.kind === 'approve' ? ['run-1/line:deploy\tdeploy'] : ['run-1/line:approval\tapproval'],
              'the side effect matches the winning decision',
            )
          }),
      })
    }).pipe(Effect.provide(platform)),
  )

  it.live('two approvals on one wait: one is recorded and the other names the winner', () =>
    Effect.gen(function* () {
      const { db, file } = yield* scratch
      yield* restart({
        db,
        use: session =>
          Effect.gen(function* () {
            yield* session.kernel.invoke(runsStart, lines(file, 'deploy'))
            const [alice, bob] = yield* Effect.all(
              [
                session.kernel.invoke(runsApprove, { runId: 'run-1' }).pipe(withInvocation(human('alice'))),
                session.kernel.invoke(runsApprove, { runId: 'run-1' }).pipe(withInvocation(human('bob'))),
              ],
              { concurrency: 'unbounded' },
            )
            assert.strictEqual(Number(alice.recorded) + Number(bob.recorded), 1, 'the approval id is answered once')
            const winner = alice.recorded ? alice : bob
            const loser = alice.recorded ? bob : alice
            assert.isTrue(winner.recorded)
            assert.isFalse(loser.recorded)
            assert.deepInclude(loser.decision, { kind: 'approve', by: winner.recorded && alice.recorded ? 'alice' : 'bob' })
          }),
      })
    }).pipe(Effect.provide(platform)),
  )

  it.live('a late approve on a run that moved on reports the journaled decision', () =>
    Effect.gen(function* () {
      const { db, file } = yield* scratch
      yield* restart({
        db,
        use: session =>
          Effect.gen(function* () {
            yield* session.kernel.invoke(runsStart, lines(file, 'deploy'))
            const first = yield* session.kernel.invoke(runsApprove, { runId: 'run-1' }).pipe(withInvocation(human('alice')))
            assert.isTrue(first.recorded)
            assert.deepInclude(first.decision, { kind: 'approve', by: 'alice' })
            const late = yield* session.kernel.invoke(runsApprove, { runId: 'run-1' }).pipe(withInvocation(human('bob')))
            assert.isFalse(late.recorded)
            assert.deepInclude(late.decision, { kind: 'approve', by: 'alice' }, 'the settled path keeps the winner')
            const contradicted = yield* session.kernel.invoke(runsReject, { runId: 'run-1', approval: 'approval:1', reason: 'again' })
            assert.isFalse(contradicted.recorded)
            assert.deepInclude(contradicted.decision, { kind: 'approve', by: 'alice' })
          }),
      })
    }).pipe(Effect.provide(platform)),
  )
})
