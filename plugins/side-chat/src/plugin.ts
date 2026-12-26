import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { sideChatPanel } from './ui-metadata.ts'
import { agentRun } from '@notrecode/agent-loop/contracts'
import { contribute } from '@notrecode/kernel/contribution'
import { CurrentInvocation } from '@notrecode/kernel/invocation'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { processState } from '@notrecode/kernel/process-state'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { LiveConfig } from '@notrecode/runtime-contracts/services'
import { type Migration, migrate } from '@notrecode/storage'
import { type Message, messagesList, messagesSend, type Thread, threadsArchive, threadsFork, threadsGet, threadsList } from '@notrecode/threads/contracts'
import { MessagePages } from '@notrecode/threads/message-pages'
import { Effect, Option, Semaphore } from 'effect'
import { SqlClient } from 'effect/sql'
import {
  operations,
  type SideChat,
  SideChatFailure,
  SideChatRefused,
  sideChatAskExtension,
  sideChatLinkKind,
  sideChatNoteExtension,
  threadsSideAsk,
  threadsSideOpen,
  threadsSidePromote,
  untitledSideChat,
} from './contracts.ts'
import { SideChatText } from './context.ts'
import { cutOf } from './cut.ts'
import { mainThreadOf, sideChatThreads } from './forked-thread.ts'

/** The side chat's own messages one open answers, newest kept. */
const sideChatPage = 200
/** The first page read to find the last completed step; it sits a few messages from the end. */
const firstCutPage = 50

/** One page of a thread's messages, newest first: what `messages.list` returns for a `desc` read. */
interface SideChatPage {
  readonly messages: ReadonlyArray<Message>
  readonly next: number | null
}

/** The table of the side chats made before they were forks. Nothing reads it; `^sc7addmn` drops it with the old panel. */
const migrations: ReadonlyArray<Migration> = [
  {
    id: '001-side-chats',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.andThen(
        sql`CREATE TABLE side_chats (
          parent_thread TEXT PRIMARY KEY,
          side_thread TEXT NOT NULL UNIQUE,
          created_at INTEGER NOT NULL,
          parent_seq INTEGER NOT NULL DEFAULT 0
        )`,
        sql`CREATE INDEX side_chats_side ON side_chats (side_thread)`,
      ),
    ),
  },
]

/** One opener at a time: two opens at once must find one side chat, not make two. */
const locks = processState({ key: '@notrecode/side-chat/plugin#locks', make: () => new WeakMap<SqlClient.SqlClient, Semaphore.Semaphore>() })

const lockFor = Effect.fn('lock for')(function* (sql: SqlClient.SqlClient) {
  const existing = locks.get(sql)
  if (existing !== undefined) return existing
  const created = yield* Semaphore.make(1)

  locks.set(sql, created)
  return created
})

const readFailed = (error: { readonly message: string; readonly hint: string }) => new SideChatFailure({ message: error.message, hint: error.hint })

/**
 * What a side chat does not take over from its thread's own settings: it works in that thread's folder, so it needs no
 * workspace of its own, and its turns do not go ahead of others because the thread's do.
 */
const sideChatSettings = { 'workspace.autoWorkspace': false, 'runs.goesFirst': null }

/**
 * The side chat about a thread: a fork of it at its last completed step, on the same model and history.
 * The panel, the CLI, the TUI and an agent all reach the same three operations; only a promoted note is ever posted into
 * the thread itself.
 */
export const sideChatPlugin = () =>
  definePlugin({
    id: 'side-chat',
    version: '0.2.0',
    operations,
    setup: Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* migrate({ plugin: 'side-chat', migrations })
      const lock = yield* lockFor(sql)
      const live = yield* Effect.serviceOption(LiveConfig)

      const parentThread = (kernel: KernelShape, threadId: string) =>
        kernel.invoke(threadsGet, { thread: threadId }).pipe(
          Effect.catchTag('ThreadNotFound', () =>
            Effect.fail(new SideChatRefused({ message: `no thread ${threadId}`, hint: 'Open the thread first; `notre threads list` prints the ids.' })),
          ),
          Effect.catchTag('ThreadsStorageFailure', error => Effect.fail(new SideChatFailure({ message: error.message, hint: error.hint }))),
        )

      /** The settings a side chat runs on, or the refusal where a thread cannot have any. */
      const settings = Option.match(live, {
        onNone: () =>
          Effect.fail(
            new SideChatRefused({
              message: 'a side chat takes over the settings of its thread, and there are no settings here',
              hint: 'Start notrecode with its settings (`notre serve`), then open the side chat again.',
            }),
          ),
        onSome: found => Effect.succeed(found),
      })

      const described = (thread: Thread, parent: Thread, created: boolean): SideChat => ({
        threadId: thread.id,
        parentThreadId: parent.id,
        title: thread.title,
        created,
        parentSeq: thread.forkedFrom?.seq ?? 0,
        createdAt: thread.createdAt,
      })

      /**
       * Whether a side chat made now only reads whatever its thread may do: the setting says so, or nobody but an agent
       * asked for it. A setting that cannot be read is not taken for "off".
       */
      const onlyReadsNow = Effect.gen(function* () {
        const config = yield* settings
        const { participant } = yield* CurrentInvocation
        if (participant.kind !== 'human') return true
        const set = yield* config.resolve({ key: 'side-chat.onlyReads' }).pipe(Effect.mapError(readFailed))

        return set.value !== null && set.value !== false
      })

      /** Gives the fork its thread's settings. */
      const setUp = (sideThread: string, parent: string) =>
        Effect.flatMap(Effect.all([settings, onlyReadsNow]), ([config, onlyReads]) =>
          config.copySettings({ from: parent, to: sideThread, settings: sideChatSettings, onlyReads }).pipe(
            Effect.mapError(
              error =>
                new SideChatFailure({
                  message: `the side chat could not be set up: ${error.message}`,
                  hint: 'Check that the settings folder of this installation is readable and writable (`notre doctor`), then open the side chat again.',
                }),
            ),
          ),
        )

      /** The thread's side chat used last; one made before side chats were forks does not share its history, so it is not one. */
      const latestOf = (kernel: KernelShape, parent: Thread) =>
        Effect.gen(function* () {
          const { threads } = yield* kernel
            .invoke(threadsList, { parent: parent.id, linkKind: sideChatLinkKind, localOnly: true, limit: 200 })
            .pipe(Effect.catchTag(['ThreadsStorageFailure', 'ThreadsInvalidCursor'], error => Effect.fail(readFailed(error))))
          const found = threads.find(thread => thread.forkedFrom?.threadId === parent.id)
          if (found === undefined) return undefined
          // Set up last, so a fork without the folder setting of its own is one the server stopped on: it is finished here.
          const config = yield* settings
          const own = yield* config.resolve({ key: 'workspace.autoWorkspace', threadId: found.id }).pipe(Effect.mapError(readFailed))
          if (own.source !== 'thread') yield* setUp(found.id, parent.id)

          return found
        })

      /** Where a side chat made now ends: read from the thread's end back until the last completed step is certain. */
      const cutNow = (kernel: KernelShape, parent: string) =>
        MessagePages.upTo(page => kernel.invoke(messagesList, page), {
          query: { thread: parent, order: 'desc', limit: firstCutPage },
          atMost: Number.POSITIVE_INFINITY,
          enough: read => cutOf(read.toReversed(), false) !== undefined,
        }).pipe(
          Effect.map(read => cutOf(read.messages.toReversed(), read.next === null) ?? { seq: 0, leftOut: true }),
          Effect.catchTag('ThreadsStorageFailure', error => Effect.fail(readFailed(error))),
        )

      const make = (kernel: KernelShape, parent: Thread) =>
        Effect.gen(function* () {
          yield* settings
          const cut = yield* cutNow(kernel, parent.id)
          const thread = yield* kernel.invoke(threadsFork, { threadId: parent.id, atSeq: cut.seq, title: untitledSideChat, linkKind: sideChatLinkKind }).pipe(
            Effect.catchTag('ThreadParentRefused', error =>
              Effect.fail(
                new SideChatRefused({
                  message: error.message,
                  hint: `Send that thread a message instead: agents.send with to: "thread:${parent.id}". A side chat opens about your own thread only.`,
                }),
              ),
            ),
            Effect.catchTag('ThreadsStorageFailure', error => Effect.fail(readFailed(error))),
          )
          // One without its settings must not be there to use: archived, nothing runs in it.
          yield* setUp(thread.id, parent.id).pipe(Effect.tapError(() => Effect.ignore(kernel.invoke(threadsArchive, { thread: thread.id }))))

          return { sideChat: described(thread, parent, true), leftOut: cut.leftOut }
        })

      /** The thread's latest side chat, or a new one; two opens at once get the same one. */
      const sideChatOf = (kernel: KernelShape, parent: Thread, fresh: boolean) =>
        Effect.gen(function* () {
          const main = yield* mainThreadOf(parent.id).pipe(Effect.catchTag('ThreadsStorageFailure', error => Effect.fail(readFailed(error))))
          if (main !== undefined)
            return yield* new SideChatRefused({
              message: `${parent.id} is a side chat itself`,
              hint: `Ask in it, or open a new one about its main thread: \`notre threads side open ${main} --new\`.`,
            })
          const latest = fresh ? undefined : yield* latestOf(kernel, parent)

          return latest === undefined ? yield* make(kernel, parent) : { sideChat: described(latest, parent, false), leftOut: false }
        }).pipe(Semaphore.withPermit(lock))

      const open = contribute(threadsSideOpen).impl({
        name: 'side-chat',
        strength: 'default',
        run: input =>
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const parent = yield* parentThread(kernel, input.thread)
            const { sideChat, leftOut } = yield* sideChatOf(kernel, parent, input.new === true)
            const page = yield* kernel.invoke(messagesList, { thread: sideChat.threadId, order: 'desc', limit: sideChatPage }).pipe(
              Effect.catchTag('ThreadNotFound', () =>
                Effect.fail(new SideChatRefused({ message: `the side chat's thread ${sideChat.threadId} is gone`, hint: 'Open the side chat again.' })),
              ),
              Effect.catchTag('ThreadsStorageFailure', error => Effect.fail(readFailed(error))),
            )

            return {
              sideChat,
              messages: page.messages.filter(message => message.seq > sideChat.parentSeq && message.author.kind !== 'service').toReversed(),
              leftOut,
            }
          }),
      })

      const ask = contribute(threadsSideAsk).impl({
        name: 'side-chat',
        strength: 'default',
        run: input =>
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const parent = yield* parentThread(kernel, input.thread)
            const { sideChat } = yield* sideChatOf(kernel, parent, false)
            const message = yield* kernel
              .invoke(messagesSend, {
                thread: sideChat.threadId,
                parts: [
                  { _tag: 'Text', text: input.text },
                  { _tag: 'Extension', kind: sideChatAskExtension, data: { parentThreadId: parent.id, parentSeq: sideChat.parentSeq } },
                ],
              })
              .pipe(
                Effect.catchTag('ThreadNotFound', () =>
                  Effect.fail(new SideChatRefused({ message: `the side chat's thread ${sideChat.threadId} is gone`, hint: 'Open the side chat again.' })),
                ),
                Effect.catchTag('ThreadArchived', () =>
                  Effect.fail(
                    new SideChatRefused({
                      message: `the side chat's thread ${sideChat.threadId} is archived`,
                      hint: 'Unarchive it (`notre threads unarchive <id>`), then ask again.',
                    }),
                  ),
                ),
                Effect.catchTag('ThreadsStorageFailure', error => Effect.fail(new SideChatFailure({ message: error.message, hint: error.hint }))),
                Effect.catchTag('MessageAttachmentFailed', error => Effect.fail(new SideChatFailure({ message: error.message, hint: error.hint }))),
              )
            const turn = { threadId: sideChat.threadId, ...(input.wait === undefined ? {} : { wait: input.wait }) }
            const run = yield* kernel.invoke(agentRun, turn).pipe(
              Effect.catchTag('AgentModelMissing', () =>
                Effect.fail(
                  new SideChatRefused({
                    message: 'no model is configured for the side chat, so the question was recorded without an answer',
                    hint: 'Configure a model account (`notre models list`) or pass `plugins.builtin.models`, then ask again.',
                  }),
                ),
              ),
              Effect.catchTag('TurnRouteMissing', error =>
                Effect.fail(
                  new SideChatRefused({ message: 'the side chat has no model to answer on, so the question was recorded without an answer', hint: error.hint }),
                ),
              ),
              Effect.catchTag('TurnRouteLost', error =>
                Effect.fail(
                  new SideChatRefused({
                    message: 'the model the side chat remembers cannot run, so the question was recorded without an answer',
                    hint: error.hint,
                  }),
                ),
              ),
              Effect.catchTag('AgentNotFound', error =>
                Effect.fail(new SideChatRefused({ message: error.hint, hint: 'Pick an agent with `notre agents list`, then ask again.' })),
              ),
              Effect.catchTag('NothingToRun', () =>
                Effect.fail(new SideChatFailure({ message: 'the side chat had no pending message to run', hint: 'Ask again.' })),
              ),
              Effect.catchTag('ThreadArchived', () =>
                Effect.fail(new SideChatRefused({ message: 'the side chat was archived before its turn started', hint: 'Unarchive it, then ask again.' })),
              ),
              Effect.catchTag('ThreadNotFound', () =>
                Effect.fail(new SideChatFailure({ message: 'the side chat vanished before its turn started', hint: 'Open the side chat again.' })),
              ),
              Effect.catchTag('ThreadsStorageFailure', error => Effect.fail(new SideChatFailure({ message: error.message, hint: error.hint }))),
              Effect.catchTag('AgentLoopFailure', error => Effect.fail(new SideChatFailure({ message: error.message, hint: error.hint }))),
              Effect.catchTag('MessageAttachmentFailed', error => Effect.fail(new SideChatFailure({ message: error.message, hint: error.hint }))),
            )

            return {
              sideChat,
              messageId: message.id,
              runId: run.runId,
              state: run.state,
            }
          }),
      })

      /**
       * One message of the side chat, by id: the answer a person chose to promote. The read starts at the newest page,
       * where the answer people promote lives, and pages back so an answer older than one page is still found.
       */
      const sideChatMessage = (kernel: KernelShape, sideChat: SideChat, messageId: string) =>
        Effect.gen(function* () {
          const sideThread = sideChat.threadId
          /** The side chat's messages newest first, from `cursor` back. */
          const pageFrom = (cursor?: number) =>
            cursor === undefined
              ? kernel.invoke(messagesList, { thread: sideThread, order: 'desc', limit: sideChatPage })
              : kernel.invoke(messagesList, { thread: sideThread, order: 'desc', limit: sideChatPage, cursor })
          let cursor: number | undefined = undefined
          let message: Message | undefined = undefined
          while (message === undefined) {
            const page: SideChatPage = yield* pageFrom(cursor).pipe(
              Effect.catchTag('ThreadNotFound', () =>
                Effect.fail(new SideChatRefused({ message: `the side chat's thread ${sideThread} is gone`, hint: 'Open the side chat again.' })),
              ),
              Effect.catchTag('ThreadsStorageFailure', error => Effect.fail(new SideChatFailure({ message: error.message, hint: error.hint }))),
            )
            // What it shares with the thread is there already, and is nobody's answer in the side chat.
            message = page.messages.find(candidate => candidate.id === messageId && candidate.seq > sideChat.parentSeq)
            if (page.next === null || page.next <= sideChat.parentSeq) break
            cursor = page.next
          }
          if (message !== undefined) return message
          return yield* new SideChatRefused({
            message: `${messageId} is not a message of the side chat about that thread`,
            hint: 'Promote an answer the side-chat panel shows; only that thread’s own side chat can be copied over.',
          })
        })

      const promote = contribute(threadsSidePromote).impl({
        name: 'side-chat',
        strength: 'default',
        run: input =>
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const parent = yield* parentThread(kernel, input.thread)
            const latest = yield* latestOf(kernel, parent)
            if (latest === undefined)
              return yield* new SideChatRefused({
                message: `${parent.id} has no side chat`,
                hint: 'Open the side chat about that thread first (`notre threads side open <id>`).',
              })
            const sideChat = described(latest, parent, false)
            // The same id twice is one answer in the note, in the place it was first named.
            const messageIds = [...new Set(input.messageIds)]
            const messages = yield* Effect.forEach(messageIds, messageId => sideChatMessage(kernel, sideChat, messageId))
            // Every id is checked before the one send below: a note is never half posted.
            const answers: Array<string> = []
            for (const message of messages) {
              if (message.author.kind === 'human' || message.parts.some(part => part._tag === 'Extension' && part.kind === sideChatAskExtension))
                return yield* new SideChatRefused({
                  message: `${message.id} is the question asked in the side chat`,
                  hint: 'Promote an answer, not the question: pick a reply from the side chat.',
                })
              const answer = SideChatText.textOf(message).trim()
              // A service's message is a reminder to the agent, such as this plugin's own rules.
              if (answer === '' || message.author.kind !== 'agent')
                return yield* new SideChatRefused({
                  message: `${message.id} is not an answer with text`,
                  hint: 'Promote an answer with words in it, not a tool call.',
                })
              answers.push(answer)
            }
            const note = yield* kernel
              .invoke(messagesSend, {
                thread: parent.id,
                parts: [
                  { _tag: 'Text', text: SideChatText.promotedNote({ sideChatThreadId: sideChat.threadId, answers }) },
                  { _tag: 'Extension', kind: sideChatNoteExtension, data: { sideChatThreadId: sideChat.threadId, messageIds } },
                ],
              })
              .pipe(
                Effect.catchTag('ThreadArchived', () =>
                  Effect.fail(new SideChatRefused({ message: `${parent.id} is archived`, hint: 'Unarchive the thread, then promote again.' })),
                ),
                Effect.catchTag('ThreadNotFound', () =>
                  Effect.fail(new SideChatRefused({ message: `no thread ${parent.id}`, hint: 'Open the thread first; `notre threads list` prints the ids.' })),
                ),
                Effect.catchTag('ThreadsStorageFailure', error => Effect.fail(new SideChatFailure({ message: error.message, hint: error.hint }))),
                Effect.catchTag('MessageAttachmentFailed', error => Effect.fail(new SideChatFailure({ message: error.message, hint: error.hint }))),
              )

            return { threadId: parent.id, sideChat, note }
          }),
      })

      const exposures = exposeTools({
        name: 'side-chat',
        entries: [
          {
            _tag: 'Tool',
            operation: threadsSideOpen.id,
            cli: { capabilities: [], positional: [{ field: 'thread', env: 'NOTRE_THREAD_ID' }] },
            render: {
              _tag: 'Text',
              lines: [
                'side chat {sideChat.threadId} of {sideChat.parentThreadId}	{sideChat.title}[[ (new)]]',
                { each: 'messages', lines: ['[{seq}] {author.id}	{parts|count} part(s)'] },
              ],
            },
          },
          {
            _tag: 'Tool',
            operation: threadsSideAsk.id,
            cli: { capabilities: ['models'], positional: [{ field: 'thread', env: 'NOTRE_THREAD_ID' }, 'text'] },
            render: { _tag: 'Text', lines: ['asked in {sideChat.threadId}	run {runId}	{state}'] },
          },
          {
            _tag: 'Tool',
            operation: threadsSidePromote.id,
            cli: { capabilities: [], positional: [{ field: 'thread', env: 'NOTRE_THREAD_ID' }] },
            render: { _tag: 'Text', lines: ['promoted into {threadId}	note {note.seq}'] },
          },
        ],
      })

      // DSH's `/btw`: a side question about this thread, which stays untouched. With words it asks them in a new side chat.
      const command = contributeUi({
        plugin: 'side-chat',
        entries: [
          sideChatPanel,
          {
            _tag: 'ComposerCommand',
            plugin: 'side-chat',
            id: 'side-chat.btw',
            slash: 'btw',
            title: 'Ask a side question',
            description: 'About this thread, which stays untouched',
            icon: 'chat',
            section: 'thread',
            run: { _tag: 'Page', command: 'page.thread.side.open', input: {} },
            words: 'question',
            needsThread: true,
            more: true,
          },
        ],
      })
      return [open, ask, promote, ...sideChatThreads, whenLoaded(exposures), command]
    }),
  })
