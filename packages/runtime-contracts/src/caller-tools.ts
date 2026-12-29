import type { WireError } from '@notrecode/kernel/errors'
import { Context, type Effect, type Schema } from 'effect'

type Json = typeof Schema.Json.Type

/**
 * The tools one caller may call, for a program running inside a call: the MCP server provides it while it runs
 * `codemode.run`, so every call of the program takes the same path as a direct MCP tool call (its grant, the exposed
 * list, the approval card, standing approvals and the only-reads refusal). Absent (the own agent loop): the program
 * runner calls the kernel directly, as before.
 */
export interface CallerToolsShape {
  /** The operation ids this caller may call: what a program can name and `search` can find. */
  readonly list: Effect.Effect<ReadonlyArray<string>>
  /** Calls one operation as this caller: the encoded result, or the wire error that answers a direct call. */
  readonly call: (operationId: string, input: Json) => Effect.Effect<Json, WireError>
}

export const CallerTools = Context.Reference<CallerToolsShape | undefined>('notrecode/CallerTools', { defaultValue: () => undefined })

/**
 * Time a call spends waiting for a person's approval, which a program's time limit does not count: the sandbox
 * provides it around the calls of a program, and the approval card wraps its wait with it.
 */
export interface ApprovalWaitShape {
  /** Runs `effect`, pausing the program's time limit until it settles. */
  readonly wait: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R>
}

export const ApprovalWait = Context.Reference<ApprovalWaitShape | undefined>('notrecode/ApprovalWait', { defaultValue: () => undefined })
