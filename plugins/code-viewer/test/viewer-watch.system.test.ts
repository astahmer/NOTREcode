import { assert, describe, it } from '@effect/vitest'
import { checkout, platform } from '@notrecode/web-plugin/testing'
import { Effect, Fiber, FileSystem, Option, Path, Queue, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { ViewerRequest } from '../src/contracts.ts'

/**
 * `viewer.open`, `viewer.goto` and `viewer.watch` across a real `notre serve` (plans/work/code-viewer.md, slice 3): the
 * panels are `notre ops watch viewer.watch` processes, the way a page's opener and its viewer panels subscribe, and the
 * commands are `notre viewer open|goto` processes, the way a person, an agent's CLI or a script sends them. What the
 * unit tests cannot see is the routing across processes and the transport: a request reaches exactly the subscription it
 * names, `viewer.open` waits for the panel the page opens and answers with its id, and with no page it answers the link.
 */

/** What `notre serve --json` prints once bound. */
const Endpoints = Schema.fromJsonString(Schema.Struct({ url: Schema.String }))

/** The part of `server.activity` this test reads: the operations each connected client has in flight. */
const Activity = Schema.fromJsonString(
  Schema.Struct({ clients: Schema.Array(Schema.Struct({ inFlight: Schema.Array(Schema.Struct({ operation: Schema.String })) })) }),
)

const Opened = Schema.fromJsonString(Schema.Struct({ panel: Schema.String, opened: Schema.Boolean, link: Schema.String }))
const Request = Schema.fromJsonString(ViewerRequest)
/** The failure envelope `--json` prints on stderr: the error's message and its recovery hint. */
const Failure = Schema.fromJsonString(Schema.Struct({ ok: Schema.Literal(false), error: Schema.Struct({ message: Schema.String, hint: Schema.String }) }))
const failureOf = (answer: { readonly exitCode: number; readonly stderr: string }) =>
  Effect.gen(function* () {
    assert.notStrictEqual(answer.exitCode, 0)

    return (yield* Schema.decodeUnknownEffect(Failure)(answer.stderr)).error
  })

const source = { _tag: 'Revision', revision: 'c0ffee12' } as const

/** One `notre` process in the scratch installation, from this checkout's source; it dies with the test's scope. */
const notre = (home: string, args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const { cliMain } = yield* checkout

    return yield* spawner.spawn(
      ChildProcess.make(globalThis.process.execPath, [cliMain, ...args], {
        env: {
          HOME: home,
          NOTRECODE_HOME: home,
          NOTRECODE_OPEN: '0',
          NOTRECODE_TEST_OWNER_PID: globalThis.process.env['NOTRECODE_TEST_OWNER_PID'] ?? '',
        },
        extendEnv: false,
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
      }),
    )
  })

/** A command run to its end: its exit code and both streams. */
const call = (home: string, args: ReadonlyArray<string>) =>
  Effect.scoped(
    Effect.gen(function* () {
      const child = yield* notre(home, args)
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [Stream.mkString(Stream.decodeText(child.stdout)), Stream.mkString(Stream.decodeText(child.stderr)), child.exitCode],
        { concurrency: 'unbounded' },
      )

      return { stdout, stderr, exitCode: Number(exitCode) }
    }),
  )

/** A command left running: each line it prints, in order, and a way to stop it. */
const running = (home: string, args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const child = yield* notre(home, args)
    const lines = yield* Queue.unbounded<string>()
    yield* child.stdout.pipe(
      Stream.decodeText,
      Stream.splitLines,
      Stream.runForEach(line => Queue.offer(lines, line)),
      Effect.forkScoped,
    )
    yield* child.stderr.pipe(Stream.decodeText, Stream.runDrain, Effect.forkScoped)

    return { lines, child }
  })

/** A panel or a page's opener: `viewer.watch` held open by a `notre ops watch` process. */
const watch = (home: string, url: string, input: { readonly panel: string | null; readonly location: unknown }) =>
  running(home, ['ops', 'watch', 'viewer.watch', JSON.stringify(input), '--remote-url', url, '--json'])

/** The next request a watcher received. */
const nextRequest = (watcher: { readonly lines: Queue.Queue<string> }) => Effect.flatMap(Queue.take(watcher.lines), Schema.decodeUnknownEffect(Request))

/**
 * Waits until the server holds exactly `count` `viewer.watch` subscriptions, as its own `server.activity` stream says:
 * the signal that a watcher process reached the registry (or left it), without a sleep.
 */
const watching = (home: string, url: string, count: number) =>
  Effect.scoped(
    Effect.gen(function* () {
      const activity = yield* running(home, ['ops', 'watch', 'server.activity', '--remote-url', url, '--json'])
      yield* Stream.fromQueue(activity.lines).pipe(
        Stream.filter(line => line.startsWith('{')),
        Stream.mapEffect(line => Schema.decodeUnknownEffect(Activity)(line)),
        Stream.map(snapshot => snapshot.clients.flatMap(client => client.inFlight).filter(each => each.operation === 'viewer.watch').length),
        Stream.takeUntil(held => held === count),
        Stream.runDrain,
      )
    }),
  )

describe('the viewer across a real server', () => {
  it.live(
    'routes open and goto to the panels viewer.watch holds open, opens one through the page, and names the link without a page',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const home = path.join(yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-viewer-watch-' }), 'home')
        yield* fs.makeDirectory(home)

        const serve = yield* running(home, ['serve', '--no-hot', '--json', '--port', '0'])
        const printed = yield* Stream.fromQueue(serve.lines).pipe(
          Stream.filter(line => line.startsWith('{')),
          Stream.runHead,
        )
        if (Option.isNone(printed)) return yield* Effect.die(new Error('notre serve printed no address'))
        const { url } = yield* Schema.decodeUnknownEffect(Endpoints)(printed.value)
        const remote = ['--remote-url', url, '--json']

        // No page and no panel: the answer is the link a person opens, not a hang.
        const alone = yield* call(home, ['viewer', 'open', '--source', JSON.stringify(source), ...remote])
        const noPage = yield* failureOf(alone)
        assert.strictEqual(noPage.message, 'No page is open to show the viewer in.')
        assert.include(noPage.hint, '/?view=viewer&p.code-viewer.source=rev%3Ac0ffee12')

        // A page's opener listens; viewer.open asks it for a panel and waits until that panel subscribes.
        const opener = yield* watch(home, url, { panel: null, location: null })
        yield* watching(home, url, 1)
        const opening = yield* Effect.forkScoped(
          call(home, ['viewer', 'open', '--source', JSON.stringify(source), '--path', 'src/a.ts', '--line', '3', ...remote]),
        )
        const asked = yield* nextRequest(opener)
        assert.deepStrictEqual(asked, { _tag: 'Open', panel: null, location: { source, path: 'src/a.ts', line: 3 } })
        const first = yield* watch(home, url, { panel: 'p1', location: asked._tag === 'Open' ? asked.location : null })
        const firstAnswer = yield* Fiber.join(opening)
        assert.strictEqual(firstAnswer.exitCode, 0, firstAnswer.stderr)
        const firstOpened = yield* Schema.decodeUnknownEffect(Opened)(firstAnswer.stdout)
        assert.deepStrictEqual([firstOpened.panel, firstOpened.opened], ['p1', true])
        assert.include(firstOpened.link, 'view=viewer')

        // One panel open: goto without a panel moves it, and only it hears the request.
        const moved = yield* call(home, ['viewer', 'goto', '--path', 'src/b.ts', '--line', '7', ...remote])
        assert.strictEqual(moved.exitCode, 0, moved.stderr)
        assert.strictEqual((yield* Schema.decodeUnknownEffect(Opened)(moved.stdout)).panel, 'p1')
        assert.deepStrictEqual(yield* nextRequest(first), { _tag: 'Goto', panel: 'p1', path: 'src/b.ts', side: 'head', line: 7, col: null })

        // newPanel opens a second one through the page, even with one open.
        const second = yield* Effect.forkScoped(call(home, ['viewer', 'open', '--source', JSON.stringify(source), '--new-panel', ...remote]))
        assert.deepStrictEqual(yield* nextRequest(opener), { _tag: 'Open', panel: null, location: { source } })
        const other = yield* watch(home, url, { panel: 'p2', location: { source } })
        const secondAnswer = yield* Fiber.join(second)
        assert.strictEqual(secondAnswer.exitCode, 0, secondAnswer.stderr)
        const secondOpened = yield* Schema.decodeUnknownEffect(Opened)(secondAnswer.stdout)
        assert.deepStrictEqual([secondOpened.panel, secondOpened.opened], ['p2', true])

        // Two panels: a goto that names none fails listing both; one that names p2 reaches p2 alone.
        const unnamed = yield* call(home, ['viewer', 'goto', '--path', 'src/c.ts', ...remote])
        assert.strictEqual((yield* failureOf(unnamed)).message, '2 viewer panels are open: p1, p2.')
        const named = yield* call(home, ['viewer', 'goto', '--panel', 'p2', '--path', 'src/c.ts', '--side', 'base', ...remote])
        assert.strictEqual(named.exitCode, 0, named.stderr)
        assert.deepStrictEqual(yield* nextRequest(other), { _tag: 'Goto', panel: 'p2', path: 'src/c.ts', side: 'base', line: null, col: null })
        assert.strictEqual(yield* Queue.size(first.lines), 0, 'p1 heard nothing meant for p2')

        // A panel whose subscription ended is closed: naming it fails with the way to open one.
        yield* first.child.kill()
        yield* watching(home, url, 2)
        const closed = yield* call(home, ['viewer', 'goto', '--panel', 'p1', '--path', 'src/a.ts', ...remote])
        assert.strictEqual((yield* failureOf(closed)).message, 'No viewer panel p1 is open.')
      }).pipe(Effect.scoped, Effect.provide(platform)),
    120_000,
  )
})
