import * as NodeServices from '@effect/platform-node/NodeServices'
import * as NodeSocketServer from '@effect/platform-node/NodeSocketServer'
import { assert, describe, it } from '@effect/vitest'
import { Duration, Effect, FileSystem, Path, Ref, Schedule, Schema, Stream } from 'effect'
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { runCliIn } from '@notrecode/cli-testing'
import { scratch, withScript } from '@notrecode/cli-testing/scratch'

/**
 * `plans/17-verification-debt.md` OB1: the OTLP exporter (`plugins/tracing/src/otlp.ts`) against a real collector,
 * not a stand-in. A scratch home exports to a Jaeger all-in-one bound to loopback ports, one scripted turn runs a shell
 * tool, and the trace id the local store reports for that turn (`notre traces list`) is the trace id Jaeger answers with —
 * carrying the span names the turn produced. A span that never left the process is invisible here, which is the claim.
 *
 * The collector comes from the host: `nix run nixpkgs#jaeger` leaves `jaeger-all-in-one` on PATH, or
 * `NOTRECODE_VERIFY_JAEGER_BIN` names it — the v1 all-in-one binary (what nixpkgs' `jaeger` is), whose ports are flags; a
 * v2 `jaeger` takes a config file instead and is not started here. With neither binary this file skips; the periodic
 * check (`verification/src/checks/otlp-collector.ts`) reports that reason instead of pretending it ran.
 */
const jaegerBinary = globalThis.process?.env['NOTRECODE_VERIFY_JAEGER_BIN'] ?? ''

/** One scripted turn that runs a command and answers: a model call, a tool call, then the reply. */
const script = JSON.stringify([
  { text: ['Running it.'], toolCalls: [{ name: 'shell_run', params: { command: 'printf jaeger' } }], usage: { inputTokens: 10, outputTokens: 3 } },
  { text: ['It printed jaeger.'], usage: { inputTokens: 12, outputTokens: 4 } },
])

/** What Jaeger answers on `/api/traces/<id>`: the spans of one trace, by operation name. */
const JaegerTrace = Schema.Struct({
  data: Schema.Array(
    Schema.Struct({
      traceID: Schema.String,
      spans: Schema.Array(Schema.Struct({ operationName: Schema.String })),
    }),
  ),
})
const decodeTrace = Schema.decodeUnknownEffect(Schema.fromJsonString(JaegerTrace))
/** What a trace Jaeger does not hold decodes to: no data at all. */
const emptyTrace: typeof JaegerTrace.Type = { data: [] }

/** Where the exporter posts: `<endpoint>/v1/traces`, and the endpoint is the collector base URL. */
const endpointOf = (port: number) => `http://127.0.0.1:${port}`

/**
 * Ports nothing else holds: one bound socket per port, all still open while their numbers are read, then released
 * together — a closed `:0` socket may be handed out again, an open one may not. Jaeger binds them a moment later.
 */
const freePorts = (count: number) =>
  Effect.scoped(
    Effect.forEach(
      Array.from({ length: count }, (_unused, index) => index),
      () =>
        Effect.map(NodeSocketServer.makeWebSocket({ port: 0, host: '127.0.0.1' }), server => {
          const address = server.address
          if (address._tag !== 'InetAddressV4') throw new Error(`expected an IPv4 bound address, got ${address._tag}`)
          return address.port
        }),
      { concurrency: 'unbounded' },
    ),
  )

interface JaegerPorts {
  readonly otlpHttp: number
  readonly otlpGrpc: number
  readonly collectorHttp: number
  readonly collectorGrpc: number
  readonly queryHttp: number
  readonly queryGrpc: number
  readonly admin: number
}

/** The seven port numbers, named: a missing one is a failing free-port lookup, not a port `undefined`. */
const namedPorts = (ports: ReadonlyArray<number>): JaegerPorts => {
  const at = (index: number) => {
    const port = ports[index]
    if (port === undefined) throw new Error(`expected seven free ports, got ${ports.length}`)
    return port
  }
  return {
    otlpHttp: at(0),
    otlpGrpc: at(1),
    collectorHttp: at(2),
    collectorGrpc: at(3),
    queryHttp: at(4),
    queryGrpc: at(5),
    admin: at(6),
  }
}

/**
 * Jaeger all-in-one on loopback only, with every port it opens chosen here so a second run on the box cannot collide.
 * It is killed with the test's scope; its output is drained into one place so a startup failure can be quoted.
 */
const startJaeger = (ports: JaegerPorts) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const child = yield* spawner.spawn(
      ChildProcess.make(
        jaegerBinary,
        [
          '--collector.otlp.enabled=true',
          `--collector.otlp.http.host-port=127.0.0.1:${ports.otlpHttp}`,
          `--collector.otlp.grpc.host-port=127.0.0.1:${ports.otlpGrpc}`,
          `--collector.http-server.host-port=127.0.0.1:${ports.collectorHttp}`,
          `--collector.grpc-server.host-port=127.0.0.1:${ports.collectorGrpc}`,
          `--query.http-server.host-port=127.0.0.1:${ports.queryHttp}`,
          `--query.grpc-server.host-port=127.0.0.1:${ports.queryGrpc}`,
          `--admin.http.host-port=127.0.0.1:${ports.admin}`,
        ],
        { killSignal: 'SIGKILL' },
      ),
    )
    // Both pipes are read, not ignored: a collector whose log blocks mid-startup never becomes ready.
    const collected = yield* Ref.make<ReadonlyArray<string>>([])
    const drain = (stream: Stream.Stream<Uint8Array, unknown>) =>
      Stream.decodeText(stream).pipe(
        Stream.runForEach(line => Ref.update(collected, lines => [...lines, line].slice(-40))),
        Effect.ignore,
      )
    yield* Effect.forkScoped(drain(child.stdout))
    yield* Effect.forkScoped(drain(child.stderr))

    const output = () => Ref.get(collected).pipe(Effect.map(lines => lines.join('')))
    return { child, output }
  })

describe.skipIf(jaegerBinary === '')('the OTLP exporter against a real Jaeger collector', () => {
  it.live(
    'a scripted turn exports its spans, and Jaeger answers that turn by the trace id the store reports',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const path = yield* Path.Path
          const fs = yield* FileSystem.FileSystem
          const dirs = yield* scratch
          const client = yield* HttpClient.HttpClient
          const ports = namedPorts(yield* freePorts(7))
          const { otlpHttp, queryHttp } = ports
          const jaeger = yield* startJaeger(ports)
          const queryUrl = (pathname: string) => `http://127.0.0.1:${queryHttp}${pathname}`
          const withLogs = (message: string) => Effect.flatMap(jaeger.output(), logs => Effect.fail(new Error(`${message}\njaeger said:\n${logs}`)))

          // Ready when both servers answer: the collector takes a trace, the query reads one back.
          const answered = (request: HttpClientRequest.HttpClientRequest) =>
            client.execute(request).pipe(Effect.match({ onSuccess: response => response.status < 500, onFailure: () => false }))
          const waitFor = (what: string, request: HttpClientRequest.HttpClientRequest) =>
            answered(request).pipe(
              Effect.repeat({ schedule: Schedule.spaced('100 millis'), until: (up: boolean) => up }),
              Effect.timeout(Duration.seconds(30)),
              Effect.catch(error => withLogs(`${what} did not answer within 30 s (${error.message})`)),
            )
          yield* waitFor('the Jaeger query UI', HttpClientRequest.get(queryUrl('/')))
          yield* waitFor(
            'the Jaeger OTLP receiver',
            HttpClientRequest.post(`${endpointOf(otlpHttp)}/v1/traces`, { headers: { 'content-type': 'application/json' } }),
          )

          // Tracing is off by default; this home switches it on and points the exporter at the collector. The turn runs a
          // guarded tool, so the home answers approvals itself instead of parking the run on a person.
          //
          // `exportIntervalMillis: 0` posts each span as it ends. With a batching interval the exporter can lose the spans
          // its batch loop has already taken: the loop holds them outside the queue while it waits for a fuller batch, and
          // the shutdown flush drains only the queue (`plugins/tracing/src/otlp.ts`, `exportBatch` next to `flush`),
          // so a scope closing during that wait drops them. Measured here: half the runs lost `model call` and
          // `shell run` with 100 ms, none with 0. Reported, not fixed here: this order owns the proof, not the exporter.
          yield* fs.writeFileString(
            path.join(dirs.home, 'config.json'),
            JSON.stringify({
              approvals: { mode: 'full-access' },
              plugins: {
                builtin: {
                  tracing: { enabled: true, config: { otlp: { endpoint: endpointOf(otlpHttp), exportIntervalMillis: 0 } } },
                },
              },
            }),
          )
          const scripted = yield* withScript(dirs, script)
          const notre = (...args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args, env: scripted })

          const turn = yield* notre('chat', 'new', 'Prove the collector sees this turn.', '--yes')
          assert.isTrue(turn.success, turn.output)

          // The trace id comes from the store, never from the exporter: the claim is that the two agree.
          const runs = yield* notre('runs', 'list', '--json')
          const runId = /"runId": "([^"]+)"/u.exec(runs.stdout)?.[1] ?? ''
          assert.notStrictEqual(runId, '', runs.output)
          const listed = yield* notre('traces', 'list', '--run-id', runId)
          assert.isTrue(listed.success, listed.output)
          const turnLine = listed.stdout.split('\n').find(line => line.includes('op agent.run')) ?? ''
          const traceId = /\b([0-9a-f]{32})\b/u.exec(turnLine)?.[1] ?? ''
          assert.notStrictEqual(traceId, '', listed.output)

          // Waited on, not slept on: the collector holding the whole trace is the signal. A span Jaeger never received
          // keeps the wait going, and the failure then says what it did hold.
          const wanted = ['op agent.run', 'model call', 'shell run']
          const namesOf = (trace: typeof emptyTrace) => trace.data.flatMap(each => each.spans.map(span => span.operationName))
          const readTrace = client.execute(HttpClientRequest.get(queryUrl(`/api/traces/${traceId}`))).pipe(
            Effect.catch(error => withLogs(error.message)),
            Effect.flatMap(response => Effect.map(response.text, body => ({ response, body }))),
            Effect.flatMap(found =>
              decodeTrace(found.body).pipe(
                Effect.orElseSucceed(() => emptyTrace),
                Effect.map(trace => ({ ...found, trace })),
              ),
            ),
          )
          const answer = yield* readTrace.pipe(
            Effect.repeat({
              schedule: Schedule.spaced('100 millis'),
              until: found => wanted.every(name => namesOf(found.trace).includes(name)),
            }),
            Effect.timeout(Duration.seconds(30)),
            Effect.catch(error => withLogs(`the collector did not hold the whole trace within 30 s (${error.message})`)),
          )
          assert.strictEqual(answer.response.status, 200, `jaeger answered ${answer.response.status} for trace ${traceId}`)
          assert.include(
            answer.trace.data.map(each => each.traceID.toLowerCase()),
            traceId,
            `jaeger holds no trace ${traceId}; it answered: ${answer.body.slice(0, 400)}`,
          )
          const names = namesOf(answer.trace)
          for (const name of wanted) assert.include(names, name)
        }).pipe(Effect.provide(FetchHttpClient.layer)),
      ).pipe(Effect.provide(NodeServices.layer)),
    // Jaeger's cold start, two in-process CLI boots and the exporter's flush at shutdown.
    180_000,
  )
})
