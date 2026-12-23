import * as NodeCrypto from '@effect/platform-node/NodeCrypto'
import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Effect, Layer, Stdio } from 'effect'
import { testRemote } from './client.ts'

const program = Effect.gen(function* () {
  const code = yield* testRemote(yield* (yield* Stdio.Stdio).args)
  yield* Effect.sync(() => {
    process.exitCode = code
  })
})

NodeRuntime.runMain(program.pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layerDigest, NodeCrypto.layerSecureRandom))), {
  disableErrorReporting: true,
})
