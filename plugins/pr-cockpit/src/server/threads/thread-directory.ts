import { Context, Effect, Option, Schema } from 'effect'
import type { WireError } from '@notrecode/kernel/errors'
import type { KernelShape } from '@notrecode/kernel/kernel-service'
import { ThreadId } from '../../domain/thread-pull-request-link.ts'
import { describeWireError } from '../kernel/describe-wire-error.ts'

export interface ThreadSummary {
  readonly id: ThreadId
  readonly title: string
  readonly project: string | null
  readonly createdAtMillis: number
  readonly updatedAtMillis: number
  readonly archived: boolean
}

export class LinkedThreadNotFound extends Schema.TaggedError<LinkedThreadNotFound, { readonly brand: unique symbol }>()('LinkedThreadNotFound', {
  threadId: ThreadId,
  message: Schema.String,
  hint: Schema.String.pipe(Schema.withConstructorDefault(Effect.succeed('List threads with `notre threads list` and pass one of their ids.'))),
}) {}

export class ThreadsUnavailable extends Schema.TaggedError<ThreadsUnavailable, { readonly brand: unique symbol }>()('ThreadsUnavailable', {
  message: Schema.String,
  hint: Schema.String.pipe(
    Schema.withConstructorDefault(Effect.succeed('Check that NOTREcode is running and the threads plugin is enabled (`notre status`), then retry.')),
  ),
}) {}

export interface ThreadDirectoryShape {
  readonly getThread: (threadId: ThreadId) => Effect.Effect<ThreadSummary, LinkedThreadNotFound | ThreadsUnavailable>
  readonly listUnarchivedThreads: Effect.Effect<ReadonlyArray<ThreadSummary>, ThreadsUnavailable>
  readonly workspaceBranch: (threadId: ThreadId) => Effect.Effect<Option.Option<string>, ThreadsUnavailable>
}

export class ThreadDirectory extends Context.Service<ThreadDirectory, ThreadDirectoryShape>()('pr-cockpit/server/threads/ThreadDirectory') {}

const ThreadAnswer = Schema.Struct({
  id: ThreadId,
  title: Schema.String,
  project: Schema.NullOr(Schema.String),
  createdAt: Schema.Int,
  updatedAt: Schema.Int,
  archivedAt: Schema.NullOr(Schema.Int),
})
const ThreadsPageAnswer = Schema.Struct({ threads: Schema.Array(ThreadAnswer), next: Schema.NullOr(Schema.String) })
const WorkspaceChangesAnswer = Schema.Struct({ branch: Schema.NullOr(Schema.String) })
const OperationErrorTag = Schema.Struct({ _tag: Schema.String })

const decodeThread = Schema.decodeUnknownEffect(ThreadAnswer)
const decodeThreadsPage = Schema.decodeUnknownEffect(ThreadsPageAnswer)
const decodeWorkspaceChanges = Schema.decodeUnknownEffect(WorkspaceChangesAnswer)
const decodeOperationErrorTag = Schema.decodeUnknownOption(OperationErrorTag)

/** `threads.list`'s own maximum page size. */
const THREADS_PAGE_SIZE = 200
const THREADS_PAGE_LIMIT = 5

const summaryOf = (thread: typeof ThreadAnswer.Type): ThreadSummary => ({
  id: thread.id,
  title: thread.title,
  project: thread.project,
  createdAtMillis: thread.createdAt,
  updatedAtMillis: thread.updatedAt,
  archived: thread.archivedAt !== null,
})

const failedWith = (error: WireError, tag: string): boolean =>
  error._tag === 'OperationFailed' && Option.exists(decodeOperationErrorTag(error.error), operationError => operationError._tag === tag)

const unavailable = (what: string) => (error: WireError | Schema.SchemaError) =>
  new ThreadsUnavailable({
    message: `NOTREcode ${what} unreadable: ${error._tag === 'SchemaError' ? `unexpected answer: ${error.message}` : describeWireError(error)}`,
  })

export const makeKernelThreadDirectory = (kernel: Pick<KernelShape, 'invokeEncoded'>): ThreadDirectoryShape => {
  const getThread = (threadId: ThreadId) =>
    kernel.invokeEncoded('threads.get', { thread: threadId }).pipe(
      Effect.catchIf(
        error => failedWith(error, 'ThreadNotFound'),
        () => Effect.fail(new LinkedThreadNotFound({ threadId, message: `NOTREcode has no thread ${threadId}` })),
      ),
      Effect.flatMap(decodeThread),
      Effect.map(summaryOf),
      Effect.mapError(error => (error._tag === 'LinkedThreadNotFound' ? error : unavailable('threads')(error))),
      Effect.withSpan('thread directory get thread'),
    )

  const listUnarchivedThreads = Effect.gen(function* () {
    const threads: Array<ThreadSummary> = []
    let cursor: string | null = null
    for (let page = 0; page < THREADS_PAGE_LIMIT; page += 1) {
      const answer: Schema.Json = yield* kernel.invokeEncoded('threads.list', {
        includeArchived: false,
        localOnly: true,
        limit: THREADS_PAGE_SIZE,
        ...(cursor === null ? null : { cursor }),
      })
      const read: typeof ThreadsPageAnswer.Type = yield* decodeThreadsPage(answer)
      threads.push(...read.threads.map(summaryOf))
      if (read.next === null) {
        break
      }
      cursor = read.next
    }

    return threads
  }).pipe(Effect.mapError(unavailable('threads')), Effect.withSpan('thread directory list unarchived threads'))

  const workspaceBranch = (threadId: ThreadId) =>
    kernel.invokeEncoded('workspaces.changes', { thread: threadId }).pipe(
      Effect.flatMap(decodeWorkspaceChanges),
      Effect.map(changes => Option.fromNullishOr(changes.branch)),
      Effect.catchIf(
        error => error._tag !== 'SchemaError' && failedWith(error, 'WorkspaceNotFound'),
        () => Effect.succeed(Option.none<string>()),
      ),
      Effect.mapError(unavailable('workspaces')),
      Effect.withSpan('thread directory workspace branch read'),
    )

  return ThreadDirectory.of({ getThread, listUnarchivedThreads, workspaceBranch })
}
