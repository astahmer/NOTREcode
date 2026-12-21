import type { DraftEvent } from '../contracts.ts'

/**
 * When a thread's composer is shared, and where the other people's carets are (plan invite-collab C7).
 *
 * This module is the pure half: the rule that decides whether the field binds to the thread's composer draft, and the
 * fold of `drafts.watch`'s ephemeral `Cursor` elements. The drawing half is `cursor-overlay.ts`, which loads only once a
 * thread is actually shared; a lone user never pays for it.
 */

/** A caret moves faster than this; ten announcements a second is already more than a viewer can follow. */
export const cursorIntervalMillis = 120

/** A caret nobody has moved for this long is gone: the tab closed, the network dropped, the person left. */
const cursorStaleMillis = 30_000

/** One watch entry from `presence.changed`, as the binding reads it. */
export interface CursorWatcher {
  readonly participant: string
  readonly kind: string
  readonly name: string | null
  readonly stale: boolean
  /** Set on this page's own entry while its person is Invisible (presence M75). */
  readonly invisible?: boolean | undefined
}

/**
 * Whether the composer binds to the thread's shared draft: two different people watch it, this page among them. The
 * same person in two tabs is one participant (their own heartbeats collapse), an agent run is not a co-editor, and a
 * stale watcher no longer counts. Requiring this page in the listing makes a broker without presence stay local. A
 * person who chose Invisible stays local too: nobody sees her, so neither her caret nor her draft may reach them.
 */
export const shouldShare = (watchers: ReadonlyArray<CursorWatcher>, self: string): boolean => {
  if (watchers.some(watcher => watcher.participant === self && watcher.invisible === true)) return false
  const people = new Set(watchers.filter(watcher => !watcher.stale && watcher.kind !== 'agent').map(watcher => watcher.participant))
  return people.has(self) && people.size >= 2
}

/** The presence view the composer binds on: who watches the thread. */
export interface SharedPresence {
  readonly watchers: ReadonlyArray<CursorWatcher>
  /**
   * This page's person as `watchers` names them, when presence says (PR #82 review 2, point 3): on a thread another
   * installation hosts, that installation's key for them rather than the page's bare id.
   */
  readonly you?: string | undefined
}

/** One folded caret: the participant and tab it belongs to, and the anchors as the client sent them. */
interface FoldedCursor {
  readonly participant: { readonly id: string; readonly kind: string }
  readonly session: string
  readonly anchor: string | null
  readonly head: string | null
  readonly at: number
}

/** Folded carets, one per participant and tab: a person can have several tabs open, each with its own caret. */
export type CursorState = ReadonlyArray<FoldedCursor>

/** A caret's announcement is too old to be one once it is 30 s behind the reader's clock. */
const expired = (at: number, now: number): boolean => now - at >= cursorStaleMillis

/**
 * Folds one `drafts.watch` element into the caret state: a `Cursor` adds or moves one caret, a null anchor removes exactly
 * that tab's caret, and anything more than 30 s old is dropped. The expiry covers the event as well as the state: a
 * replay, or a blur that arrives after the caret it names, is not news. `event` is undefined for a redraw, which applies
 * the expiry without new input.
 */
export const foldCursors = (state: CursorState, event: DraftEvent | undefined, now: number): CursorState => {
  const alive = state.filter(cursor => !expired(cursor.at, now))
  if (event === undefined || event._tag !== 'Cursor') return alive
  if (expired(event.at, now)) return alive
  const sameTab = (cursor: FoldedCursor) => cursor.participant.id === event.participant.id && cursor.session === event.session
  // The stream can reach this page out of order: an event older than the caret it names says nothing new about that tab.
  // An equal timestamp is not older, so two events in the same millisecond keep the order they arrived in.
  const current = alive.find(sameTab)
  if (current !== undefined && event.at < current.at) return alive
  const rest = alive.filter(cursor => !sameTab(cursor))
  if (event.anchor === null) return rest
  return [...rest, { participant: event.participant, session: event.session, anchor: event.anchor, head: event.head, at: event.at }]
}

/** One caret resolved against the local document: `index` is the offset in the shared text, null when it cannot be placed. */
export interface Caret {
  readonly participant: { readonly id: string; readonly kind: string }
  readonly session: string
  readonly at: number
  readonly index: number | null
}

/** The name and palette entry a caret is drawn with; the palette has three entries, as `participants.resolve` does. */
export interface CursorProfile {
  readonly name: string
  readonly color: 'cobalt' | 'green' | 'ink'
}
