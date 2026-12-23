import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { layerStaticTokens, makeConnectionRegistry, type SessionRecord, serve } from '@notrecode/transport'
import { ConfigProvider, Effect, FileSystem, Layer, Option, Path, PlatformError, Schema, Stream } from 'effect'
import { FetchHttpClient } from 'effect/http'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { withCaller } from '../src/caller.ts'
import { bufferedOutput } from '../src/output.ts'
import { version } from '../src/version.ts'
import { runCliIn } from '@notrecode/cli-testing'
import { scratch, type Scratch } from '@notrecode/cli-testing/scratch'

/**
 * Chunk C: the CLI's remote calls say who they are. The server's opt-in registry (chunk A) is what records it, so each
 * case runs a real transport app — the same `serve` `notre serve` runs — with a registry on, and drives it through the
 * CLI's own remote path (`withCaller`, the caller every `--remote-url` command uses).
 */

const whoami = defineOperation({ id: 'client-info.whoami', kind: 'query', input: Schema.Struct({}), output: Schema.String })
const ticks = defineOperation({ id: 'client-info.ticks', kind: 'stream', input: Schema.Struct({}), output: Schema.Number })

const token = 'me-token'

/** A real transport app with chunk A's registry on, one token, and the two operations this file calls. */
const served = Effect.gen(function* () {
  const registry = yield* makeConnectionRegistry()
  const plugin = definePlugin({
    id: 'client-info',
    version: '1.0.0',
    operations: [whoami, ticks],
    setup: Effect.succeed([
      contribute(whoami).impl({ name: 'who', run: () => Effect.succeed('hello') }),
      contribute(ticks).impl({ name: 'one', run: () => Stream.make(1) }),
    ]),
  })
  const kernel = yield* makeKernel([plugin])
  const server = yield* serve({ expose: () => true, port: 0, connections: registry }).pipe(
    Effect.provideService(Kernel, kernel),
    Effect.provide(layerStaticTokens(new Map([[token, { participant: { id: 'me', kind: 'human' }, scope: {} }]]))),
  )

  return { registry, url: server.url }
})

/** `<home>/config.json` with the one token the CLI resolves and sends, as `notre serve` would read it. */
const configured = (dirs: Scratch) =>
  dirs.writeFile(`${dirs.home}/config.json`, JSON.stringify({ server: { tokens: [{ token: 'secret:ME', participant: { id: 'me', kind: 'human' } }] } }))

/** The environment a remote command boots with: a scratch home, the token's secret, and this case's variables. */
const cliEnvironment = (options: { readonly dirs: Scratch; readonly env: Readonly<Record<string, string>> }) =>
  ConfigProvider.layer(
    ConfigProvider.fromEnv({
      env: {
        HOME: options.dirs.home,
        NOTRECODE_HOME: options.dirs.home,
        NOTRECODE_PROJECT: options.dirs.project,
        NOTRECODE_SECRET_ME: token,
        ...options.env,
      },
    }),
  )

/** The opened sessions a registry handed its listener: a WebSocket session is forgotten when it closes. */
const opened = (registry: { subscribeOpened: (listener: (record: SessionRecord) => void) => () => void }) => {
  const records: Array<SessionRecord> = []
  registry.subscribeOpened(record => void records.push(record))
  return records
}

/** What `uname -n` prints here, read the way the CLI reads it: the expected machine name, from its real source. */
const machineName = Effect.scoped(
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const child = yield* spawner.spawn(ChildProcess.make('uname', ['-n'], { stdin: 'ignore', stderr: 'ignore' }))
    const first = yield* child.stdout.pipe(Stream.decodeText, Stream.splitLines, Stream.runHead)

    return Option.map(first, line => line.trim())
  }),
)

describe('the CLI names itself to a remote server', () => {
  it.live(
    'a remote call and a remote stream carry kind, name, version, user, machine name and platform',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* configured(dirs)
        const server = yield* served
        const host = Option.getOrThrow(yield* machineName)
        const buffered = yield* bufferedOutput
        const environment = Layer.mergeAll(FetchHttpClient.layer, buffered.layer, cliEnvironment({ dirs, env: { USER: 'ada', OSTYPE: 'darwin24' } }))
        const expected = { kind: 'cli', name: 'notre', version, user: 'ada', host, platform: 'darwin24' } as const

        // HTTP: one `POST /invoke/<id>` per unary call.
        const called = yield* withCaller({ _tag: 'Remote', url: server.url }, { capabilities: [] }, caller => caller.invoke(whoami, {})).pipe(
          Effect.provide(environment),
        )
        assert.strictEqual(called, 'hello')
        const record = server.registry.snapshot().find(session => session.transport === 'http')
        assert.deepStrictEqual(record?.client, expected)

        // WebSocket: the transport's stream, with the same identity in its Hello.
        const sessions = opened(server.registry)
        const elements = yield* withCaller({ _tag: 'Remote', url: server.url }, { capabilities: [] }, caller =>
          Stream.runCollect(caller.stream(ticks, {})),
        ).pipe(Effect.provide(environment))
        assert.deepStrictEqual([...elements], [1])
        const socket = sessions.find(session => session.transport === 'websocket')
        assert.deepStrictEqual(socket?.client, expected)
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // One runtime boot (a scratch home), one HTTP call and one WebSocket stream.
    60_000,
  )

  it.live(
    'an environment without USER, and a machine without `uname`, still reaches the server: the fields are omitted',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* configured(dirs)
        const server = yield* served
        // A spawner that fails like a machine with no `uname` on PATH: the identity loses its host and still travels.
        const withoutUname = Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make(() =>
            Effect.fail(PlatformError.systemError({ _tag: 'NotFound', module: 'ChildProcess', method: 'spawn', description: 'no uname' })),
          ),
        )
        const buffered = yield* bufferedOutput
        const environment = Layer.mergeAll(FetchHttpClient.layer, buffered.layer, withoutUname, cliEnvironment({ dirs, env: {} }))

        const called = yield* withCaller({ _tag: 'Remote', url: server.url }, { capabilities: [] }, caller => caller.invoke(whoami, {})).pipe(
          Effect.provide(environment),
        )
        assert.strictEqual(called, 'hello')
        const record = server.registry.snapshot().find(session => session.transport === 'http')
        assert.deepStrictEqual(record?.client, { kind: 'cli', name: 'notre', version })
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // One runtime boot (a scratch home) and one HTTP call.
    60_000,
  )

  it.live(
    'a local command never asks the machine its name: only a remote call spawns `uname`',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* configured(dirs)
        const server = yield* served
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        // A `uname` earlier on PATH than the real one leaves a mark, so a spawn is observable without a fake spawner.
        const stub = path.join(dirs.root, 'stub')
        const marker = path.join(dirs.root, 'uname-ran')
        const realPath = process.env.PATH ?? '/usr/bin:/bin'
        yield* fs.makeDirectory(stub)
        yield* fs.writeFileString(path.join(stub, 'uname'), `#!/bin/sh\ntouch "${marker}"\nPATH="${realPath}" exec uname "$@"\n`)
        yield* fs.chmod(path.join(stub, 'uname'), 0o755)
        // The child-process spawner inherits this process's environment; a ConfigProvider would not reach it.
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            const before = process.env.PATH ?? ''
            process.env.PATH = `${stub}:${before}`
            return before
          }),
          before => Effect.sync(() => void (process.env.PATH = before)),
        )

        const local = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['ops', 'list'], env: {} })
        assert.isTrue(local.success, local.output)
        assert.isFalse(yield* fs.exists(marker), 'a local command never spawns `uname`')

        const buffered = yield* bufferedOutput
        yield* withCaller({ _tag: 'Remote', url: server.url }, { capabilities: [] }, caller => caller.invoke(whoami, {})).pipe(
          Effect.provide(Layer.mergeAll(FetchHttpClient.layer, buffered.layer, cliEnvironment({ dirs, env: {} }))),
        )
        assert.isTrue(yield* fs.exists(marker), 'a remote call asks the machine its name')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // One local CLI boot and one remote call through a scratch server.
    60_000,
  )
})
