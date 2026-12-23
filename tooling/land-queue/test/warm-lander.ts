import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import * as NodeSocketServer from '@effect/platform-node/NodeSocketServer'
import { Cause, Config, ConfigProvider, Console, Effect, FileSystem, Layer, Runtime, Semaphore, Stdio, Stream } from 'effect'
import { Socket } from 'effect/socket'

/** What each of the gate's command files exports, for its own `import.meta.main` and for this process. */
interface Command {
  readonly program: Effect.Effect<unknown, unknown, NodeServices.NodeServices>
}

interface Call {
  readonly file: string
  readonly cwd: string
  readonly args: ReadonlyArray<string>
  readonly env: Record<string, string>
}

const parse = (text: string): Call | undefined => {
  const [count = '', cwd = '', file = '', ...fields] = text.split('\0')
  const args = fields.slice(0, Number(count))
  const env = fields.slice(args.length)
  // The empty field that ends a call, then what follows its NUL.
  if (count === '' || args.length < Number(count) || env.length < 2 || env.at(-2) !== '') return undefined

  return {
    cwd,
    file,
    args,
    env: Object.fromEntries(env.slice(0, -2).map(pair => [pair.slice(0, pair.indexOf('=')), pair.slice(pair.indexOf('=') + 1)] as const)),
  }
}

/** One call at a time: the folder and the environment belong to the process. */
const answer = Effect.fnUntraced(function* (call: Call) {
  yield* Effect.sync(() => {
    process.chdir(call.cwd)
    process.env = { ...call.env }
    process.argv = [process.execPath, call.file, ...call.args]
    process.exitCode = undefined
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
  const { program }: Command = yield* Effect.promise(() => import(call.file))
  const exit = yield* program.pipe(
    // What `NodeRuntime.runMain` does with a failure.
    Effect.tapCause(cause => (Runtime.getErrorReported(Cause.squash(cause)) ? Effect.logError(cause) : Effect.void)),
    Effect.provide(Layer.merge(NodeServices.layer, Stdio.layerTest({ args: Effect.succeed(call.args) }))),
    Effect.provideService(Console.Console, console),
    Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env: call.env })),
    Effect.exit,
  )
  const ended = yield* Effect.callback<number>(resume => Runtime.defaultTeardown(exit, value => resume(Effect.succeed(value))))
  // A command that succeeds can still have set the code its process ends with.
  const code = ended === 0 ? Number(process.exitCode ?? 0) : ended

  return { ...said, code }
})

/**
 * The gate's own Node commands for the stubs that run a whole fake gate, started once per stub by `warm-lander.sh`: 36 of
 * a gate's 43 Node starts were these. A call is what a fresh start gets, each ended by a NUL: the number of arguments, the
 * folder, the file, the arguments, the environment, and an empty field. It is answered as a fresh start answers: its own
 * layers, folder and environment, its output in `<n>.out` and `<n>.err`, then `<n> <exit code>`. It ends with its stdin.
 */
const main = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const dir = yield* Config.String('WARM_LANDER_DIR')
  const turn = yield* Semaphore.make(1)
  const server = yield* NodeSocketServer.make({ host: '127.0.0.1', port: 0 })
  if (server.address._tag !== 'InetAddressV4') return yield* Effect.die(new Error('expected loopback IPv4'))
  let calls = 0

  const serve = Effect.fnUntraced(function* (socket: Socket.Socket) {
    const pull = yield* Socket.readerString(socket)
    const writer = yield* socket.writer
    let text = ''
    let call = parse(text)
    while (call === undefined) {
      text += (yield* pull).join('')
      call = parse(text)
    }
    const id = String((calls += 1))
    const said = yield* turn.withPermit(answer(call))
    yield* fs.writeFileString(`${dir}/${id}.out`, said.out)
    yield* fs.writeFileString(`${dir}/${id}.err`, said.err)
    yield* writer.write(`${id} ${String(said.code)}\n`)
    // The client closes first; one that was killed is gone already.
    yield* pull.pipe(Effect.forever, Effect.ignore)
  })

  const ended = (yield* Stdio.Stdio).stdin.pipe(Stream.runDrain)
  yield* Console.log(String(server.address.port))
  yield* Effect.raceFirst(
    server.run(socket => serve(socket).pipe(Effect.scoped, Effect.ignore)),
    ended,
  )
})

NodeRuntime.runMain(main.pipe(Effect.scoped, Effect.provide(NodeServices.layer)))
