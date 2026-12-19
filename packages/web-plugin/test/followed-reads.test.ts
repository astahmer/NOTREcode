import * as NodeSocket from '@effect/platform-node/NodeSocket'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { connect, type TransportClient } from '@notrecode/transport/client'
import { layerStaticTokens, serve } from '@notrecode/transport'
import { Effect, Fiber, PubSub, Ref, Schema, Stream } from 'effect'
import { followRead, followReads } from '../src/followed-reads.ts'

const settingGet = defineOperation({ id: 'config.get', kind: 'query', input: Schema.Struct({ key: Schema.String }), output: Schema.String })
const settingSet = defineOperation({ id: 'config.set', kind: 'mutation', input: Schema.Struct({ key: Schema.String }), output: Schema.String })
const settingChanges = defineOperation({ id: 'config.changes', kind: 'subscription', input: Schema.Struct({}), output: Schema.String })
const layoutSet = defineOperation({ id: 'docklayout.set', kind: 'mutation', input: Schema.Struct({}), output: Schema.String })
const working = defineOperation({ id: 'accounts.working', kind: 'query', input: Schema.Struct({}), output: Schema.Number })
const runEvents = defineOperation({
  id: 'runs.watch',
  kind: 'subscription',
  input: Schema.Struct({ fromNow: Schema.optionalKey(Schema.Boolean) }),
  output: Schema.String,
})

/** A real kernel and server with a setting store's shape: every `config.get` the server runs is counted. */
const start = Effect.gen(function* () {
  const reads = yield* Ref.make(0)
  const workingReads = yield* Ref.make(0)
  const written = yield* PubSub.unbounded<string>()
  const ran = yield* PubSub.unbounded<string>()
  const plugin = definePlugin({
    id: 'config',
    version: '1.0.0',
    operations: [settingGet, settingSet, settingChanges, layoutSet, working, runEvents],
    setup: Effect.succeed([
      contribute(settingGet).impl({
        name: 'impl',
        run: input =>
          Effect.as(
            Ref.update(reads, count => count + 1),
            `value of ${input.key}`,
          ),
      }),
      contribute(settingSet).impl({ name: 'impl', run: input => Effect.succeed(`wrote ${input.key}`) }),
      contribute(settingChanges).impl({ name: 'impl', run: () => Stream.fromPubSub(written) }),
      contribute(layoutSet).impl({ name: 'impl', run: () => Effect.succeed('saved') }),
      contribute(working).impl({ name: 'impl', run: () => Ref.updateAndGet(workingReads, count => count + 1) }),
      // Without `fromNow` the journal would replay from its start: this one has none, so it sends nothing.
      contribute(runEvents).impl({ name: 'impl', run: input => (input.fromNow === true ? Stream.fromPubSub(ran) : Stream.never) }),
    ]),
  })
  const kernel = yield* makeKernel([plugin])
  const server = yield* serve({ expose: ['config.get', 'config.set', 'config.changes', 'docklayout.set', 'accounts.working', 'runs.watch'], port: 0 }).pipe(
    Effect.provideService(Kernel, kernel),
    Effect.provide(layerStaticTokens(new Map([['owner-token', { participant: { id: 'owner', kind: 'human' }, scope: { project: 'p1' } }]]))),
  )
  const connected = yield* connect(server.wsUrl, { token: 'owner-token' })
  const runEventsSeen: Array<string> = []
  const client = yield* followReads(connected)
  // A plugin island's client wraps the page's, as the shell's refusal report does: a follow it adds holds for every view.
  const island: TransportClient = { ...client, invoke: (operation, input, options) => client.invoke(operation, input, options) }
  yield* followRead({ client: island, follow: { read: 'config.get', changes: 'config.changes', writes: 'config.' } })
  yield* followRead({
    client: island,
    follow: {
      read: 'accounts.working',
      changes: 'runs.watch',
      changesInput: { fromNow: true },
      changedBy: event => {
        runEventsSeen.push(typeof event === 'string' ? event : '')
        return event === 'Lifecycle'
      },
      writes: 'runs.',
    },
  })

  return { client, kernel, plugin, reads, workingReads, written, ran, runEventsSeen }
})

/** Reads until the server ran `count` reads: what the client drops in the background lands a few fibers later. */
const readUntil = (client: TransportClient, reads: Ref.Ref<number>, count: number) =>
  client.invoke(settingGet, { key: 'a' }).pipe(Effect.andThen(Ref.get(reads)), Effect.repeat({ until: ran => ran >= count }))

describe('a followed read is asked once, then again only when the server says it changed', () => {
  it.layer(NodeSocket.layerWebSocketConstructor, { excludeTestServices: true })(it => {
    // Opening 3 threads read `config.get` 24 times (17 duplicates): each view asked the server again for what it knew.
    it.effect('every view shares one answer; a write of it, its change event and a new kernel generation drop it', () =>
      Effect.gen(function* () {
        const t = yield* start
        yield* t.client.invoke(settingGet, { key: 'a' })
        yield* t.client.invokeById('config.get', { key: 'a' })
        yield* t.client.invokeById('config.get', { key: 'a' }, { readOnly: true })
        assert.strictEqual(yield* Ref.get(t.reads), 1, 'three views, one by id without vouching it is a read, asked the server once')

        yield* t.client.invoke(layoutSet, {})
        yield* t.client.invoke(settingGet, { key: 'a' })
        assert.strictEqual(yield* Ref.get(t.reads), 1, 'a write of something else keeps the answer')

        yield* t.client.invoke(settingSet, { key: 'a' })
        yield* t.client.invoke(settingGet, { key: 'a' })
        assert.strictEqual(yield* Ref.get(t.reads), 2, 'a write of a setting reads it again')
        yield* t.client.invokeById('config.set', { key: 'a' })
        yield* t.client.invokeById('config.get', { key: 'a' })
        assert.strictEqual(yield* Ref.get(t.reads), 3, 'a setting written by id reads it again')

        const view = yield* t.client.stream(settingChanges, {}).pipe(Stream.take(1), Stream.runDrain, Effect.forkScoped)
        yield* PubSub.publish(t.written, 'a')
        yield* Fiber.join(view)
        yield* t.client.invoke(settingGet, { key: 'a' })
        assert.strictEqual(yield* Ref.get(t.reads), 4, 'a view following the changes reads the changed setting again at once')

        yield* PubSub.publish(t.written, 'a')
        assert.strictEqual(yield* readUntil(t.client, t.reads, 5), 5, 'a change nobody on the page follows still drops it')

        yield* t.kernel.reload([t.plugin])
        assert.strictEqual(yield* readUntil(t.client, t.reads, 6), 6, 'a new kernel generation (a plugin and its defaults) drops it')
        yield* t.client.invoke(settingGet, { key: 'a' })
        assert.strictEqual(yield* Ref.get(t.reads), 6)
      }),
    )

    // Idle for 5 min, the account chips read `accounts.working` every minute while no run started or ended.
    it.effect('a read whose change events take an input is followed with that input', () =>
      Effect.gen(function* () {
        const t = yield* start
        for (const _tick of [1, 2, 3]) yield* t.client.invoke(working, {})
        assert.strictEqual(yield* Ref.get(t.workingReads), 1, 'three minutes without a run read the working counts once')

        yield* PubSub.publish(t.ran, 'Lifecycle')
        const again = t.client.invoke(working, {}).pipe(Effect.repeat({ until: answer => answer >= 2 }))
        assert.strictEqual(yield* again, 2, 'a run event read them again')
      }),
    )

    // Live, with agents running, `runs.watch` sent 669 events in 5 min: a run's tool calls and progress change no count.
    it.effect('a read drops only on the change events it is changed by', () =>
      Effect.gen(function* () {
        const t = yield* start
        yield* t.client.invoke(working, {})
        const view = yield* t.client.stream(runEvents, { fromNow: true }).pipe(Stream.take(2), Stream.runDrain, Effect.forkScoped)
        yield* PubSub.publish(t.ran, 'Activity')
        yield* PubSub.publish(t.ran, 'Progress')
        yield* Fiber.join(view)
        // The follow handles its events in order: once it saw the second, it is done with the first.
        yield* Effect.yieldNow.pipe(Effect.repeat({ until: () => t.runEventsSeen.includes('Progress') }))
        yield* t.client.invoke(working, {})
        assert.strictEqual(yield* Ref.get(t.workingReads), 1, 'a running tool left the working counts as they were')
      }),
    )
  })
})
