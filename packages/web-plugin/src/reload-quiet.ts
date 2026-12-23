import { Effect } from 'effect'

/**
 * The person's input on this page, counted once for every path that reloads a page by itself: `web.reloadOnUpdate`'s
 * auto-reload (`apps/web/src/web/reload-moment.ts`) and a served page that has to reload onto its sign-in screen or onto
 * its strict boot (`plugins/web-auth/src/web/served-boot.ts`). Owner 2026-12-22, after a page reloaded mid-word: "i got a
 * page reload even tho i was typing". A reload nobody asked for never lands within `pauseAfterActivityMs` of the person's
 * last key, edit, pointer or touch, and never while the field they are in (the composer included) holds text or a file.
 */
export class ReloadQuiet {
  /** How long after the person's last key, edit, pointer or touch a reload nobody asked for holds off. */
  static readonly pauseAfterActivityMs = 10_000

  /** The longest a page that has to reload holds its update back: past this it goes, or asks. */
  static readonly longestWaitMs = 120_000

  /** The fields that hold text a reload would take: the composer keeps its draft, and `reload-moment.ts` reads which others do not. */
  static readonly fields =
    'textarea, input:not([type="checkbox"], [type="radio"], [type="range"], [type="color"], [type="file"], [type="button"], [type="submit"], [type="reset"], [type="hidden"]), [contenteditable="true"], [contenteditable=""]'

  /** Whether a field holds text: an input's value, anything else's text. */
  static readonly holdsText = (element: Element): boolean =>
    element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement ? element.value.trim() !== '' : (element.textContent ?? '').trim() !== ''

  /** An IME composition is under way: the person is mid-character. */
  static readonly isComposing = (): boolean => ReloadQuiet.composing

  /** Milliseconds since the person's last key, edit, pointer, wheel or touch (never the page's own scrolls). */
  static readonly sinceActivity = (): number => globalThis.performance.now() - ReloadQuiet.lastActivityAt

  /** The fields the person typed in that still sit on the page, before the wait began or during it. */
  static readonly typedFields = (): ReadonlyArray<Element> => {
    for (const field of ReloadQuiet.typed) if (!field.isConnected) ReloadQuiet.typed.delete(field)
    return [...ReloadQuiet.typed]
  }

  /**
   * Notes the person's activity and the fields they type in from the first call on; the page calls it once at its start, so
   * the count begins with the first frame. A page whose first call comes later (a reload path that finds no tracker) has no
   * earlier activity to read, so that one call counts as activity too: the wait starts with a pause rather than reloading
   * under the hands that are typing.
   */
  static readonly followInput = (): void => {
    if (ReloadQuiet.following) return
    ReloadQuiet.following = true
    ReloadQuiet.noteActivity()
    for (const type of ['keydown', 'pointerdown', 'wheel', 'touchstart'])
      globalThis.addEventListener(type, ReloadQuiet.noteActivity, { capture: true, passive: true })
    const noteTyped = (event: Event) => {
      ReloadQuiet.noteActivity()
      const field = event.target instanceof Element ? event.target.closest(ReloadQuiet.fields) : null
      if (field !== null) ReloadQuiet.typed.add(field)
    }
    const composeStart = () => {
      ReloadQuiet.composing = true
    }
    const composeEnd = () => {
      ReloadQuiet.composing = false
      ReloadQuiet.noteActivity()
    }
    globalThis.addEventListener('input', noteTyped, { capture: true })
    globalThis.addEventListener('compositionstart', composeStart, { capture: true })
    globalThis.addEventListener('compositionend', composeEnd, { capture: true })
  }

  /** The field the focus sits in, when it is one a person types in. */
  static readonly focusedField = (document: Document): Element | null => {
    const focus = document.activeElement
    if (!(focus instanceof Element)) return null
    return focus.closest(ReloadQuiet.fields)
  }

  /**
   * The text the focus sits in that nothing would keep: a reload drops it for good. The composer is not one of these (its
   * draft store keeps the words and the files), so a served page that has to reload waits for this one to be let go and says
   * why instead of taking it (`whenQuiet`).
   */
  static readonly focusedUnkept = (document: Document): Element | null => {
    const field = ReloadQuiet.focusedField(document)
    if (field === null || field.closest('[data-draft-kept]') !== null) return null
    return ReloadQuiet.holdsText(field) ? field : null
  }

  /**
   * Whether the composer the focus sits in holds what a reload would keep but disturb: its words, the files beside it, or an
   * upload still being read. The draft store keeps the words and the pending files, so this holds a reload only up to the
   * longest wait (`whenQuiet`); a file still being read is not kept, so it goes with the reload that follows.
   */
  static readonly focusedHolds = (document: Document): boolean => {
    const field = ReloadQuiet.focusedField(document)
    if (field === null) return false
    if (ReloadQuiet.holdsText(field)) return true
    const card = field.closest('[data-part="composer-card"]')
    if (card === null) return false
    const tray = card.querySelector('[data-part="composer-attachments"]')
    return (tray !== null && tray.children.length > 0) || card.querySelector('[aria-busy="true"]') !== null
  }

  /** Whether a reload nobody asked for may take the page now. */
  static readonly quietNow = (document: Document): boolean =>
    ReloadQuiet.sinceActivity() >= ReloadQuiet.pauseAfterActivityMs && !ReloadQuiet.focusedHolds(document)

  /**
   * Runs `reload` once the page may reload by itself, and `ifHeld` instead when it never may: a path that has to reload (a
   * session that ended, a boot that has to restart on the strict path) waits out the person's typing, and the composer's
   * draft holds it no longer than `longestWaitMs` — the draft store keeps those words, so a page nobody came back to still
   * reaches its sign-in screen. A field the draft store does not keep never gives up its words to a reload: the caller shows
   * its card or notice instead (owner 2026-12-22, and the dead end the first fix left: a half-written message in the composer
   * kept a served page from ever reaching sign-in, with nothing on screen saying why).
   */
  static readonly whenQuiet = <R>(
    reload: Effect.Effect<unknown, never, R>,
    options: { readonly ifHeld: Effect.Effect<unknown, never, R> },
  ): Effect.Effect<void, never, R> =>
    Effect.gen(function* () {
      ReloadQuiet.followInput()
      let held = 0
      while (true) {
        if (ReloadQuiet.focusedUnkept(globalThis.document) !== null) return yield* Effect.asVoid(options.ifHeld)
        const keeps = ReloadQuiet.focusedHolds(globalThis.document)
        const typing = ReloadQuiet.sinceActivity() < ReloadQuiet.pauseAfterActivityMs
        if ((!keeps && !typing) || (keeps && held >= ReloadQuiet.longestWaitMs)) return yield* Effect.asVoid(reload)
        yield* Effect.sleep('1 second')
        held += 1_000
      }
    })

  private static lastActivityAt = Number.NEGATIVE_INFINITY
  private static composing = false
  private static following = false
  private static readonly typed = new Set<Element>()

  private static readonly noteActivity = (): void => {
    ReloadQuiet.lastActivityAt = globalThis.performance.now()
  }
}
