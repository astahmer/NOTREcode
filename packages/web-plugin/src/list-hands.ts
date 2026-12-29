import { Effect, Queue, Stream } from 'effect'

/** One set of listeners per list, shared with the islands drawing rows inside it. */
const hands = new WeakMap<Element, ReturnType<typeof observe>>()

const observe = (host: Element) => {
  const button = new Set<number>()
  const listeners = new Set<(held: boolean) => void>()
  const controller = new AbortController()
  const capture = { capture: true, passive: true, signal: controller.signal }
  const doc = host.ownerDocument
  let held = false
  let pointerUntil = 0
  let scrollUntil = 0
  let timer: ReturnType<typeof globalThis.setTimeout> | undefined
  const update = () => {
    globalThis.clearTimeout(timer)
    const remaining = Math.max(pointerUntil, scrollUntil) - performance.now()
    const busy = button.size > 0 || host.hasAttribute('data-list-busy')
    const next = busy || remaining > 0
    if (!busy && next) timer = globalThis.setTimeout(update, remaining)
    if (held === next) return
    held = next
    for (const listener of listeners) listener(next)
  }
  const moved = (event: Event) => {
    if (!(event instanceof PointerEvent) || event.pointerType === 'touch') return
    pointerUntil = performance.now() + 30_000
    update()
  }
  const touched = () => {
    scrollUntil = performance.now() + 5_000
    update()
  }
  const release = (event: PointerEvent) => {
    if (button.delete(event.pointerId)) touched()
  }
  host.addEventListener('pointerenter', moved, { ...capture, capture: false })
  host.addEventListener('pointermove', moved, capture)
  host.addEventListener(
    'pointerleave',
    () => {
      pointerUntil = 0
      update()
    },
    { ...capture, capture: false },
  )
  host.addEventListener(
    'pointerdown',
    event => {
      if (!(event instanceof PointerEvent)) return
      button.add(event.pointerId)
      moved(event)
      touched()
    },
    capture,
  )
  for (const name of ['keydown', 'scroll', 'wheel', 'touchstart', 'touchend']) host.addEventListener(name, touched, capture)
  doc.addEventListener('pointerup', release, capture)
  doc.addEventListener('pointercancel', release, capture)
  doc.defaultView?.addEventListener(
    'blur',
    () => {
      button.clear()
      pointerUntil = 0
      update()
    },
    capture,
  )
  const modal = new MutationObserver(update)
  modal.observe(host, { attributes: true, attributeFilter: ['data-list-busy'] })
  update()
  return (listener: (held: boolean) => void) => {
    listeners.add(listener)
    if (held) listener(true)
    return () => {
      listeners.delete(listener)
      if (listeners.size !== 0) return
      hands.delete(host)
      controller.abort()
      modal.disconnect()
      globalThis.clearTimeout(timer)
    }
  }
}

/** Position changes wait while a list is in use. Content can keep updating. */
export const listHands = (node: Element) =>
  Stream.callback<boolean>(queue =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const host = node.closest('[data-steady-list]') ?? node
        const follow = hands.get(host) ?? observe(host)
        hands.set(host, follow)
        return follow(held => Queue.offerUnsafe(queue, held))
      }),
      stop => Effect.sync(stop),
    ).pipe(Effect.andThen(Effect.never)),
  )
