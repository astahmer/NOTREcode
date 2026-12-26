import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { agent, human } from '@notrecode/kernel-test/invocation'
import { contribute, Verdict } from '@notrecode/kernel/contribution'
import { CurrentInvocation, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { runsApprove, runsGet, runsReject } from '@notrecode/runs'
import { messagesList, messagesSend, threadsCreate, threadsLink } from '@notrecode/threads/contracts'
import { Effect, Schema, type Scope } from 'effect'
import { agentRun } from '../src/index.ts'
import { scratch, session } from './harness.ts'

/**
 * A change an agent may only ask for (`Verdict.ask` with a `ProposedChange`): a person's yes makes that one change, a
 * changed target needs another yes, and a no holds for the agent and the agents it started until the person writes.
 */

const dialSet = defineOperation({
  id: 'dial.set',
  kind: 'mutation',
  description: 'Sets the dial.',
  input: Schema.Struct({ to: Schema.Int }),
  output: Schema.Struct({ at: Schema.Int }),
})

/** A setting only a person changes; an agent asks. `at` is what holds, and a test moves it behind the card's back. */
const dialPlugin = (dial: { at: number }) =>
  definePlugin({
    id: 'dial',
    version: '1.0.0',
    operations: [dialSet],
    setup: Effect.succeed([
      contribute(dialSet).admit({
        name: 'agents-ask',
        guard: ({ to }) =>
          Effect.map(CurrentInvocation, ({ participant }) =>
            participant.kind === 'human'
              ? Verdict.allow
              : Verdict.ask('a person sets the dial', {
                  title: `Turn the dial to ${to}`,
                  target: 'dial',
                  stamp: `${dial.at}>${to}`,
                  rows: [{ label: 'Dial', now: String(dial.at), after: String(to) }],
                  notes: ['It is a test dial.'],
                }),
          ),
      }),
      contribute(dialSet).impl({
        name: 'turn',
        run: ({ to }) =>
          Effect.sync(() => {
            dial.at = to
            return { at: to }
          }),
      }),
    ]),
  })

const live = <A, E>(name: string, test: () => Effect.Effect<A, E, NodeServices.NodeServices | Scope.Scope>) =>
  it.live(name, () => Effect.scoped(Effect.provide(test(), NodeServices.layer)))

/** One session whose agent turns the dial as `calls` say, each in a step of its own, then ends its turn. */
const turning = <A, E>(options: { readonly dial: { at: number }; readonly turns: ReadonlyArray<ReadonlyArray<number>> }, use: Effect.Effect<A, E, Kernel>) =>
  Effect.gen(function* () {
    const dirs = yield* scratch
    return yield* session(
      {
        home: dirs.home,
        workspace: dirs.workspace,
        // The widest standing right there is: a change is asked for all the same.
        approvals: { defaultMode: 'full-access' },
        agentLoop: { agents: [{ id: 'turner', model: 'scripted/default', tools: ['dial.set'] }] },
        plugins: [dialPlugin(options.dial)],
        turns: options.turns.flatMap(calls => [...calls.map(to => ({ toolCalls: [{ name: 'dial_set', params: { to } }] })), { text: ['done'] }]),
      },
      use,
    )
  })

const say = (threadId: string, text: string) =>
  Effect.flatMap(Kernel, kernel => kernel.invoke(messagesSend, { thread: threadId, parts: [{ _tag: 'Text', text }] }))

const startThread = Effect.gen(function* () {
  const thread = yield* (yield* Kernel).invoke(threadsCreate, { title: 'dial' })
  yield* say(thread.id, 'turn the dial')

  return thread.id
})

const run = (threadId: string) => Effect.flatMap(Kernel, kernel => kernel.invoke(agentRun, { threadId, agent: 'turner', wait: true }))

const waiting = Effect.fn('waiting change')(function* (runId: string) {
  const detail = yield* (yield* Kernel).invoke(runsGet, { runId })
  assert.strictEqual(detail.state, 'waitingApproval')
  assert.isNotNull(detail.pendingApproval)

  return { runId, approval: detail.pendingApproval?.key ?? '', reason: detail.pendingApproval?.reason ?? '', request: detail.pendingApproval?.request }
})

const transcript = (threadId: string) =>
  Effect.map(
    Effect.flatMap(Kernel, kernel => kernel.invoke(messagesList, { thread: threadId })),
    ({ messages }) => JSON.stringify(messages),
  )

describe('a change an agent asks for', () => {
  live('is shown with what holds now and after, and a yes makes it once: the next change asks again, whatever the yes said to remember', () =>
    Effect.gen(function* () {
      const dial = { at: 1 }
      yield* turning(
        { dial, turns: [[5, 7]] },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const { runId } = yield* run(yield* startThread)
          const first = yield* waiting(runId)
          assert.deepInclude(first.request ?? {}, { tool: 'dial.set', once: true })
          assert.deepStrictEqual(first.request?.change?.rows, [{ label: 'Dial', now: '1', after: '5' }])
          assert.deepStrictEqual(first.reason.split('\n'), [
            'turner asks: Turn the dial to 5',
            'Dial: 1 → 5',
            'It is a test dial.',
            'A yes makes this one change and allows nothing else.',
          ])
          assert.strictEqual(dial.at, 1, 'nothing changes before the answer')

          yield* kernel.invoke(runsApprove, { runId, approval: first.approval, remember: 'thread' })
          assert.strictEqual(dial.at, 5)
          const second = yield* waiting(runId)
          assert.deepStrictEqual(second.request?.change?.rows, [{ label: 'Dial', now: '5', after: '7' }])
          yield* kernel.invoke(runsApprove, { runId, approval: second.approval })
          assert.strictEqual(dial.at, 7)
          assert.strictEqual((yield* kernel.invoke(runsGet, { runId })).state, 'completed')
        }),
      )
    }),
  )

  live('is not made by a yes to what the card showed once the target moved: the new state is asked for on a card of its own', () =>
    Effect.gen(function* () {
      const dial = { at: 1 }
      yield* turning(
        { dial, turns: [[5]] },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const { runId } = yield* run(yield* startThread)
          const first = yield* waiting(runId)
          dial.at = 3
          yield* kernel.invoke(runsApprove, { runId, approval: first.approval })
          assert.strictEqual(dial.at, 3, 'the yes was for a change from 1')
          const second = yield* waiting(runId)
          assert.deepStrictEqual(second.request?.change?.rows, [{ label: 'Dial', now: '3', after: '5' }])
          yield* kernel.invoke(runsApprove, { runId, approval: second.approval })
          assert.strictEqual(dial.at, 5)
        }),
      )
    }),
  )

  live('cannot be answered by an agent, nor by a program or an automation that acts for a person', () =>
    Effect.gen(function* () {
      const dial = { at: 1 }
      yield* turning(
        { dial, turns: [[5]] },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const { runId } = yield* run(yield* startThread)
          const { approval } = yield* waiting(runId)
          for (const kind of ['agent', 'mcp', 'automation', 'service'] as const) {
            const { participant, ...call } = agent('turner', { onBehalfOf: human('local').participant })
            const refused = yield* kernel
              .invoke(runsApprove, { runId, approval })
              .pipe(withInvocation({ ...call, participant: { ...participant, kind } }), Effect.flip)
            assert.strictEqual(refused._tag, 'OperationDenied', kind)
            yield* waiting(runId)
          }
          assert.strictEqual(dial.at, 1)
        }),
      )
    }),
  )

  live('stays refused after a no, for the agent and the agents under it, until the person writes again', () =>
    Effect.gen(function* () {
      const dial = { at: 1 }
      yield* turning(
        { dial, turns: [[5, 7], [8], [9]] },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* startThread
          const { runId } = yield* run(threadId)
          const { approval } = yield* waiting(runId)
          // The second call wants another value of the same thing: the no was for the thing.
          yield* kernel.invoke(runsReject, { runId, approval, reason: 'leave it' })
          assert.strictEqual((yield* kernel.invoke(runsGet, { runId })).state, 'completed', 'no second card')
          const told = yield* transcript(threadId)
          assert.include(told, 'leave it')
          assert.include(told, 'already said no to this change')

          const child = yield* kernel.invoke(threadsCreate, { title: 'helper' })
          yield* kernel.invoke(threadsLink, { threadId: child.id, parentId: threadId, kind: 'delegation' })
          yield* kernel.invoke(messagesSend, { thread: child.id, parts: [{ _tag: 'Text', text: 'turn it for me' }] }).pipe(withInvocation(agent('turner')))
          assert.strictEqual((yield* run(child.id)).state, 'completed', 'a helper cannot ask in its place')
          assert.strictEqual(dial.at, 1)

          yield* say(threadId, 'you may ask me again')
          const again = yield* waiting((yield* run(threadId)).runId)
          yield* kernel.invoke(runsApprove, { runId: again.runId, approval: again.approval })
          assert.strictEqual(dial.at, 9)
        }),
      )
    }),
  )
})
