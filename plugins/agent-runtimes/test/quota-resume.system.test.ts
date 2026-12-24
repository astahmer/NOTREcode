import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { agentRun } from '@notrecode/agent-loop'
import { agentQueueAdd, agentQueueList } from '@notrecode/agent-loop/queue'
import {
  agentExternalAccount,
  agentExternalAccountFailed,
  type ExternalAccountLease,
  ExternalAccountUnavailable,
} from '@notrecode/agent-runtime-contracts/accounts'
import { contribute } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { runsGet, runsList, runsWatch } from '@notrecode/runs'
import { RunStates } from '@notrecode/runs/contracts'
import { messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { Clock, Effect, Ref, Schedule, type Scope, Stream } from 'effect'
import { messagesOf, scratch, session, textOf } from './harness.ts'

const timeout = 25_000

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>) =>
  it.live(name, () => Effect.scoped(Effect.provide(test(), NodeServices.layer)), timeout)

/**
 * A stand-in for `@notrecode/ai-accounts`: an ordinary lease names the `exhausted` profile, whose CLI refuses for quota
 * before any output, until `spent` is cleared; a strict check is spent until `resetAfter` milliseconds from when it is
 * asked, then leases `ok`; and the refused account is never leased twice in one turn.
 */
const spentAccounts = (input: {
  readonly profiles: string
  readonly spent: Ref.Ref<boolean>
  readonly resetAfter: number
  readonly strictChecks: Ref.Ref<number>
}) =>
  definePlugin({
    id: 'fixture-spent-accounts',
    version: '1.0.0',
    operations: [agentExternalAccount, agentExternalAccountFailed],
    setup: Effect.succeed([
      contribute(agentExternalAccount).impl({
        name: 'spent',
        run: request =>
          Effect.gen(function* () {
            const lease = (account: string): ExternalAccountLease => ({ account, environment: { CLAUDE_CONFIG_DIR: `${input.profiles}/${account}` } })
            if (request.requiredAccount !== undefined) return lease(request.requiredAccount)
            if (request.strictQuota === true) {
              const checks = yield* Ref.updateAndGet(input.strictChecks, count => count + 1)
              if (checks > 1) return lease('ok')
              const resetAt = (yield* Clock.currentTimeMillis) + input.resetAfter
              return yield* new ExternalAccountUnavailable({
                agent: request.agent,
                message: `every ${request.agent} account is spent until ${new Date(resetAt).toISOString()}`,
                hint: 'Wait for that reset, or add another account with accounts.add.',
                resetAt,
              })
            }
            if (!(yield* Ref.get(input.spent))) return lease('ok')
            if (request.exclude.includes('exhausted'))
              return yield* new ExternalAccountUnavailable({ agent: request.agent, message: 'every account refused: exhausted', hint: 'Add another account.' })

            return lease('exhausted')
          }),
      }),
      contribute(agentExternalAccountFailed).impl({ name: 'refused', run: () => Effect.succeed({ retry: true }) }),
    ]),
  })

const post = (threadId: string, text: string) =>
  Effect.flatMap(Effect.service(Kernel), kernel => kernel.invoke(messagesSend, { thread: threadId, parts: [{ _tag: 'Text', text }] }))

const settled = (runId: string) =>
  Effect.flatMap(Effect.service(Kernel), kernel =>
    kernel.stream(runsWatch, { runId }).pipe(
      Stream.filter(event => event.event._tag === 'Lifecycle' && RunStates.isTerminal(event.event.state)),
      Stream.runHead,
      Effect.andThen(kernel.invoke(runsGet, { runId })),
    ),
  )

/** The follow-up a quota failure starts, once its run row exists: its id derives from the failed run. */
const followUpOf = (failedRunId: string) =>
  Effect.flatMap(Effect.service(Kernel), kernel =>
    kernel.invoke(runsGet, { runId: `quota-resume-1-${failedRunId}` }).pipe(Effect.retry({ schedule: Schedule.spaced('50 millis'), times: 200 })),
  )

const boot = (
  options: { readonly quotaResume: boolean; readonly resetAfter: number },
  use: (fixture: { readonly threadId: string; readonly spent: Ref.Ref<boolean>; readonly profiles: string }) => Effect.Effect<void, unknown, Kernel>,
) =>
  Effect.gen(function* () {
    const dirs = yield* scratch
    const profiles = `${dirs.home}/profiles`
    const spent = yield* Ref.make(true)
    const strictChecks = yield* Ref.make(0)
    yield* session(
      {
        ...dirs,
        mode: 'claude',
        runtimeOptions: { quotaResume: options.quotaResume },
        plugins: [spentAccounts({ profiles, spent, resetAfter: options.resetAfter, strictChecks })],
      },
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const thread = yield* kernel.invoke(threadsCreate, { title: 'quota resume' })
        yield* use({ threadId: thread.id, spent, profiles })
      }),
    )
  })

describe.concurrent('a turn every account refused for quota resumes after the reset when opted in', () => {
  live('starts one strict follow-up that waits for the reset, then answers the same message once', () =>
    boot({ quotaResume: true, resetAfter: 1_000 }, fixture =>
      Effect.gen(function* () {
        const kernel = yield* Kernel
        yield* post(fixture.threadId, 'first')
        const first = yield* kernel.invoke(agentRun, { threadId: fixture.threadId, agent: 'claude-code', wait: true })
        assert.strictEqual(first.state, 'failed')
        assert.include((yield* kernel.invoke(runsGet, { runId: first.runId })).reason ?? '', 'usage limit')

        const follow = yield* followUpOf(first.runId)
        assert.deepInclude(follow.input, { agent: 'claude-code', strictQuota: true })
        const done = yield* settled(follow.runId)
        assert.strictEqual(done.state, 'completed', done.reason ?? '')
        assert.strictEqual(done.activities.map(activity => activity.name).join(','), 'quota-check:1,quota-reset:1,quota-check:2,external,settle')
        const text = textOf(yield* messagesOf(fixture.threadId))
        assert.strictEqual(text.split('prompt:first').length - 1, 1, 'the refused attempt posted nothing; the follow-up answered once')
        assert.include(text, `profile:${fixture.profiles}/ok`)
        const turns = yield* kernel.invoke(runsList, { threadId: fixture.threadId, limit: 10 })
        assert.strictEqual(turns.length, 2, 'one failure starts one follow-up')
      }),
    ),
  )

  live('a message queued behind the waiting follow-up is held by nothing and goes out after the reset, by itself', () =>
    boot({ quotaResume: true, resetAfter: 3_000 }, fixture =>
      Effect.gen(function* () {
        const kernel = yield* Kernel
        yield* post(fixture.threadId, 'first')
        const first = yield* kernel.invoke(agentRun, { threadId: fixture.threadId, agent: 'claude-code', wait: true })
        const follow = yield* followUpOf(first.runId).pipe(
          Effect.filterOrFail(run => run.state === 'waiting'),
          Effect.retry({ schedule: Schedule.spaced('50 millis'), times: 200 }),
        )
        yield* kernel.invoke(agentQueueAdd, { threadId: fixture.threadId, text: 'second' })
        const waiting = yield* kernel.invoke(agentQueueList, { threadId: fixture.threadId })
        assert.deepStrictEqual(
          waiting.messages.map(message => message.state),
          ['queued'],
        )
        assert.isNull(waiting.held, 'the refill sends it, no person has to')

        yield* Ref.set(fixture.spent, false)
        assert.strictEqual((yield* settled(follow.runId)).state, 'completed', 'the queue did not cancel the follow-up')
        const text = yield* messagesOf(fixture.threadId).pipe(
          Effect.map(textOf),
          Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: found => found.includes('prompt:second') }),
          Effect.timeout('10 seconds'),
        )
        assert.isBelow(text.indexOf('prompt:first'), text.indexOf('prompt:second'), 'the refused message is answered first')
      }),
    ),
  )

  live('a new message cancels the waiting follow-up and runs a turn of its own', () =>
    boot({ quotaResume: true, resetAfter: 600_000 }, fixture =>
      Effect.gen(function* () {
        const kernel = yield* Kernel
        yield* post(fixture.threadId, 'first')
        const first = yield* kernel.invoke(agentRun, { threadId: fixture.threadId, agent: 'claude-code', wait: true })
        assert.strictEqual(first.state, 'failed')
        const follow = yield* followUpOf(first.runId).pipe(
          Effect.filterOrFail(run => run.state === 'waiting'),
          Effect.retry({ schedule: Schedule.spaced('50 millis'), times: 200 }),
        )
        assert.strictEqual(follow.pendingWait?.key, 'quota-reset:1')

        yield* Ref.set(fixture.spent, false)
        const next = yield* kernel.invoke(agentRun, {
          threadId: fixture.threadId,
          agent: 'claude-code',
          wait: true,
          message: { parts: [{ _tag: 'Text', text: 'second' }] },
        })
        assert.notStrictEqual(next.runId, follow.runId)
        assert.strictEqual(next.state, 'completed')
        assert.strictEqual((yield* kernel.invoke(runsGet, { runId: follow.runId })).state, 'cancelled')
        const text = textOf(yield* messagesOf(fixture.threadId))
        assert.include(text, 'prompt:first')
        assert.include(text, 'second')
      }),
    ),
  )

  live('fails the turn and starts nothing when the setting is off', () =>
    boot({ quotaResume: false, resetAfter: 1_000 }, fixture =>
      Effect.gen(function* () {
        const kernel = yield* Kernel
        yield* post(fixture.threadId, 'first')
        const first = yield* kernel.invoke(agentRun, { threadId: fixture.threadId, agent: 'claude-code', wait: true })
        assert.strictEqual(first.state, 'failed')
        yield* Ref.set(fixture.spent, false)
        const next = yield* kernel.invoke(agentRun, {
          threadId: fixture.threadId,
          agent: 'claude-code',
          wait: true,
          message: { parts: [{ _tag: 'Text', text: 'second' }] },
        })
        assert.strictEqual(next.state, 'completed')
        const turns = yield* kernel.invoke(runsList, { threadId: fixture.threadId, limit: 10 })
        assert.sameMembers(
          turns.map(run => run.runId),
          [first.runId, next.runId],
        )
      }),
    ),
  )
})
