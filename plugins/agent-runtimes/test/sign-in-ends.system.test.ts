import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { agentRun } from '@notrecode/agent-loop'
import { agentQueueAdd, agentQueueSend } from '@notrecode/agent-loop/queue'
import {
  agentExternalAccount,
  agentExternalAccountFailed,
  agentExternalSessionCarry,
  type ExternalAccountLease,
  ExternalAccountUnavailable,
} from '@notrecode/agent-runtime-contracts/accounts'
import { contribute } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { runsGet, runsList, runsWatch } from '@notrecode/runs'
import { RunStates } from '@notrecode/runs/contracts'
import { accountsSignedInEvent } from '@notrecode/runtime-contracts/accounts-sign-in'
import { messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { Clock, Effect, Ref, Schedule, type Scope, Stream } from 'effect'
import { messagesOf, scratch, session, textOf } from './harness.ts'

/** Two fake CLI starts and one SQLite boot per test. */
const timeout = 25_000

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>) =>
  it.live(name, () => Effect.scoped(Effect.provide(test(), NodeServices.layer)), timeout)

type Other = 'room' | 'spent' | 'signed out'

interface Accounts {
  readonly profiles: string
  /** Whether the first account is recorded as signed out: from the start, or once its CLI said so. */
  readonly recorded: Ref.Ref<boolean>
  /** What the second account, `ok`, can do. */
  readonly other: Ref.Ref<Other>
  readonly reported: Ref.Ref<ReadonlyArray<string>>
}

/**
 * A stand-in for `@notrecode/ai-accounts`: the first account's CLI says that its sign-in ended, which the account plugin
 * learns only from the reported refusal; the second one has room, is spent for ten more minutes, or is signed out too.
 */
const endingAccounts = (accounts: Accounts) =>
  definePlugin({
    id: 'fixture-ending-accounts',
    version: '1.0.0',
    operations: [agentExternalAccount, agentExternalAccountFailed, agentExternalSessionCarry],
    setup: Effect.succeed([
      contribute(agentExternalAccount).impl({
        name: 'accounts',
        run: request =>
          Effect.gen(function* () {
            const lease = (account: string): ExternalAccountLease => ({ account, environment: { CLAUDE_CONFIG_DIR: `${accounts.profiles}/${account}` } })
            if (request.requiredAccount !== undefined) return lease(request.requiredAccount)
            const recorded = yield* Ref.get(accounts.recorded)
            const other = yield* Ref.get(accounts.other)
            if (!recorded && !request.exclude.includes('signed-out')) return lease('signed-out')
            if (other === 'room' && !request.exclude.includes('ok')) return lease('ok')
            const resetAt = (yield* Clock.currentTimeMillis) + 600_000

            return yield* new ExternalAccountUnavailable({
              agent: request.agent,
              message: `no claude account can run ${request.agent}: signed-out (signed out: run accounts.signIn), ok (${other === 'spent' ? 'quota exhausted' : 'signed out: run accounts.signIn'})`,
              hint: 'Sign the skipped accounts in (accounts.signIn), then call agent.run again.',
              ...(other === 'spent' && request.strictQuota === true ? { resetAt } : {}),
            })
          }),
      }),
      contribute(agentExternalAccountFailed).impl({
        name: 'refused',
        run: request =>
          Effect.gen(function* () {
            yield* Ref.update(accounts.reported, reported => [...reported, `${request.account}:${request.reason}`])
            yield* Ref.set(accounts.recorded, true)

            return { retry: true }
          }),
      }),
      contribute(agentExternalSessionCarry).impl({ name: 'carry', run: () => Effect.succeed({ carried: true, detail: 'copied' }) }),
    ]),
  })

const boot = (
  options: { readonly other: Other; readonly recorded?: boolean; readonly quotaResume?: boolean },
  use: (fixture: Accounts & { readonly threadId: string }) => Effect.Effect<void, unknown, Kernel>,
) =>
  Effect.gen(function* () {
    const dirs = yield* scratch
    const accounts: Accounts = {
      profiles: `${dirs.home}/profiles`,
      recorded: yield* Ref.make(options.recorded ?? false),
      other: yield* Ref.make(options.other),
      reported: yield* Ref.make<ReadonlyArray<string>>([]),
    }
    yield* session(
      { ...dirs, mode: 'claude', runtimeOptions: { quotaResume: options.quotaResume ?? true }, plugins: [endingAccounts(accounts)] },
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const thread = yield* kernel.invoke(threadsCreate, { title: 'a sign-in ends' })
        yield* use({ ...accounts, threadId: thread.id })
      }),
    )
  })

/** The turn that meets the ended sign-in, once it failed: its run id and what it says. */
const endedTurn = (threadId: string, text: string) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    yield* kernel.invoke(messagesSend, { thread: threadId, parts: [{ _tag: 'Text', text }] })
    const started = yield* kernel.invoke(agentRun, { threadId, agent: 'claude-code', wait: true })
    const run = yield* kernel.invoke(runsGet, { runId: started.runId })
    assert.strictEqual(run.state, 'failed')

    return { runId: run.runId, reason: run.reason ?? '' }
  })

const settled = (runId: string) =>
  Effect.flatMap(Effect.service(Kernel), kernel =>
    kernel.stream(runsWatch, { runId }).pipe(
      Stream.filter(event => event.event._tag === 'Lifecycle' && RunStates.isTerminal(event.event.state)),
      Stream.runHead,
      Effect.andThen(kernel.invoke(runsGet, { runId })),
    ),
  )

const followUpId = (failedRunId: string) => `quota-resume-1-${failedRunId}`

/** The run once it waits under `key`. */
const waitingOn = (runId: string, key: string) =>
  Effect.flatMap(Effect.service(Kernel), kernel =>
    kernel.invoke(runsGet, { runId }).pipe(
      Effect.filterOrFail(run => run.state === 'waiting' && run.pendingWait?.key === key),
      Effect.retry({ schedule: Schedule.spaced('50 millis'), times: 200 }),
    ),
  )

const started = (runId: string) =>
  Effect.flatMap(Effect.service(Kernel), kernel => kernel.invoke(runsGet, { runId }).pipe(Effect.retry({ schedule: Schedule.spaced('50 millis'), times: 200 })))

const signal = Effect.flatMap(Effect.service(Kernel), kernel => kernel.invokeEncoded('runs.signal', { event: accountsSignedInEvent }))

// Lead 2026-12-25: when a sign-in ends in the night, its agents move to another account or wait and say why.
describe.concurrent('a turn whose account is signed out', () => {
  live('goes on by itself on the next account when the sign-in ended half way', () =>
    boot({ other: 'room' }, fixture =>
      Effect.gen(function* () {
        const ended = yield* endedTurn(fixture.threadId, 'answer-first')
        assert.deepStrictEqual(yield* Ref.get(fixture.reported), ['signed-out:auth'], 'the next agents skip the account')
        assert.include(ended.reason, 'The sign-in of signed-out ended. The work so far is kept. The turn goes on by itself')
        assert.include(ended.reason, 'notre accounts sign-in signed-out')

        yield* started(followUpId(ended.runId))
        const done = yield* settled(followUpId(ended.runId))
        assert.strictEqual(done.state, 'completed', done.reason ?? '')
        const text = textOf(yield* messagesOf(fixture.threadId))
        assert.include(text, 'half done')
        assert.include(text, `profile:${fixture.profiles}/ok`)
        const turns = yield* Effect.flatMap(Effect.service(Kernel), kernel => kernel.invoke(runsList, { threadId: fixture.threadId, limit: 10 }))
        assert.strictEqual(turns.length, 2, 'one follow-up')
      }),
    ),
  )

  live('waits for the reset when the other accounts are spent', () =>
    boot({ other: 'spent' }, fixture =>
      Effect.gen(function* () {
        const ended = yield* endedTurn(fixture.threadId, 'first')
        assert.include(ended.reason, 'goes on by itself')
        const parked = yield* waitingOn(followUpId(ended.runId), 'quota-reset:1')
        assert.isNotNull(parked.pendingWait?.until)
      }),
    ),
  )

  live('waits for a sign-in when every account is signed out, through any number of sign-ins that free none', () =>
    boot({ other: 'signed out' }, fixture =>
      Effect.gen(function* () {
        const ended = yield* endedTurn(fixture.threadId, 'answer-first')
        const followUp = followUpId(ended.runId)
        const parked = yield* waitingOn(followUp, 'sign-in:1')
        assert.strictEqual(parked.pendingWait?.reason?.label, 'Waiting for sign-in')
        assert.isNotNull(parked.pendingWait?.until, 'it also asks again by itself, for an account that has room again')
        // The sign-in of a Codex or Copilot account sends the same signal.
        for (const wait of Array.from({ length: 10 }, (_, index) => index + 2)) {
          yield* signal
          yield* waitingOn(followUp, `sign-in:${wait}`)
        }
        yield* Ref.set(fixture.other, 'room')
        yield* signal
        const done = yield* settled(followUp)
        assert.strictEqual(done.state, 'completed', done.reason ?? '')
        assert.include(textOf(yield* messagesOf(fixture.threadId)), `profile:${fixture.profiles}/ok`)
      }),
    ),
  )

  live('a new turn that finds every account signed out waits for a sign-in as well', () =>
    boot({ other: 'signed out', recorded: true }, fixture =>
      Effect.gen(function* () {
        const ended = yield* endedTurn(fixture.threadId, 'first')
        assert.include(ended.reason, 'goes on by itself')
        const followUp = followUpId(ended.runId)
        yield* waitingOn(followUp, 'sign-in:1')
        yield* Ref.set(fixture.other, 'room')
        yield* signal
        assert.strictEqual((yield* settled(followUp)).state, 'completed')
        assert.strictEqual(textOf(yield* messagesOf(fixture.threadId)).split('prompt:first').length - 1, 1, 'the message is answered once')
      }),
    ),
  )

  live('Send now on a message behind the turn that waits for a sign-in answers both in a turn of its own', () =>
    boot({ other: 'signed out', recorded: true }, fixture =>
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const ended = yield* endedTurn(fixture.threadId, 'first')
        const waiting = yield* waitingOn(followUpId(ended.runId), 'sign-in:1')
        const { queued } = yield* kernel.invoke(agentQueueAdd, { threadId: fixture.threadId, text: 'second' })
        yield* Ref.set(fixture.other, 'room')
        const { sent } = yield* kernel.invoke(agentQueueSend, { threadId: fixture.threadId, id: queued.id })
        assert.strictEqual((yield* settled(sent?.runId ?? '')).state, 'completed')
        assert.strictEqual((yield* kernel.invoke(runsGet, { runId: waiting.runId })).state, 'cancelled')
        assert.include(textOf(yield* messagesOf(fixture.threadId)), 'prompt:first')
      }),
    ),
  )

  live('fails and starts nothing when the setting is off, and the account is still recorded as signed out', () =>
    boot({ other: 'room', quotaResume: false }, fixture =>
      Effect.gen(function* () {
        const ended = yield* endedTurn(fixture.threadId, 'answer-first')
        assert.deepStrictEqual(yield* Ref.get(fixture.reported), ['signed-out:auth'])
        assert.include(ended.reason, 'notre accounts sign-in signed-out')
        assert.notInclude(ended.reason, 'goes on by itself')
        const turns = yield* Effect.flatMap(Effect.service(Kernel), kernel => kernel.invoke(runsList, { threadId: fixture.threadId, limit: 10 }))
        assert.strictEqual(turns.length, 1)
      }),
    ),
  )
})
