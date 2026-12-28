import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { type Participant, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { threadsCreate, threadsExport, threadsImport } from '@notrecode/threads/contracts'
import { Effect, Option } from 'effect'
import { modelsRouteGet, modelsRouteSet } from '@notrecode/models/picker-contracts'
import { agentRun, agentThreadRoute } from '../src/contracts.ts'
import { ThreadSettings } from '../src/thread-settings.ts'
import { scratch, session } from './harness.ts'

const model = 'scripted/default'
const route = { model, account: null, effort: 'medium' } as const
const marked = { ...route, pickedBy: 'person' } as const

/** A call an agent's shell makes: the agent acting for the installation's person, in one thread. */
const agent: Participant = { id: 'agent:helper', kind: 'agent', onBehalfOf: { id: 'local', kind: 'human' } }
const agentCall =
  (thread: string | undefined) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    effect.pipe(withInvocation({ participant: agent, scope: thread === undefined ? {} : { thread }, correlationId: 'route-marks-test' }))

/** The route the thread itself keeps; a default it would start on does not count. */
const ownRoute = (thread: string) => Effect.map(ThreadSettings.overrides(thread), ({ route: own }) => own)

describe('a kept model choice records who made it', () => {
  it.live(
    'agent.threadRoute called by an agent with a marked route stores and answers it without the mark',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* session(
          { home: dirs.home, workspace: dirs.workspace, turns: [], config: true },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const created = yield* kernel.invoke(threadsCreate, { title: 'route call' })
            const answer = yield* agentCall(created.id)(kernel.invoke(agentThreadRoute, { threadId: created.id, route: marked }))
            assert.deepStrictEqual(answer.route, route, 'the answer carries no mark')
            assert.deepStrictEqual(yield* ownRoute(created.id), Option.some(route), 'the stored route carries no mark')
          }),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    20_000,
  )

  it.live(
    'a person’s thread that starts from their own marked default keeps the mark; a helper’s thread does not inherit it',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* session(
          { home: dirs.home, workspace: dirs.workspace, turns: [], config: true },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            // The person's own default, marked: written by the person.
            yield* kernel.invokeEncoded('config.set', { key: 'agent-loop.modelRoute', value: marked, scope: 'installation' })

            const person = yield* kernel.invoke(threadsCreate, { title: 'person thread' })
            yield* kernel.invoke(agentThreadRoute, { threadId: person.id })
            assert.deepStrictEqual(yield* ownRoute(person.id), Option.some(marked), 'the person’s thread keeps the mark of their default')

            const helper = yield* kernel.invoke(threadsCreate, { title: 'helper thread' })
            const refused = yield* agentCall(helper.id)(Effect.flip(kernel.invoke(agentThreadRoute, { threadId: helper.id })))
            assert.strictEqual(refused._tag, 'TurnRouteMissing', 'the person’s default is not taken for a helper')
            assert.isTrue(Option.isNone(yield* ownRoute(helper.id)))

            yield* agentCall(helper.id)(kernel.invoke(agentThreadRoute, { threadId: helper.id, route: marked }))
            assert.deepStrictEqual(yield* ownRoute(helper.id), Option.some(route), 'naming the same choice does not make it the person’s')
          }),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    20_000,
  )

  it.live(
    'a thread an agent made does not take the person’s marked default as their choice, whatever the person does first in it',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const answer = () => ({ text: ['done'] })
        yield* session(
          { home: dirs.home, workspace: dirs.workspace, turns: [answer, answer, answer, answer], config: true },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            yield* kernel.invokeEncoded('config.set', { key: 'agent-loop.modelRoute', value: marked, scope: 'installation' })
            const said = { parts: [{ _tag: 'Text' as const, text: 'go on' }] }
            const first = {
              'agent.threadRoute': (threadId: string) => kernel.invoke(agentThreadRoute, { threadId }),
              'agent.run': (threadId: string) => kernel.invoke(agentRun, { threadId, message: said, wait: true }),
              // The page reads the thread's route and sends it back with the message.
              'the page': (threadId: string) =>
                Effect.gen(function* () {
                  const shown = yield* kernel.invoke(modelsRouteGet, { target: { _tag: 'Thread', thread: threadId } })
                  assert.isNotNull(shown)
                  yield* kernel.invoke(agentRun, { threadId, message: said, wait: true, ...(shown === null ? {} : { route: shown }) })
                }),
              'models.route.set of an effort': (threadId: string) =>
                kernel.invoke(modelsRouteSet, { target: { _tag: 'Thread', thread: threadId }, effort: 'medium' }),
            }
            const kept: Record<string, { readonly person: unknown; readonly agent: unknown }> = {}
            for (const [name, act] of Object.entries(first)) {
              const mine = yield* kernel.invoke(threadsCreate, { title: 'person thread' })
              const helpers = yield* agentCall(undefined)(kernel.invoke(threadsCreate, { title: 'helper thread' }))
              yield* act(mine.id)
              yield* act(helpers.id)
              kept[name] = { person: Option.getOrNull(yield* ownRoute(mine.id)), agent: Option.getOrNull(yield* ownRoute(helpers.id)) }
            }
            const expected = { person: marked, agent: route }
            assert.deepStrictEqual(kept, {
              'agent.threadRoute': expected,
              'agent.run': expected,
              'the page': expected,
              'models.route.set of an effort': expected,
            })
          }),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000,
  )

  it.live(
    'an imported thread does not take the person’s marked default as their choice: its document says who made it, not a call',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* session(
          { home: dirs.home, workspace: dirs.workspace, turns: [], config: true },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            yield* kernel.invokeEncoded('config.set', { key: 'agent-loop.modelRoute', value: marked, scope: 'installation' })
            const mine = yield* kernel.invoke(threadsCreate, { title: 'person thread' })
            const document = yield* kernel.invoke(threadsExport, { threadId: mine.id })
            const helper = yield* agentCall(undefined)(kernel.invoke(threadsCreate, { title: 'helper thread' }))
            const imported = yield* agentCall(helper.id)(kernel.invoke(threadsImport, { document, asNew: true }))
            assert.deepStrictEqual(imported.createdBy, mine.createdBy, 'the import keeps the author its document names')

            yield* kernel.invoke(agentThreadRoute, { threadId: imported.id })
            assert.deepStrictEqual(yield* ownRoute(imported.id), Option.some(route))
          }),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    20_000,
  )

  it.live(
    'a new model beside the default’s account stays unpicked in a thread an agent made, and picked in the person’s own',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* session(
          { home: dirs.home, workspace: dirs.workspace, turns: [], config: true },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const standing = { model, account: 'work', effort: null, pickedBy: 'person' } as const
            yield* kernel.invokeEncoded('config.set', { key: 'agent-loop.modelRoute', value: standing, scope: 'installation' })
            const mine = yield* kernel.invoke(threadsCreate, { title: 'person thread' })
            const helpers = yield* agentCall(undefined)(kernel.invoke(threadsCreate, { title: 'helper thread' }))
            const other = { model: 'scripted/other', account: 'work', effort: null } as const
            for (const { id } of [mine, helpers]) yield* kernel.invoke(modelsRouteSet, { target: { _tag: 'Thread', thread: id }, route: other })
            const kept = { person: Option.getOrNull(yield* ownRoute(mine.id)), agent: Option.getOrNull(yield* ownRoute(helpers.id)) }
            assert.deepStrictEqual(kept, { person: { ...other, pickedBy: 'person' }, agent: other })
          }),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    20_000,
  )
})
