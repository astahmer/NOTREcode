import { CallerGrant, type Participant, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { type NotificationKind, NotificationKinds, type PublishReceipt } from '@notrecode/runtime-contracts/notifications'
import { Effect, Schema } from 'effect'

/** The producer identity a returned distill note is published under; the center accepts the kind from this owner only. */
const memoryProducer: Participant = { id: 'memory', kind: 'service' }

/** Notes a distill pass moved into the repository whose move was abandoned or whose lease passed, back to active. */
const notesReturnedKind = NotificationKinds.define({
  id: 'memory.notesReturned',
  title: 'Memory notes returned to active',
  look: { icon: 'book', label: 'Memory' },
  version: 1,
  producer: 'memory',
  severity: 'info',
  payload: Schema.Struct({
    notes: Schema.Array(Schema.String.check(Schema.isMaxLength(200))).check(Schema.isMaxLength(50)),
  }),
})

/** The kind the center accepts from this producer, registered by whoever composes it with the center. */
export const memoryNotificationKinds: ReadonlyArray<{
  readonly kind: NotificationKind<unknown>
  readonly owner: { readonly id: string; readonly kind: Participant['kind']; readonly installation: string | null }
}> = [{ kind: notesReturnedKind, owner: { ...memoryProducer, installation: null } }]

/** One notice per reconcile that returned notes, naming the ids only: the history row speaks for each note. */
export const publishReturnedNotes = Effect.fn('memory returned notes publish')(function* (input: {
  readonly noteIds: ReadonlyArray<string>
  readonly kernel: KernelShape
  readonly at: number
}): Effect.fn.Return<PublishReceipt, never, never> {
  const ids = input.noteIds.slice(0, 50).map(id => id.slice(0, 200))
  const dedupeKey = `memory.notesReturned:${input.at}`.slice(0, 400)
  const body =
    ids.length === 1
      ? `n:${ids[0]} returned to active: its distill change was abandoned or its lease passed. It is searchable and can be distilled again.`
      : `${ids.length} notes returned to active: their distill changes were abandoned or their leases passed. They are searchable and can be distilled again.`
  return yield* NotificationKinds.publish({
    kind: notesReturnedKind,
    payload: { notes: ids },
    audience: { _tag: 'Owner' },
    eventId: dedupeKey.slice(0, 200),
    dedupeKey,
    subject: { kind: 'memory', id: ids[0] ?? 'notes', label: 'Memory notes returned to active' },
    title: 'Memory notes returned to active',
    body: body.slice(0, 2_000),
    occurredAt: input.at,
  }).pipe(
    withInvocation({
      participant: memoryProducer,
      scope: {},
      correlationId: `memory-reconcile:${input.at}`.slice(0, 200),
    }),
    Effect.provideService(Kernel, input.kernel),
    Effect.provideService(CallerGrant, undefined),
  )
})
