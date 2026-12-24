import { Kernel } from '@notrecode/kernel/kernel-service'
import { MessagePages } from './message-pages.ts'
import { Effect } from 'effect'
import { messagesList, type ThreadModel } from './contracts.ts'
import { LineageVisibility, ThreadLineage } from './lineage.ts'
import { ModelChanges, modelChangePartKind, type ModelRef, type RecordedModelChange } from './model-changes.ts'
import type { ThreadsStore } from './store.ts'

/** A model history is a bounded read: at most this many model changes. */
const changes = 10_000

/**
 * Reads through the kernel, not the store: a shared thread's resource id is answered by the installation hosting it
 * (federation's `messages.list`), so a remote thread reports the model it runs on there.
 */
const messagesOf = Effect.fn('messages of')(function* (thread: string) {
  const kernel = yield* Kernel
  const { messages } = yield* MessagePages.upTo(input => kernel.invoke(messagesList, input), {
    query: { thread, extension: modelChangePartKind },
    atMost: changes,
  })

  return messages
})

/**
 * The parent edge, when the thread has one this installation records; a remote thread has none here. One step up, not
 * the whole tree: a coordinator with hundreds of children made every child's report walk all its siblings.
 */
const parentOf = Effect.fn('parent of')(function* (store: ThreadsStore, thread: string) {
  const visibility = yield* LineageVisibility
  const linked = yield* store.linkedThread(thread).pipe(Effect.orElseSucceed(() => undefined))
  if (linked === undefined || !(yield* visibility.visible(thread))) return null

  return yield* ThreadLineage.parentOf(store, linked).pipe(Effect.orElseSucceed(() => null))
})

/** What the parent ran on when the child's first change was recorded. */
const modelAt = (changes: ReadonlyArray<RecordedModelChange>, at: number): ModelRef | null =>
  changes.filter(change => change.at <= at).at(-1)?.to ?? changes.at(0)?.to ?? null

const report = Effect.fn('threads report')(function* (store: ThreadsStore, input: { readonly thread: string }) {
  const changes = ModelChanges.changesOf(yield* messagesOf(input.thread))
  const current = changes.at(-1)?.to ?? null
  const edge = yield* parentOf(store, input.thread)
  const first = changes.at(0)
  const parentModel =
    edge === null
      ? null
      : modelAt(ModelChanges.changesOf(yield* messagesOf(edge.threadId).pipe(Effect.orElseSucceed(() => []))), first?.at ?? Number.POSITIVE_INFINITY)

  const origin: ThreadModel['origin'] =
    edge === null || first === undefined || parentModel === null ? 'own' : parentModel.model === first.to.model ? 'inherited' : 'overridden'
  return {
    thread: input.thread,
    current,
    changes,
    parent: edge === null ? null : { threadId: edge.threadId, kind: edge.kind, model: parentModel },
    origin,
  } satisfies ThreadModel
})

export const ThreadModels = { report } as const
