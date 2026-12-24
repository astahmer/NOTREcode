import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { agentRun } from '@notrecode/agent-loop'
import {
  agentExternalAccount,
  agentExternalAccountFailed,
  type ExternalAccountLease,
  ExternalAccountUnavailable,
} from '@notrecode/agent-runtime-contracts/accounts'
import { contribute } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { runsCancel, runsGet } from '@notrecode/runs'
import { messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { threadsFacts } from '@notrecode/threads/facts'
import { Clock, Effect, Ref, Schedule, Schema, type Scope } from 'effect'
import { messagesOf, scratch, session, textOf } from './harness.ts'

/**
 * Issue #41: a thread whose every account is spent reads as blocked on quota, with its reset and the way out, and a switch
 * to another account or provider runs the turn now instead of leaving it parked until the reset.
 */
const timeout = 30_000

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>) =>
  it.live(name, () => Effect.scoped(Effect.provide(test(), NodeServices.layer)), timeout)

/** Ten minutes after a check: the follow-up stays parked for the whole case unless something replaces it. */
const resetAfter = 600_000

/**
 * A stand-in for `@notrecode/ai-accounts`: while `spent`, every lease names the `spend-limited` profile, whose CLI prints
 * Claude Code's synthetic spend-limit notice, and a strict check is spent until a reset; once the person switches
 * (`spent` false) every lease names `ok`.
 */
const accounts = (input: { readonly profiles: string; readonly spent: Ref.Ref<boolean>; readonly resets: Ref.Ref<ReadonlyArray<number>> }) =>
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
            const only = request.requiredAccount
            if (only !== undefined && only !== 'spend-limited') return lease(only)
            if (!(yield* Ref.get(input.spent))) return lease(only ?? 'ok')
            if (request.strictQuota === true || request.exclude.includes('spend-limited')) {
              const resetAt = (yield* Clock.currentTimeMillis) + resetAfter
              yield* Ref.update(input.resets, list => [...list, resetAt])
              return yield* new ExternalAccountUnavailable({
                agent: request.agent,
                message: `every ${request.agent} account is spent until ${new Date(resetAt).toISOString()}`,
                hint: 'Wait for that reset, or add another account with accounts.add.',
                resetAt,
              })
            }

            return lease('spend-limited')
          }),
      }),
      contribute(agentExternalAccountFailed).impl({ name: 'refused', run: () => Effect.succeed({ retry: true }) }),
    ]),
  })

const factsOf = (threadId: string) =>
  Effect.flatMap(Effect.service(Kernel), kernel => Effect.map(kernel.invoke(threadsFacts, { threads: [threadId] }), read => read.facts[0]))

/** The quota follow-up the failed turn starts, once it parks on its reset. */
const parkedFollowUp = (failedRunId: string) =>
  Effect.flatMap(Effect.service(Kernel), kernel =>
    kernel.invoke(runsGet, { runId: `quota-resume-1-${failedRunId}` }).pipe(
      Effect.filterOrFail(run => run.state === 'waiting'),
      Effect.retry({ schedule: Schedule.spaced('50 millis'), times: 200 }),
    ),
  )

const boot = (
  mode: 'claude' | 'both',
  use: (fixture: { readonly threadId: string; readonly spent: Ref.Ref<boolean>; readonly profiles: string }) => Effect.Effect<void, unknown, Kernel>,
) =>
  Effect.gen(function* () {
    const dirs = yield* scratch
    const profiles = `${dirs.home}/profiles`
    const spent = yield* Ref.make(true)
    const resets = yield* Ref.make<ReadonlyArray<number>>([])
    yield* session(
      { ...dirs, mode, runtimeOptions: { quotaResume: true }, plugins: [accounts({ profiles, spent, resets })] },
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const thread = yield* kernel.invoke(threadsCreate, { title: 'quota blocked' })
        yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'first' }] })
        yield* use({ threadId: thread.id, spent, profiles })
      }),
    )
  })

/** A turn whose route names the spent account: nothing starts, it waits for that account's reset. */
const parkedOnItsRoute = (threadId: string) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    const route = { model: 'claude-code/haiku', account: 'spend-limited', effort: null }
    const turn = yield* kernel.invoke(agentRun, { threadId, agent: 'claude-code', route, wait: true })
    assert.strictEqual(turn.state, 'waiting')

    return yield* kernel.invoke(runsGet, { runId: turn.runId })
  })

const say = (threadId: string, text: string) =>
  Effect.flatMap(Effect.service(Kernel), kernel => kernel.invoke(messagesSend, { thread: threadId, parts: [{ _tag: 'Text', text }] }))

/** The turn every account refuses, its parked follow-up, and the thread's facts while it waits. */
const spendIt = (threadId: string) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    const first = yield* kernel.invoke(agentRun, { threadId, agent: 'claude-code', wait: true })
    assert.strictEqual(first.state, 'failed')
    const follow = yield* parkedFollowUp(first.runId)

    return { first: yield* kernel.invoke(runsGet, { runId: first.runId }), follow }
  })

describe.concurrent('a thread every account refused for quota', () => {
  live('reads as blocked on quota with its reset, and its failure names the way out', () =>
    boot('claude', fixture =>
      Effect.gen(function* () {
        const { first, follow } = yield* spendIt(fixture.threadId)
        const reason = first.reason ?? ''
        // The way out is quota's, never the sign-in check a crashed CLI gets.
        assert.notInclude(reason, 'is authenticated')
        assert.include(reason, 'accounts.useForThread')
        assert.include(reason, `"threadId":"${fixture.threadId}"`)
        assert.include(reason, '"retry":true')

        // The thread view, the TUI status line and the CLI draw the parked turn's explained wait.
        assert.strictEqual(follow.pendingWait?.reason?.label, 'Quota spent')
        assert.include(follow.pendingWait?.reason?.hint ?? '', '"retry":true')

        const facts = yield* factsOf(fixture.threadId)
        assert.strictEqual(facts?.state, 'waiting')
        assert.strictEqual(facts?.waitingOn, 'quota')
        assert.strictEqual(facts?.activity, 'Quota spent')
        assert.strictEqual(facts?.resumesAt, follow.pendingWait?.until)
      }),
    ),
  )

  live('a switch to another account runs the turn now on a retry, never leaving it parked', () =>
    boot('claude', fixture =>
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const { follow } = yield* spendIt(fixture.threadId)
        // The person switches account (accounts.useForThread), then asks the turn to run again.
        yield* Ref.set(fixture.spent, false)
        const again = yield* kernel.invoke(agentRun, { threadId: fixture.threadId, agent: 'claude-code', retry: true, wait: true })
        assert.notStrictEqual(again.runId, follow.runId, 'a retry never joins the parked follow-up')
        assert.strictEqual(again.state, 'completed')
        assert.strictEqual((yield* kernel.invoke(runsGet, { runId: follow.runId })).state, 'cancelled')
        const text = textOf(yield* messagesOf(fixture.threadId))
        assert.strictEqual(text.split('prompt:first').length - 1, 1)
        assert.include(text, `profile:${fixture.profiles}/ok`)

        const facts = yield* factsOf(fixture.threadId)
        assert.strictEqual(facts?.waitingOn, '')
        assert.strictEqual(facts?.resumesAt, null)
      }),
    ),
  )

  live('a switch to another provider cancels the parked follow-up, so the reset never answers twice', () =>
    boot('both', fixture =>
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const { follow } = yield* spendIt(fixture.threadId)
        yield* Ref.set(fixture.spent, false)
        const codex = yield* kernel.invoke(agentRun, { threadId: fixture.threadId, agent: 'codex', retry: true, wait: true })
        assert.strictEqual(codex.state, 'completed', (yield* kernel.invoke(runsGet, { runId: codex.runId })).reason ?? '')
        assert.strictEqual((yield* kernel.invoke(runsGet, { runId: follow.runId })).state, 'cancelled')
      }),
    ),
  )

  live('a turn that may run only as a spent account says so, and the command it names runs it now on another one', () =>
    boot('claude', fixture =>
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const parked = yield* parkedOnItsRoute(fixture.threadId)
        const reason = parked.pendingWait?.reason
        assert.include(reason?.detail ?? '', `The account spend-limited is spent, and this turn may run only as spend-limited`)
        // The command as a person copies it, with the account they picked.
        const command = /agent\.run '(?<input>\{.*?\})'`/u.exec(reason?.hint ?? '')?.groups?.input ?? ''
        const input = yield* Schema.decodeEffect(Schema.fromJsonString(agentRun.input))(command.replace('<account>', 'ok'))
        const again = yield* kernel.invoke(agentRun, input)
        assert.strictEqual(again.state, 'completed')
        assert.strictEqual((yield* kernel.invoke(runsGet, { runId: parked.runId })).state, 'cancelled')
        const text = textOf(yield* messagesOf(fixture.threadId))
        assert.strictEqual(text.split('prompt:first').length - 1, 1)
        assert.include(text, `profile:${fixture.profiles}/ok`)
      }),
    ),
  )

  live('a turn that may run only as a spent account runs on a retry once that account has room, before the reset', () =>
    boot('claude', fixture =>
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const parked = yield* parkedOnItsRoute(fixture.threadId)
        yield* Ref.set(fixture.spent, false)
        const again = yield* kernel.invoke(agentRun, { threadId: fixture.threadId, agent: 'claude-code', retry: true, wait: true })
        assert.notStrictEqual(again.runId, parked.runId)
        assert.strictEqual(again.state, 'completed')
      }),
    ),
  )

  live('a message whose waiting turn was ended reaches the next turn, before the newer one', () =>
    boot('claude', fixture =>
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const parked = yield* parkedOnItsRoute(fixture.threadId)
        yield* kernel.invoke(runsCancel, { runId: parked.runId, reason: 'ended by hand' })
        yield* say(fixture.threadId, 'second')
        yield* Ref.set(fixture.spent, false)
        const next = yield* kernel.invoke(agentRun, { threadId: fixture.threadId, agent: 'claude-code', wait: true })
        assert.strictEqual(next.state, 'completed')
        assert.match(textOf(yield* messagesOf(fixture.threadId)), /prompt:[^]*first[^]*second/u)
      }),
    ),
  )

  live('a message a spent account refused, and whose follow-up was ended, reaches the next turn too', () =>
    boot('claude', fixture =>
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const { follow } = yield* spendIt(fixture.threadId)
        yield* kernel.invoke(runsCancel, { runId: follow.runId, reason: 'ended by hand' })
        yield* say(fixture.threadId, 'second')
        yield* Ref.set(fixture.spent, false)
        const next = yield* kernel.invoke(agentRun, { threadId: fixture.threadId, agent: 'claude-code', wait: true })
        assert.strictEqual(next.state, 'completed')
        assert.match(textOf(yield* messagesOf(fixture.threadId)), /prompt:[^]*first[^]*second/u)
      }),
    ),
  )
})
