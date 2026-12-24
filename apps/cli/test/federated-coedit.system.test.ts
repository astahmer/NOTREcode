import * as NodeServices from '@effect/platform-node/NodeServices'
import * as NodeSocket from '@effect/platform-node/NodeSocket'
import { assert, describe, it } from '@effect/vitest'
import { type DraftEvent, draftsClaim, draftsCursor, draftsOpen, draftsUpdate, draftsWatch } from '@notrecode/drafts/contracts'
import { DraftDocuments } from '@notrecode/drafts/document'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'
import { messagesList, messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { connect, encodedOperation } from '@notrecode/transport/client'
import { Deferred, Effect, FileSystem, Layer, Option, Path, Queue, Result, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

/**
 * Multiplayer M54 (VISION §6 items 21 and 33): the M49 co-editing between two installations, proven on two real `notre
 * serve` processes instead of two kernels in one test process. Alice is a person on installation A, which hosts the
 * thread; bob is a person on installation B, which accepted A's share for his key. Each talks only to their own server
 * over its WebSocket, as their pages do. Bob's edit and caret land in A's draft, alice's caret reaches bob's editor on B,
 * bob's typing shows on alice's overview, and when both press Send on the same revision exactly one message is sent.
 *
 * The ports are fixed (7385 for A, 7386 for B): the share's host record names A's public URL, and the two are the side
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

/** Bob's edit as his editor makes it: a Yjs delta from the state he holds to the text he typed. */
const typed = (document: { readonly state: string; readonly text: string }, after: string) =>
  Effect.gen(function* () {
    const crdt = yield* DraftDocuments.load()
    const delta = crdt.textDelta({ state: document.state, current: document.text, after })
    if (Result.isFailure(delta)) return yield* Effect.die(delta.failure)

    return Option.getOrThrow(delta.success)
  })

/** The text an editor shows after these states and deltas: an event carries the change, never the whole text beside it. */
const textAfter = (...updates: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const crdt = yield* DraftDocuments.load()
    const doc = crdt.empty()
    for (const update of updates) assert.isTrue(Result.isSuccess(crdt.apply(doc, update)), 'the bytes are a valid update')

    return crdt.text(doc)
  })

// The CLI takes no dependency on the presence plugin: its page calls these by id, and so does the test.
const presenceWatch = encodedOperation('presence.watch', 'mutation')
const presenceTyping = encodedOperation('presence.typing', 'mutation')
const presenceOverview = encodedOperation('presence.overview', 'subscription')

const Overview = Schema.Struct({
  threads: Schema.Array(
    Schema.Struct({ thread: Schema.String, watchers: Schema.Array(Schema.Struct({ participant: Schema.String, typing: Schema.optionalKey(Schema.Boolean) })) }),
  ),
})
const decodeOverview = Schema.decodeUnknownSync(Overview)

/** Waits for the first event of `events` that `pick` reads a value from, skipping the others. */
const next = <A>(events: Queue.Queue<DraftEvent>, pick: (event: DraftEvent) => A | undefined) =>
  Queue.take(events).pipe(
    Effect.map(pick),
    Effect.repeat({ until: (value): value is A => value !== undefined }),
    Effect.flatMap(value => (value === undefined ? Effect.die(new Error('the repeat stops only at a value `pick` read')) : Effect.succeed(value))),
    Effect.timeout('15 seconds'),
  )

describe('two notre serve processes co-edit one shared thread (multiplayer M54)', () => {
  it.live(
    'bob on B and alice on A share carets, typing and one Send in the thread A hosts',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const root = path.join(import.meta.dirname, '..', '.runtime', `coedit-${WallClock.randomId()}`)
        yield* Effect.addFinalizer(() => Effect.ignore(fs.remove(root, { recursive: true })))

        const installationOf = (name: 'a' | 'b', port: number, person: string) =>
          Effect.gen(function* () {
            const home = path.join(root, name)
            yield* fs.makeDirectory(home, { recursive: true })
            const secret = `M54_${person.toUpperCase()}`
            yield* fs.writeFileString(
              path.join(home, 'config.json'),
              JSON.stringify({
                server: { host: '127.0.0.1', port, tokens: [{ token: `secret:${secret}`, participant: { id: person, kind: 'human' } }] },
                // Presence ships off in the standard distribution: the typing line and Here now are its, so both turn it on.
                plugins: { builtin: { federation: { enabled: true, config: { publicUrl: `http://127.0.0.1:${port}` } }, presence: { enabled: true } } },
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
        const b = yield* installationOf('b', 7386, 'bob')
        const [wsA, wsB] = yield* Effect.all([serve(a), serve(b)], { concurrency: 2 })

        // Bob's key on B is the did A's share names; B signs his forwarded calls with it.
        const ensured = yield* notre(b, ['op', 'run', 'identities.ensure', '{"name":"bob"}'])
        const bobDid = /"did":\s*"([^"]+)"/u.exec(ensured)?.[1] ?? assert.fail(ensured)

        const alice = yield* connect(wsA, { token: a.token })
        const bob = yield* connect(wsB, { token: b.token })
        const thread = yield* alice.invoke(threadsCreate, { title: 'shared composer' })
        yield* alice.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'retries capped at three' }] })

        const invitation = (yield* notre(a, ['share', thread.id, '--with', bobDid])).trim().split('\n')[0] ?? ''
        const resource = /"resource":"(notre:\/\/[^"]+)"/u.exec(invitation)?.[1] ?? assert.fail(invitation)
        yield* notre(b, ['accept', invitation])

        // Alice's editor on A, and bob's on B: the same draft, B naming it by the resource id.
        const hosted = yield* alice.invoke(draftsOpen, { thread: thread.id, purpose: 'composer' })
        const onA = yield* Queue.unbounded<DraftEvent>()
        yield* alice.stream(draftsWatch, { draftId: hosted.draft.id, session: 'alice-tab' }).pipe(
          Stream.runForEach(event => Queue.offer(onA, event)),
          Effect.forkScoped,
        )
        yield* next(onA, event => (event._tag === 'Snapshot' ? event : undefined))
        const opened = yield* bob.invoke(draftsOpen, { thread: resource, purpose: 'composer' })
        assert.strictEqual(opened.draft.id, hosted.draft.id, "B opens A's draft, never one of its own")
        assert.strictEqual(opened.draft.thread, resource)
        const onB = yield* Queue.unbounded<DraftEvent>()
        yield* bob.stream(draftsWatch, { draftId: opened.draft.id, session: 'bob-tab' }).pipe(
          Stream.runForEach(event => Queue.offer(onB, event)),
          Effect.forkScoped,
        )
        yield* next(onB, event => (event._tag === 'Snapshot' ? event : undefined))

        // Bob types on B: his edit reaches alice's editor on A.
        const written = yield* bob.invoke(draftsUpdate, { draftId: opened.draft.id, update: yield* typed(opened, 'ship the retry cap') })
        const edited = yield* next(onA, event => (event._tag === 'Updated' ? event.update : undefined))
        assert.strictEqual(yield* textAfter(hosted.state, edited), 'ship the retry cap', "bob's edit lands in the draft alice edits")

        // Carets both ways, each named with the person who moved it.
        yield* bob.invoke(draftsCursor, { draftId: opened.draft.id, session: 'bob-tab', anchor: 'AQ==', head: 'AQ==' })
        const bobsCaret = yield* next(onA, event => (event._tag === 'Cursor' && event.session === 'bob-tab' ? event : undefined))
        assert.strictEqual(bobsCaret.participant.id, bobDid, "alice sees bob's caret under his key")
        yield* alice.invoke(draftsCursor, { draftId: hosted.draft.id, session: 'alice-tab', anchor: 'AQ==', head: 'AQ==' })
        const alicesCaret = yield* next(onB, event => (event._tag === 'Cursor' && event.session === 'alice-tab' ? event : undefined))
        assert.strictEqual(alicesCaret.participant.id, 'alice', "bob sees alice's caret on B")

        // Bob's typing line, on alice's overview of A.
        yield* bob.invokeById(presenceWatch.id, { thread: resource, via: 'web', session: 'bob-tab' })
        yield* bob.invokeById(presenceTyping.id, { thread: resource, typing: true })
        const typists = yield* alice.stream(presenceOverview, {}).pipe(
          Stream.map(value => decodeOverview(value)),
          Stream.map(overview =>
            (overview.threads.find(row => row.thread === thread.id)?.watchers ?? [])
              .filter(watcher => watcher.typing === true)
              // Presence names another installation's person by `JSON.stringify([installation, id])` (PR #82 review 2, point 3).
              .map(watcher => Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Tuple([Schema.String, Schema.String])))(watcher.participant)[1]),
          ),
          Stream.filter(names => names.length > 0),
          Stream.runHead,
          Effect.timeout('15 seconds'),
        )
        assert.deepStrictEqual(
          Option.getOrElse(typists, () => []),
          [bobDid],
          'alice sees bob typing, as B’s',
        )

        // Both press Send on the same revision: one claim wins, and the thread on A holds the message once.
        const claims = yield* Effect.all(
          [
            bob.invoke(draftsClaim, { draftId: opened.draft.id, seq: written.seq, text: 'ship the retry cap' }),
            alice.invoke(draftsClaim, { draftId: hosted.draft.id, seq: written.seq, text: 'ship the retry cap' }),
          ],
          { concurrency: 2 },
        )
        assert.strictEqual(claims.filter(claim => claim.claimed).length, 1, 'exactly one Send claims the revision')
        const [fromBob] = claims
        if (fromBob.claimed) yield* bob.invoke(messagesSend, { thread: resource, parts: [{ _tag: 'Text', text: 'ship the retry cap' }] })
        else yield* alice.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'ship the retry cap' }] })
        const page = yield* alice.invoke(messagesList, { thread: thread.id })
        const sent = page.messages.filter(message => message.parts.some(part => part._tag === 'Text' && part.text === 'ship the retry cap'))
        assert.strictEqual(sent.length, 1, 'the message is in the thread A hosts once')
        if (fromBob.claimed) assert.strictEqual(sent[0]?.author.id, bobDid, "bob's Send is his, under his key")
        const onPeer = yield* bob.invoke(messagesList, { thread: resource })
        assert.isTrue(
          onPeer.messages.some(message => message.parts.some(part => part._tag === 'Text' && part.text === 'ship the retry cap')),
          'bob reads the sent message on B',
        )
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeSocket.layerWebSocketConstructor))),
    // Two `notre serve` processes and three CLI processes from source, each booting a runtime on its own home.
    180_000,
  )
})
