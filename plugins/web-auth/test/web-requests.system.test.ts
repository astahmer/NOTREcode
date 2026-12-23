import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Deferred, Effect, FileSystem, Layer, Path, Schema, Stream } from 'effect'
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { builtCli } from '@notrecode/cli-testing/served'

const Created = Schema.Struct({
  requestId: Schema.String,
  matchCode: Schema.String,
  host: Schema.String,
  expiresAt: Schema.Int,
  approveCommand: Schema.String,
  otherHome: Schema.Boolean,
})
const Approved = Schema.Struct({ _tag: Schema.Literal('Approved'), token: Schema.String, participant: Schema.Struct({ id: Schema.String }) })

/** What the served page sends: a same-origin JSON POST. */
const post = (url: string, route: string, body: Schema.Json) =>
  Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient
    const response = yield* client.execute(
      HttpClientRequest.post(`${url}${route}`).pipe(HttpClientRequest.setHeader('origin', url), HttpClientRequest.bodyJsonUnsafe(body)),
    )

    return { status: response.status, body: yield* response.text }
  })

/**
 * Every process here is its own `node apps/cli/src/main.ts`: the claim is that a request the server process records is
 * approved from a separate CLI process on the same installation, and the waiting browser gets its session. No page is
 * rendered (the browser's side is two HTTP calls), so no browser runs; the hints, the log line, the alias and the inbox
 * deny run in-process in `web-requests.test.ts`.
 */
describe('notre web requests across processes', () => {
  it.live(
    'a browser asks the running `notre serve`; another CLI process runs `notre approve <match code>`; the browser gets a session',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
        const script = yield* builtCli
        const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-web-requests-' })
        const home = path.join(root, 'home')
        yield* fs.makeDirectory(home, { recursive: true })
        // HOME is the scratch root: the default `~/.notrecode` is never the developer's own installation.
        const env = { HOME: root, NOTRECODE_HOME: home, NOTRECODE_PROJECT: home, NOTRECODE_SHARED_SERVER: 'off', NO_COLOR: '1' }

        const notre = (args: ReadonlyArray<string>) =>
          Effect.scoped(
            Effect.gen(function* () {
              const child = yield* spawner.spawn(ChildProcess.make('node', [script, ...args], { env, extendEnv: true, stdin: 'ignore', killSignal: 'SIGKILL' }))
              const [stdout, stderr, exitCode] = yield* Effect.all(
                [Stream.mkString(Stream.decodeText(child.stdout)), Stream.mkString(Stream.decodeText(child.stderr)), child.exitCode],
                { concurrency: 'unbounded' },
              )

              return { stdout, stderr, exitCode: Number(exitCode) }
            }),
          )

        const server = yield* spawner.spawn(
          ChildProcess.make('node', [script, 'serve', '--no-hot', '--port', '0'], {
            env,
            extendEnv: true,
            stdin: 'ignore',
            killSignal: 'SIGKILL',
          }),
        )
        const url = yield* Deferred.make<string>()
        yield* Effect.forkScoped(
          server.stdout.pipe(
            Stream.decodeText,
            Stream.splitLines,
            Stream.runForEach(line => (line.startsWith('http://') ? Deferred.succeed(url, line) : Effect.void)),
          ),
        )
        const served = yield* Deferred.await(url)

        const asked = yield* post(served, '/web/request', { name: 'Laptop' })
        assert.strictEqual(asked.status, 200, asked.body)
        const request = Schema.decodeUnknownSync(Schema.fromJsonString(Created))(asked.body)

        const approvedRun = yield* notre(['approve', request.matchCode])
        assert.strictEqual(approvedRun.exitCode, 0, approvedRun.stderr)
        assert.include(approvedRun.stdout, 'approved')

        const status = yield* post(served, '/web/request/status', { requestId: request.requestId })
        assert.strictEqual(status.status, 200)
        const session = Schema.decodeUnknownSync(Schema.fromJsonString(Approved))(status.body)
        assert.match(session.token, /^mws_/u)
        assert.strictEqual(session.participant.id, 'local', 'the browser acts as the owner who approved')
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, FetchHttpClient.layer))),
    // One `notre serve` and one CLI process from source.
    60_000,
  )
})
