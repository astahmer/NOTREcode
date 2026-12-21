import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Duration, Effect, FileSystem, Option, Path, Schedule, Schema, type Scope } from 'effect'
import { runCliIn, startCli } from '@notrecode/cli-plugin/testing'
import { scratch, type Scratch } from '@notrecode/cli-plugin/testing/scratch'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

/**
 * VISION §6 item 10 (M52): `notre -p` ran its turn in its own process even while this home's `notre serve` was running,
 * so closing the terminal killed the turn that `notre chat` would have handed over. It now hands the turn over under the
 * same rule: the owner's own token on a bind that grants the owner every operation, as the serve itself bound it (its
 * record, not config.json), never to a serve in `--safe` mode or one that would read another trusted project config.
 * Ctrl-C detaches with the line `notre chat` prints; `--local` keeps the turn here and says so, and with no serve at all
 * the turn runs here as it always did, with nothing on stderr (a scripted `-p` reads its own output).
 */

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout?: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

/** Polls `read` until it answers something, bounded: a command's progress is read, never waited for with a timer. */
const eventually = <A, E, R>(read: Effect.Effect<A | undefined, E, R>, message: string, timeout: Duration.Input = '60 seconds') =>
  read.pipe(
    Effect.repeat({ schedule: Schedule.spaced('100 millis'), until: (value): value is A => value !== undefined }),
    Effect.timeoutOption(timeout),
    Effect.flatMap(found => (Option.isSome(found) && found.value !== undefined ? Effect.succeed(found.value) : Effect.fail(new Error(message)))),
  )

const RunList = Schema.fromJsonString(Schema.Array(Schema.Struct({ runId: Schema.String, state: Schema.String })))
const Result = Schema.fromJsonString(Schema.Struct({ result: Schema.String, state: Schema.String, threadId: Schema.String }))

/**
 * A home whose tools run unasked (the turn reaches its shell command instead of parking on an approval), with one scripted
 * conversation per prompt: `outlive-me` blocks on a gate file this test creates only after the command detached.
 */
/** The parts of config.json these tests set beside the approvals mode. */
interface HomeConfig {
  readonly server?: {
    readonly host?: string
    readonly tokens?: ReadonlyArray<{ readonly token: string; readonly participant: { readonly id: string; readonly kind: string } }>
  }
  readonly trust?: { readonly default: string }
}

const servedHome = (dirs: Scratch, gate: string, config: HomeConfig = {}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    yield* fs.writeFileString(path.join(dirs.home, 'config.json'), JSON.stringify({ approvals: { mode: 'full-access' }, ...config }))
    const script = path.join(dirs.root, 'turns.json')
    yield* fs.writeFileString(
      script,
      JSON.stringify([
        { match: 'stream-me', text: ['Streamed from the serve.'] },
        { match: 'json-me', text: ['Streamed from the serve.'] },
        { match: 'outlive-me', toolCalls: [{ name: 'shell_run', params: { command: `until [ -f '${gate}' ]; do sleep 0.1; done; echo released` } }] },
        { match: 'outlive-me', text: ['Outlived the command.'] },
        { match: 'local-me', text: ['Answered in this process.'] },
      ]),
    )

    return { NOTRECODE_SCRIPTED_MODEL: script }
  })

describe('notre -p hands its turn to this home’s notre serve', () => {
  live(
    'prints a turn the serve runs, detaches on Ctrl-C leaving it running there, and `--local` keeps it here',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const dirs = yield* scratch
        const gate = path.join(dirs.root, 'gate')
        const env = yield* servedHome(dirs, gate)
        const notre = (args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args, env })
        const serve = yield* startCli({ home: dirs.home, project: dirs.project, args: ['serve', '--port', '0'], env })
        const url = yield* serve.nextLine
        yield* Effect.addFinalizer(() => serve.stop)

        // The answer on stdout as a turn run here prints it; the hand-off on stderr; the JSON result names the serve's run.
        const printed = yield* notre(['-p', 'stream-me'])
        assert.isTrue(printed.success, printed.output)
        assert.include(printed.stdout, 'Streamed from the serve.')
        assert.include(printed.stderr, `[handed to notre serve at ${url}`, printed.stderr)
        const json = yield* notre(['-p', 'json-me', '--output-format', 'json'])
        assert.isTrue(json.success, json.output)
        const result = Schema.decodeUnknownSync(Result)(json.stdout.trim())
        assert.strictEqual(result.state, 'completed')
        assert.strictEqual(result.result.trim(), 'Streamed from the serve.')
        assert.include(json.stderr, `[handed to notre serve at ${url}: thread ${result.threadId}`, 'stdout stays the one document')

        // Ctrl-C while the serve runs the turn's tool: the command leaves, the turn does not.
        const headless = yield* startCli({ home: dirs.home, project: dirs.project, args: ['-p', 'outlive-me'], env })
        const threadId = yield* eventually(
          Effect.map(headless.stderr, text => /\[handed to notre serve at \S+: thread (\S+)/u.exec(text)?.[1]),
          'the command never said it handed the turn to the serve',
        )
        const runs = (thread: string) =>
          notre(['runs', 'list', '--thread', thread, '--json']).pipe(
            Effect.flatMap(listed => Schema.decodeUnknownEffect(RunList)(listed.stdout)),
            Effect.orElseSucceed(() => []),
          )
        yield* eventually(
          Effect.map(runs(threadId), all => (all.some(run => run.state === 'running') ? true : undefined)),
          'the handed turn never started running on the serve',
        )
        const stopped = yield* headless.stop
        assert.match(stopped.stderr, /\[detached: run \S+ keeps running on notre serve at /u, stopped.stderr)
        assert.include(stopped.stderr, `notre chat ${threadId} --follow`, 'the line says how to follow it')
        assert.include(stopped.stderr, `${url}/?thread=${threadId}`, 'and where to watch it in the browser')

        yield* fs.writeFileString(gate, '')
        const done = yield* eventually(
          Effect.map(runs(threadId), all => all.find(run => run.state === 'completed')),
          'the turn the command handed off never completed after the command left',
        )
        assert.strictEqual(done.state, 'completed')
        const tail = yield* notre(['threads', 'messages', threadId])
        assert.include(tail.output, 'Outlived the command.', tail.output)

        // `--local` keeps the turn in this process, and says so.
        const local = yield* notre(['-p', 'local-me', '--local'])
        assert.isTrue(local.success, `${local.failure?.message ?? ''}\n${local.failure?.hint ?? ''}\n${local.output}`)
        assert.include(local.stdout, 'Answered in this process.')
        assert.notInclude(local.stderr, '[handed to notre serve')
        assert.include(local.stderr, '[--local: the turn runs in this process and stops with it]', local.stderr)
      }),
    // One serve (full CLI profile, SQLite, every capability), then four turns, one of them held by a gate.
    240_000,
  )

  live(
    'the owner rule reads the bind the serve recorded: config.json on a public host, `serve --host 127.0.0.1` still takes the turn',
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path
        const dirs = yield* scratch
        // config.json binds every interface, where the owner's token holds no more than server.expose; the serve was told
        // to bind loopback instead, where it does. The record says which one it bound, config.json does not.
        const env = yield* servedHome(dirs, path.join(dirs.root, 'gate'), { server: { host: '0.0.0.0' } })
        const serve = yield* startCli({ home: dirs.home, project: dirs.project, args: ['serve', '--host', '127.0.0.1', '--port', '0'], env })
        const url = yield* serve.nextLine
        yield* Effect.addFinalizer(() => serve.stop)

        const handed = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['-p', 'stream-me'], env })
        assert.isTrue(handed.success, handed.output)
        assert.include(handed.stderr, `[handed to notre serve at ${url}`, handed.stderr)
        assert.include(handed.stdout, 'Streamed from the serve.')
      }),
    240_000,
  )

  live(
    'and the reverse: config.json on loopback, `serve --host 0.0.0.0` is not the owner’s server, so the turn stays here',
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        // config.json leaves the host at its loopback default, where the owner's token would take every operation; the
        // serve was told to bind every interface instead, where it holds no more than server.expose. Reading config.json
        // would hand it the turn; the record it wrote says otherwise. A public bind needs a token before it starts, so the
        // owner's credential is the one a loopback serve would have minted, already in place.
        const env = yield* servedHome(dirs, path.join(dirs.root, 'gate'), {
          server: { tokens: [{ token: 'secret:SERVER_OWNER', participant: { id: 'owner', kind: 'human' } }] },
        })
        yield* fs.makeDirectory(path.join(dirs.home, 'secrets'), { recursive: true })
        yield* fs.writeFileString(path.join(dirs.home, 'secrets', 'SERVER_OWNER'), `reverse-host-${WallClock.randomId()}`, { mode: 0o600 })
        const serve = yield* startCli({ home: dirs.home, project: dirs.project, args: ['serve', '--host', '0.0.0.0', '--port', '0'], env })
        yield* serve.nextLine
        yield* Effect.addFinalizer(() => serve.stop)

        const kept = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['-p', 'local-me'], env })
        assert.isTrue(kept.success, kept.output)
        assert.include(kept.stdout, 'Answered in this process.')
        assert.notInclude(kept.stderr, '[handed to notre serve', kept.stderr)
        assert.include(kept.stderr, 'the turn runs in this process and stops with it', kept.stderr)
        assert.include(kept.stderr, "not as the owner's own server", 'the line says why: the serve is not the owner’s')
      }),
    240_000,
  )

  live(
    'a serve in --safe mode is not handed the turn, and the command says why',
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path
        const dirs = yield* scratch
        const env = yield* servedHome(dirs, path.join(dirs.root, 'gate'))
        const serve = yield* startCli({ home: dirs.home, project: dirs.project, args: ['serve', '--safe', '--port', '0'], env })
        yield* serve.nextLine
        yield* Effect.addFinalizer(() => serve.stop)

        const kept = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['-p', 'local-me'], env })
        assert.isTrue(kept.success, kept.output)
        assert.include(kept.stdout, 'Answered in this process.')
        assert.notInclude(kept.stderr, '[handed to notre serve', kept.stderr)
        assert.include(kept.stderr, 'runs in this process and stops with it', kept.stderr)
        assert.include(kept.stderr, '--safe', 'the line names the safe boot')
      }),
    240_000,
  )

  live(
    'a folder whose trusted .notrecode/config.json the serve would not read keeps its turn here, and says why',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const dirs = yield* scratch
        const env = yield* servedHome(dirs, path.join(dirs.root, 'gate'), { trust: { default: 'trusted' } })
        // The repository's own file sets nothing the other checks compare (the same approval mode as the installation),
        // yet it is a project config the serve, booted in another folder, would not read.
        const repository = path.join(dirs.root, 'repository')
        yield* fs.makeDirectory(path.join(repository, '.notrecode'), { recursive: true })
        yield* fs.writeFileString(path.join(repository, '.notrecode', 'config.json'), JSON.stringify({ approvals: { mode: 'full-access' } }))
        const serve = yield* startCli({ home: dirs.home, project: dirs.project, args: ['serve', '--port', '0'], env })
        yield* serve.nextLine
        yield* Effect.addFinalizer(() => serve.stop)

        const kept = yield* runCliIn({ home: dirs.home, project: repository, args: ['-p', 'local-me'], env })
        assert.isTrue(kept.success, kept.output)
        assert.notInclude(kept.stderr, '[handed to notre serve', kept.stderr)
        assert.include(kept.stderr, 'runs in this process and stops with it', kept.stderr)
        assert.include(kept.stderr, '.notrecode/config.json', 'the line names the project config that differs')
      }),
    240_000,
  )

  live(
    'without a serve the turn runs in this process as it always did, with no placement line',
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path
        const dirs = yield* scratch
        const env = yield* servedHome(dirs, path.join(dirs.root, 'gate'))
        const alone = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['-p', 'local-me', '--output-format', 'stream-json'], env })
        assert.isTrue(alone.success, alone.output)
        assert.include(alone.stdout, 'Answered in this process.')
        // `-p` is scripted: a turn placed where it always ran says nothing, only a serve it did or did not hand to is news.
        assert.strictEqual(alone.stderr, '', 'stream-json with no serve still writes nothing on stderr')
      }),
    120_000,
  )
})
