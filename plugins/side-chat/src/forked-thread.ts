import { instructionsResolve } from '@notrecode/instructions/contracts'
import { contribute } from '@notrecode/kernel/contribution'
import { ContentHash } from '@notrecode/kernel/hash'
import { CurrentInvocation, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { threadsAncestry } from '@notrecode/threads/ancestry'
import { messagesList, messagesSend, threadsGet, threadsRename, threadsUnlistedKinds, ThreadTitles } from '@notrecode/threads/contracts'
import { workspaceRoot } from '@notrecode/tools-core/contracts'
import { Effect } from 'effect'
import { SideChatText } from './context.ts'
import { sideChatLinkKind, untitledSideChat } from './contracts.ts'

/** These reads decide where a thread works and what it is told, whoever asks, so no caller's view narrows them. */
const reader = withInvocation({ participant: { id: 'side-chat', kind: 'service' }, scope: {}, correlationId: 'side-chat' })

/** The thread a side chat belongs to; undefined for every other thread, and once that thread is deleted. */
export const mainThreadOf = Effect.fn('side-chat main thread')(function* (thread: string) {
  const kernel = yield* Kernel
  const { ancestors } = yield* kernel.invoke(threadsAncestry, { threadId: thread }).pipe(
    reader,
    Effect.catchTag('ThreadNotFound', () => Effect.succeed({ ancestors: [] })),
  )
  const nearest = ancestors[0]
  if (nearest?.kind !== sideChatLinkKind) return undefined

  // The way up names a deleted thread too: its side chat goes on alone, in its own folder and without the rules about it.
  return yield* kernel.invoke(threadsGet, { thread: nearest.threadId }).pipe(
    reader,
    Effect.map(main => main.id),
    Effect.catchTag('ThreadNotFound', () => Effect.undefined),
  )
})

/** The two documents of a side chat's agent: its rules, and the reminder that goes with the newest question. */
const documentsFor = Effect.fn('side-chat documents')(function* (thread: string) {
  const mainThread = yield* mainThreadOf(thread)
  if (mainThread === undefined) return []
  const kernel = yield* Kernel
  const { forkedFrom } = yield* kernel.invoke(threadsGet, { thread }).pipe(reader)
  // One made before side chats were forks holds its main thread's words itself.
  if (forkedFrom === null) return []
  const through = forkedFrom.seq
  const asked = yield* kernel.invoke(messagesList, { thread, order: 'desc', limit: 1, author: 'human' }).pipe(reader)
  const question = asked.messages.find(message => message.seq > through)
  const texts = [
    { path: 'notrecode:side-chat', content: SideChatText.rules({ mainThread, through }) },
    ...(question === undefined
      ? []
      : [{ path: 'notrecode:side-chat/question', content: SideChatText.reminder({ mainThread, through, question: question.seq - through }) }]),
  ]

  return texts.map(text => ({
    ...text,
    scope: 'global' as const,
    reason: { _tag: 'Contributed' as const, plugin: 'side-chat' },
    hash: ContentHash.short(text.content),
  }))
})

/** What makes a thread recorded as a side chat behave like one, whichever surface or agent runs it. */
export const sideChatThreads = [
  contribute(threadsUnlistedKinds).finalize({
    name: 'side-chat',
    map: output => Effect.succeed({ kinds: [...output.kinds, sideChatLinkKind] }),
  }),
  // It works in its main thread's folder: a copy would show it other files than the ones it is asked about.
  whenLoaded(
    contribute(workspaceRoot).around({
      name: 'side-chat-main-folder',
      wrap: next => input =>
        Effect.gen(function* () {
          const invocation = yield* CurrentInvocation
          const thread = invocation.scope.thread
          // `workspace.root` has no error channel, and another folder than the right one is worse than none.
          const mainThread = thread === undefined ? undefined : yield* mainThreadOf(thread).pipe(Effect.orDie)
          if (mainThread === undefined) return yield* next(input)

          return yield* next(input).pipe(withInvocation({ ...invocation, scope: { ...invocation.scope, thread: mainThread } }))
        }),
    }),
  ),
  whenLoaded(
    contribute(instructionsResolve).finalize({
      name: 'side-chat-rules',
      map: output =>
        Effect.gen(function* () {
          const thread = (yield* CurrentInvocation).scope.thread
          if (thread === undefined) return output
          const documents = yield* documentsFor(thread).pipe(
            Effect.catch(error => Effect.as(Effect.logWarning(`the side chat ${thread} starts without its rules; it still only reads`, error), [])),
          )

          return documents.length === 0 ? output : { ...output, documents: [...output.documents, ...documents] }
        }),
    }),
  ),
  // Named by its first question, like any new thread: `threads.fork` cannot know it yet.
  contribute(messagesSend).finalize({
    name: 'side-chat-title',
    map: message =>
      Effect.gen(function* () {
        if (message.author.kind !== 'human') return message
        const kernel = yield* Kernel
        const { title } = yield* kernel.invoke(threadsGet, { thread: message.thread }).pipe(reader)
        const named = ThreadTitles.fromParts(message.parts)
        if (title !== untitledSideChat || named === 'untitled' || (yield* mainThreadOf(message.thread)) === undefined) return message
        yield* kernel.invoke(threadsRename, { thread: message.thread, title: named })

        return message
      }).pipe(Effect.catch(error => Effect.as(Effect.logWarning(`the side chat ${message.thread} keeps its first title`, error), message))),
  }),
]
