import { messagesList } from '@notrecode/threads/contracts'
import { KernelClient } from '@notrecode/web-plugin/client'
import { Effect, Option, Schema } from 'effect'

/** The part that stamps every message of a turn with its run (`partKinds.step`, whose module the page does not load). */
const stepKind = 'agent.step'
const ofRun = Schema.decodeUnknownOption(Schema.Struct({ runId: Schema.String }))

/** How many of the thread's last messages name the calls that still run: a call is stored as it starts, its result as it ends. */
const storedPage = 40

/** A tool call the thread stores, with the run that made it and the time of the message that holds it. */
export interface StoredCall {
  readonly runId: string
  readonly callId: string
  readonly tool: string
  readonly input: Schema.Json
  readonly at: number
}

/** A tool result the thread stores. */
interface StoredResult {
  readonly callId: string
  readonly isError: boolean
  readonly at: number
}

/** The calls and results of the thread's last messages, both oldest first, and the time of the newest message read. */
interface StoredCalls {
  readonly calls: ReadonlyArray<StoredCall>
  readonly results: ReadonlyArray<StoredResult>
  readonly newest: number
}

/**
 * The calls the thread has stored, each whole, its command included, and its results. Plain data: a page reads it for
 * the running call it draws, and a page that keeps its own run's calls filters them by run.
 */
export const readStoredCalls = (client: KernelClient['Service'], threadId: string) =>
  client.invoke(messagesList, { thread: threadId, order: 'desc', limit: storedPage, view: 'page' }).pipe(
    Effect.map(({ messages }) => {
      const ofTurn = messages.toReversed()
      const calls: Array<StoredCall> = ofTurn.flatMap(({ at, parts }) => {
        const runIds = parts.flatMap(part => (part._tag === 'Extension' && part.kind === stepKind ? [Option.getOrUndefined(ofRun(part.data))?.runId] : []))
        return runIds.flatMap(runId =>
          runId === undefined
            ? []
            : parts.flatMap(part => (part._tag === 'ToolCall' ? [{ runId, callId: part.callId, tool: part.tool, input: part.input, at }] : [])),
        )
      })
      const results: Array<StoredResult> = ofTurn.flatMap(({ at, parts }) =>
        parts.flatMap(part => (part._tag === 'ToolResult' ? [{ callId: part.callId, isError: part.isError, at }] : [])),
      )
      return { calls, results, newest: messages[0]?.at ?? 0 } satisfies StoredCalls
    }),
  )
