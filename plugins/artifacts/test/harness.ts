import type { EventBus } from '@notrecode/events-bus'
import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import * as NodeHttpServer from '@effect/platform-node/NodeHttpServer'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { type Plugin } from '@notrecode/kernel/plugin'
import { human } from '@notrecode/kernel-test/invocation'
import { modelsConfig, modelsPlugin, type ModelsSettings, envSecrets } from '@notrecode/models'
import { memoryUsageStore } from '@notrecode/usage/store'
import { usagePlugin } from '@notrecode/usage'
import { SqlitePlatform } from '@notrecode/storage-sqlite'
import { threadsPlugin } from '@notrecode/threads'
import { Effect, FileSystem, Layer, Path, Result } from 'effect'
import { Base64 } from 'effect/encoding'
import { FetchHttpClient, HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http'
import { artifactsPlugin, type ArtifactsPluginOptions } from '../src/index.ts'

export const alice = human('alice')

/** A 1×1 transparent PNG. */
export const pngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='

/** A scratch directory (filesystem store root) and a fresh SQLite file, both removed with the test scope. */
export const scratch = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-artifacts-' })

  return { dir, root: path.join(dir, 'artifacts'), database: path.join(dir, 'notre.db'), join: (...parts: ReadonlyArray<string>) => path.join(dir, ...parts) }
})

export type Scratch = Effect.Success<typeof scratch>

const services = (database: string, settings: ModelsSettings) =>
  Layer.mergeAll(NodeServices.layer, SqlitePlatform.node({ filename: database }), memoryUsageStore, modelsConfig(settings), envSecrets, FetchHttpClient.layer)

type Services = Layer.Success<ReturnType<typeof services>> | EventBus

/** A kernel with threads, artifacts (filesystem store under `root` unless options say otherwise), models and `extra` providers. */
export const artifactsKernel = (options: {
  readonly scratch: Scratch
  readonly artifacts?: ArtifactsPluginOptions
  readonly providers?: ReadonlyArray<Plugin<Services>>
  readonly models?: ModelsSettings
  readonly withArtifacts?: boolean
}) =>
  Effect.gen(function* () {
    const context = yield* Layer.build(services(options.scratch.database, options.models ?? {}))
    const plugins: Array<Plugin<Services>> = [
      threadsPlugin,
      usagePlugin,
      modelsPlugin(),
      ...(options.providers ?? []),
      ...(options.withArtifacts === false
        ? []
        : [
            artifactsPlugin({
              root: options.scratch.root,
              baseDir: options.scratch.dir,
              expose: false,
              localParticipant: alice.participant,
              ...options.artifacts,
            }),
          ]),
    ]
    return yield* makeKernelWithBus(plugins).pipe(Effect.provideContext(context))
  })

/** A real HTTP server on a loopback port; `respond` answers each request, `received` keeps the bodies. */
export const httpStub = (respond: (request: HttpServerRequest.HttpServerRequest) => Effect.Effect<HttpServerResponse.HttpServerResponse>) =>
  Effect.gen(function* () {
    const received: Array<{ readonly url: string; readonly body: string }> = []
    const context = yield* Layer.build(NodeHttpServer.layerTest)
    const baseUrl = yield* Effect.gen(function* () {
      yield* HttpServer.serveEffect(
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest
          received.push({ url: request.url, body: request.method === 'POST' ? yield* Effect.orDie(request.text) : '' })
          return yield* respond(request)
        }),
      )
      return yield* HttpServer.addressFormattedWith(address => Effect.succeed(address))
    }).pipe(Effect.provideContext(context))

    return { baseUrl, received }
  })

export const pngBytes = (): Uint8Array => Result.getOrThrow(Base64.decode(pngBase64))
