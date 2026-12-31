import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Option, Path, Schema, type Scope, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { type CliStream, runCliIn, startCli } from '@notrecode/cli-testing'
import { scratch, type Scratch } from '@notrecode/cli-testing/scratch'

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout?: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

const jjEnvironment = { JJ_USER: 'Notrecode Test', JJ_EMAIL: 'test@notrecode.local' }

/** Runs `jj` in a directory; the child inherits PATH so the test uses the installed `jj`. */
const jj = (args: ReadonlyArray<string>, cwd: string) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const child = yield* spawner.spawn(ChildProcess.make('jj', [...args], { cwd, env: jjEnvironment, extendEnv: true }))
        const [stdout, stderr, exitCode] = yield* Effect.all(
          [Stream.mkString(Stream.decodeText(child.stdout)), Stream.mkString(Stream.decodeText(child.stderr)), child.exitCode],
          { concurrency: 'unbounded' },
        )
        if (exitCode !== 0) return yield* Effect.fail(new Error(`jj ${args.join(' ')} failed in ${cwd}: ${stderr}`))

        return stdout
      }),
    )
  })

/** A real JJ repository with a `main` bookmark on its base revision and an empty working copy on top: what a workspace
 * create branches from. The server's project has to be one for `--workspace` to mean anything there. */
const initRepo = (root: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    yield* fs.makeDirectory(root, { recursive: true })
    yield* jj(['git', 'init'], root)
    yield* fs.writeFileString(path.join(root, 'notes.txt'), 'hello world\n')
    yield* jj(['describe', '-m', 'base'], root)
    yield* jj(['bookmark', 'create', 'main', '-r', '@'], root)
    yield* jj(['new'], root)
  })

const tokenValue = 'server-token'
const env = { NOTRECODE_SECRET_ME: tokenValue }

/** The second person's own credential on the same server: a token whose participant is not `me`. */
const beaToken = 'bea-token'
const beaTokenEntry = { token: 'secret:BEA', participant: { id: 'bea', kind: 'human' } }

const ThreadList = Schema.fromJsonString(
  Schema.Struct({
    threads: Schema.Array(Schema.Struct({ id: Schema.String, title: Schema.String, project: Schema.NullOr(Schema.String) })),
  }),
)

/** The caller's own profile, as `participants.get` answers it: enough to say which participant a credential speaks for. */
const ProfileJson = Schema.fromJsonString(Schema.Struct({ participant: Schema.String }))

/** The server home: one known token (plus any the caller adds), the scripted model the remote turn answers with, and a
 * serve on port 0. */
const serverHome = (script: string, extraTokens: ReadonlyArray<typeof beaTokenEntry> = []) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const dirs = yield* scratch
    const scriptFile = path.join(dirs.root, 'turns.json')
    yield* fs.writeFileString(scriptFile, script)
    yield* fs.writeFileString(
      path.join(dirs.home, 'config.json'),
      JSON.stringify(
        {
          server: {
            tokens: [{ token: 'secret:ME', participant: { id: 'me', kind: 'human' } }, ...extraTokens],
            // Both workspace operations are outside `@default` (`workspaces.create` is `@admin`, `workspaces.get` is
            // `@ui`), so a paired client cannot call them unless this server serves them too: `--workspace` on a remote
            // turn needs the server's own `server.expose` to name them (G9).
            expose: ['@default', 'agent.run', 'agent.events', 'workspaces.create', 'workspaces.get'],
          },
        },
        null,
        2,
      ),
    )

    return { dirs, env: { ...env, NOTRECODE_SECRET_BEA: beaToken, NOTRECODE_SCRIPTED_MODEL: scriptFile } }
  })

/** A client home paired with that server, its own secret store the plain file. */
const clientHome = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const dirs = yield* scratch
  yield* fs.writeFileString(
    path.join(dirs.home, 'config.json'),
    JSON.stringify(
      {
        server: { tokens: [{ token: 'secret:ME', participant: { id: 'me', kind: 'human' } }] },
        plugins: { builtin: { 'secret-stores': { config: { writeTo: 'file' } } } },
      },
      null,
      2,
    ),
  )

  return dirs
})

/**
 * A second person's home: her own installation token, a participant of the same server. `notre web sign-in` would not do —
 * the session it mints speaks for the participant that minted it, so the owner's browser link is the owner, not a peer.
 */
const secondHome = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const dirs = yield* scratch
  yield* fs.writeFileString(
    path.join(dirs.home, 'config.json'),
    JSON.stringify(
      {
        server: { tokens: [beaTokenEntry] },
        plugins: { builtin: { 'secret-stores': { config: { writeTo: 'file' } } } },
      },
      null,
      2,
    ),
  )

  return dirs
})

const notre = (dirs: Scratch, args: ReadonlyArray<string>, extra: Readonly<Record<string, string>> = {}) =>
  runCliIn({ home: dirs.home, project: dirs.project, args, env: { ...env, ...extra } })

const pair = (client: Scratch, server: Scratch, url: string) =>
  Effect.gen(function* () {
    const login = yield* notre(server, ['web', 'sign-in', '--json'])
    assert.isTrue(login.success, login.output)
    const code = /#login=([A-Za-z0-9_-]{20,})/u.exec(login.stdout)?.[1] ?? ''
    assert.notStrictEqual(code, '')
    const added = yield* notre(client, ['servers', 'add', 'vps', url, '--code', code])
    assert.isTrue(added.success, added.output)
  })

describe.concurrent('notre chat --remote-url / --server: the turn runs on the server, not here', () => {
  live(
    'a new thread and a follow-up turn run there, stream their text back, and record the server’s project',
    () =>
      Effect.gen(function* () {
        const server = yield* serverHome(
          JSON.stringify([{ text: ['Remote answer one.'] }, { text: ['Remote answer two.'] }, { text: ['Remote answer three.'] }]),
        )
        const client = yield* clientHome
        const remote = yield* startCli({ home: server.dirs.home, project: server.dirs.project, args: ['serve', '--port', '0'], env: server.env })
        const url = yield* remote.nextLine
        yield* Effect.addFinalizer(() => remote.stop)
        yield* pair(client, server.dirs, url)

        const first = yield* notre(client, ['chat', 'new', 'say hi', '--server', 'vps', '--yes'], server.env)
        assert.isTrue(first.success, `${first.failure?.message ?? ''}\n${first.failure?.hint ?? ''}\n${first.output}`)
        assert.include(first.stdout, 'Remote answer one.', first.output)
        // The turn did not run in this process: the server owns the thread and its run.
        const listed = yield* notre(client, ['threads', 'list', '--server', 'vps', '--json'], server.env)
        assert.isTrue(listed.success, listed.output)
        const threads = Schema.decodeUnknownSync(ThreadList)(listed.stdout).threads
        const thread = threads.find(entry => entry.title === 'say hi')
        assert.isDefined(thread, 'the remote turn created the thread')
        assert.strictEqual(thread?.project, server.dirs.project, 'the server records its own project, not this machine’s')

        // A follow-up on an existing thread: `chat <thread>` with the same flags, scripted as a second turn.
        const second = yield* notre(client, ['chat', thread?.id ?? '', 'again', '--server', 'vps', '--yes'], server.env)
        assert.isTrue(second.success, second.output)
        assert.include(second.stdout, 'Remote answer two.')

        // `--remote-url` reaches the same server through this installation's own token.
        const viaUrl = yield* notre(client, ['chat', 'new', 'through the url', '--remote-url', url, '--yes'], server.env)
        assert.isTrue(viaUrl.success, viaUrl.output)
        assert.include(viaUrl.stdout, 'Remote answer three.')
      }),
    // One serve (full CLI profile, SQLite, every capability), then a pair and three remote turns over the WebSocket.
    180_000,
  )

  live(
    '--workspace creates the workspace on the server, in the server project',
    () =>
      Effect.gen(function* () {
        const server = yield* serverHome(JSON.stringify([{ text: ['Remote answer one.'] }]))
        const client = yield* clientHome
        yield* initRepo(server.dirs.project)
        const remote = yield* startCli({ home: server.dirs.home, project: server.dirs.project, args: ['serve', '--port', '0'], env: server.env })
        const url = yield* remote.nextLine
        yield* Effect.addFinalizer(() => remote.stop)
        yield* pair(client, server.dirs, url)

        const created = yield* notre(client, ['chat', 'new', 'workspace please', '--server', 'vps', '--workspace', '--yes'], server.env)
        assert.isTrue(created.success, `${created.failure?.message ?? ''}\n${created.failure?.hint ?? ''}\n${created.output}`)
        assert.include(created.stdout, 'Remote answer one.', created.output)
        const printed = /^workspace (.+)$/mu.exec(created.stderr)?.[1]
        assert.isDefined(printed, `the status line names the workspace: ${created.output}`)
        const workspacePath = printed ?? ''
        // The server owns the project, so the workspace sits beside it — never beside this machine's project.
        assert.isFalse(workspacePath.startsWith(client.project), `not this machine's project: ${workspacePath}`)
        assert.isTrue(workspacePath.startsWith(server.dirs.root), `beside the server's own project: ${workspacePath}`)

        const listed = yield* notre(client, ['threads', 'list', '--server', 'vps', '--json'], server.env)
        assert.isTrue(listed.success, listed.output)
        const thread = Schema.decodeUnknownSync(ThreadList)(listed.stdout).threads.find(entry => entry.title === 'workspace please')
        assert.isDefined(thread, 'the remote turn created the thread')
        const answered = yield* notre(client, ['workspaces', 'get', thread?.id ?? '', '--server', 'vps'], server.env)
        assert.isTrue(answered.success, `${answered.failure?.message ?? ''}\n${answered.failure?.hint ?? ''}\n${answered.output}`)
        assert.strictEqual(answered.stdout.trim(), workspacePath, 'and the server records that same workspace for the thread')
      }),
    // One serve (full CLI profile, SQLite, every capability), a pair, `jj git init` on the server project and one remote
    // turn that creates a workspace there.
    180_000,
  )
})

/** The command's stdout lines, until one contains `needle`, which is included in what comes back. */
const linesUntil = (cli: CliStream, needle: string) =>
  Effect.gen(function* () {
    const seen: Array<string> = []
    // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- stdout arrives one line at a time
    while (seen.length === 0 || !(seen.at(-1) ?? '').includes(needle)) seen.push(yield* cli.nextLine)

    return seen
  })

/**
 * The same, bounded: a follower that receives nothing must fail the test with the line it missed instead of hanging it.
 * Twenty seconds is a loaded machine's budget for one process to boot and subscribe, not a sleep.
 */
const awaitUntil = (cli: CliStream, needle: string) =>
  Effect.gen(function* () {
    const seen = yield* linesUntil(cli, needle).pipe(Effect.timeoutOption('20 seconds'))

    assert.isTrue(Option.isSome(seen), `no line containing "${needle}" arrived within 20 s`)
    return Option.getOrElse(seen, (): ReadonlyArray<string> => [])
  })

/** A FIFO stands in for a tool that has to wait: opening it for reading blocks until the test opens it for writing. */
const gate = (target: string) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const fifo = yield* spawner.spawn(ChildProcess.make('mkfifo', [target]))
    assert.strictEqual(Number(yield* fifo.exitCode), 0)
  })

const occurrences = (lines: ReadonlyArray<string>, needle: string) => lines.filter(line => line.includes(needle)).length

describe.concurrent('notre chat --follow against a remote server, from a second participant', () => {
  live(
    'the second participant replays the running turn’s prefix once, streams its tail live, and resumes from its printed cursor with nothing repeated',
    () =>
      Effect.gen(function* () {
        const server = yield* serverHome(
          JSON.stringify([
            { text: ['first before the gate '], toolCalls: [{ name: 'fs_read', params: { path: 'gate-one' } }] },
            { text: ['first after the gate'] },
            { text: ['second before the gate '], toolCalls: [{ name: 'fs_read', params: { path: 'gate-two' } }] },
            { text: ['second after the gate'] },
          ]),
          [beaTokenEntry],
        )
        const client = yield* clientHome
        const bea = yield* secondHome
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const gateOne = path.join(server.dirs.project, 'gate-one')
        const gateTwo = path.join(server.dirs.project, 'gate-two')
        yield* gate(gateOne)
        yield* gate(gateTwo)

        const remote = yield* startCli({ home: server.dirs.home, project: server.dirs.project, args: ['serve', '--port', '0'], env: server.env })
        const url = yield* remote.nextLine
        yield* Effect.addFinalizer(() => remote.stop)

        // Two participants on one server, proven before the turn: the follower is not the person driving it.
        const asMe = yield* notre(client, ['participants', 'get', '--remote-url', url, '--json'], server.env)
        assert.isTrue(asMe.success, asMe.output)
        const asBea = yield* notre(bea, ['participants', 'get', '--remote-url', url, '--json'], server.env)
        assert.isTrue(asBea.success, asBea.output)
        assert.strictEqual(Schema.decodeUnknownSync(ProfileJson)(asMe.stdout).participant, 'me')
        assert.strictEqual(Schema.decodeUnknownSync(ProfileJson)(asBea.stdout).participant, 'bea', 'a second participant, not a second session of mine')

        // Client A is the server's own participant through `--remote-url`; its turn stops inside the first gate's tool.
        const a = yield* startCli({
          home: client.home,
          project: client.project,
          args: ['chat', 'new', 'first', '--remote-url', url, '--yes'],
          env: server.env,
        })
        yield* Effect.addFinalizer(() => a.stop)
        yield* awaitUntil(a, 'first before the gate')
        const listed = yield* notre(client, ['threads', 'list', '--remote-url', url, '--json'], server.env)
        assert.isTrue(listed.success, listed.output)
        const thread = Schema.decodeUnknownSync(ThreadList)(listed.stdout).threads.find(entry => entry.title === 'first')
        assert.isDefined(thread, `the remote turn created its thread: ${listed.stdout}`)
        const threadId = thread?.id ?? ''

        // Client B is the second participant, attaching to a turn she did not start, from the beginning of the log.
        const b = yield* startCli({
          home: bea.home,
          project: bea.project,
          args: ['chat', threadId, '--follow', '--after', '0', '--remote-url', url],
          env: server.env,
        })
        const replayed = yield* awaitUntil(b, 'first before the gate')
        assert.strictEqual(occurrences(replayed, 'first before the gate'), 1, `the running prefix arrives once: ${replayed.join('\n')}`)

        // The turn was still parked where B found it: releasing the gate streams the rest live.
        yield* Effect.forkScoped(Effect.orDie(fs.writeFileString(gateOne, 'released\n')))
        const streamed = yield* awaitUntil(b, 'first after the gate')
        yield* b.done
        yield* a.done
        const whole = [...replayed, ...streamed]
        assert.strictEqual(occurrences(whole, 'first before the gate'), 1, `the replayed prefix is not repeated: ${whole.join('\n')}`)
        assert.strictEqual(occurrences(whole, 'first after the gate'), 1, `the live tail has no duplicate either: ${whole.join('\n')}`)
        assert.isBelow(
          whole.findIndex(line => line.includes('first before the gate')),
          whole.findIndex(line => line.includes('first after the gate')),
          'and they arrive in the order the turn produced them',
        )
        const printed = /resume with --after (\d+)/u.exec(yield* b.stderr)?.[1]
        assert.isDefined(printed, 'it printed the cursor to resume from')
        const cursor = printed ?? '0'
        assert.isAbove(Number(cursor), 0, 'and that cursor is a real bus offset, not the one it started from')

        // B is gone. A second turn parks at its own gate, and B resumes from the cursor it printed: turn two only.
        const second = yield* startCli({
          home: client.home,
          project: client.project,
          args: ['chat', threadId, 'second', '--remote-url', url, '--yes'],
          env: server.env,
        })
        yield* Effect.addFinalizer(() => second.stop)
        yield* awaitUntil(second, 'second before the gate')
        const resumed = yield* startCli({
          home: bea.home,
          project: bea.project,
          args: ['chat', threadId, '--follow', '--after', cursor, '--remote-url', url],
          env: server.env,
        })
        const continued = yield* awaitUntil(resumed, 'second before the gate')
        assert.strictEqual(occurrences(continued, 'second before the gate'), 1, `resuming replays what the cursor missed, once: ${continued.join('\n')}`)
        assert.strictEqual(occurrences(continued, 'first'), 0, `and nothing before that cursor: ${continued.join('\n')}`)

        yield* Effect.forkScoped(Effect.orDie(fs.writeFileString(gateTwo, 'released\n')))
        const tail = yield* awaitUntil(resumed, 'second after the gate')
        yield* resumed.done
        yield* second.done
        const afterwards = [...continued, ...tail]
        assert.strictEqual(occurrences(afterwards, 'second before the gate'), 1, afterwards.join('\n'))
        assert.strictEqual(occurrences(afterwards, 'second after the gate'), 1, afterwards.join('\n'))
        assert.isBelow(
          afterwards.findIndex(line => line.includes('second before the gate')),
          afterwards.findIndex(line => line.includes('second after the gate')),
        )
        const nextCursor = /resume with --after (\d+)/u.exec(yield* resumed.stderr)?.[1]
        assert.isDefined(nextCursor, 'the resumed follower printed its own cursor')
        assert.isAbove(Number(nextCursor), Number(cursor), 'ahead of the one it started from')
      }),
    // One serve, a pair, then two turns and two followers, each a full CLI boot in this process.
    300_000,
  )
})
