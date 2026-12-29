import { describe, expect, it } from '@effect/vitest'
import type { LiveKeyInput } from '../../../src/domain/device-live-keyboard.ts'
import { attachLiveKeyboardInput, keyboardControlOf } from '../../../src/ui/device/live-keyboard.ts'

type Listener = (event: FakeKeyboardEvent) => void

const makeTarget = () => {
  const listeners = new Map<string, Set<Listener>>()
  const target = {
    addEventListener: (type: string, listener: Listener, options?: { readonly signal?: AbortSignal }) => {
      const set = listeners.get(type) ?? new Set<Listener>()
      listeners.set(type, set)
      set.add(listener)
      options?.signal?.addEventListener('abort', () => set.delete(listener))
    },
    removeEventListener: (type: string, listener: Listener) => {
      listeners.get(type)?.delete(listener)
    },
  }
  const fire = (type: string, event: FakeKeyboardEvent) => {
    for (const listener of listeners.get(type) ?? []) {
      listener(event)
    }
  }
  return { target, fire, count: (type: string) => listeners.get(type)?.size ?? 0 }
}

interface FakeKeyboardEvent {
  target: unknown
  code: string
  key: string
  metaKey: boolean
  ctrlKey: boolean
  altKey: boolean
  shiftKey: boolean
  repeat: boolean
  clipboardData?: { readonly getData: (kind: string) => string }
  defaultPrevented: boolean
  propagationStopped: boolean
  preventDefault: () => void
  stopPropagation: () => void
}

const makeKeyboardEvent = (overrides: Partial<FakeKeyboardEvent> = {}): FakeKeyboardEvent => {
  const event: FakeKeyboardEvent = {
    target: null,
    code: 'KeyA',
    key: 'a',
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    repeat: false,
    defaultPrevented: false,
    propagationStopped: false,
    preventDefault: () => {
      event.defaultPrevented = true
    },
    stopPropagation: () => {
      event.propagationStopped = true
    },
    ...overrides,
  }
  return event
}

const isKeyboardElement = (value: unknown): value is HTMLElement => typeof value === 'object' && value !== null

const makeControl = () => {
  const calls: Array<{ readonly kind: string; readonly value?: LiveKeyInput | string | boolean }> = []
  const prevent = new Set(['KeyR', 'KeyA'])
  const control = {
    keyDown: (event: LiveKeyInput) => {
      calls.push({ kind: 'keyDown', value: event })
      return { preventDefault: prevent.has(event.code) }
    },
    keyUp: (event: LiveKeyInput) => {
      calls.push({ kind: 'keyUp', value: event })
      return { preventDefault: prevent.has(event.code) }
    },
    paste: (text: string) => {
      calls.push({ kind: 'paste', value: text })
    },
    blur: () => {
      calls.push({ kind: 'blur' })
    },
    windowBlur: () => {
      calls.push({ kind: 'windowBlur' })
    },
  }
  return { control, calls }
}

describe('shared live keyboard input', () => {
  it('sends key down/up, paste and blur through one element listener function', () => {
    const elementTarget = makeTarget()
    const windowTarget = makeTarget()
    const elementValue = {
      addEventListener: elementTarget.target.addEventListener,
      removeEventListener: elementTarget.target.removeEventListener,
      ownerDocument: { defaultView: windowTarget.target },
    }
    if (!isKeyboardElement(elementValue)) {
      throw new Error('Expected an element stand-in')
    }
    const { control, calls } = makeControl()
    const detach = attachLiveKeyboardInput(elementValue, control)

    const right = makeKeyboardEvent({ target: elementValue, code: 'KeyR', key: 'r', metaKey: true })
    elementTarget.fire('keydown', right)
    expect(calls.at(-1)).toEqual({
      kind: 'keyDown',
      value: { code: 'KeyR', key: 'r', meta: true, ctrl: false, alt: false, shift: false, repeat: false },
    })
    expect(right.defaultPrevented).toBe(true)
    expect(right.propagationStopped).toBe(true)

    const unhandled = makeKeyboardEvent({ target: elementValue, code: 'KeyK', key: 'k', metaKey: true })
    elementTarget.fire('keydown', unhandled)
    expect(calls.at(-1)).toMatchObject({ kind: 'keyDown', value: { code: 'KeyK', meta: true } })
    expect(unhandled.defaultPrevented).toBe(false)
    expect(unhandled.propagationStopped).toBe(true)

    const otherTarget = makeKeyboardEvent({ target: { tagName: 'INPUT' } })
    const beforeIgnored = calls.length
    elementTarget.fire('keydown', otherTarget)
    expect(calls).toHaveLength(beforeIgnored)

    const up = makeKeyboardEvent({ target: elementValue, code: 'KeyA', key: 'a' })
    elementTarget.fire('keyup', up)
    expect(calls.at(-1)).toEqual({
      kind: 'keyUp',
      value: { code: 'KeyA', key: 'a', meta: false, ctrl: false, alt: false, shift: false, repeat: false },
    })
    expect(up.defaultPrevented).toBe(true)
    expect(up.propagationStopped).toBe(true)

    const paste = makeKeyboardEvent({
      target: elementValue,
      clipboardData: { getData: (kind: string) => (kind === 'text/plain' ? 'hello' : '') },
    })
    elementTarget.fire('paste', paste)
    expect(calls.at(-1)).toEqual({ kind: 'paste', value: 'hello' })
    expect(paste.defaultPrevented).toBe(true)
    expect(paste.propagationStopped).toBe(true)

    elementTarget.fire('blur', makeKeyboardEvent())
    expect(calls.at(-1)).toEqual({ kind: 'blur' })
    windowTarget.fire('blur', makeKeyboardEvent())
    expect(calls.at(-1)).toEqual({ kind: 'windowBlur' })

    detach()
    expect(calls.at(-1)).toEqual({ kind: 'blur' })
    expect(elementTarget.count('keydown')).toBe(0)
    expect(elementTarget.count('paste')).toBe(0)
    expect(windowTarget.count('blur')).toBe(0)
    const afterDetach = calls.length
    elementTarget.fire('keydown', makeKeyboardEvent({ target: elementValue }))
    windowTarget.fire('blur', makeKeyboardEvent())
    expect(calls).toHaveLength(afterDetach)
  })

  it('accepts only a control that has the shared keyboard operations', () => {
    const full = makeControl().control
    expect(keyboardControlOf(full)).toBe(full)
    expect(keyboardControlOf(null)).toBeNull()
    expect(
      keyboardControlOf({
        sendTouch: () => {},
        sendButton: () => {},
        rotate: () => {},
        reconnect: () => {},
      }),
    ).toBeNull()
  })
})
