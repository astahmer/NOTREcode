import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

/**
 * One source of truth for "the thread timeline is being scrolled": a moving finger, a wheel, the scrollbar's thumb or a
 * scroll key. While it moves the rows drawn may not change: WebKit moves the text by the whole height change in a
 * `column-reverse` scroller when its content changes during a glide.
 *
 * A `scroll` event the page writes itself (a jump, `ScrollPlace`, `MessageWindow.showNewest`) starts nothing: only a
 * reader's gesture marks a scroll as theirs, and a `notrecode-reader-sent` event ends a move at once.
 */

/** How long the scroll rests, in milliseconds: no finger down and no `scroll` event for this long. */
export const restAfter = 100

/** How long an input event may precede the `scroll` event it causes, in milliseconds. */
const inputGrace = 250

/** A target the watcher listens on: an element in the page, a stub in a unit test. */
type ScrollTarget = Pick<EventTarget, 'addEventListener' | 'removeEventListener'>

const scrollKeys = new Set(['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'PageUp', 'PageDown', 'Home', 'End', ' '])

const touchesOf = (event: Event): number => {
  // SAFETY: a touch event carries its active `touches`; a plain event has none and counts as one touch.
  const touches = (event as { readonly touches?: ArrayLike<unknown> }).touches
  return touches === undefined ? 1 : touches.length
}

interface Motion {
  readonly target: ScrollTarget
  moving: boolean
  touchDown: boolean
  touchMoved: boolean
  wheelUntil: number
  /** When the wheel last turned: unlike `wheelUntil`, kept for the whole move. */
  wheelAt: number
  keyUntil: number
  pointerDown: boolean
  lastScroll: number
  timer: ReturnType<typeof setTimeout> | undefined
  readonly onRest: ((moved: boolean) => void) | undefined
}

class ScrollMotion {
  private readonly states = new Set<Motion>()
  private forced = false

  /** Whether a thread timeline is being scrolled: a finger is down and moved, or the scroll has not rested yet. */
  readonly isMoving = (): boolean => {
    if (this.forced) return true
    for (const state of this.states) if (state.moving) return true
    return false
  }

  /** A unit test holds the rule as if the reader were scrolling. */
  readonly hold = (): void => {
    this.forced = true
  }

  /** Ends a move at once, as a programmatic jump or a resting scroll does: the work it held lands now. */
  readonly rest = (): void => {
    const forced = this.forced
    this.forced = false
    this.end(Array.from(this.states).filter(state => forced || state.moving))
  }

  /**
   * One box rests once for all who watch it: every watcher is at rest before the first is told, or the first would still
   * read `isMoving` and leave undone what it holds for the rest.
   */
  private end(states: ReadonlyArray<Motion>): void {
    const ended = states.map(state => ({ state, moved: state.moving }))
    for (const { state } of ended) this.clear(state)
    for (const { state, moved } of ended) state.onRest?.(moved)
  }

  /**
   * Watches one scroll box: `onRest(moved)` runs once the scroll rests (a finger lifted and no `scroll` event for
   * `restAfter`), or sooner on `scrollend` or `notrecode-reader-sent`. `moved` says the reader was scrolling (not a
   * programmatic write). Returns the function that stops watching.
   */
  watch(target: ScrollTarget, onRest?: (moved: boolean) => void): () => void {
    const state: Motion = {
      target,
      moving: false,
      touchDown: false,
      touchMoved: false,
      wheelUntil: 0,
      wheelAt: 0,
      keyUntil: 0,
      pointerDown: false,
      lastScroll: 0,
      timer: undefined,
      onRest,
    }
    this.states.add(state)
    const listeners: Array<[string, EventListener]> = []
    const listen = (type: string, listener: EventListener, options?: AddEventListenerOptions): void => {
      target.addEventListener(type, listener, options)
      listeners.push([type, listener])
    }
    const clearProvenance = (): void => {
      state.touchDown = false
      state.touchMoved = false
      state.wheelUntil = 0
      state.keyUntil = 0
      state.pointerDown = false
    }
    /** This watcher's scroll rests, and with it the same scroll as the box's other watchers see it. */
    const ended = (): void => {
      this.end(Array.from(this.states).filter(each => each === state || (each.target === target && each.moving)))
    }
    const schedule = (delay = restAfter): void => {
      if (state.timer !== undefined) clearTimeout(state.timer)
      state.timer = setTimeout(
        () => {
          state.timer = undefined
          if (state.touchDown && state.touchMoved) return
          ended()
        },
        Math.max(0, delay),
      )
    }
    const scheduleAfter = (): void => {
      // No finger down and no scroll event for `restAfter`: since the later of the last scroll and now.
      schedule(Math.max(0, state.lastScroll + restAfter - WallClock.currentTimeMillis()))
    }
    const begin = (): void => {
      state.moving = true
      state.lastScroll = WallClock.currentTimeMillis()
      schedule()
    }

    listen(
      'touchstart',
      event => {
        if (touchesOf(event) === 0) return
        state.touchDown = true
        state.touchMoved = false
      },
      { passive: true },
    )
    listen(
      'touchmove',
      event => {
        if (touchesOf(event) === 0) return
        state.touchDown = true
        state.touchMoved = true
        begin()
      },
      { passive: true },
    )
    const lifted = (event: Event): void => {
      if (touchesOf(event) > 0) return
      state.touchDown = false
      if (state.moving || state.timer !== undefined) scheduleAfter()
    }
    listen('touchend', lifted, { passive: true })
    listen('touchcancel', lifted, { passive: true })
    listen(
      'wheel',
      () => {
        state.wheelAt = WallClock.currentTimeMillis()
        state.wheelUntil = state.wheelAt + inputGrace
      },
      { passive: true },
    )
    listen('keydown', event => {
      // SAFETY: a keydown event carries its `key`; a plain event has none and names no scroll key.
      const key = (event as { readonly key?: string }).key ?? ''
      if (scrollKeys.has(key)) state.keyUntil = WallClock.currentTimeMillis() + inputGrace
    })
    listen(
      'pointerdown',
      event => {
        // SAFETY: a pointer event names `pointerType`; a plain event is read as a mouse press on the scroller.
        if (event.target !== target || (event as { readonly pointerType?: string }).pointerType === 'touch') return
        state.pointerDown = true
      },
      { passive: true },
    )
    const released = (): void => {
      state.pointerDown = false
    }
    listen('pointerup', released, { passive: true })
    listen('pointercancel', released, { passive: true })
    listen(
      'scroll',
      () => {
        const now = WallClock.currentTimeMillis()
        state.lastScroll = now
        const reader = (state.touchDown && state.touchMoved) || now <= state.wheelUntil || now <= state.keyUntil || state.pointerDown
        if (!state.moving && !reader) return
        state.moving = true
        // The reader's first scroll since the gesture began: wheel/key provenance is no longer needed.
        if (!state.pointerDown && !state.touchDown) {
          state.wheelUntil = 0
          state.keyUntil = 0
        }
        schedule()
      },
      { passive: true },
    )
    listen('scrollend', () => {
      // A browser's own scroll writes end on their idle timer; `scrollend` ends the reader's move sooner.
      if (!state.moving || (state.touchDown && state.touchMoved)) return
      // Safari ends each step of a turning wheel: the rest delay, already counting from the last scroll, decides there.
      if (WallClock.currentTimeMillis() - state.wheelAt < restAfter) return
      ended()
    })
    listen('notrecode-reader-sent', () => {
      clearProvenance()
      if (state.moving) ended()
    })

    return () => {
      if (state.timer !== undefined) clearTimeout(state.timer)
      state.timer = undefined
      this.states.delete(state)
      for (const [type, listener] of listeners) target.removeEventListener(type, listener)
    }
  }

  private clear(state: Motion): void {
    if (state.timer !== undefined) clearTimeout(state.timer)
    state.timer = undefined
    state.moving = false
    state.touchDown = false
    state.touchMoved = false
    state.wheelUntil = 0
    state.keyUntil = 0
    state.pointerDown = false
  }
}

/** The page's one tracker: what the timeline watches and what the thread view reads. */
export const scrollMotion = new ScrollMotion()
