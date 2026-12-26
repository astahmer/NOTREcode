import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { agentRun } from '@notrecode/agent-loop'
import { agentExternalAccount, agentExternalAccountFailed, agentExternalRoom } from '@notrecode/agent-runtime-contracts/accounts'
import { contribute } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { runsGet, runsWatch } from '@notrecode/runs'
import { RunStates } from '@notrecode/runs/contracts'
import { messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { Clock, Effect, Ref, Schedule, type Scope, Stream } from 'effect'
import { messagesOf, scratch, session, textOf } from './harness.ts'

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>) =>
  it.live(name, () => Effect.scoped(Effect.provide(test(), NodeServices.layer)), 25_000)

const minute = 60_000

interface Spent {
  /** What the account plugin knows: null for no known reset. */
  readonly resetAt: number | null
  /** When the CLI itself answers again. */
  readonly refusesUntil: number
}

/** Two accounts: `own`, which has room until `spent` is set and refuses in its CLI while it lasts, and `other`, which always has room. */
const twoAccounts = (input: { readonly profiles: string; readonly spent: Ref.Ref<Spent | null> }) =>
  definePlugin({
    id: 'fixture-two-accounts',
    version: '1.0.0',
    operations: [agentExternalAccount, agentExternalAccountFailed, agentExternalRoom],
    setup: Effect.succeed([
      contribute(agentExternalAccount).impl({
        name: 'two',
        run: request =>
          Effect.gen(function* () {
            const spent = yield* Ref.get(input.spent)
            const refuses = spent !== null && (yield* Clock.currentTimeMillis) < spent.refusesUntil
            const passedOver = request.exclude.includes('own') || (request.strictQuota === true && refuses)
            const account = request.requiredAccount ?? (passedOver ? 'other' : 'own')

            return { account, environment: { CLAUDE_CONFIG_DIR: `${input.profiles}/${account}${account === 'own' && refuses ? '/exhausted' : ''}` } }
          }),
      }),
      contribute(agentExternalRoom).impl({
        name: 'room',
        run: request =>
          Effect.map(Ref.get(input.spent), spent => ({ waitsUntil: request.requiredAccount === 'own' ? (spent?.resetAt ?? null) : null, proven: false })),
      }),
      contribute(agentExternalAccountFailed).impl({ name: 'refused', run: () => Effect.succeed({ retry: true }) }),
    ]),
  })

/** A thread that worked on `own` is refused by it on its next message; answers how that message ended and what the thread says. */
const refusedOn = (text: string, resets: (now: number) => Spent) =>
  Effect.gen(function* () {
    const dirs = yield* scratch
    const profiles = `${dirs.home}/profiles`
    const spent = yield* Ref.make<Spent | null>(null)
    return yield* session(
      { ...dirs, mode: 'claude', runtimeOptions: { quotaResume: true }, plugins: [twoAccounts({ profiles, spent })] },
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const thread = yield* kernel.invoke(threadsCreate, { title: 'near reset' })
        const send = (message: string) =>
          kernel
            .invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: message }] })
            .pipe(Effect.andThen(kernel.invoke(agentRun, { threadId: thread.id, agent: 'claude-code', wait: true })))
        assert.strictEqual((yield* send('first')).state, 'completed')
        yield* Ref.set(spent, resets(yield* Clock.currentTimeMillis))
        const refused = yield* send(text)
        // Refused before any output with nothing to wait for, the turn goes on elsewhere by itself.
        if (refused.state === 'completed') return { steps: null, text: textOf(yield* messagesOf(thread.id)), profiles }
        const runId = `quota-resume-1-${refused.runId}`
        yield* kernel.invoke(runsGet, { runId }).pipe(Effect.retry({ schedule: Schedule.spaced('50 millis'), times: 200 }))
        yield* kernel.stream(runsWatch, { runId }).pipe(
          Stream.filter(event => event.event._tag === 'Lifecycle' && RunStates.isTerminal(event.event.state)),
          Stream.runHead,
        )
        const followUp = yield* kernel.invoke(runsGet, { runId })
        assert.strictEqual(followUp.state, 'completed', followUp.reason ?? '')

        return { steps: followUp.activities.map(activity => activity.name).join(','), text: textOf(yield* messagesOf(thread.id)), profiles }
      }),
    )
  })

const soon = (now: number): Spent => ({ resetAt: now + 3_000, refusesUntil: now + 3_000 })

describe.concurrent('a turn whose own account is spent while another has room', () => {
  for (const [when, message] of [
    ['before any output', 'second'],
    ['half way', 'second answer-first'],
  ] as const)
    live(`refused ${when}, waits for a reset minutes away and goes on on its own account`, () =>
      Effect.gen(function* () {
        const ended = yield* refusedOn(message, soon)
        assert.strictEqual(ended.steps, 'quota-check:1,quota-reset:1,quota-check:2,external,settle')
        assert.notInclude(ended.text, `profile:${ended.profiles}/other`)
      }),
    )

  for (const [why, resetAt] of [
    ['is further away', (now: number) => now + 20 * minute],
    ['is not known', () => null],
    ['is already past', (now: number) => now - minute],
  ] as const)
    live(`goes on on the other account at once when the reset ${why}`, () =>
      Effect.gen(function* () {
        const spent = (now: number): Spent => ({ resetAt: resetAt(now), refusesUntil: now + 20 * minute })
        const silent = yield* refusedOn('second', spent)
        assert.isNull(silent.steps, 'the same turn goes on there')
        assert.include(silent.text, `profile:${silent.profiles}/other`)
        const ended = yield* refusedOn('second answer-first', spent)
        assert.strictEqual(ended.steps, 'quota-check:1,external,settle')
        assert.include(ended.text, `profile:${ended.profiles}/other`)
      }),
    )
})
