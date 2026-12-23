import * as NodeServices from '@effect/platform-node/NodeServices'
import * as NodeSocket from '@effect/platform-node/NodeSocket'
import { assert, describe, it } from '@effect/vitest'
import { Deferred, Effect, Layer, Option, Schema, type Scope } from 'effect'
import { Socket } from 'effect/socket'
import { runCliIn, startCli } from '@notrecode/cli-testing'
import { scratch, type Scratch } from '@notrecode/cli-testing/scratch'

/**
 * `notre fleet workers` prints the architecture each worker advertised, in its platform cell: `linux arm64` for a worker
 * that sent one, `linux —` for a worker from before the field, which reports `unknown` and must not be guessed at from
 * its name or its platform. The `--json` result is the operation's own shape, so the same value is readable there.
 *
 * Two hand-written enrollments, not real workers: a probe would report this machine's hardware, and the cell under test is
 * what the coordinator was *told*.
 */

/** One `fleet.enroll` answer, as `--json` prints it. */
const Enrollment = Schema.Struct({ url: Schema.String, token: Schema.String, expiresInMs: Schema.Number })

/** What a worker reads back from the coordinator: `Welcome`, or `Denied` with the reason it was refused. */
const Answer = Schema.Struct({ _tag: Schema.String, reason: Schema.optionalKey(Schema.String) })

/** One row of `fleet workers --json`, cut down to what this test compares. */
const Row = Schema.Struct({ id: Schema.String, arch: Schema.String })

/** The three JSON texts this test reads: `fleet.enroll --json`, one coordinator frame, and `fleet.workers --json`. */
const decodeEnrollment = Schema.decodeUnknownSync(Schema.fromJsonString(Enrollment))
const decodeAnswer = Schema.decodeUnknownSync(Schema.fromJsonString(Answer))
const decodeRows = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(Row)))

/**
 * One hand-written enrollment: send this `Hello` and wait for the answer. The socket stays open in the caller's scope,
 * because a closed connection is a lost worker and the command under test would then print an empty table.
 */
const join = (input: { readonly url: string; readonly hello: string }) =>
  Effect.gen(function* () {
    const socket = yield* Socket.makeWebSocket(input.url)
    const writer = yield* socket.writer
    const pull = yield* Socket.readerString(socket)
    const greeting = yield* Deferred.make<string>()
    // A WebSocket only flushes to a peer whose frames are read, so this reader stays forked for the test's whole scope.
    yield* Effect.forkScoped(
      pull.pipe(
        Effect.flatMap(texts =>
          Effect.sync(() => {
            for (const text of texts) Deferred.doneUnsafe(greeting, Effect.succeed(text))
          }),
        ),
        Effect.forever,
        Effect.ignore,
      ),
    )
    yield* writer.write(input.hello)
    const answered = yield* Deferred.await(greeting).pipe(Effect.timeoutOption('10 seconds'))
    if (Option.isNone(answered)) assert.fail('the coordinator neither welcomed nor denied this enrollment within 10 s')
    const answer = decodeAnswer(Option.getOrThrow(answered))
    assert.strictEqual(answer._tag, 'Welcome', `enrollment refused: ${answer.reason ?? 'no reason given'}`)
  })

/**
 * One hand-written `Hello`, at fleet wire version 2 (a version 1 worker is refused at the join). A worker without the
 * architecture field sends no `arch`: the platform it names is all the coordinator was told. A current worker sends the
 * architecture it measured, beside that platform.
 */
const hello = (input: { readonly token: string; readonly id: string; readonly arch?: string }) => {
  const legacy = {
    _tag: 'Hello',
    token: input.token,
    workerId: input.id,
    capabilities: { cpus: 1, slots: 1, tools: ['node'], platform: 'linux', streams: true },
    cachedBlobs: [],
    wireVersions: [2],
  }
  if (input.arch === undefined) return JSON.stringify(legacy)
  return JSON.stringify({
    ...legacy,
    capabilities: { ...legacy.capabilities, arch: input.arch },
  })
}

const layers = Layer.mergeAll(NodeServices.layer, NodeSocket.layerWebSocketConstructor)

const live = (
  name: string,
  test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Socket.WebSocketConstructor | Scope.Scope>,
  timeout?: number,
) => it.live(name, () => test().pipe(Effect.scoped, Effect.provide(layers), Effect.orDie), timeout)

/** Every line the command printed, as a person at an 80-column terminal reads it: nothing wider than the terminal. */
const assertFitsColumns = (text: string, dirs: Scratch) => {
  for (const line of text.split('\n')) assert.isAtMost(line.length, 80, `${line} is ${line.length} cells wide, and the table is laid out for 80 (${dirs.root})`)
}

describe('notre fleet workers architecture', () => {
  live(
    'distinguishes arm64, x64 and unknown',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* dirs.writeFile(
          `${dirs.home}/config.json`,
          JSON.stringify({
            // The coordinator rides on the running server: `fleet.workers` answers only where it is hosted.
            plugins: { builtin: { fleet: { enabled: true } } },
            server: { tokens: [{ token: 'secret:T', participant: { id: 'me', kind: 'human' } }] },
          }),
        )
        const env = { NOTRECODE_SECRET_T: 'token' }
        const server = yield* startCli({ home: dirs.home, project: dirs.project, args: ['serve', '--port', '0'], env })
        const url = yield* server.nextLine
        yield* Effect.addFinalizer(() => server.stop)
        const notre = (args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args, env })

        // `--port 0` picks a port, so every command names the server it is not configured with.
        const enrolled = yield* notre(['fleet', 'enroll', '--json', '--remote-url', url])
        assert.isTrue(enrolled.success, `${enrolled.failure?.message ?? ''}\n${enrolled.output}`)
        const { url: workerUrl, token } = decodeEnrollment(enrolled.stdout)

        // Three enrollments, in this order: the token is reusable until it expires, so all three present it before then.
        yield* join({ url: workerUrl, hello: hello({ token, id: 'legacy-1' }) })
        yield* join({ url: workerUrl, hello: hello({ token, id: 'intel-1', arch: 'x64' }) })
        yield* join({ url: workerUrl, hello: hello({ token, id: 'arm-1', arch: 'arm64' }) })

        const text = yield* notre(['fleet', 'workers', '--remote-url', url])
        assert.isTrue(text.success, `${text.failure?.message ?? ''}\n${text.output}`)
        // The platform cell carries the architecture the worker reported: it is not in the worker's name, so a table that
        // omits it leaves the column saying `linux` for an arm64 machine just as for an x64 one, and a worker that never
        // reported one says so rather than borrowing a neighbour's.
        assert.match(text.stdout, /^legacy-1 +1 +1 +node +linux — +- +0 blobs$/mu)
        assert.match(text.stdout, /^intel-1 +1 +1 +node +linux x64 +- +0 blobs$/mu)
        assert.match(text.stdout, /^arm-1 +1 +1 +node +linux arm64 +- +0 blobs$/mu)
        assertFitsColumns(text.stdout, dirs)

        const rows = decodeRows((yield* notre(['fleet', 'workers', '--json', '--remote-url', url])).stdout)
        assert.deepStrictEqual(
          rows.map(row => [row.id, row.arch]),
          [
            ['legacy-1', 'unknown'],
            ['intel-1', 'x64'],
            ['arm-1', 'arm64'],
          ],
        )
      }),
    // One serve boot (the whole server profile, SQLite, every capability) and three commands over it.
    120_000,
  )
})
