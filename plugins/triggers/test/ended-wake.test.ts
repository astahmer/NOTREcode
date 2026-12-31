import type { TriggerSpec } from '@notrecode/runtime-contracts/trigger-spec'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import type { KernelShape } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { runsCancel, runsStart } from '@notrecode/runs'
import { messagesList, messagesSend, threadsArchive, threadsCreate, threadsUnarchive } from '@notrecode/threads/contracts'
import { Duration, Effect, Option, Ref, Schema, Sink, Stream } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import { TestClock } from 'effect/testing'
import { type Fire, triggersCreate, triggersHistory, triggersList } from '../src/index.ts'
import { as, boot, type Recorded, scratch, status, supervise } from './harness.ts'

/**
 * A wait whose target is finished or gone can never fire. It used to stay armed, so its subagent read as waiting for days
 * (owner, 2026-12-24: 115 h, 110 h, 32 h). It ends itself, and tells the thread it never woke, once.
 */

const turn = defineOperation({
  id: 'agent.run',
  kind: 'mutation',
  description: 'Records the thread a turn starts in. Runs only when the person asked.',
  input: Schema.Struct({ threadId: Schema.String, message: Schema.Json }),
  output: Schema.Struct({ runId: Schema.String, started: Schema.Boolean, state: Schema.String }),
})

const queued = defineOperation({
  id: 'agent.queue.add',
  kind: 'mutation',
  description: 'Records the thread a message is queued in. Runs only when the person asked.',
  input: Schema.Struct({ threadId: Schema.String, text: Schema.String, clientId: Schema.String }),
  output: Schema.Struct({ queued: Schema.Struct({ id: Schema.String }) }),
})

/** Takes every turn and queued message, archived thread or not: only the pipeline can hold one back. */
const turnsPlugin = (woken: Ref.Ref<ReadonlyArray<string>>) =>
  definePlugin({
    id: 'fixture-turns',
    version: '1.0.0',
    operations: [turn, queued],
    setup: Effect.succeed([
      contribute(turn).impl({
        name: 'turn',
        run: input =>
          Effect.as(
            Ref.update(woken, before => [...before, input.threadId]),
            { runId: 'run-woken', started: true, state: 'running' },
          ),
      }),
      contribute(queued).impl({
        name: 'queued',
        run: input =>
          Effect.as(
            Ref.update(woken, before => [...before, input.threadId]),
            { queued: { id: input.clientId } },
          ),
      }),
    ]),
  })

const setup = Effect.gen(function* () {
  const { db } = yield* scratch
  const calls = yield* Ref.make<ReadonlyArray<Recorded>>([])
  const kernel = yield* boot({ db, calls, triggers: { reconcileInterval: '1 minute', quietLimit: '3 hours' } })
  const thread = yield* as(kernel.invoke(threadsCreate, { title: 'waits' }))
  const arm = (spec: Pick<TriggerSpec, 'name' | 'source' | 'where' | 'once'>) =>
    as(kernel.invoke(triggersCreate, { ...spec, action: { _tag: 'Wake', threadId: thread.id } }))

  return { kernel, thread, arm }
})

/** Moves the clock in steps of a minute, so each poll and look on the way runs. */
const pass = (time: Duration.Input) =>
  Effect.forEach(Array.from({ length: Math.ceil(Duration.toMinutes(Duration.fromInputUnsafe(time))) }), () => TestClock.adjust('1 minute'), { discard: true })

/** The next fire within `time`, none when nothing fired. */
const nextWithin = (next: Effect.Effect<Fire>, time: Duration.Input) => Effect.raceFirst(Effect.asSome(next), Effect.as(pass(time), Option.none<Fire>()))

const told = (kernel: KernelShape, thread: string) =>
  Effect.map(as(kernel.invoke(messagesList, { thread })), page =>
    page.messages.flatMap(message => message.parts.flatMap(part => (part._tag === 'Text' ? [part.text] : []))),
  )

const enabled = (kernel: KernelShape) => Effect.map(kernel.invoke(triggersList, {}), triggers => triggers.map(trigger => trigger.enabled))

describe('a wait that nothing can end any more', () => {
  it.effect('a timer whose one instant passed without waking its thread ends, and says so once', () =>
    Effect.gen(function* () {
      const { kernel, thread, arm } = yield* setup
      const trigger = yield* arm({ name: 'deploy check', source: { type: 'timer', config: { after: '30m' } }, where: [{ path: 'data.none', equals: 'x' }] })
      const fires = yield* supervise(kernel)

      const ended = Option.getOrThrow(yield* nextWithin(fires.next, '40 minutes'))
      assert.deepInclude(ended, { triggerId: trigger.id, outcome: 'ended', reason: 'its time has passed' })
      assert.deepStrictEqual(yield* enabled(kernel), [false])
      yield* pass('10 minutes')
      const notes = yield* told(kernel, thread.id)
      assert.lengthOf(notes, 1)
      assert.include(notes[0], 'Wake "deploy check" ended: its time has passed.')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('a wake on a run that was cancelled ends when it waited for another state', () =>
    Effect.gen(function* () {
      const { kernel, thread, arm } = yield* setup
      yield* as(kernel.invoke(runsStart, { kind: 'fixture.await', input: { event: 'never' }, runId: 'run-1' }))
      yield* arm({ name: 'run done', source: { type: 'run', config: { runIds: ['run-1'], states: ['completed'] } }, once: true })
      const fires = yield* supervise(kernel)

      assert.isTrue(Option.isNone(yield* nextWithin(fires.next, '10 minutes')), 'a run that still goes is waited for')
      yield* as(kernel.invoke(runsCancel, { runId: 'run-1' }))
      const ended = Option.getOrThrow(yield* nextWithin(fires.next, '5 minutes'))
      assert.deepInclude(ended, { outcome: 'ended', reason: 'the run it waits for is over' })
      assert.deepStrictEqual(yield* enabled(kernel), [false])
      assert.lengthOf(yield* told(kernel, thread.id), 1)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('a wake on a run nothing knows is kept for its first hour, then ends', () =>
    Effect.gen(function* () {
      const { kernel, arm } = yield* setup
      yield* arm({ name: 'gone run', source: { type: 'run', config: { runIds: ['no-such-run'] } }, once: true })
      const fires = yield* supervise(kernel)

      assert.isTrue(Option.isNone(yield* nextWithin(fires.next, '55 minutes')), 'the run may still start')
      assert.strictEqual(Option.getOrThrow(yield* nextWithin(fires.next, '15 minutes')).outcome, 'ended')
      assert.deepStrictEqual(yield* enabled(kernel), [false])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('a one-time poll that answers the same for the quiet limit ends; a standing one goes on', () =>
    Effect.gen(function* () {
      yield* Ref.set(status, { state: 'OPEN' })
      const { kernel, thread, arm } = yield* setup
      const poll = { type: 'poll', config: { operation: 'fixture.status', every: '5m' } }
      const once = yield* arm({ name: 'one time', source: poll, once: true })
      const standing = yield* arm({ name: 'standing', source: poll, once: false })
      const fires = yield* supervise(kernel)

      assert.isTrue(Option.isNone(yield* nextWithin(fires.next, '2 hours')))
      const ended = Option.getOrThrow(yield* nextWithin(fires.next, '90 minutes'))
      assert.deepInclude(ended, { triggerId: once.id, outcome: 'ended', reason: 'poll fixture.status answered the same for 3 hours' })
      assert.isTrue(Option.isNone(yield* nextWithin(fires.next, '4 hours')))
      const left = yield* kernel.invoke(triggersList, { enabled: true })
      assert.deepStrictEqual(
        left.map(trigger => trigger.id),
        [standing.id],
      )
      assert.lengthOf(yield* told(kernel, thread.id), 1)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('a poll whose value moves within the limit is still waited for', () =>
    Effect.gen(function* () {
      yield* Ref.set(status, { state: 'OPEN' })
      const { kernel, arm } = yield* setup
      const trigger = yield* arm({
        name: 'merged',
        source: { type: 'poll', config: { operation: 'fixture.status', every: '5m' } },
        where: [{ path: 'data.current.state', equals: 'MERGED' }],
        once: true,
      })
      const fires = yield* supervise(kernel)
      for (const state of ['REVIEW', 'APPROVED']) {
        assert.isTrue(Option.isNone(yield* nextWithin(fires.next, '2 hours')))
        yield* Ref.set(status, { state })
      }
      assert.isTrue(Option.isNone(yield* nextWithin(fires.next, '2 hours')), 'six hours in all, never three without a change')
      assert.deepStrictEqual(yield* enabled(kernel), [true])
      assert.deepStrictEqual(yield* kernel.invoke(triggersHistory, { id: trigger.id }), [])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('its ending starts one turn in a live thread and none in an archived one, sent or queued', () =>
    Effect.gen(function* () {
      const { db } = yield* scratch
      const calls = yield* Ref.make<ReadonlyArray<Recorded>>([])
      const woken = yield* Ref.make<ReadonlyArray<string>>([])
      const kernel = yield* boot({ db, calls, triggers: { reconcileInterval: '1 minute', quietLimit: '3 hours' }, plugins: [turnsPlugin(woken)] })
      const live = yield* as(kernel.invoke(threadsCreate, { title: 'live' }))
      const archived = yield* as(kernel.invoke(threadsCreate, { title: 'archived' }))
      const source = { type: 'timer', config: { after: '30m' } }
      const where = [{ path: 'data.none', equals: 'x' }]
      yield* as(kernel.invoke(triggersCreate, { name: 'live', source, where, action: { _tag: 'Wake', threadId: live.id } }))
      // Archived first: archiving turns off the wakes it finds, so only one armed afterwards still meets an archived thread.
      yield* as(kernel.invoke(threadsArchive, { thread: archived.id }))
      yield* as(kernel.invoke(triggersCreate, { name: 'sent', source, where, action: { _tag: 'Wake', threadId: archived.id } }))
      yield* as(kernel.invoke(triggersCreate, { name: 'queued', source, where, action: { _tag: 'Wake', threadId: archived.id, queue: true } }))
      const fires = yield* supervise(kernel)

      const ended = yield* Effect.forEach([1, 2, 3], () => Effect.map(nextWithin(fires.next, '40 minutes'), Option.getOrThrow))
      assert.sameMembers(
        ended.map(fire => `${fire.triggerName} ${fire.outcome}`),
        ['live ended', 'sent ended', 'queued ended'],
      )
      assert.deepStrictEqual(yield* Ref.get(woken), [live.id])
      assert.deepStrictEqual(yield* enabled(kernel), [false, false, false])
      const reasons = new Map(ended.map(fire => [fire.triggerName, fire.reason]))
      assert.strictEqual(reasons.get('live'), 'its time has passed')
      for (const name of ['sent', 'queued'])
        assert.strictEqual(
          reasons.get(name),
          `its time has passed. Its thread is archived, so it was not told: restore the thread (notre threads unarchive ${archived.id}), then arm a new wake there`,
        )

      // What a person writes is not the pipeline's: the thread itself answers it, archived or restored.
      const write = as(kernel.invoke(messagesSend, { thread: archived.id, parts: [{ _tag: 'Text', text: 'from a person' }] }))
      assert.strictEqual((yield* Effect.flip(write))._tag, 'ThreadArchived')
      yield* as(kernel.invoke(threadsUnarchive, { thread: archived.id }))
      yield* write
      assert.deepStrictEqual(yield* told(kernel, archived.id), ['from a person'])

      // Restored, the thread is woken again: by a wake that fires, and by one that ends.
      yield* as(kernel.invoke(triggersCreate, { name: 'fires', source, action: { _tag: 'Wake', threadId: archived.id } }))
      yield* as(kernel.invoke(triggersCreate, { name: 'ends', source, where, action: { _tag: 'Wake', threadId: archived.id } }))
      const later = yield* Effect.forEach([1, 2], () => Effect.map(nextWithin(fires.next, '40 minutes'), Option.getOrThrow))
      assert.sameMembers(
        later.map(fire => `${fire.triggerName} ${fire.outcome}`),
        ['fires fired', 'ends ended'],
      )
      assert.deepStrictEqual(yield* Ref.get(woken), [live.id, archived.id, archived.id])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})

/** A pull request as `gh pr view` prints it, with the checks the rollup holds. */
const pullRequest = (state: 'OPEN' | 'CLOSED' | 'MERGED', rollup: ReadonlyArray<{ readonly status: string; readonly conclusion?: string }> = []) => ({
  state,
  url: 'https://github.com/acme/app/pull/12',
  title: 'Speed up the parser',
  mergedAt: state === 'MERGED' ? '2026-12-01T00:00:00Z' : null,
  reviewDecision: null,
  headRefOid: 'a1',
  comments: [],
  statusCheckRollup: rollup,
})

/** A `gh` that answers `pr view` with the snapshot the test holds at that moment. No real `gh` runs. */
const prGh = (snapshot: { current: unknown }) =>
  ChildProcessSpawner.make(command => {
    if (command._tag !== 'StandardCommand') return Effect.die(new Error('a pipeline is not answered here'))
    const stdout = Stream.encodeText(Stream.make(JSON.stringify(snapshot.current)))
    const stderr = Stream.empty
    const exitCode = Effect.succeed(ChildProcessSpawner.ExitCode(0))

    return Effect.succeed(
      ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode,
        exitStatus: Effect.map(exitCode, code => ({ _tag: 'Exited', code })),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        stdin: Sink.drain,
        stdout,
        stderr,
        all: Stream.merge(stdout, stderr),
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
        unref: Effect.succeed(Effect.void),
      }),
    )
  })

describe('a pull request wait that its pull request closes', () => {
  const pullRequestSetup = (snapshot: { current: unknown }) =>
    Effect.gen(function* () {
      const { db } = yield* scratch
      const calls = yield* Ref.make<ReadonlyArray<Recorded>>([])
      const woken = yield* Ref.make<ReadonlyArray<string>>([])
      const kernel = yield* boot({
        db,
        calls,
        spawner: prGh(snapshot),
        triggers: { reconcileInterval: '1 day', restartDelay: '1 day' },
        plugins: [turnsPlugin(woken)],
      })
      const thread = yield* as(kernel.invoke(threadsCreate, { title: 'waits for the pull request' }))
      const arm = (events: ReadonlyArray<string>, once: boolean) =>
        as(
          kernel.invoke(triggersCreate, {
            name: 'pull request wait',
            source: { type: 'github.pr', config: { repo: 'acme/app', number: 12, every: '1 minute', events } },
            once,
            action: { _tag: 'Wake', threadId: thread.id },
          }),
        )

      return { kernel, arm }
    })

  it.effect('a one-time wait for merged ends, and says so, when its pull request is closed without a merge', () => {
    const snapshot = { current: pullRequest('OPEN') }

    return Effect.gen(function* () {
      const { kernel, arm } = yield* pullRequestSetup(snapshot)
      const trigger = yield* arm(['merged'], true)
      const fires = yield* supervise(kernel)

      assert.isTrue(Option.isNone(yield* nextWithin(fires.next, '3 minutes')), 'an open pull request is waited for')
      snapshot.current = pullRequest('CLOSED')
      const ended = Option.getOrThrow(yield* nextWithin(fires.next, '5 minutes'))
      assert.deepInclude(ended, {
        triggerId: trigger.id,
        outcome: 'ended',
        reason: 'Pull request acme/app#12 was closed without a merge; if it is reopened, set a new wait',
      })
      assert.deepStrictEqual(yield* enabled(kernel), [false])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  })

  it.effect('a one-time wait for checks goes on while its pull request is closed and the checks run, and fires when they finish', () => {
    const snapshot = { current: pullRequest('OPEN', [{ status: 'IN_PROGRESS' }]) }

    return Effect.gen(function* () {
      const { kernel, arm } = yield* pullRequestSetup(snapshot)
      yield* arm(['checks'], true)
      const fires = yield* supervise(kernel)

      assert.isTrue(Option.isNone(yield* nextWithin(fires.next, '3 minutes')))
      snapshot.current = pullRequest('CLOSED', [{ status: 'IN_PROGRESS' }])
      assert.isTrue(Option.isNone(yield* nextWithin(fires.next, '5 minutes')), 'the checks still run: the wait goes on')
      snapshot.current = pullRequest('CLOSED', [{ status: 'COMPLETED', conclusion: 'SUCCESS' }])
      const fired = Option.getOrThrow(yield* nextWithin(fires.next, '5 minutes'))
      assert.strictEqual(fired.event.key, 'pr:acme/app#12:checks:a1:passing')
      assert.isTrue(Option.isNone(yield* nextWithin(fires.next, '5 minutes')), 'the finished check fired once')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  })

  it.effect('a one-time wait for a reopened pull request goes on while it is closed, and fires when it is reopened', () => {
    const snapshot = { current: pullRequest('CLOSED') }

    return Effect.gen(function* () {
      const { kernel, arm } = yield* pullRequestSetup(snapshot)
      yield* arm(['reopened'], true)
      const fires = yield* supervise(kernel)

      assert.isTrue(Option.isNone(yield* nextWithin(fires.next, '10 minutes')), 'a closed pull request can still be reopened')
      snapshot.current = pullRequest('OPEN')
      const fired = Option.getOrThrow(yield* nextWithin(fires.next, '5 minutes'))
      assert.strictEqual(fired.event.key, 'pr:acme/app#12:reopened:open')
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  })

  it.effect('a wait that is not one-time for checks is not ended by its pull request closing', () => {
    const snapshot = { current: pullRequest('OPEN', [{ status: 'IN_PROGRESS' }]) }

    return Effect.gen(function* () {
      const { kernel, arm } = yield* pullRequestSetup(snapshot)
      yield* arm(['checks'], false)
      const fires = yield* supervise(kernel)

      assert.isTrue(Option.isNone(yield* nextWithin(fires.next, '3 minutes')))
      snapshot.current = pullRequest('CLOSED', [{ status: 'IN_PROGRESS' }])
      assert.isTrue(Option.isNone(yield* nextWithin(fires.next, '10 minutes')), 'a standing wait does not end')
      assert.deepStrictEqual(yield* enabled(kernel), [true])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
  })
})
