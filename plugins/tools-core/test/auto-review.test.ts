import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { withInvocation } from '@notrecode/kernel/invocation'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { ConfigResolveFailed, configResolve } from '@notrecode/runtime-contracts/config-resolve'
import { approvalCycleSteps, type ApprovalCycleStep } from '@notrecode/runtime-contracts/approvals'
import { messagesSend } from '@notrecode/threads/contracts'
import { Effect, Ref, Schema } from 'effect'
import { approvalsCycleMode, approvalsGetMode, approvalsRetryDenied, fsWrite, workspaceRoot } from '../src/contracts.ts'
import { agentIn, alice, workspace as scratch } from './harness.ts'

/** Gives every test thread the scratch root, as the approvals suite does. */
const workspace = (options: Parameters<typeof scratch>[0] = {}) =>
  Effect.gen(function* () {
    const { root } = yield* scratch()
    const folders = definePlugin({
      id: 'auto-review-test-workspace',
      version: '0.0.0',
      setup: Effect.succeed([contribute(workspaceRoot).impl({ name: 'thread-folder', strength: 'normal', run: () => Effect.succeed({ root }) })]),
    })
    return yield* scratch({ ...options, root, plugins: [folders, ...(options.plugins ?? [])] })
  })

/** A rules judge in `decide.ask`'s place: one deterministic verdict per test, recording every question. */
const RulesAsk = defineOperation({
  id: 'decide.ask',
  kind: 'mutation',
  description: 'A rules judge: answers the verdict the test gave it.',
  input: Schema.Struct({
    question: Schema.String,
    criteria: Schema.String,
    evidence: Schema.optionalKey(Schema.String),
  }),
  output: Schema.Struct({
    verdict: Schema.String,
    reason: Schema.String,
    decidedBy: Schema.String,
    model: Schema.NullOr(Schema.String),
    costMicros: Schema.Int,
  }),
})

const rulesJudge = (verdict: string, reason: string, asked?: Ref.Ref<number>) =>
  definePlugin({
    id: 'auto-review-test-judge',
    version: '0.0.0',
    operations: [RulesAsk],
    setup: Effect.succeed([
      contribute(RulesAsk).impl({
        name: 'rules',
        strength: 'default',
        run: () =>
          (asked === undefined ? Effect.void : Ref.update(asked, count => count + 1)).pipe(
            Effect.as({ verdict, reason, decidedBy: 'auto-review-test/rules', model: null, costMicros: 0 }),
          ),
      }),
    ]),
  })

/** Stands in for the threads plugin: records each message and answers a decodable `Message`. */
const recorderPlugin = (sent: Ref.Ref<ReadonlyArray<typeof messagesSend.input.Type>>) => {
  let next = 0
  return definePlugin({
    id: 'auto-review-test-messages',
    version: '0.0.0',
    operations: [messagesSend],
    setup: Effect.succeed([
      contribute(messagesSend).impl({
        name: 'record',
        strength: 'default',
        run: input =>
          Ref.update(sent, previous => [...previous, input]).pipe(
            Effect.map(() => {
              next += 1
              const message: typeof messagesSend.output.Type = {
                id: `m-${String(next)}`,
                thread: input.thread,
                seq: next,
                parts: input.parts,
                author: { id: 'agent:claude', kind: 'agent', installation: null },
                onBehalfOf: null,
                correlationId: 'test',
                at: 1,
              }
              return message
            }),
          ),
      }),
    ]),
  })
}

const denyReason = (outcome: { readonly _tag: string; readonly reason?: string; readonly message?: string }): string => {
  if (outcome._tag === 'OperationDenied') return outcome.reason ?? ''
  if (outcome._tag === 'ApprovalRequired') return outcome.reason ?? ''
  return outcome.message ?? outcome._tag
}

describe('approval modes: auto-review, retry and the cycle', () => {
  it.live('auto-review runs a call the judge passes, and only when the mode is chosen and enabled', () =>
    Effect.gen(function* () {
      const asked = yield* Ref.make(0)
      const sent = yield* Ref.make<ReadonlyArray<typeof messagesSend.input.Type>>([])
      const { kernel } = yield* workspace({
        approvals: { defaultMode: 'auto-review', autoReview: { enabled: true } },
        plugins: [rulesJudge('pass', 'a one-line file in the workspace', asked), recorderPlugin(sent)],
      })
      const agent = agentIn('t1')
      assert.isTrue((yield* kernel.invoke(fsWrite, { path: 'a.txt', content: 'a' }).pipe(withInvocation(agent))).created)
      assert.strictEqual(yield* Ref.get(asked), 1, 'the judge read the call once')
      assert.lengthOf(yield* Ref.get(sent), 0, 'an allowed call records no denial')

      // Off unless chosen: the same passing judge cannot allow a call under `ask`.
      const off = yield* workspace({
        approvals: { defaultMode: 'ask', autoReview: { enabled: true } },
        plugins: [rulesJudge('pass', 'would pass', asked)],
      })
      const parked = yield* Effect.flip(off.kernel.invoke(fsWrite, { path: 'b.txt', content: 'b' }).pipe(withInvocation(agent)))
      assert.strictEqual(parked._tag, 'ApprovalRequired')

      // Disabled: `auto-review` with the switch off parks for a person, never denies or allows on its own.
      const disabled = yield* workspace({
        approvals: { defaultMode: 'auto-review', autoReview: { enabled: false } },
        plugins: [rulesJudge('fail', 'would deny', asked)],
      })
      const waiting = yield* Effect.flip(disabled.kernel.invoke(fsWrite, { path: 'c.txt', content: 'c' }).pipe(withInvocation(agent)))
      assert.strictEqual(waiting._tag, 'ApprovalRequired')
    }),
  )

  it.live('auto-review refuses a call the judge fails, records the denial in the thread as data, and lets one retry run', () =>
    Effect.gen(function* () {
      const asked = yield* Ref.make(0)
      const sent = yield* Ref.make<ReadonlyArray<typeof messagesSend.input.Type>>([])
      const { kernel } = yield* workspace({
        approvals: { defaultMode: 'auto-review', autoReview: { enabled: true } },
        plugins: [rulesJudge('fail', 'it deletes a file outside the workspace', asked), recorderPlugin(sent)],
      })
      const agent = agentIn('t1')
      const denied = yield* Effect.flip(kernel.invoke(fsWrite, { path: 'a.txt', content: 'a' }).pipe(withInvocation(agent)))
      assert.strictEqual(denied._tag, 'OperationDenied')
      const reason = denyReason(denied)
      assert.include(reason, 'auto-review refused: it deletes a file outside the workspace')
      const id = /denial (denial-\d+)/u.exec(reason)?.[1]
      assert.isDefined(id, `the refusal names the denial id: ${reason}`)
      assert.strictEqual(yield* Ref.get(asked), 1)

      // The denial is a data part in the thread, with its reason and id.
      const posted = yield* Ref.get(sent)
      assert.lengthOf(posted, 1)
      const part = posted[0]?.parts[0]
      assert.isTrue(part?._tag === 'Extension')
      if (part?._tag === 'Extension') {
        assert.strictEqual(part.kind, 'approvals.denial')
        assert.deepInclude(part.data, {
          id,
          operationId: 'fs.write',
          description: 'fs.write writes a.txt: +a',
          reason: 'it deletes a file outside the workspace',
        })
      }

      // A retry is allowed once, by id, and a second request for the same denial is refused.
      const retried = yield* kernel.invoke(approvalsRetryDenied, { id }).pipe(withInvocation(alice))
      assert.isTrue(retried.retried)
      assert.strictEqual(retried.id, id)
      const again = yield* Effect.flip(kernel.invoke(approvalsRetryDenied, { id }).pipe(withInvocation(alice)))
      assert.strictEqual(again._tag, 'ApprovalRetryRefused')

      // The granted retry lets exactly this call run once; the next call is reviewed and refused again.
      assert.isTrue((yield* kernel.invoke(fsWrite, { path: 'a.txt', content: 'a' }).pipe(withInvocation(agent))).created)
      assert.strictEqual(yield* Ref.get(asked), 1, 'the granted retry does not ask the judge again')
      const deniedAgain = yield* Effect.flip(kernel.invoke(fsWrite, { path: 'a.txt', content: 'a' }).pipe(withInvocation(agent)))
      assert.strictEqual(deniedAgain._tag, 'OperationDenied')
      assert.strictEqual(yield* Ref.get(asked), 2, 'a later call is reviewed again')
      const newest = yield* kernel.invoke(approvalsRetryDenied, {}).pipe(withInvocation({ ...agent, scope: { thread: 't1' } }))
      assert.notStrictEqual(newest.id, id, 'defaulting to the newest denial picks the new one')
    }),
  )

  it.live('auto-review parks the call when the judge abstains or no judge is loaded', () =>
    Effect.gen(function* () {
      const abstained = yield* workspace({
        approvals: { defaultMode: 'auto-review', autoReview: { enabled: true } },
        plugins: [rulesJudge('abstain', 'not sure')],
      })
      const waiting = yield* Effect.flip(abstained.kernel.invoke(fsWrite, { path: 'a.txt', content: 'a' }).pipe(withInvocation(agentIn('t1'))))
      assert.strictEqual(waiting._tag, 'ApprovalRequired')

      const alone = yield* workspace({ approvals: { defaultMode: 'auto-review', autoReview: { enabled: true } } })
      const noJudge = yield* Effect.flip(alone.kernel.invoke(fsWrite, { path: 'a.txt', content: 'a' }).pipe(withInvocation(agentIn('t1'))))
      assert.strictEqual(noJudge._tag, 'ApprovalRequired')
    }),
  )

  it.live('the cycle walks ask, auto-edit, plan and auto-review only when enabled and contributed; full-access follows started-with', () =>
    Effect.gen(function* () {
      const plan = yield* Ref.make<'build' | 'plan'>('build')
      const cycle = (mode: 'build' | 'plan') => Ref.set(plan, mode)
      const AgentMode = defineOperation({
        id: 'test.agent.mode',
        kind: 'mutation',
        input: Schema.Struct({ threadId: Schema.String, mode: Schema.Literals(['build', 'plan']) }),
        output: Schema.Struct({ mode: Schema.Literals(['build', 'plan']) }),
      })
      const planStep: ApprovalCycleStep = {
        id: 'plan',
        title: 'Plan',
        enter: { operation: AgentMode.id, input: { threadId: '{threadId}', mode: 'plan' } },
        leave: { operation: AgentMode.id, input: { threadId: '{threadId}', mode: 'build' } },
      }
      const planner = (withStep: boolean) =>
        definePlugin({
          id: 'auto-review-test-plan',
          version: '0.0.0',
          operations: withStep ? [AgentMode, configResolve] : [configResolve],
          setup: Effect.succeed([
            contribute(configResolve).impl({
              name: 'test',
              run: input =>
                input.key === 'agent-loop.mode'
                  ? Ref.get(plan).pipe(
                      Effect.map(value => ({
                        key: input.key,
                        value,
                        source: 'thread' as const,
                        apply: 'live' as const,
                        threadScoped: true,
                      })),
                    )
                  : Effect.fail(new ConfigResolveFailed({ key: input.key, message: 'unset', hint: 'set it' })),
            }),
            ...(withStep
              ? [
                  contribute(AgentMode).impl({
                    name: 'test',
                    run: ({ mode }) => cycle(mode).pipe(Effect.as({ mode })),
                  }),
                  contribute(approvalCycleSteps).finalize({
                    name: 'plan',
                    map: steps => Effect.succeed([...steps, planStep]),
                  }),
                ]
              : []),
          ]),
        })

      // Plan is contributed: ask → auto-edit → plan → ask, and entering/leaving plan runs the step's operations.
      const withPlan = yield* workspace({
        approvals: { defaultMode: 'ask', cycle: ['ask', 'auto-edit', 'plan'] },
        plugins: [planner(true)],
      })
      const seen: Array<string> = []
      for (let index = 0; index < 3; index += 1) {
        const next = yield* withPlan.kernel.invoke(approvalsCycleMode, { thread: 't1' }).pipe(withInvocation(alice))
        seen.push(next.mode)
      }
      assert.deepStrictEqual(seen, ['auto-edit', 'plan', 'ask'])
      assert.strictEqual(yield* Ref.get(plan), 'build', 'leaving plan returned to build mode')
      assert.deepStrictEqual(yield* withPlan.kernel.invoke(approvalsGetMode, { thread: 't1' }), { mode: 'ask', source: 'thread' })

      // Without a contributor for plan, the plan entry is skipped: ask → auto-edit → ask.
      const noPlan = yield* workspace({
        approvals: { defaultMode: 'ask', cycle: ['ask', 'auto-edit', 'plan'] },
        plugins: [planner(false)],
      })
      const skipped: Array<string> = []
      for (let index = 0; index < 3; index += 1) {
        const next = yield* noPlan.kernel.invoke(approvalsCycleMode, { thread: 't1' }).pipe(withInvocation(alice))
        skipped.push(next.mode)
      }
      assert.deepStrictEqual(skipped, ['auto-edit', 'ask', 'auto-edit'])

      // Default cycle: auto-review joins only while approvals.autoReview.enabled is true.
      const defaultCycle = yield* workspace({
        approvals: { defaultMode: 'ask', autoReview: { enabled: true } },
        plugins: [planner(true)],
      })
      const withReview: Array<string> = []
      for (let index = 0; index < 4; index += 1) {
        const next = yield* defaultCycle.kernel.invoke(approvalsCycleMode, { thread: 't1' }).pipe(withInvocation(alice))
        withReview.push(next.mode)
      }
      assert.deepStrictEqual(withReview, ['auto-edit', 'auto-review', 'plan', 'ask'])

      const noReview = yield* workspace({
        approvals: { defaultMode: 'ask', autoReview: { enabled: false }, cycle: ['ask', 'auto-edit', 'auto-review', 'plan'] },
        plugins: [planner(true)],
      })
      const withoutReview: Array<string> = []
      for (let index = 0; index < 3; index += 1) {
        const next = yield* noReview.kernel.invoke(approvalsCycleMode, { thread: 't1' }).pipe(withInvocation(alice))
        withoutReview.push(next.mode)
      }
      assert.deepStrictEqual(withoutReview, ['auto-edit', 'plan', 'ask'])

      // full-access: started-with includes it only for a session that started there; always and never override.
      const started = yield* workspace({
        approvals: { defaultMode: 'full-access', cycle: ['ask', 'auto-edit', 'full-access'], cycleFullAccess: 'started-with' },
      })
      const fromFull = yield* started.kernel.invoke(approvalsCycleMode, { thread: 't1' }).pipe(withInvocation(alice))
      assert.strictEqual(fromFull.mode, 'ask', 'full-access wraps to ask')
      const startedAsk = yield* workspace({
        approvals: { defaultMode: 'ask', cycle: ['ask', 'auto-edit', 'full-access'], cycleFullAccess: 'started-with' },
      })
      const asked = yield* startedAsk.kernel.invoke(approvalsCycleMode, { thread: 't1' }).pipe(withInvocation(alice))
      assert.strictEqual(asked.mode, 'auto-edit', 'full-access is skipped when the session did not start in it')
      const always = yield* workspace({
        approvals: { defaultMode: 'ask', cycle: ['ask', 'full-access'], cycleFullAccess: 'always' },
      })
      const reached = yield* always.kernel.invoke(approvalsCycleMode, { thread: 't1' }).pipe(withInvocation(alice))
      assert.strictEqual(reached.mode, 'full-access', 'always puts full-access in the cycle')
      const never = yield* workspace({
        approvals: { defaultMode: 'full-access', cycle: ['full-access', 'auto-edit'], cycleFullAccess: 'never' },
      })
      const skippedFull = yield* never.kernel.invoke(approvalsCycleMode, { thread: 't1' }).pipe(withInvocation(alice))
      assert.strictEqual(skippedFull.mode, 'auto-edit', 'never keeps full-access out even when started there')
    }),
  )
})
