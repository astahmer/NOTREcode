import { Kernel } from '@notrecode/kernel/kernel-service'
import { Effect, Option, Schema } from 'effect'

const ThreadAnswer = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  project: Schema.NullOr(Schema.String),
})

const RunsAnswer = Schema.Array(Schema.Unknown)

export interface DeviceAgentThreadInfo {
  readonly id: string
  readonly title: string
  readonly project: string | null
}

export interface DeviceAgentThreadActivity {
  readonly state: 'active' | 'idle' | 'missing' | 'unreadable'
  readonly thread: DeviceAgentThreadInfo | null
}

interface ThreadLookup {
  readonly _tag: 'Found'
  readonly thread: DeviceAgentThreadInfo
}

interface ThreadLookupMissing {
  readonly _tag: 'Missing'
}

interface ThreadLookupUnreadable {
  readonly _tag: 'Unreadable'
}

const isThreadNotFound = (error: unknown): boolean => {
  if (typeof error !== 'object' || error === null || !('error' in error)) {
    return false
  }
  const encoded = error.error
  return typeof encoded === 'object' && encoded !== null && '_tag' in encoded && encoded._tag === 'ThreadNotFound'
}

const lookupThread = Effect.fn('thread read')(function* (
  threadId: string,
): Effect.fn.Return<ThreadLookup | ThreadLookupMissing | ThreadLookupUnreadable, never, Kernel> {
  const kernel = yield* Kernel
  const answer = yield* kernel.invokeEncoded('threads.get', { thread: threadId }).pipe(
    Effect.map(value => ({ _tag: 'Answer' as const, value })),
    Effect.catch(error => Effect.succeed({ _tag: 'Failure' as const, error })),
  )
  if (answer._tag === 'Failure') {
    return isThreadNotFound(answer.error) ? { _tag: 'Missing' as const } : { _tag: 'Unreadable' as const }
  }
  const decoded = yield* Schema.decodeUnknownEffect(ThreadAnswer)(answer.value).pipe(Effect.option)

  if (Option.isNone(decoded)) {
    return { _tag: 'Unreadable' as const }
  }
  return { _tag: 'Found' as const, thread: decoded.value }
})

export const lookupDeviceAgentThread = Effect.fn('device agent thread read')(function* (
  threadId: string,
): Effect.fn.Return<DeviceAgentThreadInfo | null, never, Kernel> {
  const found = yield* lookupThread(threadId)

  return found._tag === 'Found' ? found.thread : null
})

export const readDeviceAgentThreadActivity = Effect.fn('device agent thread activity read')(function* (
  threadId: string,
): Effect.fn.Return<DeviceAgentThreadActivity, never, Kernel> {
  const found = yield* lookupThread(threadId)
  if (found._tag === 'Missing') {
    return { state: 'missing' as const, thread: null }
  }
  if (found._tag === 'Unreadable') {
    return { state: 'unreadable' as const, thread: null }
  }
  const thread = found.thread
  const kernel = yield* Kernel
  const runs = yield* kernel
    .invokeEncoded('runs.list', {
      threadId,
      states: ['queued', 'running', 'waitingApproval', 'waiting'],
      limit: 1,
    })
    .pipe(Effect.option)
  if (Option.isNone(runs)) {
    return { state: 'unreadable' as const, thread }
  }
  const decoded = yield* Schema.decodeUnknownEffect(RunsAnswer)(runs.value).pipe(Effect.option)

  if (Option.isNone(decoded)) {
    return { state: 'unreadable' as const, thread }
  }
  return { state: decoded.value.length > 0 ? ('active' as const) : ('idle' as const), thread }
})
