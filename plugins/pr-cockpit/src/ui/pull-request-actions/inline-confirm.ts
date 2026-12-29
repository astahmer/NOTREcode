import { Subscription } from '@effect/ui'
import { Effect, Queue, Schema, Stream } from 'effect'

export const CONFIRM_GUARD_MILLIS = 500
export const INLINE_CONFIRM_MILLIS = 3000
export const INLINE_CONFIRM_GUARD_SUBSCRIPTION = 'inline-confirm-can-confirm'
export const INLINE_CONFIRM_EXPIRED_SUBSCRIPTION = 'inline-confirm-expired'
export const INLINE_CONFIRM_OUTSIDE_SUBSCRIPTION = 'inline-confirm-outside'
export const INLINE_CONFIRM_ESCAPE_SUBSCRIPTION = 'inline-confirm-escape'
const INLINE_CONFIRM_ARMED_ATTRIBUTE = 'data-pr-inline-confirm-armed'

export const InlineConfirmState = Schema.Struct({
  scopeKey: Schema.String,
  actionId: Schema.String,
  confirmable: Schema.Boolean,
})
export type InlineConfirmState = typeof InlineConfirmState.Type

// oxlint-disable-next-line antislop/no-export-bag -- the inline confirmation seam: the action menu, action view, quick approval and auto-merge states and their tests share arming, guard, expiry, key and subscription helpers
export const armInlineConfirm = (scopeKey: string, actionId: string): InlineConfirmState => ({ scopeKey, actionId, confirmable: false })

export const inlineConfirmArmedKey = (state: Pick<InlineConfirmState, 'scopeKey' | 'actionId'>): string =>
  `${encodeURIComponent(state.scopeKey)}/${encodeURIComponent(state.actionId)}`

export const inlineConfirmForScope = (state: InlineConfirmState | null, scopeKey: string): InlineConfirmState | null =>
  state !== null && state.scopeKey === scopeKey ? state : null

export const isInlineConfirmArmed = (state: InlineConfirmState | null, scopeKey: string, actionId: string): state is InlineConfirmState =>
  state !== null && state.scopeKey === scopeKey && state.actionId === actionId

export interface InlineConfirmPress {
  readonly state: InlineConfirmState | null
  readonly confirms: boolean
}

export type ConfirmGuardSecondPress = 'ignore' | 'confirm'

export const confirmGuardSecondPress = (confirmable: boolean): ConfirmGuardSecondPress => (confirmable ? 'confirm' : 'ignore')

export const confirmGuardRepeatedKey = (key: string, repeat: boolean): boolean => key === 'Enter' && repeat

export const pressInlineConfirm = (state: InlineConfirmState | null, scopeKey: string, actionId: string): InlineConfirmPress => {
  if (!isInlineConfirmArmed(state, scopeKey, actionId)) {
    return { state: armInlineConfirm(scopeKey, actionId), confirms: false }
  }
  return confirmGuardSecondPress(state.confirmable) === 'confirm' ? { state: null, confirms: true } : { state, confirms: false }
}

export const markInlineConfirmConfirmable = (state: InlineConfirmState | null, scopeKey: string, actionId: string): InlineConfirmState | null =>
  isInlineConfirmArmed(state, scopeKey, actionId) && !state.confirmable ? { ...state, confirmable: true } : state

export const disarmInlineConfirm = (_state: InlineConfirmState | null): InlineConfirmState | null => null

export const expireInlineConfirm = (state: InlineConfirmState | null, scopeKey: string, actionId: string): InlineConfirmState | null =>
  isInlineConfirmArmed(state, scopeKey, actionId) ? null : state

const afterDelay = <Msg>(millis: number, message: Msg) =>
  Stream.callback<Msg>(queue =>
    Effect.acquireRelease(
      Effect.sync(() => setTimeout(() => Queue.offerUnsafe(queue, message), millis)),
      timer => Effect.sync(() => clearTimeout(timer)),
    ),
  )

interface ContainsNode {
  contains(other: EventTarget | null | undefined): boolean
}

export interface PointerOutsideDocument {
  readonly querySelectorAll: (selector: string) => { item(index: number): ContainsNode | null }
  readonly addEventListener: (type: 'pointerdown', listener: (event: { readonly target?: EventTarget | null | undefined }) => void, capture: boolean) => void
  readonly removeEventListener: (type: 'pointerdown', listener: (event: { readonly target?: EventTarget | null | undefined }) => void, capture: boolean) => void
}

export const listenForOutsidePointerPress = (doc: PointerOutsideDocument, armedKey: string, onOutside: () => void): (() => void) => {
  const onDown = (event: { readonly target?: EventTarget | null | undefined }) => {
    const armed = doc.querySelectorAll(`[${INLINE_CONFIRM_ARMED_ATTRIBUTE}="${armedKey}"]`).item(0)
    if (armed !== null && armed.contains(event.target)) {
      return
    }
    onOutside()
  }
  doc.addEventListener('pointerdown', onDown, true)
  return () => doc.removeEventListener('pointerdown', onDown, true)
}

export interface InlineConfirmKeyEvent {
  readonly key: string
  preventDefault(): void
  stopPropagation(): void
}

export interface InlineConfirmWindow {
  addEventListener(type: 'keydown', listener: (event: InlineConfirmKeyEvent) => void, capture: boolean): void
  removeEventListener(type: 'keydown', listener: (event: InlineConfirmKeyEvent) => void, capture: boolean): void
}

const listenForInlineConfirmEscape = (view: InlineConfirmWindow, onEscape: () => void): (() => void) => {
  const onKey = (event: InlineConfirmKeyEvent) => {
    if (event.key !== 'Escape') {
      return
    }
    event.preventDefault()
    event.stopPropagation()
    onEscape()
  }
  view.addEventListener('keydown', onKey, true)
  return () => view.removeEventListener('keydown', onKey, true)
}

const isInlineConfirmWindow = (value: unknown): value is InlineConfirmWindow =>
  typeof value === 'object' &&
  value !== null &&
  'addEventListener' in value &&
  typeof value.addEventListener === 'function' &&
  'removeEventListener' in value &&
  typeof value.removeEventListener === 'function'

const inlineConfirmWindow = (): InlineConfirmWindow | undefined => {
  const view: unknown = globalThis.document?.defaultView ?? globalThis.window
  return isInlineConfirmWindow(view) ? view : undefined
}

export interface InlineConfirmMessageSink<Msg> {
  readonly confirmable: (state: InlineConfirmState) => Msg
  readonly expired: (state: InlineConfirmState) => Msg
  readonly disarmed: () => Msg
}

export const inlineConfirmSubscriptions = <Msg>(
  state: InlineConfirmState | null,
  scopeKey: string,
  messages: InlineConfirmMessageSink<Msg>,
): ReadonlyArray<Subscription.Subscription<Msg, never>> => {
  const active = inlineConfirmForScope(state, scopeKey)
  if (active === null) {
    return []
  }
  return [
    ...(active.confirmable
      ? []
      : [
          Subscription.make(INLINE_CONFIRM_GUARD_SUBSCRIPTION, [active.scopeKey, active.actionId], () =>
            afterDelay(CONFIRM_GUARD_MILLIS, messages.confirmable(active)),
          ),
        ]),
    Subscription.make(INLINE_CONFIRM_EXPIRED_SUBSCRIPTION, [active.scopeKey, active.actionId], () =>
      afterDelay(INLINE_CONFIRM_MILLIS, messages.expired(active)),
    ),
    Subscription.make(INLINE_CONFIRM_OUTSIDE_SUBSCRIPTION, [active.scopeKey, active.actionId], () =>
      Stream.callback<Msg>(queue =>
        Effect.acquireRelease(
          Effect.sync(() => {
            const doc: PointerOutsideDocument | undefined = globalThis.document
            return doc === undefined
              ? () => {}
              : listenForOutsidePointerPress(doc, inlineConfirmArmedKey(active), () => Queue.offerUnsafe(queue, messages.disarmed()))
          }),
          cleanup => Effect.sync(cleanup),
        ),
      ),
    ),
    Subscription.make(INLINE_CONFIRM_ESCAPE_SUBSCRIPTION, [active.scopeKey, active.actionId], () =>
      Stream.callback<Msg>(queue =>
        Effect.acquireRelease(
          Effect.sync(() => {
            const view = inlineConfirmWindow()
            return view === undefined ? () => {} : listenForInlineConfirmEscape(view, () => Queue.offerUnsafe(queue, messages.disarmed()))
          }),
          cleanup => Effect.sync(cleanup),
        ),
      ),
    ),
  ]
}

export const inlineConfirmGuardKey = (state: InlineConfirmState): string =>
  Subscription.keyOf(INLINE_CONFIRM_GUARD_SUBSCRIPTION, [state.scopeKey, state.actionId])

export const inlineConfirmExpiredKey = (state: InlineConfirmState): string =>
  Subscription.keyOf(INLINE_CONFIRM_EXPIRED_SUBSCRIPTION, [state.scopeKey, state.actionId])

export const inlineConfirmOutsideKey = (state: InlineConfirmState): string =>
  Subscription.keyOf(INLINE_CONFIRM_OUTSIDE_SUBSCRIPTION, [state.scopeKey, state.actionId])

export const inlineConfirmEscapeKey = (state: InlineConfirmState): string =>
  Subscription.keyOf(INLINE_CONFIRM_ESCAPE_SUBSCRIPTION, [state.scopeKey, state.actionId])
