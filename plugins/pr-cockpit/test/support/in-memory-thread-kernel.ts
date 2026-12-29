import { Effect, Option, Schema } from 'effect'
import { OperationFailed, ResolutionError } from '@notrecode/kernel/errors'
import type { WireError } from '@notrecode/kernel/errors'
import type { KernelShape } from '@notrecode/kernel/kernel-service'

export interface InMemoryThread {
  readonly id: string
  readonly title?: string
  readonly project: string | null
  readonly createdAt: number
  readonly updatedAt: number
  readonly archivedAt?: number | null
  readonly workspaceBranch?: string | null | undefined
  readonly workspaceFailure?: Schema.Json
}

export interface InMemoryThreadKernel {
  readonly kernel: Pick<KernelShape, 'invokeEncoded'>
  readonly calls: () => ReadonlyArray<{ readonly operation: string; readonly input: unknown }>
  readonly upsertThread: (thread: InMemoryThread) => void
  readonly purgeThread: (threadId: string) => void
}

const encodedThread = (thread: InMemoryThread): Schema.Json => ({
  id: thread.id,
  title: thread.title ?? `Thread ${thread.id}`,
  project: thread.project,
  createdBy: { kind: 'human', id: 'ada' },
  createdAt: thread.createdAt,
  updatedAt: thread.updatedAt,
  archivedAt: thread.archivedAt ?? null,
  forkedFrom: null,
  importedFrom: null,
})

const operationFailed = (operationId: string, error: Schema.Json): WireError => new OperationFailed({ operationId, error })

const decodeThreadInput = Schema.decodeUnknownOption(Schema.Struct({ thread: Schema.String }))
const decodeListInput = Schema.decodeUnknownOption(
  Schema.Struct({
    includeArchived: Schema.optionalKey(Schema.Boolean),
    limit: Schema.optionalKey(Schema.Int),
    cursor: Schema.optionalKey(Schema.FiniteFromString),
  }),
)

const decodeThreadId = (input: unknown): string =>
  Option.getOrElse(
    Option.map(decodeThreadInput(input), decoded => decoded.thread),
    () => '',
  )

export const makeInMemoryThreadKernel = (initial: ReadonlyArray<InMemoryThread>): InMemoryThreadKernel => {
  const threads = new Map(initial.map(thread => [thread.id, thread]))
  const calls: Array<{ readonly operation: string; readonly input: unknown }> = []

  const answerOperation = (operationId: string, input: typeof Schema.Json.Type): Effect.Effect<Schema.Json, WireError> => {
    switch (operationId) {
      case 'threads.get': {
        const thread = threads.get(decodeThreadId(input))
        return thread === undefined
          ? Effect.fail(operationFailed(operationId, { _tag: 'ThreadNotFound', thread: decodeThreadId(input), hint: 'List threads with threads.list.' }))
          : Effect.succeed(encodedThread(thread))
      }
      case 'threads.list': {
        const read: { readonly includeArchived?: boolean; readonly limit?: number; readonly cursor?: number } = Option.getOrElse(
          decodeListInput(input),
          () => ({}),
        )
        const includeArchived = read.includeArchived === true
        const limit = read.limit ?? 50
        const offset = read.cursor ?? 0
        const listed = [...threads.values()]
          .filter(thread => includeArchived || (thread.archivedAt ?? null) === null)
          .toSorted((left, right) => right.updatedAt - left.updatedAt)
        const page = listed.slice(offset, offset + limit)
        return Effect.succeed({ threads: page.map(encodedThread), next: offset + limit < listed.length ? String(offset + limit) : null, empty: [] })
      }
      case 'workspaces.changes': {
        const thread = threads.get(decodeThreadId(input))
        if (thread?.workspaceFailure !== undefined) {
          return Effect.fail(operationFailed(operationId, thread.workspaceFailure))
        }
        return thread === undefined || thread.workspaceBranch === undefined
          ? Effect.fail(operationFailed(operationId, { _tag: 'WorkspaceNotFound', thread: decodeThreadId(input), hint: 'Start a workspace.' }))
          : Effect.succeed({ workspace: `ws-${thread.id}`, base: 'main', branch: thread.workspaceBranch, ahead: 1, files: 2, conflicted: false })
      }
      default:
        return Effect.fail(
          new ResolutionError({ operationId, kind: 'UnknownOperation', involved: [], message: `In-memory thread kernel serves no ${operationId}` }),
        )
    }
  }

  return {
    kernel: {
      invokeEncoded: (operationId, input) =>
        Effect.suspend(() => {
          calls.push({ operation: operationId, input })
          return answerOperation(operationId, Schema.decodeUnknownSync(Schema.Json)(input))
        }),
    },
    calls: () => [...calls],
    upsertThread: thread => {
      threads.set(thread.id, thread)
    },
    purgeThread: threadId => {
      threads.delete(threadId)
    },
  }
}
