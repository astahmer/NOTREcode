import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import type { ScriptedTurn } from '@notrecode/models'
import type { ModelRequest } from '@notrecode/models/contracts'
import type { CheckDefinition } from '@notrecode/project-checks/contracts'
import { messagesList, threadsCreate } from '@notrecode/threads/contracts'
import { Effect, FileSystem, Ref, type Scope } from 'effect'
import { type DoneCondition, type Goal, type GoalsOptions, goalsComplete, goalsCreate, goalsGet } from '../src/index.ts'
import { afterTool, agentIn, goalWhere, roundOf, session, supervise } from './harness.ts'

/**
 * The reliability bar of a goal's "done when" (plans/32-plans-as-steps.md §7): the mechanical invariants hold on every
 * run, each measured in model calls of a scripted agent, never in tokens or time:
 *
 * 1. a goal whose conditions already hold completes with zero model calls;
 * 2. a goal stops on its round cap with exactly `maxRounds` rounds, never one more;
 * 3. a check that timed out once is retried before it costs a round, and a red check is not;
 * 4. an agent that keeps claiming done while the checks fail never completes the goal, and the loop ends;
 * 5. a judge is asked only once the checks pass, and the same question is never paid for twice.
 */

const live = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Scope.Scope>) => effect.pipe(Effect.scoped, Effect.provide(NodeServices.layer))

/** A check that passes from its `passFrom`-th run on: each run counts itself in a file of the scratch root. */
const passesFromRun = (id: string, passFrom: number): CheckDefinition => ({
  id,
  command: 'sh',
  args: ['-c', `n=$(cat ${id}.count 2>/dev/null || echo 0); n=$((n+1)); echo $n > ${id}.count; test $n -ge ${passFrom}`],
})

/** A check whose first run hangs past its timeout (`timed-out`) and every later run passes. */
const timesOutOnce: CheckDefinition = { id: 'flaky', command: 'sh', args: ['-c', 'test -f flaky.once && exit 0; touch flaky.once; sleep 5'], timeoutMs: 1_000 }

/** A check whose first run fails outright and every later run passes. */
const failsOnce: CheckDefinition = { id: 'red-once', command: 'sh', args: ['-c', 'test -f red.once && exit 0; touch red.once; exit 1'] }

const checks = (ids: ReadonlyArray<string>): DoneCondition => ({ _tag: 'Checks', checks: [...ids] })

/** A different line each round, so no round is idle and only the conditions or the cap end the goal. */
const works = (request: ModelRequest): ScriptedTurn => ({ text: [`worked on round ${roundOf(request)}`] })

interface Scenario {
  readonly definitions: ReadonlyArray<CheckDefinition>
  readonly doneWhen: ReadonlyArray<DoneCondition>
  readonly script?: (request: ModelRequest) => ScriptedTurn
  readonly goals?: GoalsOptions
  readonly maxRounds?: number
  readonly judge?: (evidence: string) => 'pass' | 'fail'
  readonly until: (goal: Goal) => boolean
}

/** Runs one goal to `until` on a scratch home and root, counting the agent's model calls and the judge's calls apart. */
const run = (scenario: Scenario) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-goals-home-' })
    const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-goals-root-' })
    const modelCalls = yield* Ref.make(0)
    const judgeCalls = yield* Ref.make(0)
    const script = scenario.script ?? works
    const judge = scenario.judge
    return yield* session({
      home,
      checks: { root, definitions: scenario.definitions },
      script: request => {
        Effect.runSync(Ref.update(modelCalls, count => count + 1))
        return script(request)
      },
      ...(scenario.goals === undefined ? {} : { goals: scenario.goals }),
      ...(judge === undefined
        ? {}
        : {
            judge: input =>
              Effect.as(
                Ref.update(judgeCalls, count => count + 1),
                judge(input.evidence ?? ''),
              ),
          }),
      use: Effect.gen(function* () {
        const kernel = yield* Kernel
        yield* supervise(kernel)
        const thread = yield* kernel.invoke(threadsCreate, { title: 'done when' })
        yield* kernel.invoke(goalsCreate, {
          threadId: thread.id,
          objective: 'Make the declared checks pass.',
          doneWhen: [...scenario.doneWhen],
          ...(scenario.maxRounds === undefined ? {} : { maxRounds: scenario.maxRounds }),
        })
        const goal = yield* goalWhere(kernel, thread.id, scenario.until)
        const { events } = yield* kernel.invoke(goalsGet, { id: goal.id })
        const prompts = (yield* kernel.invoke(messagesList, { thread: thread.id, limit: 200 })).messages.flatMap(message =>
          message.parts.flatMap(part => (part._tag === 'Text' && part.text.includes('<goal_round>') ? [part.text] : [])),
        )

        return { goal, events, prompts, thread: thread.id, modelCalls: yield* Ref.get(modelCalls), judgeCalls: yield* Ref.get(judgeCalls) }
      }),
    })
  })

const ended = (goal: Goal) => goal.phase !== 'active'

describe('a goal’s done-when', () => {
  it.live(
    'conditions that already hold complete the goal on its receipt, with zero model calls',
    () =>
      live(
        Effect.gen(function* () {
          const result = yield* run({ definitions: [passesFromRun('green', 1)], doneWhen: [checks(['green'])], until: ended })
          assert.deepStrictEqual([result.goal.phase, result.goal.rounds, result.modelCalls], ['complete', 0, 0])
          assert.deepStrictEqual(
            result.events.map(event => event.kind),
            ['created', 'completed'],
          )
          assert.strictEqual(result.goal.verdict?.status, 'met')
          assert.isNotNull(result.goal.verdict?.receiptId ?? null, 'the completion names the receipt that proved it')
        }),
      ),
    30_000,
  )

  it.live(
    'a goal whose checks turn green completes on the probe after that round, and each round prompt names what still fails',
    () =>
      live(
        Effect.gen(function* () {
          // Runs 1 (create) and 2 (after round 1) fail, run 3 (after round 2) passes.
          const result = yield* run({ definitions: [passesFromRun('fix', 3)], doneWhen: [checks(['fix'])], until: ended })
          assert.deepStrictEqual([result.goal.phase, result.goal.rounds, result.modelCalls], ['complete', 2, 2])
          assert.lengthOf(result.prompts, 2)
          for (const prompt of result.prompts) assert.include(prompt, 'Still failing: check fix failed')
        }),
      ),
    30_000,
  )

  it.live(
    'checks that never pass stop the goal at its round cap, with exactly maxRounds model calls',
    () =>
      live(
        Effect.gen(function* () {
          const result = yield* run({ definitions: [passesFromRun('never', 1_000)], doneWhen: [checks(['never'])], maxRounds: 3, until: ended })
          assert.deepStrictEqual([result.goal.phase, result.goal.reason?.code, result.goal.rounds, result.modelCalls], ['blocked', 'round-limit', 3, 3])
        }),
      ),
    30_000,
  )

  it.live(
    'a check that timed out once is retried before it costs a round, and the retry is journaled as flaky',
    () =>
      live(
        Effect.gen(function* () {
          const result = yield* run({ definitions: [timesOutOnce], doneWhen: [checks(['flaky'])], until: ended })
          assert.deepStrictEqual([result.goal.phase, result.goal.rounds, result.modelCalls], ['complete', 0, 0])
          assert.deepStrictEqual(result.goal.verdict?.flaky, ['flaky'])
          assert.include(result.goal.evidence ?? '', 'flaky, passed on retry: flaky')
        }),
      ),
    30_000,
  )

  it.live(
    'without retries the same timeout costs one round',
    () =>
      live(
        Effect.gen(function* () {
          const result = yield* run({ definitions: [timesOutOnce], doneWhen: [checks(['flaky'])], goals: { checkRetries: 0 }, until: ended })
          assert.deepStrictEqual([result.goal.phase, result.goal.rounds, result.modelCalls], ['complete', 1, 1])
        }),
      ),
    30_000,
  )

  it.live(
    'a check that failed outright is not retried: the red costs a round unless the goal opts into retrying failures',
    () =>
      live(
        Effect.gen(function* () {
          const red = yield* run({ definitions: [failsOnce], doneWhen: [checks(['red-once'])], until: ended })
          assert.deepStrictEqual([red.goal.phase, red.goal.rounds, red.modelCalls], ['complete', 1, 1])
          const optedIn = yield* run({ definitions: [failsOnce], doneWhen: [checks(['red-once'])], goals: { retryFailedChecks: true }, until: ended })
          assert.deepStrictEqual([optedIn.goal.phase, optedIn.goal.rounds, optedIn.modelCalls], ['complete', 0, 0])
        }),
      ),
    60_000,
  )

  it.live(
    'an agent that keeps claiming done while the checks fail never completes the goal, and its claims stall it',
    () =>
      live(
        Effect.gen(function* () {
          const claims = (request: ModelRequest): ScriptedTurn =>
            afterTool(request)
              ? { text: [`claimed done on round ${roundOf(request)}`] }
              : { toolCalls: [{ name: 'goals_complete', params: { evidence: `round ${roundOf(request)}: everything is finished and verified` } }] }
          const result = yield* run({
            definitions: [passesFromRun('never', 1_000)],
            doneWhen: [checks(['never'])],
            script: claims,
            maxRounds: 10,
            until: ended,
          })
          assert.deepStrictEqual([result.goal.phase, result.goal.reason?.code, result.goal.rounds], ['paused', 'stalled', 3])
          assert.strictEqual(result.events.filter(event => event.kind === 'claim-refused').length, 3)
          assert.notInclude(
            result.events.map(event => event.kind),
            'completed',
          )
        }),
      ),
    30_000,
  )

  it.live(
    'an agent’s claim completes the goal once its checks pass',
    () =>
      live(
        Effect.gen(function* () {
          // Run 1 (create) fails; the claim's own probe in round 1 is run 2 and passes.
          const claims = (request: ModelRequest): ScriptedTurn =>
            afterTool(request) ? { text: ['claimed'] } : { toolCalls: [{ name: 'goals_complete', params: { evidence: 'fixed the check and ran it green' } }] }
          const result = yield* run({ definitions: [passesFromRun('fix', 2)], doneWhen: [checks(['fix'])], script: claims, until: ended })
          assert.deepStrictEqual([result.goal.phase, result.goal.rounds], ['complete', 1])
          assert.include(result.goal.evidence ?? '', 'done-when met')
          assert.strictEqual(result.events.at(-1)?.by, 'agent:default')
        }),
      ),
    30_000,
  )

  it.live(
    'a judge is asked only once the checks pass, and an unchanged question is answered from its memo',
    () =>
      live(
        Effect.gen(function* () {
          const same = (request: ModelRequest): ScriptedTurn => ({ text: [roundOf(request) === 0 ? 'idle' : 'still reviewing the change'] })
          const result = yield* run({
            definitions: [passesFromRun('green', 1)],
            doneWhen: [checks(['green']), { _tag: 'Judge', criteria: 'The agent reports the change is reviewed and approved.' }],
            script: same,
            judge: () => 'fail',
            until: ended,
          })
          // Create: no agent words yet (call 1). Round 1 adds them (call 2). Rounds 2–4 said the same: memo, no call, and
          // their three idle rounds stall the goal.
          assert.deepStrictEqual([result.goal.phase, result.goal.reason?.code, result.goal.rounds, result.judgeCalls], ['paused', 'stalled', 4, 2])
        }),
      ),
    30_000,
  )

  it.live(
    'a judge is never asked while a check fails',
    () =>
      live(
        Effect.gen(function* () {
          const result = yield* run({
            definitions: [passesFromRun('never', 1_000)],
            doneWhen: [checks(['never']), { _tag: 'Judge', criteria: 'The agent reports the change is reviewed and approved.' }],
            judge: () => 'pass',
            maxRounds: 2,
            until: ended,
          })
          assert.deepStrictEqual([result.goal.phase, result.judgeCalls], ['blocked', 0])
        }),
      ),
    30_000,
  )

  it.live(
    'a goal with no project checks loaded is unknown, never complete, and an agent’s claim is refused',
    () =>
      live(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-goals-home-' })
          yield* session({
            home,
            script: works,
            use: Effect.gen(function* () {
              const kernel = yield* Kernel
              const thread = yield* kernel.invoke(threadsCreate, { title: 'no checks' })
              const goal = yield* kernel.invoke(goalsCreate, {
                threadId: thread.id,
                objective: 'Make the checks pass.',
                doneWhen: [checks(['any'])],
                start: false,
              })
              const claim = yield* kernel
                .invoke(goalsComplete, { id: goal.id, evidence: 'everything passes, trust me on this' })
                .pipe(withInvocation(agentIn(thread.id)), Effect.flip)
              assert.strictEqual(claim._tag, 'GoalsRefused')
              const read = yield* kernel.invoke(goalsGet, { id: goal.id })
              assert.deepStrictEqual([read.goal?.phase, read.goal?.verdict?.status], ['active', 'unknown'])
            }),
          })
        }),
      ),
    30_000,
  )
})
