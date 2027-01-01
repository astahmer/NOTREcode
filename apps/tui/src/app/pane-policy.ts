import type { Rect } from '../render/screen.ts'
import type { Focus } from './model.ts'

/**
 * Which panes a size draws, and where: the pure policy behind the layout, shared by the view, the mouse hit-testing and
 * the dispatch, so a key never lands on a pane the frame did not draw. A terminal too narrow for the pair gets one
 * full-width pane instead of a squeezed one, and Zoom widens what the user is in and remembers the split.
 */
type PaneMode = 'split' | 'threads' | 'transcript'

/**
 * What the person asked for: `auto` follows the width, `split` a pair, `threads` the list alone, `transcript` the thread
 * alone. An explicit `split` below the threshold falls back to `transcript`; only `threads` hides the transcript.
 */
export type PaneIntent = 'auto' | 'split' | 'threads' | 'transcript'

interface PaneSize {
  readonly width: number
  readonly height: number
}

interface PaneRequest {
  readonly size: PaneSize
  readonly intent: PaneIntent
  readonly focus: Focus
  /** The rows the composer's own text needs, from the merged layout: the policy never reads the draft itself. */
  readonly composerHeight: number
  /** The rows the status line takes under the composer: 1 (default), or 2 for a look's two footer rows. */
  readonly statusHeight?: number
}

/** Where each region goes, and the focus the frame can actually give a key. */
export interface PaneFrame {
  readonly tooSmall: boolean
  readonly mode: PaneMode
  readonly focus: Focus
  readonly sidebar: Rect | null
  readonly timeline: Rect
  readonly composer: Rect
  readonly status: Rect
}

const zero: Rect = { x: 0, y: 0, width: 0, height: 0 }

const minimums: PaneSize = { width: 40, height: 10 }

/** From this width a pair fits; below it one pane takes the width (`plans/31-deferred.md`, chunk C). */
const splitWidth = 80

const sidebarWidth = (width: number): number => (width >= 120 ? 32 : 24)

/** The split the width allows, whatever was asked for: enough for two panes, or the transcript alone. */
const fit = (size: PaneSize, intent: PaneIntent): PaneMode => {
  if (intent === 'threads') return 'threads'
  if (intent === 'transcript') return 'transcript'
  return size.width >= splitWidth ? 'split' : 'transcript'
}

/**
 * The focus the drawn frame can hand a key: the threads list takes it while it is full width, and a request for the
 * sidebar goes to the composer when the width left no room for it.
 */
const visibleFocus = (mode: PaneMode, focus: Focus): Focus => {
  if (mode === 'threads') return 'sidebar'
  if (mode === 'transcript' && focus === 'sidebar') return 'composer'
  return focus
}

const resolve = (request: PaneRequest): PaneFrame => {
  const width = request.size.width
  const height = request.size.height
  if (width < minimums.width || height < minimums.height)
    return {
      tooSmall: true,
      mode: 'transcript',
      focus: 'composer',
      sidebar: null,
      timeline: zero,
      composer: zero,
      status: { x: 0, y: Math.max(0, height - 1), width, height: Math.min(1, height) },
    }
  const mode = fit(request.size, request.intent)
  const focus = visibleFocus(mode, request.focus)
  const below = mode === 'threads' ? 1 : Math.max(1, Math.min(2, request.statusHeight ?? 1))
  const status: Rect = { x: 0, y: height - below, width, height: below }
  if (mode === 'threads') return { tooSmall: false, mode, focus, sidebar: { x: 0, y: 0, width, height: height - 1 }, timeline: zero, composer: zero, status }
  const side = mode === 'split' ? sidebarWidth(width) : 0
  const mainWidth = width - side
  const rows = Math.min(8, Math.max(3, request.composerHeight), Math.max(3, Math.floor((height - below) / 2)))
  const composer: Rect = { x: side, y: height - below - rows, width: mainWidth, height: rows }
  const timeline: Rect = { x: side, y: 0, width: mainWidth, height: height - below - rows }
  return { tooSmall: false, mode, focus, sidebar: side > 0 ? { x: 0, y: 0, width: side, height: height - below } : null, timeline, composer, status }
}

/**
 * The pane swap `ctrl+b` runs: widening what the user is in (the list from the sidebar, the thread from anywhere else),
 * and going back to the split the width allows. `auto` is the memory, so a zoomed pane grows back into the pair.
 */
const toggle = (current: { readonly mode: PaneMode; readonly focus: Focus; readonly width: number }): PaneIntent =>
  current.mode === 'split'
    ? current.focus === 'sidebar'
      ? 'threads'
      : 'transcript'
    : current.mode === 'transcript' && current.width < splitWidth
      ? 'threads'
      : 'auto'

/** What shows the threads list for a search, a chip or the palette: the split when it fits, the list alone otherwise. */
const revealSidebar = (mode: PaneMode): PaneIntent => (mode === 'split' ? 'auto' : 'threads')

/** Where a cell is; shared by the view's hit regions and the layout's own bounds. */
const contains = (rect: Rect | null, x: number, y: number) => rect !== null && x >= rect.x && x < rect.x + rect.width && y >= rect.y && y < rect.y + rect.height

export class PanePolicy {
  static readonly minimums = minimums
  static readonly splitWidth = splitWidth
  static readonly fit = fit
  static readonly resolve = resolve
  static readonly toggle = toggle
  static readonly revealSidebar = revealSidebar
  static readonly visibleFocus = visibleFocus
  static readonly contains = contains
}
