import { saveBeforeReload } from '@notrecode/web-plugin/reload-save'

/**
 * When a page that `web.reloadOnUpdate` lets reload onto a newer build does it (owner 2026-12-19: "auto-reload the page
 * instead of showing a notification, only when needed"). A reload keeps the address, the layout and the composer's draft
 * (`data-draft-kept`); it loses an open dialog, menu or popover, the text of any other field the person typed in, an IME
 * composition, playing media, the gesture under way and, in a long transcript, the reading position. So only a tab the
 * person left (hidden, or its window lost focus) reloads by itself, once it sat `awayPauseMs` without input and nothing is
 * open or playing: Slack and Linear update a background client the same way. A tab in front of the person never reloads
 * itself, however long they read without touching it (megacook 2026-12-19, all three seats: a pause is no proof they
 * stopped reading; VS Code and Chrome show a pending update instead). The "Reload to update" card takes over when a
 * field they typed in still holds text, when the wait runs past `longestWaitMs`, or when this tab already reloaded for an
 * update a moment ago (a server still answering the old contract would otherwise reload it in a loop).
 * A newer build found on coming back from a drop is the exception (owner 2026-12-20: "the reconnect must reload the page
 * if the web build changed while down"): the person just watched the page lose its server, so the tab reloads in front
 * of them too, at once, unless it would lose text, an open overlay or a gesture.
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
  /** Milliseconds since the person's last key, edit, pointer, wheel or touch (never the page's own scrolls); counted from the start of the wait. */
  readonly sinceActivity: number
  /** A field the person typed in (not the draft-keeping composer) still holds text a reload would drop. */
  readonly unkeptText: boolean
  /** This tab reloaded for an update less than `loopGuardMs` ago. */
  readonly reloadedRecently: boolean
  /** Milliseconds since this wait began. */
  readonly waited: number
  /** The newer build was found when the connection came back from a drop. */
  readonly afterOutage: boolean
}

/** A person who left a tab this long without input is not coming back mid-gesture. */
const awayPauseMs = 60_000
/** Past this, a page that never went quiet asks instead of holding the update back silently. */
const longestWaitMs = 120_000
const loopGuardMs = 60_000

const decide = (quiet: PageQuiet): ReloadVerdict => {
  if (quiet.unkeptText || quiet.reloadedRecently) return 'ask'
  const blocked = quiet.overlayOpen || quiet.busy || (!quiet.afterOutage && (!quiet.away || quiet.sinceActivity < awayPauseMs))
  if (!blocked) return 'now'
  return quiet.waited >= longestWaitMs ? 'ask' : 'wait'
}

const overlays = '[role="dialog"], [role="alertdialog"], dialog[open], [role="menu"], [role="listbox"], [popover]'
const fields =
  'textarea, input:not([type="checkbox"], [type="radio"], [type="range"], [type="color"], [type="file"], [type="button"], [type="submit"], [type="reset"], [type="hidden"]), [contenteditable="true"], [contenteditable=""]'
const reloadedAtKey = 'notrecode:update-reload-at'

let lastActivityAt = Number.NEGATIVE_INFINITY
let composing = false
let following = false
const edited = new Set<Element>()

const noteActivity = () => {
  lastActivityAt = globalThis.performance.now()
}

/** Notes the person's activity and the fields they type in from the first call on; every call counts as activity, so a wait starts with one pause. */
const followInput = (): void => {
  noteActivity()
  if (following) return
  following = true
  for (const type of ['keydown', 'pointerdown', 'wheel', 'touchstart']) globalThis.addEventListener(type, noteActivity, { capture: true, passive: true })
  const typed = (event: Event) => {
    noteActivity()
    const field = event.target instanceof Element ? event.target.closest(fields) : null
    if (field !== null) edited.add(field)
  }
  const composeStart = () => {
    composing = true
  }
  const composeEnd = () => {
    composing = false
    noteActivity()
  }
  globalThis.addEventListener('input', typed, { capture: true })
  globalThis.addEventListener('compositionstart', composeStart, { capture: true })
  globalThis.addEventListener('compositionend', composeEnd, { capture: true })
}

const shown = (element: Element) =>
  typeof element.checkVisibility === 'function' ? element.checkVisibility({ visibilityProperty: true, opacityProperty: true }) : true

const holdsText = (element: Element) =>
  element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement ? element.value.trim() !== '' : (element.textContent ?? '').trim() !== ''

const unkept = (field: Element) => field.closest('[data-draft-kept]') === null && holdsText(field)

const playing = (document: Document) => [...document.querySelectorAll('audio, video')].some(media => media instanceof HTMLMediaElement && !media.paused)

const reloadedAt = () => Number(globalThis.sessionStorage.getItem(reloadedAtKey) ?? Number.NEGATIVE_INFINITY)

/** The page as `decide` reads it now: `startedAt` is when the wait began (`performance.now()`), `wallClockMs` the time now. */
const read = (options: { readonly document: Document; readonly startedAt: number; readonly wallClockMs: number; readonly afterOutage: boolean }): PageQuiet => {
  for (const field of edited) if (!field.isConnected) edited.delete(field)
  const now = globalThis.performance.now()
  return {
    away: options.document.visibilityState === 'hidden' || !options.document.hasFocus(),
    overlayOpen: [...options.document.querySelectorAll(overlays)].some(shown),
    busy: composing || playing(options.document),
    sinceActivity: now - lastActivityAt,
    unkeptText: [...edited].some(unkept),
    reloadedRecently: options.wallClockMs - reloadedAt() < loopGuardMs,
    waited: now - options.startedAt,
    afterOutage: options.afterOutage,
  }
}

/** Reloads onto the newer build, noting it so a reload that lands on the same skew asks instead of looping. */
const reload = (options: { readonly wallClockMs: number }): void => {
  saveBeforeReload()
  globalThis.sessionStorage.setItem(reloadedAtKey, String(options.wallClockMs))
  globalThis.location.reload()
}

export const ReloadMoment = { decide, read, followInput, reload, saveBeforeReload, awayPauseMs, longestWaitMs }
