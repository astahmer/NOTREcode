import { CallerGrant, CurrentInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { type OperationDef, type UnaryKind } from '@notrecode/kernel/operation'
import { isUnaryOperation } from '@notrecode/kernel/operation-kind'
import { CurrentPin } from '@notrecode/kernel/pin'
import { type NotificationAction, type NotificationClick, type NotificationKind, NotificationActionRefused } from '@notrecode/runtime-contracts/notifications'
import { Clock, Effect, Schema } from 'effect'
import type { InboxItem, InboxItemNotFound, InboxStorageFailure } from '../contracts.ts'
import { ActionNotAllowed, NotificationActionFailed, NotificationClosed } from './actions-contracts.ts'

type Click = typeof NotificationClick.Type
type Refusal = ActionNotAllowed | NotificationClosed | NotificationActionFailed | InboxItemNotFound | InboxStorageFailure
type Notice = NonNullable<InboxItem['notification']>
type RowLookup = (now: number) => Effect.Effect<InboxItem | undefined, InboxStorageFailure, Kernel>

const allowed = (detail: string) => new ActionNotAllowed({ message: 'This notification action is not available to this caller.', hint: detail })
const refresh = 'Refresh the inbox; use an action currently offered to you, or open the source directly.'
const closed = (resolution: NotificationClosed['resolution']) =>
  new NotificationClosed({ resolution, message: `This notification is no longer actionable (${resolution}).`, hint: refresh })

const targetFailure = () =>
  new NotificationActionFailed({
    message: 'The source operation did not complete the notification action.',
    hint: 'Open the source to check its state, then retry.',
  })

const sameDescriptor = (left: NotificationAction, right: NotificationAction) =>
  left.id === right.id &&
  left.operation === right.operation &&
  left.label === right.label &&
  left.style === right.style &&
  left.confirmation?.title === right.confirmation?.title &&
  left.confirmation?.confirm === right.confirmation?.confirm &&
  left.confirmation?.cancel === right.confirmation?.cancel &&
  left.fields.length === right.fields.length &&
  left.fields.every((field, index) => field === right.fields[index])

const prototypeKeys = new Set(['__proto__', 'prototype', 'constructor'])
const readOnly = new Set([
  'id',
  'actor',
  'participant',
  'owner',
  'installation',
  'scope',
  'target',
  'operation',
  'action',
  'confirm',
  'confirmation',
  'approval',
  'url',
  'command',
])
const Scalar = Schema.Union([Schema.String.check(Schema.isMaxLength(10_000)), Schema.Number, Schema.Boolean, Schema.Null])
const isScalar = Schema.is(Scalar)

const objectEntries = (value: Schema.Json) => (typeof value === 'object' && value !== null && !Array.isArray(value) ? Object.entries(value) : undefined)

const buildInput = (input: { readonly fixed: Readonly<Record<string, Schema.Json>>; readonly descriptor: NotificationAction; readonly click: Click }) => {
  const fixed = Object.entries(input.fixed)
  if (fixed.some(([key]) => prototypeKeys.has(key) || (input.descriptor.id === 'open' && (key.toLowerCase() === 'url' || key.toLowerCase() === 'command'))))
    return undefined
  const fields = new Set(input.descriptor.fields)
  if (
    fields.size !== input.descriptor.fields.length ||
    fields.size > 20 ||
    [...fields].some(key => prototypeKeys.has(key) || readOnly.has(key.toLowerCase()) || Object.hasOwn(input.fixed, key))
  )
    return undefined
  const editable = objectEntries(input.click.fields ?? {})
  if (editable === undefined || editable.length > fields.size || editable.some(([key, value]) => !fields.has(key) || !isScalar(value))) return undefined
  return Object.fromEntries([...fixed, ...editable])
}

const runTarget = Effect.fn('target run')(function* <I, O, E>(input: {
  readonly target: OperationDef<I, O, E, UnaryKind>
  readonly generation: number
  readonly value: Readonly<Record<string, Schema.Json>>
  readonly claim: Effect.Effect<boolean, InboxStorageFailure>
}) {
  const kernel = yield* Kernel
  const decoded = yield* Schema.decodeUnknownEffect(input.target.input, { onExcessProperty: 'error' })(input.value).pipe(
    Effect.mapError(() => allowed('Provide values matching the fields in the current notification action.')),
  )
  if (input.target.kind === 'mutation' && !(yield* input.claim)) return yield* closed('acted')
  const target = yield* Effect.result(kernel.invoke(input.target, decoded, { currentGeneration: input.generation }))
  if (target._tag === 'Success') return
  const error = target.failure
  if (
    typeof error === 'object' &&
    error !== null &&
    '_tag' in error &&
    (error._tag === 'PlanDrift' || error._tag === 'OperationDenied' || error._tag === 'ApprovalRequired' || error._tag === 'ResolutionError')
  ) {
    return yield* allowed('Use an action currently available to your account, or open the source directly.')
  }
  // Unknown failures have an ambiguous commit outcome. Keep the claim; only the source can safely decide what to retry.
  return yield* targetFailure()
})

/** Each refusal keeps its own reason and text when a delivery channel reports it on the neutral seam. */
export const neutralRefusal = (error: Refusal): NotificationActionRefused => {
  if (error._tag === 'InboxItemNotFound')
    return new NotificationActionRefused({ reason: 'not-found', message: 'No notification in your inbox matches this action reference.', hint: error.hint })
  if (error._tag === 'InboxStorageFailure') return new NotificationActionRefused({ reason: 'failed', message: error.message, hint: error.hint })
  if (error._tag === 'NotificationClosed') return new NotificationActionRefused({ reason: 'closed', message: error.message, hint: error.hint })
  if (error._tag === 'ActionNotAllowed') return new NotificationActionRefused({ reason: 'denied', message: error.message, hint: error.hint })
  return new NotificationActionRefused({ reason: 'failed', message: error.message, hint: error.hint })
}

export const executeAction = (input: {
  readonly click: Click
  readonly entry: 'inbox.act' | 'notify.act'
  readonly row: RowLookup
  readonly notFound: () => InboxItemNotFound
  readonly kind: (notice: Notice) => NotificationKind<unknown> | undefined
  readonly claim: (item: InboxItem, eventId: string, now: number) => Effect.Effect<boolean, InboxStorageFailure>
  readonly archive: (item: InboxItem, eventId: string, now: number) => Effect.Effect<void, InboxStorageFailure>
}) =>
  Effect.gen(function* () {
    // Pinned runs must not retain a removed kind/action registry. The caller must start a fresh click.
    if ((yield* CurrentPin) !== undefined) return yield* allowed(refresh)
    const kernel = yield* Kernel
    const generation = (yield* kernel.generation).id
    const invocation = yield* CurrentInvocation
    const grant = yield* CallerGrant
    if (grant !== undefined && (input.entry === 'notify.act' || !grant.has(input.entry))) return yield* allowed(refresh)
    const now = yield* Clock.currentTimeMillis
    const item = yield* input.row(now)
    if (item === undefined || item.participant.kind !== invocation.participant.kind) return yield* input.notFound()
    const notice = item.notification
    if (notice === null) return yield* allowed(refresh)
    if (input.click.eventId !== notice.eventId) return yield* closed('changed')
    if (item.expiresAt !== null && item.expiresAt <= now) return yield* closed('expired')
    if (item.resolvedAt !== null) return yield* closed(item.resolution ?? 'resolved')
    const offers = notice.actions.filter(action => action.id === input.click.action)
    const definitions = input.kind(notice)?.definition.actions?.filter(action => action.descriptor.id === input.click.action)
    const offer = offers.length === 1 ? offers[0] : undefined
    const definition = definitions?.length === 1 ? definitions[0] : undefined
    if (offer === undefined || definition === undefined || !sameDescriptor(offer, definition.descriptor) || offer.operation !== definition.target.id)
      return yield* allowed(refresh)
    if (offer.confirmation !== undefined && input.click.confirm !== true)
      return yield* allowed('Confirm the action in the current notification before retrying.')
    if (grant !== undefined && !grant.has(definition.target.id)) return yield* allowed(refresh)
    const target = yield* kernel.operation(definition.target.id).pipe(Effect.mapError(() => allowed(refresh)))
    if (!isUnaryOperation(target) || target !== definition.target || (offer.id === 'open' && target.kind !== 'query')) return yield* allowed(refresh)
    yield* Effect.annotateCurrentSpan({ kind: notice.kind, action: offer.id, operation: target.id })
    const value = buildInput({ fixed: definition.fixed(notice.subject), descriptor: offer, click: input.click })
    if (value === undefined) return yield* allowed('Supply only the editable fields shown by the current notification.')
    yield* runTarget({
      target,
      generation,
      value,
      claim: Effect.flatMap(Clock.currentTimeMillis, at => input.claim(item, notice.eventId, at)),
    })
    if (definition.outcome === 'archive') yield* input.archive(item, notice.eventId, yield* Clock.currentTimeMillis)
  }).pipe(
    Effect.tap(() => Effect.annotateCurrentSpan({ outcome: 'applied' })),
    Effect.tapError(error => Effect.annotateCurrentSpan({ outcome: error._tag })),
    Effect.withSpan('notification act'),
  )
