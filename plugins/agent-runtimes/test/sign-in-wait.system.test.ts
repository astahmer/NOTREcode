import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { agentRun } from '@notrecode/agent-loop'
import { agentExternalAccount, ExternalAccountUnavailable } from '@notrecode/agent-runtime-contracts/accounts'
import { contribute } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { runsGet, runsWatch } from '@notrecode/runs'
import { RunStates } from '@notrecode/runs/contracts'
import { accountsSignedInEvent } from '@notrecode/runtime-contracts/accounts-sign-in'
import { messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { Effect, Ref, Stream, type Scope } from 'effect'
import { messagesOf, scratch, session, textOf } from './harness.ts'

const timeout = 25_000

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>) =>
  it.live(name, () => Effect.scoped(Effect.provide(test(), NodeServices.layer)), timeout)

/** A stand-in account seam: refuses while signed out with the accounts.signIn wording, leases once signed in. */
const signInAccounts = (input: { readonly profiles: string; readonly signedIn: Ref.Ref<boolean>; readonly asked: Ref.Ref<number> }) =>
  definePlugin({
    id: 'fixture-sign-in-accounts',
    version: '1.0.0',
    operations: [agentExternalAccount],
    setup: Effect.succeed([
      contribute(agentExternalAccount).impl({
        name: 'sign-in',
        run: request =>
          Effect.gen(function* () {
            yield* Ref.update(input.asked, count => count + 1)
            if (!(yield* Ref.get(input.signedIn)))
              return yield* new ExternalAccountUnavailable({
                agent: request.agent,
                message: `no ${request.agent} account can run the turn: claude-1 (signed out: run accounts.signIn)`,
                hint: 'Sign the skipped accounts in (accounts.signIn), then call agent.run again.',
              })

            return { account: 'claude-1', environment: { CLAUDE_CONFIG_DIR: `${input.profiles}/claude-1` } }
          }),
      }),
    ]),
  })

const settled = (runId: string) =>
  Effect.flatMap(Effect.service(Kernel), kernel =>
    kernel.stream(runsWatch, { runId }).pipe(
      Stream.filter(event => event.event._tag === 'Lifecycle' && RunStates.isTerminal(event.event.state)),
      Stream.runHead,
      Effect.andThen(kernel.invoke(runsGet, { runId })),
    ),
  )

const post = (threadId: string, text: string) =>
  Effect.flatMap(Effect.service(Kernel), kernel => kernel.invoke(messagesSend, { thread: threadId, parts: [{ _tag: 'Text', text }] }))

describe.concurrent('a turn with no usable account waits for sign-in when opted in', () => {
  live('parks as waiting for sign-in and resumes the same run once an account is signed in', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const signedIn = yield* Ref.make(false)
      const asked = yield* Ref.make(0)
      const profiles = `${dirs.home}/profiles`
      yield* session(
        {
          ...dirs,
          mode: 'claude',
          runtimeOptions: { waitForSignIn: true },
          plugins: [signInAccounts({ profiles, signedIn, asked })],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'sign-in wait' })
          yield* post(thread.id, 'wait for me')
          const started = yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'claude-code', wait: true })
          assert.strictEqual(started.state, 'waiting', (yield* kernel.invoke(runsGet, { runId: started.runId })).reason ?? '')
          const parked = yield* kernel.invoke(runsGet, { runId: started.runId })
          assert.strictEqual(parked.pendingWait?.kind, 'event')
          assert.strictEqual(parked.pendingWait?.event, accountsSignedInEvent)
          assert.strictEqual(parked.pendingWait?.reason?.label, 'Waiting for sign-in')
          assert.notInclude(textOf(yield* messagesOf(thread.id)), 'prompt:wait for me', 'no CLI process ran while signed out')
          assert.strictEqual(yield* Ref.get(asked), 1)

          yield* Ref.set(signedIn, true)
          const delivered = yield* kernel.invokeEncoded('runs.signal', { event: accountsSignedInEvent })
          assert.include(JSON.stringify(delivered), started.runId)
          const done = yield* settled(started.runId)
          assert.strictEqual(done.state, 'completed', done.reason ?? '')
          assert.strictEqual(done.runId, started.runId, 'the wait resumes the same run')
          const text = textOf(yield* messagesOf(thread.id))
          assert.strictEqual(text.split('prompt:wait for me').length - 1, 1)
          assert.include(text, `profile:${profiles}/claude-1`)
          assert.strictEqual(yield* Ref.get(asked), 2, 'the lease is asked again after sign-in')
        }),
      )
    }),
  )

  live('fails the turn when the setting is off', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const signedIn = yield* Ref.make(false)
      const asked = yield* Ref.make(0)
      const profiles = `${dirs.home}/profiles`
      yield* session(
        { ...dirs, mode: 'claude', plugins: [signInAccounts({ profiles, signedIn, asked })] },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'sign-in off' })
          yield* post(thread.id, 'no wait')
          const started = yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'claude-code', wait: true })
          assert.strictEqual(started.state, 'failed')
          const run = yield* kernel.invoke(runsGet, { runId: started.runId })
          assert.include(run.reason ?? '', 'accounts.signIn')
          assert.isNull(run.pendingWait)
        }),
      )
    }),
  )
})
