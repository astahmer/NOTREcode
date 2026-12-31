import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { agentLoopPlugin, AgentLoopSettings, agentRun, ThreadSettings } from '@notrecode/agent-loop'
import { agentQueueAdd } from '@notrecode/agent-loop/queue'
import { withConfigBuiltin } from '@notrecode/config/builtin'
import { contribute } from '@notrecode/kernel/contribution'
import { CurrentInvocation, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin, type Plugin } from '@notrecode/kernel/plugin'
import { modelsPlugin, scriptedModels, type ScriptedStep, type ScriptedTurn } from '@notrecode/models'
import { type ModelRequest, modelsInvoke } from '@notrecode/models/contracts'
import { runsStop, runsWatch } from '@notrecode/runs/contracts'
import { builtin, local } from '@notrecode/runtime'
import { type Message, messagesList, messagesSend, messagesWatch, threadsCreate } from '@notrecode/threads/contracts'
import { triggersPlugin, triggersRun } from '@notrecode/triggers'
import { ConfigProvider, Deferred, Effect, FileSystem, Layer, Option, Schedule, Schema, type Scope, Stream } from 'effect'
import { SqlClient } from 'effect/sql'
import { agentMailPlugin, agentsSend } from '../src/index.ts'
import { agentChildren } from '@notrecode/delegation/contracts'
import { delegationPlugin } from '@notrecode/delegation'

/** This file hands these to the runtime itself, with settings of its own. */
const ownPlugins = new Set(['agent-mail', 'delegation', 'triggers'])

const NoConfig = Schema.Struct({})

const lastUser = (request: ModelRequest) => {
  const message = request.messages.findLast(entry => entry.role === 'user')
  return message?.role === 'user' ? (typeof message.content === 'string' ? message.content : JSON.stringify(message.content)) : ''
}

const childTask = (request: ModelRequest): ScriptedTurn | null => {
  const asked = lastUser(request)
  const mailTo = /mail-parent (thread:[\w-]+)/u.exec(asked)?.[1]
  if (request.messages.at(-1)?.role === 'tool') return mailTo === undefined ? null : { text: ['mailed: 9'] }
  if (mailTo !== undefined) return { toolCalls: [{ name: 'agents_send', params: { to: mailTo, body: 'mailed result: 9' } }] }
  if (asked.includes('Count the pears')) return { text: ['pears: 3'] }
  if (asked.includes('after success')) return { text: ['tools: 5'] }
  if (asked.includes('Background job')) return { text: ['finished: 3'] }
  if (asked.includes('quota test')) return { fail: 'quota' }
  return null
}

const worker = (request: ModelRequest): ScriptedTurn => {
  return childTask(request) ?? { text: ['worker done'] }
}

const coordinator = (request: ModelRequest): ScriptedTurn => {
  const answered = childTask(request)
  if (answered !== null) return answered
  if (request.messages.at(-1)?.role === 'tool') return { text: ['Delegated; ending my turn.'] }
  const asked = lastUser(request)
  if (asked.includes('Delegate quota')) {
    return { toolCalls: [{ name: 'agent_delegate', params: { tasks: [{ task: 'quota test work', agent: 'worker', title: 'apples' }] } }] }
  }
  if (asked.includes('Delegate plain')) {
    return { toolCalls: [{ name: 'agent_delegate', params: { tasks: [{ task: 'plain work', agent: 'worker', title: 'apples' }] } }] }
  }
  return { text: ['Noted.'] }
}

const turns: ReadonlyArray<ScriptedStep> = Array.from(
  { length: 80 },
  () => (request: ModelRequest) => (request.system?.includes('WORKER') === true ? worker(request) : coordinator(request)),
)

const session = <A, E>(
  options: {
    readonly home: string
    readonly plugins?: ReadonlyArray<Plugin>
    readonly limitResume?: { readonly enabled?: boolean; readonly afterMinutes?: number; readonly checkEveryMillis?: number }
  },
  use: Effect.Effect<A, E, Kernel | Scope.Scope | SqlClient.SqlClient>,
) => {
  const extra = [
    builtin({
      id: 'models',
      description: 'Scripted models.',
      enabledByDefault: true,
      config: NoConfig,
      plugins: () => [modelsPlugin(), scriptedModels({ turns })],
    }),
    builtin({
      id: 'agent-loop',
      description: 'Native agent loop.',
      enabledByDefault: true,
      config: AgentLoopSettings,
      threadSettings: ThreadSettings.fields,
      threadOnlySettings: ThreadSettings.threadOnlyFields,
      plugins: () => [
        agentLoopPlugin({
          defaultModel: 'scripted/default',
          agents: [
            {
              id: 'coordinator',
              model: 'scripted/default',
              systemPrompt: 'COORDINATOR: delegate, then read the results.',
              tools: ['agent.delegate', 'agents.send'],
            },
            { id: 'worker', model: 'scripted/default', systemPrompt: 'WORKER: do the task and answer briefly.', tools: ['agents.send'] },
          ],
        }),
      ],
    }),
  ]
  const runtime = local({
    project: null,
    pluginLoad: 'off',
    builtins: distribution => withConfigBuiltin([...distribution.filter(entry => !ownPlugins.has(entry.id)), ...extra]),
    plugins: [
      triggersPlugin({ reconcileInterval: '50 millis', restartDelay: '50 millis' }),
      delegationPlugin({ limitResume: options.limitResume ?? { enabled: false } }),
      agentMailPlugin({}),
      ...(options.plugins ?? []),
    ],
  })
  const environment = Layer.mergeAll(NodeServices.layer, ConfigProvider.layer(ConfigProvider.fromEnv({ env: { NOTRECODE_HOME: options.home } })))
  return Effect.gen(function* () {
    yield* Effect.forkScoped(Stream.runDrain((yield* Kernel).stream(triggersRun, {})))
    return yield* use
  }).pipe(Effect.scoped, Effect.provide(runtime.pipe(Layer.provide(environment))))
}

const textPart = (message: Message) => message.parts.flatMap(part => (part._tag === 'Text' ? [part.text] : [])).join('\n')

const waitText = (threadId: string, matches: (text: string) => boolean) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    return yield* kernel.stream(messagesWatch, { thread: threadId }).pipe(
      Stream.flatMap(event => Stream.fromIterable(event._tag === 'Snapshot' ? event.messages : [event.message])),
      Stream.map(textPart),
      Stream.filter(matches),
      Stream.runHead,
      Effect.map(Option.getOrThrow),
      Effect.timeoutOption('12 seconds'),
    )
  })

const inScratch = <A, E>(use: (home: string) => Effect.Effect<A, E, FileSystem.FileSystem | Scope.Scope>) =>
  Effect.gen(function* () {
    const home = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({ prefix: 'notrecode-late-finished-' })
    return yield* use(home)
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))

const delegated = (text: string) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    const parent = yield* kernel.invoke(threadsCreate, { title: 'fruit' })
    yield* kernel.invoke(messagesSend, { thread: parent.id, parts: [{ _tag: 'Text', text }] })
    yield* kernel.invoke(agentRun, { threadId: parent.id, agent: 'coordinator', wait: true })
    const [child] = yield* kernel.invoke(agentChildren, { threadId: parent.id })
    assert.isDefined(child)

    return { parent: parent.id, child: child.threadId, firstRun: child.runId }
  })

const queueFromToolsCore = (child: string, text: string) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    const invocation = yield* CurrentInvocation
    yield* kernel.invoke(agentQueueAdd, { threadId: child, text }).pipe(
      withInvocation({
        ...invocation,
        participant: { id: 'tools-core', kind: 'automation', onBehalfOf: invocation.participant },
        scope: { thread: child },
        correlationId: `shell-job:${text}`,
      }),
    )
  })

const brief = (parent: string, child: string, body: string) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    const invocation = yield* CurrentInvocation
    yield* kernel.invoke(agentsSend, { to: `thread:${child}`, body }).pipe(
      withInvocation({
        ...invocation,
        participant: { id: 'agent:coordinator', kind: 'agent' },
        scope: { thread: parent },
        correlationId: `brief-${body}`,
      }),
    )
  })

const completedTurn = (threadId: string, skipRunId: string) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    return yield* kernel.stream(runsWatch, { threadId }).pipe(
      Stream.filter(event => event.event._tag === 'Lifecycle' && event.event.state === 'completed' && event.runId !== skipRunId),
      Stream.runHead,
      Effect.map(Option.getOrThrow),
      Effect.timeoutOption('10 seconds'),
    )
  })

const followAfter = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient
  const rows = yield* sql<{ readonly after: number }>`SELECT after FROM delegation_follow WHERE id = 1`

  return rows[0]?.after ?? -1
})

const waitCursor = (at: number) =>
  followAfter.pipe(Effect.repeat({ schedule: Schedule.spaced('25 millis'), until: after => after >= at }), Effect.timeout('10 seconds'))

const parentTexts = (parent: string) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    const { messages } = yield* kernel.invoke(messagesList, { thread: parent, limit: 300 })

    return messages.map(textPart)
  })

describe('a child whose turn failed and then went on by itself', () => {
  it.live(
    'reports the completed turn once with its result, for two children in a row',
    () =>
      inScratch(home =>
        session(
          { home },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            for (const index of [1, 2]) {
              const { parent, child } = yield* delegated(`Delegate quota ${index}`)
              const failed = yield* waitText(parent, text => text.includes('### apples — failed'))
              assert.isTrue(Option.isSome(failed), 'the first failure was never reported')
              yield* queueFromToolsCore(child, `Background job job-${index} ended with exit code 0: echo ${index}`)
              const said = yield* waitText(child, text => text === 'finished: 3')
              assert.isTrue(Option.isSome(said), `the child never finished its turn after failure ${index}`)
              const finished = yield* waitText(parent, text => text.includes('went on by itself and finished'))
              const textsSoFar = yield* parentTexts(parent)
              assert.isTrue(Option.isSome(finished), `the coordinator never heard the child finish after failure ${index}: ${textsSoFar.join(' | ')}`)
              assert.include(Option.getOrThrow(finished), 'finished: 3')
              assert.strictEqual(textsSoFar.filter(text => text.includes('went on by itself and finished')).length, 1)
              const childMessages = yield* kernel.invoke(messagesList, { thread: child, limit: 100 })
              assert.isTrue(childMessages.messages.some(message => textPart(message) === 'finished: 3'))
            }
          }),
        ),
      ),
    70_000,
  )

  it.live(
    'reports the completed turn once after a server restart, from the follow cursor',
    () =>
      inScratch(home =>
        Effect.gen(function* () {
          const release = yield* Deferred.make<void>()
          const holdLate = definePlugin({
            id: 'fixture-hold-late',
            version: '1.0.0',
            operations: [runsWatch],
            setup: Effect.succeed([
              contribute(runsWatch).around({
                name: 'hold the late follower',
                wrap: next => input =>
                  Stream.unwrap(
                    Effect.flatMap(CurrentInvocation, invocation =>
                      invocation.correlationId === 'delegation-late' ? Deferred.await(release).pipe(Effect.as(next(input))) : Effect.succeed(next(input)),
                    ),
                  ),
              }),
            ]),
          })
          const { parent, child } = yield* session(
            { home },
            Effect.gen(function* () {
              const made = yield* delegated('Delegate quota restart')
              const failed = yield* waitText(made.parent, text => text.includes('### apples — failed'))
              assert.isTrue(Option.isSome(failed), 'the first failure was never reported')
              yield* waitCursor(1)

              return made
            }),
          )
          yield* session(
            { home, plugins: [holdLate] },
            Effect.gen(function* () {
              yield* queueFromToolsCore(child, 'Background job job-r ended with exit code 0: echo restart')
              const said = yield* waitText(child, text => text === 'finished: 3')
              assert.isTrue(Option.isSome(said), 'the child never finished its turn after the restart')
              const ended = yield* completedTurn(child, 'failed-run')
              assert.isTrue(Option.isSome(ended), 'the turn started by tools-core never completed')
              yield* Deferred.succeed(release, undefined)
              const finished = yield* waitText(parent, text => text.includes('went on by itself and finished'))
              assert.isTrue(Option.isSome(finished), 'no finished report came after the restart')
              const texts = yield* parentTexts(parent)
              assert.strictEqual(texts.filter(text => text.includes('went on by itself and finished')).length, 1)
            }),
          )
        }),
      ),
    70_000,
  )

  it.live(
    'stays silent for a completed turn after a report of success, and a brief from the parent still reports once',
    () =>
      inScratch(home =>
        session(
          { home },
          Effect.gen(function* () {
            const { parent, child, firstRun } = yield* delegated('Delegate plain')
            const first = yield* waitText(parent, text => text.includes('### apples — completed'))
            assert.isTrue(Option.isSome(first), 'the first result was never reported')
            yield* queueFromToolsCore(child, 'Background job job-s ended with exit code 0: after success')
            const ended = yield* completedTurn(child, firstRun)
            assert.isTrue(Option.isSome(ended), 'the turn started by tools-core never completed')
            if (Option.isSome(ended)) yield* waitCursor(ended.value.cursor)
            const beforeBrief = yield* parentTexts(parent)
            assert.strictEqual(beforeBrief.filter(text => text.includes('went on by itself and finished')).length, 0)
            yield* brief(parent, child, 'Count the pears')
            const briefed = yield* waitText(parent, text => text.includes('pears: 3'))
            assert.isTrue(Option.isSome(briefed), 'the brief result was never reported')
            const texts = yield* parentTexts(parent)
            assert.strictEqual(texts.filter(text => text.includes('pears: 3')).length, 1)
            assert.strictEqual(texts.filter(text => text.includes('went on by itself and finished')).length, 0)
          }),
        ),
      ),
    70_000,
  )

  it.live(
    'reports a brief from the parent after a failure once, and adds no second report',
    () =>
      inScratch(home =>
        session(
          { home },
          Effect.gen(function* () {
            const { parent, child, firstRun } = yield* delegated('Delegate quota brief')
            const failed = yield* waitText(parent, text => text.includes('### apples — failed'))
            assert.isTrue(Option.isSome(failed), 'the failure was never reported')
            yield* brief(parent, child, 'Count the pears')
            const said = yield* waitText(child, text => text === 'pears: 3')
            assert.isTrue(Option.isSome(said), 'the brief never started a turn that answered')
            const briefed = yield* waitText(parent, text => text.includes('pears: 3'))
            const textsSoFar = yield* parentTexts(parent)
            assert.isTrue(Option.isSome(briefed), `the brief result was never reported: ${textsSoFar.join(' | ')}`)
            const ended = yield* completedTurn(child, firstRun)
            if (Option.isSome(ended)) yield* waitCursor(ended.value.cursor)
            const texts = yield* parentTexts(parent)
            assert.strictEqual(texts.filter(text => text.includes('pears: 3')).length, 1)
            assert.strictEqual(texts.filter(text => text.includes('went on by itself and finished')).length, 0)
          }),
        ),
      ),
    70_000,
  )

  it.live(
    'adds no report when the child told its coordinator itself by mail',
    () =>
      inScratch(home =>
        session(
          { home },
          Effect.gen(function* () {
            const { parent, child, firstRun } = yield* delegated('Delegate quota mail')
            const failed = yield* waitText(parent, text => text.includes('### apples — failed'))
            assert.isTrue(Option.isSome(failed), 'the failure was never reported')
            yield* queueFromToolsCore(child, `Background job job-m ended with exit code 0: mail-parent thread:${parent}`)
            const mailed = yield* waitText(parent, text => text.includes('mailed result: 9'))
            assert.isTrue(Option.isSome(mailed), 'the child mail never reached the coordinator')
            const ended = yield* completedTurn(child, firstRun)
            assert.isTrue(Option.isSome(ended), 'the turn that mailed the coordinator never completed')
            if (Option.isSome(ended)) yield* waitCursor(ended.value.cursor)
            const texts = yield* parentTexts(parent)
            assert.strictEqual(texts.filter(text => text.includes('went on by itself and finished')).length, 0)
          }),
        ),
      ),
    70_000,
  )

  it.live(
    'a mail that starts the child before the sweep gives one more report and starts no resume',
    () =>
      inScratch(home =>
        session(
          { home, limitResume: { enabled: true, afterMinutes: 600, checkEveryMillis: 50 } },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const { parent, child, firstRun } = yield* delegated('Delegate quota mail-before-sweep')
            const promised = yield* waitText(parent, text => text.includes('stopped on a limit, continues by itself at '))
            assert.isTrue(Option.isSome(promised), 'the coordinator was never told the child continues by itself')
            yield* brief(parent, child, 'Count the pears')
            const said = yield* waitText(child, text => text === 'pears: 3')
            assert.isTrue(Option.isSome(said), 'the mail did not start a turn that answered')
            const ended = yield* completedTurn(child, firstRun)
            assert.isTrue(Option.isSome(ended), 'the turn the mail started never completed')
            if (Option.isSome(ended)) yield* waitCursor(ended.value.cursor)
            const finished = yield* waitText(parent, text => text.includes('pears: 3'))
            assert.isTrue(Option.isSome(finished), 'the turn the mail started was never reported')
            const texts = yield* parentTexts(parent)
            assert.strictEqual(texts.filter(text => text.includes('pears: 3')).length, 1)
            assert.strictEqual(texts.filter(text => text.includes('### apples')).length, 2, 'the stop and one result')
            const { messages } = yield* kernel.invoke(messagesList, { thread: child, limit: 100 })
            assert.strictEqual(
              messages.filter(message => textPart(message).startsWith('Your last turn stopped on a limit')).length,
              0,
              'the sweep started a resume after the mail already started the child',
            )
          }),
        ),
      ),
    70_000,
  )

  it.live(
    'names the earlier cancelled turn as cancelled when the child goes on by itself',
    () =>
      inScratch(home =>
        Effect.gen(function* () {
          const reached = yield* Deferred.make<void>()
          const release = yield* Deferred.make<void>()
          const holdWorker = definePlugin({
            id: 'fixture-hold-worker',
            version: '1.0.0',
            setup: Effect.succeed([
              contribute(modelsInvoke).around({
                name: 'hold worker',
                wrap: next => input =>
                  input.system?.includes('WORKER') === true
                    ? Stream.unwrap(Deferred.succeed(reached, undefined).pipe(Effect.andThen(Deferred.await(release)), Effect.as(next(input))))
                    : next(input),
              }),
            ]),
          })
          yield* session(
            { home, plugins: [holdWorker] },
            Effect.gen(function* () {
              const kernel = yield* Kernel
              const { parent, child, firstRun } = yield* delegated('Delegate quota cancelled')
              yield* Deferred.await(reached)
              yield* kernel.invoke(runsStop, { runId: firstRun, reason: 'stopped before it answered' })
              yield* Deferred.succeed(release, undefined)
              const cancelled = yield* waitText(parent, text => text.includes('### apples — cancelled'))
              assert.isTrue(Option.isSome(cancelled), 'the cancelled turn was never reported')
              yield* queueFromToolsCore(child, 'Background job job-c ended with exit code 0: echo cancelled')
              const said = yield* waitText(child, text => text === 'finished: 3')
              assert.isTrue(Option.isSome(said), 'the turn after the cancelled one never finished')
              const ended = yield* completedTurn(child, firstRun)
              assert.isTrue(Option.isSome(ended), 'the turn after the cancelled one never completed')
              if (Option.isSome(ended)) yield* waitCursor(ended.value.cursor)
              const finished = yield* waitText(parent, text => text.includes('went on by itself and finished'))
              assert.isTrue(Option.isSome(finished), 'the coordinator never heard the turn after the cancelled one')
              const text = Option.getOrThrow(finished)
              assert.include(text, 'after its earlier turn was cancelled')
              assert.notInclude(text, 'after its earlier turn failed')
            }),
          )
        }),
      ),
    70_000,
  )
})
