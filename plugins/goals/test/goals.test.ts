import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { agentRun } from '@notrecode/agent-loop'
import { budgetsGet, budgetsSet } from '@notrecode/budgets/contracts'
import { inboxList } from '@notrecode/inbox/contracts'
import { withInvocation } from '@notrecode/kernel/invocation'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { contribute } from '@notrecode/kernel/contribution'
import { defineOperation } from '@notrecode/kernel/operation'
import type { ScriptedTurn } from '@notrecode/models'
import type { ModelRequest } from '@notrecode/models/contracts'
import { messagesList, messagesSend, threadsArchiveHolds, threadsCreate } from '@notrecode/threads/contracts'
import { type Fire, triggersCreate, triggersGet, triggersHistory, triggersList } from '@notrecode/triggers'
import { definePlugin } from '@notrecode/kernel/plugin'
import { runKind, runsStart } from '@notrecode/runs'
import { Clock, Deferred, Effect, FileSystem, Option, Queue, Schema, type Scope } from 'effect'
import { SqlClient } from 'effect/sql'
import {
  ContinueOutcome,
  GoalRules,
  goalsBlock,
  goalsComplete,
  goalsCreate,
  goalsExtend,
  goalsGet,
  goalsPause,
  goalsResume,
  goalsUpdate,
} from '../src/index.ts'
import { afterTool, agentIn, goalWhere, roundOf, runEnded, session, supervise } from './harness.ts'

const externalTurnKind = 'agent.external.goals-test'

/** A CLI runtime's turn kind, as agent-runtimes registers one per runtime: `agent.run` starts it, not the native loop. */
const externalRuntime = definePlugin({
  id: 'goals-test-external-runtime',
  version: '0.0.0',
  setup: Effect.succeed(
    runKind({
      kind: externalTurnKind,
      description: 'A scripted external runtime turn.',
      input: Schema.Struct({}),
      output: Schema.Struct({}),
      startOperation: 'agent.run',
      run: () => Effect.succeed({}),
    }),
  ),
})

const tempHome = Effect.flatMap(Effect.service(FileSystem.FileSystem), fs => fs.makeTempDirectoryScoped({ prefix: 'notrecode-goals-' }))

const fixtureWait = defineOperation({
  id: 'fixture.wait',
  kind: 'query',
  description: 'Waits until the test releases it.',
  input: Schema.Struct({}),
  output: Schema.Struct({ waited: Schema.Boolean }),
})

/** A tool that holds a turn running until the test releases it. */
const gateTools = (gates: { readonly reached: Deferred.Deferred<void>; readonly release: Deferred.Deferred<void> }) =>
  definePlugin({
    id: 'goals-test-gate',
    version: '0.0.0',
    operations: [fixtureWait],
    setup: Effect.succeed([
      contribute(fixtureWait).impl({
        name: 'gate',
        run: () => Effect.as(Effect.andThen(Deferred.succeed(gates.reached, undefined), Deferred.await(gates.release)), { waited: true }),
      }),
    ]),
  })

const decodeContinue = Schema.decodeUnknownOption(ContinueOutcome)
const continueOutcomeOf = (fire: Fire): ContinueOutcome => Option.getOrThrow(decodeContinue(fire.result))
const nextGoalFire = (fires: Queue.Queue<Fire>, triggerId: string) =>
  Queue.take(fires).pipe(Effect.repeat({ until: each => each.triggerId === triggerId && each.outcome === 'fired' }))

/** Distinct work each round, and `goals_complete` with evidence on round `doneAt`. */
const completesAt =
  (doneAt: number) =>
  (request: ModelRequest): ScriptedTurn => {
    const round = roundOf(request)
    if (afterTool(request)) return { text: [`goal complete after round ${round}`] }
    if (round === doneAt)
      return { toolCalls: [{ name: 'goals_complete', params: { evidence: `counted to ${doneAt}; every round verified by the scripted check` } }] }
    return { text: [`worked on round ${round}`] }
  }

const live = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Scope.Scope>) => effect.pipe(Effect.scoped, Effect.provide(NodeServices.layer))

describe('goals', () => {
  it.live('an open goal holds its thread out of auto-archive until it completes', () =>
    live(
      Effect.gen(function* () {
        const home = yield* tempHome
        yield* session({
          home,
          script: () => ({ text: ['working'] }),
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            const thread = yield* kernel.invoke(threadsCreate, { title: 'held' })
            const goal = yield* kernel.invoke(goalsCreate, { threadId: thread.id, objective: 'Ship the parser fix', start: false })
            const held = (yield* kernel.invoke(threadsArchiveHolds, { thread: thread.id })).holds
            assert.deepStrictEqual(
              held.map(hold => hold.by),
              ['goals'],
            )
            assert.include(held[0]?.reason ?? '', 'Ship the parser fix')
            yield* kernel.invoke(goalsComplete, { id: goal.id, evidence: 'the parser suite passes on this branch' })
            assert.deepStrictEqual((yield* kernel.invoke(threadsArchiveHolds, { thread: thread.id })).holds, [])
          }),
        })
      }),
    ),
  )

  // Owner, 2026-12-21: an objective whose 100th character is a space named its trigger `goal: … ` and every
  // triggers.list after it failed on the trigger name's trimmed check, which broke the Triggers page.
  it.live('a goal whose objective is clipped on a space names its trigger without trailing whitespace', () =>
    live(
      Effect.gen(function* () {
        const home = yield* tempHome
        yield* session({
          home,
          script: () => ({ text: ['working'] }),
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            const thread = yield* kernel.invoke(threadsCreate, { title: 'clipped' })
            const objective = `${'x'.repeat(99)} and then the rest of the objective`
            const goal = yield* kernel.invoke(goalsCreate, { threadId: thread.id, objective, start: false })
            const trigger = yield* kernel.invoke(triggersGet, { id: goal.triggerId })
            assert.strictEqual(trigger.name, `goal: ${'x'.repeat(99)}`)
            assert.include(
              (yield* kernel.invoke(triggersList, {})).map(listed => listed.id),
              goal.triggerId,
            )
          }),
        })
      }),
    ),
  )

  it.live(
    'rounds continue whenever a turn ends until the agent completes the goal with evidence',
    () =>
      live(
        Effect.gen(function* () {
          const home = yield* tempHome
          yield* session({
            home,
            script: completesAt(3),
            use: Effect.gen(function* () {
              const kernel = yield* Kernel
              yield* supervise(kernel)
              const thread = yield* kernel.invoke(threadsCreate, { title: 'count' })
              const created = yield* kernel.invoke(goalsCreate, { threadId: thread.id, objective: 'Count to three, one number per round.' })
              assert.strictEqual(created.phase, 'active')

              const done = yield* goalWhere(kernel, thread.id, goal => goal.phase === 'complete')
              assert.deepStrictEqual([done.rounds, done.evidence], [3, 'counted to 3; every round verified by the scripted check'])

              const { events } = yield* kernel.invoke(goalsGet, { threadId: thread.id })
              assert.deepStrictEqual(
                events.map(event => event.kind),
                ['created', 'round', 'round', 'round', 'completed'],
              )
              assert.strictEqual(events.at(-1)?.by, 'agent:default', 'the agent completed it through its tool')

              const prompts = (yield* kernel.invoke(messagesList, { thread: thread.id, limit: 100 })).messages.filter(message =>
                message.parts.some(part => part._tag === 'Extension' && part.kind === GoalRules.roundPartKind),
              )
              assert.deepStrictEqual(
                prompts.map(message => message.author.kind),
                ['automation', 'automation', 'automation'],
                'rounds are posted by the goal’s trigger',
              )
              const trigger = yield* kernel.invoke(triggersGet, { id: done.triggerId })
              assert.isFalse(trigger.enabled, 'a complete goal stops watching its thread')
            }),
          })
        }),
      ),
    // Boots the local runtime (SQLite, every built-in) and runs four scripted agent turns.
    20_000,
  )

  it.live(
    'an agent whose goal tools are deferred loads them with tools_search, as the round prompt says, then completes',
    () =>
      live(
        Effect.gen(function* () {
          const home = yield* tempHome
          const script = (request: ModelRequest): ScriptedTurn => {
            const offered = new Set((request.tools ?? []).map(tool => tool.name))
            if (!offered.has('goals_complete'))
              return { toolCalls: [{ name: 'tools_search', params: { query: 'select:goals.complete,goals.block,goals.extend,goals.get' } }] }
            const last = JSON.stringify(request.messages.at(-1))
            if (afterTool(request) && last.includes('"phase":"complete"')) return { text: ['done'] }
            return { toolCalls: [{ name: 'goals_complete', params: { evidence: 'loaded the goal tools and finished the one round' } }] }
          }
          yield* session({
            home,
            script,
            agent: { tools: [], deferredTools: ['goals.*'], deferred: 'always' },
            use: Effect.gen(function* () {
              const kernel = yield* Kernel
              yield* supervise(kernel)
              const thread = yield* kernel.invoke(threadsCreate, { title: 'deferred' })
              yield* kernel.invoke(goalsCreate, { threadId: thread.id, objective: 'Finish in one round.' })
              const done = yield* goalWhere(kernel, thread.id, goal => goal.phase === 'complete')
              assert.strictEqual(done.rounds, 1)
            }),
          })
        }),
      ),
    20_000,
  )

  it.live(
    'stops at the round limit, notifies the owner, and goals.extend opens more rounds',
    () =>
      live(
        Effect.gen(function* () {
          const home = yield* tempHome
          yield* session({
            home,
            script: completesAt(99),
            use: Effect.gen(function* () {
              const kernel = yield* Kernel
              yield* supervise(kernel)
              const thread = yield* kernel.invoke(threadsCreate, { title: 'never done' })
              yield* kernel.invoke(goalsCreate, { threadId: thread.id, objective: 'Keep going forever.', maxRounds: 2 })

              const blocked = yield* goalWhere(kernel, thread.id, goal => goal.phase === 'blocked')
              assert.deepStrictEqual([blocked.rounds, blocked.reason?.code], [2, 'round-limit'])
              const inbox = yield* kernel.invoke(inboxList, { status: 'all' })
              assert.include(
                inbox.items.map(item => item.title),
                'Goal blocked: round-limit',
              )
              assert.include(inbox.items.find(item => item.title === 'Goal blocked: round-limit')?.body ?? '', 'notre goals extend')

              const refused = yield* Effect.flip(kernel.invoke(goalsResume, { threadId: thread.id }))
              assert.strictEqual(refused._tag, 'GoalsRefused', 'a goal out of rounds is extended, not resumed')

              yield* kernel.invoke(goalsExtend, { threadId: thread.id, rounds: 1, justification: 'one more round to see the scripted counter move' })
              const again = yield* goalWhere(kernel, thread.id, goal => goal.phase === 'blocked' && goal.rounds === 3)
              assert.strictEqual(again.maxRounds, 3)
            }),
          })
        }),
      ),
    20_000,
  )

  it.live(
    'an agent blocks only after reporting the same condition in three consecutive rounds; a person blocks at once',
    () =>
      live(
        Effect.gen(function* () {
          const home = yield* tempHome
          const script = (request: ModelRequest): ScriptedTurn =>
            afterTool(request)
              ? { text: [`still blocked in round ${roundOf(request)}`] }
              : { toolCalls: [{ name: 'goals_block', params: { reason: 'the staging database credentials are missing' } }] }
          yield* session({
            home,
            script,
            use: Effect.gen(function* () {
              const kernel = yield* Kernel
              yield* supervise(kernel)
              const thread = yield* kernel.invoke(threadsCreate, { title: 'needs credentials' })
              yield* kernel.invoke(goalsCreate, { threadId: thread.id, objective: 'Migrate staging.' })

              const blocked = yield* goalWhere(kernel, thread.id, goal => goal.phase === 'blocked')
              assert.deepStrictEqual(
                [blocked.rounds, blocked.blockReports, blocked.reason],
                [3, 3, { code: 'reported', message: 'the staging database credentials are missing' }],
              )
              const { events } = yield* kernel.invoke(goalsGet, { threadId: thread.id })
              assert.deepStrictEqual(
                events.filter(event => event.kind === 'block-reported' || event.kind === 'blocked').map(event => event.detail.slice(0, 4)),
                ['1/3:', '2/3:', 'repo'],
              )

              // A person decides at once; an agent's first report is only recorded.
              const other = yield* kernel.invoke(threadsCreate, { title: 'person decides' })
              yield* kernel.invoke(goalsCreate, { threadId: other.id, objective: 'Wait for legal review.', start: false })
              const first = yield* kernel
                .invoke(goalsBlock, { threadId: other.id, reason: 'legal has not answered yet' })
                .pipe(withInvocation(agentIn(other.id)))
              assert.deepStrictEqual([first.blocked, first.reports, first.needed, first.goal.phase], [false, 1, 3, 'active'])
              const again = yield* kernel
                .invoke(goalsBlock, { threadId: other.id, reason: 'legal has not answered yet' })
                .pipe(withInvocation(agentIn(other.id)))
              assert.strictEqual(again.reports, 1, 'a second report in the same round counts once')
              const person = yield* kernel.invoke(goalsBlock, { threadId: other.id, reason: 'legal said to stop here' })
              assert.deepStrictEqual([person.blocked, person.goal.phase, person.goal.reason?.code], [true, 'blocked', 'user'])
            }),
          })
        }),
      ),
    20_000,
  )

  it.live(
    'rounds that repeat themselves pause the goal as stalled and notify; the goal’s own agent resumes it, another thread’s is refused',
    () =>
      live(
        Effect.gen(function* () {
          const home = yield* tempHome
          yield* session({
            home,
            script: () => ({ text: ['still thinking about it'] }),
            use: Effect.gen(function* () {
              const kernel = yield* Kernel
              yield* supervise(kernel)
              const thread = yield* kernel.invoke(threadsCreate, { title: 'spinning' })
              yield* kernel.invoke(goalsCreate, { threadId: thread.id, objective: 'Ship the feature.' })

              const paused = yield* goalWhere(kernel, thread.id, goal => goal.phase === 'paused')
              assert.deepStrictEqual([paused.rounds, paused.idleRounds, paused.reason?.code], [4, 3, 'stalled'], 'round 1 is new, rounds 2–4 repeat it')
              const inbox = yield* kernel.invoke(inboxList, { status: 'all' })
              assert.include(
                inbox.items.map(item => item.title),
                'Goal paused: stalled',
              )

              const other = yield* kernel.invoke(threadsCreate, { title: 'somewhere else' })
              const byStranger = yield* Effect.flip(kernel.invoke(goalsResume, { threadId: thread.id }).pipe(withInvocation(agentIn(other.id))))
              assert.strictEqual(byStranger._tag, 'GoalsRefused')

              const resumed = yield* kernel.invoke(goalsResume, { threadId: thread.id }).pipe(withInvocation(agentIn(thread.id)))
              assert.deepStrictEqual([resumed.phase, resumed.idleRounds, resumed.rounds], ['active', 0, 5], 'resuming starts round 5 at once')
              const events = (yield* kernel.invoke(goalsGet, { threadId: thread.id })).events
              assert.deepStrictEqual(
                events.filter(event => event.kind === 'resumed').map(event => event.by),
                ['agent:default'],
                'the agent is recorded as the actor who resumed the goal',
              )
              yield* kernel.invoke(goalsPause, { threadId: thread.id, reason: 'enough for today' })
            }),
          })
        }),
      ),
    20_000,
  )

  it.live(
    'the goal’s own agent may pause it and edit it, another thread’s agent is refused, and a person keeps doneWhen and selfHeal',
    () =>
      live(
        Effect.gen(function* () {
          const home = yield* tempHome
          yield* session({
            home,
            script: () => ({ text: ['working'] }),
            use: Effect.gen(function* () {
              const kernel = yield* Kernel
              const thread = yield* kernel.invoke(threadsCreate, { title: 'own agent' })
              const goal = yield* kernel.invoke(goalsCreate, { threadId: thread.id, objective: 'Ship the widget.', start: false })
              const own = agentIn(thread.id)
              const other = yield* kernel.invoke(threadsCreate, { title: 'other thread' })
              const stranger = agentIn(other.id)

              const paused = yield* kernel.invoke(goalsPause, { id: goal.id, reason: 'waiting on review' }).pipe(withInvocation(own))
              assert.strictEqual(paused.phase, 'paused')
              const strangerPause = yield* Effect.flip(kernel.invoke(goalsPause, { id: goal.id }).pipe(withInvocation(stranger)))
              assert.strictEqual(strangerPause._tag, 'GoalsRefused')

              const strangerResume = yield* Effect.flip(kernel.invoke(goalsResume, { id: goal.id }).pipe(withInvocation(stranger)))
              assert.strictEqual(strangerResume._tag, 'GoalsRefused')

              const updated = yield* kernel
                .invoke(goalsUpdate, { id: goal.id, objective: 'Ship the widget and its tests.', maxRounds: 8 })
                .pipe(withInvocation(own))
              assert.deepStrictEqual([updated.objective, updated.maxRounds], ['Ship the widget and its tests.', 8])
              const strangerUpdate = yield* Effect.flip(kernel.invoke(goalsUpdate, { id: goal.id, objective: 'Hijacked.' }).pipe(withInvocation(stranger)))
              assert.strictEqual(strangerUpdate._tag, 'GoalsRefused')

              const doneWhen = [{ _tag: 'Checks' as const }]
              const agentDoneWhen = yield* Effect.flip(kernel.invoke(goalsUpdate, { id: goal.id, doneWhen }).pipe(withInvocation(own)))
              assert.strictEqual(agentDoneWhen._tag, 'GoalsRefused')
              const agentSelfHeal = yield* Effect.flip(kernel.invoke(goalsUpdate, { id: goal.id, selfHeal: { complete: true } }).pipe(withInvocation(own)))
              assert.strictEqual(agentSelfHeal._tag, 'GoalsRefused')

              const person = yield* kernel.invoke(goalsUpdate, { id: goal.id, doneWhen, selfHeal: {} })
              assert.deepStrictEqual([person.doneWhen, person.selfHeal], [doneWhen, {}], 'a person still sets the completion conditions')

              const events = (yield* kernel.invoke(goalsGet, { id: goal.id })).events
              assert.deepStrictEqual(
                events.filter(event => event.kind === 'paused' || event.kind === 'resumed' || event.kind === 'edited').map(event => event.by),
                ['agent:default', 'agent:default', 'alice'],
                'goal_events record the own-thread agent as the actor',
              )
            }),
          })
        }),
      ),
    20_000,
  )

  it.live(
    'the sweep wakes a stale active goal with a round and leaves fresh or paused goals alone',
    () =>
      live(
        Effect.gen(function* () {
          const home = yield* tempHome
          yield* session({
            home,
            script: () => ({ text: ['worked after the sweep'] }),
            goals: { staleAfterMinutes: 1, staleSweep: false },
            use: Effect.gen(function* () {
              const kernel = yield* Kernel
              yield* supervise(kernel)
              const sql = yield* SqlClient.SqlClient
              const old = (yield* Clock.currentTimeMillis) - 2 * 60_000
              const age = (goalId: string) =>
                Effect.all([sql`UPDATE goals SET created_at = ${old} WHERE id = ${goalId}`, sql`UPDATE goal_events SET at = ${old} WHERE goal_id = ${goalId}`])

              const staleThread = yield* kernel.invoke(threadsCreate, { title: 'stale goal' })
              const stale = yield* kernel.invoke(goalsCreate, { threadId: staleThread.id, objective: 'Wake when stale.', start: false, maxRounds: 1 })
              yield* age(stale.id)
              const freshThread = yield* kernel.invoke(threadsCreate, { title: 'fresh goal' })
              const fresh = yield* kernel.invoke(goalsCreate, { threadId: freshThread.id, objective: 'Still fresh.', start: false })
              const pausedThread = yield* kernel.invoke(threadsCreate, { title: 'paused goal' })
              const paused = yield* kernel.invoke(goalsCreate, { threadId: pausedThread.id, objective: 'Paused by a person.', start: false })
              yield* kernel.invoke(goalsPause, { threadId: pausedThread.id, reason: 'not yet' })
              yield* age(paused.id)

              const swept = yield* kernel.invokeEncoded('goals.sweep', {})
              const sweptText = JSON.stringify(swept)
              assert.include(sweptText, stale.id)
              assert.notInclude(sweptText, fresh.id)
              assert.notInclude(sweptText, paused.id)

              const woke = yield* goalWhere(kernel, staleThread.id, goal => goal.rounds >= 1)
              assert.strictEqual(woke.rounds, 1, 'the sweep started the stale goal’s next round')
              const freshAfter = (yield* kernel.invoke(goalsGet, { threadId: freshThread.id })).goal
              assert.strictEqual(freshAfter?.rounds, 0, 'a goal within staleAfterMinutes is left alone')
              const pausedAfter = (yield* kernel.invoke(goalsGet, { threadId: pausedThread.id })).goal
              assert.strictEqual(pausedAfter?.phase, 'paused', 'a paused goal is never woken')
            }),
          })
        }),
      ),
    20_000,
  )

  it.live(
    'stall guard: an agent completes a round-limited goal with evidence, cannot extend after an idle round, and cannot complete a goal a person paused',
    () =>
      live(
        Effect.gen(function* () {
          const home = yield* tempHome
          yield* session({
            home,
            script: () => ({ text: ['waiting on the review'] }),
            use: Effect.gen(function* () {
              const kernel = yield* Kernel
              yield* supervise(kernel)
              const thread = yield* kernel.invoke(threadsCreate, { title: 'idle at the limit' })
              yield* kernel.invoke(goalsCreate, { threadId: thread.id, objective: 'Land once the review passes.', maxRounds: 2 })
              const blocked = yield* goalWhere(kernel, thread.id, goal => goal.phase === 'blocked')
              assert.deepStrictEqual([blocked.rounds, blocked.idleRounds, blocked.reason?.code], [2, 1, 'round-limit'], 'round 2 repeated round 1')

              const idleExtend = yield* Effect.flip(
                kernel
                  .invoke(goalsExtend, { threadId: thread.id, rounds: 2, justification: 'two more rounds to wait for the review' })
                  .pipe(withInvocation(agentIn(thread.id))),
              )
              assert.strictEqual(idleExtend._tag, 'GoalsRefused')
              assert.include(idleExtend.message, 'produced nothing new')

              const completed = yield* kernel
                .invoke(goalsComplete, { threadId: thread.id, evidence: 'the review passed and the change landed, see the land log' })
                .pipe(withInvocation(agentIn(thread.id)))
              assert.strictEqual(completed.phase, 'complete', 'a goal stopped only by its round limit is completed by evidence')

              const other = yield* kernel.invoke(threadsCreate, { title: 'person paused' })
              yield* kernel.invoke(goalsCreate, { threadId: other.id, objective: 'Wait for the person.', start: false })
              yield* kernel.invoke(goalsPause, { threadId: other.id, reason: 'I want to look first' })
              const byAgent = yield* Effect.flip(
                kernel
                  .invoke(goalsComplete, { threadId: other.id, evidence: 'everything looks finished from where I stand' })
                  .pipe(withInvocation(agentIn(other.id))),
              )
              assert.strictEqual(byAgent._tag, 'GoalsRefused')
              const byPerson = yield* kernel.invoke(goalsComplete, { threadId: other.id, evidence: 'I checked it myself and it is done' })
              assert.strictEqual(byPerson.phase, 'complete')
            }),
          })
        }),
      ),
    20_000,
  )

  it.live(
    'a goal whose objective lists its done-when items in prose refuses an agent that cites only some of them, and a person completes it uncited',
    () =>
      live(
        Effect.gen(function* () {
          const home = yield* tempHome
          const objective =
            'Land the sync engine. Done when ALL hold, each proven by a command you ran: (1) an idle goal advances one round, (2) a CLI turn counts as a round, (3) the panel shows the new round.'
          yield* session({
            home,
            script: () => ({ text: ['working'] }),
            use: Effect.gen(function* () {
              const kernel = yield* Kernel
              const thread = yield* kernel.invoke(threadsCreate, { title: 'prose done-when' })
              yield* kernel.invoke(goalsCreate, { threadId: thread.id, objective, start: false })

              const partial = yield* Effect.flip(
                kernel
                  .invoke(goalsComplete, { threadId: thread.id, evidence: '(1) an idle goal advanced one round, see its history' })
                  .pipe(withInvocation(agentIn(thread.id))),
              )
              assert.strictEqual(partial._tag, 'GoalsRefused')
              assert.strictEqual(partial.message, 'the evidence does not address done-when items (2), (3)')
              assert.strictEqual(partial.hint, 'Give the evidence for each numbered done-when item, citing it as (k), then call goals_complete again.')

              const complete = yield* kernel
                .invoke(goalsComplete, {
                  threadId: thread.id,
                  evidence: '(1) the idle goal advanced one round; (2) the CLI turn counted as a round; (3) the panel shows round 2',
                })
                .pipe(withInvocation(agentIn(thread.id)))
              assert.strictEqual(complete.phase, 'complete', 'every item cited: the agent completes')

              const personThread = yield* kernel.invoke(threadsCreate, { title: 'person done-when' })
              yield* kernel.invoke(goalsCreate, { threadId: personThread.id, objective, start: false })
              const byPerson = yield* kernel.invoke(goalsComplete, {
                threadId: personThread.id,
                evidence: 'I watched the sync engine land myself and it is done',
              })
              assert.strictEqual(byPerson.phase, 'complete', 'a person completes at once, citing nothing')
            }),
          })
        }),
      ),
    20_000,
  )

  it.live(
    'a paused goal starts no round when a turn ends; resuming it starts one',
    () =>
      live(
        Effect.gen(function* () {
          const home = yield* tempHome
          yield* session({
            home,
            script: completesAt(1),
            use: Effect.gen(function* () {
              const kernel = yield* Kernel
              const fires = yield* supervise(kernel)
              const thread = yield* kernel.invoke(threadsCreate, { title: 'paused' })
              const goal = yield* kernel.invoke(goalsCreate, { threadId: thread.id, objective: 'Write the changelog.', start: false })
              yield* kernel.invoke(goalsPause, { id: goal.id })

              yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'Just a question, unrelated.' }] })
              yield* kernel.invoke(agentRun, { threadId: thread.id, wait: true })
              const fire = yield* Queue.take(fires).pipe(Effect.repeat({ until: each => each.triggerId === goal.triggerId && each.outcome === 'fired' }))
              assert.deepStrictEqual(fire.result, { action: 'none', goalId: goal.id, round: 0, runId: null, note: 'the goal is paused' })

              yield* kernel.invoke(goalsResume, { id: goal.id })
              const done = yield* goalWhere(kernel, thread.id, each => each.phase === 'complete')
              assert.strictEqual(done.rounds, 1)
              const history = yield* kernel.invoke(triggersHistory, { id: goal.triggerId })
              assert.deepStrictEqual(
                history.map(entry => entry.outcome),
                ['fired', 'fired'],
                'the person’s turn and the resume kick; completing disabled the trigger, so round 1’s end fires nothing',
              )
            }),
          })
        }),
      ),
    20_000,
  )

  // 2026-12-19: two active goals on Claude Code threads sat at round 0 for hours; their turns were never `agent.turn`.
  it.live(
    'a turn of an external runtime ending starts the next round',
    () =>
      live(
        Effect.gen(function* () {
          const home = yield* tempHome
          yield* session({
            home,
            script: completesAt(1),
            plugins: [externalRuntime],
            use: Effect.gen(function* () {
              const kernel = yield* Kernel
              yield* supervise(kernel)
              const thread = yield* kernel.invoke(threadsCreate, { title: 'external' })
              yield* kernel.invoke(goalsCreate, { threadId: thread.id, objective: 'Write the changelog.', start: false })

              yield* kernel.invoke(runsStart, { kind: externalTurnKind, threadId: thread.id, input: {} })
              const done = yield* goalWhere(kernel, thread.id, each => each.phase === 'complete').pipe(Effect.timeout('10 seconds'))
              assert.strictEqual(done.rounds, 1)
            }),
          })
        }),
      ),
    20_000,
  )

  it.live(
    'survives a restart: a round that ended while nothing supervised continues in the next process',
    () =>
      live(
        Effect.gen(function* () {
          const home = yield* tempHome
          const threadId = yield* session({
            home,
            script: completesAt(2),
            use: Effect.gen(function* () {
              const kernel = yield* Kernel
              // No supervisor: a one-shot `notre goals create`. Round 1 starts and ends; nothing continues it here.
              const thread = yield* kernel.invoke(threadsCreate, { title: 'restart' })
              yield* kernel.invoke(goalsCreate, { threadId: thread.id, objective: 'Count to two.' })
              const goal = yield* goalWhere(kernel, thread.id, each => each.rounds === 1)
              const { events } = yield* kernel.invoke(goalsGet, { id: goal.id })
              const roundRun = /turn (\S+)$/.exec(events.at(-1)?.detail ?? '')?.[1] ?? ''
              yield* runEnded(kernel, roundRun)

              return thread.id
            }),
          })

          yield* session({
            home,
            script: completesAt(2),
            use: Effect.gen(function* () {
              const kernel = yield* Kernel
              const before = yield* kernel.invoke(goalsGet, { threadId })
              assert.deepStrictEqual([before.goal?.phase, before.goal?.rounds], ['active', 1], 'the goal and its rounds are durable')
              yield* supervise(kernel)
              const done = yield* goalWhere(kernel, threadId, goal => goal.phase === 'complete')
              assert.strictEqual(done.rounds, 2)
            }),
          })
        }),
      ),
    // Boots the local runtime twice on one SQLite home.
    20_000,
  )

  it.live(
    "a round runs on the thread's route, not on the model the thread's last turn ran on",
    () =>
      live(
        Effect.gen(function* () {
          const home = yield* tempHome
          const asked: Array<string> = []
          yield* session({
            home,
            unrouted: true,
            script: request => {
              asked.push(request.model)
              return { text: ['working'] }
            },
            use: Effect.gen(function* () {
              const kernel = yield* Kernel
              yield* supervise(kernel)
              const thread = yield* kernel.invoke(threadsCreate, { title: 'route' })
              yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'first' }] })
              yield* kernel.invoke(agentRun, { threadId: thread.id, model: 'scripted/a', wait: true })
              // Council 2026-12-15: the thread route is a goal round's only source; a pick made since the last turn wins.
              const route = { model: 'scripted/b', account: null, effort: null }
              yield* kernel.invokeEncoded('config.set', { key: 'agent-loop.modelRoute', value: route, scope: 'thread', thread: thread.id })
              yield* kernel.invoke(goalsCreate, { threadId: thread.id, objective: 'One round.', maxRounds: 1 })
              yield* goalWhere(kernel, thread.id, goal => goal.phase !== 'active')
              assert.deepStrictEqual(asked.slice(1, 2), ['scripted/b'])
            }),
          })
        }),
      ),
    20_000,
  )

  it.live(
    "a round runs the thread's agent, not the agent the thread's last turn ran",
    () =>
      live(
        Effect.gen(function* () {
          const home = yield* tempHome
          yield* session({
            home,
            agents: ['reviewer', 'writer'],
            script: () => ({ text: ['working'] }),
            use: Effect.gen(function* () {
              const kernel = yield* Kernel
              yield* supervise(kernel)
              const thread = yield* kernel.invoke(threadsCreate, { title: 'agent' })
              yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'first' }] })
              yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'reviewer', wait: true })
              // Owner 2026-12-15: the thread's agent is a goal round's only agent; a pick made since the last turn wins.
              yield* kernel.invokeEncoded('config.set', { key: 'agent-loop.agent', value: 'writer', scope: 'thread', thread: thread.id })
              yield* kernel.invoke(goalsCreate, { threadId: thread.id, objective: 'One round.', maxRounds: 1 })
              yield* goalWhere(kernel, thread.id, goal => goal.phase !== 'active')
              const agents = (yield* kernel.invoke(messagesList, { thread: thread.id, limit: 200 })).messages.flatMap(message =>
                message.author.kind === 'agent' ? [message.author.id] : [],
              )
              assert.strictEqual(agents.at(-1), 'agent:writer')
            }),
          })
        }),
      ),
    20_000,
  )

  it.live(
    'a goal on a thread nothing gives a route is refused at creation, with the way to pick one, instead of pausing at round 1',
    () =>
      live(
        Effect.gen(function* () {
          const home = yield* tempHome
          yield* session({
            home,
            unrouted: true,
            script: () => ({ text: ['never asked'] }),
            use: Effect.gen(function* () {
              const kernel = yield* Kernel
              yield* supervise(kernel)
              const thread = yield* kernel.invoke(threadsCreate, { title: 'no model' })
              // An agent acting for alice on a thread it runs no turn in: no creator route to fill the thread's from.
              const refused = yield* Effect.flip(
                kernel.invoke(goalsCreate, { threadId: thread.id, objective: 'Run on nothing.' }).pipe(withInvocation(agentIn(thread.id))),
              )
              assert.strictEqual(refused._tag, 'GoalRouteMissing')
              assert.include(refused._tag === 'GoalRouteMissing' ? refused.hint : '', 'give the thread a route first')
              assert.isNull((yield* kernel.invoke(goalsGet, { threadId: thread.id })).goal, 'no goal was created')
            }),
          })
        }),
      ),
    20_000,
  )

  it.live(
    'an MCP client never fills a goal thread from Use for new threads: it names a route, saved as the thread’s',
    () =>
      live(
        Effect.gen(function* () {
          const home = yield* tempHome
          yield* session({
            home,
            unrouted: true,
            script: () => ({ text: ['working'] }),
            use: Effect.gen(function* () {
              const kernel = yield* Kernel
              const mcp = { participant: { id: 'mcp:editor', kind: 'mcp' as const }, scope: {}, correlationId: 'goals-mcp' }
              const thread = yield* kernel.invoke(threadsCreate, { title: 'mcp' })
              // Full access lets the client's writes through, so its goal reaches the route check.
              yield* kernel.invokeEncoded('config.set', { key: 'approvals.mode', value: 'full-access' })
              const refused = yield* Effect.flip(
                kernel.invoke(goalsCreate, { threadId: thread.id, objective: 'Run on nothing.', start: false }).pipe(withInvocation(mcp)),
              )
              assert.strictEqual(refused._tag, 'GoalRouteMissing', 'Use for new threads is a person’s own start choice')
              const route = { model: 'scripted/default', account: null, effort: 'low' }
              yield* kernel.invoke(goalsCreate, { threadId: thread.id, objective: 'Run on mine.', start: false, route }).pipe(withInvocation(mcp))
              const saved = yield* kernel.invokeEncoded('config.resolve', { key: 'agent-loop.modelRoute', threadId: thread.id })
              assert.include(JSON.stringify(saved), '"value":{"model":"scripted/default","account":null,"effort":"low"}')
            }),
          })
        }),
      ),
    20_000,
  )

  it.live(
    'a round on a thread whose remembered route was lost pauses the goal instead of running on another',
    () =>
      live(
        Effect.gen(function* () {
          const home = yield* tempHome
          yield* session({
            home,
            script: () => ({ text: ['never asked'] }),
            use: Effect.gen(function* () {
              const kernel = yield* Kernel
              yield* supervise(kernel)
              const thread = yield* kernel.invoke(threadsCreate, { title: 'lost route' })
              // Its account was removed since the thread picked it: no account pays for that route here any more.
              const route = { model: 'scripted/default', account: 'gone', effort: null }
              yield* kernel.invokeEncoded('config.set', { key: 'agent-loop.modelRoute', value: route, scope: 'thread', thread: thread.id })
              yield* kernel.invoke(goalsCreate, { threadId: thread.id, objective: 'Run on the lost route.' })
              const paused = yield* goalWhere(kernel, thread.id, goal => goal.phase !== 'active')
              assert.strictEqual(paused.phase, 'paused')
              assert.include(paused.reason?.message ?? '', 'TurnRouteLost')
              assert.strictEqual(paused.rounds, 0, 'no round ran on another route')
            }),
          })
        }),
      ),
    20_000,
  )

  it.live(
    "a person's goal on a thread with no route fills it from Use for new threads",
    () =>
      live(
        Effect.gen(function* () {
          const home = yield* tempHome
          yield* session({
            home,
            unrouted: true,
            script: () => ({ text: ['working'] }),
            use: Effect.gen(function* () {
              const kernel = yield* Kernel
              yield* supervise(kernel)
              const thread = yield* kernel.invoke(threadsCreate, { title: 'person' })
              yield* kernel.invoke(goalsCreate, { threadId: thread.id, objective: 'One round.', maxRounds: 1 })
              const route = yield* kernel.invokeEncoded('config.resolve', { key: 'agent-loop.modelRoute', threadId: thread.id })
              assert.include(JSON.stringify(route), '"source":"thread"')
              assert.include(JSON.stringify(route), '"model":"scripted/default"')
              const ended = yield* goalWhere(kernel, thread.id, goal => goal.phase !== 'active')
              assert.isAtLeast(ended.rounds, 1, 'its first round ran instead of pausing')
            }),
          })
        }),
      ),
    20_000,
  )

  it.live(
    'maxCostMicros budgets the goal’s rounds: once spent, the next round is refused and the goal pauses with the budget’s reason',
    () =>
      live(
        Effect.gen(function* () {
          const home = yield* tempHome
          yield* session({
            home,
            budgets: true,
            script: request => ({ text: [`worked on round ${roundOf(request)}`], usage: { inputTokens: 40, outputTokens: 10 } }),
            use: Effect.gen(function* () {
              const kernel = yield* Kernel
              yield* supervise(kernel)
              const thread = yield* kernel.invoke(threadsCreate, { title: 'budgeted' })
              const created = yield* kernel.invoke(goalsCreate, { threadId: thread.id, objective: 'Spend at most 60 µ$.', maxCostMicros: 60 })
              assert.strictEqual(created.budgetId, `goal-${created.id.slice(0, 8)}`)
              const budget = yield* kernel.invoke(budgetsGet, { id: created.budgetId ?? '' })
              assert.deepStrictEqual([budget.entry.budget.scope, budget.entry.budget.subject, budget.entry.budget.limit], ['trigger', created.triggerId, 60])

              const paused = yield* goalWhere(kernel, thread.id, goal => goal.phase === 'paused')
              assert.strictEqual(paused.reason?.code, 'budget')
              assert.include(paused.reason?.message ?? '', created.budgetId ?? '')
              assert.isAtMost(paused.rounds, 2, 'the round after the spent one never reaches the model')

              const byAgent = yield* Effect.flip(
                kernel.invoke(goalsCreate, { threadId: 'x', objective: 'Agents cannot budget.', maxCostMicros: 5 }).pipe(withInvocation(agentIn('x'))),
              )
              assert.strictEqual(byAgent._tag, 'GoalsRefused')
            }),
          })
        }),
      ),
    20_000,
  )

  it.live(
    'a round refused at triggers.admit (a budget on the fire itself) pauses the goal from the admit observer',
    () =>
      live(
        Effect.gen(function* () {
          const home = yield* tempHome
          yield* session({
            home,
            budgets: true,
            script: request => ({ text: [`worked on round ${roundOf(request)}`], usage: { inputTokens: 5, outputTokens: 2 } }),
            use: Effect.gen(function* () {
              const kernel = yield* Kernel
              yield* supervise(kernel)
              const thread = yield* kernel.invoke(threadsCreate, { title: 'one fire' })
              // An installation budget on call count that only the second fire trips: the first round's model call spends it.
              // `pausePercent` above 100 keeps the spending turn from being paused at its own boundary, so the goal reaches
              // the next fire and is refused there.
              yield* kernel.invoke(budgetsSet, {
                budget: { id: 'one-fire', scope: 'installation', metric: 'calls', window: 'total', limit: 1, pausePercent: 1_000, alertPercent: 1_000 },
              })
              yield* kernel.invoke(goalsCreate, { threadId: thread.id, objective: 'Continue until refused.', maxRounds: 5 })

              const paused = yield* goalWhere(kernel, thread.id, goal => goal.phase === 'paused')
              // This sentence only comes from the triggers.admit observer, not from a refused turn.
              assert.match(paused.reason?.message ?? '', /^a round was refused: budget one-fire /u)
              assert.strictEqual(paused.reason?.code, 'budget')
              assert.strictEqual(paused.rounds, 1, 'the refused fire never started a second round')
              const { events } = yield* kernel.invoke(goalsGet, { threadId: thread.id })
              assert.deepStrictEqual(
                events.map(event => event.kind),
                ['created', 'round', 'paused'],
              )
            }),
          })
        }),
      ),
    20_000,
  )

  it.live(
    'a goal id works by any unique prefix of at least 8 characters, and a short or shared one is refused with its candidates',
    () =>
      live(
        Effect.gen(function* () {
          const home = yield* tempHome
          yield* session({
            home,
            script: (): ScriptedTurn => ({ text: ['idle'] }),
            use: Effect.gen(function* () {
              const kernel = yield* Kernel
              const first = yield* kernel.invoke(threadsCreate, { title: 'prefix one' })
              const second = yield* kernel.invoke(threadsCreate, { title: 'prefix two' })
              const one = yield* kernel.invoke(goalsCreate, { threadId: first.id, objective: 'First goal.', start: false })
              const two = yield* kernel.invoke(goalsCreate, { threadId: second.id, objective: 'Second goal.', start: false })
              // Two random uuids practically never share eight characters, so the shared prefix is seeded.
              const sql = yield* SqlClient.SqlClient
              const firstId = 'aaaaaaaa-1111-4111-8111-111111111111'
              const secondId = 'aaaaaaaa-2222-4222-8222-222222222222'
              yield* sql`UPDATE goals SET id = ${firstId} WHERE id = ${one.id}`
              yield* sql`UPDATE goals SET id = ${secondId} WHERE id = ${two.id}`
              yield* sql`UPDATE goal_events SET goal_id = ${firstId} WHERE goal_id = ${one.id}`
              yield* sql`UPDATE goal_events SET goal_id = ${secondId} WHERE goal_id = ${two.id}`

              const short = yield* Effect.flip(kernel.invoke(goalsPause, { id: 'aaaa' }))
              assert.strictEqual(short._tag, 'GoalIdInvalid')
              if (short._tag === 'GoalIdInvalid') {
                assert.strictEqual(short.reason, 'too-short')
                assert.deepStrictEqual([...short.matches], [])
                assert.include(short.hint, 'at least the first 8 characters')
              }

              const ambiguous = yield* Effect.flip(kernel.invoke(goalsPause, { id: 'aaaaaaaa' }))
              assert.strictEqual(ambiguous._tag, 'GoalIdInvalid')
              if (ambiguous._tag === 'GoalIdInvalid') {
                assert.strictEqual(ambiguous.reason, 'ambiguous')
                assert.deepStrictEqual([...ambiguous.matches].sort(), [firstId, secondId].sort(), 'the refusal names every candidate')
                assert.include(ambiguous.hint, firstId)
                assert.include(ambiguous.hint, secondId)
              }

              const paused = yield* kernel.invoke(goalsPause, { id: 'aaaaaaaa-2' })
              assert.strictEqual(paused.id, secondId)
              assert.strictEqual(paused.phase, 'paused')
              const byFullId = yield* kernel.invoke(goalsGet, { id: firstId })
              assert.strictEqual(byFullId.goal?.phase, 'active', 'the full id still works')

              const missing = yield* Effect.flip(kernel.invoke(goalsPause, { id: 'bbbbbbbb' }))
              assert.strictEqual(missing._tag, 'GoalNotFound')
            }),
          })
        }),
      ),
    20_000,
  )

  it.live(
    'an agent may extend only on its last round; nobody passes the 256-round ceiling',
    () =>
      live(
        Effect.gen(function* () {
          const home = yield* tempHome
          yield* session({
            home,
            script: completesAt(99),
            use: Effect.gen(function* () {
              const kernel = yield* Kernel
              const thread = yield* kernel.invoke(threadsCreate, { title: 'extend' })
              yield* kernel.invoke(goalsCreate, { threadId: thread.id, objective: 'Grow.', maxRounds: 250, start: false })
              const early = yield* Effect.flip(
                kernel
                  .invoke(goalsExtend, { threadId: thread.id, rounds: 2, justification: 'more rounds would be nice to have' })
                  .pipe(withInvocation(agentIn(thread.id))),
              )
              assert.strictEqual(early._tag, 'GoalsRefused')
              const over = yield* Effect.flip(
                kernel.invoke(goalsExtend, { threadId: thread.id, rounds: 7, justification: 'a person asks for seven more rounds' }),
              )
              assert.strictEqual(over._tag, 'GoalsRefused')
              const ok = yield* kernel.invoke(goalsExtend, { threadId: thread.id, rounds: 6, justification: 'a person asks for six more rounds' })
              assert.strictEqual(ok.maxRounds, 256)
              const missing = yield* Effect.flip(kernel.invoke(goalsGet, { id: 'nopenope' }))
              assert.strictEqual(missing._tag, 'GoalNotFound')
              assert.deepStrictEqual(yield* kernel.invoke(goalsGet, { threadId: 'no-such-thread' }), { goal: null, events: [] })
            }),
          })
        }),
      ),
    20_000,
  )

  it.live(
    'a turn that ends with a one-shot wake pending waits for that wake instead of starting the next round',
    () =>
      live(
        Effect.gen(function* () {
          const home = yield* tempHome
          const gates = { reached: yield* Deferred.make<void>(), release: yield* Deferred.make<void>() }
          yield* session({
            home,
            agent: { tools: ['goals.get', 'goals.complete', 'goals.block', 'goals.extend', 'fixture.wait'] },
            plugins: [gateTools(gates)],
            script: request => {
              const round = roundOf(request)
              if (round === 1 && !afterTool(request)) return { toolCalls: [{ name: 'fixture_wait', params: {} }] }
              if (afterTool(request)) return { text: ['the round finished'] }
              return { text: [round === 0 ? 'begin' : `round ${round}`] }
            },
            use: Effect.gen(function* () {
              const kernel = yield* Kernel
              const fires = yield* supervise(kernel)
              const thread = yield* kernel.invoke(threadsCreate, { title: 'pending wake' })
              const goal = yield* kernel.invoke(goalsCreate, { threadId: thread.id, objective: 'Wait for the named wake.', start: false })
              yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'begin' }] })
              yield* kernel.invoke(agentRun, { threadId: thread.id, wait: true })
              yield* Deferred.await(gates.reached)
              const started = continueOutcomeOf(yield* nextGoalFire(fires, goal.triggerId))
              assert.strictEqual(started.action, 'round')

              const wake = yield* kernel.invoke(triggersCreate, {
                name: 'pending wake',
                source: { type: 'timer', config: { after: '10m' } },
                action: { _tag: 'Wake', threadId: thread.id, message: 'wake up' },
                once: true,
              })
              assert.isTrue(wake.once)
              yield* Deferred.succeed(gates.release, undefined)
              const waited = continueOutcomeOf(yield* nextGoalFire(fires, goal.triggerId))
              assert.strictEqual(waited.action, 'none')
              assert.include(waited.note, 'pending wake')
              assert.strictEqual((yield* kernel.invoke(goalsGet, { id: goal.id })).goal?.rounds, 1)
              const rounds = (yield* kernel.invoke(messagesList, { thread: thread.id, limit: 200 })).messages.filter(message =>
                message.parts.some(part => part._tag === 'Extension' && part.kind === GoalRules.roundPartKind),
              )
              assert.strictEqual(rounds.length, 1, 'no second round prompt was posted while the wake is pending')
            }),
          })
        }),
      ),
    20_000,
  )

  it.live(
    'the stale sweep starts the next round of a goal waiting on a wake that never came',
    () =>
      live(
        Effect.gen(function* () {
          const home = yield* tempHome
          const gates = { reached: yield* Deferred.make<void>(), release: yield* Deferred.make<void>() }
          yield* session({
            home,
            goals: { staleAfterMinutes: 1, staleSweep: false },
            agent: { tools: ['goals.get', 'goals.complete', 'goals.block', 'goals.extend', 'fixture.wait'] },
            plugins: [gateTools(gates)],
            script: request => {
              const round = roundOf(request)
              if (round === 1 && !afterTool(request)) return { toolCalls: [{ name: 'fixture_wait', params: {} }] }
              if (afterTool(request)) return { text: ['the round finished'] }
              return { text: [round === 0 ? 'begin' : `round ${round}`] }
            },
            use: Effect.gen(function* () {
              const kernel = yield* Kernel
              const fires = yield* supervise(kernel)
              const thread = yield* kernel.invoke(threadsCreate, { title: 'stale wake' })
              const goal = yield* kernel.invoke(goalsCreate, { threadId: thread.id, objective: 'Wait forever for a wake.', start: false })
              yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'begin' }] })
              yield* kernel.invoke(agentRun, { threadId: thread.id, wait: true })
              yield* Deferred.await(gates.reached)
              assert.strictEqual(continueOutcomeOf(yield* nextGoalFire(fires, goal.triggerId)).action, 'round')
              yield* kernel.invoke(triggersCreate, {
                name: 'never fires',
                source: { type: 'timer', config: { after: '10m' } },
                action: { _tag: 'Wake', threadId: thread.id, message: 'wake up' },
                once: true,
              })
              yield* Deferred.succeed(gates.release, undefined)
              assert.strictEqual(continueOutcomeOf(yield* nextGoalFire(fires, goal.triggerId)).action, 'none')

              const sql = yield* SqlClient.SqlClient
              const old = (yield* Clock.currentTimeMillis) - 2 * 60_000
              yield* Effect.all([
                sql`UPDATE goals SET created_at = ${old} WHERE id = ${goal.id}`,
                sql`UPDATE goal_events SET at = ${old} WHERE goal_id = ${goal.id}`,
              ])
              const swept = yield* kernel.invokeEncoded('goals.sweep', {})
              assert.include(JSON.stringify(swept), goal.id)
              const round2 = yield* goalWhere(kernel, thread.id, each => each.rounds === 2)
              assert.strictEqual(round2.rounds, 2)
            }),
          })
        }),
      ),
    20_000,
  )

  it.live(
    'with no wake pending, a turn that ends starts the next round as before',
    () =>
      live(
        Effect.gen(function* () {
          const home = yield* tempHome
          yield* session({
            home,
            script: completesAt(2),
            use: Effect.gen(function* () {
              const kernel = yield* Kernel
              yield* supervise(kernel)
              const thread = yield* kernel.invoke(threadsCreate, { title: 'no wake' })
              yield* kernel.invoke(goalsCreate, { threadId: thread.id, objective: 'Count to two.' })
              const done = yield* goalWhere(kernel, thread.id, each => each.phase === 'complete')
              assert.strictEqual(done.rounds, 2)
            }),
          })
        }),
      ),
    20_000,
  )

  it.live(
    'a turn that starts while the goal probes keeps the next round from being posted into it',
    () =>
      live(
        Effect.gen(function* () {
          const home = yield* tempHome
          let judgeKernel: KernelShape | undefined
          let judgeThread: string | undefined
          let judgeCalls = 0
          let holdingRun: string | undefined
          yield* session({
            home,
            judge: () =>
              Effect.gen(function* () {
                judgeCalls += 1
                if (judgeCalls > 1 && judgeKernel !== undefined && judgeThread !== undefined && holdingRun === undefined) {
                  const started = yield* Effect.result(
                    judgeKernel.invoke(runsStart, { kind: externalTurnKind, threadId: judgeThread, input: {}, deferDrive: true }),
                  )
                  if (started._tag === 'Success') holdingRun = started.success.runId
                  else yield* Effect.die(new Error(`the running turn could not be started: ${JSON.stringify(started.failure)}`))
                }

                return 'fail' as const
              }),
            plugins: [externalRuntime],
            script: request => {
              const prompt = request.messages.findLast(message => message.role === 'user')?.content ?? ''
              if (prompt.includes('<goal_round>')) return { text: ['finished the first round'] }
              return { text: ['the beginning'] }
            },
            use: Effect.gen(function* () {
              const kernel = yield* Kernel
              judgeKernel = kernel
              const fires = yield* supervise(kernel)
              const thread = yield* kernel.invoke(threadsCreate, { title: 'busy probe' })
              judgeThread = thread.id
              const goal = yield* kernel.invoke(goalsCreate, {
                threadId: thread.id,
                objective: 'Probe while another turn starts.',
                doneWhen: [{ _tag: 'Judge', criteria: 'the work is verified and complete' }],
                start: false,
              })
              yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'begin' }] })
              yield* kernel.invoke(agentRun, { threadId: thread.id, wait: true })
              assert.strictEqual(continueOutcomeOf(yield* nextGoalFire(fires, goal.triggerId)).action, 'round')
              const second = continueOutcomeOf(yield* nextGoalFire(fires, goal.triggerId))
              assert.strictEqual(second.action, 'none')
              assert.include(second.note, 'running')
              const rounds = (yield* kernel.invoke(messagesList, { thread: thread.id, limit: 200 })).messages.filter(message =>
                message.parts.some(part => part._tag === 'Extension' && part.kind === GoalRules.roundPartKind),
              )
              assert.strictEqual(rounds.length, 1, 'no round prompt was posted into the turn already running')
            }),
          })
        }),
      ),
    20_000,
  )

  it.live(
    'an unread goal round prompt is dropped when the goal pauses before a turn reads it',
    () =>
      live(
        Effect.gen(function* () {
          const home = yield* tempHome
          let sawRound = false
          yield* session({
            home,
            script: request => {
              if (request.messages.some(message => message.role === 'user' && message.content.includes('<goal_round>'))) sawRound = true
              return { text: ['answered something else'] }
            },
            use: Effect.gen(function* () {
              const kernel = yield* Kernel
              const thread = yield* kernel.invoke(threadsCreate, { title: 'paused unread round' })
              const goal = yield* kernel.invoke(goalsCreate, { threadId: thread.id, objective: 'Wait here.', start: false })
              yield* kernel.invoke(messagesSend, {
                thread: thread.id,
                parts: [
                  { _tag: 'Text', text: '<goal_round>\nGoal: Wait here.\nRound: 1/20\n</goal_round>' },
                  { _tag: 'Extension', kind: GoalRules.roundPartKind, data: { goalId: goal.id, round: 1, maxRounds: 20, revision: goal.revision + 1 } },
                ],
              })
              yield* kernel.invoke(goalsPause, { id: goal.id, reason: 'not now' })
              yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'answer this instead' }] })
              yield* kernel.invoke(agentRun, { threadId: thread.id, wait: true })
              assert.isFalse(sawRound, 'the paused round prompt did not reach the model')
            }),
          })
        }),
      ),
    20_000,
  )

  it.live(
    'a round prompt survives a revision bump before its turn reads it',
    () =>
      live(
        Effect.gen(function* () {
          const home = yield* tempHome
          let sawRound = false
          yield* session({
            home,
            script: request => {
              if (request.messages.some(message => message.role === 'user' && message.content.includes('<goal_round>'))) sawRound = true
              return { text: ['answered the round'] }
            },
            use: Effect.gen(function* () {
              const kernel = yield* Kernel
              const thread = yield* kernel.invoke(threadsCreate, { title: 'extended before read' })
              const goal = yield* kernel.invoke(goalsCreate, { threadId: thread.id, objective: 'Keep the round prompt.', start: false })
              yield* kernel.invoke(messagesSend, {
                thread: thread.id,
                parts: [
                  { _tag: 'Text', text: '<goal_round>\nGoal: Keep the round prompt.\nRound: 1/20\n</goal_round>' },
                  { _tag: 'Extension', kind: GoalRules.roundPartKind, data: { goalId: goal.id, round: 1, maxRounds: 20, revision: goal.revision + 1 } },
                ],
              })
              const sql = yield* SqlClient.SqlClient
              yield* sql`UPDATE goals SET rounds = 1, revision = revision + 1 WHERE id = ${goal.id}`
              yield* kernel.invoke(goalsExtend, { id: goal.id, rounds: 1, justification: 'one more round after the revision move' })
              yield* kernel.invoke(agentRun, { threadId: thread.id, wait: true })
              assert.isTrue(sawRound, 'the claimed round prompt still reached the model after the revision bump')
            }),
          })
        }),
      ),
    20_000,
  )

  it.live(
    'a round prompt runs again after a restart and a revision bump',
    () =>
      live(
        Effect.gen(function* () {
          const home = yield* tempHome
          const threadId = yield* session({
            home,
            script: () => ({ text: ['idle'] }),
            use: Effect.gen(function* () {
              const kernel = yield* Kernel
              const thread = yield* kernel.invoke(threadsCreate, { title: 'restart mid round' })
              const goal = yield* kernel.invoke(goalsCreate, { threadId: thread.id, objective: 'Resume the round after restart.', start: false })
              yield* kernel.invoke(messagesSend, {
                thread: thread.id,
                parts: [
                  { _tag: 'Text', text: '<goal_round>\nGoal: Resume the round after restart.\nRound: 1/20\n</goal_round>' },
                  { _tag: 'Extension', kind: GoalRules.roundPartKind, data: { goalId: goal.id, round: 1, maxRounds: 20, revision: goal.revision + 1 } },
                ],
              })
              const sql = yield* SqlClient.SqlClient
              yield* sql`UPDATE goals SET rounds = 1, revision = revision + 1 WHERE id = ${goal.id}`
              yield* kernel.invoke(goalsExtend, { id: goal.id, rounds: 1, justification: 'one more round across the restart' })

              return thread.id
            }),
          })
          let sawRound = false
          yield* session({
            home,
            script: request => {
              if (request.messages.some(message => message.role === 'user' && message.content.includes('<goal_round>'))) sawRound = true
              return { text: ['continued the round'] }
            },
            use: Effect.gen(function* () {
              const kernel = yield* Kernel
              const before = yield* kernel.invoke(goalsGet, { threadId })
              assert.deepStrictEqual([before.goal?.phase, before.goal?.rounds], ['active', 1])
              yield* kernel.invoke(agentRun, { threadId, wait: true })
              assert.isTrue(sawRound, 'the round prompt ran again after restart despite the revision bump')
            }),
          })
        }),
      ),
    20_000,
  )

  it.live(
    'pausing and resuming a goal reads only the new round prompt',
    () =>
      live(
        Effect.gen(function* () {
          const home = yield* tempHome
          const seenRounds: Array<string> = []
          yield* session({
            home,
            script: request => {
              for (const message of request.messages) {
                if (message.role !== 'user') continue
                const match = /Round: (\d+)\//.exec(message.content)
                if (match?.[1] !== undefined) seenRounds.push(match[1])
              }
              return { text: ['worked'] }
            },
            use: Effect.gen(function* () {
              const kernel = yield* Kernel
              yield* supervise(kernel)
              const thread = yield* kernel.invoke(threadsCreate, { title: 'resume new round' })
              const goal = yield* kernel.invoke(goalsCreate, {
                threadId: thread.id,
                objective: 'Wait for a pause and resume.',
                maxRounds: 2,
                start: false,
              })
              yield* kernel.invoke(messagesSend, {
                thread: thread.id,
                parts: [
                  { _tag: 'Text', text: '<goal_round>\nGoal: Wait for a pause and resume.\nRound: 1/2\n</goal_round>' },
                  { _tag: 'Extension', kind: GoalRules.roundPartKind, data: { goalId: goal.id, round: 1, maxRounds: 2, revision: goal.revision + 1 } },
                ],
              })
              const sql = yield* SqlClient.SqlClient
              yield* sql`UPDATE goals SET rounds = 1, revision = revision + 1 WHERE id = ${goal.id}`
              yield* kernel.invoke(goalsPause, { id: goal.id, reason: 'pausing first' })
              yield* kernel.invoke(goalsResume, { id: goal.id })
              yield* goalWhere(kernel, thread.id, each => each.phase === 'blocked')
              assert.deepStrictEqual(seenRounds, ['2'], 'only the resumed round prompt reached the model')
            }),
          })
        }),
      ),
    20_000,
  )
})
