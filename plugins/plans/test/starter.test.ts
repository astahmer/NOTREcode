import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { agentRun, agentThreadRoute, type ThreadModelRoute, TurnRouteMissing } from '@notrecode/agent-loop/contracts'
import { contribute } from '@notrecode/kernel/contribution'
import { CallerGrant, callerRootedAtOwner, CurrentInvocation, type Invocation, type Participant, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { type CheckDefinition, checksRun } from '@notrecode/project-checks/contracts'
import { runsStop, runsCompensate, runsGet, runsRetry, runsSignal, runsStart } from '@notrecode/runs'
import { renderOutput } from '@notrecode/runtime-contracts/render'
import { messagesList, threadsCreate } from '@notrecode/threads/contracts'
import { Effect, FileSystem, Path, Queue, Schema, type Scope } from 'effect'
import { SqlClient } from 'effect/sql'
import { type PlanDefinition, planExposures, plansApprove, plansCancel, plansExtend, plansResume, plansStart } from '../src/index.ts'
import { agentIn, alice, session, turnCounter, untilApproval, untilState } from './harness.ts'

/** A plan's steps run for whoever started the plan, and an action that person has to do themselves waits for them. */

interface Seen {
  readonly operation: string
  readonly caller: Participant
  readonly grant: ReadonlyArray<string> | null
  readonly rooted: boolean
}

const Nothing = Schema.Struct({})
const note = defineOperation({
  id: 'fixture.note',
  kind: 'mutation',
  description: 'Records who called it. Runs only when the user asked.',
  input: Nothing,
  output: Nothing,
})
const sign = defineOperation({
  id: 'fixture.sign',
  kind: 'mutation',
  description: 'Records who signed. Runs only when the user asked.',
  personOnly: 'sign it',
  input: Nothing,
  output: Nothing,
})

class FixtureRefused extends Schema.TaggedError<FixtureRefused>()('FixtureRefused', { message: Schema.String }) {}
const refuse = defineOperation({
  id: 'fixture.refuse',
  kind: 'mutation',
  description: 'Refuses everybody. Runs only when the user asked.',
  input: Nothing,
  output: Nothing,
  error: FixtureRefused,
})

const crash = defineOperation({
  id: 'fixture.crash',
  kind: 'mutation',
  description: 'Breaks the next run of the checks. Runs only when the user asked.',
  input: Nothing,
  output: Nothing,
})

const recordsCallers = (seen: Queue.Queue<Seen>) => {
  const recorded = (operation: string) => () =>
    Effect.gen(function* () {
      const grant = yield* CallerGrant
      yield* Queue.offer(seen, {
        operation,
        caller: (yield* CurrentInvocation).participant,
        grant: grant === undefined ? null : [...grant],
        rooted: yield* callerRootedAtOwner,
      })

      return {}
    })
  let breaks = false

  return definePlugin({
    id: 'fixture-callers',
    version: '1.0.0',
    operations: [note, sign, refuse, crash],
    setup: Effect.succeed([
      contribute(note).impl({ name: 'note', run: recorded(note.id) }),
      contribute(sign).impl({ name: 'sign', run: recorded(sign.id) }),
      contribute(refuse).impl({ name: 'refuse', run: () => Effect.fail(new FixtureRefused({ message: 'only a person sets this' })) }),
      contribute(crash).impl({ name: 'crash', run: () => Effect.sync(() => ((breaks = true), {})) }),
      contribute(checksRun).around({
        name: 'fixture-crash',
        wrap: next => input =>
          Effect.suspend(() => {
            if (!breaks) return next(input)
            breaks = false

            return Effect.die('the process broke while it ran the checks')
          }),
      }),
    ]),
  })
}

const green: CheckDefinition = { id: 'green', command: 'echo' }
const holds = { _tag: 'Checks', checks: ['green'] } as const
const call = (operation: string) => ({ _tag: 'Invoke', operation, input: {} }) as const

const planOf = (...steps: PlanDefinition['steps']): PlanDefinition => ({ title: 'Sign the release', steps })

const signed = planOf({ key: 'sign', title: 'Sign it', run: [call('fixture.note'), call('fixture.sign'), call('fixture.note')], condition: holds })

type Body = (input: {
  readonly kernel: KernelShape
  readonly seen: Queue.Queue<Seen>
}) => Effect.Effect<void, unknown, Kernel | SqlClient.SqlClient | Scope.Scope>

/** One home, one process lifetime per body: what a later one sees is what the first left on disk. */
const scenario = (title: string, ...bodies: ReadonlyArray<Body>) =>
  it.effect(
    title,
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const root = yield* fs.makeTempDirectoryScoped()
        const seen = yield* Queue.unbounded<Seen>()
        const agent = yield* turnCounter
        yield* Effect.forEach(bodies, body =>
          session({
            home: path.join(root, 'home'),
            agent,
            checks: { root, definitions: [green] },
            plugins: [recordsCallers(seen)],
            use: Effect.flatMap(Kernel, kernel => body({ kernel, seen })),
          }),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    20_000,
  )

const startedBy = (kernel: KernelShape, caller: (thread: string) => Invocation, plan: PlanDefinition) =>
  Effect.gen(function* () {
    const thread = yield* kernel.invoke(threadsCreate, { title: 'a plan and its starter' }).pipe(withInvocation(alice))
    const started = yield* kernel.invoke(plansStart, { threadId: thread.id, plan }).pipe(withInvocation(caller(thread.id)))

    return { thread: thread.id, ...started }
  })

describe('an action that needs a person', () => {
  scenario('parks its step and says which one, although the condition holds', ({ kernel, seen }) =>
    Effect.gen(function* () {
      const started = yield* startedBy(kernel, agentIn, signed)
      assert.strictEqual(started.state, 'waiting', 'the step passed over work nobody did')
      assert.strictEqual(yield* Queue.size(seen), 1)

      const run = yield* kernel.invoke(runsGet, { runId: started.runId })
      assert.strictEqual(run.pendingWait?.event, 'plan.extend')
      assert.include(run.pendingWait?.reason?.detail ?? '', 'action 2 of step sign needs a person: fixture.sign')
      assert.include(run.pendingWait?.reason?.hint ?? '', `notre plans extend ${started.id}`)

      const tool = planExposures.find(each => each._tag === 'Tool' && each.operation === 'plans.get')
      if (tool?._tag !== 'Tool' || tool.render === undefined) return assert.fail('plans.get has a render spec')
      const shown = renderOutput({ spec: tool.render, output: yield* kernel.invokeEncoded('plans.get', { id: started.id }).pipe(withInvocation(alice)) })
      const text = (shown?.lines ?? []).map(line => line.text).join('\n')
      assert.include(text, 'waiting: action 2 of step sign needs a person: fixture.sign')
      assert.include(text, 'next: Do it yourself')
    }),
  )

  scenario('waits for that person too when a person started the plan', ({ kernel, seen }) =>
    Effect.gen(function* () {
      const started = yield* startedBy(kernel, () => alice, signed)
      const run = yield* kernel.invoke(runsGet, { runId: started.runId })
      assert.strictEqual(run.state, 'waiting')
      assert.include(run.pendingWait?.reason?.detail ?? '', 'action 2 of step sign needs a person: fixture.sign')
      assert.strictEqual(yield* Queue.size(seen), 1, 'the plan signed in the name of the person who started it')
    }),
  )

  scenario('goes on after it once a person says it is done, and runs nothing twice', ({ kernel, seen }) =>
    Effect.gen(function* () {
      const started = yield* startedBy(kernel, agentIn, signed)
      yield* kernel.invoke(plansExtend, { id: started.id, rounds: 1, justification: 'signed it' }).pipe(withInvocation(alice))
      assert.strictEqual((yield* kernel.invoke(runsGet, { runId: started.runId })).state, 'completed')
      assert.deepStrictEqual(
        (yield* Queue.takeAll(seen)).map(each => each.operation),
        ['fixture.note', 'fixture.note'],
      )
    }),
  )

  scenario('is told in the thread when it was declared for after a step, which stays done', ({ kernel }) =>
    Effect.gen(function* () {
      const started = yield* startedBy(
        kernel,
        agentIn,
        planOf({ key: 'work', title: 'Work', run: [call('fixture.note')], condition: holds, after: [call('fixture.sign')] }),
      )
      yield* untilState(started.runId, 'completed')
      const told = JSON.stringify(yield* kernel.invoke(messagesList, { thread: started.thread }).pipe(withInvocation(alice)))
      assert.include(told, 'stopped at action 1 of 1')
      assert.include(told, 'It needs a person: do it yourself')
    }),
  )

  scenario('is not said to be done by an agent, nor by an event that claims it', ({ kernel, seen }) =>
    Effect.gen(function* () {
      const started = yield* startedBy(kernel, agentIn, signed)
      const refused = yield* Effect.flip(
        kernel.invoke(plansExtend, { id: started.id, rounds: 1, justification: 'on it' }).pipe(withInvocation(agentIn(started.thread))),
      )
      assert.include(JSON.stringify(refused), 'waits for a person')

      const data = { rounds: 1, by: 'local', justification: 'signed', person: true }
      yield* kernel.invoke(runsSignal, { event: 'plan.extend', runId: started.runId, data }).pipe(withInvocation(agentIn(started.thread)))
      const run = yield* kernel.invoke(runsGet, { runId: started.runId })
      assert.strictEqual(run.state, 'waiting')
      assert.include(run.pendingWait?.reason?.detail ?? '', 'needs a person')
      assert.strictEqual(yield* Queue.size(seen), 1, 'the wait ran the actions before it again')
    }),
  )
})

const settled: ThreadModelRoute = { model: 'scripted/default', account: null, effort: null }

/** An agent loop whose thread keeps no model: a start is told which one it settled, and a turn that names none is refused. */
const forgetsRoutes = (ran: Queue.Queue<ThreadModelRoute>) =>
  definePlugin({
    id: 'fixture-routes',
    version: '1.0.0',
    operations: [agentThreadRoute],
    setup: Effect.succeed([
      contribute(agentThreadRoute).impl({ name: 'settles', run: () => Effect.succeed({ source: 'person', route: settled }) }),
      contribute(agentRun).around({
        name: 'fixture-unrouted',
        wrap: next => input =>
          input.route === undefined
            ? Effect.fail(new TurnRouteMissing({ thread: input.threadId, hint: 'Pick a model first.' }))
            : Effect.andThen(Queue.offer(ran, input.route), next(input)),
      }),
    ]),
  })

describe('a round on a thread that keeps no model', () => {
  it.effect(
    'runs on the one the start settled, after an approval in another process too',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const root = yield* fs.makeTempDirectoryScoped()
        const ran = yield* Queue.unbounded<ThreadModelRoute>()
        const life = { home: path.join(root, 'home'), agent: yield* turnCounter, checks: { root, definitions: [green] }, plugins: [forgetsRoutes(ran)] }
        const plan = planOf(
          { key: 'gate', title: 'Approve it', condition: { _tag: 'Approval', reason: 'production' } },
          { key: 'work', title: 'Work', do: 'Do the work.', condition: holds },
        )
        const started = yield* session({ ...life, use: Effect.flatMap(Kernel, kernel => startedBy(kernel, () => alice, plan)) })
        yield* session({
          ...life,
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            yield* kernel.invoke(plansApprove, { id: started.id }).pipe(withInvocation(alice))
            yield* untilState(started.runId, 'completed')
          }),
        })
        assert.deepStrictEqual(yield* Queue.takeAll(ran), [settled])
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    20_000,
  )
})

/** Refuses with an error of its own, as an operation does that checks for a person itself. */
const failing = call('fixture.refuse')

describe('an action that failed', () => {
  scenario('is named by the approval that follows it', ({ kernel }) =>
    Effect.gen(function* () {
      const step = { key: 'gate', title: 'Approve it', run: [call('fixture.note'), failing], condition: { _tag: 'Approval', reason: 'production' } } as const
      const started = yield* startedBy(kernel, () => alice, planOf(step))
      yield* untilApproval(started.runId)
      const asked = (yield* kernel.invoke(runsGet, { runId: started.runId })).pendingApproval?.reason ?? ''
      assert.include(asked.split('\n')[0], 'action 2 of 2 failed')
      assert.include(asked, 'only a person sets this')
    }),
  )

  scenario('is told in the thread when the condition holds anyway', ({ kernel }) =>
    Effect.gen(function* () {
      const started = yield* startedBy(kernel, () => alice, planOf({ key: 'work', title: 'Work', run: [failing, call('fixture.note')], condition: holds }))
      yield* untilState(started.runId, 'completed')
      const told = JSON.stringify(yield* kernel.invoke(messagesList, { thread: started.thread }).pipe(withInvocation(alice)))
      assert.include(told, 'action 1 of 2 failed')
      assert.include(told, 'only a person sets this')
    }),
  )

  scenario('is named by a step that waits for an event', ({ kernel }) =>
    Effect.gen(function* () {
      const step = { key: 'ship', title: 'Ship', run: [failing], condition: { _tag: 'Event', name: 'shipped' } } as const
      const started = yield* startedBy(kernel, () => alice, planOf(step))
      const run = yield* kernel.invoke(runsGet, { runId: started.runId })
      assert.strictEqual(run.pendingWait?.event, 'shipped')
      assert.include(run.pendingWait?.reason?.detail ?? '', 'only a person sets this')
    }),
  )
})

const bob: Invocation = { participant: { id: 'bob', kind: 'human' }, scope: {}, correlationId: 'bob' }

/** Every call so far acted as the plan, for `starter` and nobody else. */
const allFor = (seen: Queue.Queue<Seen>, id: string, starter: Participant, calls: number) =>
  Effect.gen(function* () {
    const recorded = yield* Queue.takeAll(seen)
    assert.strictEqual(recorded.length, calls)
    for (const each of recorded) assert.deepStrictEqual(each.caller, { id: `plan:${id}`, kind: 'automation', onBehalfOf: starter })

    return recorded
  })

const gate = { key: 'gate', title: 'Approve it', condition: { _tag: 'Approval', reason: 'production', by: ['bob'] } } as const
const work = { key: 'work', title: 'Work', run: [call('fixture.note')], condition: holds } as const

describe("a plan's steps", () => {
  scenario('act as the plan for its starter, also after somebody else approved', ({ kernel, seen }) =>
    Effect.gen(function* () {
      const started = yield* startedBy(kernel, () => alice, planOf({ ...work, key: 'before' }, gate, work))
      yield* untilApproval(started.runId)
      yield* kernel.invoke(plansApprove, { id: started.id }).pipe(withInvocation(bob))
      yield* untilState(started.runId, 'completed')
      const calls = yield* allFor(seen, started.id, alice.participant, 2)
      assert.deepStrictEqual(
        calls.map(each => ({ grant: each.grant, rooted: each.rooted })),
        [
          { grant: null, rooted: true },
          { grant: null, rooted: true },
        ],
      )
    }),
  )

  scenario('act for its starter after somebody else resumed a paused plan', ({ kernel, seen }) =>
    Effect.gen(function* () {
      // A paused run stops at its next step, so the plan pauses itself before the work that follows.
      const started = yield* startedBy(kernel, () => alice, planOf({ ...work, key: 'pause', run: [call('plans.pause')] }, work))
      yield* untilState(started.runId, 'paused')
      yield* kernel.invoke(plansResume, { id: started.id }).pipe(withInvocation(bob))
      yield* untilState(started.runId, 'completed')
      yield* allFor(seen, started.id, alice.participant, 1)
    }),
  )

  scenario('act for its starter after somebody else retried a failed plan, and none runs twice', ({ kernel, seen }) =>
    Effect.gen(function* () {
      const started = yield* startedBy(kernel, () => alice, planOf({ ...work, run: [call('fixture.note'), call('fixture.crash')] }, { ...work, key: 'after' }))
      assert.strictEqual(started.state, 'failed')
      yield* kernel.invoke(runsRetry, { runId: started.runId }).pipe(withInvocation(bob))
      yield* untilState(started.runId, 'completed')
      yield* allFor(seen, started.id, alice.participant, 2)
    }),
  )

  scenario('keep a restricted starter restricted, whoever continues the plan', ({ kernel, seen }) =>
    Effect.gen(function* () {
      const granted = ['plans.start', 'runs.start', 'checks.run', 'fixture.note']
      const started = yield* startedBy(kernel, () => alice, planOf(gate, work)).pipe(Effect.provideService(CallerGrant, new Set(granted)))
      yield* untilApproval(started.runId)
      yield* kernel.invoke(plansApprove, { id: started.id }).pipe(withInvocation(bob))
      yield* untilState(started.runId, 'completed')
      const [only] = yield* allFor(seen, started.id, alice.participant, 1)
      assert.deepStrictEqual([only?.grant, only?.rooted], [granted, false])
    }),
  )

  const kept = { id: '', runId: '' }
  scenario(
    'act for its starter in the process after a restart',
    ({ kernel }) =>
      Effect.gen(function* () {
        const started = yield* startedBy(kernel, agentIn, planOf(gate, work))
        yield* untilApproval(started.runId)
        Object.assign(kept, { id: started.id, runId: started.runId })
      }),
    ({ kernel, seen }) =>
      Effect.gen(function* () {
        yield* kernel.invoke(plansApprove, { id: kept.id }).pipe(withInvocation(bob))
        yield* untilState(kept.runId, 'completed')
        yield* allFor(seen, kept.id, agentIn('').participant, 1)
      }),
  )

  scenario('are undone for its starter when somebody else cancels it', ({ kernel, seen }) =>
    Effect.gen(function* () {
      const undone = { ...work, rollback: { _tag: 'Undo', run: [call('fixture.note')] } } as const
      const started = yield* startedBy(kernel, () => alice, planOf(undone, gate))
      yield* untilApproval(started.runId)
      yield* kernel.invoke(plansCancel, { id: started.id }).pipe(withInvocation(bob))
      yield* allFor(seen, started.id, alice.participant, 2)
    }),
  )

  scenario('need a plan that plans.start started: a run of the same kind started by hand is refused', ({ kernel, seen }) =>
    Effect.gen(function* () {
      const started = yield* startedBy(kernel, () => alice, planOf(gate))
      const input = { planId: started.id, threadId: started.thread, definition: planOf(work), runId: 'by-hand' }
      const run = yield* kernel.invoke(runsStart, { kind: 'plan.run', input, runId: 'by-hand' }).pipe(withInvocation(agentIn(started.thread)))
      assert.strictEqual(run.state, 'failed')
      assert.include(JSON.stringify(run), 'plans.start')
      assert.strictEqual(yield* Queue.size(seen), 0)
    }),
  )
})

describe('a rollback that needs a person', () => {
  scenario('stops and says so, and goes on only once a person carries it on', ({ kernel, seen }) =>
    Effect.gen(function* () {
      const undone = { ...work, rollback: { _tag: 'Undo', run: [call('fixture.sign'), call('fixture.note')] } } as const
      const started = yield* startedBy(kernel, agentIn, planOf(undone, gate))
      yield* untilApproval(started.runId)
      yield* kernel.invoke(runsStop, { runId: started.runId }).pipe(withInvocation(bob))
      const stopped = (yield* kernel.invoke(runsGet, { runId: started.runId })).compensation
      assert.strictEqual(stopped?.state, 'failed')
      assert.include(stopped?.error ?? '', 'needs a person: fixture.sign')
      assert.strictEqual(yield* Queue.size(seen), 1)

      const again = yield* kernel.invoke(runsCompensate, { runId: started.runId, confirm: true }).pipe(withInvocation(agentIn(started.thread)))
      assert.strictEqual(again.compensation?.state, 'failed', 'an agent said a person had done it')

      const done = yield* kernel.invoke(runsCompensate, { runId: started.runId, confirm: true }).pipe(withInvocation(alice))
      assert.strictEqual(done.compensation?.state, 'done')
      yield* allFor(seen, started.id, agentIn('').participant, 2)
    }),
  )
})
