import { Context, Effect } from 'effect'
import {
  type Message,
  type Thread,
  type ThreadDiff,
  ThreadHasNoParent,
  ThreadNotFound,
  ThreadLinkCycle,
  type ThreadParent,
  type ThreadRelation,
  type ThreadTree,
  type ThreadTreeNode,
  type ThreadsStorageFailure,
} from './contracts.ts'
import type { LinkedThread, ThreadsStore } from './store.ts'

/** A chain longer than this is a cycle written by hand or a bug; the walk stops instead of looping. */
const maxDepth = 1_000
const defaultTreeLimit = 200
const defaultDiffLimit = 50

/** What a lineage read may see: the permission is an effect on an exact local thread id, injected in process. */
export interface LineageVisibilityShape {
  readonly visible: (threadId: string) => Effect.Effect<boolean>
}

/**
 * The mark a host installs around a lineage read. Absent for a local caller, where every thread is readable, and never
 * read from an operation's input: a remote caller cannot pass `{ denied: [...] }` as JSON.
 */
export const LineageVisibility = Context.Reference<LineageVisibilityShape>('notrecode/threads/LineageVisibility', {
  defaultValue: () => ({ visible: () => Effect.succeed(true) }),
})

/** A denied thread reads exactly like an unknown one: no hint that it exists, or that it was refused. */
const notReadable = (threadId: string) =>
  new ThreadNotFound({
    thread: threadId,
    hint: 'no thread you can read has this id; `notre threads list` prints the threads you can read',
  })

/** A thread's `forkedFrom`/`importedFrom` names another thread; one this caller cannot read is dropped rather than named. */
const scopedThread = Effect.fnUntraced(function* (thread: Thread, visibility: LineageVisibilityShape) {
  const [forked, imported] = [thread.forkedFrom, thread.importedFrom]
  const forkVisible = forked === null ? true : yield* visibility.visible(forked.threadId)
  const importVisible = imported === null ? true : yield* visibility.visible(imported.threadId)

  if (forkVisible && importVisible) return thread
  return {
    ...thread,
    forkedFrom: forkVisible ? thread.forkedFrom : null,
    importedFrom: importVisible ? thread.importedFrom : null,
  }
})

/**
 * The parent edge `threads.tree` draws for a thread: a recorded link wins (delegation, handoff), then the import source
 * when it exists here, then the fork source when it exists here. An import keeps its source's `forkedFrom`, so the
 * import source must come first or a copy would hang under its source's parent. Untraced, like `scopedThread`: the
 * tree runs both once per node, and a span each filled the whole trace store within seconds.
 */
const parentWithin = Effect.fnUntraced(function* (store: ThreadsStore, linked: LinkedThread, visibility: LineageVisibilityShape) {
  // A parent this caller cannot read ends the chain: the walk stops before crossing a denied node or edge.
  const readable = (threadId: string) =>
    Effect.flatMap(visibility.visible(threadId), visible =>
      visible ? Effect.map(store.linkedThread(threadId), found => found !== undefined) : Effect.succeed(false),
    )
  if (linked.link !== null)
    return (yield* visibility.visible(linked.link.parentId))
      ? ({ threadId: linked.link.parentId, kind: linked.link.kind, seq: linked.link.seq } satisfies ThreadParent)
      : null
  const imported = linked.thread.importedFrom
  if (imported !== null && (yield* readable(imported.threadId))) return { threadId: imported.threadId, kind: 'import', seq: null } satisfies ThreadParent
  const forked = linked.thread.forkedFrom
  if (forked !== null && (yield* readable(forked.threadId))) return { threadId: forked.threadId, kind: 'fork', seq: forked.seq } satisfies ThreadParent

  return null
})

const parentOf = Effect.fn('parent of')(function* (store: ThreadsStore, linked: LinkedThread) {
  const visibility = yield* LineageVisibility
  return yield* parentWithin(store, linked, visibility)
})

/** The thread and its ancestors, nearest first, ending at the root. */
const ancestryWithin = Effect.fn('threads lineage ancestry within')(function* (store: ThreadsStore, threadId: string, visibility: LineageVisibilityShape) {
  const first = yield* store.linkedThread(threadId)
  if (first === undefined) return yield* store.getThread(threadId).pipe(Effect.as([]))
  if (!(yield* visibility.visible(threadId))) return yield* notReadable(threadId)
  const chain: Array<{ readonly linked: LinkedThread; readonly parent: ThreadParent | null }> = []
  const seen = new Set<string>()
  let current: LinkedThread | undefined = first
  while (current !== undefined && !seen.has(current.thread.id) && chain.length < maxDepth) {
    seen.add(current.thread.id)
    const parent: ThreadParent | null = yield* parentWithin(store, current, visibility)
    chain.push({ linked: current, parent })
    current = parent === null ? undefined : yield* store.linkedThread(parent.threadId)
  }

  return chain
})

const tree = Effect.fn('threads tree')(function* (store: ThreadsStore, input: { readonly threadId: string; readonly limit?: number | undefined }) {
  const visibility = yield* LineageVisibility
  const limit = input.limit ?? defaultTreeLimit
  const chain = yield* ancestryWithin(store, input.threadId, visibility)
  const root = chain.at(-1)
  if (root === undefined) return yield* store.getThread(input.threadId).pipe(Effect.andThen(Effect.die('ancestry of an existing thread is empty')))
  const nodes: Array<Omit<ThreadTreeNode, 'messages' | 'lastSeq'>> = []
  const seen = new Set<string>()
  let truncated = false
  const asked = new Set(chain.map(link => link.linked.thread.id))
  // Room held back for the asked chain not reached yet: an older sibling's subtree must not spend it.
  let askedAhead = asked.size
  // Depth-first, pre-order, siblings oldest first: a node always follows its parent. Children that do not fit leave the
  // oldest out, never the newest (the ones still working) nor the thread the tree was asked from.
  const visit = (linked: LinkedThread, parent: ThreadParent | null, depth: number): Effect.Effect<void, ThreadsStorageFailure> =>
    Effect.gen(function* () {
      if (seen.has(linked.thread.id)) return
      const isAsked = asked.has(linked.thread.id)
      if (nodes.length >= limit - (isAsked ? 0 : askedAhead)) {
        truncated = true
        return
      }
      seen.add(linked.thread.id)
      if (isAsked) askedAhead -= 1
      nodes.push({ thread: yield* scopedThread(linked.thread, visibility), parent, depth })
      if (depth >= maxDepth) return
      const candidates = yield* store.childCandidates(linked.thread.id)
      const childGroups = yield* Effect.forEach(candidates, candidate =>
        Effect.gen(function* () {
          // Denied children are filtered before anything they hold is read: they never count toward `limit`.
          if (!(yield* visibility.visible(candidate.thread.id))) return []
          const edge = yield* parentWithin(store, candidate, visibility)

          return edge?.threadId === linked.thread.id ? [{ candidate, edge }] : []
        }),
      )
      const children = childGroups.flat()
      const room = limit - nodes.length
      const newest = Math.max(0, room - children.filter(child => asked.has(child.candidate.thread.id)).length)
      if (children.length > room) truncated = true
      for (const [index, child] of children.entries())
        if (children.length <= room || asked.has(child.candidate.thread.id) || index >= children.length - newest)
          yield* visit(child.candidate, child.edge, depth + 1)
    })
  yield* visit(root.linked, null, 0)
  const counts = yield* store.messageCounts(nodes.map(node => node.thread.id))

  const result: ThreadTree = {
    rootId: root.linked.thread.id,
    focusId: input.threadId,
    nodes: nodes.map(node => ({ ...node, messages: counts.get(node.thread.id)?.messages ?? 0, lastSeq: counts.get(node.thread.id)?.lastSeq ?? 0 })),
    truncated,
  }
  return result
})

/** Same author and same parts: a fork copies both, so the copied prefix compares equal even though ids differ. */
const sameMessage = (left: Message, right: Message) => left.author.id === right.author.id && JSON.stringify(left.parts) === JSON.stringify(right.parts)

const samePrefix = (left: ReadonlyArray<Message>, right: ReadonlyArray<Message>) => {
  let index = 0
  while (index < left.length && index < right.length) {
    const a = left[index]
    const b = right[index]
    if (a === undefined || b === undefined || !sameMessage(a, b)) break
    index += 1
  }
  return index
}

/** Messages compared at once: two threads that share a long past are walked together, never held whole. */
const comparedPage = 500

/** How many messages two threads share from their start, and the seq each side's own messages come after. */
const commonPast = Effect.fn('threads common past')(function* (store: ThreadsStore, left: string, right: string) {
  let common = 0
  let leftSeq = 0
  let rightSeq = 0
  while (true) {
    const page = (thread: string, after: number) => store.listMessages({ thread, cursor: after, order: 'asc', limit: comparedPage })
    const [a, b] = yield* Effect.all([page(left, leftSeq), page(right, rightSeq)])
    const same = samePrefix(a, b)
    common += same
    leftSeq = a[same - 1]?.seq ?? leftSeq
    rightSeq = b[same - 1]?.seq ?? rightSeq
    if (same < comparedPage) return { common, leftSeq, rightSeq }
  }
})

const relationOf = (left: ReadonlyArray<string>, right: ReadonlyArray<string>): ThreadRelation => {
  const [leftId] = left
  const [rightId] = right
  if (leftId === rightId) return 'same'
  if (rightId !== undefined && left.includes(rightId)) return 'ancestor'
  if (leftId !== undefined && right.includes(leftId)) return 'descendant'
  return left.at(-1) === right.at(-1) ? 'related' : 'unrelated'
}

const diff = Effect.fn('threads diff')(function* (
  store: ThreadsStore,
  input: { readonly threadId: string; readonly otherThreadId?: string | undefined; readonly limit?: number | undefined },
) {
  const visibility = yield* LineageVisibility
  const limit = input.limit ?? defaultDiffLimit
  const leftChain = yield* ancestryWithin(store, input.threadId, visibility)
  const otherId = input.otherThreadId ?? leftChain[0]?.parent?.threadId
  if (otherId === undefined)
    return yield* new ThreadHasNoParent({
      thread: input.threadId,
      hint: 'this thread is a root: pass otherThreadId, or pick a branch from `threads.tree`',
    })
  // The other side is authorized before its history is loaded: a denied thread never gets that far.
  if (input.otherThreadId !== undefined && !(yield* visibility.visible(otherId))) return yield* notReadable(otherId)
  const rightChain = yield* ancestryWithin(store, otherId, visibility)
  const [leftThread, rightThread] = [leftChain[0]?.linked.thread, rightChain[0]?.linked.thread]
  if (leftThread === undefined || rightThread === undefined) return yield* Effect.die('ancestry of an existing thread is empty')
  const { common, leftSeq, rightSeq } = yield* commonPast(store, leftThread.id, rightThread.id)
  const counts = yield* store.messageCounts([leftThread.id, rightThread.id])
  const side = (thread: typeof leftThread, after: number) =>
    Effect.map(store.listMessages({ thread: thread.id, cursor: after, order: 'asc', limit }), messages => ({
      messages,
      after: (counts.get(thread.id)?.messages ?? 0) - common,
    }))
  const [left, right] = yield* Effect.all([side(leftThread, leftSeq), side(rightThread, rightSeq)])
  const [leftScoped, rightScoped] = yield* Effect.all([scopedThread(leftThread, visibility), scopedThread(rightThread, visibility)])

  const result: ThreadDiff = {
    left: { thread: leftScoped, ...left },
    right: { thread: rightScoped, ...right },
    relation: relationOf(
      leftChain.map(entry => entry.linked.thread.id),
      rightChain.map(entry => entry.linked.thread.id),
    ),
    common,
    commonSeq: leftSeq,
  }
  return result
})

/** Linking `thread` under `parent` must not make it its own ancestor. */
const refuseCycle = Effect.fn('refuse cycle')(function* (store: ThreadsStore, input: { readonly thread: string; readonly parent: string }) {
  const visibility = yield* LineageVisibility
  const chain = yield* ancestryWithin(store, input.parent, visibility)
  if (chain.some(entry => entry.linked.thread.id === input.thread))
    return yield* new ThreadLinkCycle({
      thread: input.thread,
      parent: input.parent,
      hint: 'a thread cannot hang under itself or its own descendant; link it to a thread outside its subtree',
    })
})

/** Lineage reads over the store: the tree a thread belongs to, and the diff of two branches after their fork point. */
export class ThreadLineage {
  static readonly parentOf = parentOf
  static readonly tree = tree
  static readonly diff = diff
  static readonly refuseCycle = refuseCycle
}
