import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { Effect, Fiber, Stream } from 'effect'
import { afterEach, vi } from 'vitest'
import {
  CONFIRM_GUARD_MILLIS,
  confirmGuardRepeatedKey,
  confirmGuardSecondPress,
  disarmInlineConfirm,
  expireInlineConfirm,
  INLINE_CONFIRM_ESCAPE_SUBSCRIPTION,
  INLINE_CONFIRM_EXPIRED_SUBSCRIPTION,
  INLINE_CONFIRM_GUARD_SUBSCRIPTION,
  INLINE_CONFIRM_MILLIS,
  INLINE_CONFIRM_OUTSIDE_SUBSCRIPTION,
  inlineConfirmArmedKey,
  inlineConfirmEscapeKey,
  inlineConfirmExpiredKey,
  inlineConfirmForScope,
  inlineConfirmGuardKey,
  inlineConfirmOutsideKey,
  inlineConfirmSubscriptions,
  isInlineConfirmArmed,
  listenForOutsidePointerPress,
  markInlineConfirmConfirmable,
  pressInlineConfirm,
} from '../../../src/ui/pull-request-actions/inline-confirm.ts'
import type { InlineConfirmKeyEvent, InlineConfirmWindow } from '../../../src/ui/pull-request-actions/inline-confirm.ts'

const scopeKey = 'github.com/octo-org/octo-repo#7'
const otherScope = 'github.com/octo-org/octo-repo#8'

afterEach(() => {
  vi.unstubAllGlobals()
})

type PointerDownListener = (event: { readonly target?: EventTarget | null | undefined }) => void

interface FakeArmedNode {
  readonly key: string
  contains(other: EventTarget | null | undefined): boolean
}

interface FakeNodeList {
  item(index: number): FakeArmedNode | null
}

class FakeDocument {
  readonly listeners: Array<{ readonly type: string; readonly listener: PointerDownListener }> = []
  nodes: ReadonlyArray<FakeArmedNode | null> = []

  querySelectorAll(selector: string): FakeNodeList {
    const match = /^\[data-pr-inline-confirm-armed="(.*)"\]$/u.exec(selector)
    const matching = match === null ? this.nodes : this.nodes.filter(node => node?.key === match[1])
    return { item: index => matching[index] ?? null }
  }

  addEventListener(type: string, listener: PointerDownListener) {
    this.listeners.push({ type, listener })
  }

  removeEventListener(type: string, listener: PointerDownListener) {
    const index = this.listeners.findIndex(entry => entry.type === type && entry.listener === listener)
    if (index >= 0) {
      this.listeners.splice(index, 1)
    }
  }

  dispatch(type: string, target: EventTarget | null) {
    for (const entry of this.listeners) {
      if (entry.type === type) {
        entry.listener({ target })
      }
    }
  }
}

class FakeWindow implements InlineConfirmWindow {
  readonly listeners: Array<{ readonly listener: (event: InlineConfirmKeyEvent) => void; readonly capture: boolean }> = []

  addEventListener(type: 'keydown', listener: (event: InlineConfirmKeyEvent) => void, capture: boolean) {
    if (type === 'keydown') {
      this.listeners.push({ listener, capture })
    }
  }

  removeEventListener(type: 'keydown', listener: (event: InlineConfirmKeyEvent) => void, capture: boolean) {
    if (type === 'keydown') {
      const index = this.listeners.findIndex(entry => entry.listener === listener && entry.capture === capture)
      if (index >= 0) {
        this.listeners.splice(index, 1)
      }
    }
  }
}

interface FakeKeyEvent extends InlineConfirmKeyEvent {
  readonly defaultPrevented: boolean
  readonly propagationStopped: boolean
}

const keyEvent = (key: string) => {
  const event = {
    key,
    defaultPrevented: false,
    propagationStopped: false,
    preventDefault() {
      event.defaultPrevented = true
    },
    stopPropagation() {
      event.propagationStopped = true
    },
  }
  return event
}

const pressKey = (view: FakeWindow, dialog: (event: FakeKeyEvent) => void, event: FakeKeyEvent) => {
  for (const entry of view.listeners) {
    if (entry.capture) {
      entry.listener(event)
    }
  }
  if (!event.propagationStopped) {
    dialog(event)
  }
  return event
}

describe('inline confirm state', () => {
  it('arms on the first press, ignores a quick second press, and confirms after the guard delay', () => {
    const armed = pressInlineConfirm(null, scopeKey, 'revert')
    expect(armed).toEqual({ state: { scopeKey, actionId: 'revert', confirmable: false }, confirms: false })
    expect(isInlineConfirmArmed(armed.state, scopeKey, 'revert')).toBe(true)
    expect(isInlineConfirmArmed(armed.state, otherScope, 'revert')).toBe(false)

    expect(pressInlineConfirm(armed.state, scopeKey, 'revert')).toEqual({ state: armed.state, confirms: false })
    const ready = markInlineConfirmConfirmable(armed.state, scopeKey, 'revert')
    expect(ready).toEqual({ scopeKey, actionId: 'revert', confirmable: true })
    expect(pressInlineConfirm(ready, scopeKey, 'revert')).toEqual({ state: null, confirms: true })
    expect(pressInlineConfirm(ready, scopeKey, 'delete-branch')).toEqual({
      state: { scopeKey, actionId: 'delete-branch', confirmable: false },
      confirms: false,
    })
    expect(pressInlineConfirm(ready, otherScope, 'revert')).toEqual({
      state: { scopeKey: otherScope, actionId: 'revert', confirmable: false },
      confirms: false,
    })
    expect(confirmGuardSecondPress(false)).toBe('ignore')
    expect(confirmGuardSecondPress(true)).toBe('confirm')
    expect(confirmGuardRepeatedKey('Enter', true)).toBe(true)
    expect(confirmGuardRepeatedKey('Enter', false)).toBe(false)
    expect(confirmGuardRepeatedKey('Tab', true)).toBe(false)
  })

  it('keeps only the armed state of its own pull request, and disarms or expires it', () => {
    const state = { scopeKey, actionId: 'revert', confirmable: false }
    expect(inlineConfirmForScope(state, scopeKey)).toBe(state)
    expect(inlineConfirmForScope(state, otherScope)).toBeNull()
    expect(inlineConfirmForScope(null, scopeKey)).toBeNull()
    expect(markInlineConfirmConfirmable(state, otherScope, 'revert')).toBe(state)
    expect(markInlineConfirmConfirmable(state, scopeKey, 'delete-branch')).toBe(state)
    expect(markInlineConfirmConfirmable(state, scopeKey, 'revert')).toEqual({ ...state, confirmable: true })
    expect(disarmInlineConfirm(state)).toBeNull()
    expect(expireInlineConfirm(state, otherScope, 'revert')).toBe(state)
    expect(expireInlineConfirm(state, scopeKey, 'delete-branch')).toBe(state)
    expect(expireInlineConfirm(state, scopeKey, 'revert')).toBeNull()
  })

  it('keys the armed element by pull request and action, so two panels do not share one key', () => {
    const first = { scopeKey, actionId: 'revert', confirmable: false }
    const second = { scopeKey: otherScope, actionId: 'revert', confirmable: false }
    const third = { scopeKey, actionId: 'delete-branch', confirmable: false }
    expect(new Set([inlineConfirmArmedKey(first), inlineConfirmArmedKey(second), inlineConfirmArmedKey(third)]).size).toBe(3)
  })

  it('waits the shared guard delay and three seconds, listens outside, and takes Escape in the capture phase only while armed for this pull request', () => {
    expect(CONFIRM_GUARD_MILLIS).toBe(500)
    expect(INLINE_CONFIRM_MILLIS).toBe(3000)
    const state = { scopeKey, actionId: 'revert', confirmable: false }
    const sink = { confirmable: () => 'confirmable', expired: () => 'expired', disarmed: () => 'disarmed' }
    expect(inlineConfirmForScope(state, otherScope)).toBeNull()
    expect(inlineConfirmSubscriptions(state, otherScope, sink)).toEqual([])
    const subscriptions = inlineConfirmSubscriptions(state, scopeKey, sink)
    expect(subscriptions.map(subscription => subscription.name)).toEqual([
      INLINE_CONFIRM_GUARD_SUBSCRIPTION,
      INLINE_CONFIRM_EXPIRED_SUBSCRIPTION,
      INLINE_CONFIRM_OUTSIDE_SUBSCRIPTION,
      INLINE_CONFIRM_ESCAPE_SUBSCRIPTION,
    ])
    expect(subscriptions.map(subscription => subscription.key)).toEqual([
      inlineConfirmGuardKey(state),
      inlineConfirmExpiredKey(state),
      inlineConfirmOutsideKey(state),
      inlineConfirmEscapeKey(state),
    ])
    expect(inlineConfirmSubscriptions({ ...state, confirmable: true }, scopeKey, sink).map(subscription => subscription.name)).toEqual([
      INLINE_CONFIRM_EXPIRED_SUBSCRIPTION,
      INLINE_CONFIRM_OUTSIDE_SUBSCRIPTION,
      INLINE_CONFIRM_ESCAPE_SUBSCRIPTION,
    ])
  })
})

describe('inline confirm outside press', () => {
  it.effect('disarms on a pointer press outside the armed element, not one inside it', () =>
    Effect.gen(function* () {
      const doc = new FakeDocument()
      vi.stubGlobal('document', doc)
      const state = { scopeKey, actionId: 'revert', confirmable: false }
      const subscriptions = inlineConfirmSubscriptions(state, scopeKey, {
        confirmable: () => 'confirmable',
        expired: () => 'expired',
        disarmed: () => 'disarmed',
      })
      const outside = subscriptions.find(subscription => subscription.name === INLINE_CONFIRM_OUTSIDE_SUBSCRIPTION)
      expect(outside).toBeDefined()
      if (outside === undefined) {
        return
      }
      const insideNode = new EventTarget()
      const outsideNode = new EventTarget()
      doc.nodes = [{ key: inlineConfirmArmedKey(state), contains: (target: EventTarget | null | undefined) => target === insideNode }]
      const listening = yield* outside.stream.pipe(Stream.take(1), Stream.runCollect, Effect.forkScoped({ startImmediately: true }))
      yield* Effect.yieldNow

      doc.dispatch('pointerdown', insideNode)
      yield* Effect.yieldNow
      expect(listening.pollUnsafe()).toBeUndefined()

      doc.dispatch('pointerdown', outsideNode)
      expect([...(yield* Fiber.join(listening))]).toEqual(['disarmed'])
    }),
  )

  it('looks up its own panel’s armed element when two panels are armed on the same page', () => {
    const doc = new FakeDocument()
    const firstState = { scopeKey, actionId: 'revert', confirmable: false }
    const secondState = { scopeKey: otherScope, actionId: 'revert', confirmable: false }
    const firstInside = new EventTarget()
    const secondInside = new EventTarget()
    doc.nodes = [
      { key: inlineConfirmArmedKey(firstState), contains: (target: EventTarget | null | undefined) => target === firstInside },
      { key: inlineConfirmArmedKey(secondState), contains: (target: EventTarget | null | undefined) => target === secondInside },
    ]
    let firstOutside = 0
    let secondOutside = 0
    const stopFirst = listenForOutsidePointerPress(doc, inlineConfirmArmedKey(firstState), () => {
      firstOutside += 1
    })
    const stopSecond = listenForOutsidePointerPress(doc, inlineConfirmArmedKey(secondState), () => {
      secondOutside += 1
    })

    doc.dispatch('pointerdown', secondInside)
    expect(firstOutside).toBe(1)
    expect(secondOutside).toBe(0)

    doc.dispatch('pointerdown', firstInside)
    expect(firstOutside).toBe(1)
    expect(secondOutside).toBe(1)
    stopFirst()
    stopSecond()
    expect(doc.listeners).toEqual([])
  })

  it('hands the cleanup back so the document listener is removed', () => {
    const doc = new FakeDocument()
    const cleanup = listenForOutsidePointerPress(doc, 'armed', () => undefined)
    expect(doc.listeners).toHaveLength(1)
    cleanup()
    expect(doc.listeners).toEqual([])
  })
})

describe('inline confirm Escape', () => {
  it.effect('stops Escape on the window in the capture phase, so the Dialog listener waits for the next Escape', () =>
    Effect.gen(function* () {
      const view = new FakeWindow()
      vi.stubGlobal('window', view)
      const state = { scopeKey, actionId: 'revert', confirmable: false }
      const subscriptions = inlineConfirmSubscriptions(state, scopeKey, {
        confirmable: () => 'confirmable',
        expired: () => 'expired',
        disarmed: () => 'disarmed',
      })
      const escape = subscriptions.find(subscription => subscription.name === INLINE_CONFIRM_ESCAPE_SUBSCRIPTION)
      expect(escape).toBeDefined()
      if (escape === undefined) {
        return
      }
      const listening = yield* escape.stream.pipe(Stream.take(1), Stream.runCollect, Effect.forkScoped({ startImmediately: true }))
      yield* Effect.yieldNow
      expect(view.listeners.map(entry => entry.capture)).toEqual([true])

      let dialogClosed = 0
      const dialog = (event: FakeKeyEvent) => {
        if (event.key === 'Escape' && !event.defaultPrevented) {
          dialogClosed += 1
        }
      }

      const otherKey = pressKey(view, dialog, keyEvent('a'))
      expect(otherKey.defaultPrevented).toBe(false)
      expect(dialogClosed).toBe(0)
      expect(listening.pollUnsafe()).toBeUndefined()

      const first = pressKey(view, dialog, keyEvent('Escape'))
      expect(first.defaultPrevented).toBe(true)
      expect(first.propagationStopped).toBe(true)
      expect(dialogClosed).toBe(0)
      expect([...(yield* Fiber.join(listening))]).toEqual(['disarmed'])
      expect(view.listeners).toEqual([])

      const second = pressKey(view, dialog, keyEvent('Escape'))
      expect(second.defaultPrevented).toBe(false)
      expect(second.propagationStopped).toBe(false)
      expect(dialogClosed).toBe(1)
    }),
  )
})
