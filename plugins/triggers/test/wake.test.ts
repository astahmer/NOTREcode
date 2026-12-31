import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { AgentLoopFailure, agentLoopPlugin, AgentLoopSettings, agentRun, ThreadSettings } from '@notrecode/agent-loop'
import { withConfigBuiltin } from '@notrecode/config/builtin'
import { CurrentInvocation, type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { contribute, contributeEach } from '@notrecode/kernel/contribution'
import { definePlugin, type Plugin } from '@notrecode/kernel/plugin'
import { modelProviderPlugins, modelsPlugin, scriptedModels } from '@notrecode/models'
import type { ModelRequest } from '@notrecode/models/contracts'
import { builtin, local } from '@notrecode/runtime'
import { onlyBuiltins } from '@notrecode/runtime/testing'
import { runsGet, runsList, runsStart } from '@notrecode/runs'
import { runKind } from '@notrecode/runs/authoring'
import { type Message, messagesList, messagesSend, messagesWatch, threadsCreate, threadsLink } from '@notrecode/threads/contracts'
import { threadsCounts, threadsFacts, threadsPlacementFacts } from '@notrecode/threads/facts'
import { agent, human } from '@notrecode/kernel-test/invocation'
import { ConfigProvider, Effect, FileSystem, Latch, Layer, Option, Queue, Ref, Schema, type Scope, Stream } from 'effect'
import { FetchHttpClient } from 'effect/http'
import { TestClock } from 'effect/testing'
import {
  expandWake,
  type Fire,
  triggersCreate,
  triggersDisable,
  triggersEnable,
  triggersRunNow,
  triggersList,
  triggersPlugin,
  triggersRun,
  triggersUpdate,
  wakeMe,
} from '../src/index.ts'

const NoConfig = Schema.Struct({})

/** The agent answers what woke it, so the test can read the wake in its reply. */
const echo = (request: ModelRequest) => {
  const last = request.messages.findLast(message => message.role === 'user')
  return { text: [`awake: ${last?.role === 'user' ? last.content : ''}`] }
}

/** A CLI runtime's turn kind (`agent.external.<runtime>`, as agent-runtimes registers Claude Code's): its threads carry no loop route. */
const externalTurns = (runtime: string) =>
  definePlugin({
    id: `${runtime}-external-turns`,
    version: '1.0.0',
    setup: Effect.succeed(
      runKind({
        kind: `agent.external.${runtime}`,
        description: 'A turn an external CLI runtime ran.',
        input: Schema.Struct({}),
        output: Schema.Struct({}),
        startOperation: agentRun.id,
        run: () => Effect.succeed({}),
      }),
    ),
  })

/** Refuses every turn as a deleted saved agent does, to prove the wake keeps its text and switches the trigger off. */
const savedAgentGone = definePlugin({
  id: 'fixture-saved-agent-gone',
  version: '1.0.0',
  setup: Effect.succeed([
    contribute(agentRun).around({
      name: 'saved-agent-gone',
      band: 'policy',
      wrap: () => () =>
        Effect.fail(
          new AgentLoopFailure({
            message: 'the agent gone of this thread was deleted, so the turn was not started. Choose another agent for this thread',
            hint: "Pick one in the composer's agent select. Messages already in the thread are read by the next turn; a queued message goes out with Send now.",
            refusal: 'saved-agent',
          }),
        ),
    }),
  ]),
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
  const booted = onlyBuiltins(['threads', 'runs', 'usage', 'integration-queue'])
  const runtime = local({
    project: null,
    pluginLoad: 'off',
    builtins: distribution => withConfigBuiltin([...booted.entries(distribution), ...extra]),
    plugins: [triggersPlugin({ reconcileInterval: '1 minute' }), externalTurns('fixture'), ...plugins],
  })
  const environment = Layer.mergeAll(NodeServices.layer, ConfigProvider.layer(ConfigProvider.fromEnv({ env: { NOTRECODE_HOME: home } })))
  return use.pipe(Effect.scoped, Effect.provide(runtime.pipe(Layer.provide(environment))), Effect.provideService(CurrentInvocation, alice), booted.named)
}

const alice = human('alice', { correlationId: 'test' })
const automation: Invocation = { participant: { id: 'trigger:nightly', kind: 'automation' }, scope: {}, correlationId: 'wake-test' }
const decodePlaceInput = Schema.decodeUnknownSync(Schema.Struct({ name: Schema.String, commit: Schema.optionalKey(Schema.String) }))
/** `landing.place` out of a table: the change a name or a commit stands for, nowhere when the table lacks it. */
const placeIn = (
  places: Readonly<Record<string, { readonly main: string | null; readonly lines: ReadonlyArray<string> }>>,
  asked: { readonly name: string; readonly commit?: string },
) => {
  const commit = asked.commit ?? asked.name
  const place = places[commit]

  return place === undefined ? { commit: null, title: null, main: null, lines: [] } : { commit, title: 'feat: a change', ...place }
}
type Places = Parameters<typeof placeIn>[0]
/**
 * The landing reads of a session: `places` answers `landing.place`, `beforeQueue` runs ahead of each read of the open lines,
 * and `next` takes a fire while it moves the clock only when no ledger read, which is real, is in flight.
 */
const landingReads = Effect.fn('fixture landing reads')(function* (initial: Places) {
  const places = yield* Ref.make(initial)
  const beforeQueue = yield* Ref.make<Effect.Effect<void>>(Effect.void)
  const reading = yield* Ref.make(0)
  const quiet = yield* Latch.make(true)
  const finished = Effect.flatMap(
    Ref.updateAndGet(reading, count => count - 1),
    count => (count === 0 ? quiet.open : Effect.void),
  )
  const started = Effect.andThen(
    Ref.update(reading, count => count + 1),
    quiet.close,
  )
  const plugin = definePlugin({
    id: 'fixture-landing-in-flight',
    version: '1.0.0',
    setup: Effect.succeed([
      contributeEach({
        select: operation => ['landing.history', 'landing.queue', 'landing.place'].includes(operation.id),
        build: operation => ({
          phase: 'around',
          name: 'in-flight',
          wrap: next => input => {
            if (operation.id === 'landing.place') return Effect.map(Ref.get(places), all => placeIn(all, decodePlaceInput(input)))
            const result = next(input)
            if (!Effect.isEffect(result)) return result
            const first = operation.id === 'landing.queue' ? Effect.flatten(Ref.get(beforeQueue)) : Effect.void

            return Effect.acquireUseRelease(
              started,
              () => Effect.andThen(first, result),
              () => finished,
            )
          },
        }),
      }),
    ]),
  })
  const next = Effect.fn('fixture next fire')(function* (fires: Queue.Queue<Fire>) {
    while (true) {
      const fire = yield* Queue.poll(fires)
      if (Option.isSome(fire)) {
        assert.strictEqual(fire.value.outcome, 'fired', fire.value.reason)

        return fire.value.reason
      }
      yield* quiet.await
      yield* TestClock.adjust('10 seconds')
      yield* Effect.yieldNow
    }
  })

  return { places, beforeQueue, plugin, quiet, next }
})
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
        const landed = '1\t2026-12-10 10:00:00\tl-done\tpushed\tsha=abc\n2\t2026-12-10 10:00:00\tl-drop\tqueued\tby=lead\n'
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
    'a landing wait follows its change past the name: refused for a name nothing has, woken when it lands in another line, and when no line has it',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-landing-follow-' })
        // Where git finds each commit is proven on a real repository in landed-elsewhere.test.ts; here only the answers move.
        const regrouped = 'a'.repeat(40)
        const dropped = 'b'.repeat(40)
        const landed = 'c'.repeat(40)
        const main = 'd'.repeat(40)
        const reads = yield* landingReads({
          [regrouped]: { main: null, lines: ['l-lead'] },
          [dropped]: { main: null, lines: [] },
          [landed]: { main: null, lines: [] },
        })
        const fleet = { ledger: `${home}/ledger.tsv`, queue: `${home}/queue` }
        const config = { plugins: { builtin: { 'integration-queue': { enabled: true, config: { paused: true, fleet } } } } }
        yield* fs.writeFileString(`${home}/config.json`, JSON.stringify(config))
        yield* fs.writeFileString(fleet.queue, '')
        const queued = '1\t2026-12-10 10:00:00\tl-lead\tqueued\tby=lead\n'
        yield* fs.writeFileString(fleet.ledger, queued)
        yield* session(
          home,
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const thread = yield* kernel.invoke(threadsCreate, { title: 'waiting' })
            const wait = (target: string) => kernel.invoke(wakeMe, { threadId: thread.id, on: 'landing', target })

            const refused = yield* Effect.flip(wait('l-nobody-queued'))
            assert.include(refused.message, 'No landing line is called "l-nobody-queued"')
            assert.include(refused.hint, 'pass its commit id')
            assert.lengthOf(yield* kernel.invoke(triggersList, {}), 0, 'a refused wait leaves no trigger')

            for (const target of [regrouped, dropped, landed]) yield* wait(target)
            const fires = yield* Queue.unbounded<Fire>()
            yield* Effect.forkScoped(Stream.runForEach(kernel.stream(triggersRun, {}), fire => Queue.offer(fires, fire)))

            // The lead lands `landed` on main under a commit of its own, in a line this thread never heard of.
            yield* Ref.update(reads.places, all => ({ ...all, [landed]: { main, lines: [] } }))
            yield* fs.writeFileString(fleet.ledger, `${queued}2\t2026-12-10 10:01:00\tl-other\tpushed\t(git batch of 1) ${main}\n`)
            const told = [yield* reads.next(fires), yield* reads.next(fires)]
            const first = told.find(reason => reason.includes(landed)) ?? ''
            assert.include(first, `${landed} pushed ${main}`)
            assert.include(first, 'landed in another line')

            // In no line for half an hour, `dropped` says so; `regrouped` is held by the line of the lead and waits on.
            const second = told.find(reason => reason.includes(dropped)) ?? ''
            assert.include(second, `${dropped} unqueued`)
            assert.include(second, 'in no landing line and not on main')
            assert.strictEqual(yield* Queue.size(fires), 0, 'a change an open line holds keeps waiting')
          }),
          [reads.plugin],
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000,
  )

  it.effect(
    'a one-time landing trigger whose filter drops the last verdict ends: a waiting thread is told, any other action does not run',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-landing-filter-' })
        const reads = yield* landingReads({ 'l-mine': { main: null, lines: [] } })
        const fleet = { ledger: `${home}/ledger.tsv`, queue: `${home}/queue` }
        const config = { plugins: { builtin: { 'integration-queue': { enabled: true, config: { paused: true, fleet } } } } }
        yield* fs.writeFileString(`${home}/config.json`, JSON.stringify(config))
        yield* fs.writeFileString(fleet.queue, '')
        // Cancelled before the triggers were made, as on 24 December: they read that verdict, and their filter drops it.
        yield* fs.writeFileString(fleet.ledger, '1\t2026-12-10 10:00:00\tl-mine\tcancelled\tby lead\n')
        yield* session(
          home,
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const thread = yield* kernel.invoke(threadsCreate, { title: 'waiting' })
            const filtered = {
              source: { type: 'landing', config: { bookmark: 'l-mine' } },
              where: [{ path: 'data.verdict', in: ['pushed', 'refused'] }],
            }
            yield* kernel.invoke(triggersCreate, {
              ...filtered,
              name: 'wake me',
              action: { _tag: 'Wake', threadId: thread.id, message: 'l-mine was pushed or refused' },
            })
            yield* kernel.invoke(triggersCreate, {
              ...filtered,
              name: 'make a thread',
              action: { _tag: 'Invoke', operation: 'threads.create', input: { title: 'made by the trigger' } },
            })
            const fires = yield* Queue.unbounded<Fire>()
            yield* Effect.forkScoped(Stream.runForEach(kernel.stream(triggersRun, {}), fire => Queue.offer(fires, fire)))

            const told: Array<Fire> = []
            while (told.length < 2) {
              yield* reads.quiet.await
              yield* TestClock.adjust('10 seconds')
              yield* Effect.yieldNow
              told.push(...(yield* Queue.clear(fires)))
            }
            const woken = told.find(fire => fire.triggerName === 'wake me')
            assert.strictEqual(woken?.outcome, 'fired', woken?.reason)
            assert.include(woken?.reason ?? '', 'in no landing line and not on main')
            const texts = (yield* kernel.invoke(messagesList, { thread: thread.id })).messages.map(textOf).join('\n')
            assert.include(texts, 'This wait ended without the event it was set for')
            assert.include(texts, 'l-mine unqueued')

            const other = told.find(fire => fire.triggerName === 'make a thread')
            assert.strictEqual(other?.outcome, 'skipped', other?.reason)
            assert.include(other?.reason ?? '', 'the trigger ended')
            assert.deepStrictEqual(
              (yield* kernel.invoke(triggersList, {})).map(trigger => trigger.enabled),
              [false, false],
            )
          }),
          [reads.plugin],
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    30_000,
  )

  for (const verdict of ['cancelled', 'pushed'])
    it.effect(`a line ${verdict} between the read of the verdicts and the read of the queue wakes its waiter with its own verdict`, () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-landing-between-' })
        const fleet = { ledger: `${home}/ledger.tsv`, queue: `${home}/queue` }
        const config = { plugins: { builtin: { 'integration-queue': { enabled: true, config: { paused: true, fleet } } } } }
        yield* fs.writeFileString(`${home}/config.json`, JSON.stringify(config))
        yield* fs.writeFileString(fleet.queue, '')
        const queued = '1\t2026-12-10 10:00:00\tl-mine\tqueued\tby=lead\n'
        yield* fs.writeFileString(fleet.ledger, queued)
        const reads = yield* landingReads({ 'l-mine': { main: verdict === 'pushed' ? 'd'.repeat(40) : null, lines: [] } })
        yield* session(
          home,
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const thread = yield* kernel.invoke(threadsCreate, { title: 'waiting' })
            yield* kernel.invoke(wakeMe, { threadId: thread.id, on: 'landing', target: 'l-mine' })
            const settle = fs.writeFileString(fleet.ledger, `${queued}1\t2026-12-10 10:00:01\tl-mine\t${verdict}\tby=lead\n`)
            yield* Ref.set(reads.beforeQueue, Effect.orDie(settle))
            const fires = yield* Queue.unbounded<Fire>()
            yield* Effect.forkScoped(Stream.runForEach(kernel.stream(triggersRun, {}), fire => Queue.offer(fires, fire)))
            const reason = yield* reads.next(fires)
            assert.include(reason, `l-mine ${verdict}`)
            assert.notInclude(reason, 'another line')
          }),
          [reads.plugin],
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    )

  it.effect(
    'a landing wait saved before names were checked wakes at the next start and says why',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-landing-dead-' })
        const fleet = { ledger: `${home}/ledger.tsv`, queue: `${home}/queue` }
        const config = { plugins: { builtin: { 'integration-queue': { enabled: true, config: { paused: true, fleet } } } } }
        yield* fs.writeFileString(`${home}/config.json`, JSON.stringify(config))
        yield* fs.writeFileString(fleet.queue, 'abcdef123456 l-dead\n')
        yield* fs.writeFileString(fleet.ledger, '')
        yield* session(
          home,
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const thread = yield* kernel.invoke(threadsCreate, { title: 'waiting' })
            const { trigger } = yield* kernel.invoke(wakeMe, { threadId: thread.id, on: 'landing', target: 'l-dead' })
            // What an older build stored: the name and nothing else. Saving an existing trigger does not arm it again.
            yield* kernel.invoke(triggersCreate, {
              id: trigger.id,
              name: trigger.name,
              source: { type: 'landing', config: { bookmark: 'l-dead', every: '30s', after: 0 } },
              action: trigger.action,
            })
            yield* fs.writeFileString(fleet.queue, '')
            const fires = yield* Queue.unbounded<Fire>()
            yield* Effect.forkScoped(Stream.runForEach(kernel.stream(triggersRun, {}), fire => Queue.offer(fires, fire)))
            yield* TestClock.adjust('1 second')
            const fire = yield* Queue.take(fires)
            assert.strictEqual(fire.outcome, 'fired', fire.reason)
            assert.include(fire.reason, 'no landing line has this name')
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
        const queued = ['l-a', 'l-b', 'l-c', 'l-d', 'l-e'].map((name, index) => `${String(index + 10)}\t2026-12-10 10:00:00\t${name}\tqueued\tby=lead\n`)
        const old = `1\t2026-12-10 10:00:00\tl-old\trefused\told failure\n${queued.join('')}`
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
        assert.strictEqual(created.woken.summary, `wake ${created.thread.id} on timer 30m: after 30 minutes (once) → wakes ${created.thread.id} (remind me)`)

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

  it.effect('a short thread id is saved whole, for the thread it wakes and the one it watches, and one that names none is refused', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-wake-short-' })
      yield* session(
        home,
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const mine = yield* kernel.invoke(threadsCreate, { title: 'mine' })
          const other = yield* kernel.invoke(threadsCreate, { title: 'other' })
          const wake = { on: 'thread', message: 'Read it.', model: 'scripted/default' } as const
          const { trigger, summary } = yield* kernel.invoke(wakeMe, { ...wake, threadId: mine.id.slice(0, 8), target: `thread:${other.id.slice(0, 8)}` })
          assert.deepInclude(trigger.action, { _tag: 'Wake', threadId: mine.id })
          assert.deepInclude(trigger.source.config, { threadId: other.id })
          assert.include(summary, `wakes ${mine.id} (mine), on messages in ${other.id} (other)`)

          const refused = yield* Effect.flip(kernel.invoke(wakeMe, { ...wake, threadId: mine.id, target: other.id.slice(0, 7) }))
          assert.deepInclude(refused, { _tag: 'InvalidTrigger', message: `no thread ${other.id.slice(0, 7)} here, so this wake could never run` })
        }),
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  // Owner 2026-12-23: a subagent whose turn ended with a wake armed read as finished, and left the list.
  it.effect('a subagent with an armed wake waits on it until it is cancelled; a repeating timer and a root thread do not wait', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-wake-facts-' })
      yield* session(
        home,
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const root = yield* kernel.invoke(threadsCreate, { title: 'root' })
          const child = yield* kernel.invoke(threadsCreate, { title: 'child' })
          const grand = yield* kernel.invoke(threadsCreate, { title: 'grand' })
          yield* kernel.invoke(threadsLink, { threadId: child.id, parentId: root.id, kind: 'delegation' })
          yield* kernel.invoke(threadsLink, { threadId: grand.id, parentId: child.id, kind: 'delegation' })
          const wake = { on: 'timer', message: 'Check the deploy.', model: 'scripted/default' } as const
          yield* kernel.invoke(wakeMe, { ...wake, threadId: root.id, target: '30m' })
          yield* kernel.invoke(wakeMe, { ...wake, threadId: child.id, on: 'cron', target: '0 9 * * *' })
          const threads = [root.id, child.id, grand.id]
          const states = Effect.all([kernel.invoke(threadsFacts, { threads }), kernel.invoke(threadsPlacementFacts, { threads })]).pipe(
            Effect.map(reads => reads.map(read => threads.map(id => read.facts.find(each => each.thread === id)?.state))),
          )
          const idle = ['idle' as const, 'idle' as const, 'idle' as const]
          assert.deepStrictEqual(yield* states, [idle, idle])

          const { trigger } = yield* kernel.invoke(wakeMe, { ...wake, threadId: grand.id, target: '30m' })
          const parked = ['idle' as const, 'idle' as const, 'waiting' as const]
          assert.deepStrictEqual(yield* states, [parked, parked], 'the row and the counts read the same state')
          const counts = yield* kernel.invoke(threadsCounts, {})
          assert.strictEqual(counts.working, 0)
          assert.deepStrictEqual(counts.activeSubagents, [{ thread: grand.id, ancestors: [root.id, child.id] }])

          yield* kernel.invoke(triggersDisable, { id: trigger.id })
          assert.deepStrictEqual(yield* states, [idle, idle], 'a cancelled wake is waited for no more')
        }),
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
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
          const fire = yield* kernel.invoke(triggersRunNow, { id: woken.trigger.id })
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
          const fire = yield* kernel.invoke(triggersRunNow, { id: named.trigger.id })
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
      const kinds: Array<string | undefined> = []
      const lists = definePlugin({
        id: 'fixture-run-lists',
        version: '1.0.0',
        setup: Effect.succeed([
          contribute(runsList).around({
            name: 'lists',
            wrap: next => input =>
              Effect.andThen(
                Effect.sync(() => kinds.push(input.kind)),
                next(input),
              ),
          }),
        ]),
      })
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
          // Each installed runtime adds a turn kind: the thread's last turn is one list, not one per runtime.
          // The message queue lists the thread's turns too when the first run ends, so the number of lists is not the claim.
          assert.include(kinds, undefined)
          assert.notInclude(kinds, 'agent.external.fixture')
        }),
        [lists],
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('a CLI whose last turns all came from its own background work still arms a wake naming no agent or model', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-wake-' })
      yield* session(
        home,
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'claude code with background work' })
          yield* kernel.invoke(runsStart, { kind: 'agent.external.fixture', input: {}, threadId: thread.id })
          // The background runs are the newer ones: at the same instant the list would put the thread's own turn first.
          yield* TestClock.adjust('1 second')
          // Incident 2026-12-23: 29 wakes in 27 threads were refused once eight such runs hid the thread's own turn.
          yield* Effect.forEach(
            Array.from({ length: 9 }, (_, index) => `wake-session-${index}`),
            runId => kernel.invoke(runsStart, { kind: 'agent.external.fixture', input: {}, threadId: thread.id, runId }),
          )
          const cli = agent('claude-code', { scope: { thread: thread.id } })
          const woken = yield* kernel
            .invoke(wakeMe, { threadId: thread.id, on: 'timer', target: '30m', message: 'Check the triage.' })
            .pipe(withInvocation(cli))
          assert.deepInclude(woken.trigger.action, { _tag: 'Wake', agent: 'fixture' })
        }),
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('a wake on a run that does not exist is refused, and the start of a run id is stored as the whole id', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-wake-' })
      yield* session(
        home,
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'waits for a run' })
          const run = yield* kernel.invoke(runsStart, { kind: 'agent.external.fixture', input: {}, threadId: thread.id })
          const refused = yield* Effect.flip(kernel.invoke(wakeMe, { threadId: thread.id, on: 'run', target: `${run.runId},no-such-run-id` }))
          assert.include(refused.message, 'no-such-run-id')
          assert.lengthOf(yield* kernel.invoke(triggersList, {}), 0)
          const woken = yield* kernel.invoke(wakeMe, { threadId: thread.id, on: 'run', target: run.runId.slice(0, 13) })
          assert.deepInclude(woken.trigger.source.config, { runIds: [run.runId] })
        }),
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  // A wake runs on the provider it names (2026-12-28): the route decides only when the named CLI is not the one the thread's turns ran on.
  const routeOn = (model: string) => ({ model, account: null, effort: null })
  const routeModelOf = Schema.decodeUnknownSync(Schema.Struct({ route: Schema.NullOr(Schema.Struct({ model: Schema.String })) }))
  const providerLine = (named: string, runsOn: string) => `This wake named ${named}. It runs on ${runsOn}, the provider saved for this thread.`
  /** The CLI agent of agent-runtimes, which the test does not load: its turns are runs of the runtime's kind, given the agent and model. */
  const cliAgent = (runtime: string) =>
    definePlugin({
      id: `fixture-${runtime}-cli-agent`,
      version: '1.0.0',
      setup: Effect.succeed([
        contribute(agentRun).around({
          name: `${runtime}-cli-agent`,
          band: 'policy',
          wrap: next => input =>
            input.agent === runtime
              ? Effect.gen(function* () {
                  const kernel = yield* Kernel
                  const run = yield* kernel.invoke(runsStart, { kind: `agent.external.${runtime}`, input, threadId: input.threadId }).pipe(Effect.orDie)

                  return { runId: run.runId, started: true, state: 'completed' as const }
                })
              : next(input),
        }),
      ]),
    })
  /** Refuses the named `beta` agent's turns as a spent account does, and runs every other turn. */
  const betaSpent = definePlugin({
    id: 'fixture-beta-account-spent',
    version: '1.0.0',
    setup: Effect.succeed([
      contribute(agentRun).around({
        name: 'beta-account-spent',
        band: 'policy',
        wrap: next => input =>
          input.agent === 'beta'
            ? Effect.fail(new AgentLoopFailure({ message: 'the account of beta is spent', hint: 'Pick another account for beta.' }))
            : next(input),
      }),
    ]),
  })
  /** The thread's settings history is not there to read: a route moved before the turn can then not be proven unmoved. */
  const noHistory = definePlugin({
    id: 'fixture-no-config-history',
    version: '1.0.0',
    setup: Effect.succeed([
      contributeEach({
        select: operation => operation.id === 'config.history',
        build: () => ({ phase: 'around', name: 'no-history', wrap: () => () => Effect.succeed([]) }),
      }),
    ]),
  })

  it.effect('a wake naming the CLI its last turn ran on keeps that CLI and the turn’s model, though the route names another CLI', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-wake-' })
      yield* session(
        home,
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'route on alpha, last turn on beta' })
          yield* kernel.invokeEncoded('config.set', { key: 'agent-loop.modelRoute', value: routeOn('alpha/x'), scope: 'thread', thread: thread.id })
          yield* TestClock.adjust('1 second')
          yield* kernel.invoke(runsStart, { kind: 'agent.external.beta', input: { agent: 'beta', model: 'beta/y' }, threadId: thread.id })
          yield* TestClock.adjust('1 second')
          const woken = yield* kernel
            .invoke(wakeMe, { threadId: thread.id, on: 'timer', target: '30m', message: 'Check the triage.' })
            .pipe(withInvocation(agent('beta', { scope: { thread: thread.id } })))
          assert.deepInclude(woken.trigger.action, { _tag: 'Wake', agent: 'beta' })
          yield* TestClock.adjust('1 second')
          const fire = yield* kernel.invoke(triggersRunNow, { id: woken.trigger.id })
          assert.strictEqual(fire.outcome, 'fired', fire.reason)
          const { runId } = Schema.decodeUnknownSync(Schema.Struct({ runId: Schema.String }))(fire.result)
          const input = JSON.stringify((yield* kernel.invoke(runsGet, { runId })).input)
          assert.include(input, '"agent":"beta"')
          assert.include(input, '"model":"beta/y"')
          assert.notInclude(input, 'the provider saved for this thread')
          assert.strictEqual(routeModelOf(yield* kernel.invokeEncoded('agent.threadRoute', { threadId: thread.id })).route?.model, 'alpha/x')
        }),
        [externalTurns('alpha'), externalTurns('beta'), cliAgent('beta')],
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('a wake naming a CLI the route moved away from after its last turn runs on the route’s CLI, and says so', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-wake-' })
      yield* session(
        home,
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'turn on beta, route moved to alpha' })
          yield* kernel.invoke(runsStart, { kind: 'agent.external.beta', input: { agent: 'beta', model: 'beta/y' }, threadId: thread.id })
          yield* TestClock.adjust('1 second')
          const woken = yield* kernel
            .invoke(wakeMe, { threadId: thread.id, on: 'timer', target: '30m', message: 'Check the triage.' })
            .pipe(withInvocation(agent('beta', { scope: { thread: thread.id } })))
          assert.deepInclude(woken.trigger.action, { _tag: 'Wake', agent: 'beta' })
          yield* TestClock.adjust('1 second')
          // A person picked alpha in the composer after the beta turn: the change is written to the thread's route.
          yield* kernel.invokeEncoded('config.set', { key: 'agent-loop.modelRoute', value: routeOn('alpha/x'), scope: 'thread', thread: thread.id })
          const fire = yield* kernel.invoke(triggersRunNow, { id: woken.trigger.id })
          assert.strictEqual(fire.outcome, 'fired', fire.reason)
          const { runId } = Schema.decodeUnknownSync(Schema.Struct({ runId: Schema.String }))(fire.result)
          const input = JSON.stringify((yield* kernel.invoke(runsGet, { runId })).input)
          assert.include(input, '"model":"alpha/x"')
          assert.notInclude(input, '"agent":"beta"')
          assert.include((yield* kernel.invoke(messagesList, { thread: thread.id })).messages.map(textOf).join('\n'), providerLine('beta', 'alpha'))
        }),
        [externalTurns('alpha'), externalTurns('beta')],
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('a wake naming a CLI runs on the route’s CLI when the thread’s turns ran there since the route moved', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-wake-' })
      yield* session(
        home,
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'beta armed, alpha has the turns' })
          yield* kernel.invoke(runsStart, { kind: 'agent.external.beta', input: { agent: 'beta', model: 'beta/y' }, threadId: thread.id })
          yield* TestClock.adjust('1 second')
          const woken = yield* kernel
            .invoke(wakeMe, { threadId: thread.id, on: 'timer', target: '30m', message: 'Check the triage.' })
            .pipe(withInvocation(agent('beta', { scope: { thread: thread.id } })))
          yield* TestClock.adjust('1 second')
          yield* kernel.invokeEncoded('config.set', { key: 'agent-loop.modelRoute', value: routeOn('alpha/x'), scope: 'thread', thread: thread.id })
          yield* TestClock.adjust('1 second')
          yield* kernel.invoke(runsStart, { kind: 'agent.external.alpha', input: { agent: 'alpha', model: 'alpha/x' }, threadId: thread.id })
          yield* TestClock.adjust('1 second')
          const fire = yield* kernel.invoke(triggersRunNow, { id: woken.trigger.id })
          assert.strictEqual(fire.outcome, 'fired', fire.reason)
          const { runId } = Schema.decodeUnknownSync(Schema.Struct({ runId: Schema.String }))(fire.result)
          const input = JSON.stringify((yield* kernel.invoke(runsGet, { runId })).input)
          assert.include(input, '"model":"alpha/x"')
          assert.include((yield* kernel.invoke(messagesList, { thread: thread.id })).messages.map(textOf).join('\n'), providerLine('beta', 'alpha'))
        }),
        [externalTurns('alpha'), externalTurns('beta')],
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('a wake naming the CLI its last turn ran on, with its account spent, is refused and never runs on the route’s CLI', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-wake-' })
      yield* session(
        home,
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'beta spent' })
          yield* kernel.invokeEncoded('config.set', { key: 'agent-loop.modelRoute', value: routeOn('alpha/x'), scope: 'thread', thread: thread.id })
          yield* TestClock.adjust('1 second')
          yield* kernel.invoke(runsStart, { kind: 'agent.external.beta', input: { agent: 'beta', model: 'beta/y' }, threadId: thread.id })
          yield* TestClock.adjust('1 second')
          const woken = yield* kernel
            .invoke(wakeMe, { threadId: thread.id, on: 'timer', target: '30m', message: 'Check the triage.' })
            .pipe(withInvocation(agent('beta', { scope: { thread: thread.id } })))
          yield* TestClock.adjust('1 second')
          // The account rules of agent.run decide, as they do for a person naming beta: the fire is refused, and no other CLI takes the turn.
          const settled = yield* Effect.result(kernel.invoke(triggersRunNow, { id: woken.trigger.id }))
          assert.notStrictEqual(settled._tag === 'Success' ? settled.success.outcome : 'refused', 'fired')
          const runs = yield* kernel.invoke(runsList, { threadId: thread.id, limit: 20 })
          assert.notInclude(
            runs.map(run => run.agent?.model),
            'alpha/x',
          )
        }),
        [externalTurns('alpha'), externalTurns('beta'), betaSpent],
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('a wake naming the CLI its last turn ran on, with the history full and younger than that turn, runs on the route’s CLI', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-wake-' })
      yield* session(
        home,
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'route on alpha, history full' })
          const other = yield* kernel.invoke(threadsCreate, { title: 'fills the history' })
          yield* kernel.invokeEncoded('config.set', { key: 'agent-loop.modelRoute', value: routeOn('alpha/x'), scope: 'thread', thread: thread.id })
          yield* TestClock.adjust('1 second')
          yield* kernel.invoke(runsStart, { kind: 'agent.external.beta', input: { agent: 'beta', model: 'beta/y' }, threadId: thread.id })
          yield* TestClock.adjust('1 second')
          const woken = yield* kernel
            .invoke(wakeMe, { threadId: thread.id, on: 'timer', target: '30m', message: 'Check the triage.' })
            .pipe(withInvocation(agent('beta', { scope: { thread: thread.id } })))
          yield* TestClock.adjust('1 second')
          // Five hundred later changes push the route's own change out of the newest 500 the history keeps. Each one changes the
          // value: a set that leaves the value as it was records nothing.
          yield* Effect.forEach(
            Array.from({ length: 500 }, (_, index) => index),
            index => kernel.invokeEncoded('config.set', { key: 'agent-loop.modelRoute', value: routeOn(`alpha/${index}`), scope: 'thread', thread: other.id }),
            { discard: true },
          )
          yield* TestClock.adjust('1 second')
          const fire = yield* kernel.invoke(triggersRunNow, { id: woken.trigger.id })
          assert.strictEqual(fire.outcome, 'fired', fire.reason)
          const { runId } = Schema.decodeUnknownSync(Schema.Struct({ runId: Schema.String }))(fire.result)
          const input = JSON.stringify((yield* kernel.invoke(runsGet, { runId })).input)
          assert.include(input, '"model":"alpha/x"')
          assert.include((yield* kernel.invoke(messagesList, { thread: thread.id })).messages.map(textOf).join('\n'), providerLine('beta', 'alpha'))
        }),
        [externalTurns('alpha'), externalTurns('beta')],
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('a wake naming the CLI its last turn ran on, with no settings history to read, runs on the route’s CLI', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-wake-' })
      yield* session(
        home,
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'route on alpha, no history' })
          yield* kernel.invokeEncoded('config.set', { key: 'agent-loop.modelRoute', value: routeOn('alpha/x'), scope: 'thread', thread: thread.id })
          yield* TestClock.adjust('1 second')
          yield* kernel.invoke(runsStart, { kind: 'agent.external.beta', input: { agent: 'beta', model: 'beta/y' }, threadId: thread.id })
          yield* TestClock.adjust('1 second')
          const woken = yield* kernel
            .invoke(wakeMe, { threadId: thread.id, on: 'timer', target: '30m', message: 'Check the triage.' })
            .pipe(withInvocation(agent('beta', { scope: { thread: thread.id } })))
          yield* TestClock.adjust('1 second')
          const fire = yield* kernel.invoke(triggersRunNow, { id: woken.trigger.id })
          assert.strictEqual(fire.outcome, 'fired', fire.reason)
          const { runId } = Schema.decodeUnknownSync(Schema.Struct({ runId: Schema.String }))(fire.result)
          const input = JSON.stringify((yield* kernel.invoke(runsGet, { runId })).input)
          assert.include(input, '"model":"alpha/x"')
          assert.include((yield* kernel.invoke(messagesList, { thread: thread.id })).messages.map(textOf).join('\n'), providerLine('beta', 'alpha'))
        }),
        [externalTurns('alpha'), externalTurns('beta'), noHistory],
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('a wake armed while one CLI served the thread runs on the other runtime a person moved the thread to since', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-wake-' })
      yield* session(
        home,
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'moved to another runtime' })
          yield* kernel.invoke(runsStart, { kind: 'agent.external.fixture', input: {}, threadId: thread.id })
          const woken = yield* kernel.invoke(wakeMe, { threadId: thread.id, on: 'timer', target: '30m', message: 'Check the triage.' })
          assert.deepInclude(woken.trigger.action, { _tag: 'Wake', agent: 'fixture' })
          // Incident 2026-12-23: the wake kept naming the first CLI, which refused the new runtime's model at every fire.
          const route = { model: 'scripted/b', account: null, effort: null }
          yield* kernel.invokeEncoded('config.set', { key: 'agent-loop.modelRoute', value: route, scope: 'thread', thread: thread.id })
          const fire = yield* kernel.invoke(triggersRunNow, { id: woken.trigger.id })
          assert.strictEqual(fire.outcome, 'fired', fire.reason)
          const started = Schema.decodeUnknownSync(Schema.Struct({ runId: Schema.String }))(fire.result)
          assert.include(JSON.stringify((yield* kernel.invoke(runsGet, { runId: started.runId })).input), '"model":"scripted/b"')
        }),
        [externalTurns('scripted')],
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect("a wake on the thread's own messages hears an agent's mail once, and does not make the thread wait", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-wake-mail-' })
      yield* session(
        home,
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const root = yield* kernel.invoke(threadsCreate, { title: 'root' })
          const child = yield* kernel.invoke(threadsCreate, { title: 'child' })
          yield* kernel.invoke(threadsLink, { threadId: child.id, parentId: root.id, kind: 'delegation' })
          const fires = yield* Queue.unbounded<Fire>()
          yield* Effect.forkScoped(Stream.runForEach(kernel.stream(triggersRun, {}), fire => Queue.offer(fires, fire)))
          const { trigger } = yield* kernel.invoke(wakeMe, { threadId: child.id, on: 'thread', target: child.id, model: 'scripted/default' })
          const facts = yield* kernel.invoke(threadsFacts, { threads: [child.id] })
          assert.strictEqual(facts.facts[0]?.state, 'idle', 'any message wakes an idle thread: this wake is nothing to wait for')

          yield* TestClock.adjust('2 minutes')
          const post = (text: string, by: Invocation) =>
            kernel.invoke(messagesSend, { thread: child.id, parts: [{ _tag: 'Text', text }] }).pipe(withInvocation(by))
          yield* post('a scheduled note', automation)
          // Agent mail is posted by the mailer, an automation acting for the agent that wrote it.
          yield* post('The answer is A.', { ...automation, participant: { id: 'mail:agent:lead', kind: 'automation', onBehalfOf: agent('lead').participant } })
          const fire = yield* Queue.take(fires)
          assert.strictEqual(fire.outcome, 'fired', fire.reason)
          assert.include(fire.event.summary, 'The answer is A.')
          const [stored] = yield* kernel.invoke(triggersList, {})
          assert.deepInclude(stored, { id: trigger.id, enabled: false, fires: 1 })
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
          const fire = yield* kernel.invoke(triggersRunNow, { id: woken.trigger.id })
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
            assert.strictEqual(trigger?.fires, 0)
            const { messages } = yield* kernel.invoke(messagesList, { thread: thread.id, limit: 20 })
            const notices = messages.flatMap(message => message.parts).filter(part => part._tag === 'Text' && part.text.includes('Wake paused.'))
            assert.lengthOf(notices, 1)
          }),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Boots the local runtime with the config built-in and the supervisor: near 20 s at load 40.
    60_000,
  )

  it.effect(
    'an unclassified turn refusal keeps the same wake on backoff without a pause notice',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-wake-' })
        const unavailable = definePlugin({
          id: 'fixture-turn-unavailable',
          version: '1.0.0',
          setup: Effect.succeed([
            contribute(agentRun).around({
              name: 'unavailable',
              band: 'policy',
              wrap: () => () => Effect.fail(new AgentLoopFailure({ message: 'not available', hint: 'Try again.' })),
            }),
          ]),
        })
        yield* session(
          home,
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const thread = yield* kernel.invoke(threadsCreate, { title: 'temporary refusal' })
            const woken = yield* kernel.invoke(wakeMe, { threadId: thread.id, on: 'timer', target: '30m', message: 'Check the deploy.' })
            const fires = yield* Queue.unbounded<Fire>()
            yield* Effect.forkScoped(Stream.runForEach(kernel.stream(triggersRun, {}), fire => Queue.offer(fires, fire)))
            yield* TestClock.adjust('30 minutes')
            const first = yield* Queue.take(fires)
            yield* TestClock.adjust('5 seconds')
            const retry = yield* Queue.take(fires)
            assert.strictEqual(retry.id, first.id)
            assert.strictEqual(retry.outcome, 'failed')
            const trigger = (yield* kernel.invoke(triggersList, {})).find(entry => entry.id === woken.trigger.id)
            assert.strictEqual(trigger?.enabled, true)
            assert.strictEqual(trigger?.fires, 0)
            const { messages } = yield* kernel.invoke(messagesList, { thread: thread.id, limit: 20 })
            assert.isFalse(messages.some(message => message.parts.some(part => part._tag === 'Text' && part.text.includes('Wake paused.'))))
          }),
          [unavailable],
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Boots the local runtime and trigger supervisor, as in the saved-agent case below.
    60_000,
  )

  it.effect(
    'a wake refused because its thread’s saved agent was deleted keeps its text and disables its trigger',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-wake-' })
        yield* session(
          home,
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const thread = yield* kernel.invoke(threadsCreate, { title: 'saved agent gone' })
            const woken = yield* kernel.invoke(wakeMe, { threadId: thread.id, on: 'timer', target: '30m', message: 'Check the deploy.' })
            const fires = yield* Queue.unbounded<Fire>()
            yield* Effect.forkScoped(Stream.runForEach(kernel.stream(triggersRun, {}), fire => Queue.offer(fires, fire)))
            yield* TestClock.adjust('30 minutes')
            const fire = yield* Queue.take(fires)
            assert.strictEqual(fire.outcome, 'failed')
            assert.include(fire.reason, 'was deleted, so the turn was not started. Choose another agent for this thread')
            const trigger = (yield* kernel.invoke(triggersList, {})).find(entry => entry.id === woken.trigger.id)
            assert.strictEqual(trigger?.enabled, false, 'it fires again only once a person chooses another agent')
            assert.strictEqual(trigger?.fires, 0)
            yield* kernel.invoke(triggersEnable, { id: woken.trigger.id })
            yield* TestClock.adjust('1 minute')
            const retry = yield* Queue.take(fires)
            assert.strictEqual(retry.id, fire.id, 'Retry resumes the same delivery')
            assert.strictEqual(retry.outcome, 'failed')
            const paused = (yield* kernel.invoke(triggersList, {})).find(entry => entry.id === woken.trigger.id)
            assert.strictEqual(paused?.enabled, false)
            assert.strictEqual(paused?.fires, 0, 'a second refusal still does not spend the wake')
            const { messages } = yield* kernel.invoke(messagesList, { thread: thread.id, limit: 20 })
            const said = messages.flatMap(message => message.parts).flatMap(part => (part._tag === 'Text' ? [part.text] : []))
            assert.strictEqual(said.filter(text => text.startsWith('Check the deploy.')).length, 1, 'the wake text is in the thread once')
            assert.strictEqual(said.filter(text => text.startsWith('Not started: ')).length, 1, 'the not-started line is in the thread once')
          }),
          [savedAgentGone],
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
          const fire = yield* kernel.invoke(triggersRunNow, { id: woken.trigger.id })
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
      source: { type: 'github.pr', config: { repo: 'astahmer/notrecode', number: 12, events: ['merged'] } },
      once: true,
    })
    assert.deepStrictEqual(spec({ on: 'script', target: './check.sh' }), { source: { type: 'script', config: { command: './check.sh' } }, once: undefined })
    assert.deepStrictEqual(spec({ on: 'run', target: 'r1,r2' }), {
      source: { type: 'run', config: { runIds: ['r1', 'r2'], states: ['completed', 'failed', 'cancelled'] } },
      once: true,
    })
    assert.deepStrictEqual(spec({ on: 'thread', target: 't1' }), {
      source: { type: 'thread', config: { threadId: 't1', authors: ['human', 'mail'] } },
      once: true,
    })
    assert.deepStrictEqual(spec({ on: 'thread', target: 't2' }), {
      source: { type: 'thread', config: { threadId: 't2', authors: ['human', 'agent', 'bot', 'service', 'webhook', 'mcp', 'worker', 'mail'] } },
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
