import { Component, Mount } from '@effect/ui'
import { Effect, Schema, Stream } from 'effect'
import type { ConversationState } from './conversation-state.ts'

interface ConversationScrollAnchorTarget {
  readonly key: string
  readonly offset: number
}

export interface ConversationScrollSnapshot extends ConversationScrollAnchorTarget {
  readonly fallbacks?: ReadonlyArray<ConversationScrollAnchorTarget>
}

export interface ConversationScrollStep {
  readonly depth: number
  readonly layout: string
  readonly hold?: boolean | undefined
}

export interface ConversationScrollBox {
  readonly top: number
  readonly bottom: number
}

export interface ConversationScrollEntry {
  getAttribute(name: string): string | null
  getBoundingClientRect(): ConversationScrollBox
}

export interface ConversationScrollElement {
  scrollTop: number
  readonly scrollHeight: number
  readonly clientHeight: number
  readonly parentElement: ConversationScrollElement | null
  getBoundingClientRect(): ConversationScrollBox
}

export interface ConversationScrollDocument {
  readonly scrollingElement: ConversationScrollElement | null
  readonly documentElement: ConversationScrollElement
  readonly defaultView: {
    getComputedStyle(element: ConversationScrollElement): { readonly overflowY: string | undefined }
  } | null
}

export interface ConversationScrollNode {
  readonly ownerDocument: ConversationScrollDocument
  readonly parentElement: ConversationScrollElement | null
  querySelectorAll(selector: string): ArrayLike<ConversationScrollEntry>
}

export type ConversationScrollAction = 'restore' | 'measure'

// oxlint-disable-next-line antislop/no-export-bag -- the conversation scrolling seam: the conversation view and its focus, key and scroll tests share the anchor capture, restore, margin and interruption helpers
export const conversationScrollAction = (previous: ConversationScrollStep, next: ConversationScrollStep): ConversationScrollAction =>
  next.depth > previous.depth ? 'restore' : 'measure'

export const conversationScrollParentOf = (node: ConversationScrollNode): ConversationScrollElement => {
  const document = node.ownerDocument
  const view = document.defaultView
  let current = node.parentElement
  while (current !== null) {
    const style = view?.getComputedStyle(current)
    if (style !== undefined && /(auto|scroll|overlay)/u.test(style.overflowY ?? '') && current.scrollHeight > current.clientHeight + 1) {
      return current
    }
    current = current.parentElement
  }
  return document.scrollingElement ?? document.documentElement
}

const viewportTopOf = (scroller: ConversationScrollElement, document: ConversationScrollDocument): number =>
  scroller === document.scrollingElement ? 0 : scroller.getBoundingClientRect().top

const ANCHOR_SELECTOR = '[data-pr-conversation-anchor]'
const ANCHOR_ATTRIBUTE = 'data-pr-conversation-anchor'

export const captureConversationAnchor = (node: ConversationScrollNode): ConversationScrollSnapshot | null => {
  const document = node.ownerDocument
  const scroller = conversationScrollParentOf(node)
  const entries = node.querySelectorAll(ANCHOR_SELECTOR)
  if (entries.length === 0) {
    return null
  }
  const top = viewportTopOf(scroller, document)
  let low = 0
  let high = entries.length - 1
  let found = entries.length - 1
  while (low <= high) {
    const middle = (low + high) >> 1
    const entry = entries[middle]
    if (entry === undefined) {
      break
    }
    if (entry.getBoundingClientRect().bottom <= top + 1) {
      low = middle + 1
    } else {
      found = middle
      high = middle - 1
    }
  }
  const anchor = entries[found]
  const key = anchor?.getAttribute(ANCHOR_ATTRIBUTE) ?? null
  if (anchor === undefined || key === null) {
    return null
  }
  const offset = anchor.getBoundingClientRect().top - top
  const kind = anchor.getAttribute('data-pr-conversation-row')
  if (kind === null || kind === 'Remark') {
    return { key, offset }
  }
  const fallbacks: Array<ConversationScrollAnchorTarget> = []
  for (let index = found + 1; index < entries.length && fallbacks.length < 3; index += 1) {
    const next = entries[index]
    const nextKey = next?.getAttribute(ANCHOR_ATTRIBUTE) ?? null
    if (next === undefined || nextKey === null) {
      continue
    }
    fallbacks.push({ key: nextKey, offset: next.getBoundingClientRect().top - top })
  }
  return fallbacks.length === 0 ? { key, offset } : { key, offset, fallbacks }
}

const anchorOf = (node: ConversationScrollNode, key: string): ConversationScrollEntry | null => {
  const entries = node.querySelectorAll(ANCHOR_SELECTOR)
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index]
    if (entry?.getAttribute(ANCHOR_ATTRIBUTE) === key) {
      return entry
    }
  }
  return null
}

const foundAnchorOf = (
  node: ConversationScrollNode,
  snapshot: ConversationScrollSnapshot,
): { readonly anchor: ConversationScrollEntry; readonly offset: number } | null => {
  const direct = anchorOf(node, snapshot.key)
  if (direct !== null) {
    return { anchor: direct, offset: snapshot.offset }
  }
  for (const fallback of snapshot.fallbacks ?? []) {
    const anchor = anchorOf(node, fallback.key)
    if (anchor !== null) {
      return { anchor, offset: fallback.offset }
    }
  }
  return null
}

export const restoreConversationAnchor = (node: ConversationScrollNode, snapshot: ConversationScrollSnapshot): boolean => {
  const document = node.ownerDocument
  const found = foundAnchorOf(node, snapshot)
  if (found === null) {
    return false
  }
  const scroller = conversationScrollParentOf(node)
  const top = viewportTopOf(scroller, document)
  const current = found.anchor.getBoundingClientRect().top - top
  const delta = current - found.offset
  if (Math.abs(delta) > 0.5) {
    scroller.scrollTop += delta
  }
  return true
}

interface ConversationEntryElement {
  getAttribute(name: string): string | null
}

export const conversationEntryFocusTarget = (target: unknown): target is ConversationEntryElement => {
  if (typeof target !== 'object' || target === null || !('getAttribute' in target)) {
    return false
  }
  const getAttribute = target.getAttribute
  return typeof getAttribute === 'function' && getAttribute.call(target, 'data-pr-conversation-entry') !== null
}

const scrollKeys: ReadonlySet<string> = new Set(['ArrowDown', 'ArrowUp', 'PageDown', 'PageUp', 'Home', 'End', ' '])

export const conversationScrollKeyInterrupts = (key: string): boolean => scrollKeys.has(key)

export const conversationScrollMarginOf = (headerHeight: number, gap = 8): number => Math.max(0, Math.ceil(headerHeight)) + gap

const isHtmlElement = (node: Element | null): node is HTMLElement => node !== null && 'style' in node

interface ConversationScrollHeader {
  getBoundingClientRect(): { readonly height: number }
}

export interface ConversationScrollMarginContainer {
  readonly style: { setProperty(name: string, value: string): void }
  querySelector(selector: string): ConversationScrollHeader | null
}

interface HeaderResizeObserver {
  observe(target: ConversationScrollHeader): void
  disconnect(): void
}

const updateConversationScrollMargin = (container: ConversationScrollMarginContainer | null): void => {
  const header = container?.querySelector('[data-panel-header]') ?? null
  const margin = conversationScrollMarginOf(header?.getBoundingClientRect().height ?? 0)
  container?.style.setProperty('--pr-conversation-scroll-margin', `${margin}px`)
}

export const followConversationScrollMargin = (container: ConversationScrollMarginContainer | null): (() => void) => {
  updateConversationScrollMargin(container)
  const header = container?.querySelector('[data-panel-header]') ?? null
  if (container === null || header === null || typeof ResizeObserver === 'undefined') {
    return () => undefined
  }
  const observer: HeaderResizeObserver = new ResizeObserver(() => updateConversationScrollMargin(container))
  observer.observe(header)
  return () => observer.disconnect()
}

export const conversationScrollLayoutKey = (conversation: ConversationState): string =>
  JSON.stringify([
    conversation.choice.order,
    conversation.choice.filters['bots'] === true,
    conversation.choice.filters['resolved'] === true,
    conversation.choice.filters['events'] === true,
    conversation.showAll,
    conversation.revealed,
    conversation.touchedHere,
  ])

export const ConversationScrollAnchor = Mount.make(
  'ConversationScrollAnchor',
  { args: { activity: Schema.Any, layout: Schema.String, depth: Schema.Int, hold: Schema.optionalKey(Schema.Boolean) } },
  (node: HTMLElement, args, changes) =>
    Effect.gen(function* () {
      const document = node.ownerDocument
      const view = document.defaultView
      const containerNode = node.closest('[data-pr-cockpit]')
      const headerContainer = isHtmlElement(containerNode) ? containerNode : null
      const stopFollowingHeader = followConversationScrollMargin(headerContainer)
      const updateScrollMargin = () => updateConversationScrollMargin(headerContainer)
      view?.addEventListener('resize', updateScrollMargin)
      let snapshot: ConversationScrollSnapshot | null = captureConversationAnchor(node)
      let previous: ConversationScrollStep = { depth: args.depth, layout: args.layout }
      let scanFrame: number | null = null
      let correctionFrame: number | null = null
      let correctionGeneration = 0
      let correcting = false
      let disposed = false
      const requestFrame = (run: () => void): number | null => {
        if (view !== null) {
          return view.requestAnimationFrame(run)
        }
        queueMicrotask(run)
        return null
      }
      const cancelScan = () => {
        if (scanFrame !== null && view !== null) {
          view.cancelAnimationFrame(scanFrame)
        }
        scanFrame = null
      }
      const cancelCorrection = () => {
        correctionGeneration += 1
        correcting = false
        if (correctionFrame !== null && view !== null) {
          view.cancelAnimationFrame(correctionFrame)
        }
        correctionFrame = null
      }
      const scanNow = () => {
        if (!disposed && !correcting) {
          snapshot = captureConversationAnchor(node)
        }
      }
      const scanSoon = () => {
        if (disposed || correcting || scanFrame !== null) {
          return
        }
        const frame = requestFrame(() => {
          if (scanFrame === frame) {
            scanFrame = null
          }
          scanNow()
        })
        scanFrame = frame
      }
      const startCorrection = () => {
        cancelScan()
        cancelCorrection()
        if (conversationEntryFocusTarget(document.activeElement)) {
          scanNow()
          return
        }
        correcting = true
        // oxlint-disable-next-line antislop/no-passthrough-variable -- snapshot: correctionGeneration moves when a new scan corrects, and this step must stop
        const generation = correctionGeneration
        const step = (remaining: number) => {
          if (disposed || generation !== correctionGeneration) {
            return
          }
          if (snapshot === null) {
            correcting = false
            correctionFrame = null
            scanNow()
            return
          }
          restoreConversationAnchor(node, snapshot)
          if (remaining <= 0) {
            correcting = false
            correctionFrame = null
            scanNow()
            return
          }
          correctionFrame = requestFrame(() => {
            correctionFrame = null
            step(remaining - 1)
          })
        }
        step(6)
      }
      const onScroll = () => scanSoon()
      const onClickCapture = () => scanNow()
      const onLayoutEvent = () => scanSoon()
      const onFocusIn = (event: FocusEvent) => {
        if (conversationEntryFocusTarget(event.target)) {
          cancelCorrection()
          scanSoon()
          return
        }
        scanSoon()
      }
      const onUserScrollIntent = () => {
        if (!correcting) {
          return
        }
        cancelCorrection()
        scanSoon()
      }
      const onKeyDown = (event: KeyboardEvent) => {
        if (conversationScrollKeyInterrupts(event.key)) {
          onUserScrollIntent()
        }
      }
      document.addEventListener('scroll', onScroll, { capture: true, passive: true })
      document.addEventListener('wheel', onUserScrollIntent, { capture: true, passive: true })
      document.addEventListener('touchstart', onUserScrollIntent, { capture: true, passive: true })
      document.addEventListener('touchmove', onUserScrollIntent, { capture: true, passive: true })
      document.addEventListener('pointerdown', onUserScrollIntent, { capture: true, passive: true })
      document.addEventListener('mousedown', onUserScrollIntent, { capture: true, passive: true })
      document.addEventListener('keydown', onKeyDown, true)
      node.addEventListener('click', onClickCapture, true)
      node.addEventListener('click', onLayoutEvent)
      node.addEventListener('keyup', onLayoutEvent)
      node.addEventListener('input', onLayoutEvent)
      node.addEventListener('focusin', onFocusIn)
      node.addEventListener('focusout', onLayoutEvent)
      view?.addEventListener('resize', onLayoutEvent)
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          disposed = true
          document.removeEventListener('scroll', onScroll, true)
          document.removeEventListener('wheel', onUserScrollIntent, true)
          document.removeEventListener('touchstart', onUserScrollIntent, true)
          document.removeEventListener('touchmove', onUserScrollIntent, true)
          document.removeEventListener('pointerdown', onUserScrollIntent, true)
          document.removeEventListener('mousedown', onUserScrollIntent, true)
          document.removeEventListener('keydown', onKeyDown, true)
          node.removeEventListener('click', onClickCapture, true)
          node.removeEventListener('click', onLayoutEvent)
          node.removeEventListener('keyup', onLayoutEvent)
          node.removeEventListener('input', onLayoutEvent)
          node.removeEventListener('focusin', onFocusIn)
          node.removeEventListener('focusout', onLayoutEvent)
          view?.removeEventListener('resize', onLayoutEvent)
          view?.removeEventListener('resize', updateScrollMargin)
          stopFollowingHeader()
          headerContainer?.style.removeProperty('--pr-conversation-scroll-margin')
          cancelScan()
          cancelCorrection()
        }),
      )
      yield* Stream.runForEach(changes, next =>
        Effect.sync(() => {
          const action = conversationScrollAction(previous, next)
          previous = { depth: next.depth, layout: next.layout }
          if (next.hold === true) {
            cancelCorrection()
            scanSoon()
            return
          }
          if (action === 'restore') {
            startCorrection()
            return
          }
          scanSoon()
        }),
      )

      return Component.noop
    }),
)
