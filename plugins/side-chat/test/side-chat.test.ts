import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { agentRun } from '@notrecode/agent-loop'
import { instructionsResolve } from '@notrecode/instructions/contracts'
import { contribute } from '@notrecode/kernel/contribution'
import { CallerGrant, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import type { ModelRequest } from '@notrecode/models/contracts'
import { OnlyReads } from '@notrecode/runtime-contracts/only-reads'
import { ConfigStore, LiveConfig } from '@notrecode/runtime-contracts/services'
import { lockedThreads } from '@notrecode/threads/ancestry'
import { messagesList, messagesSend, threadsArchive, threadsGet, threadsList, threadsDelete, threadsTree, threadsUnarchive } from '@notrecode/threads/contracts'
import { runsList } from '@notrecode/runs/contracts'
import { workspaceRoot } from '@notrecode/tools-core/contracts'
import { Effect, Exit, FileSystem, Option, Path, Ref, Schema } from 'effect'
import { operations, sideChatLinkKind, sideChatNoteExtension, threadsSideAsk, threadsSideOpen, threadsSidePromote } from '../src/index.ts'
import { createThread, messagesOf, prompt, say, scratch, session, settled, textOf, transcript } from './harness.ts'

/** Two real SQLite boots with a scripted turn each; the 2 s default is too tight for a cold runtime boot. */
const timeout = 8_000
/** The first test also loads every plugin of the session: 1.3 to 2.5 s on a free machine, over 8 s once on a busy test host. */
const firstBoot = 20_000

const userText = (request: ModelRequest) => request.messages.flatMap(message => (message.role === 'user' ? [String(message.content)] : [])).join('\n')

/** The scripted agent answers a side-chat question with the parent fact it was given, and anything else generically. */
const script = (request: ModelRequest) =>
  userText(request).includes('the parser drops the last line') ? { text: ['Read line buffering, not the parser.'] } : { text: ['noted'] }

/** Two questions, two different answers. The second turn carries the first question again, so the second is matched first. */
const twoAnswers = (request: ModelRequest) => {
  const text = userText(request)
  if (text.includes('who drops them?')) return { text: ['The writer drops the last line.'] }
  if (text.includes('what reads the lines?')) return { text: ['Line buffering reads the lines.'] }
  return { text: ['noted'] }
}

/** What this test reads of a wake: the triggers plugin is reached by operation id, the side chat does not depend on it. */
const decodeWake = Schema.decodeUnknownEffect(
  Schema.Struct({ id: Schema.String, enabled: Schema.Boolean, offBy: Schema.optional(Schema.NullOr(Schema.String)) }),
)

const sideOf = (kernel: KernelShape, thread: string) => kernel.invoke(threadsSideOpen, { thread })

describe('side chat', () => {
  it.live(
    'an agent opens one about its own thread; about another thread it is refused and no thread is left behind',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* session(
          { home: dirs.home, script },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const own = yield* createThread(kernel, 'The agent works here', dirs.folder)
            const other = yield* createThread(kernel, 'Somebody else works here', dirs.folder)
            const byAgent = (thread: string) =>
              sideOf(kernel, thread).pipe(
                withInvocation({ participant: { id: 'agent:default', kind: 'agent' }, scope: { thread: own.id }, correlationId: 'side-chat-by-agent' }),
              )
            const made = (yield* byAgent(own.id)).sideChat
            assert.isTrue(made.created)
            assert.strictEqual(yield* OnlyReads.stateOf(made.threadId, lockedThreads), 'held', 'no person asked for one that writes')
            const third = yield* createThread(kernel, 'Asked for by someone acting for a person', dirs.folder)
            const relayed = yield* sideOf(kernel, third.id).pipe(
              withInvocation({
                participant: { id: 'bob', kind: 'human', onBehalfOf: { id: 'alice', kind: 'human' } },
                scope: { thread: third.id },
                correlationId: 'relayed',
              }),
            )
            assert.strictEqual(yield* OnlyReads.stateOf(relayed.sideChat.threadId, lockedThreads), 'held', 'someone acting for a person is not that person')
            const before = (yield* kernel.invoke(threadsList, {})).threads.length
            const refused = yield* Effect.flip(byAgent(other.id))
            if (refused._tag !== 'SideChatRefused') return assert.fail(`expected a refusal, got ${refused._tag}`)
            assert.include(refused.hint, `agents.send with to: "thread:${other.id}"`)
            assert.strictEqual((yield* kernel.invoke(threadsList, {})).threads.length, before)
          }),
        )
      }),
    firstBoot,
  )

  it.live(
    "in an organization a side chat answers whoever may read its thread, in that thread's folder, and is archived and back with it",
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* session(
          { home: dirs.home, script, shared: true },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            yield* kernel.invokeEncoded('orgs.create', { id: 'acme' })
            yield* kernel.invokeEncoded('members.add', { org: 'acme', participant: 'bob', role: 'member' })
            const main = yield* createThread(kernel, 'Work of the team', dirs.folder)
            yield* prompt(kernel, main.id, 'the parser drops the last line')
            /** bob comes in through a server, with a credential of his own. */
            const asBob = <A, E, R>(call: Effect.Effect<A, E, R>) =>
              call.pipe(
                withInvocation({ participant: { id: 'bob', kind: 'human' }, scope: {}, correlationId: 'side-chat-by-bob' }),
                Effect.provideService(CallerGrant, new Set([...operations.map(operation => operation.id), 'agent.run'])),
              )

            const byOwner = yield* kernel.invoke(threadsSideAsk, { thread: main.id, text: 'why?', wait: true })
            assert.strictEqual(byOwner.state, 'completed', 'the owner')
            const byMember = yield* asBob(kernel.invoke(threadsSideAsk, { thread: main.id, text: 'and why?', wait: true }))
            assert.strictEqual(byMember.state, 'completed', 'a member')

            const side = byOwner.sideChat.threadId
            const { root } = yield* kernel
              .invoke(workspaceRoot, {})
              .pipe(withInvocation({ participant: { id: 'alice', kind: 'human' }, scope: { thread: side }, correlationId: 'side-chat-folder' }))
            assert.strictEqual(root, dirs.folder)

            const archivedAt = Effect.map(kernel.invoke(threadsGet, { thread: side }), thread => thread.archivedAt)
            yield* kernel.invoke(threadsArchive, { thread: main.id })
            assert.isNotNull(yield* archivedAt, 'archived with its thread')
            yield* kernel.invoke(threadsUnarchive, { thread: main.id })
            assert.isNull(yield* archivedAt, 'back with its thread')

            // Only this server's own jobs: a credential that calls itself one reads, lists and archives nothing.
            const posing = <A, E, R>(call: Effect.Effect<A, E, R>) =>
              call.pipe(
                withInvocation({ participant: { id: 'side-chat', kind: 'service' }, scope: {}, correlationId: 'side-chat-posing' }),
                Effect.provideService(CallerGrant, new Set([threadsGet.id, threadsList.id, threadsArchive.id])),
              )
            for (const operation of [threadsGet, threadsArchive]) {
              const refused = yield* Effect.exit(posing(kernel.invoke(operation, { thread: side })))
              assert.include(JSON.stringify(refused), 'is not a member of organization acme', operation.id)
            }
            const listed = yield* posing(kernel.invoke(threadsList, { parent: main.id, linkKind: sideChatLinkKind, localOnly: true }))
            assert.deepStrictEqual(listed.threads, [])
          }),
        )
      }),
    firstBoot,
  )

  it.live(
    'a guest is refused every operation of the side chat, also with every right of an invitation to its thread, and nothing is made or posted',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* session(
          { home: dirs.home, script, shared: true },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const main = yield* createThread(kernel, 'Shared with a guest', dirs.folder)
            yield* prompt(kernel, main.id, 'the parser drops the last line')
            const asGuest = withInvocation({ participant: { id: 'guest:inv_a:1', kind: 'human' }, scope: {}, correlationId: 'side-chat-by-guest' })
            const opened = yield* kernel.invoke(threadsSideAsk, { thread: main.id, text: 'why?', wait: true })
            const side = opened.sideChat.threadId
            const answer = (yield* messagesOf(kernel, side)).findLast(message => message.author.kind === 'agent')
            /** Every operation the plugin has; a new one has no input here and fails the test until it does. */
            const inputs = new Map<string, ReadonlyArray<unknown>>([
              ['threads.side.open', [main.id, side].flatMap(thread => [{ thread }, { thread, new: true }])],
              ['threads.side.ask', [main.id, side].map(thread => ({ thread, text: 'and me?' }))],
              ['threads.side.promote', [main.id, side].map(thread => ({ thread, messageIds: [answer?.id ?? ''] }))],
            ])
            const all = { limit: 200, linkKind: sideChatLinkKind }
            const state = Effect.gen(function* () {
              return {
                threads: (yield* kernel.invoke(threadsList, all)).threads.map(thread => thread.id),
                main: (yield* messagesOf(kernel, main.id)).length,
                side: (yield* messagesOf(kernel, side)).length,
              }
            })
            const before = yield* state
            const refusedAll = (when: string) =>
              Effect.gen(function* () {
                for (const operation of operations)
                  for (const input of inputs.get(operation.id) ?? assert.fail(`${operation.id} has no input in this test`)) {
                    const called = yield* Effect.exit(kernel.invokeEncoded(operation.id, input).pipe(asGuest))
                    const outcome = Exit.isSuccess(called) ? 'it went through' : JSON.stringify(called.cause)
                    // Denied, or told that the thread has no side chat: a guest does not learn that there is one.
                    assert.match(outcome, /"OperationDenied"|has no side chat/u, `${when}: ${operation.id} ${JSON.stringify(input)}`)
                  }
                for (const read of [threadsGet.id, messagesList.id])
                  assert.isTrue(Exit.isFailure(yield* Effect.exit(kernel.invokeEncoded(read, { thread: side }).pipe(asGuest))), `${when}: ${read}`)
                assert.deepStrictEqual(yield* state, before, when)
              })
            yield* refusedAll('without an invitation')
            for (const rights of [['read'], ['read', 'comment', 'queue'], ['read', 'comment', 'queue', 'steer']]) {
              yield* kernel.invokeEncoded('threads.share', { thread: main.id, with: 'guest:inv_a:*', rights })
              assert.strictEqual((yield* kernel.invoke(threadsGet, { thread: main.id }).pipe(asGuest)).id, main.id)
              yield* refusedAll(`invited to ${rights.join(', ')}`)
            }
          }),
        )
      }),
    timeout,
  )

  it.live(
    'settings that cannot be read make no side chat; a folder that cannot be written leaves an archived thread nothing runs in',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* session(
          { home: dirs.home, script },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const fs = yield* FileSystem.FileSystem
            const path = yield* Path.Path
            const main = yield* createThread(kernel, 'Damaged settings', dirs.folder)
            yield* prompt(kernel, main.id, 'the parser drops the last line')
            const made = Effect.map(kernel.invoke(threadsList, { limit: 200, linkKind: sideChatLinkKind, includeArchived: true }), page => page.threads)
            const folder = path.join(dirs.home, 'data', 'config', 'threads')
            yield* fs.makeDirectory(folder, { recursive: true })
            const own = path.join(folder, `${main.id}.json`)
            yield* fs.writeFileString(own, '{ not json')
            assert.isTrue(Exit.isFailure(yield* Effect.exit(kernel.invoke(threadsSideOpen, { thread: main.id }))))
            assert.lengthOf(yield* made, 0)

            yield* fs.remove(own)
            yield* Effect.acquireRelease(fs.chmod(folder, 0o555), () => Effect.ignore(fs.chmod(folder, 0o755)))
            assert.isTrue(Exit.isFailure(yield* Effect.exit(kernel.invoke(threadsSideOpen, { thread: main.id }))))
            const left = yield* made
            assert.deepStrictEqual(
              left.map(thread => thread.archivedAt !== null),
              [true],
            )
          }).pipe(Effect.provide(NodeServices.layer)),
        )
      }),
    timeout,
  )

  it.live(
    'open makes one fork, records it under its thread, and never writes into that thread; `new` makes another',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* session(
          { home: dirs.home, script },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const parent = yield* createThread(kernel, 'Parser drops the last line', dirs.folder)
            yield* say(kernel, parent.id, 'the parser drops the last line')
            const before = yield* messagesOf(kernel, parent.id)

            const first = yield* sideOf(kernel, parent.id)
            assert.isTrue(first.sideChat.created, 'the first open makes the side chat')
            assert.notStrictEqual(first.sideChat.threadId, parent.id, 'the side chat is its own thread')
            assert.strictEqual(first.sideChat.parentThreadId, parent.id)
            assert.lengthOf(first.messages, 0, 'a fresh side chat has no messages')

            const second = yield* sideOf(kernel, parent.id)
            assert.isFalse(second.sideChat.created, 'opening again reuses it')
            assert.strictEqual(second.sideChat.threadId, first.sideChat.threadId, 'one side chat per parent')

            const after = yield* messagesOf(kernel, parent.id)
            assert.lengthOf(after, before.length, 'opening a side chat posts nothing into the parent')
            assert.notInclude(transcript(after), 'side chat about', 'no side-chat context leaked into the parent')

            const third = yield* kernel.invoke(threadsSideOpen, { thread: parent.id, new: true })
            assert.isTrue(third.sideChat.created, '`new` makes another')
            assert.notStrictEqual(third.sideChat.threadId, first.sideChat.threadId)
            const inside = yield* Effect.flip(sideOf(kernel, third.sideChat.threadId))
            assert.strictEqual(inside._tag, 'SideChatRefused', 'a side chat has none of its own')
            assert.include(inside.hint, parent.id)

            const tree = yield* kernel.invoke(threadsTree, { threadId: first.sideChat.threadId, limit: 40 })
            const node = tree.nodes.find(candidate => candidate.thread.id === first.sideChat.threadId)
            assert.strictEqual(node?.parent?.threadId, parent.id, 'the tree records the side chat under its thread')
            assert.strictEqual(node?.parent?.kind, 'side-chat')
          }),
        )
      }),
    timeout,
  )

  it.live(
    'a question with no model to answer on is refused with the way to pick one, never answered on a default',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* session(
          { home: dirs.home, script, unrouted: true },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const parent = yield* createThread(kernel, 'No model picked', dirs.folder)
            const refused = yield* Effect.flip(kernel.invoke(threadsSideAsk, { thread: parent.id, text: 'where should I look?', wait: true }))
            assert.strictEqual(refused._tag, 'SideChatRefused')
            assert.include(refused.hint, 'model picker')
          }),
        )
      }),
    timeout,
  )

  it.live(
    'a question about a thread with no saved model is answered on the model that thread last answered on',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* session(
          { home: dirs.home, script, unrouted: true },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const parent = yield* createThread(kernel, 'Started by an agent', dirs.folder)
            yield* say(kernel, parent.id, 'the parser drops the last line')
            yield* kernel.invoke(agentRun, { threadId: parent.id, model: 'scripted/other', wait: true })
            // What a thread an agent started looks like: it answered, and no model is saved on it.
            const saved = yield* (yield* LiveConfig).resolve({ key: 'agent-loop.modelRoute', threadId: parent.id })
            assert.notStrictEqual(saved.source, 'thread')
            const asked = yield* kernel.invoke(threadsSideAsk, { thread: parent.id, text: 'where should I look?', wait: true })
            assert.strictEqual(asked.state, 'completed')
            const [run] = yield* kernel.invoke(runsList, { threadId: asked.sideChat.threadId, limit: 1 })
            assert.strictEqual(run?.agent?.model, 'scripted/other')
          }),
        )
      }),
    timeout,
  )

  it.live(
    'an archived side chat is not opened again, and a purged one leaves nothing behind',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* session(
          { home: dirs.home, script },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const parent = yield* createThread(kernel, 'Parser drops the last line', dirs.folder)
            const first = yield* sideOf(kernel, parent.id)
            yield* kernel.invoke(threadsArchive, { thread: first.sideChat.threadId })
            const next = yield* sideOf(kernel, parent.id)
            assert.isTrue(next.sideChat.created, 'an archived side chat was put away: the next open makes one')
            yield* kernel.invoke(threadsArchive, { thread: next.sideChat.threadId })
            const purged = yield* kernel.invoke(threadsDelete, { threads: [first.sideChat.threadId], confirm: true })
            assert.deepStrictEqual(purged.purged, [first.sideChat.threadId], 'the side chat was purged for real')

            const reopened = yield* sideOf(kernel, parent.id)
            assert.isTrue(reopened.sideChat.created, 'a purged side chat is opened again, not reused')
            assert.notStrictEqual(reopened.sideChat.threadId, first.sideChat.threadId, 'the reopened side chat is a new thread')
            assert.lengthOf(reopened.messages, 0, 'the reopened side chat starts empty')
          }),
        )
      }),
    timeout,
  )

  it.live(
    'a question is answered in the fork, on the shared messages, with the rules beside them and nothing pasted',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const seen: Array<ModelRequest> = []
        const recorded = (request: ModelRequest) => {
          seen.push(request)
          return script(request)
        }
        yield* session(
          { home: dirs.home, script: recorded },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const parent = yield* createThread(kernel, 'Parser drops the last line', dirs.folder)
            yield* prompt(kernel, parent.id, 'the parser drops the last line')
            const before = yield* messagesOf(kernel, parent.id)
            const mainRequest = seen.at(-1)!

            const asked = yield* kernel.invoke(threadsSideAsk, { thread: parent.id, text: 'where should I look?', wait: true })
            yield* settled(kernel, asked.runId)
            assert.strictEqual(asked.sideChat.parentSeq, before.at(-1)!.seq, 'the fork ends at the last answer')
            const { messages, sideChat } = yield* sideOf(kernel, parent.id)
            const own = transcript(messages)
            assert.include(own, 'where should I look?')
            assert.include(own, 'Read line buffering, not the parser.', 'the answer lands in the side chat')
            assert.isFalse(
              messages.some(message => message.author.kind === 'human' && textOf(message).includes('the parser drops the last line')),
              'the question carries no copy of the thread',
            )
            assert.include(transcript(yield* messagesOf(kernel, sideChat.threadId)), 'the parser drops the last line', 'the fork shares the thread’s messages')

            const readIn = (thread: string) =>
              withInvocation({ participant: { id: 'alice', kind: 'human' }, scope: { thread }, correlationId: 'side-chat-reads' })
            assert.strictEqual((yield* kernel.invoke(workspaceRoot, {}).pipe(readIn(sideChat.threadId))).root, dirs.folder, 'it works in the thread’s folder')
            const rulesIn = (thread: string) =>
              kernel.invoke(instructionsResolve, { cwd: dirs.folder }).pipe(
                readIn(thread),
                Effect.map(({ documents }) => documents.map(document => document.path).filter(path => path.startsWith('notrecode:side-chat'))),
              )
            assert.deepStrictEqual(yield* rulesIn(sideChat.threadId), ['notrecode:side-chat', 'notrecode:side-chat/question'])
            assert.deepStrictEqual(yield* rulesIn(parent.id), [], 'the thread itself gets no side chat rules')

            const sideRequest = seen.at(-1)!
            assert.strictEqual(sideRequest.system, mainRequest.system, 'the system text is the thread’s, byte for byte')
            assert.deepStrictEqual(sideRequest.messages.slice(0, mainRequest.messages.length), mainRequest.messages, 'what the provider has cached comes first')
            const words = JSON.stringify(sideRequest.messages)
            assert.include(words, 'This is a side chat')
            assert.include(words, 'question 1')
            assert.include(words, 'Change files only when the person asks')
            assert.notInclude(words, 'only reads')

            const after = yield* messagesOf(kernel, parent.id)
            assert.lengthOf(after, before.length, 'asking never posts into the thread')
          }),
        )
      }),
    timeout,
  )

  it.live(
    'a side chat may write like its thread, works in its settings, stays off the list, and is named by its first question',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* session(
          { home: dirs.home, script },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const store = yield* ConfigStore
            const config = yield* LiveConfig
            const parent = yield* createThread(kernel, 'Parser drops the last line', dirs.folder)
            yield* store.write({ scope: 'thread', thread: parent.id }, { approvals: { mode: 'full-access' } })
            const { sideChat } = yield* sideOf(kernel, parent.id)
            const settingOf = (key: string) => config.resolve({ key, threadId: sideChat.threadId })
            assert.strictEqual((yield* settingOf('approvals.mode')).value, 'full-access')
            assert.strictEqual(yield* OnlyReads.stateOf(sideChat.threadId, lockedThreads), 'free')

            const listed = (yield* kernel.invoke(threadsList, {})).threads.map(thread => thread.id)
            assert.deepStrictEqual(listed, [parent.id])

            yield* say(kernel, sideChat.threadId, 'where should I look?')
            assert.strictEqual((yield* kernel.invoke(threadsGet, { thread: sideChat.threadId })).title, 'where should I look?')
            assert.strictEqual((yield* kernel.invoke(threadsGet, { thread: parent.id })).title, 'Parser drops the last line')

            // What a person sets on it stays; opening it again does not take that back.
            const own = yield* store.read({ scope: 'thread', thread: sideChat.threadId })
            yield* store.write({ scope: 'thread', thread: sideChat.threadId }, { ...Option.getOrThrow(own), approvals: { onlyReads: true } })
            assert.strictEqual((yield* sideOf(kernel, parent.id)).sideChat.threadId, sideChat.threadId)
            assert.strictEqual(yield* OnlyReads.stateOf(sideChat.threadId, lockedThreads), 'held')
            assert.notStrictEqual((yield* settingOf('approvals.mode')).source, 'thread')

            // Its thread only reads now, so a new one does too.
            yield* store.write({ scope: 'thread', thread: parent.id }, { approvals: { onlyReads: true } })
            const next = yield* kernel.invoke(threadsSideOpen, { thread: parent.id, new: true })
            assert.strictEqual(yield* OnlyReads.stateOf(next.sideChat.threadId, lockedThreads), 'held')
          }),
        )
      }),
    timeout,
  )

  it.live(
    'with `side-chat.onlyReads` on, a new side chat only reads and its agent is told so; a person may still let it write',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const seen: Array<ModelRequest> = []
        const recorded = (request: ModelRequest) => {
          seen.push(request)
          return script(request)
        }
        yield* session(
          { home: dirs.home, script: recorded, onlyReads: true },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const store = yield* ConfigStore
            const parent = yield* createThread(kernel, 'Parser drops the last line', dirs.folder)
            yield* prompt(kernel, parent.id, 'the parser drops the last line')
            const asked = yield* kernel.invoke(threadsSideAsk, { thread: parent.id, text: 'where should I look?', wait: true })
            yield* settled(kernel, asked.runId)
            const side = asked.sideChat.threadId
            assert.strictEqual(yield* OnlyReads.stateOf(side, lockedThreads), 'held')
            assert.strictEqual(yield* OnlyReads.stateOf(parent.id, lockedThreads), 'free', 'the thread itself still writes')
            assert.include(JSON.stringify(seen.at(-1)?.messages), 'This side chat only reads.')

            const own = yield* store.read({ scope: 'thread', thread: side })
            yield* store.write({ scope: 'thread', thread: side }, { ...Option.getOrThrow(own), approvals: { onlyReads: false } })
            assert.strictEqual((yield* sideOf(kernel, parent.id)).sideChat.threadId, side)
            assert.strictEqual(yield* OnlyReads.stateOf(side, lockedThreads), 'free')
          }),
        )
      }),
    timeout,
  )

  it.live(
    'deleting its thread keeps it as an ordinary thread that still answers, or deletes it when it is named',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* session(
          { home: dirs.home, script },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const listed = Effect.map(kernel.invoke(threadsList, { limit: 200 }), page => page.threads.map(thread => thread.id))
            for (const keep of [true, false]) {
              const parent = yield* createThread(kernel, 'Parser drops the last line', dirs.folder)
              yield* prompt(kernel, parent.id, 'the parser drops the last line')
              const asked = yield* kernel.invoke(threadsSideAsk, { thread: parent.id, text: 'where should I look?', wait: true })
              yield* settled(kernel, asked.runId)
              const side = asked.sideChat.threadId
              const shown = transcript(yield* messagesOf(kernel, side))
              assert.notInclude(yield* listed, side)

              yield* kernel.invoke(threadsArchive, { thread: parent.id })
              const { preview } = yield* kernel.invoke(threadsDelete, { threads: [parent.id] })
              assert.deepStrictEqual(
                preview?.flatMap(each => each.forks.map(fork => [fork.thread, fork.kind])),
                [[side, sideChatLinkKind]],
                'the question names the side chat among the forks, and says what it is',
              )
              yield* kernel.invoke(threadsDelete, { threads: [parent.id], ...(keep ? {} : { forks: [side] }), confirm: true })
              if (!keep) {
                assert.strictEqual((yield* Effect.flip(kernel.invoke(threadsGet, { thread: side })))._tag, 'ThreadNotFound')
                continue
              }
              assert.strictEqual(transcript(yield* messagesOf(kernel, side)), shown, 'it shows what it showed')
              yield* kernel.invoke(threadsUnarchive, { thread: side })
              assert.include(yield* listed, side, 'its thread is gone, so the list is where it is found')
              const turn = yield* prompt(kernel, side, 'and now?')
              assert.strictEqual(turn.state, 'completed')
            }
          }),
        )
      }),
    timeout,
  )

  it.live(
    'archiving a thread archives its side chats, and restoring it brings back those, not one put away before',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* session(
          { home: dirs.home, script },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const main = yield* createThread(kernel, 'Parser drops the last line', dirs.folder)
            const other = yield* createThread(kernel, 'Another thread', dirs.folder)
            const discarded = (yield* sideOf(kernel, main.id)).sideChat.threadId
            yield* kernel.invoke(threadsArchive, { thread: discarded })
            const first = (yield* sideOf(kernel, main.id)).sideChat.threadId
            const second = (yield* kernel.invoke(threadsSideOpen, { thread: main.id, new: true })).sideChat.threadId
            const otherSide = (yield* sideOf(kernel, other.id)).sideChat.threadId
            const open = Effect.map(
              Effect.forEach([main.id, discarded, first, second, otherSide], thread => kernel.invoke(threadsGet, { thread })),
              threads => threads.filter(thread => thread.archivedAt === null).map(thread => thread.id),
            )

            yield* kernel.invoke(threadsArchive, { thread: main.id })
            assert.deepStrictEqual(yield* open, [otherSide])
            yield* kernel.invoke(threadsUnarchive, { thread: main.id })
            assert.deepStrictEqual(yield* open, [main.id, first, second, otherSide])
            // Restoring a thread that is not archived changes nothing.
            yield* kernel.invoke(threadsUnarchive, { thread: main.id })
            assert.deepStrictEqual(yield* open, [main.id, first, second, otherSide])
          }),
        )
      }),
    timeout,
  )

  it.live(
    "archiving a thread turns its side chat's wakes off too, and restoring it leaves them off, ready to be turned on again",
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* session(
          { home: dirs.home, script },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const main = yield* createThread(kernel, 'Parser drops the last line', dirs.folder)
            const side = (yield* sideOf(kernel, main.id)).sideChat.threadId
            const armed = yield* kernel
              .invokeEncoded('triggers.create', {
                name: 'look again',
                source: { type: 'timer', config: { every: '1 hour' } },
                action: { _tag: 'Wake', threadId: side },
              })
              .pipe(Effect.flatMap(decodeWake))
            const wake = Effect.map(Effect.flatMap(kernel.invokeEncoded('triggers.get', { id: armed.id }), decodeWake), ({ enabled, offBy }) => ({
              enabled,
              offBy: offBy ?? null,
            }))
            assert.deepStrictEqual(yield* wake, { enabled: true, offBy: null })

            yield* kernel.invoke(threadsArchive, { thread: main.id })
            assert.deepStrictEqual(yield* wake, { enabled: false, offBy: 'archive' })
            yield* kernel.invoke(threadsUnarchive, { thread: main.id })
            assert.deepStrictEqual(yield* wake, { enabled: false, offBy: 'archive' })
            yield* kernel.invokeEncoded('triggers.enable', { id: armed.id })
            assert.deepStrictEqual(yield* wake, { enabled: true, offBy: null })
          }),
        )
      }),
    timeout,
  )

  it.live(
    'promote copies the chosen answer into the parent as a visible note, and refuses a message from elsewhere',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* session(
          { home: dirs.home, script },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const parent = yield* createThread(kernel, 'Parser drops the last line', dirs.folder)
            const other = yield* createThread(kernel, 'Unrelated thread', dirs.folder)
            yield* prompt(kernel, parent.id, 'the parser drops the last line')
            const asked = yield* kernel.invoke(threadsSideAsk, { thread: parent.id, text: 'where should I look?', wait: true })
            yield* settled(kernel, asked.runId)
            const sideMessages = yield* messagesOf(kernel, asked.sideChat.threadId)
            // The thread's own first answer reads the same and is shared: the side chat's is the newest.
            const answer = sideMessages.findLast(message => message.author.kind === 'agent' && textOf(message).includes('Read line buffering'))
            assert.isDefined(answer, 'the side chat answered')

            const before = yield* messagesOf(kernel, parent.id)
            const promoted = yield* kernel.invoke(threadsSidePromote, { thread: parent.id, messageIds: [answer!.id] })
            assert.strictEqual(promoted.threadId, parent.id)

            const after = yield* messagesOf(kernel, parent.id)
            assert.lengthOf(after, before.length + 1, 'the parent gained exactly the note')
            const note = after.at(-1)!
            assert.strictEqual(note.id, promoted.note.id)
            assert.include(textOf(note), 'Read line buffering, not the parser.')
            assert.include(textOf(note), 'From a side chat')
            assert.isTrue(
              note.parts.some(part => part._tag === 'Extension' && part.kind === sideChatNoteExtension),
              'the note carries the side-chat marker',
            )

            const refused = yield* kernel.invoke(threadsSidePromote, { thread: parent.id, messageIds: [before[0]!.id] }).pipe(Effect.flip)
            assert.strictEqual(refused._tag, 'SideChatRefused')
            assert.include(refused.hint, 'only that thread’s own side chat')

            const question = sideMessages.find(message => textOf(message).includes('where should I look?'))
            assert.isDefined(question, 'the side chat holds the question it asked with')
            const notTheQuestion = yield* kernel.invoke(threadsSidePromote, { thread: parent.id, messageIds: [question!.id] }).pipe(Effect.flip)
            assert.strictEqual(notTheQuestion._tag, 'SideChatRefused')
            assert.include(notTheQuestion.hint, 'Promote an answer, not the question')
            assert.lengthOf(yield* messagesOf(kernel, parent.id), after.length, 'a question never reaches the thread')

            const noSideChat = yield* kernel.invoke(threadsSidePromote, { thread: other.id, messageIds: [answer!.id] }).pipe(Effect.flip)
            assert.strictEqual(noSideChat._tag, 'SideChatRefused')
            assert.include(noSideChat.hint, 'Open the side chat about that thread first')
          }),
        )
      }),
    timeout,
  )

  it.live(
    'promote several answers as one note, all or nothing',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* session(
          { home: dirs.home, script: twoAnswers },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const parent = yield* createThread(kernel, 'Parser drops the last line', dirs.folder)
            yield* say(kernel, parent.id, 'the parser drops the last line')
            const first = yield* kernel.invoke(threadsSideAsk, { thread: parent.id, text: 'what reads the lines?', wait: true })
            yield* settled(kernel, first.runId)
            const second = yield* kernel.invoke(threadsSideAsk, { thread: parent.id, text: 'who drops them?', wait: true })
            yield* settled(kernel, second.runId)

            const sideMessages = yield* messagesOf(kernel, first.sideChat.threadId)
            const firstAnswer = sideMessages.find(message => message.author.kind === 'agent' && textOf(message).includes('Line buffering reads the lines.'))
            const secondAnswer = sideMessages.find(message => message.author.kind === 'agent' && textOf(message).includes('The writer drops the last line.'))
            assert.isDefined(firstAnswer, 'the first question was answered')
            assert.isDefined(secondAnswer, 'the second question was answered')

            const before = yield* messagesOf(kernel, parent.id)
            const promoted = yield* kernel.invoke(threadsSidePromote, {
              thread: parent.id,
              messageIds: [secondAnswer!.id, firstAnswer!.id],
            })
            assert.strictEqual(promoted.threadId, parent.id)

            const after = yield* messagesOf(kernel, parent.id)
            assert.lengthOf(after, before.length + 1, 'the parent gained exactly one note')
            const note = after.at(-1)!
            assert.strictEqual(note.id, promoted.note.id)
            const noteText = textOf(note)
            assert.include(noteText, 'From a side chat')
            assert.include(noteText, '2 answers', 'the note says how many answers it carries')
            assert.include(noteText, 'Line buffering reads the lines.')
            assert.include(noteText, 'The writer drops the last line.')
            assert.isBelow(
              noteText.indexOf('The writer drops the last line.'),
              noteText.indexOf('Line buffering reads the lines.'),
              'the note lists the answers in the order the ids were given',
            )
            const marker = note.parts.find(part => part._tag === 'Extension' && part.kind === sideChatNoteExtension)
            assert.isDefined(marker, 'the note carries the side-chat marker')
            assert.deepStrictEqual(
              marker!._tag === 'Extension' ? marker!.data : undefined,
              { sideChatThreadId: first.sideChat.threadId, messageIds: [secondAnswer!.id, firstAnswer!.id] },
              'the marker lists both ids in that order',
            )

            const question = sideMessages.find(message => textOf(message).includes('who drops them?'))
            assert.isDefined(question, 'the side chat holds the question it asked with')
            const refused = yield* kernel.invoke(threadsSidePromote, { thread: parent.id, messageIds: [secondAnswer!.id, question!.id] }).pipe(Effect.flip)
            assert.strictEqual(refused._tag, 'SideChatRefused')
            assert.include(refused.message, question!.id, 'the refusal names the offending id')
            assert.lengthOf(yield* messagesOf(kernel, parent.id), after.length, 'one refused id promotes nothing')

            const empty = Schema.decodeExit(threadsSidePromote.input)({ thread: parent.id, messageIds: [] })
            assert.isTrue(Exit.isFailure(empty), 'an empty list fails decoding')
          }),
        )
      }),
    timeout,
  )

  it.live(
    'open shows and promote copies an answer past the first page of a long side chat',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* session(
          { home: dirs.home, script },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const parent = yield* createThread(kernel, 'Parser drops the last line', dirs.folder)
            yield* prompt(kernel, parent.id, 'the parser drops the last line')
            const opened = yield* sideOf(kernel, parent.id)
            // A page of a side chat is 200 messages; this one runs past it, so the newest answer is off the first page.
            for (let index = 0; index < 199; index += 1) yield* say(kernel, opened.sideChat.threadId, `earlier note ${index}`)
            const asked = yield* kernel.invoke(threadsSideAsk, { thread: parent.id, text: 'where should I look?', wait: true })
            yield* settled(kernel, asked.runId)

            const all = yield* messagesOf(kernel, asked.sideChat.threadId)
            assert.isAbove(all.length, 200, 'the side chat is longer than a page')
            const answer = all.at(-1)!
            assert.include(textOf(answer), 'Read line buffering, not the parser.', 'the newest answer is the last message')

            const reopened = yield* sideOf(kernel, parent.id)
            assert.include(
              transcript(reopened.messages),
              'Read line buffering, not the parser.',
              'open returns the newest page, so it shows the answer that came past 200',
            )

            const promoted = yield* kernel.invoke(threadsSidePromote, { thread: parent.id, messageIds: [answer.id] })
            assert.strictEqual(promoted.note.id, (yield* messagesOf(kernel, parent.id)).at(-1)!.id)
            assert.include(textOf(promoted.note), 'Read line buffering, not the parser.', 'promote finds the answer past the first page')
          }),
        )
      }),
    // 200 messages are written before the turn runs; the harness's 8 s covers a boot, not 200 writes.
    20_000,
  )

  it.live(
    'a message to a thread another installation hosts is never read for a side-chat title',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const asked = yield* Ref.make<ReadonlyArray<string>>([])
        const hosted = yield* Ref.make('')
        const remote = 'notre://z6MkHostOfTheSharedThread/thread/shared'
        // What federation's routing does for an owner-keyed id: the host writes it, and the answer names the resource id.
        // The host is this session's own store here, so the test needs no second installation.
        const host = definePlugin({
          id: 'remote-host',
          version: '1.0.0',
          setup: Effect.succeed([
            contribute(messagesSend).around({
              name: 'route-to-host',
              wrap: next => input =>
                input.thread === remote
                  ? Effect.flatMap(Ref.get(hosted), thread => Effect.map(next({ ...input, thread }), message => ({ ...message, thread: remote })))
                  : next(input),
            }),
            contribute(threadsGet).prepare({
              name: 'record-threads-get',
              map: input =>
                Effect.as(
                  Ref.update(asked, ids => [...ids, input.thread]),
                  input,
                ),
            }),
          ]),
        })
        yield* session(
          { home: dirs.home, script, plugins: [host] },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            yield* Ref.set(hosted, (yield* createThread(kernel, 'Shared by a friend', dirs.folder)).id)
            const sent = yield* say(kernel, remote, 'hi from the other installation')

            assert.strictEqual(sent.thread, remote)
            // A side chat is a fork made here: the host would refuse the read, and the person's send printed its warning.
            assert.notInclude(yield* Ref.get(asked), remote)
          }),
        )
      }),
    firstBoot,
  )
})
