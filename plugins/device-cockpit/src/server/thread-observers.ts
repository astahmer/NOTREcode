import { contribute } from '@notrecode/kernel/contribution'
import { defineOperation } from '@notrecode/kernel/operation'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { Effect, Schema } from 'effect'
import type { DeviceServiceShape } from './device-service.ts'

const threadsArchiveObserved = defineOperation({
  id: 'threads.archive',
  kind: 'mutation',
  input: Schema.Struct({ thread: Schema.String }),
  output: Schema.Struct({ id: Schema.String }),
})

const threadsDeleteObserved = defineOperation({
  id: 'threads.delete',
  kind: 'mutation',
  input: Schema.Struct({ threads: Schema.Array(Schema.String), confirm: Schema.optionalKey(Schema.Boolean) }),
  output: Schema.Struct({ purged: Schema.Array(Schema.String) }),
})

const endThread = Effect.fn('thread end')(function* (deviceService: Pick<DeviceServiceShape, 'close' | 'agentCommands'>, threadId: string) {
  yield* deviceService.close({ threadId }).pipe(Effect.ignore)
  yield* deviceService.agentCommands.endForThread(threadId).pipe(Effect.ignore)
})

export const threadCleanupContributions = (deviceService: Pick<DeviceServiceShape, 'close' | 'agentCommands'>) => [
  whenLoaded(
    contribute(threadsArchiveObserved).observe({
      name: 'close-archived-thread-devices',
      tap: event => (event._tag === 'Succeeded' ? endThread(deviceService, event.output.id) : Effect.void),
    }),
  ),
  whenLoaded(
    contribute(threadsDeleteObserved).observe({
      name: 'close-purged-thread-devices',
      tap: event =>
        event._tag === 'Succeeded' ? Effect.forEach(event.output.purged, threadId => endThread(deviceService, threadId), { discard: true }) : Effect.void,
    }),
  ),
]
