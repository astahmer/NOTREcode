import type { OperationDef } from '@notrecode/kernel/operation'
import { Effect } from 'effect'
import type { DeviceCockpitOperationError } from '../domain/device-errors.ts'
import { decodePageInput } from './page-handler.ts'
import type { UnaryPageHandlerEntry } from './page-handler.ts'

type UnaryOperation<I, O> = OperationDef<I, O, DeviceCockpitOperationError, 'query' | 'mutation'>

export const agentEntry = <I, O, A, R = never>(
  operation: UnaryOperation<I, O>,
  admit: Effect.Effect<A, DeviceCockpitOperationError, R>,
  run: (admitted: A, input: I) => Effect.Effect<O, DeviceCockpitOperationError, R>,
): UnaryPageHandlerEntry<R> => ({
  kind: 'unary',
  operation,
  invoke: input => Effect.flatMap(admit, admitted => Effect.flatMap(decodePageInput(operation, input), decoded => run(admitted, decoded))),
})
