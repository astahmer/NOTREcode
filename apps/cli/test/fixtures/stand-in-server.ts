import * as NodeServices from '@effect/platform-node/NodeServices'
import { Host } from '@notrecode/host'
import { makeNodeHttpServer } from '@notrecode/transport'
import { Clock, Config, Console, Effect, FileSystem, Option, Path, Stream } from 'effect'
import { HttpServer, HttpServerResponse } from 'effect/http'

/**
 * A `notre serve` as the guard sees one (`serve-guard.test.ts`): it holds the home's lock, records its address, answers
 * `/health`, and takes both files away on SIGTERM. `<home>/mode` says what goes wrong: `dies` ends at once, `mute` never
 * answers. `serve guard` only notes that it was asked.
 */
const variable = (name: string) => Config.option(Config.String(name)).pipe(Effect.map(Option.getOrNull))

const program = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const host = yield* Host
  const home = yield* Config.String('NOTRECODE_HOME')
  const args = globalThis.process.argv.slice(2)
  const mode = (yield* fs.readFileString(path.join(home, 'mode'))).trim()
  const note = (file: string, line: string) => fs.writeFileString(path.join(home, file), `${line}\n`, { flag: 'a' })
  if (args[1] === 'guard') {
    yield* note('asked', 'asked')
    return yield* host.setExitCode(mode === 'dies' ? 1 : 0)
  }
  yield* note(
    'starts',
    JSON.stringify({
      pid: host.pid,
      args,
      cwd: globalThis.process.cwd(),
      niceness: yield* host.niceness(host.pid),
      project: yield* variable('NOTRECODE_PROJECT'),
      profile: yield* variable('NOTRECODE_PROFILE'),
      startedBy: yield* variable('NOTRECODE_SERVE_STARTED_BY'),
    }),
  )
  yield* Console.log('the stand-in server starts')
  if (mode === 'dies') {
    yield* Console.error('error: the stand-in cannot start')
    return yield* host.setExitCode(1)
  }
  const files = { lock: path.join(home, 'servers', 'serve.lock'), record: path.join(home, 'servers', 'served.json') }
  const server = yield* makeNodeHttpServer({ port: Number(args[args.indexOf('--port') + 1]), host: '127.0.0.1' })
  yield* server.serve(mode === 'mute' ? Effect.never : Effect.succeed(HttpServerResponse.text('{"status":"ok"}')))
  yield* fs.writeFileString(files.lock, JSON.stringify({ pid: host.pid }))
  // Renamed into place, as the real one does: a reader never sees half a record.
  yield* fs.writeFileString(
    `${files.record}.tmp`,
    JSON.stringify({
      schema: 3,
      pid: host.pid,
      url: HttpServer.formatAddress(server.address),
      startedAt: yield* Clock.currentTimeMillis,
      safe: false,
      safeHint: null,
      startedBy: (yield* variable('NOTRECODE_SERVE_STARTED_BY')) ?? undefined,
    }),
  )
  yield* fs.rename(`${files.record}.tmp`, files.record)
  yield* host.onSignal('SIGTERM').pipe(Stream.runHead)
  yield* fs.remove(files.record, { force: true })
  yield* fs.remove(files.lock, { force: true })
})

// Not `NodeRuntime.runMain`, which would interrupt this on the signal it waits for.
Effect.runFork(program.pipe(Effect.scoped, Effect.provide(NodeServices.layer)))
