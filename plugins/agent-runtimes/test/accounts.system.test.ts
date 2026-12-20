import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { agentRun } from '@notrecode/agent-loop'
import { contribute } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { runsGet } from '@notrecode/runs'
import { type Message, messagesList, messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { Effect, Ref, type Scope } from 'effect'
import {
  agentExternalAccount,
  agentExternalAccountFailed,
  agentExternalSessionCarry,
  agentExternalRateLimits,
  ExternalAccountUnavailable,
  type ExternalRateLimitWindow,
} from '@notrecode/agent-runtime-contracts/accounts'
import { sessionMarkerKind } from '@notrecode/agent-runtime-contracts/ids'
import { scratch, session } from './harness.ts'

/** Two to three fake CLI starts per test, plus the real SQLite boot. */
const timeout = 12_000

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>) =>
  it.live(name, () => Effect.scoped(Effect.provide(test(), NodeServices.layer)), timeout)

interface Refused {
  readonly account: string
  readonly reason: string
}

interface Reported {
  readonly account: string
  readonly windows: ReadonlyArray<ExternalRateLimitWindow>
}

const rateLimitsRecorder = (reported: Ref.Ref<ReadonlyArray<Reported>>) =>
  contribute(agentExternalRateLimits).impl({
    name: 'reported',
    run: request =>
      Effect.as(
        Ref.update(reported, entries => [...entries, { account: request.account, windows: request.windows }]),
        {},
      ),
  })

interface Carried {
  readonly sessionId: string
  readonly from: string | null
  readonly to: string | null
}

const sessionCarrier = (carried: Ref.Ref<ReadonlyArray<Carried>>) =>
  contribute(agentExternalSessionCarry).impl({
    name: 'carry',
    run: request =>
      Effect.as(
        Ref.update(carried, entries => [...entries, { sessionId: request.sessionId, from: request.from, to: request.to }]),
        {
          carried: true,
          detail: 'copied',
        },
      ),
  })

/**
 * A stand-in for `@notrecode/ai-accounts` behind the seam this package defines: it leases the first account in
 * `preference` that is neither excluded nor refused, as a `CLAUDE_CONFIG_DIR`, and records refusals.
 */
const accountRouter = (input: {
  readonly profiles: string
  readonly preference: Ref.Ref<ReadonlyArray<string>>
  readonly refused: Ref.Ref<ReadonlyArray<Refused>>
  /** Set: also fills the rate-limit seam and records what each turn reported. */
  readonly reported?: Ref.Ref<ReadonlyArray<Reported>>
  /** Set: also fills the session-carry seam, records each carry and answers `carried: true`. */
  readonly carried?: Ref.Ref<ReadonlyArray<Carried>>
}) =>
  definePlugin({
    id: 'fixture-accounts',
    version: '1.0.0',
    operations: [
      agentExternalAccount,
      agentExternalAccountFailed,
      ...(input.reported === undefined ? [] : [agentExternalRateLimits]),
      ...(input.carried === undefined ? [] : [agentExternalSessionCarry]),
    ],
    setup: Effect.succeed([
      ...(input.reported === undefined ? [] : [rateLimitsRecorder(input.reported)]),
      ...(input.carried === undefined ? [] : [sessionCarrier(input.carried)]),
      contribute(agentExternalAccount).impl({
        name: 'lease',
        run: request =>
          Effect.gen(function* () {
            const refused = new Set((yield* Ref.get(input.refused)).map(entry => entry.account))
            const account = (yield* Ref.get(input.preference)).find(id => !request.exclude.includes(id) && !refused.has(id))
            if (account === undefined)
              return yield* new ExternalAccountUnavailable({
                agent: request.agent,
                message: `every account refused: ${[...refused].join(', ')}`,
                hint: 'Add another account.',
              })

            return { account, environment: { CLAUDE_CONFIG_DIR: `${input.profiles}/${account}`, ANTHROPIC_API_KEY: null } }
          }),
      }),
      contribute(agentExternalAccountFailed).impl({
        name: 'refused',
        run: request =>
          Effect.as(
            Ref.update(input.refused, entries => [...entries, { account: request.account, reason: request.reason }]),
            { retry: true },
          ),
      }),
    ]),
  })

const textOf = (messages: ReadonlyArray<Message>) =>
  messages.flatMap(message => message.parts.flatMap(part => (part._tag === 'Text' ? [part.text] : []))).join('\n')

const markers = (messages: ReadonlyArray<Message>) =>
  messages.flatMap(message => message.parts.flatMap(part => (part._tag === 'Extension' && part.kind === sessionMarkerKind ? [part.data] : [])))

const post = (threadId: string, text: string) =>
  Effect.flatMap(Effect.service(Kernel), kernel => kernel.invoke(messagesSend, { thread: threadId, parts: [{ _tag: 'Text', text }] }))

const messagesOf = (threadId: string) =>
  Effect.flatMap(Effect.service(Kernel), kernel => Effect.map(kernel.invoke(messagesList, { thread: threadId, limit: 500 }), page => page.messages))

describe.concurrent('external turns run as an account', () => {
  live('a spend-limit refusal moves the turn to another account instead of failing it', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const profiles = `${dirs.home}/profiles`
      const preference = yield* Ref.make<ReadonlyArray<string>>(['spend-limited', 'ok'])
      const refused = yield* Ref.make<ReadonlyArray<Refused>>([])
      yield* session(
        { ...dirs, mode: 'claude', plugins: [accountRouter({ profiles, preference, refused })] },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'spend limit' })
          yield* post(thread.id, 'first')
          const first = yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'claude-code', wait: true })
          assert.strictEqual(first.state, 'completed')
          assert.deepStrictEqual(yield* Ref.get(refused), [{ account: 'spend-limited', reason: 'quota' }])
          const run = yield* kernel.invoke(runsGet, { runId: first.runId })
          assert.deepInclude(run.output, { account: 'ok' })
        }),
      )
    }),
  )

  live('a quota refusal before any output moves the turn to the next account, in its own profile', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const profiles = `${dirs.home}/profiles`
      const preference = yield* Ref.make<ReadonlyArray<string>>(['exhausted', 'ok', 'spare'])
      const refused = yield* Ref.make<ReadonlyArray<Refused>>([])
      const reported = yield* Ref.make<ReadonlyArray<Reported>>([])
      yield* session(
        { ...dirs, mode: 'claude', plugins: [accountRouter({ profiles, preference, refused, reported })] },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'accounts' })
          yield* post(thread.id, 'first')
          const first = yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'claude-code', wait: true })
          assert.strictEqual(first.state, 'completed')
          assert.deepStrictEqual(yield* Ref.get(refused), [{ account: 'exhausted', reason: 'quota' }])
          // Each attempt's rate_limit_event reached the seam for the account that attempt ran as: no probe process.
          assert.deepStrictEqual(yield* Ref.get(reported), [
            { account: 'exhausted', windows: [{ id: 'five_hour', usedPercent: null, resetsAt: 1_764_000_000_000, status: 'rejected' }] },
            { account: 'ok', windows: [{ id: 'five_hour', usedPercent: 42, resetsAt: 1_792_833_000_000, status: 'allowed' }] },
          ])
          const run = yield* kernel.invoke(runsGet, { runId: first.runId })
          assert.deepInclude(run.output, { account: 'ok' })
          const afterFirst = yield* messagesOf(thread.id)
          assert.include(textOf(afterFirst), `prompt:first resume:none cwd:`)
          assert.include(textOf(afterFirst), `profile:${profiles}/ok`)
          assert.notInclude(textOf(afterFirst), 'usage limit', 'the refused attempt posted no content')
          assert.deepStrictEqual(markers(afterFirst).at(-1), { agent: 'claude-code', sessionId: 'sess-1', account: 'ok' })

          // Same account next turn: the session resumes. Another account, with no plugin to carry the session into its
          // profile: a fresh session, told what it continues before the pending message.
          yield* post(thread.id, 'second')
          yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'claude-code', wait: true })
          assert.include(textOf(yield* messagesOf(thread.id)), 'prompt:second resume:sess-1')
          yield* Ref.set(preference, ['spare'])
          yield* post(thread.id, 'third')
          yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'claude-code', wait: true })
          const text = textOf(yield* messagesOf(thread.id))
          assert.include(text, 'prompt:<conversation-context source="notrecode">')
          assert.include(text, 'the earlier session ran as ok and could not be carried to spare')
          assert.match(text, /## Latest messages to you\n\n\[seq \d+\] first\n\n\[seq \d+\] second\n\n## Your latest answers/u)
          assert.match(text, /## Your latest answers\n\n\[seq \d+\] prompt:first resume:none[^]*\[seq \d+\] prompt:second resume:sess-1/u)
          assert.include(text, '</conversation-context>\n\nthird resume:none')
          assert.include(text, `profile:${profiles}/spare`)
        }),
      )
    }),
  )

  // Owner 2026-12-11: a timeout moved a thread to another Claude account, whose profile lacked the session, and the agent
  // answered "resume" with no memory of the work.
  live('a turn moved to another account resumes the session the account plugin carried into its profile', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const profiles = `${dirs.home}/profiles`
      const preference = yield* Ref.make<ReadonlyArray<string>>(['ok'])
      const refused = yield* Ref.make<ReadonlyArray<Refused>>([])
      const carried = yield* Ref.make<ReadonlyArray<Carried>>([])
      yield* session(
        { ...dirs, mode: 'claude', plugins: [accountRouter({ profiles, preference, refused, carried })] },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'carry' })
          yield* post(thread.id, 'first')
          yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'claude-code', wait: true })
          yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'claude-code', wait: true, message: { parts: [{ _tag: 'Text', text: 'second' }] } })
          assert.deepStrictEqual(yield* Ref.get(carried), [], 'the same account resumes without a carry')
          yield* Ref.set(preference, ['spare'])
          yield* post(thread.id, 'third')
          yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'claude-code', wait: true })
          assert.deepStrictEqual(yield* Ref.get(carried), [{ sessionId: 'sess-1', from: 'ok', to: 'spare' }])
          const messages = yield* messagesOf(thread.id)
          assert.include(textOf(messages), 'prompt:third resume:sess-1')
          assert.include(textOf(messages), `profile:${profiles}/spare`)
          // The session is marked again under the account it now lives in, so the next turn on it needs no carry.
          assert.deepStrictEqual(markers(messages).at(-1), { agent: 'claude-code', sessionId: 'sess-1', account: 'spare' })
          yield* post(thread.id, 'fourth')
          yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'claude-code', wait: true })
          assert.lengthOf(yield* Ref.get(carried), 1)
          assert.include(textOf(yield* messagesOf(thread.id)), 'prompt:fourth resume:sess-1')
          // A fresh session a person asks for still recalls the thread, and says why it is new.
          yield* post(thread.id, 'fifth')
          yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'claude-code', wait: true, freshSession: true })
          const fresh = textOf(yield* messagesOf(thread.id))
          assert.include(fresh, 'new claude-code session: a fresh session was asked for')
          assert.include(fresh, '</conversation-context>\n\nfifth resume:none')
        }),
      )
    }),
  )

  live('a session the CLI cannot find runs the turn again in a fresh session, told what it continues', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const profiles = `${dirs.home}/profiles`
      const preference = yield* Ref.make<ReadonlyArray<string>>(['ok'])
      const refused = yield* Ref.make<ReadonlyArray<Refused>>([])
      const carried = yield* Ref.make<ReadonlyArray<Carried>>([])
      yield* session(
        { ...dirs, mode: 'claude', plugins: [accountRouter({ profiles, preference, refused, carried })] },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'lost' })
          yield* post(thread.id, 'first')
          yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'claude-code', wait: true })
          // The carry says it copied the session, but the new profile cannot load it.
          yield* Ref.set(preference, ['amnesiac'])
          yield* post(thread.id, 'second')
          const second = yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'claude-code', wait: true })
          assert.strictEqual(second.state, 'completed')
          const text = textOf(yield* messagesOf(thread.id))
          assert.include(text, 'prompt:<conversation-context source="notrecode">')
          assert.include(text, 'could not find the earlier session')
          assert.include(text, '</conversation-context>\n\nsecond resume:none')
        }),
      )
    }),
  )

  live('when every account is refused, the run fails with the router message and its way out', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const preference = yield* Ref.make<ReadonlyArray<string>>(['exhausted'])
      const refused = yield* Ref.make<ReadonlyArray<Refused>>([])
      yield* session(
        { ...dirs, mode: 'claude', plugins: [accountRouter({ profiles: `${dirs.home}/profiles`, preference, refused })] },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'accounts' })
          yield* post(thread.id, 'go')
          const started = yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'claude-code', wait: true })
          assert.strictEqual(started.state, 'failed')
          const run = yield* kernel.invoke(runsGet, { runId: started.runId })
          assert.match(run.reason ?? '', /every account refused: exhausted/)
          assert.match(run.reason ?? '', /Add another account/)
        }),
      )
    }),
  )
})
