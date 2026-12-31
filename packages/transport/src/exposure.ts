import type { WireError } from '@notrecode/kernel/errors'
import { notExposed } from '@notrecode/kernel/not-exposed'
import { type Participant } from '@notrecode/kernel/invocation'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { type AnyOperation } from '@notrecode/kernel/operation'
import { Effect } from 'effect'

/**
 * Which operations a server serves. `invokeEncoded` reaches every registered operation, so each server names its own
 * set: a list of operation ids, or a predicate over the operation and the authenticated participant. Nothing else is
 * reachable.
 */
export type Exposure = ReadonlyArray<string> | ((operation: AnyOperation, participant: Participant) => boolean)

/** Whether a credential's ceiling allows this operation. A credential without one is restricted only by the exposure. */
const withinCeiling = (options: { readonly ceiling: ReadonlySet<string> | undefined; readonly operationId: string }): boolean =>
  options.ceiling === undefined || options.ceiling.has(options.operationId)

/**
 * Who may call an operation, besides the exposure and the ceiling: an owner-only one answers the owner alone. The
 * Welcome's contract list reads it too, so it never offers what the credential may not call.
 */
export const reachableBy = (operation: AnyOperation, owner: boolean): boolean => owner || operation.ownerOnly !== true

/**
 * Checked on every call against the current generation, so a predicate sees operations added by a reload. `owner`: the
 * installation owner's own credential, the only one an owner-only operation answers (`OperationDef.ownerOnly`).
 */
export const ensureExposed = (options: {
  readonly kernel: KernelShape
  readonly exposure: Exposure
  readonly operationId: string
  readonly participant: Participant
  /**
   * The credential's own ceiling (`Authenticated.ceiling`): the most it may call whatever the exposure serves. An
   * operation outside it is refused as not exposed, in the same words, so the caller learns nothing it did not know.
   */
  readonly ceiling?: ReadonlySet<string> | undefined
  readonly owner?: boolean | undefined
}): Effect.Effect<void, WireError> => {
  const exposure = options.exposure
  const owner = options.owner === true
  // The owner may list every operation anyway (`ops.list`), so hiding a missing one only misleads: an operation a reload
  // removed answers as unknown, with the registry's did-you-mean, instead of "add it to server.expose".
  if (owner)
    return options.kernel
      .operation(options.operationId)
      .pipe(
        Effect.flatMap(operation =>
          withinCeiling({ ceiling: options.ceiling, operationId: options.operationId }) &&
          (typeof exposure === 'function' ? exposure(operation, options.participant) : exposure.includes(options.operationId))
            ? Effect.void
            : Effect.fail(notExposed(options.operationId)),
        ),
      )
  if (!withinCeiling({ ceiling: options.ceiling, operationId: options.operationId })) return Effect.fail(notExposed(options.operationId))
  if (typeof exposure !== 'function' && !exposure.includes(options.operationId)) return Effect.fail(notExposed(options.operationId))
  // An unknown operation is reported like an unexposed one, so a caller cannot probe which operations exist.
  return options.kernel.operation(options.operationId).pipe(
    Effect.catchTag('ResolutionError', () => Effect.fail(notExposed(options.operationId))),
    Effect.flatMap(operation =>
      reachableBy(operation, owner) && (typeof exposure !== 'function' || exposure(operation, options.participant))
        ? Effect.void
        : Effect.fail(notExposed(options.operationId)),
    ),
  )
}
