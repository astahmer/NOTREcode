import * as NodeCrypto from '@effect/platform-node/NodeCrypto'
import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Effect, Layer, Stdio } from 'effect'
import { testRemote } from './client.ts'
import { InPlace } from './detached-main.ts'

const program = Effect.gen(function* () {
  const code = yield* testRemote(yield* (yield* Stdio.Stdio).args)
  yield* Effect.sync(() => {
    process.exitCode = code
  })
})

/** Windows has no `execve`: there no wait hands its process over, and each keeps its Node process (detached-main.ts). */
const inPlace =
  process.execve === undefined
    ? Layer.empty
    : Layer.succeed(InPlace, {
        command: [process.execPath, ...process.execArgv, `${import.meta.dirname}/again.ts`],
        become: (program, args, environment) =>
          Effect.sync(() => {
            process.execve?.(program, [program, ...args], { ...process.env, ...environment })
          }),
      })

NodeRuntime.runMain(program.pipe(Effect.provide(Layer.mergeAll(inPlace, NodeServices.layer, NodeCrypto.layerDigest, NodeCrypto.layerSecureRandom))), {
  disableErrorReporting: true,
})
