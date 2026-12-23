import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { contribute } from '@notrecode/kernel/contribution'
import { CurrentInvocation } from '@notrecode/kernel/invocation'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin, type Plugin } from '@notrecode/kernel/plugin'
import { mcpPlugin } from '@notrecode/mcp/plugin'
import { awaitEvent, runKind, runsPlugin, WaitOutcome } from '@notrecode/runs'
import { layerEnvSecrets } from '@notrecode/runtime-contracts/secrets'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { threadsPlugin } from '@notrecode/threads'
import { human } from '@notrecode/kernel-test/invocation'
import { ConfigProvider, Effect, FileSystem, Layer, Path, Queue, Ref, Schema, Stream } from 'effect'
import { type Fire, triggersPlugin, type TriggersOptions, triggersRun } from '../src/index.ts'

const fixtureRecord = defineOperation({
  id: 'fixture.record',
  kind: 'mutation',
  description: 'Records its input and caller. Runs only when the user asked.',
  input: Schema.Struct({ note: Schema.Json }),
  output: Schema.Struct({ participant: Schema.String, correlationId: Schema.String }),
})

const fixtureStatus = defineOperation({
  id: 'fixture.status',
  kind: 'query',
  description: 'The current status a test controls.',
  input: Schema.Struct({}),
  output: Schema.Json,
})

/** What `fixture.status` answers; a test changes it between polls. */
export const status = Effect.runSync(Ref.make<typeof Schema.Json.Type>({ state: 'OPEN', checks: 3 }))

export interface Recorded {
  readonly note: typeof Schema.Json.Type
  readonly participant: string
  readonly correlationId: string
}

/** `fixture.record` (what an Invoke action ran, as whom) and run kind `fixture.await` (waits for a named event). */
const fixturePlugin = (calls: Ref.Ref<ReadonlyArray<Recorded>>) =>
  definePlugin({
    id: 'fixture-triggers',
    version: '1.0.0',
    operations: [fixtureRecord, fixtureStatus],
    setup: Effect.succeed([
      contribute(fixtureRecord).impl({
        name: 'record',
        run: input =>
          Effect.gen(function* () {
            const invocation = yield* CurrentInvocation
            yield* Ref.update(calls, previous => [
              ...previous,
              { note: input.note, participant: invocation.participant.id, correlationId: invocation.correlationId },
            ])

            return { participant: invocation.participant.id, correlationId: invocation.correlationId }
          }),
      }),
      contribute(fixtureStatus).impl({ name: 'status', run: () => Ref.get(status) }),
      ...runKind({
        kind: 'fixture.await',
        description: 'Waits for a named event.',
        input: Schema.Struct({ event: Schema.String }),
        output: WaitOutcome,
        run: input => awaitEvent(input.event, { key: 'event' }),
      }),
    ]),
  })

export const secretValue = 'whsec-test-value'

/** Resolves `secret:HOOK` only, as the runtime's Secrets service would from NOTRECODE_SECRET_HOOK. */
const resolveSecret = (ref: string) =>
  ref === 'secret:HOOK' ? Effect.succeed(secretValue) : Effect.fail(`${ref} is not set: export NOTRECODE_SECRET_${ref.slice(7)}`)

export const scratch = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-triggers-' })

  return { dir, db: path.join(dir, 'notrecode.sqlite'), file: (name: string) => path.join(dir, name) }
})

/** One process lifetime on `db`: threads, runs, the MCP event hub, triggers and the fixtures. */
export const boot = (options: {
  readonly db: string
  readonly calls: Ref.Ref<ReadonlyArray<Recorded>>
  readonly triggers?: TriggersOptions
  readonly plugins?: ReadonlyArray<Plugin>
}) =>
  Effect.flatMap(
    Layer.build(
      Layer.mergeAll(
        SqlitePlatform.node({ filename: options.db }),
        NodeServices.layer,
        layerEnvSecrets().pipe(Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })))),
      ),
    ),
    services =>
      makeKernelWithBus([
        threadsPlugin,
        runsPlugin(),
        mcpPlugin({}),
        triggersPlugin({ resolveSecret, reconcileInterval: '50 millis', restartDelay: '50 millis', ...options.triggers }),
        fixturePlugin(options.calls),
        ...(options.plugins ?? []),
      ]).pipe(Effect.provideContext(services)),
  )

/** Runs the supervisor (`triggers.run`) in the background and hands out its fires one by one. */
export const supervise = (kernel: KernelShape) =>
  Effect.gen(function* () {
    const queue = yield* Queue.unbounded<Fire>()
    yield* Effect.forkScoped(Stream.runForEach(kernel.stream(triggersRun, {}), fire => Queue.offer(queue, fire)))

    return { next: Queue.take(queue) }
  })

export const as = <A, E, R>(effect: Effect.Effect<A, E, R>, participant = 'alice') =>
  Effect.provideService(effect, CurrentInvocation, human(participant, { correlationId: `test:${participant}` }))
