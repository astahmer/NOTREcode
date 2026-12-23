import * as NodeCrypto from '@effect/platform-node/NodeCrypto'
import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Config, ConfigProvider, Console, Effect, FileSystem, Layer, Stdio, Stream } from 'effect'
import { testRemote } from '../client.ts'

/**
 * The client of `detached-stub.sh` in one process: a Node start for each of its commands was most of what the stub cost.
 * A line on stdin says that `$STUB/ask` holds a command: the number of its words, the words, then the environment,
 * each ended by a NUL. Its output goes to `$STUB/out` and `$STUB/err`, its exit code to `$STUB/code`, and then a line to the
 * `$STUB/answer` pipe.
 */
const program = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const stub = yield* Config.String('STUB')
  const answer = Effect.fnUntraced(function* () {
    const [count = '0', ...fields] = (yield* fs.readFileString(`${stub}/ask`)).split('\0').slice(0, -1)
    const words = fields.slice(0, Number(count))
    const env = Object.fromEntries(fields.slice(words.length).map(pair => [pair.slice(0, pair.indexOf('=')), pair.slice(pair.indexOf('=') + 1)] as const))
    // The processes the client starts inherit this environment, as they would from a client of their own.
    yield* Effect.sync(() => {
      process.env = env
    })
    const said = { out: '', err: '' }
    const console: Console.Console = Object.assign(Object.create(globalThis.console), {
      log: (...parts: ReadonlyArray<unknown>) => {
        said.out += `${parts.join(' ')}\n`
      },
      error: (...parts: ReadonlyArray<unknown>) => {
        said.err += `${parts.join(' ')}\n`
      },
    })
    const code = yield* testRemote(words).pipe(
      Effect.catchCause(() => Effect.succeed(1)),
      Effect.provideService(Console.Console, console),
      Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env })),
    )
    yield* fs.writeFileString(`${stub}/out`, said.out)
    yield* fs.writeFileString(`${stub}/err`, said.err)
    yield* fs.writeFileString(`${stub}/code`, String(code))
    yield* fs.writeFileString(`${stub}/answer`, '\n')
  })

  yield* (yield* Stdio.Stdio).stdin.pipe(Stream.decodeText, Stream.splitLines, Stream.runForEach(answer))
})

NodeRuntime.runMain(program.pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layerDigest, NodeCrypto.layerSecureRandom))))
