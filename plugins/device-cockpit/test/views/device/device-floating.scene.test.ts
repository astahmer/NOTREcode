import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { describe, expect, it } from '@effect/vitest'
import { Effect, Stream } from 'effect'
import { IslandEvents } from '@notrecode/web-plugin'
import { DEVICE_PANEL_KIND } from '../../../src/contracts/device-cockpit-panels.ts'
import { floatingAspect } from '../../../src/domain/device-floating-layout.ts'
import type { DeviceCockpitState, DeviceSession } from '../../../src/domain/device-state.ts'
import { asDeviceId } from '../../../src/domain/device-values.ts'
import { makeFakeDeviceService } from '../../support/fake-device-service.ts'
import { DeviceFloating, ReadFloatingParams, ReadFloatingSettings } from '../../../src/ui/device-floating.ts'
import { DeviceFloatingBehavior } from '../../../src/ui/device/device-floating-behavior.ts'
import { DeviceFloatingMessage } from '../../../src/ui/device/device-floating-message.ts'
import { floatingPictureKey } from '../../../src/ui/device/device-floating-picture.ts'
import { mountRun } from '../../support/views/testing/mount-run.ts'
import { DeviceFloatingRequestsMount } from '../../../src/ui/device/device-floating-requests.ts'
import { resetDeviceFloatingStores } from '../../../src/ui/device/device-floating-store.ts'

const threadSession = (state: DeviceCockpitState, threadId: string, deviceId: string): DeviceSession => {
  const session = state.sessions.find(candidate => candidate.threadId === threadId && candidate.deviceId === deviceId)
  if (session === undefined) {
    throw new Error(`Missing session for ${threadId} ${deviceId}`)
  }
  return session
}

const floatingScene = (threadId: string) =>
  Effect.gen(function* () {
    resetDeviceFloatingStores()
    const fake = yield* makeFakeDeviceService()
    yield* fake.saveSettings({ useDevices: true })
    const baseline = yield* fake.state
    const s = yield* HtmlScene.make(DeviceFloating, {})
    s.resolve(ReadFloatingParams, DeviceFloatingMessage.Configured({ threadId }))
    s.expectMount(DeviceFloatingRequestsMount({ threadId, floating: false }))
    s.subscription('device-floating-state', DeviceFloatingMessage.ReceivedState({ state: baseline }))
    yield* fake.open({ threadId, platform: 'ios', deviceId: asDeviceId('fake-ios-phone'), openedBy: 'agent' })
    const state = yield* fake.state

    const session = threadSession(state, threadId, 'fake-ios-phone')
    s.subscription('device-floating-state', DeviceFloatingMessage.ReceivedState({ state }))
    s.resolve(ReadFloatingSettings, DeviceFloatingMessage.SettingsRead({ requestId: 1, sessions: [session], autoShowFloating: true }))
    s.expectMount(
      DeviceFloatingBehavior({
        pictureKey: floatingPictureKey(threadId, 'ios:fake-ios-phone'),
        aspect: floatingAspect('ios'),
        rect: null,
        pillOpen: false,
      }),
    )
    s.mounted(DeviceFloatingBehavior, DeviceFloatingMessage.WindowBounds({ bounds: { left: 40, top: 60, width: 1000, height: 700 } }))
    return { s, fake, threadId }
  })

class FakeNode {
  readonly ownerDocument: FakeDocument
  parent: FakeElement | null = null
  constructor(ownerDocument: FakeDocument) {
    this.ownerDocument = ownerDocument
  }
}

class FakeElement extends FakeNode {
  readonly tag: string
  readonly attrs: Readonly<Record<string, string>>
  readonly children: Array<FakeElement> = []
  readonly style = { cursor: '' }
  readonly listeners = new Map<string, Set<(event: FakePointerEvent) => void>>()
  rect = { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }
  constructor(ownerDocument: FakeDocument, tag: string, attrs: Readonly<Record<string, string>> = {}) {
    super(ownerDocument)
    this.tag = tag
    this.attrs = attrs
  }
  getBoundingClientRect() {
    return this.rect
  }
  append(...children: ReadonlyArray<FakeElement>): this {
    for (const child of children) {
      child.parent = this
      this.children.push(child)
    }
    return this
  }
  matches(selector: string): boolean {
    if (selector.startsWith('[') && selector.endsWith(']')) {
      return Object.hasOwn(this.attrs, selector.slice(1, -1))
    }
    return this.tag === selector
  }
  closest(selector: string): FakeElement | null {
    if (this.matches(selector)) {
      return this
    }
    return this.parent === null ? null : this.parent.closest(selector)
  }
  querySelector(selector: string): FakeElement | null {
    for (const child of this.children) {
      if (child.matches(selector)) {
        return child
      }
      const found = child.querySelector(selector)
      if (found !== null) {
        return found
      }
    }
    return null
  }
  contains(node: FakeElement | null): boolean {
    let current: FakeElement | null = node
    while (current !== null) {
      if (current === this) {
        return true
      }
      current = current.parent
    }
    return false
  }
  addEventListener(type: string, listener: (event: FakePointerEvent) => void): void {
    let listeners = this.listeners.get(type)
    if (listeners === undefined) {
      listeners = new Set()
      this.listeners.set(type, listeners)
    }
    listeners.add(listener)
  }
  removeEventListener(type: string, listener: (event: FakePointerEvent) => void): void {
    this.listeners.get(type)?.delete(listener)
  }
}

class FakeDocument {
  activeElement: FakeElement | null = null
  readonly listeners = new Map<string, Set<(event: FakePointerEvent) => void>>()
  addEventListener(type: string, listener: (event: FakePointerEvent) => void): void {
    let listeners = this.listeners.get(type)
    if (listeners === undefined) {
      listeners = new Set()
      this.listeners.set(type, listeners)
    }
    listeners.add(listener)
  }
  removeEventListener(type: string, listener: (event: FakePointerEvent) => void): void {
    this.listeners.get(type)?.delete(listener)
  }
}

interface FakePointerEvent {
  readonly button: number
  readonly clientX: number
  readonly clientY: number
  readonly pointerType: string
  readonly target: unknown
  readonly relatedTarget?: unknown
  defaultPrevented: boolean
  propagationStopped: boolean
  preventDefault(): void
  stopPropagation(): void
}

const fakePointer = (target: FakeElement, clientX: number, clientY: number): FakePointerEvent => {
  const event: FakePointerEvent = {
    button: 0,
    clientX,
    clientY,
    pointerType: 'mouse',
    target,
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

const fakeFocus = (target: FakeElement, relatedTarget: FakeElement | null = null): FakePointerEvent => ({
  ...fakePointer(target, 0, 0),
  pointerType: '',
  relatedTarget,
})

const fakeDom = () => {
  const keys = ['Element', 'Node', 'addEventListener', 'removeEventListener', 'innerWidth', 'innerHeight'] as const
  const saved = new Map<(typeof keys)[number], PropertyDescriptor | undefined>()
  for (const key of keys) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
  }
  const defineGlobal = <Value>(key: (typeof keys)[number], value: Value): void => {
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
  }
  const globalListeners = new Map<string, Set<(event: FakePointerEvent) => void>>()
  const onGlobal = (type: string, listener: (event: FakePointerEvent) => void): void => {
    let listeners = globalListeners.get(type)
    if (listeners === undefined) {
      listeners = new Set()
      globalListeners.set(type, listeners)
    }
    listeners.add(listener)
  }
  const offGlobal = (type: string, listener: (event: FakePointerEvent) => void): void => {
    globalListeners.get(type)?.delete(listener)
  }
  defineGlobal('Node', FakeNode)
  defineGlobal('Element', FakeElement)
  defineGlobal('addEventListener', onGlobal)
  defineGlobal('removeEventListener', offGlobal)
  defineGlobal('innerWidth', 1000)
  defineGlobal('innerHeight', 800)
  const document = new FakeDocument()
  const make = (tag: string, attrs: Readonly<Record<string, string>> = {}): FakeElement => new FakeElement(document, tag, attrs)
  const dispatchNode = (target: FakeElement, type: string, event: FakePointerEvent): void => {
    const path: Array<FakeElement> = []
    let current: FakeElement | null = target
    while (current !== null) {
      path.push(current)
      current = current.parent
    }
    for (const node of path) {
      for (const listener of node.listeners.get(type) ?? []) {
        listener(event)
      }
      if (event.propagationStopped) {
        return
      }
    }
  }
  const dispatchGlobal = (type: string, event: FakePointerEvent): void => {
    for (const listener of globalListeners.get(type) ?? []) {
      listener(event)
    }
  }
  const restore = (): void => {
    for (const key of keys) {
      const descriptor = saved.get(key)
      if (descriptor === undefined) {
        Reflect.deleteProperty(globalThis, key)
      } else {
        Object.defineProperty(globalThis, key, descriptor)
      }
    }
  }
  return { make, dispatchNode, dispatchGlobal, restore, document }
}

describe('DeviceFloating scene', () => {
  it.effect('shows the floating screen for a new agent device with the fake service and closes it without closing the session', () =>
    Effect.gen(function* () {
      const { s, fake, threadId } = yield* floatingScene('thread-1')
      s.expect(Locator.attr('data-floating-preview'))
        .toExist()
        .expect(Locator.attr('aria-label', 'Floating device preview'))
        .toExist()
        .expect(Locator.attr('data-floating-device-key', 'ios:fake-ios-phone'))
        .toExist()
        .expect(Locator.attr('data-floating-platform', 'ios'))
        .toExist()
        .expect(Locator.attr('data-placed', 'true'))
        .toExist()
        .expect(Locator.attr('data-floating-resize'))
        .toHaveCount(8)
        .expect(Locator.attr('data-floating-surface'))
        .toExist()
        .expect(HtmlLocator.role('button', { name: 'Open preview in right panel' }))
        .toExist()
        .expect(HtmlLocator.role('button', { name: 'Close floating preview' }))
        .toExist()
        .expect(Locator.attr('data-floating-pill'))
        .toExist()
      s.click(HtmlLocator.role('button', { name: 'Close floating preview' }))
      s.expect(Locator.attr('data-floating-preview')).toBeAbsent()
      const after = yield* fake.state
      expect(after.sessions.some(session => session.threadId === threadId && session.deviceId === 'fake-ios-phone')).toBe(true)
      expect(after.devices.find(device => device.id === 'fake-ios-phone')?.booted).toBe(true)
      expect(s.current.pending).toEqual([])
      expect(s.current.emitted).toEqual([])
    }),
  )

  it.effect('shows a drag bar outside the picture and pill, drags the frame from the bar, and leaves the picture to the device', () => {
    let restore: (() => void) | null = null
    return Effect.gen(function* () {
      const { s } = yield* floatingScene('thread-grip')
      s.expect(Locator.attr('data-floating-drag'))
        .toExist()
        .expect(Locator.attr('aria-label', 'Move floating device'))
        .toExist()
        .expect(Locator.attr('data-tip', 'Move floating device'))
        .toExist()
      s.expect(Locator.inside(Locator.attr('data-floating-handle-group'), Locator.attr('data-floating-drag'))).toExist()
      s.expect(Locator.inside(Locator.attr('data-floating-surface'), Locator.attr('data-floating-drag'))).toBeAbsent()
      s.expect(Locator.inside(Locator.attr('data-floating-pill'), Locator.attr('data-floating-drag'))).toBeAbsent()

      const dom = fakeDom()
      restore = dom.restore
      const group = dom.make('div', { 'data-floating-handle-group': '' })
      const bar = dom.make('div', { 'data-floating-drag': '' })
      const surface = dom.make('div', { 'data-floating-surface': '' })
      const picture = dom.make('div', { 'data-floating-picture': '' })
      const pill = dom.make('div', { 'data-floating-pill': '' })
      const root = dom.make('section')
      group.append(bar)
      surface.append(picture)
      root.append(group, surface, pill)
      let picturePresses = 0
      picture.addEventListener('pointerdown', () => {
        picturePresses += 1
      })
      const rect = { left: 100, top: 100, width: 150, height: 325 }
      const args = { pictureKey: 'thread-grip|ios:fake-ios-phone', aspect: 150 / 325, rect, pillOpen: false }
      const messages: Array<DeviceFloatingMessage> = []
      const run = mountRun<typeof args, DeviceFloatingMessage, FakeElement>(DeviceFloatingBehavior(args))
      yield* Effect.forkScoped(
        run(root, args, Stream.never, message =>
          Effect.sync(() => {
            messages.push(message)
          }),
        ),
      )
      yield* Effect.yieldNow

      const barDown = fakePointer(bar, 50, 10)
      dom.dispatchNode(bar, 'pointerdown', barDown)
      dom.dispatchGlobal('pointermove', fakePointer(bar, 70, 30))
      yield* Effect.yieldNow
      dom.dispatchGlobal('pointerup', fakePointer(bar, 70, 30))
      yield* Effect.yieldNow
      expect(barDown.defaultPrevented).toBe(true)
      expect(barDown.propagationStopped).toBe(true)
      expect(picturePresses).toBe(0)
      expect(messages.filter(message => message._tag === 'Moved')).toEqual([DeviceFloatingMessage.Moved({ left: 120, top: 120 })])

      const pictureDown = fakePointer(picture, 50, 50)
      dom.dispatchNode(picture, 'pointerdown', pictureDown)
      dom.dispatchGlobal('pointermove', fakePointer(picture, 110, 110))
      yield* Effect.yieldNow
      dom.dispatchGlobal('pointerup', fakePointer(picture, 110, 110))
      yield* Effect.yieldNow
      expect(pictureDown.defaultPrevented).toBe(false)
      expect(pictureDown.propagationStopped).toBe(false)
      expect(picturePresses).toBe(1)
      expect(messages.filter(message => message._tag === 'Moved')).toHaveLength(1)
    }).pipe(Effect.ensuring(Effect.sync(() => restore?.())))
  })

  it.effect('treats only the bar and pill as inside for focus and hover, and hides them when a drag is released outside', () => {
    let restore: (() => void) | null = null
    return Effect.gen(function* () {
      const dom = fakeDom()
      restore = dom.restore
      const group = dom.make('div', { 'data-floating-handle-group': '' })
      const bar = dom.make('div', { 'data-floating-drag': '' })
      const surface = dom.make('div', { 'data-floating-surface': '' })
      const picture = dom.make('div', { 'data-floating-picture': '' })
      const pill = dom.make('div', { 'data-floating-pill': '' })
      const root = dom.make('section')
      root.rect = { left: 100, top: 100, right: 250, bottom: 425, width: 150, height: 325 }
      group.append(bar)
      surface.append(picture)
      root.append(group, surface, pill)
      const rect = { left: 100, top: 100, width: 150, height: 325 }
      const args = { pictureKey: 'thread-focus|ios:fake-ios-phone', aspect: 150 / 325, rect, pillOpen: false }
      const messages: Array<DeviceFloatingMessage> = []
      const run = mountRun<typeof args, DeviceFloatingMessage, FakeElement>(DeviceFloatingBehavior(args))
      yield* Effect.forkScoped(
        run(root, args, Stream.never, message =>
          Effect.sync(() => {
            messages.push(message)
          }),
        ),
      )
      yield* Effect.yieldNow
      const pillOpens = (): Array<boolean> => messages.flatMap(message => (message._tag === 'PillOpenChanged' ? [message.open] : []))

      dom.document.activeElement = picture
      dom.dispatchNode(picture, 'focusin', fakeFocus(picture))
      dom.dispatchNode(root, 'pointerenter', fakePointer(root, 120, 120))
      yield* Effect.yieldNow
      expect(pillOpens()).toEqual([true])
      dom.dispatchNode(root, 'pointerleave', fakePointer(root, 120, 120))
      yield* Effect.yieldNow
      expect(pillOpens()).toEqual([true, false])

      dom.document.activeElement = bar
      dom.dispatchNode(bar, 'focusin', fakeFocus(bar))
      yield* Effect.yieldNow
      expect(pillOpens()).toEqual([true, false, true])
      dom.dispatchNode(root, 'pointerleave', fakePointer(root, 120, 120))
      yield* Effect.yieldNow
      expect(pillOpens()).toEqual([true, false, true])

      dom.document.activeElement = pill
      dom.dispatchNode(root, 'pointerleave', fakePointer(root, 120, 120))
      yield* Effect.yieldNow
      expect(pillOpens()).toEqual([true, false, true])
      dom.dispatchNode(pill, 'focusout', fakeFocus(pill, picture))
      yield* Effect.yieldNow
      expect(pillOpens()).toEqual([true, false, true, false])

      dom.document.activeElement = null
      dom.dispatchNode(bar, 'pointerdown', fakePointer(bar, 120, 100))
      dom.dispatchGlobal('pointermove', fakePointer(bar, 130, 110))
      yield* Effect.yieldNow
      dom.dispatchNode(root, 'pointerleave', fakePointer(root, 130, 110))
      yield* Effect.yieldNow
      expect(pillOpens()).toEqual([true, false, true, false, true])
      dom.dispatchGlobal('pointerup', fakePointer(root, 900, 900))
      yield* Effect.yieldNow
      expect(pillOpens()).toEqual([true, false, true, false, true, false])
    }).pipe(Effect.ensuring(Effect.sync(() => restore?.())))
  })

  it.effect('opens the device in the right panel from the pill and hides the float', () =>
    Effect.gen(function* () {
      const { s, threadId } = yield* floatingScene('thread-2')
      s.click(HtmlLocator.role('button', { name: 'Open preview in right panel' })).emitted(
        IslandEvents.OpenPanel({
          kind: DEVICE_PANEL_KIND,
          params: {
            threadId,
            panelKey: `device:${threadId}:ios:fake-ios-phone`,
            platform: 'ios',
            deviceId: 'fake-ios-phone',
          },
          beside: true,
        }),
      )
      s.expect(Locator.attr('data-floating-preview')).toBeAbsent()
    }),
  )

  it.effect('shows and docks a float from the page requests', () =>
    Effect.gen(function* () {
      resetDeviceFloatingStores()
      const fake = yield* makeFakeDeviceService()
      yield* fake.saveSettings({ useDevices: true })
      const baseline = yield* fake.state
      const threadId = 'thread-3'
      const s = yield* HtmlScene.make(DeviceFloating, {})
      s.resolve(ReadFloatingParams, DeviceFloatingMessage.Configured({ threadId }))
      s.expectMount(DeviceFloatingRequestsMount({ threadId, floating: false }))
      s.subscription('device-floating-state', DeviceFloatingMessage.ReceivedState({ state: baseline }))
      s.mounted(
        DeviceFloatingRequestsMount,
        DeviceFloatingMessage.FloatingRequested({
          threadId,
          platform: 'ios',
          deviceId: 'fake-ios-phone',
          name: 'Fake iPhone 17',
          version: 'Fake iOS 1.0',
        }),
      )
      s.expectMount(
        DeviceFloatingBehavior({
          pictureKey: floatingPictureKey(threadId, 'ios:fake-ios-phone'),
          aspect: floatingAspect('ios'),
          rect: null,
          pillOpen: false,
        }),
      )
      s.mounted(DeviceFloatingBehavior, DeviceFloatingMessage.WindowBounds({ bounds: { left: 40, top: 60, width: 1000, height: 700 } }))
      s.expect(Locator.attr('data-floating-preview')).toExist().expect(Locator.attr('data-floating-device-key', 'ios:fake-ios-phone')).toExist()
      s.mounted(DeviceFloatingRequestsMount, DeviceFloatingMessage.DockedRequested({ platform: 'ios', deviceId: 'fake-ios-phone' }))
      s.expect(Locator.attr('data-floating-preview')).toBeAbsent()
    }),
  )
})
