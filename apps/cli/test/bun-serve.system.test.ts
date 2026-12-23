import * as NodeServices from '@effect/platform-node/NodeServices'
import * as NodeSocket from '@effect/platform-node/NodeSocket'
import { assert, describe, it } from '@effect/vitest'
import { threadsWatch } from '@notrecode/threads/contracts'
import { connect } from '@notrecode/transport/client'
import { Config, Duration, Effect, Fiber, FileSystem, Layer, Option, Path, Queue, Stream } from 'effect'
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { writeRecording } from '@notrecode/cli-testing/scrub'

const root = new URL('../../../', import.meta.url)

/**
 * The oldest Bun this proof holds on, and the one CI pins. Bun 1.3.6 and 1.4.2 drop what `node:http` writes to an upgraded
 * socket whose connection already answered a request, and Node's WebSocket reuses the connection its `fetch` left open: the
 * dial after the two `POST`s below then never sees its `101`. 1.4.5 answers it.
 */
const oldestBun = [1, 4, 5] as const

/** Whether a `bun --version` line (`1.4.5`) is `oldest` or newer. */
const isAtLeast = (version: string, oldest: readonly [number, number, number]) => {
  const [major = 0, minor = 0, patch = 0] = version.split('.').map(part => Number.parseInt(part, 10))
  if (major !== oldest[0]) return major > oldest[0]
  if (minor !== oldest[1]) return minor > oldest[1]
  return patch >= oldest[2]
}

/** One finished command: what it wrote and how it exited. */
const run = (command: string, args: ReadonlyArray<string>, options: { readonly cwd: string; readonly env?: Record<string, string> }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const child = yield* spawner.spawn(ChildProcess.make(command, [...args], { ...options, extendEnv: true, stdin: 'ignore' }))
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [Stream.mkString(Stream.decodeText(child.stdout)), Stream.mkString(Stream.decodeText(child.stderr)), child.exitCode],
        { concurrency: 'unbounded' },
      )

      return { stdout, stderr, exitCode: Number(exitCode) }
    }),
  )

/** What a still-open stream of a running child has written so far; empty when it has written nothing within a second. */
const sofar = (fiber: Fiber.Fiber<string, unknown>) =>
  Fiber.join(fiber).pipe(
    Effect.timeoutOption(Duration.seconds(1)),
    Effect.orElseSucceed(() => Option.none()),
    Effect.map(Option.getOrElse(() => '')),
  )

/**
 * plans/17 P3 "Bun authenticated codec/stream parity": the shipped artifact is `dist/notre.mjs`, and half its installs run
 * it under Bun rather than Node. Bun must answer a Node client exactly as Node does — the bearer token accepted on
 * `POST /invoke/<id>` (200) and refused when it names nothing the config knows (401), and a live `threads.watch` whose
 * wake comes from a write made by a second Bun-side process, both on one home and one SQLite event bus.
 *
 * The client is the Node one (`@notrecode/transport/client` in this process); the server and the writer are Bun. If Bun
 * cannot boot the bundle the test fails with Bun's own exit code and stderr, because that is the finding, not a skip.
 */
describe('bun dist/notre.mjs serve', () => {
  it.live(
    'serves the authenticated transport: 200, an unknown token refused with 401, and a live threads.watch wake',
    context =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
          const bunVersion = yield* spawner.string(ChildProcess.make('bun', ['--version'])).pipe(
            Effect.map(text => text.trim()),
            Effect.option,
          )
          if (Option.isNone(bunVersion)) return context.skip(`environment: bun is not on PATH (install Bun ${oldestBun.join('.')} or newer)`)
          if (!isAtLeast(bunVersion.value, oldestBun))
            return context.skip(
              `environment: bun ${bunVersion.value} loses a WebSocket upgrade on a reused connection (install Bun ${oldestBun.join('.')} or newer)`,
            )

          const project = yield* path.fromFileUrl(root)
          const work = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-l13-' })
          const dist = path.join(work, 'dist')
          const home = path.join(work, 'home')
          const bundle = path.join(dist, 'notre.mjs')
          yield* fs.makeDirectory(home, { recursive: true })
          yield* fs.writeFileString(
            path.join(home, 'config.json'),
            JSON.stringify({
              events: { pollIntervalMs: 20 },
              server: {
                tokens: [{ token: 'secret:T', participant: { id: 'alice', kind: 'human' } }],
                expose: ['threads.list', 'threads.new', 'threads.watch', 'messages.send'],
              },
            }),
          )
          const env = { NOTRECODE_HOME: home, NOTRECODE_PROJECT: home, NOTRECODE_SECRET_T: 'token' }

          const built = yield* run('node', [path.join(project, 'apps/cli/build.ts'), '--no-binaries', '--out-dir', dist], { cwd: project })
          assert.strictEqual(built.exitCode, 0, built.stderr)
          assert.isTrue(yield* fs.exists(bundle), 'the build wrote the Node bundle Bun runs')

          // Only this PID: `serve` is killed by the scope that spawned it, never by a pattern that could match another
          // agent's server on the same box.
          const serve = yield* spawner.spawn(
            ChildProcess.make('bun', [bundle, 'serve', '--port', '0'], { env, extendEnv: true, stdin: 'ignore', killSignal: 'SIGKILL' }),
          )
          yield* Effect.addFinalizer(() => serve.kill({ killSignal: 'SIGKILL' }).pipe(Effect.ignore))
          const errors = yield* Effect.forkScoped(Stream.mkString(Stream.decodeText(serve.stderr)))
          const printed = yield* Queue.unbounded<string>()
          yield* Effect.forkScoped(
            serve.stdout.pipe(
              Stream.decodeText,
              Stream.splitLines,
              Stream.runForEach(line => Queue.offer(printed, line)),
            ),
          )

          const addresses = yield* Effect.gen(function* () {
            let http: string | undefined = undefined
            for (;;) {
              const line = yield* Queue.take(printed)
              if (line.startsWith('http://')) http = line
              if (line.startsWith('ws://') && http !== undefined) return { http, ws: line }
            }
          }).pipe(Effect.timeoutOption(Duration.seconds(90)))
          if (Option.isNone(addresses)) {
            const exited = yield* Effect.timeoutOption(serve.exitCode, Duration.seconds(1))
            const detail = Option.match(exited, {
              onNone: () => 'still running, but printed no ws:// line',
              onSome: exit => `exited ${Number(exit)}`,
            })
            return yield* Effect.die(new Error(`bun ${bunVersion.value} could not boot ${bundle} (${detail}); stderr: ${yield* sofar(errors)}`))
          }
          const { http, ws } = addresses.value

          const invoke = (token: string) =>
            Effect.gen(function* () {
              const client = yield* HttpClient.HttpClient
              const request = HttpClientRequest.post(`${http}/invoke/threads.list`).pipe(
                HttpClientRequest.setHeader('authorization', `Bearer ${token}`),
                HttpClientRequest.bodyText('{}', 'application/json'),
              )
              const response = yield* client.execute(request)

              return { status: Number(response.status), body: yield* response.text }
            })

          const authenticated = yield* invoke('token')
          assert.strictEqual(authenticated.status, 200, authenticated.body)
          assert.match(authenticated.body, /^\{"threads":\[\],"next":null,"empty":\[\],"since":"[^"]+:\d+"\}$/)
          const refused = yield* invoke('not-the-token')
          assert.strictEqual(refused.status, 401, refused.body)
          assert.include(refused.body, 'Unauthenticated')

          // The Node client subscribes to the same transport the Node bundle serves, from the same contract module.
          const client = yield* connect(ws, { token: 'token' })
          const events = yield* Queue.unbounded<string>()
          const updates = yield* Queue.unbounded<number>()
          yield* Effect.forkScoped(
            client.stream(threadsWatch, {}).pipe(
              Stream.runForEach(event =>
                Effect.gen(function* () {
                  if (event._tag === 'Snapshot') return yield* Queue.offer(events, `Snapshot ${event.threads.length} threads`)
                  if (event._tag === 'Removed') return yield* Queue.offer(events, `Removed ${event.thread}`)
                  if (event._tag !== 'Upserted') return
                  yield* Queue.offer(updates, event.thread.updatedAt)
                  return yield* Queue.offer(events, `Upserted ${event.thread.id}`)
                }),
              ),
            ),
          )
          /** Every `updatedAt` the watch carried, in order: two writes to one thread must move it. */
          const stamps: Array<number> = []
          /** Takes the next wake, naming what never arrived instead of hanging until the test times out. */
          const next = (what: string) =>
            Queue.take(updates).pipe(
              Effect.timeoutOption(Duration.seconds(30)),
              Effect.map(options => {
                const stamp = Option.getOrElse(options, () => {
                  assert.fail(`${what} did not reach threads.watch within 30 s`)
                })
                stamps.push(stamp)
                return stamp
              }),
            )

          assert.strictEqual(yield* Queue.take(events), 'Snapshot 0 threads')
          const created = yield* run('bun', [bundle, 'threads', 'new', 'bun parity'], { cwd: work, env })
          assert.strictEqual(created.exitCode, 0, created.stderr)
          const thread = created.stdout.split('\n')[0] ?? ''
          assert.match(thread, /^[0-9a-f-]{36}$/u)
          yield* next('`threads new` under Bun')
          assert.strictEqual(yield* Queue.take(events), `Upserted ${thread}`)

          // A second Bun-side process writes the message; the running server's watch wakes without polling and the
          // thread's `updatedAt` moves, so the second wake is the message and not a repeat of the create.
          const createdAt = stamps[0] ?? 0
          const sent = yield* run('bun', [bundle, 'threads', 'send', thread, 'from the second bun'], { cwd: work, env })
          assert.strictEqual(sent.exitCode, 0, sent.stderr)
          const afterFirst = yield* next('`threads send` under Bun')
          assert.isAbove(afterFirst, createdAt, 'the message moved the thread threads.watch reports')
          assert.strictEqual(yield* Queue.take(events), `Upserted ${thread}`)

          // Every run-dependent value becomes the placeholder `artifacts/README.md` names: the same session recorded twice
          // is the same text, and `writeRecording` refuses a transcript that still holds an id, a date or a scratch path.
          const sourceCommit = /dist\/\.source-commit\t(\S+)\t/u.exec(built.stdout)?.[1] ?? ''
          const buildId = /build (\S+)$/mu.exec(built.stdout)?.[1] ?? ''
          const messageId = (sent.stdout.trimEnd().split('\n')[0] ?? '').split('\t')[1] ?? ''
          const placehole = (from: string, to: string) => (text: string) => (from === '' ? text : text.replaceAll(from, to))
          const placeholders = [
            placehole(dist, '<dist>'),
            placehole(home, '<home>'),
            placehole(http.replace(/^http:\/\//u, ''), '127.0.0.1:<port>'),
            placehole(thread, '<thread>'),
            placehole(messageId, '<message>'),
            placehole(sourceCommit, '<hash>'),
            placehole(buildId, '<build>'),
          ]
          const transcript = [
            '$ bun --version',
            bunVersion.value,
            '',
            `$ node apps/cli/build.ts --no-binaries --out-dir ${dist} | grep -E '^dist/(notre-|isolation/|.source-commit)'`,
            // By name, not `tail -3`: the build also prints how many plugins it indexed, which moves with every plugin, as the entry's size does.
            built.stdout
              .split('\n')
              .filter(line => /^dist\/(?:notre-|isolation\/|\.source-commit)/u.test(line))
              .map(line => line.replace(/\t\d+ KiB\t/u, '\t<size>\t'))
              .join('\n'),
            '',
            `$ NOTRECODE_HOME=${home} NOTRECODE_SECRET_T=token bun ${bundle} serve --port 0`,
            `${http}\n${ws}`,
            '',
            '$ # From Node, with the token server.tokens names: POST /invoke/threads.list',
            `HTTP ${authenticated.status} ${authenticated.body.replace(/"since":"[^"]+"/u, '"since":"<cursor>"')}`,
            '',
            '$ # From Node, with a token the config never named',
            `HTTP ${refused.status} ${refused.body}`,
            '',
            `$ NOTRECODE_HOME=${home} bun ${bundle} threads new 'bun parity' | head -1`,
            thread,
            '',
            `$ NOTRECODE_HOME=${home} bun ${bundle} threads send ${thread} 'from the second bun' | head -1`,
            sent.stdout.trimEnd().split('\n')[0] ?? '',
            '',
            '$ # From Node, one threads.watch stream open across every write above',
            'threads.watch: Snapshot 0 threads',
            `threads.watch: Upserted <thread> (threads new, updatedAt ${createdAt})`,
            `threads.watch: Upserted <thread> (threads send, updatedAt ${afterFirst})`,
            '',
            `# Bun ${bunVersion.value} boots dist/notre.mjs and serves the transport Node does: the bearer token accepted, an unknown`,
            '# one refused with 401, and a threads.watch woken by a write a second Bun process made. `<port>`, `<thread>`,',
            '# `<message>` and `<ms>` change every run; refresh with NOTRECODE_SCREENSHOTS=1 when Bun or the transport moves.',
          ]
            .join('\n')
            .replaceAll(/(?<=")\d{13}(?=")|(?<=\bupdatedAt )\d{13}/gu, '<ms>')
          const text = `${placeholders.reduce((each, place) => place(each), transcript)}\n`
          const file = path.resolve(import.meta.dirname, '..', 'artifacts', 'bun-serve.txt')
          const recording = Option.getOrUndefined(yield* Config.option(Config.String('NOTRECODE_SCREENSHOTS')).pipe(Effect.orElseSucceed(() => Option.none())))
          if (recording === '1') return yield* writeRecording({ file, text })
          assert.strictEqual(
            yield* fs.readFileString(file),
            text,
            'artifacts/bun-serve.txt drifted; refresh it with NOTRECODE_SCREENSHOTS=1 pnpm exec vitest run apps/cli/test/bun-serve.system.test.ts',
          )
        }),
      ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeSocket.layerWebSocketConstructor, FetchHttpClient.layer)), Effect.orDie),
    // One rolldown build of the CLI with the web UI (~20 s), then three Bun boots on one SQLite home.
    240_000,
  )
})
