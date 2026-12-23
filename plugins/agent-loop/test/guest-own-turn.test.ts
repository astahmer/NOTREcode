import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import type { ModelRequest } from '@notrecode/models/contracts'
import { runsGet, runsWatch } from '@notrecode/runs'
import { messagesList, messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { Deferred, Effect, Option, Schema, type Scope, Stream } from 'effect'
import { threadsShare } from '@notrecode/members/contracts'
import { agentRun, agentSteer, questionsAnswer, questionsAsk, questionsList } from '../src/index.ts'
import { agentQueueAdd, agentQueueList, agentQueueSend, agentQueueSendAll } from '../src/queue-contracts.ts'
import { TurnMessages } from '../src/turn-messages.ts'
import { fixtureTools, scratch, session } from './harness.ts'

/**
 * A guest's message during a turn someone with more rights started: it waits and starts the next turn as its writer
 * (owner 2026-12-26). The guests are invented; a turn is parked on `fixture.wait` while they write.
 */

const as = (id: string) => withInvocation({ participant: { id, kind: 'human' }, scope: {}, correlationId: `corr-${id}` })
const guest = as('guest:inv_t:1')

const words = 'from the guest'

const TurnUser = Schema.Struct({ user: Schema.Struct({ id: Schema.String }) })

interface Parked {
  readonly threadId: string
  readonly runId: string
  /** What waits on the thread: the words and who wrote them. */
  readonly waiting: Effect.Effect<ReadonlyArray<readonly [string, string | undefined]>, unknown, Kernel>
  /** Lets the parked turn go on and answers, once `turns` turns completed, who each one ran for. */
  readonly finish: (turns: number) => Effect.Effect<ReadonlyArray<string>, unknown, Kernel>
  /** Every prompt the model got, as text, in order. */
  readonly prompts: ReadonlyArray<string>
}

/** A thread shared with the guest to read, queue and steer, whose turn `starter` started and which waits in its first tool. */
const parked = (starter: 'owner' | 'guest', body: (turn: Parked) => Effect.Effect<void, unknown, Kernel>) =>
  Effect.gen(function* () {
    const dirs = yield* scratch
    const gates = { reached: yield* Deferred.make<void>(), release: yield* Deferred.make<void>() }
    const prompts: Array<string> = []
    const answer = (request: ModelRequest) => {
      prompts.push(JSON.stringify(request.messages))
      return { text: ['answered'] }
    }
    yield* session(
      {
        home: dirs.home,
        workspace: dirs.workspace,
        agentLoop: { agents: [{ id: 'default', model: 'scripted/default', tools: ['fixture.wait'] }] },
        plugins: [fixtureTools(gates)],
        turns: [{ toolCalls: [{ name: 'fixture_wait', params: {} }] }, answer, answer, answer],
      },
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const threadId = (yield* kernel.invoke(threadsCreate, { title: 'shared' })).id
        yield* kernel.invoke(threadsShare, { thread: threadId, with: 'guest:inv_t:*', rights: ['read', 'queue', 'steer'] })
        const start = Effect.gen(function* () {
          yield* kernel.invoke(messagesSend, { thread: threadId, parts: [{ _tag: 'Text', text: 'first' }] })
          return yield* kernel.invoke(agentRun, { threadId })
        })
        const { runId } = yield* starter === 'guest' ? start.pipe(guest) : start
        yield* Deferred.await(gates.reached)
        yield* body({
          threadId,
          runId,
          prompts,
          waiting: Effect.map(kernel.invoke(agentQueueList, { threadId }), listed =>
            listed.messages.map(message => [message.text, message.sender?.id] as const),
          ),
          finish: turns =>
            Effect.gen(function* () {
              yield* Deferred.succeed(gates.release, undefined)
              const ended = yield* kernel.stream(runsWatch, {}).pipe(
                Stream.filter(entry => entry.event._tag === 'Lifecycle' && entry.event.state === 'completed'),
                Stream.take(turns),
                Stream.runCollect,
              )

              return yield* Effect.forEach(ended, entry =>
                Effect.flatMap(kernel.invoke(runsGet, { runId: entry.runId }), run =>
                  Effect.map(Schema.decodeUnknownEffect(TurnUser)(run.input), input => input.user.id),
                ),
              )
            }),
        })
      }),
    )
  })

const live = (name: string, starter: 'owner' | 'guest', body: (turn: Parked) => Effect.Effect<void, unknown, Kernel>) =>
  it.live(
    name,
    () => {
      const test: Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope> = parked(starter, body)
      return Effect.scoped(Effect.provide(test, NodeServices.layer))
    },
    10_000,
  )

/** The guest's words wait under their name, the running turn never reads them, and the next turn runs for the guest. */
const startsItsOwn = (turn: Parked, queued = true) =>
  Effect.gen(function* () {
    if (queued) assert.deepStrictEqual(yield* turn.waiting, [[words, 'guest:inv_t:1']])
    const ranFor = yield* turn.finish(2)
    assert.notInclude(turn.prompts[0] ?? '', words, 'the running turn does not read it')
    assert.include(turn.prompts[1] ?? '', words, 'the next one does')
    assert.notStrictEqual(ranFor[0], 'guest:inv_t:1')
    assert.strictEqual(ranFor[1], 'guest:inv_t:1')
    assert.deepStrictEqual(yield* turn.waiting, [])
  })

describe("a guest's message during a turn of someone with more rights", () => {
  for (const mode of ['next-step', 'now'] as const)
    live(`steered (${mode}) waits in line and starts the next turn as the guest`, 'owner', turn =>
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const steered = yield* kernel.invoke(agentSteer, { runId: turn.runId, text: words, mode }).pipe(guest)
        assert.deepInclude(steered, { delivered: 'queued', queuedFor: 'next-turn' })
        yield* startsItsOwn(turn)
      }),
    )

  live('sent with agent.run waits in line and starts the next turn as the guest', 'owner', turn =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const ran = yield* kernel.invoke(agentRun, { threadId: turn.threadId, message: { parts: [{ _tag: 'Text', text: words }] } }).pipe(guest)
      assert.isFalse(ran.started)
      yield* startsItsOwn(turn)
    }),
  )

  live('queued for the running turn waits for the next one', 'owner', turn =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      yield* kernel.invoke(agentQueueAdd, { threadId: turn.threadId, text: words, steers: { runId: turn.runId, mode: 'next-step' } }).pipe(guest)
      yield* startsItsOwn(turn)
    }),
  )

  live('stays in line when the guest presses Send now or sends all', 'owner', turn =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const { queued } = yield* kernel.invoke(agentQueueAdd, { threadId: turn.threadId, text: words }).pipe(guest)
      const pressed = yield* Effect.flip(kernel.invoke(agentQueueSend, { threadId: turn.threadId, id: queued.id }).pipe(guest))
      assert.include(JSON.stringify(pressed), 'starts its own turn')
      const all = yield* kernel.invoke(agentQueueSendAll, { threadId: turn.threadId }).pipe(guest)
      assert.deepStrictEqual([all.sent, all.stopped?.id], [[], queued.id])
      yield* startsItsOwn(turn)
    }),
  )

  live('written into the thread is left for the next turn, which runs for the guest', 'owner', turn =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      yield* kernel.invoke(messagesSend, { thread: turn.threadId, parts: [{ _tag: 'Text', text: words }] }).pipe(guest)
      yield* startsItsOwn(turn, false)
    }),
  )

  live('sent with a press that posts it and starts a turn is left for the next one', 'owner', turn =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      yield* kernel.invoke(messagesSend, { thread: turn.threadId, parts: [{ _tag: 'Text', text: words }] }).pipe(guest)
      const ran = yield* kernel.invoke(agentRun, { threadId: turn.threadId }).pipe(guest)
      assert.isFalse(ran.started)
      yield* startsItsOwn(turn, false)
    }),
  )

  live('does not hold back what the owner writes after it', 'owner', turn =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      yield* kernel.invoke(messagesSend, { thread: turn.threadId, parts: [{ _tag: 'Text', text: words }] }).pipe(guest)
      const steered = yield* kernel.invoke(agentSteer, { runId: turn.runId, text: 'from the owner' })
      assert.strictEqual(steered.delivered, 'next-step')
      yield* startsItsOwn(turn, false)
      assert.include(turn.prompts[0] ?? '', 'from the owner')
    }),
  )
})

describe('an answer to a question a running turn asked', () => {
  it.live(
    'waits for someone who may do as much as the person the turn runs for',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const question = 'Which way?'
        yield* session(
          {
            home: dirs.home,
            workspace: dirs.workspace,
            agentLoop: { agents: [{ id: 'default', model: 'scripted/default', tools: [questionsAsk.id] }] },
            turns: [
              { toolCalls: [{ name: 'questions_ask', params: { questions: [{ question, options: [{ label: 'left' }, { label: 'right' }] }] } }] },
              { text: ['answered'] },
            ],
          },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const threadId = (yield* kernel.invoke(threadsCreate, { title: 'shared' })).id
            yield* kernel.invoke(threadsShare, { thread: threadId, with: 'guest:inv_t:*', rights: ['read', 'queue', 'steer'] })
            yield* kernel.invoke(agentRun, { threadId, message: { parts: [{ _tag: 'Text', text: 'first' }] } })
            const [asked] = yield* kernel.invoke(questionsList, { threadId }).pipe(Effect.repeat({ until: questions => questions.length > 0 }))
            const id = asked?.id ?? ''
            const refused = yield* Effect.flip(kernel.invoke(questionsAnswer, { id, selected: ['left'] }).pipe(guest))
            assert.include(JSON.stringify(refused), 'starts its own turn')
            assert.strictEqual((yield* kernel.invoke(questionsList, { threadId }))[0]?.status, 'open')
            const answered = yield* kernel.invoke(questionsAnswer, { id, selected: ['right'] })
            assert.deepStrictEqual(answered.answer?.selected, ['right'])
          }),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    10_000,
  )
})

describe('a message during a turn a guest started', () => {
  live('joins it when the owner writes it', 'guest', turn =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const steered = yield* kernel.invoke(agentSteer, { runId: turn.runId, text: 'from the owner' })
      assert.strictEqual(steered.delivered, 'next-step')
      assert.deepStrictEqual(yield* turn.finish(1), ['guest:inv_t:1'])
      assert.include(turn.prompts[0] ?? '', 'from the owner')
    }),
  )

  live('joins it when the same guest writes it', 'guest', turn =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const steered = yield* kernel.invoke(agentSteer, { runId: turn.runId, text: words }).pipe(guest)
      assert.strictEqual(steered.delivered, 'next-step')
      assert.deepStrictEqual(yield* turn.finish(1), ['guest:inv_t:1'])
      assert.include(turn.prompts[0] ?? '', words)
    }),
  )
})

describe('the turn that reads messages of several people', () => {
  it.live(
    'runs for whoever asks when all may join them, else for the writer all others may join, else for nobody',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* session(
          { home: dirs.home, workspace: dirs.workspace, agentLoop: { agents: [{ id: 'default', model: 'scripted/default', tools: [] }] }, turns: [] },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const threadId = (yield* kernel.invoke(threadsCreate, { title: 'shared' })).id
            const share = (invite: string, rights: ReadonlyArray<'read' | 'comment' | 'queue' | 'steer'>) =>
              kernel.invoke(threadsShare, { thread: threadId, with: `guest:${invite}:*`, rights: [...rights] })
            yield* share('inv_less', ['read', 'queue'])
            yield* share('inv_more', ['read', 'queue', 'steer'])
            yield* share('inv_apart', ['read', 'comment', 'queue'])
            const say = (text: string) => kernel.invoke(messagesSend, { thread: threadId, parts: [{ _tag: 'Text', text }] })
            yield* say('owner')
            yield* say('more').pipe(as('guest:inv_more:1'))
            yield* say('less').pipe(as('guest:inv_less:1'))
            yield* say('apart').pipe(as('guest:inv_apart:1'))
            const { messages } = yield* kernel.invoke(messagesList, { thread: threadId })
            const starter = (...writers: ReadonlyArray<string>) =>
              TurnMessages.starterOf(
                messages.filter(message => message.parts.some(part => part._tag === 'Text' && writers.includes(part.text))),
                { threadId, caller: { id: 'owner', kind: 'human' }, selfId: 'agent:default' },
              ).pipe(Effect.map(found => Option.getOrUndefined(found)?.id))
            assert.strictEqual(yield* starter('owner'), 'owner')
            assert.strictEqual(yield* starter('more'), 'guest:inv_more:1')
            assert.strictEqual(yield* starter('owner', 'more', 'less'), 'guest:inv_less:1', 'the one who may do least')
            assert.isUndefined(yield* starter('more', 'apart'), 'neither may do all the other may')
          }),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    10_000,
  )
})
