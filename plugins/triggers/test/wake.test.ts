import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { agentLoopPlugin, AgentLoopSettings, agentRun, ThreadSettings } from '@notrecode/agent-loop'
import { withConfigBuiltin } from '@notrecode/config/builtin'
import { CurrentInvocation, type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { contributeEach } from '@notrecode/kernel/contribution'
import { definePlugin, type Plugin } from '@notrecode/kernel/plugin'
import { modelProviderPlugins, modelsPlugin, scriptedModels } from '@notrecode/models'
import type { ModelRequest } from '@notrecode/models/contracts'
import { builtin, local } from '@notrecode/runtime'
import { runsGet, runsStart } from '@notrecode/runs'
import { runKind } from '@notrecode/runs/authoring'
import { type Message, messagesList, messagesSend, messagesWatch, threadsCreate } from '@notrecode/threads/contracts'
import { agent, human } from '@notrecode/kernel-test/invocation'
import { ConfigProvider, Effect, FileSystem, Layer, Option, Queue, Ref, Schema, type Scope, Stream } from 'effect'
import { FetchHttpClient } from 'effect/http'
import { TestClock } from 'effect/testing'
import { expandWake, type Fire, triggersFire, triggersList, triggersPlugin, triggersRun, triggersUpdate, wakeMe } from '../src/index.ts'

const NoConfig = Schema.Struct({})

/** The agent answers what woke it, so the test can read the wake in its reply. */
const echo = (request: ModelRequest) => {
  const last = request.messages.findLast(message => message.role === 'user')
  return { text: [`awake: ${last?.role === 'user' ? last.content : ''}`] }
}

/** A CLI runtime's turn kind (`agent.external.<runtime>`, as agent-runtimes registers Claude Code's): its threads carry no loop route. */
const externalTurns = definePlugin({
  id: 'fixture-external-turns',
  version: '1.0.0',
  setup: Effect.succeed(
    runKind({
      kind: 'agent.external.fixture',
      description: 'A turn an external CLI runtime ran.',
      input: Schema.Struct({}),
      output: Schema.Struct({}),
      startOperation: agentRun.id,
      run: () => Effect.succeed({}),
    }),
  ),
})

const session = <A, E>(home: string, use: Effect.Effect<A, E, Kernel | Scope.Scope>, plugins: ReadonlyArray<Plugin> = []) => {
  const extra = [
    builtin({
      id: 'models',
      description: 'Scripted models.',
      enabledByDefault: true,
      config: NoConfig,
      // Anthropic is loaded with no account: a model of it is one nothing here can serve.
      plugins: () => [
        modelsPlugin(),
        scriptedModels({ turns: Array.from({ length: 10 }, () => echo) }),
        ...modelProviderPlugins({}, FetchHttpClient.layer).filter(plugin => plugin.id === 'models-anthropic'),
      ],
    }),
    builtin({
      id: 'agent-loop',
      description: 'Native agent loop.',
      enabledByDefault: true,
      // Its settings declare the thread-scoped keys (`agent-loop.modelRoute`) config.set may write for a thread.
      config: AgentLoopSettings,
      threadSettings: ThreadSettings.fields,
      threadOnlySettings: ThreadSettings.threadOnlyFields,
      plugins: () => [
        agentLoopPlugin({
          defaultModel: 'scripted/default',
          agents: [
            { id: 'default', tools: [] },
            { id: 'reviewer', model: 'scripted/default', tools: [] },
            { id: 'writer', model: 'scripted/default', tools: [] },
          ],
        }),
      ],
    }),
  ]
  const runtime = local({
    project: null,
    pluginLoad: 'off',
    builtins: distribution => withConfigBuiltin([...distribution.filter(entry => !['triggers', 'delegation', 'config'].includes(entry.id)), ...extra]),
    plugins: [triggersPlugin({ reconcileInterval: '1 minute' }), externalTurns, ...plugins],
  })
  const environment = Layer.mergeAll(NodeServices.layer, ConfigProvider.layer(ConfigProvider.fromEnv({ env: { NOTRECODE_HOME: home } })))
  return use.pipe(Effect.scoped, Effect.provide(runtime.pipe(Layer.provide(environment))), Effect.provideService(CurrentInvocation, alice))
}

const alice = human('alice', { correlationId: 'test' })
const automation: Invocation = { participant: { id: 'trigger:nightly', kind: 'automation' }, scope: {}, correlationId: 'wake-test' }
const textOf = (message: Message) => message.parts.flatMap(part => (part._tag === 'Text' ? [part.text] : [])).join('\n')

describe('wake', () => {
  for (const verdict of ['pushed', 'refused'])
    it.effect(
      `a landing wake queues the next ${verdict} verdict once, even across a restart`,
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-landing-wake-' })
          const fleet = { ledger: `${home}/ledger.tsv`, queue: `${home}/queue` }
          const config = { plugins: { builtin: { 'integration-queue': { enabled: true, config: { paused: true, fleet } } } } }
          yield* fs.writeFileString(`${home}/config.json`, JSON.stringify(config))
          yield* fs.writeFileString(fleet.queue, 'abcdef123456 l-test\n')
          const old = '1\t2026-12-10 10:00:00\tl-test\trefused\told failure\n'
          yield* fs.writeFileString(fleet.ledger, old)
          const id = yield* session(
            home,
            Effect.gen(function* () {
              const kernel = yield* Kernel
              const thread = yield* kernel.invoke(threadsCreate, { title: 'waiting' })
              const result = yield* kernel.invoke(wakeMe, { threadId: thread.id, on: 'landing', target: 'l-test' })
              assert.isTrue(result.trigger.once)

              return thread.id
            }),
          )
          const other = '2\t2026-12-10 10:00:01\tl-other\tpushed\twrong bookmark\n'
          const attempts = `3\t2026-12-10 10:00:02\tl-test\t${verdict}\tgate=tests\n4\t2026-12-10 10:00:03\tl-test\trefused\tsecond\n`
          yield* fs.writeFileString(fleet.ledger, `${old}${other}${attempts}`)
          yield* session(
            home,
            Effect.gen(function* () {
              const kernel = yield* Kernel
              const fires = yield* Queue.unbounded<Fire>()
              yield* Effect.forkScoped(Stream.runForEach(kernel.stream(triggersRun, {}), fire => Queue.offer(fires, fire)))
              yield* TestClock.adjust('1 second')
              const fire = yield* Queue.take(fires)
              assert.strictEqual(fire.outcome, 'fired', fire.reason)
              assert.include(fire.reason, `l-test ${verdict}`)
              const [trigger] = yield* kernel.invoke(triggersList, {})
              assert.isFalse(trigger?.enabled)
              // The fire is reported before its wake message is written: wait on that write, not on time.
              const woken = yield* kernel.stream(messagesWatch, { thread: id }).pipe(
                Stream.flatMap(event => Stream.fromIterable(event._tag === 'Snapshot' ? event.messages : [event.message])),
                Stream.map(textOf),
                Stream.filter(text => text.includes(`l-test ${verdict}`)),
                Stream.runHead,
              )
              assert.isTrue(Option.isSome(woken))
              assert.isTrue(Option.isNone(yield* Queue.poll(fires)), 'the second attempt must not wake a one-shot trigger')
            }),
          )
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
      // Boots the local runtime twice on one SQLite home and runs a scripted turn in between; 7.3 s measured on a loaded fleet host.
      30_000,
    )

  it.effect(
    'a landing wake retires on a cancel, and one armed after its bookmark settled takes that verdict',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-landing-final-' })
        const fleet = { ledger: `${home}/ledger.tsv`, queue: `${home}/queue` }
        const config = { plugins: { builtin: { 'integration-queue': { enabled: true, config: { paused: true, fleet } } } } }
        yield* fs.writeFileString(`${home}/config.json`, JSON.stringify(config))
        yield* fs.writeFileString(fleet.queue, '')
        const landed = '1\t2026-12-10 10:00:00\tl-done\tpushed\tsha=abc\n'
        yield* fs.writeFileString(fleet.ledger, landed)
        yield* session(
          home,
          Effect.gen(function* () {
            const kernel = yield* Kernel
            for (const target of ['l-done', 'l-drop']) {
              const thread = yield* kernel.invoke(threadsCreate, { title: target })
              yield* kernel.invoke(wakeMe, { threadId: thread.id, on: 'landing', target })
            }
            const fires = yield* Queue.unbounded<Fire>()
            yield* Effect.forkScoped(Stream.runForEach(kernel.stream(triggersRun, {}), fire => Queue.offer(fires, fire)))
            yield* TestClock.adjust('1 second')
            const done = yield* Queue.take(fires)
            assert.strictEqual(done.outcome, 'fired', done.reason)
            assert.include(done.reason, 'l-done pushed')
            yield* fs.writeFileString(fleet.ledger, `${landed}2\t2026-12-10 10:00:01\tl-drop\tcancelled\tdropped\n`)
            yield* TestClock.adjust('30 seconds')
            const dropped = yield* Queue.take(fires)
            assert.strictEqual(dropped.outcome, 'fired', dropped.reason)
            assert.include(dropped.reason, 'l-drop cancelled')
            const triggers = yield* kernel.invoke(triggersList, {})
            assert.deepStrictEqual(
              triggers.map(trigger => trigger.enabled),
              [false, false],
            )
          }),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000,
  )

  it.effect(
    'landing wakes share one ledger read: a waiting trigger reads its own bookmark only when a new verdict names it',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-landing-shared-' })
        const fleet = { ledger: `${home}/ledger.tsv`, queue: `${home}/queue` }
        const config = { plugins: { builtin: { 'integration-queue': { enabled: true, config: { paused: true, fleet } } } } }
        yield* fs.writeFileString(`${home}/config.json`, JSON.stringify(config))
        yield* fs.writeFileString(fleet.queue, '')
        const old = '1\t2026-12-10 10:00:00\tl-old\trefused\told failure\n'
        yield* fs.writeFileString(fleet.ledger, old)
        const reads = yield* Ref.make<ReadonlyArray<string>>([])
        const decodeRead = Schema.decodeUnknownSync(Schema.Struct({ bookmark: Schema.optionalKey(Schema.String) }))
        const counter = definePlugin({
          id: 'fixture-landing-reads',
          version: '1.0.0',
          setup: Effect.succeed([
            contributeEach({
              select: operation => operation.id === 'landing.history',
              build: () => ({
                phase: 'around',
                name: 'count',
                wrap: next => input => {
                  const result = next(input)

                  return Effect.isEffect(result)
                    ? Effect.andThen(
                        Ref.update(reads, all => [...all, decodeRead(input).bookmark ?? '*']),
                        result,
                      )
                    : result
                },
              }),
            }),
          ]),
        })
        const bookmarks = ['l-a', 'l-b', 'l-c', 'l-d', 'l-e']
        yield* session(
          home,
          Effect.gen(function* () {
            const kernel = yield* Kernel
            for (const bookmark of bookmarks) {
              const thread = yield* kernel.invoke(threadsCreate, { title: bookmark })
              yield* kernel.invoke(wakeMe, { threadId: thread.id, on: 'landing', target: bookmark })
            }
            const fires = yield* Queue.unbounded<Fire>()
            yield* Effect.forkScoped(Stream.runForEach(kernel.stream(triggersRun, {}), fire => Queue.offer(fires, fire)))
            yield* Ref.set(reads, [])
            for (let tick = 0; tick < 6; tick++) yield* TestClock.adjust('30 seconds')
            const waiting = yield* Ref.get(reads)
            assert.deepStrictEqual(
              waiting.filter(bookmark => bookmark !== '*').toSorted(),
              bookmarks,
              'three idle minutes read each bookmark once, on its first tick',
            )
            assert.isAtMost(waiting.length, bookmarks.length + 14, 'the idle polls share one read per 15 seconds')

            yield* fs.writeFileString(fleet.ledger, `${old}2\t2026-12-10 10:00:01\tl-c\tpushed\tgate=tests\n`)
            yield* Ref.set(reads, [])
            yield* TestClock.adjust('30 seconds')
            const fire = yield* Queue.take(fires)
            assert.strictEqual(fire.outcome, 'fired', fire.reason)
            assert.include(fire.reason, 'l-c pushed')
            assert.deepStrictEqual(
              (yield* Ref.get(reads)).filter(bookmark => bookmark !== '*'),
              ['l-c'],
              'only the bookmark the new verdict names is read again',
            )
          }),
          [counter],
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000,
  )

  it.effect(
    'wake.me on a timer survives a restart: the next process wakes the agent when the deadline passes',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-wake-' })
        const created = yield* session(
          home,
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const thread = yield* kernel.invoke(threadsCreate, { title: 'remind me' })
            // The person's first turn picks what the thread runs on (the installation's model); the wake reuses it.
            yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'deploying now' }] })
            yield* kernel.invoke(agentRun, { threadId: thread.id, wait: true })
            const woken = yield* kernel.invoke(wakeMe, { threadId: thread.id, on: 'timer', target: '30m', message: 'Time to check the deploy.' })

            return { thread, woken }
          }),
        )
        assert.strictEqual(created.woken.summary, `wake ${created.thread.id} on timer 30m: after 30 minutes (once) → wakes ${created.thread.id}`)

        // A new process: the supervisor reads the trigger back and sleeps until createdAt + 30 minutes.
        const reply = yield* session(
          home,
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const fires = yield* Queue.unbounded<Fire>()
            yield* Effect.forkScoped(Stream.runForEach(kernel.stream(triggersRun, {}), fire => Queue.offer(fires, fire)))
            yield* TestClock.adjust('29 minutes')
            assert.isTrue(Option.isNone(yield* Queue.poll(fires)), 'nothing fires before the deadline')
            yield* TestClock.adjust('1 minute')
            const fire = yield* Queue.take(fires)
            assert.deepStrictEqual([fire.outcome, fire.reason], ['fired', 'timer: 30 minutes elapsed'])
            const [trigger] = yield* kernel.invoke(triggersList, {})
            assert.deepStrictEqual([trigger?.enabled, trigger?.fires], [false, 1], 'a one-shot timer disables itself after firing')
            return yield* kernel.stream(messagesWatch, { thread: created.thread.id }).pipe(
              Stream.flatMap(event => Stream.fromIterable(event._tag === 'Snapshot' ? event.messages : [event.message])),
              Stream.filter(message => message.author.kind === 'agent' && textOf(message).startsWith('awake: Time')),
              Stream.runHead,
              Effect.map(Option.getOrThrow),
            )
          }),
        )
        assert.strictEqual(textOf(reply), 'awake: Time to check the deploy.\n\nScheduled run date: 1970-01-01T00:30:00.000Z')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Boots the local runtime twice on one SQLite home, with the config built-in: near 30 s at load 30.
    60_000,
  )

  it.effect('a wake whose turn cannot start posts nothing to the thread and records why in the fire', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-wake-' })
      yield* session(
        home,
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'wake an absent agent' })
          const woken = yield* kernel.invoke(wakeMe, { threadId: thread.id, on: 'timer', target: '30m', agent: 'ghost', message: 'Check the deploy.' })
          const fire = yield* kernel.invoke(triggersFire, { id: woken.trigger.id })
          assert.strictEqual(fire.outcome, 'failed')
          assert.include(fire.reason, 'the Wake action failed')
          const page = yield* kernel.invoke(messagesList, { thread: thread.id })
          assert.deepStrictEqual(page.messages.map(textOf), [], 'no turn started, so the wake left no message behind')
        }),
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('a wake that names no model, on a thread nothing picked one for, is refused when no creator route fills it', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-wake-' })
      yield* session(
        home,
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'no model yet' })
          // Council 2026-12-15: an automation has no route of its own to give the thread, so its wake is refused.
          const refused = yield* Effect.flip(
            kernel.invoke(wakeMe, { threadId: thread.id, on: 'timer', target: '30m', message: 'Check the deploy.' }).pipe(withInvocation(automation)),
          )
          assert.strictEqual(refused._tag, 'InvalidTrigger')
          assert.include(refused.message, 'names no agent or model')
          assert.include(refused.hint, "pick a model in that thread's composer")
          const named = yield* kernel.invoke(wakeMe, { threadId: thread.id, on: 'timer', target: '30m', model: 'scripted/default', message: 'Check it.' })
          const fire = yield* kernel.invoke(triggersFire, { id: named.trigger.id })
          assert.strictEqual(fire.outcome, 'fired', 'a wake that names its model runs on it')
        }),
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect("an agent's landing wake on a thread an external runtime serves queues there with no route, agent or model", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-wake-' })
      const fleet = { ledger: `${home}/ledger.tsv`, queue: `${home}/queue` }
      const config = { plugins: { builtin: { 'integration-queue': { enabled: true, config: { paused: true, fleet } } } } }
      yield* fs.writeFileString(`${home}/config.json`, JSON.stringify(config))
      yield* fs.writeFileString(fleet.queue, 'abcdef123456 l-test\n')
      yield* fs.writeFileString(fleet.ledger, '')
      yield* session(
        home,
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'claude code child' })
          // Incident 2026-12-18: a Claude Code child had no route, so the no-model wake was refused for that, and a named model for queueing.
          yield* kernel.invoke(runsStart, { kind: 'agent.external.fixture', input: {}, threadId: thread.id })
          const child = agent('claude-code', { scope: { thread: thread.id } })
          const woken = yield* kernel.invoke(wakeMe, { threadId: thread.id, on: 'landing', target: 'l-test' }).pipe(withInvocation(child))
          assert.isTrue(woken.trigger.once)
          const native = yield* kernel.invoke(threadsCreate, { title: 'no route' })
          const refused = yield* Effect.flip(kernel.invoke(wakeMe, { threadId: native.id, on: 'landing', target: 'l-test' }).pipe(withInvocation(child)))
          assert.include(refused.message, 'has none to run on')
          assert.notInclude(refused.hint, '`model`', 'a queued wake cannot name a model, so the hint must not ask for one')
        }),
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect("a CLI's own wake on the thread it serves, naming no agent or model, runs on that CLI", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-wake-' })
      yield* session(
        home,
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'claude code child' })
          yield* kernel.invoke(runsStart, { kind: 'agent.external.fixture', input: {}, threadId: thread.id })
          const cli = agent('claude-code', { scope: { thread: thread.id } })
          // Incident 2026-12-20: refused here, the child named `anthropic/…` as the hint asked, and every fire ran the native loop with no account.
          const woken = yield* kernel
            .invoke(wakeMe, { threadId: thread.id, on: 'timer', target: '30m', message: 'Check the triage.' })
            .pipe(withInvocation(cli))
          assert.deepInclude(woken.trigger.action, { _tag: 'Wake', agent: 'fixture' })
          assert.notProperty(woken.trigger.action, 'model')
        }),
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect("a CLI's own wake naming a bare model runs that model on the CLI that serves the thread", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-wake-' })
      yield* session(
        home,
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'claude code child' })
          yield* kernel.invoke(runsStart, { kind: 'agent.external.fixture', input: {}, threadId: thread.id })
          const cli = agent('claude-code', { scope: { thread: thread.id } })
          const woken = yield* kernel
            .invoke(wakeMe, { threadId: thread.id, on: 'timer', target: '30m', message: 'Check the triage.', model: 'claude-opus-5-5' })
            .pipe(withInvocation(cli))
          assert.deepInclude(woken.trigger.action, { _tag: 'Wake', model: 'fixture/claude-opus-5-5' })
          assert.notProperty(woken.trigger.action, 'agent')
        }),
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect("a CLI's own wake naming a native provider's model runs that model on the CLI that serves the thread", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-wake-' })
      yield* session(
        home,
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'claude code child' })
          yield* kernel.invoke(runsStart, { kind: 'agent.external.fixture', input: {}, threadId: thread.id })
          const cli = agent('claude-code', { scope: { thread: thread.id } })
          // Incident 2026-12-20 (trg_f93f3598, third time): the child copied `anthropic/…` from its earlier wakes, and the fire failed with no anthropic account.
          const woken = yield* kernel
            .invoke(wakeMe, { threadId: thread.id, on: 'timer', target: '30m', message: 'Check the triage.', model: 'anthropic/claude-opus-5-5' })
            .pipe(withInvocation(cli))
          assert.deepInclude(woken.trigger.action, { _tag: 'Wake', model: 'fixture/claude-opus-5-5' })
        }),
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('a wake or trigger update naming a model no account here serves is refused with the fix, and one an account serves is kept', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-wake-' })
      yield* session(
        home,
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'no anthropic account' })
          const unserved = { threadId: thread.id, on: 'timer', target: '30m', message: 'Check it.', model: 'anthropic/claude-opus-5-5' } as const
          const refused = yield* Effect.flip(kernel.invoke(wakeMe, unserved))
          assert.strictEqual(refused._tag, 'InvalidTrigger')
          assert.include(refused.message, 'no anthropic account here can serve anthropic/claude-opus-5-5')
          assert.include(refused.hint, 'ANTHROPIC_API_KEY')
          assert.deepStrictEqual(yield* kernel.invoke(triggersList, {}), [], 'a refused wake stores no trigger')

          const kept = yield* kernel.invoke(wakeMe, { ...unserved, model: 'scripted/default' })
          assert.deepInclude(kept.trigger.action, { _tag: 'Wake', model: 'scripted/default' })
          const update = {
            id: kept.trigger.id,
            action: { _tag: 'Wake', threadId: thread.id, message: 'Check it.', model: 'anthropic/claude-opus-5-5' },
          } as const
          const updateRefused = yield* Effect.flip(kernel.invoke(triggersUpdate, update))
          assert.include(updateRefused.message, 'no anthropic account here can serve')
          const [stored] = yield* kernel.invoke(triggersList, {})
          assert.deepInclude(stored?.action, { model: 'scripted/default' }, 'a refused update leaves the trigger as it was')
        }),
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect("a person's wake on a thread with no route fills it from Use for new threads", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-wake-' })
      yield* session(
        home,
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'no model yet' })
          yield* kernel.invoke(wakeMe, { threadId: thread.id, on: 'timer', target: '30m', message: 'Check the deploy.' })
          const route = yield* kernel.invokeEncoded('config.resolve', { key: 'agent-loop.modelRoute', threadId: thread.id })
          assert.include(JSON.stringify(route), '"model":"scripted/default"')
          assert.include(JSON.stringify(route), '"source":"thread"')
        }),
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect("a wake runs on the thread's route, not on the model the thread's last turn ran on", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-wake-' })
      yield* session(
        home,
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'route' })
          yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'first' }] })
          yield* kernel.invoke(agentRun, { threadId: thread.id, model: 'scripted/a', wait: true })
          // Council 2026-12-15: the thread route is a wake's only source; a pick made since the last turn wins.
          const route = { model: 'scripted/b', account: null, effort: null }
          yield* kernel.invokeEncoded('config.set', { key: 'agent-loop.modelRoute', value: route, scope: 'thread', thread: thread.id })
          const woken = yield* kernel.invoke(wakeMe, { threadId: thread.id, on: 'timer', target: '30m', message: 'Check the deploy.' })
          const fire = yield* kernel.invoke(triggersFire, { id: woken.trigger.id })
          assert.strictEqual(fire.outcome, 'fired')
          const started = Schema.decodeUnknownSync(Schema.Struct({ runId: Schema.String }))(fire.result)
          const input = (yield* kernel.invoke(runsGet, { runId: started.runId })).input
          assert.include(JSON.stringify(input), '"model":"scripted/b"')
        }),
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect(
    'a wake on a thread whose remembered route was lost fails and disables its trigger, never running on another',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-wake-' })
        yield* session(
          home,
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const thread = yield* kernel.invoke(threadsCreate, { title: 'lost route' })
            // Its account was removed since the thread picked it: no account pays for that route here any more.
            const route = { model: 'scripted/default', account: 'gone', effort: null }
            yield* kernel.invokeEncoded('config.set', { key: 'agent-loop.modelRoute', value: route, scope: 'thread', thread: thread.id })
            const woken = yield* kernel.invoke(wakeMe, { threadId: thread.id, on: 'timer', target: '30m', message: 'Check the deploy.' })
            const fires = yield* Queue.unbounded<Fire>()
            yield* Effect.forkScoped(Stream.runForEach(kernel.stream(triggersRun, {}), fire => Queue.offer(fires, fire)))
            yield* TestClock.adjust('30 minutes')
            const fire = yield* Queue.take(fires)
            assert.strictEqual(fire.outcome, 'failed')
            assert.include(fire.reason, 'never swapped for another')
            const trigger = (yield* kernel.invoke(triggersList, {})).find(entry => entry.id === woken.trigger.id)
            assert.strictEqual(trigger?.enabled, false, 'it fires again only once a person picks a route')
          }),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Boots the local runtime with the config built-in and the supervisor: near 20 s at load 40.
    60_000,
  )

  it.effect("a wake runs the thread's agent, not the agent the thread's last turn ran", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-wake-' })
      yield* session(
        home,
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'agent' })
          yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'first' }] })
          yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'reviewer', wait: true })
          // Owner 2026-12-15: the thread's agent is a wake's only agent unless the wake names one; a pick made since wins.
          yield* kernel.invokeEncoded('config.set', { key: 'agent-loop.agent', value: 'writer', scope: 'thread', thread: thread.id })
          const woken = yield* kernel.invoke(wakeMe, { threadId: thread.id, on: 'timer', target: '30m', message: 'Check the deploy.' })
          const fire = yield* kernel.invoke(triggersFire, { id: woken.trigger.id })
          const started = Schema.decodeUnknownSync(Schema.Struct({ runId: Schema.String }))(fire.result)
          assert.include(JSON.stringify((yield* kernel.invoke(runsGet, { runId: started.runId })).input), '"agent":"writer"')
        }),
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it('a name cut right after a space ends without it: a stored name with one fails every trigger list', () => {
    const lead = 'wake t1 on poll '
    const command = 'x'.repeat(119 - lead.length)
    const expanded = expandWake({ on: 'poll', target: `${command} tail` }, 't1')
    assert.strictEqual(expanded._tag === 'Spec' ? expanded.spec.name : expanded.message, `${lead}${command}`)
  })

  it('expands every `wake … on …` form into one trigger spec', () => {
    const spec = (input: Parameters<typeof expandWake>[0]) => {
      const expanded = expandWake(input, 't1')
      return expanded._tag === 'Spec' ? { source: expanded.spec.source, once: expanded.spec.once } : { invalid: expanded.message }
    }
    assert.deepStrictEqual(spec({ on: 'landing', target: ' ' }), { invalid: 'wake on landing needs a target: a fleet bookmark' })
    assert.deepStrictEqual(spec({ on: 'landing', target: 'l-test', agent: 'other' }), { invalid: 'a queued verdict runs on the thread’s own agent and route' })
    assert.deepStrictEqual(spec({ on: 'landing', target: 'l-test', model: 'scripted/default' }), {
      invalid: 'a queued verdict runs on the thread’s own agent and route',
    })
    assert.deepStrictEqual(spec({ on: 'timer', target: '30m' }), { source: { type: 'timer', config: { after: '30m' } }, once: true })
    assert.deepStrictEqual(spec({ on: 'timer', every: '1h' }), { source: { type: 'timer', config: { every: '1h' } }, once: undefined })
    assert.deepStrictEqual(spec({ on: 'pr', target: 'astahmer/notrecode#12', event: 'merged' }), {
      source: { type: 'github.pr', config: { repo: 'astahmer/notrecode', number: 12, every: '1m', events: ['merged'] } },
      once: true,
    })
    assert.deepStrictEqual(spec({ on: 'script', target: './check.sh' }), { source: { type: 'script', config: { command: './check.sh' } }, once: undefined })
    assert.deepStrictEqual(spec({ on: 'run', target: 'r1,r2' }), {
      source: { type: 'run', config: { runIds: ['r1', 'r2'], states: ['completed', 'failed', 'cancelled'] } },
      once: true,
    })
    assert.deepStrictEqual(spec({ on: 'thread', target: 't1' }), {
      source: { type: 'thread', config: { threadId: 't1', authors: ['human'] } },
      once: undefined,
    })
    assert.deepStrictEqual(spec({ on: 'process', target: 'web', match: 'ready' }), {
      source: { type: 'process', config: { name: 'web', on: 'output', match: 'ready' } },
      once: false,
    })
    assert.deepStrictEqual(spec({ on: 'event', target: 'mcp:github', event: 'notifications/resources/updated' }), {
      source: { type: 'event', config: { sources: ['mcp:github'], types: ['notifications/resources/updated'] } },
      once: undefined,
    })
    assert.deepStrictEqual(spec({ on: 'pr', target: 'notrecode#12' }), { invalid: 'cannot read "notrecode#12" as owner/repo#number' })
    assert.deepStrictEqual(spec({ on: 'webhook', target: 'github' }), { invalid: 'wake on webhook needs a secret reference' })
    assert.deepStrictEqual(spec({ on: 'timer', target: 'soon' }), { invalid: 'cannot read "soon" as a delay or an instant' })
  })
})
