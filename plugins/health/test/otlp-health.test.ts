import * as NodeHttpServer from '@effect/platform-node/NodeHttpServer'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { invoke } from '@notrecode/kernel/kernel-service'
import { makeKernel } from '@notrecode/kernel/kernel'
import { contribute } from '@notrecode/kernel/contribution'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { memoryUsageStore } from '@notrecode/usage/store'
import { usagePlugin } from '@notrecode/usage'
import { makeTracingPlugin } from '@notrecode/tracing/plugin'
import { SqlitePlatform } from '@notrecode/storage-sqlite'
import { agent } from '@notrecode/kernel-test/invocation'
import { usageRecord } from '@notrecode/runtime-contracts/usage'
import { Effect, FileSystem, Layer, Path, Schema } from 'effect'
import { HttpServer, HttpServerResponse } from 'effect/http'
import { healthList } from '../src/health-contracts.ts'
import { healthPlugin } from '../src/health-plugin.ts'

const chatInvoke = defineOperation({
  id: 'chat.invoke',
  kind: 'mutation',
  description: 'Send a prompt to a scripted model. Runs only when the user or an agent turn asked for it.',
  input: Schema.Struct({ prompt: Schema.String, costMicros: Schema.Number }),
  output: Schema.String,
})

/** A scripted model that records what each call consumed through `usage.record`, like a real model plugin would. */
const chatPlugin = definePlugin({
  id: 'chat',
  version: '1.0.0',
  operations: [chatInvoke],
  setup: Effect.succeed([
    contribute(chatInvoke).impl({
      name: 'scripted',
      run: input =>
        invoke(usageRecord, {
          provider: 'scripted',
          model: 'scripted-1',
          inputTokens: input.prompt.length,
          outputTokens: 3,
          cachedTokens: 0,
          cacheWriteTokens: 0,
          costMicros: input.costMicros,
          measured: true,
        }).pipe(Effect.orDie, Effect.as(`answer to: ${input.prompt}`)),
    }),
  ]),
})

const asBuilder = withInvocation(agent('agent:builder', { scope: { project: 'notrecode', thread: 'th-1' }, correlationId: 'turn-42' }))

/** A loopback server, read and closed again: every request to this address is refused. */
const deadEndpoint = Effect.gen(function* () {
  const address = yield* Effect.scoped(
    Effect.gen(function* () {
      const context = yield* Layer.build(NodeHttpServer.layerTest)
      return yield* Effect.gen(function* () {
        yield* HttpServer.serveEffect(Effect.succeed(HttpServerResponse.text('gone')))
        return yield* HttpServer.addressFormattedWith(value => Effect.succeed(value))
      }).pipe(Effect.provideContext(context))
    }),
  )

  return address.startsWith('http') ? address : `http://${address}`
})

/** One SQLite file the two boots share, so a row one wrote is what the next one reads. */
const scratchDatabase = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path

  return path.join(yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-otlp-health-' }), 'state.db')
})

describe('a dead OTLP collector', () => {
  it.live('is recorded in health.list, which the next boot on the same home still reads', () =>
    Effect.gen(function* () {
      const filename = yield* scratchDatabase
      const endpoint = yield* deadEndpoint

      // The kernel's scope closes inside the database layer, as a runtime's generation closes before its storage does:
      // the final flush runs while health.report can still write.
      yield* Effect.scoped(
        Effect.gen(function* () {
          const kernel = yield* makeKernel([
            healthPlugin({}),
            makeTracingPlugin({
              // Six calls with two spans each and a long batch interval: the export loop holds at most one partial
              // batch, so closing the kernel flushes the rest and every failed post goes through health.report.
              otlp: { endpoint, retries: 0, exportIntervalMillis: 60_000, maxBatchSize: 512, shutdownTimeoutMillis: 2_000 },
            }),
            usagePlugin,
            chatPlugin,
          ])
          yield* Effect.forEach(
            Array.from({ length: 6 }, (_, index) => index),
            () => kernel.invoke(chatInvoke, { prompt: 'hi', costMicros: 5 }).pipe(asBuilder),
            { discard: true },
          )
        }),
      ).pipe(Effect.provide(Layer.mergeAll(SqlitePlatform.node({ filename }), memoryUsageStore)))

      // The next boot on the same home: the failed final flush is a row, not a log line.
      const listed = yield* Effect.gen(function* () {
        const kernel = yield* makeKernel([healthPlugin({})])
        return yield* kernel.invoke(healthList, {})
      }).pipe(Effect.provide(SqlitePlatform.node({ filename })))
      const otlp = listed.entries.find(entry => entry.source === 'tracing.otlp')
      assert.isDefined(otlp, 'the next boot reads the export failure the closed one recorded')
      assert.include(otlp?.problem ?? '', 'spans could not be posted to the OpenTelemetry collector')
      assert.include(otlp?.hint ?? '', 'collector')
      assert.include(otlp?.lastError ?? '', 'span(s) dropped')
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})
