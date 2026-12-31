import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { makeNodeHttpServer } from '@notrecode/transport'
import { Config, Console, Effect, FileSystem, Path, Random, Schema } from 'effect'
import { HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http'

/**
 * The two `notre` commands a worker runs when a person chooses its machine, small enough to start in a unit test: `serve`
 * records itself in `servers/served.json` and answers `/health` and `/web/login`; `web sign-in` mints a one-time code. The
 * real program goes through the same steps in `apps/web/test/runs-on-connect.system.test.ts`. Every call adds a line to `calls`
 * in its home, and `STAND_IN` names what goes wrong: `never` (serves, never answers), `exits`, `refuses` (every code).
 */
const Login = Schema.Struct({ code: Schema.String })

const program = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const home = yield* Config.String('NOTRECODE_HOME')
  const mode = yield* Config.String('STAND_IN').pipe(Config.withDefault('works'))
  const args = process.argv.slice(2)
  const codes = path.join(home, 'codes')
  yield* fs.makeDirectory(path.join(home, 'servers'), { recursive: true })
  yield* fs.makeDirectory(codes, { recursive: true })
  yield* fs.writeFileString(path.join(home, 'calls'), `${process.pid} ${args.join(' ')}\n`, { flag: 'a' })

  if (args[0] === 'web') {
    const code = `one-time-${yield* Random.nextIntBetween(1, Number.MAX_SAFE_INTEGER)}`
    yield* fs.writeFileString(path.join(codes, code), '')
    yield* fs.writeFileString(path.join(home, 'minted'), `${code}\n`, { flag: 'a' })
    return yield* Console.log(JSON.stringify({ link: `${args[args.indexOf('--origin') + 1] ?? ''}/#login=${code}` }))
  }
  if (mode === 'exits') return yield* Effect.sync(() => process.exit(3))
  if (mode === 'never') return yield* Effect.never

  const server = yield* makeNodeHttpServer({ port: 0, host: '127.0.0.1' })
  yield* server.serve(
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest
      if (request.url === '/health') return HttpServerResponse.jsonUnsafe({ status: 'ok' })
      if (request.method !== 'POST' || request.url !== '/web/login') return HttpServerResponse.text('not found', { status: 404 })
      const { code } = yield* Effect.flatMap(request.json, Schema.decodeUnknownEffect(Login))
      // Removing the file spends the code: a second use finds none.
      const redeemed = mode !== 'refuses' && (yield* fs.remove(path.join(codes, code)).pipe(Effect.isSuccess))

      return redeemed
        ? HttpServerResponse.jsonUnsafe({ token: 'mws_stand_in_session', participant: { id: 'owner', kind: 'human' }, expiresAt: 1 })
        : HttpServerResponse.jsonUnsafe({ error: 'this code is unknown or spent' }, { status: 401 })
    }),
  )
  yield* fs.writeFileString(
    path.join(home, 'servers', 'served.json'),
    JSON.stringify({ pid: process.pid, url: HttpServer.formatAddress(server.address), password: 'never-read-by-a-worker' }),
  )
  yield* Effect.never
})

NodeRuntime.runMain(program.pipe(Effect.scoped, Effect.provide(NodeServices.layer)))
