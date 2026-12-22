/** One scrolled element, by its child-index path from the swapped view's container: a swapped body keeps the markup shape. */
interface SavedScroll {
  readonly container: Element
  readonly path: ReadonlyArray<number>
  readonly top: number
  readonly left: number
  readonly element: Element
}

const scrollPathOf = (element: Element, root: Element): ReadonlyArray<number> | undefined => {
  const path: Array<number> = []
  let current: Element | null = element
  while (current !== null && current !== root) {
    const parent: Element | null = current.parentElement
    if (parent === null) return undefined
    path.unshift(Array.prototype.indexOf.call(parent.children, current))
    current = parent
  }
  return current === root ? path : undefined
}

const scrollElementAt = (root: Element, path: ReadonlyArray<number>): Element | null => {
  let current: Element | null = root
  for (const index of path) {
    current = current?.children[index] ?? null
    if (current === null) return null
  }
  return current
}

const interactionEvents = ['wheel', 'touchstart', 'pointerdown', 'keydown'] as const

const containersFor = (key: string): ReadonlyArray<Element> =>
  typeof document === 'undefined' ? [] : Array.from(document.querySelectorAll(`[data-wb-swap-key="${CSS.escape(key)}"]`))

/** Saves and restores the scroll offsets inside one swapped view. */
export interface ScrollKeeper {
  /** Captures the offsets inside the container of the view `key` before the old body leaves: the new body starts at zero. */
  readonly capture: (key: string) => void
  /** Restores once the new body mounts; waits, bounded, while the swapped body is still loading. */
  readonly restore: () => void
}

/**
 * A view swapped in place remounts its body, so scrollers inside it start at zero. A scroller is identified by its
 * child-index path from the swapped view's container (`data-wb-swap-key`), which stays put while the view inside it is
 * replaced. Only scrollers inside that container are captured; an unswapped scroller is never touched. An old node is
 * never written; the new node receives the saved offset once, when its content is tall enough, and the person's own
 * wheel, touch, pointer or keyboard scroll drops that element's restore at once.
 */
export const makeScrollKeeper = (): ScrollKeeper => {
  let pending: ReadonlyArray<SavedScroll> = []
  let attempts = 0
  let frame: number | null = null
  function stop() {
    if (frame !== null) cancelAnimationFrame(frame)
    frame = null
    pending = []
  }
  const inside = (element: Element, node: Node | null) => node !== null && element.contains(node)
  function onInteraction(event: Event) {
    if (pending.length === 0) return
    const target = event.target instanceof Node ? event.target : null
    const active = event.type === 'keydown' && document.activeElement instanceof Node ? document.activeElement : null
    const remaining = pending.filter(saved => {
      if (!saved.container.isConnected) return false
      const element = scrollElementAt(saved.container, saved.path) ?? saved.element
      return !inside(element, target) && !inside(element, active)
    })
    if (remaining.length === pending.length) return
    if (remaining.length === 0) return stop()
    pending = remaining
  }
  // Attached once for the keeper's life; with nothing to restore an event returns at its first line.
  if (typeof document !== 'undefined') for (const type of interactionEvents) document.addEventListener(type, onInteraction, true)
  const step = () => {
    frame = null
    if (pending.length === 0) return
    attempts += 1
    const remaining: Array<SavedScroll> = []
    for (const saved of pending) {
      if (!saved.container.isConnected) continue
      const element = scrollElementAt(saved.container, saved.path)
      if (element === null || element === saved.element) {
        remaining.push(saved)
        continue
      }
      // Still loading or not laid out yet: a shorter scroller would clamp the offset, so wait for it.
      const maxTop = Math.max(0, element.scrollHeight - element.clientHeight)
      const maxLeft = Math.max(0, element.scrollWidth - element.clientWidth)
      const laid = element.scrollHeight > 0 || element.clientHeight > 0 || element.scrollWidth > 0 || element.clientWidth > 0
      if (laid && (Math.abs(saved.top) > maxTop + 1 || Math.abs(saved.left) > maxLeft + 1)) {
        remaining.push(saved)
        continue
      }
      // Tall enough: restore this element once, then never touch it again.
      element.scrollTop = saved.top
      element.scrollLeft = saved.left
    }
    pending = remaining
    if (pending.length > 0 && attempts < 600) frame = requestAnimationFrame(step)
    else stop()
  }
  return {
    capture: key => {
      const containers = containersFor(key)
      const fresh: Array<SavedScroll> = []
      for (const container of containers) {
        const save = (element: Element) => {
          if (element.scrollTop === 0 && element.scrollLeft === 0) return
          const path = scrollPathOf(element, container)
          if (path !== undefined) fresh.push({ container, path, top: element.scrollTop, left: element.scrollLeft, element })
        }
        save(container)
        for (const element of container.querySelectorAll('*')) save(element)
      }
      // A waiting offset survives another swap of the same container, which happens when two edits land before its
      // content loads: only a fresh offset on that element's own path replaces it.
      const replaced = (waiting: SavedScroll) => fresh.some(next => next.container === waiting.container && next.path.join() === waiting.path.join())
      pending = [...pending.filter(saved => !replaced(saved)), ...fresh]
      attempts = 0
    },
    restore: () => {
      if (pending.length === 0 || frame !== null) return
      frame = requestAnimationFrame(step)
    },
  }
}
