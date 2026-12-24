import { ReloadQuiet } from '@notrecode/web-plugin/reload-quiet'
import { saveBeforeReload } from '@notrecode/web-plugin/reload-save'

/**
 * When a page that `web.reloadOnUpdate` lets reload onto a newer build does it (owner 2026-12-19: "auto-reload the page
 * instead of showing a notification, only when needed"). A reload keeps the address, the layout and the composer's draft
 * (`data-draft-kept`); it loses an open dialog, menu or popover, the text of any other field the person typed in, an IME
 * composition, playing media, the gesture under way and, in a long transcript, the reading position. So only a tab the
 * person left (hidden, or its window lost focus) reloads by itself, once it sat `awayPauseMs` without input and nothing is
 * open or playing: Slack and Linear update a background client the same way. A tab in front of the person never reloads
 * itself while they work in it, however long they read without touching it (megacook 2026-12-19, all three seats: a pause
 * is no proof they stopped reading; VS Code and Chrome show a pending update instead). The "Reload to update" card takes
 * over when a field they typed in still holds text, when the wait runs past `longestWaitMs`, or when this tab already
 * reloaded for an update a moment ago (a server still answering the old contract would otherwise reload it in a loop).
 * A newer build found on coming back from a drop is the exception (owner 2026-12-20: "the reconnect must reload the page
 * if the web build changed while down"): the person just watched the page lose its server, so the tab reloads in front of
 * them too, at once. At once is still never under their hands (owner 2026-12-22: "i got a page reload even tho i was
 * typing"): not within `pauseAfterActivityMs` of their last key, edit, pointer or touch, and not while the field they are
 * in, the composer included, holds text or an attachment (`reload-quiet.ts`). The page waits those 10 s out and then
 * reloads, and past `longestWaitMs` the card asks instead of holding the update back forever.
 * A page that has drawn no arrangement yet reloads at once: its reads are refused, so it is empty and nothing of the
 * person's is on it to protect. A second refusal right after that reload asks, as any other.
 */
export type ReloadVerdict = 'now' | 'wait' | 'ask'

/** What decides the moment, read off the page: plain data, so the decision is a pure function a test drives. */
export interface PageQuiet {
  /** The tab is hidden or its window lost focus: the person is elsewhere. */
  readonly away: boolean
  /** A visible dialog, menu, list popup or popover. */
  readonly overlayOpen: boolean
  /** An IME composition under way or media playing. */
  readonly busy: boolean
  /** Milliseconds since the person's last key, edit, pointer, wheel or touch (never the page's own scrolls). */
  readonly sinceActivity: number
  /** A field the person typed in (not the draft-keeping composer) still holds text a reload would drop. */
  readonly unkeptText: boolean
  /** The field the focus sits in holds text or, in the composer, a file: a reload would land under their hands. */
  readonly focusedHolds: boolean
  /** This tab reloaded for an update less than `loopGuardMs` ago. */
  readonly reloadedRecently: boolean
  /** Milliseconds since this wait began. */
  readonly waited: number
  /** The newer build was found when the connection came back from a drop. */
  readonly afterOutage: boolean
  /** No arrangement was drawn yet: the person looks at an empty page. */
  readonly nothingDrawn: boolean
}

/** A person who left a tab this long without input is not coming back mid-gesture. */
const awayPauseMs = 60_000
/** Past this, a page that never went quiet asks instead of holding the update back silently. */
const longestWaitMs = ReloadQuiet.longestWaitMs
const loopGuardMs = 60_000

/**
 * A tab the person left reloads once it sat quiet. A tab in front of them reloads at once after a drop, but never within
 * the pause of a keystroke: the wait then comes back a second later. The composer its focus sits in holds that reload only
 * while they are there and only up to the longest wait — the draft store keeps their words, and a tab they walked away from
 * must not wait on a half-written message forever (owner 2026-12-22, the dead end the first fix left: it ended on the card).
 */
const decide = (quiet: PageQuiet): ReloadVerdict => {
  if (quiet.unkeptText || quiet.reloadedRecently) return 'ask'
  if (quiet.nothingDrawn) return 'now'
  const keptDraftHolds = !quiet.away && quiet.focusedHolds && quiet.sinceActivity < longestWaitMs
  const typing = quiet.sinceActivity < ReloadQuiet.pauseAfterActivityMs
  const blocked = quiet.overlayOpen || quiet.busy || keptDraftHolds || (quiet.afterOutage ? typing : !quiet.away || quiet.sinceActivity < awayPauseMs)
  if (!blocked) return 'now'
  return quiet.waited >= longestWaitMs ? 'ask' : 'wait'
}

const overlays = '[role="dialog"], [role="alertdialog"], dialog[open], [role="menu"], [role="listbox"], [popover]'
const reloadedAtKey = 'notrecode:update-reload-at'

const shown = (element: Element) =>
  typeof element.checkVisibility === 'function' ? element.checkVisibility({ visibilityProperty: true, opacityProperty: true }) : true

const unkept = (field: Element) => field.closest('[data-draft-kept]') === null && ReloadQuiet.holdsText(field)

const playing = (document: Document) => [...document.querySelectorAll('audio, video')].some(media => media instanceof HTMLMediaElement && !media.paused)

const reloadedAt = () => Number(globalThis.sessionStorage.getItem(reloadedAtKey) ?? Number.NEGATIVE_INFINITY)

/** The page as `decide` reads it now: `startedAt` is when the wait began (`performance.now()`), `wallClockMs` the time now. */
const read = (options: {
  readonly document: Document
  readonly startedAt: number
  readonly wallClockMs: number
  readonly afterOutage: boolean
  readonly nothingDrawn: boolean
}): PageQuiet => {
  const now = globalThis.performance.now()
  return {
    away: options.document.visibilityState === 'hidden' || !options.document.hasFocus(),
    overlayOpen: [...options.document.querySelectorAll(overlays)].some(shown),
    busy: ReloadQuiet.isComposing() || playing(options.document),
    sinceActivity: ReloadQuiet.sinceActivity(),
    unkeptText: ReloadQuiet.typedFields().some(unkept),
    focusedHolds: ReloadQuiet.focusedHolds(options.document),
    reloadedRecently: options.wallClockMs - reloadedAt() < loopGuardMs,
    waited: now - options.startedAt,
    afterOutage: options.afterOutage,
    nothingDrawn: options.nothingDrawn,
  }
}

/** Reloads onto the newer build, noting it so a reload that lands on the same skew asks instead of looping. */
const reload = (options: { readonly wallClockMs: number }): void => {
  saveBeforeReload()
  globalThis.sessionStorage.setItem(reloadedAtKey, String(options.wallClockMs))
  globalThis.location.reload()
}

export const ReloadMoment = {
  decide,
  read,
  followInput: ReloadQuiet.followInput,
  reload,
  saveBeforeReload,
  awayPauseMs,
  longestWaitMs,
  pauseAfterActivityMs: ReloadQuiet.pauseAfterActivityMs,
}
