import * as NodeHttpServer from '@effect/platform-node/NodeHttpServer'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { agentRun } from '@notrecode/agent-loop/contracts'
import { agentPrompt } from '@notrecode/agent-loop/prompt'
import { CallerGrant, type Invocation, type Participant, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { modelsInvoke, modelsList, modelsPayers, modelsRecommend, scriptedModels, type ScriptedStep } from '@notrecode/models'
import { modelsRouteSet, type RouteTarget } from '@notrecode/models/picker-contracts'
import { fileBackend, secretStoresPlugin } from '@notrecode/secret-stores'
import { threadsCreate } from '@notrecode/threads/contracts'
import { Cause, Deferred, Effect, Exit, Fiber, Layer, Logger, Redacted, Result, Stream, Tracer } from 'effect'
import { scratch, session, settled } from '../../agent-loop/test/harness.ts'
import { chatgptPlanBuiltin } from '../src/builtin.ts'
import { planCancelSignIn, planCompleteSignIn, planSignIn, planSignOut, planStatus } from '../src/contracts.ts'
import { chatgptPlanPlugin } from '../src/plugin.ts'
import { accessMarker, type FakeChatGpt, type FakeOptions, idMarker, refreshMarker, startFakeChatGpt } from './fixtures/fake-chatgpt.ts'
import { type FakeResponses, sseOf, startFakeResponses } from './fixtures/fake-responses.ts'
import { atT0 } from './fixtures/vault.ts'

const model = 'chatgpt-plan/gpt-6.1-sol'
const other = 'chatgpt-plan/gpt-6.1-luna'
const route = { model, account: null, effort: null } as const
const marked = { model, account: 'chatgpt-plan', effort: null, pickedBy: 'person' } as const
const newThreads: RouteTarget = { _tag: 'Installation' }
const inThread = (thread: string): RouteTarget => ({ _tag: 'Thread', thread })
const text = (words: string) => ({ parts: [{ _tag: 'Text' as const, text: words }] })

const owner: Participant = { id: 'local', kind: 'human' }
const agent: Participant = { id: 'agent:helper', kind: 'agent', onBehalfOf: owner }
const as =
  (participant: Participant, scope: Invocation['scope'] = {}) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    effect.pipe(withInvocation({ participant, scope, correlationId: 'chatgpt-plan-test' }))

interface Scene {
  readonly kernel: KernelShape
  readonly chatgpt: FakeChatGpt
  readonly api: FakeResponses
  /** Everything an operation answered here and every log line: no token may be in it. */
  readonly seen: Array<string>
  /** The one-time codes OpenAI answered: as secret as a token. */
  readonly codes: Array<string>
  readonly home: string
}

const turns = (scene: Scene) => scene.api.recorded.filter(request => request.path === '/v1/responses')

/** The plugin in a whole session, on a scratch home with the plain secret file, against the two fakes. */
const scene = <A, E>(use: (scene: Scene) => Effect.Effect<A, E>, options: FakeOptions & { readonly fallbackFrom?: ScriptedStep } = {}) =>
  Effect.gen(function* () {
    const dirs = yield* scratch
    const server = yield* Layer.buildWithScope(yield* Effect.scope)(NodeHttpServer.layerTest)
    const chatgpt = yield* startFakeChatGpt(options).pipe(Effect.provideContext(server))
    const api = yield* startFakeResponses(request =>
      request.path === '/v1/models'
        ? {
            contentType: 'application/json',
            body: JSON.stringify({ models: [model, other].map(id => ({ slug: id.split('/')[1], display_name: id, visibility: 'list' })) }),
          }
        : {
            body: sseOf([
              { type: 'response.output_text.delta', delta: 'from the plan' },
              { type: 'response.completed', response: { usage: { input_tokens: 3, output_tokens: 1 } } },
            ]),
          },
    )
    const seen: Array<string> = []
    const codes: Array<string> = []
    const spans: Array<Tracer.Span> = []
    const tracer = Tracer.make({
      span: span => {
        const native = new Tracer.NativeSpan(span)
        spans.push(native)
        return native
      },
    })
    const logs = Logger.layer([Logger.map(Logger.formatStructured, line => void seen.push(JSON.stringify(line)))])
    yield* session(
      {
        home: dirs.home,
        workspace: dirs.workspace,
        turns: [],
        config: true,
        // The plain file alone: a locked keyring on the machine that runs this would make what is saved unknown.
        without: ['secret-stores'],
        plugins: [
          secretStoresPlugin({ home: dirs.home, backends: [yield* fileBackend({ home: dirs.home })], writeTo: 'file' }),
          chatgptPlanPlugin({ endpoints: { auth: chatgpt.base, api: api.base } }),
        ],
        models: {
          providers: [scriptedModels({ turns: options.fallbackFrom === undefined ? [] : [options.fallbackFrom] })],
          settings: { retry: { retries: 0 }, ...(options.fallbackFrom === undefined ? {} : { fallbacks: [['scripted/default', model]] }) },
        },
      },
      Effect.flatMap(Kernel, kernel => use({ kernel, chatgpt, api, seen, codes, home: dirs.home })),
    ).pipe(Effect.provide(logs), Effect.provideService(Tracer.Tracer, tracer))
    assert.isNotEmpty(
      spans.filter(span => span.name.includes('chatgpt-plan') || span.name.includes('chatgptPlan')),
      'the spans searched below are this plugin’s too',
    )
    const traced = spans.map(span => [
      span.name,
      ...[...span.attributes].map(([key, value]) => `${key}=${String(value)}`),
      span.status._tag === 'Ended' && Exit.isFailure(span.status.exit) ? Cause.pretty(span.status.exit.cause) : '',
    ])
    const all = [...seen, ...traced.flat()].join('\n')
    for (const marker of [accessMarker, refreshMarker, idMarker, ...codes]) assert.notInclude(all, marker, 'no token in an answer, a log line or a span')
  }).pipe(atT0, Effect.scoped, Effect.provide(NodeServices.layer))

/** The browser's part: OpenAI answers the authorize address with a redirect to the waiting listener. */
const browse = ({ codes }: Scene, address: string) =>
  Effect.gen(function* () {
    const back = yield* Effect.promise(async () => (await fetch(address, { redirect: 'manual' })).headers.get('location') ?? '')
    const code = new URL(back).searchParams.get('code')
    assert.isNotNull(code)
    codes.push(code)

    return back
  })

const signIn = (at: Scene) =>
  Effect.gen(function* () {
    const { kernel, seen } = at
    const { address } = yield* kernel.invoke(planSignIn, {})
    const status = yield* kernel.invoke(planCompleteSignIn, { address: Redacted.make(yield* browse(at, address)) })
    seen.push(JSON.stringify(status))

    return status
  })

/** One model call as the agent of a person's turn makes it: its error, or null when the plan answered. */
const callIn = ({ kernel, seen }: Scene, thread: string | undefined, participant: Participant = agent, called = model) =>
  Stream.runCollect(kernel.stream(modelsInvoke, { model: called, messages: [{ role: 'user', content: 'hello' }] })).pipe(
    as(participant, thread === undefined ? {} : { thread }),
    Effect.result,
    Effect.map(result => {
      seen.push(JSON.stringify(result))
      return Result.isFailure(result) ? { tag: result.failure._tag, reason: 'reason' in result.failure ? result.failure.reason : null } : null
    }),
  )

const notChosen = { tag: 'ModelError', reason: 'invalid-request' } as const

describe('who may use the plan', () => {
  it.live(
    'a turn runs in a thread where a person chose the model, with their bearer, and nowhere else',
    () =>
      scene(at =>
        Effect.gen(function* () {
          const { kernel } = at
          assert.strictEqual((yield* signIn(at)).state, 'signed-in')
          const mine = yield* kernel.invoke(threadsCreate, { title: 'mine' })
          assert.deepStrictEqual(yield* callIn(at, mine.id), notChosen, 'nobody chose it here')
          yield* kernel.invoke(modelsRouteSet, { target: inThread(mine.id), route })
          assert.isNull(yield* callIn(at, mine.id))
          assert.lengthOf(turns(at), 1)
          assert.strictEqual(turns(at)[0]?.headers['authorization'], `Bearer ${accessMarker}-1`)

          const guest: Participant = { id: 'guest:someone', kind: 'human' }
          const refused = {
            'no thread': yield* callIn(at, undefined),
            'another model of the plan': yield* callIn(at, mine.id, agent, other),
            'a guest': yield* callIn(at, mine.id, guest),
            'an automation on another model of the plan': yield* callIn(at, mine.id, { id: 'automation:nightly', kind: 'automation' }, other),
            'an agent for a guest': yield* callIn(at, mine.id, { ...agent, onBehalfOf: guest }),
            'a person of another installation': yield* callIn(at, mine.id, { ...agent, onBehalfOf: { ...owner, installation: 'elsewhere' } }),
          }
          assert.deepStrictEqual(refused, {
            'no thread': notChosen,
            'another model of the plan': notChosen,
            'a guest': notChosen,
            'an automation on another model of the plan': notChosen,
            'an agent for a guest': notChosen,
            'a person of another installation': notChosen,
          })
          assert.lengthOf(turns(at), 1, 'a refused call sends nothing')
          assert.isNull(yield* callIn(at, mine.id, { id: 'automation:nightly', kind: 'automation' }), 'what runs in the thread uses the model chosen there')
          assert.lengthOf(turns(at), 2)

          yield* kernel.invoke(modelsRouteSet, { target: inThread(mine.id), route: { ...route, model: other } })
          assert.deepStrictEqual(yield* callIn(at, mine.id), notChosen, 'the person moved on to another model')
          assert.isNull(yield* callIn(at, mine.id, agent, other))
        }),
      ),
    30_000,
  )

  it.live(
    'a choice an agent saved, and a mark written past the plugin, do not count',
    () =>
      scene(at =>
        Effect.gen(function* () {
          const { kernel } = at
          yield* signIn(at)
          const byAgent = yield* kernel.invoke(threadsCreate, { title: 'chosen by an agent' })
          yield* kernel.invoke(modelsRouteSet, { target: inThread(byAgent.id), route: marked }).pipe(as(agent, { thread: byAgent.id }))
          assert.deepStrictEqual(yield* callIn(at, byAgent.id), notChosen)

          const stored = yield* kernel.invoke(threadsCreate, { title: 'a mark in the settings alone' })
          yield* kernel.invokeEncoded('config.set', { key: 'agent-loop.modelRoute', value: marked, scope: 'thread', thread: stored.id })
          assert.deepStrictEqual(yield* callIn(at, stored.id), notChosen)
          yield* kernel.invoke(modelsRouteSet, { target: inThread(stored.id), route })
          assert.isNull(yield* callIn(at, stored.id), 'choosing it once is enough')

          yield* kernel.invoke(modelsRouteSet, { target: inThread(stored.id), route: marked }).pipe(as(agent, { thread: stored.id }))
          assert.deepStrictEqual(yield* callIn(at, stored.id), notChosen, 'an agent’s later save takes the choice back')
          assert.lengthOf(turns(at), 1)
        }),
      ),
    30_000,
  )

  it.live(
    'a model a person chose in the composer counts from their first message; one the composer opened on, or an agent’s, does not',
    () =>
      scene(at =>
        Effect.gen(function* () {
          const { kernel } = at
          yield* signIn(at)
          // As the page does it: the thread, its route as a setting, then the turn.
          const started = Effect.fnUntraced(function* (title: string, said: { readonly modelPicked?: boolean }) {
            const thread = yield* kernel.invoke(threadsCreate, { title })
            yield* kernel.invokeEncoded('config.set', { key: 'agent-loop.modelRoute', value: marked, scope: 'thread', thread: thread.id })
            yield* kernel.invoke(agentRun, { threadId: thread.id, route: marked, ...said, message: text('hello'), wait: true }).pipe(Effect.result)

            return thread.id
          })
          const shown = yield* started('opened on the last model', {})
          assert.lengthOf(turns(at), 0, 'nobody chose it here')
          assert.deepStrictEqual(yield* callIn(at, shown), notChosen)

          const mine = yield* started('chosen in the composer', { modelPicked: true })
          assert.lengthOf(turns(at), 1)
          yield* kernel.invoke(agentRun, { threadId: mine, message: text('again'), wait: true })
          assert.lengthOf(turns(at), 2, 'the thread keeps the choice')

          const prompted = yield* kernel.invoke(threadsCreate, { title: 'in one call' })
          const turn = yield* kernel.invoke(agentPrompt, {
            threadId: prompted.id,
            route,
            modelPicked: true,
            parts: text('hello').parts,
            idempotencyKey: 'one-call',
          })
          yield* settled(turn.runId).pipe(Effect.provideService(Kernel, kernel))
          assert.lengthOf(turns(at), 3)

          const helpers = yield* kernel.invoke(threadsCreate, { title: 'helper' }).pipe(as(agent))
          yield* kernel
            .invoke(agentRun, { threadId: helpers.id, route: marked, modelPicked: true, message: text('hello'), wait: true })
            .pipe(as(agent, { thread: helpers.id }), Effect.result)
          assert.deepStrictEqual(yield* callIn(at, helpers.id), notChosen)
          assert.lengthOf(turns(at), 3)
        }),
      ),
    30_000,
  )

  it.live(
    'a sign-out after a reload ends the sign-in that was still being checked before it',
    () =>
      Effect.gen(function* () {
        const arrived = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const revoked = yield* Deferred.make<void>()
        yield* scene(
          at =>
            Effect.gen(function* () {
              const { kernel } = at
              const { address } = yield* kernel.invoke(planSignIn, {})
              const pasted = yield* Effect.forkChild(Effect.exit(kernel.invoke(planCompleteSignIn, { address: Redacted.make(yield* browse(at, address)) })))
              yield* Deferred.await(arrived)
              // The call above keeps the earlier load of the plugin alive beside the new one.
              yield* kernel.refresh()
              assert.strictEqual((yield* kernel.invoke(planStatus, {})).state, 'waiting')
              yield* kernel.invoke(planSignOut, {})
              yield* Deferred.succeed(release, undefined)
              yield* Fiber.join(pasted)
              yield* Deferred.await(revoked)
              assert.strictEqual((yield* kernel.invoke(planStatus, {})).state, 'signed-out')
            }).pipe(Effect.ensuring(Deferred.succeed(release, undefined))),
          {
            onCodeExchange: Deferred.succeed(arrived, undefined).pipe(Effect.andThen(Deferred.await(release))),
            onRevoke: Effect.asVoid(Deferred.succeed(revoked, undefined)),
          },
        )
      }),
    30_000,
  )

  it.live(
    'a chain that falls back to the plan sends it nothing in a thread where the person chose the first model',
    () =>
      scene(
        at =>
          Effect.gen(function* () {
            const { kernel } = at
            yield* signIn(at)
            const mine = yield* kernel.invoke(threadsCreate, { title: 'mine' })
            yield* kernel.invoke(modelsRouteSet, { target: inThread(mine.id), route: { model: 'scripted/default', account: null, effort: null } })
            assert.isNotNull(yield* callIn(at, mine.id, agent, 'scripted/default'))
            assert.lengthOf(turns(at), 0)
          }),
        { fallbackFrom: { fail: 'server' } },
      ),
    30_000,
  )

  it.live(
    'another effort for a plan model somebody else set chooses nothing; choosing the model does',
    () =>
      scene(at =>
        Effect.gen(function* () {
          const { kernel } = at
          yield* signIn(at)
          const thread = yield* kernel.invoke(threadsCreate, { title: 'set by an agent' })
          const target = inThread(thread.id)
          yield* kernel.invoke(modelsRouteSet, { target, route }).pipe(as(agent, { thread: thread.id }))
          yield* kernel.invoke(modelsRouteSet, { target, route: { ...route, effort: 'high' } })
          assert.deepStrictEqual(yield* callIn(at, thread.id), notChosen)
          yield* kernel.invoke(modelsRouteSet, { target, route: { ...route, effort: 'high' } })
          assert.isNull(yield* callIn(at, thread.id))
          yield* kernel.invoke(modelsRouteSet, { target, route: { ...route, effort: 'low' } })
          assert.isNull(yield* callIn(at, thread.id), 'a later effort keeps the choice')
        }),
      ),
    30_000,
  )

  it.live(
    'a person’s default for new threads counts in a thread they start, not in one an agent made',
    () =>
      scene(at =>
        Effect.gen(function* () {
          const { kernel } = at
          yield* signIn(at)
          yield* kernel.invoke(modelsRouteSet, { target: newThreads, route })
          const mine = yield* kernel.invoke(threadsCreate, { title: 'mine' })
          yield* kernel.invoke(agentRun, { threadId: mine.id, message: text('hello'), wait: true })
          assert.lengthOf(turns(at), 1)

          const helpers = yield* kernel.invoke(threadsCreate, { title: 'helper' }).pipe(as(agent))
          // The page sends the route it shows with a person's message, which is not a choice of theirs.
          yield* kernel.invoke(agentRun, { threadId: helpers.id, route: marked, message: text('hello'), wait: true }).pipe(Effect.result)
          assert.lengthOf(turns(at), 1, 'the default is not taken over by a helper’s thread')

          yield* kernel.invoke(modelsRouteSet, { target: newThreads, route: null })
          assert.isNull(yield* callIn(at, mine.id), 'a thread keeps the choice it started on')
        }),
      ),
    30_000,
  )
})

describe('signing in and out', () => {
  it.live(
    'the browser on this computer finishes it by itself, and its address leaves no code in a log line or a span',
    () =>
      scene(at =>
        Effect.gen(function* () {
          const { kernel } = at
          const { address } = yield* kernel.invoke(planSignIn, {})
          const back = yield* browse(at, address)
          assert.strictEqual((yield* Effect.promise(() => fetch(back))).status, 200)
          // Pasted as well: it answers for the sign-in the browser finished, or finds none waiting once that is kept.
          const pasted = yield* Effect.result(kernel.invoke(planCompleteSignIn, { address: Redacted.make(back) }))
          if (Result.isSuccess(pasted)) assert.strictEqual(pasted.success.state, 'signed-in')
          assert.strictEqual((yield* kernel.invoke(planStatus, {})).state, 'signed-in')
        }),
      ),
    30_000,
  )

  it.live(
    'an agent can neither sign in, finish, cancel nor sign out, and sees no email; a guest’s connection reaches none of it',
    () =>
      scene(at =>
        Effect.gen(function* () {
          const { kernel } = at
          assert.strictEqual((yield* signIn(at)).email, 'fixture@example.test')
          const before = at.chatgpt.recorded.length
          const outcome = <A, E extends { readonly _tag: string }, R>(tried: Effect.Effect<A, E, R>) =>
            tried.pipe(as(agent), Effect.match({ onFailure: error => error._tag, onSuccess: () => 'done' }))
          const tried = [
            yield* outcome(kernel.invoke(planSignIn, {})),
            yield* outcome(kernel.invoke(planCompleteSignIn, { address: Redacted.make('http://127.0.0.1/auth/callback') })),
            yield* outcome(kernel.invoke(planCancelSignIn, {})),
            yield* outcome(kernel.invoke(planSignOut, {})),
          ]
          assert.deepStrictEqual(tried, ['OperationDenied', 'OperationDenied', 'OperationDenied', 'OperationDenied'])
          // The transport refuses a guest every owner-only operation before the kernel sees it.
          for (const operation of [planSignIn, planCompleteSignIn, planCancelSignIn, planSignOut]) assert.isTrue(operation.ownerOnly, operation.id)
          assert.lengthOf(at.chatgpt.recorded, before, 'nothing reached OpenAI')
          const shown = yield* kernel.invoke(planStatus, {}).pipe(as(agent))
          assert.deepStrictEqual([shown.state, shown.email], ['signed-in', null])
          const invited = yield* kernel.invoke(planStatus, {}).pipe(Effect.provideService(CallerGrant, new Set(['chatgptPlan.status'])))
          assert.deepStrictEqual([invited.state, invited.email], ['signed-in', null], 'a person with their own access here is not the owner')
        }),
      ),
    30_000,
  )

  it.live(
    'models are offered only while signed in, never as a start; sign-out withdraws the sign-in and stops the next turn',
    () =>
      scene(at =>
        Effect.gen(function* () {
          const { kernel } = at
          const planIds = Effect.map(kernel.invoke(modelsList, { provider: 'chatgpt-plan', read: true }), rows => rows.map(row => row.id))
          assert.deepStrictEqual(yield* planIds, [])
          assert.strictEqual((yield* kernel.invoke(planStatus, {})).state, 'signed-out')

          yield* signIn(at)
          assert.sameMembers([...(yield* planIds)], [model, other])
          assert.deepStrictEqual(
            (yield* kernel.invoke(modelsPayers, { provider: 'chatgpt-plan' })).map(({ id, usable }) => ({ id, usable })),
            [{ id: 'chatgpt-plan', usable: true }],
          )
          const start = yield* kernel.invoke(modelsRecommend, {})
          assert.notInclude(JSON.stringify([start.recommended, start.choices, start.starts]), 'chatgpt-plan')

          const mine = yield* kernel.invoke(threadsCreate, { title: 'mine' })
          yield* kernel.invoke(modelsRouteSet, { target: inThread(mine.id), route })
          const { outcome, status } = yield* kernel.invoke(planSignOut, {})
          assert.deepStrictEqual([outcome, status.state, status.email], ['withdrawn', 'signed-out', 'fixture@example.test'])
          assert.lengthOf(
            at.chatgpt.recorded.filter(request => request.path === '/api/accounts/oauth/revoke'),
            1,
          )
          assert.deepStrictEqual(yield* callIn(at, mine.id), { tag: 'ModelError', reason: 'missing-account' } as const)
          assert.lengthOf(turns(at), 0)
          assert.deepStrictEqual(yield* planIds, [])
          assert.strictEqual((yield* kernel.invoke(planSignOut, {})).outcome, 'nothing-held')
        }),
      ),
    30_000,
  )

  it.live(
    'a cancelled sign-in and one ended by a sign-out keep nothing, and their address no longer works',
    () =>
      scene(at =>
        Effect.gen(function* () {
          const { kernel } = at
          for (const end of [Effect.asVoid(kernel.invoke(planCancelSignIn, {})), Effect.asVoid(kernel.invoke(planSignOut, {}))]) {
            const { address } = yield* kernel.invoke(planSignIn, {})
            assert.strictEqual((yield* kernel.invoke(planStatus, {})).state, 'waiting')
            const back = yield* browse(at, address)
            yield* end
            const late = yield* Effect.flip(kernel.invoke(planCompleteSignIn, { address: Redacted.make(back) }))
            assert.strictEqual('reason' in late ? late.reason : late._tag, 'no-sign-in')
            assert.strictEqual((yield* kernel.invoke(planStatus, {})).state, 'signed-out')
          }
          assert.lengthOf(
            at.chatgpt.recorded.filter(request => request.path === '/api/accounts/oauth/token'),
            0,
          )
        }),
      ),
    30_000,
  )

  it.live(
    'an agent’s turn renews a sign-in that runs out, once, and the new one is kept',
    () =>
      scene(
        at =>
          Effect.gen(function* () {
            const { kernel } = at
            yield* signIn(at)
            const mine = yield* kernel.invoke(threadsCreate, { title: 'mine' })
            yield* kernel.invoke(modelsRouteSet, { target: inThread(mine.id), route })
            assert.isNull(yield* callIn(at, mine.id))
            assert.isNull(yield* callIn(at, mine.id))
            const renewals = at.chatgpt.recorded.filter(request => request.body.includes('grant_type=refresh_token'))
            assert.lengthOf(renewals, 1, 'the kept set is the renewed one, so nothing is renewed twice')
            assert.lengthOf(turns(at), 2)
          }),
        { expiresIn: 30 },
      ),
    30_000,
  )
})

describe('the built-in entry', () => {
  it('is off until a person turns it on', () => {
    assert.isFalse(chatgptPlanBuiltin.enabledByDefault)
    assert.deepStrictEqual(chatgptPlanBuiltin.personSettings, ['enabled'])
  })
})
