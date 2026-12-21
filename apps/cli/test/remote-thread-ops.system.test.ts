import * as NodeServices from '@effect/platform-node/NodeServices'
import * as NodeSocket from '@effect/platform-node/NodeSocket'
import { assert, describe, it } from '@effect/vitest'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'
import { messagesList, messagesSend, threadsArchive, threadsCreate, threadsFork, threadsGet, threadsList, threadsRename } from '@notrecode/threads/contracts'
import { connect, encodedOperation } from '@notrecode/transport/client'
import { Deferred, Effect, FileSystem, Layer, Path, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

/**
 * Multiplayer M74 (VISION §11 item 6): the thread operations a person runs from their own installation on a thread
 * another installation shares with them, proven on two real `notre serve` processes. Alice's installation A hosts the
 * thread; bob's installation B accepted a share of it for his key. With a read-only share, B forks the thread into a
 * copy of its own and keeps bob's pin to itself, while A refuses the rename and the archive and names the right it
 * misses. Once alice shares the thread with the manage right, B renames and archives it at A.
 *
 * The ports are fixed (7385 for A, 7395 for B): the share's host record names A's public URL, and the two are side
 * ports this repository's multiplayer proofs use, never the live server's.
 */

const entry = new URL('../src/main.ts', import.meta.url)

interface Installation {
  readonly name: 'a' | 'b'
  readonly home: string
  readonly port: number
  readonly token: string
  readonly env: Record<string, string>
}

/** One `notre` command on an installation's home, as its owner runs it in another shell while the server is up. */
const notre = (where: Installation, args: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const path = yield* Path.Path
    const main = yield* path.fromFileUrl(entry)
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const child = yield* spawner.spawn(
          ChildProcess.make(process.execPath, [main, ...args], { cwd: where.home, env: where.env, extendEnv: true, stdin: 'ignore', killSignal: 'SIGKILL' }),
        )
        const [stdout, stderr, exitCode] = yield* Effect.all(
          [Stream.mkString(Stream.decodeText(child.stdout)), Stream.mkString(Stream.decodeText(child.stderr)), child.exitCode],
          { concurrency: 'unbounded' },
        )

        assert.strictEqual(Number(exitCode), 0, `notre ${args[0]} on ${where.name}: ${stderr}`)
        return stdout
      }),
    )
  })

/** `notre serve` on one home, on its fixed port: answers the WebSocket address it printed and runs until the scope closes. */
const serve = (where: Installation) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const path = yield* Path.Path
    const main = yield* path.fromFileUrl(entry)
    const child = yield* spawner.spawn(
      ChildProcess.make(process.execPath, [main, 'serve', '--no-hot', '--host', '127.0.0.1', '--port', String(where.port)], {
        cwd: where.home,
        env: where.env,
        extendEnv: true,
        stdin: 'ignore',
        killSignal: 'SIGKILL',
      }),
    )
    const address = yield* Deferred.make<string>()
    yield* Effect.forkScoped(
      child.stdout.pipe(
        Stream.decodeText,
        Stream.splitLines,
        Stream.runForEach(line => (line.startsWith('ws://') ? Deferred.succeed(address, line) : Effect.void)),
      ),
    )
    return yield* Deferred.await(address).pipe(Effect.timeout('60 seconds'))
  })

// The CLI takes no dependency on the members plugin nor on the threads plugin's marks: a page calls these by id, and so does the test.
const threadsShare = encodedOperation('threads.share', 'mutation')
const peersDiscover = encodedOperation('peers.discover', 'mutation')
const threadsMark = encodedOperation('threads.mark', 'mutation')
const threadsFacts = encodedOperation('threads.facts', 'query')

/** What the web page calls on a thread beyond the default exposure: its fork, its row marks, its share dialog. */
const pageOperations = ['threads.fork', threadsMark.id, threadsFacts.id, threadsShare.id, peersDiscover.id]

const Facts = Schema.Struct({ facts: Schema.Array(Schema.Struct({ thread: Schema.String, pinned: Schema.Boolean })) })
const decodeFacts = Schema.decodeUnknownSync(Facts)

const textsOf = (page: { readonly messages: ReadonlyArray<{ readonly parts: ReadonlyArray<{ readonly _tag: string; readonly text?: string }> }> }) =>
  page.messages.flatMap(message => message.parts.flatMap(part => (part._tag === 'Text' && part.text !== undefined ? [part.text] : [])))

describe('two notre serve processes: thread operations on a shared thread (multiplayer M74)', () => {
  it.live(
    'bob on B forks and pins a thread A shares read-only, is refused rename and archive, then renames and archives it with manage',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const root = path.join(import.meta.dirname, '..', '.runtime', `remote-ops-${WallClock.randomId()}`)
        yield* Effect.addFinalizer(() => Effect.ignore(fs.remove(root, { recursive: true })))

        const installationOf = (name: 'a' | 'b', port: number, person: string) =>
          Effect.gen(function* () {
            const home = path.join(root, name)
            yield* fs.makeDirectory(home, { recursive: true })
            const secret = `M74_${person.toUpperCase()}`
            yield* fs.writeFileString(
              path.join(home, 'config.json'),
              JSON.stringify({
                server: {
                  host: '127.0.0.1',
                  port,
                  tokens: [{ token: `secret:${secret}`, participant: { id: person, kind: 'human' } }],
                  // The page's own operations, served to this token as the page's sign-in would.
                  expose: ['@default', ...pageOperations],
                },
                plugins: { builtin: { federation: { enabled: true, config: { publicUrl: `http://127.0.0.1:${port}` } } } },
                participant: { id: person, kind: 'human' },
                sharing: true,
              }),
            )

            const token = `${person}-${WallClock.randomId()}`
            return {
              name,
              home,
              port,
              token,
              env: { NOTRECODE_HOME: home, NOTRECODE_PROJECT: home, [`NOTRECODE_SECRET_${secret}`]: token },
            } satisfies Installation
          })
        const a = yield* installationOf('a', 7385, 'alice')
        const b = yield* installationOf('b', 7395, 'bob')
        const [wsA, wsB] = yield* Effect.all([serve(a), serve(b)], { concurrency: 2 })

        // Bob's key on B is the did A's share names; B signs his forwarded calls with it.
        const ensured = yield* notre(b, ['op', 'run', 'identities.ensure', '{"name":"bob"}'])
        const bobDid = /"did":\s*"([^"]+)"/u.exec(ensured)?.[1] ?? assert.fail(ensured)

        const alice = yield* connect(wsA, { token: a.token })
        const bob = yield* connect(wsB, { token: b.token })
        const thread = yield* alice.invoke(threadsCreate, { title: 'Release plan' })
        yield* Effect.forEach(['one', 'two', 'three'], text => alice.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text }] }))

        // A read-only share: reading and following the thread, nothing that changes it.
        const invitation = (yield* notre(a, ['share', thread.id, '--with', bobDid, '--ops', 'list,watch'])).trim().split('\n')[0] ?? ''
        const resource = /"resource":"(notre:\/\/[^"]+)"/u.exec(invitation)?.[1] ?? assert.fail(invitation)
        yield* notre(b, ['accept', invitation])

        // A refuses what the share does not carry, and the refusal names the right to ask for.
        const renameRefused = JSON.stringify(yield* Effect.flip(bob.invoke(threadsRename, { thread: resource, title: 'Release plan v2' })))
        assert.include(renameRefused, 'OperationDenied', renameRefused)
        assert.include(renameRefused, 'peers.thread.manage')
        assert.include(renameRefused, 'manage right')
        const archiveRefused = JSON.stringify(yield* Effect.flip(bob.invoke(threadsArchive, { thread: resource })))
        assert.include(archiveRefused, 'peers.thread.manage', archiveRefused)
        const untouched = yield* alice.invoke(threadsGet, { thread: thread.id })
        assert.deepStrictEqual([untouched.title, untouched.archivedAt], ['Release plan', null], 'A kept its thread as it was')

        // Reading is enough to fork: the copy lands on B as bob's own thread, pointing at the shared one.
        const fork = yield* bob.invoke(threadsFork, { threadId: resource, atSeq: 2 })
        assert.notInclude(fork.id, 'notre://', 'the fork is a thread of B')
        assert.deepStrictEqual(fork.forkedFrom, { threadId: resource, seq: 2 })
        assert.deepStrictEqual(textsOf(yield* bob.invoke(messagesList, { thread: fork.id })), ['one', 'two'])
        assert.deepStrictEqual(
          (yield* alice.invoke(threadsList, {})).threads.map(row => row.id),
          [thread.id],
          'A made no thread for the fork',
        )

        // Bob's pin is his: kept on B under the shared id, never sent to A.
        yield* bob.invokeById(threadsMark.id, { thread: resource, pinned: true })
        const bobFacts = decodeFacts(yield* bob.invokeById(threadsFacts.id, { threads: [resource] }))
        assert.strictEqual(bobFacts.facts[0]?.pinned, true, "bob's list shows his pin")
        const aliceFacts = decodeFacts(yield* alice.invokeById(threadsFacts.id, { threads: [thread.id] }))
        assert.strictEqual(aliceFacts.facts[0]?.pinned, false, "bob's pin did not reach A")

        // Alice shares it with the manage right: the capability B accepts now carries the host's managing operation.
        yield* alice.invokeById(threadsShare.id, { thread: resource, with: bobDid, rights: ['read', 'manage'] })
        yield* bob.invokeById(peersDiscover.id, { url: 'http://127.0.0.1:7385', kind: 'thread', accept: true })

        const renamed = yield* bob.invoke(threadsRename, { thread: resource, title: 'Release plan v2' })
        assert.strictEqual(renamed.id, resource, 'B reads the rename under the id it lists')
        assert.strictEqual((yield* alice.invoke(threadsGet, { thread: thread.id })).title, 'Release plan v2', 'the rename landed on A')
        const listed = (yield* bob.invoke(threadsList, {})).threads.find(row => row.id === resource)
        assert.strictEqual(listed?.title, 'Release plan v2', "B's list shows the new title")

        yield* bob.invoke(threadsArchive, { thread: resource })
        assert.isNotNull((yield* alice.invoke(threadsGet, { thread: thread.id })).archivedAt, 'the archive landed on A')
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeSocket.layerWebSocketConstructor))),
    // Two `notre serve` processes and three CLI processes from source, each booting a runtime on its own home.
    180_000,
  )
})
