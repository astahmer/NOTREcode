import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { agentLoopPlugin, AgentLoopSettings, ThreadSettings } from '@notrecode/agent-loop'
import { withConfigBuiltin } from '@notrecode/config/builtin'
import { CurrentInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { modelsPlugin, scriptedModels } from '@notrecode/models'
import type { ModelRequest } from '@notrecode/models/contracts'
import { runsGet } from '@notrecode/runs'
import { builtin, local } from '@notrecode/runtime'
import { threadsAncestry } from '@notrecode/threads/ancestry'
import { type Message, messagesList, threadsCreate, threadsList } from '@notrecode/threads/contracts'
import { human } from '@notrecode/kernel-test/invocation'
import { ConfigProvider, Effect, FileSystem, Layer, Queue, Schema, type Scope, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import { expandWake, type Fire, triggersRunNow, triggersPlugin, triggersRun, wakeMe } from '../src/index.ts'

/** Handed to the runtime below with settings of its own. */
const ownPlugins = new Set(['triggers'])

const NoConfig = Schema.Struct({})

const echo = (request: ModelRequest) => {
  const last = request.messages.findLast(message => message.role === 'user')
  return { text: [`awake: ${last?.role === 'user' ? last.content : ''}`] }
}

const session = <A, E>(home: string, use: Effect.Effect<A, E, Kernel | Scope.Scope>) => {
  const extra = [
    builtin({
      id: 'models',
      description: 'Scripted models.',
      enabledByDefault: true,
      config: NoConfig,
      plugins: () => [modelsPlugin(), scriptedModels({ turns: Array.from({ length: 10 }, () => echo) })],
    }),
    builtin({
      id: 'agent-loop',
      description: 'Native agent loop.',
      enabledByDefault: true,
      // Its settings declare the thread-scoped `agent-loop.modelRoute` a person's wake fills from Use for new threads.
      config: AgentLoopSettings,
      threadSettings: ThreadSettings.fields,
      threadOnlySettings: ThreadSettings.threadOnlyFields,
      plugins: () => [
        agentLoopPlugin({
          defaultModel: 'scripted/default',
          agents: [
            { id: 'default', tools: [] },
            { id: 'writer', model: 'scripted/default', tools: [] },
          ],
        }),
      ],
    }),
  ]
  const runtime = local({
    project: null,
    pluginLoad: 'off',
    builtins: distribution => withConfigBuiltin([...distribution.filter(entry => !ownPlugins.has(entry.id)), ...extra]),
    plugins: [triggersPlugin({ reconcileInterval: '1 minute' })],
  })
  const environment = Layer.mergeAll(NodeServices.layer, ConfigProvider.layer(ConfigProvider.fromEnv({ env: { NOTRECODE_HOME: home } })))
  return use.pipe(Effect.scoped, Effect.provide(runtime.pipe(Layer.provide(environment))), Effect.provideService(CurrentInvocation, alice))
}

const alice = human('alice', { correlationId: 'test' })
const textOf = (message: Message) => message.parts.flatMap(part => (part._tag === 'Text' ? [part.text] : [])).join('\n')

describe('wake context', () => {
  it.effect(
    'context fresh runs a scheduled wake in a new thread, marks the old thread as the previous run and stamps the run date',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-wake-fresh-' })
        const result = yield* session(
          home,
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const thread = yield* kernel.invoke(threadsCreate, { title: 'daily digest' })
            yield* kernel.invoke(wakeMe, { threadId: thread.id, on: 'timer', target: '30m', context: 'fresh', message: 'Check the deploy.' })
            const fires = yield* Queue.unbounded<Fire>()
            yield* Effect.forkScoped(Stream.runForEach(kernel.stream(triggersRun, {}), fire => Queue.offer(fires, fire)))
            yield* TestClock.adjust('30 minutes')
            const fire = yield* Queue.take(fires)
            const threads = (yield* kernel.invoke(threadsList, { limit: 50 })).threads
            const opened = threads.find(each => each.id !== thread.id)
            if (opened === undefined) return { fire, opened: null, messages: [], original: [], above: [], woken: thread.id }
            const above = (yield* kernel.invoke(threadsAncestry, { threadId: opened.id })).ancestors.map(({ threadId }) => threadId)
            const messages = (yield* kernel.invoke(messagesList, { thread: opened.id })).messages
            const original = (yield* kernel.invoke(messagesList, { thread: thread.id })).messages

            return { fire, opened, messages, original, above, woken: thread.id }
          }),
        )
        assert.strictEqual(result.fire.outcome, 'fired')
        assert.isDefined(result.opened, 'the fresh wake opened a thread of its own')
        if (result.opened === undefined) return
        assert.deepStrictEqual(result.above, [result.woken], 'it hangs under the woken thread, so it asks what that one asks')
        const notice = result.messages.find(message => textOf(message).includes('Check the deploy.'))
        assert.isDefined(notice, 'the wake message landed in the new thread')
        const text = notice === undefined ? '' : textOf(notice)
        assert.match(text, /Scheduled run date: \d{4}-\d\d-\d\dT\d\d:30:00\.000Z/u, 'the prompt carries the instant the timer fired for')
        const previous = notice?.parts.find(part => part._tag === 'Extension' && part.kind === 'trigger.previousRun')
        assert.isDefined(previous, 'the new thread names the thread it continues as the previous run')
        assert.isTrue(
          previous !== undefined &&
            previous._tag === 'Extension' &&
            typeof previous.data === 'object' &&
            previous.data !== null &&
            'threadId' in previous.data &&
            previous.data.threadId !== null,
        )
        assert.isFalse(
          result.original.some(message => message.author.kind === 'agent'),
          'the earlier thread stays out of the fresh run',
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    10_000,
  )

  it.effect('context continue keeps the wake in its own thread, still stamped with the run date', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-wake-continue-' })
      const result = yield* session(
        home,
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'daily digest' })
          yield* kernel.invoke(wakeMe, { threadId: thread.id, on: 'timer', target: '30m', message: 'Check the deploy.' })
          const fires = yield* Queue.unbounded<Fire>()
          yield* Effect.forkScoped(Stream.runForEach(kernel.stream(triggersRun, {}), fire => Queue.offer(fires, fire)))
          yield* TestClock.adjust('30 minutes')
          const fire = yield* Queue.take(fires)
          const threads = (yield* kernel.invoke(threadsList, { limit: 50 })).threads
          const messages = (yield* kernel.invoke(messagesList, { thread: thread.id })).messages

          return { fire, threads, messages }
        }),
      )
      assert.strictEqual(result.fire.outcome, 'fired')
      assert.lengthOf(result.threads, 1, 'continue re-enters the same thread')
      const notice = result.messages.find(message => textOf(message).includes('Check the deploy.'))
      assert.match(notice === undefined ? '' : textOf(notice), /Scheduled run date: \d{4}-\d\d-\d\dT\d\d:30:00\.000Z/u)
      assert.isFalse(result.messages.some(message => message.parts.some(part => part._tag === 'Extension' && part.kind === 'trigger.previousRun')))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect(
    "a fresh wake copies an agent-only thread's agent so the new thread runs the same agent",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-wake-fresh-agent-' })
        const result = yield* session(
          home,
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const thread = yield* kernel.invoke(threadsCreate, { title: 'agent only' })
            yield* kernel.invokeEncoded('config.set', { key: 'agent-loop.agent', value: 'writer', scope: 'thread', thread: thread.id })
            const woken = yield* kernel.invoke(wakeMe, { threadId: thread.id, on: 'timer', target: '30m', context: 'fresh', message: 'Check the deploy.' })
            const fire = yield* kernel.invoke(triggersRunNow, { id: woken.trigger.id })
            const started = Schema.decodeUnknownSync(Schema.Struct({ runId: Schema.String }))(fire.result)
            const input = (yield* kernel.invoke(runsGet, { runId: started.runId })).input

            return { fire, input }
          }),
        )
        assert.strictEqual(result.fire.outcome, 'fired', result.fire.reason ?? '')
        assert.include(JSON.stringify(result.input), '"agent":"writer"', 'the fresh thread inherited the woken thread’s agent')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    10_000,
  )

  it.effect(
    'a fresh wake copies an agent and route together instead of silently switching to the default agent',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-wake-fresh-agent-route-' })
        const result = yield* session(
          home,
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const thread = yield* kernel.invoke(threadsCreate, { title: 'agent and route' })
            yield* kernel.invokeEncoded('config.set', { key: 'agent-loop.agent', value: 'writer', scope: 'thread', thread: thread.id })
            yield* kernel.invokeEncoded('config.set', {
              key: 'agent-loop.modelRoute',
              value: { model: 'scripted/default', account: null, effort: null },
              scope: 'thread',
              thread: thread.id,
            })
            const woken = yield* kernel.invoke(wakeMe, { threadId: thread.id, on: 'timer', target: '30m', context: 'fresh', message: 'Check the deploy.' })
            const fire = yield* kernel.invoke(triggersRunNow, { id: woken.trigger.id })
            const started = Schema.decodeUnknownSync(Schema.Struct({ runId: Schema.String }))(fire.result)
            const input = (yield* kernel.invoke(runsGet, { runId: started.runId })).input

            return { fire, input }
          }),
        )
        assert.strictEqual(result.fire.outcome, 'fired', result.fire.reason ?? '')
        assert.include(JSON.stringify(result.input), '"agent":"writer"', 'the fresh thread kept the woken thread’s agent beside its route')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    10_000,
  )

  it('wake carries context into the trigger spec', () => {
    const expanded = expandWake({ on: 'timer', every: '1h', context: 'fresh' }, 't1')
    assert.strictEqual(expanded._tag, 'Spec')
    if (expanded._tag !== 'Spec') return
    assert.deepStrictEqual(expanded.spec.action, { _tag: 'Wake', threadId: 't1', context: 'fresh' })
  })
})
