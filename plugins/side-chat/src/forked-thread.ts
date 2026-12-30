import { instructionsResolve } from '@notrecode/instructions/contracts'
import { contribute } from '@notrecode/kernel/contribution'
import { ContentHash } from '@notrecode/kernel/hash'
import { CallerGrant, CallerSession, CurrentInvocation, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { OnlyReads } from '@notrecode/runtime-contracts/only-reads'
import { lockedThreads, threadsAncestry } from '@notrecode/threads/ancestry'
import {
  messagesList,
  messagesSend,
  type Thread,
  threadsArchive,
  threadsGet,
  threadsList,
  threadsRename,
  threadsUnarchive,
  threadsUnlistedKinds,
  ThreadTitles,
} from '@notrecode/threads/contracts'
import { workspaceRoot } from '@notrecode/tools-core/contracts'
import { Effect } from 'effect'
import { SideChatText } from './context.ts'
import { sideChatLinkKind, untitledSideChat } from './contracts.ts'

/**
 * These reads decide where a thread works and what it is told, whoever asks, so no caller's view narrows them: they are the
 * server's own, without the credential the caller came in with.
 */
const reader = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  effect.pipe(
    withInvocation({ participant: { id: 'side-chat', kind: 'service' }, scope: {}, correlationId: 'side-chat' }),
    Effect.provideService(CallerGrant, undefined),
    Effect.provideService(CallerSession, undefined),
  )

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
  // Settings nobody can read refuse a change, so the agent is told the same.
  const onlyReads = (yield* OnlyReads.stateOf(thread, lockedThreads)) !== 'free'
  const texts = [
    { path: 'notrecode:side-chat', content: SideChatText.rules({ mainThread, through, onlyReads }) },
    ...(question === undefined
      ? []
      : [{ path: 'notrecode:side-chat/question', content: SideChatText.reminder({ mainThread, through, question: question.seq - through, onlyReads }) }]),
  ]

  return texts.map(text => ({
    ...text,
    scope: 'global' as const,
    reason: { _tag: 'Contributed' as const, plugin: 'side-chat' },
    hash: ContentHash.short(text.content),
  }))
})

/** Every side chat of a thread on this installation, whoever opened it; `archived` adds the ones put away. */
const sideChatsOf = Effect.fn('side-chat all.of.thread')(function* (input: { readonly thread: string; readonly archived: boolean }) {
  const kernel = yield* Kernel
  const page = (cursor?: string) =>
    kernel.invoke(threadsList, {
      parent: input.thread,
      linkKind: sideChatLinkKind,
      includeArchived: input.archived,
      localOnly: true,
      limit: 200,
      ...(cursor === undefined ? {} : { cursor }),
    })
  const found: Array<Thread> = []
  let next: string | null | undefined = undefined
  do {
    const read: typeof threadsList.output.Type = yield* page(next)
    found.push(...read.threads)
    next = read.next
  } while (next !== null)

  return found
}, reader)

/** The side chats archived when the thread was: one a person had put away before stays away. */
const archivedWith = Effect.fn('side-chat archived.with')(function* (thread: string) {
  const away = (yield* sideChatsOf({ thread, archived: true })).filter(side => side.archivedAt !== null)
  if (away.length === 0) return []
  const { archivedAt } = yield* Effect.flatMap(Kernel, kernel => kernel.invoke(threadsGet, { thread }))

  return archivedAt === null ? [] : away.filter(side => side.archivedAt !== null && side.archivedAt >= archivedAt)
}, reader)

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
            Effect.catch(error => Effect.as(Effect.logWarning(`the side chat ${thread} starts without its rules`, error), [])),
          )

          return documents.length === 0 ? output : { ...output, documents: [...output.documents, ...documents] }
        }),
    }),
  ),
  // Archived with its thread, and back with it. The thread's own step is done or not before this, and never fails on it.
  contribute(threadsArchive).finalize({
    name: 'side-chat-archive',
    map: thread =>
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const open = yield* sideChatsOf({ thread: thread.id, archived: false })
        yield* Effect.forEach(open, side => kernel.invoke(threadsArchive, { thread: side.id }).pipe(reader), { discard: true })

        return thread
      }).pipe(
        Effect.uninterruptible,
        Effect.catch(error => Effect.as(Effect.logWarning(`a side chat of ${thread.id} stays open after its thread was archived`, error), thread)),
      ),
  }),
  contribute(threadsUnarchive).around({
    name: 'side-chat-unarchive',
    wrap: next => input =>
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const failed = (error: unknown) => Effect.logWarning(`a side chat of ${input.thread} stays archived after its thread came back`, error)
        const away = yield* archivedWith(input.thread).pipe(Effect.catch(error => Effect.as(failed(error), [])))
        const thread = yield* next(input)
        yield* Effect.forEach(away, side => kernel.invoke(threadsUnarchive, { thread: side.id }).pipe(reader), { discard: true }).pipe(Effect.catch(failed))

        return thread
      }),
  }),
  // Named by its first question, like any new thread: `threads.fork` cannot know it yet.
  contribute(messagesSend).finalize({
    name: 'side-chat-title',
    map: message =>
      Effect.gen(function* () {
        // A side chat is a fork made here; a thread another installation hosts (notre://) never is, and its host refuses the read.
        if (message.author.kind !== 'human' || message.thread.startsWith('notre://')) return message
        const kernel = yield* Kernel
        const { title } = yield* kernel.invoke(threadsGet, { thread: message.thread }).pipe(reader)
        const named = ThreadTitles.fromParts(message.parts)
        if (title !== untitledSideChat || named === 'untitled' || (yield* mainThreadOf(message.thread)) === undefined) return message
        yield* kernel.invoke(threadsRename, { thread: message.thread, title: named })

        return message
      }).pipe(Effect.catch(error => Effect.as(Effect.logWarning(`the side chat ${message.thread} keeps its first title`, error), message))),
  }),
]
