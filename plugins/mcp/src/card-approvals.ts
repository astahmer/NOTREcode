import type { ApprovalGrant } from '@notrecode/kernel/approval'
import type { ProposedChange } from '@notrecode/kernel/errors'
import { processState } from '@notrecode/kernel/process-state'
import { Deferred, Effect, type Schema } from 'effect'

/** A call over MCP that waits for a person, as the server keeps it: what the card shows and what the approval covers. */
export interface ParkedCall {
  readonly operationId: string
  /** The decoded input, as the operation receives it: what the grant is minted for. */
  readonly input: unknown
  /** The input as the caller sent it: what the card shows. */
  readonly shown: Schema.Json
  /** Why the call needs a person, in the guard's words. */
  readonly reason: string
  /** What a yes would change, when the guard described it: the card shows it and the grant covers nothing else. */
  readonly change?: ProposedChange | undefined
}

/** One turn that can put a call on its thread's card, for as long as it runs. */
interface ListeningTurn {
  readonly ended: Deferred.Deferred<void>
  readonly calls: Map<string, { readonly call: ParkedCall; grant?: ApprovalGrant }>
}

const listening = processState({ key: '@notrecode/mcp/card-approvals#listening', make: () => new Map<string, ReadonlyArray<ListeningTurn>>() })

const turnsOf = (threadId: string) => listening.get(threadId) ?? []

const entryOf = (at: { readonly threadId: string; readonly id: string }) => turnsOf(at.threadId).flatMap(turn => turn.calls.get(at.id) ?? [])[0]

/**
 * Where a call over MCP that needs a person meets the turn that made it. The server parks the call here and sends the
 * turn's program only the call's id; the turn finds the call by that id, asks on the thread's own approval card and leaves
 * the grant a person's yes minted. What the program answers is never read. The grant covers this call with this input, is
 * taken once, and goes with the turn.
 *
 * Not an operation: an operation could be called by the program that waits for the approval. A grant written here by
 * anyone else buys nothing, because the kernel admits only the grants its own issuer minted.
 */
export class CardApprovals {
  /** Says that a turn of this thread asks on its card, until the scope closes. */
  static readonly listen = (threadId: string) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const turn: ListeningTurn = { ended: Deferred.makeUnsafe<void>(), calls: new Map() }
        listening.set(threadId, [...turnsOf(threadId), turn])

        return turn
      }),
      turn =>
        Effect.suspend(() => {
          const left = turnsOf(threadId).filter(each => each !== turn)
          if (left.length === 0) listening.delete(threadId)
          else listening.set(threadId, left)
          turn.calls.clear()

          return Deferred.succeed(turn.ended, undefined)
        }),
    ).pipe(Effect.asVoid)

  /**
   * Parks `call` while `ask` tells the turn's program about it, and answers the grant a person's yes left, or none: no turn
   * of the thread listens, the person refused, nobody was asked, or the turn ended first.
   */
  static readonly approve = Effect.fn('mcp card approval')(function* (options: {
    readonly threadId: string | undefined
    readonly call: Effect.Effect<ParkedCall>
    readonly ask: (id: string) => Effect.Effect<unknown>
  }) {
    const turn = options.threadId === undefined ? undefined : turnsOf(options.threadId).at(-1)
    if (turn === undefined) return undefined
    const id: string = globalThis.crypto.randomUUID()
    turn.calls.set(id, { call: yield* options.call })

    return yield* Effect.raceFirst(options.ask(id), Deferred.await(turn.ended)).pipe(
      Effect.map(() => turn.calls.get(id)?.grant),
      Effect.ensuring(Effect.sync(() => turn.calls.delete(id))),
    )
  })

  /** The call waiting under `id` in this thread, for the turn that asks about it. */
  static readonly find = (at: { readonly threadId: string; readonly id: string }): ParkedCall | undefined => entryOf(at)?.call

  /** Leaves the grant a person's yes minted; the server takes it when the turn's program answers. */
  static readonly settle = (at: { readonly threadId: string; readonly id: string; readonly grant: ApprovalGrant }) =>
    Effect.sync(() => {
      const entry = entryOf(at)
      if (entry !== undefined) entry.grant = at.grant
    })
}
