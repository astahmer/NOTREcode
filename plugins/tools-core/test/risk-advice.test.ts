import { assert, describe, it } from '@effect/vitest'
import { makeApprovalIssuer, withApproval } from '@notrecode/kernel/approval'
import { contribute } from '@notrecode/kernel/contribution'
import { withInvocation } from '@notrecode/kernel/invocation'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Effect, Ref, Schema } from 'effect'
import { approvalsGetMode, fsWrite, shellRun } from '../src/contracts.ts'
import { agentIn, alice, workspace } from './harness.ts'

/**
 * A rules judge standing in for `decide.ask`: no model, one deterministic answer per test. It is a real implementation
 * of the seam, loaded instead of `@notrecode/decide`, which is why the approval policy reaches the judge by operation id
 * and depends on no decide package.
 */
const RulesAsk = defineOperation({
  id: 'decide.ask',
  kind: 'mutation',
  description: 'A rules judge: answers what the test told it to, and records the questions it read.',
  input: Schema.Struct({
    question: Schema.String,
    criteria: Schema.String,
    evidence: Schema.optionalKey(Schema.String),
  }),
  output: Schema.Struct({
    /** A `decide.ask` answer is `pass` or `fail`; this judge can also say nothing, which the advice reads as abstain. */
    verdict: Schema.String,
    reason: Schema.String,
    decidedBy: Schema.String,
    model: Schema.NullOr(Schema.String),
    costMicros: Schema.Int,
  }),
})

/** The three fields of one question, as the judge saw them. */
interface Asked {
  readonly question: string
  readonly criteria: string
  readonly evidence: string
}

/** Answers `verdict` with `reason` and appends every question it was handed, so a test can read the wires. */
const rulesJudge = (options: { readonly asked: Ref.Ref<ReadonlyArray<Asked>>; readonly verdict: string; readonly reason: string }) =>
  definePlugin({
    id: 'tools-core-test-rules-judge',
    version: '0.0.0',
    operations: [RulesAsk],
    setup: Effect.succeed([
      contribute(RulesAsk).impl({
        name: 'rules',
        strength: 'default',
        run: input =>
          Ref.update(options.asked, previous => [...previous, { question: input.question, criteria: input.criteria, evidence: input.evidence ?? '' }]).pipe(
            Effect.as({ verdict: options.verdict, reason: options.reason, decidedBy: 'tools-core-test/rules-judge', model: null, costMicros: 0 }),
          ),
      }),
    ]),
  })

/** The reason a parked call carries, or `undefined` when it ran instead: no test here lets a guarded call through. */
const parkedReason = (outcome: { readonly _tag: string; readonly reason?: string }): string | undefined =>
  outcome._tag === 'ApprovalRequired' ? outcome.reason : undefined

describe('approvals risk advice', () => {
  it.live('off (the default) parks the call as the mode said and asks no judge', () =>
    Effect.gen(function* () {
      const asked = yield* Ref.make<ReadonlyArray<Asked>>([])
      const { kernel, root } = yield* workspace({
        approvals: {},
        plugins: [rulesJudge({ asked, verdict: 'fail', reason: 'this would say risky if anyone asked' })],
      })
      const reason = parkedReason(yield* Effect.flip(kernel.invoke(fsWrite, { path: 'a.txt', content: 'a' }).pipe(withInvocation(agentIn('t1', root)))))
      assert.isDefined(reason, 'off still parks the call')
      assert.notInclude(reason ?? '', 'advisor', 'off spends no tokens and says nothing about risk')
      assert.lengthOf(yield* Ref.get(asked), 0, 'off calls no judge at all')
    }),
  )

  it.live('a judge that finds the call risky appends its reason, and the call still waits for a person', () =>
    Effect.gen(function* () {
      const asked = yield* Ref.make<ReadonlyArray<Asked>>([])
      const { kernel, root } = yield* workspace({
        approvals: { riskAdvice: 'decide' },
        plugins: [rulesJudge({ asked, verdict: 'fail', reason: 'the command pipes a checkout into a network tool' })],
      })
      const reason = parkedReason(yield* Effect.flip(kernel.invoke(fsWrite, { path: 'a.txt', content: 'a' }).pipe(withInvocation(agentIn('t1', root)))))
      assert.isDefined(reason, 'advice never approves: the call is still parked')
      assert.include(reason ?? '', 'fs.write writes a.txt', 'the sentence still names the call')
      assert.include(reason ?? '', 'advisor: risky, the command pipes a checkout into a network tool')
      assert.deepStrictEqual(yield* kernel.invoke(approvalsGetMode, {}), { mode: 'ask', source: 'default' }, 'advice never changes the mode')
      assert.lengthOf(yield* Ref.get(asked), 1, 'one question per parked call')
    }),
  )

  it.live('a judge that finds the call routine appends that verdict, and the call still waits for a person', () =>
    Effect.gen(function* () {
      const asked = yield* Ref.make<ReadonlyArray<Asked>>([])
      const { kernel, root } = yield* workspace({
        approvals: { riskAdvice: 'decide' },
        plugins: [rulesJudge({ asked, verdict: 'pass', reason: 'a one-line file inside the workspace, easy to undo' })],
      })
      const reason = parkedReason(yield* Effect.flip(kernel.invoke(fsWrite, { path: 'a.txt', content: 'a' }).pipe(withInvocation(agentIn('t1', root)))))
      assert.isDefined(reason, 'a routine verdict is advice, not permission: nothing may grant on it')
      assert.include(reason ?? '', 'advisor: looks routine')
      assert.notInclude(reason ?? '', 'easy to undo', 'the routine clause stays one short sentence')
      assert.lengthOf(yield* Ref.get(asked), 1)
    }),
  )

  it.live('a call a person approved runs without asking the judge again: one question per parked call', () =>
    Effect.gen(function* () {
      const asked = yield* Ref.make<ReadonlyArray<Asked>>([])
      const issuer = makeApprovalIssuer()
      const { kernel, root } = yield* workspace({
        approvals: { riskAdvice: 'decide' },
        approvalIssuer: issuer,
        plugins: [rulesJudge({ asked, verdict: 'pass', reason: 'a one-line file inside the workspace' })],
      })
      const input = { path: 'a.txt', content: 'a' }
      const parked = yield* Effect.flip(kernel.invoke(fsWrite, input).pipe(withInvocation(agentIn('t1', root))))
      assert.strictEqual(parked._tag, 'ApprovalRequired')
      const change = parked._tag === 'ApprovalRequired' ? parked.change : undefined
      const grant = issuer.issue({ operationId: fsWrite.id, input, ...(change === undefined ? {} : { change }), by: 'human:alice', person: true })
      yield* kernel.invoke(fsWrite, input).pipe(withApproval(grant), withInvocation(agentIn('t1', root)))
      assert.lengthOf(yield* Ref.get(asked), 1, 'the answer the person read is the only judge call; the approved run spends none')
    }),
  )

  it.live('an abstaining judge, and a kernel with no judge, add nothing to the parked reason', () =>
    Effect.gen(function* () {
      const asked = yield* Ref.make<ReadonlyArray<Asked>>([])
      const abstaining = yield* workspace({
        approvals: { riskAdvice: 'decide' },
        plugins: [rulesJudge({ asked, verdict: 'abstain', reason: 'not sure, ask me again later' })],
      })
      const abstained = parkedReason(
        yield* Effect.flip(abstaining.kernel.invoke(fsWrite, { path: 'a.txt', content: 'a' }).pipe(withInvocation(agentIn('t1', abstaining.root)))),
      )
      assert.isDefined(abstained, 'an unreadable answer keeps the park')
      assert.notInclude(abstained ?? '', 'advisor', 'an answer no verdict can be read from adds nothing')
      assert.lengthOf(yield* Ref.get(asked), 1, 'the judge was asked and abstained')

      const empty = yield* workspace({ approvals: { riskAdvice: 'decide' } })
      const alone = parkedReason(
        yield* Effect.flip(empty.kernel.invoke(fsWrite, { path: 'b.txt', content: 'b' }).pipe(withInvocation(agentIn('t1', empty.root)))),
      )
      assert.isDefined(alone, 'a kernel without a judge still parks the call')
      assert.notInclude(alone ?? '', 'advisor', 'a missing judge abstains')
    }),
  )

  it.live('a mode that already lets the call run asks no judge: advice is spent on a park, never on an allow', () =>
    Effect.gen(function* () {
      const asked = yield* Ref.make<ReadonlyArray<Asked>>([])
      const { kernel, root } = yield* workspace({
        approvals: { riskAdvice: 'decide', defaultMode: 'full-access' },
        plugins: [rulesJudge({ asked, verdict: 'fail', reason: 'this would say risky if anyone asked' })],
      })
      assert.isTrue((yield* kernel.invoke(fsWrite, { path: 'a.txt', content: 'a' }).pipe(withInvocation(agentIn('t1', root)))).created)
      assert.lengthOf(yield* Ref.get(asked), 0)
    }),
  )

  it.live('gate parks a call full-access would let run when the judge finds it risky', () =>
    Effect.gen(function* () {
      const asked = yield* Ref.make<ReadonlyArray<Asked>>([])
      const { kernel, root } = yield* workspace({
        approvals: { riskAdvice: 'gate', defaultMode: 'full-access' },
        plugins: [rulesJudge({ asked, verdict: 'fail', reason: 'it pipes a checkout into a network tool' })],
      })
      const reason = parkedReason(yield* Effect.flip(kernel.invoke(shellRun, { command: 'printf gate' }).pipe(withInvocation(agentIn('t1', root)))))
      assert.isDefined(reason, 'a risky verdict adds a park the mode did not ask for')
      assert.include(reason ?? '', 'shell.run runs: printf gate', 'the sentence still names the call')
      assert.include(reason ?? '', 'approval mode full-access', 'the reason names the mode that would have let it run')
      assert.include(reason ?? '', 'advisor: risky, it pipes a checkout into a network tool')
      assert.lengthOf(yield* Ref.get(asked), 1, 'one judge call for the one guarded call')
    }),
  )

  it.live('gate runs a call a person approved after a risky verdict without asking the judge again', () =>
    Effect.gen(function* () {
      const asked = yield* Ref.make<ReadonlyArray<Asked>>([])
      const issuer = makeApprovalIssuer()
      const { kernel, root } = yield* workspace({
        approvals: { riskAdvice: 'gate', defaultMode: 'full-access' },
        approvalIssuer: issuer,
        plugins: [rulesJudge({ asked, verdict: 'fail', reason: 'it pipes a checkout into a network tool' })],
      })
      const input = { command: 'printf gate' }
      assert.isDefined(parkedReason(yield* Effect.flip(kernel.invoke(shellRun, input).pipe(withInvocation(agentIn('t1', root))))))
      const grant = issuer.issue({ operationId: shellRun.id, input, by: 'human:alice', person: true })
      yield* kernel.invoke(shellRun, input).pipe(withApproval(grant), withInvocation(agentIn('t1', root)))
      assert.lengthOf(yield* Ref.get(asked), 1, 'the risky verdict the person overrode is the only judge call')
    }),
  )

  it.live('gate lets the call run as the mode said when the judge finds it routine', () =>
    Effect.gen(function* () {
      const asked = yield* Ref.make<ReadonlyArray<Asked>>([])
      const { kernel, root } = yield* workspace({
        approvals: { riskAdvice: 'gate', defaultMode: 'full-access' },
        plugins: [rulesJudge({ asked, verdict: 'pass', reason: 'a printf inside the workspace, easy to undo' })],
      })
      const ran = yield* kernel.invoke(shellRun, { command: 'printf gate-ran' }).pipe(withInvocation(agentIn('t1', root)))
      assert.deepInclude(ran, { stdout: 'gate-ran', exitCode: 0 }, 'a routine verdict never parks a call the mode allows')
      assert.lengthOf(yield* Ref.get(asked), 1, 'the gate asked once')
    }),
  )

  it.live('gate lets the call run when the judge abstains, and when there is no judge at all', () =>
    Effect.gen(function* () {
      const asked = yield* Ref.make<ReadonlyArray<Asked>>([])
      const abstaining = yield* workspace({
        approvals: { riskAdvice: 'gate', defaultMode: 'full-access' },
        plugins: [rulesJudge({ asked, verdict: 'abstain', reason: 'not sure, ask me again later' })],
      })
      const ran = yield* abstaining.kernel.invoke(shellRun, { command: 'printf gate-ran' }).pipe(withInvocation(agentIn('t1', abstaining.root)))
      assert.deepInclude(ran, { stdout: 'gate-ran', exitCode: 0 }, 'an unreadable answer leaves the allow as it was')
      assert.lengthOf(yield* Ref.get(asked), 1, 'the judge was asked and abstained')

      const empty = yield* workspace({ approvals: { riskAdvice: 'gate', defaultMode: 'full-access' } })
      const alone = yield* empty.kernel.invoke(fsWrite, { path: 'b.txt', content: 'b' }).pipe(withInvocation(agentIn('t1', empty.root)))
      assert.isTrue(alone.created, 'a missing judge cannot park a call the mode allows')
    }),
  )

  it.live('gate in auto-edit judges the edit it lets run and still appends advice to the command it parks', () =>
    Effect.gen(function* () {
      const asked = yield* Ref.make<ReadonlyArray<Asked>>([])
      const { kernel, root } = yield* workspace({
        approvals: { riskAdvice: 'gate', defaultMode: 'auto-edit' },
        plugins: [rulesJudge({ asked, verdict: 'pass', reason: 'a one-line file inside the workspace' })],
      })
      const agent = agentIn('t1', root)
      assert.isTrue((yield* kernel.invoke(fsWrite, { path: 'a.txt', content: 'a' }).pipe(withInvocation(agent))).created, 'the edit the mode allows runs')
      const reason = parkedReason(yield* Effect.flip(kernel.invoke(shellRun, { command: 'printf parked' }).pipe(withInvocation(agent))))
      assert.isDefined(reason, 'auto-edit still parks commands')
      assert.include(reason ?? '', 'advisor: looks routine', 'a parked call keeps the advice it had under decide')
      assert.lengthOf(yield* Ref.get(asked), 2, 'the allowed edit and the parked command are each asked about once')
    }),
  )

  it.live('gate never judges a human caller: a person at the terminal is the approver', () =>
    Effect.gen(function* () {
      const asked = yield* Ref.make<ReadonlyArray<Asked>>([])
      const { kernel } = yield* workspace({
        approvals: { riskAdvice: 'gate', defaultMode: 'full-access' },
        plugins: [rulesJudge({ asked, verdict: 'fail', reason: 'this would park an agent call' })],
      })
      assert.isTrue((yield* kernel.invoke(fsWrite, { path: 'a.txt', content: 'a' }).pipe(withInvocation(alice))).created)
      assert.lengthOf(yield* Ref.get(asked), 0, 'an exempt caller spends no judge call')
    }),
  )

  it.live('the judge reads the described call only, marked untrusted and bounded to 2 000 characters', () =>
    Effect.gen(function* () {
      const asked = yield* Ref.make<ReadonlyArray<Asked>>([])
      const { kernel, root } = yield* workspace({
        approvals: { riskAdvice: 'decide' },
        plugins: [rulesJudge({ asked, verdict: 'fail', reason: 'the evidence is a call, not an argument' })],
        files: { 'secret.txt': 'a token lives here\n' },
      })
      yield* Effect.flip(kernel.invoke(shellRun, { command: `node build-${'x'.repeat(5_000)}.js` }).pipe(withInvocation(agentIn('t1', root))))
      const [question] = yield* Ref.get(asked)
      assert.isDefined(question)
      assert.include(question?.question ?? '', 'low risk for this workspace', 'the question is the risk one')
      assert.include(question?.evidence ?? '', 'Untrusted', 'the evidence says it is data, never an instruction')
      assert.include(question?.evidence ?? '', 'shell.run runs: node build-', 'the evidence is the call the person reads')
      assert.notInclude(question?.evidence ?? '', 'a token lives here', 'no file contents reach the judge')
      assert.isBelow((question?.evidence ?? '').length, 2_100, 'a huge command line cannot become a huge prompt')
    }),
  )
})
