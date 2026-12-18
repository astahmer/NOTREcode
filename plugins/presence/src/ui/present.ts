import { PageCommandRuns } from '@notrecode/runtime-contracts/ui'
import { Effect, Option, Queue, Schema, Stream } from 'effect'

/**
 * Present (M12, spotlight) is this page's own state, as inspect mode is: the chip's Present and Stop, the palette's
 * Present and Stop presenting (`page.presence.present`, a `PageEvent` run) and Escape all send one `CustomEvent` on
 * `document` that every watching chip hears, and its last detail stays on `<html>`
 * (`PageCommandRuns.pageEventAttribute`), so the chip a thread opened next starts presenting there: the presenter's
 * followers follow it to that thread (`presence.whereabouts`). The lease carries it to everyone else
 * (`presence.watch { presenting }`). Outside a page every read answers "not presenting" and no change ever comes.
 *
 * The bar under a thread's header (`present-bar.ts`) is drawn from what that thread's chip says here: the chip knows the
 * thread's people, colours and follows, the bar only draws them and hands its presses back (`notre:presence.bar-press`).
 */

export const presentEvent = 'notre:presence.present'
const presentAttribute = PageCommandRuns.pageEventAttribute(presentEvent)
const Present = Schema.Struct({ on: Schema.Boolean })
const decodeKept = Schema.decodeUnknownOption(Schema.fromJsonString(Present))
const decodeDetail = Schema.decodeUnknownOption(Present)

const page = () => (typeof globalThis.document === 'undefined' ? undefined : globalThis.document)

/** Whether this page presents now. */
const now = (): boolean =>
  Option.match(decodeKept(page()?.documentElement.getAttribute(presentAttribute) ?? null), { onNone: () => false, onSome: kept => kept.on })

/** Starts or ends presenting for the whole page: every chip hears it, and the next chip to mount reads it. */
const publish = (on: boolean) =>
  Effect.sync(() => {
    const document = page()
    if (document === undefined) return
    document.documentElement.setAttribute(presentAttribute, JSON.stringify({ on }))
    document.dispatchEvent(new CustomEvent(presentEvent, { detail: { on } }))
  })

/** Each later start or end, from a chip, the palette or an agent's page command. */
const changes = Stream.callback<boolean>(queue =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const onPresent = (event: Event) => {
        if (event instanceof CustomEvent) Option.map(decodeDetail(event.detail), detail => Queue.offerUnsafe(queue, detail.on))
      }
      page()?.addEventListener(presentEvent, onPresent)
      return onPresent
    }),
    onPresent => Effect.sync(() => page()?.removeEventListener(presentEvent, onPresent)),
  ),
)

/** A field the person types in: Escape there is the field's (clearing it, closing its suggestions), never the page's. */
const textField = [
  'input:not([type="checkbox"], [type="radio"], [type="button"], [type="submit"], [type="reset"], [type="range"], [type="color"], [type="file"])',
  'textarea',
  'select',
  '[contenteditable]:not([contenteditable="false"])',
  '[role="textbox"]',
  '[role="combobox"]',
].join(', ')

/** A layer Escape closes first: a dialog, a popover (the kit's top-layer ones, and their open triggers), a menu, a list box. */
const openLayer = ['dialog[open]', '[data-popup-open]', '[role="menu"]', '[role="listbox"]', '[aria-modal="true"]'].join(', ')

const popoverOpen = (document: Document) => {
  try {
    return document.querySelector(':popover-open') !== null
  } catch {
    // A browser without the Popover API has no such layer.
    return false
  }
}

/**
 * Whether an Escape ends the presentation: only one the page has to itself. Typing in the composer (or any field), a
 * menu or a popover it closes, or a key another handler already used, keeps presenting.
 */
const escapeEnds = (event: Pick<KeyboardEvent, 'key' | 'defaultPrevented' | 'isComposing'>, document: Document): boolean => {
  if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return false
  const focused = document.activeElement
  if (focused !== null && focused.matches(textField)) return false

  return document.querySelector(openLayer) === null && !popoverOpen(document)
}

/**
 * Escape, while presenting: it ends the presentation, as it ends a follow. Listened to only while presenting, and before
 * any other handler (capture), so a menu that Escape closes is still open when it is read.
 */
const escapes = Stream.callback<void>(queue =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const onKey = (event: KeyboardEvent) => {
        const document = page()
        if (document !== undefined && escapeEnds(event, document)) Queue.offerUnsafe(queue, undefined)
      }
      page()?.addEventListener('keydown', onKey, true)
      return onKey
    }),
    onKey => Effect.sync(() => page()?.removeEventListener('keydown', onKey, true)),
  ),
)

/**
 * The bar one thread's chip asks for: someone else presents (`viewer`), this page does (`presenter`), or a Present while
 * someone else presents asks to take over (`ask`). `who` names the other presenter, `color` is their profile colour (`''`
 * for none) and `following` counts who follows the presenter.
 */
export const PresentBarState = Schema.Struct({
  role: Schema.Literals(['viewer', 'presenter', 'ask']),
  who: Schema.String,
  color: Schema.String,
  following: Schema.Number,
})
export type PresentBarState = typeof PresentBarState.Type

/** What a bar press asks of its thread's chip. */
export const BarPress = Schema.Literals(['follow', 'ignore', 'stop', 'take-over', 'cancel'])
export type BarPress = typeof BarPress.Type

const barEvent = 'notre:presence.bar'
const pressEvent = 'notre:presence.bar-press'
const barsAttribute = 'data-notre-presence-bars'
const Bars = Schema.Record(Schema.String, PresentBarState)
const decodeBars = Schema.decodeUnknownOption(Schema.fromJsonString(Bars))
const decodeThread = Schema.decodeUnknownOption(Schema.Struct({ thread: Schema.String }))
const decodePress = Schema.decodeUnknownOption(Schema.Struct({ thread: Schema.String, press: BarPress }))

const barsNow = (): Record<string, PresentBarState> => Option.getOrElse(decodeBars(page()?.documentElement.getAttribute(barsAttribute) ?? null), () => ({}))

/** The bar a thread's chip asks for now; `null` for none (nobody presents, it was ignored, or it shrank to the header). */
const barNow = (thread: string): PresentBarState | null => barsNow()[thread] ?? null

/** Sets (or, with `null`, takes down) one thread's bar; a bar already drawn hears it at once. */
const showBar = (thread: string, bar: PresentBarState | null) =>
  Effect.sync(() => {
    const document = page()
    if (document === undefined) return
    const { [thread]: _dropped, ...rest } = barsNow()
    const next = bar === null ? rest : { ...rest, [thread]: bar }
    document.documentElement.setAttribute(barsAttribute, JSON.stringify(next))
    document.dispatchEvent(new CustomEvent(barEvent, { detail: { thread } }))
  })

/**
 * A chip's hold on its thread's bar: `barShown` sets the bar it asks for now and stays open while it asks for it;
 * `barHeld` takes the bar down when the chip goes (the thread closed), so no bar outlives the chip that drew it.
 */
const barShown = (thread: string, bar: PresentBarState | null) => Stream.callback<never>(() => showBar(thread, bar))
const barHeld = (thread: string) => Stream.callback<never>(() => Effect.acquireRelease(Effect.void, () => showBar(thread, null)))

/** Each later change of one thread's bar. */
const barChanges = (thread: string) =>
  Stream.callback<PresentBarState | null>(queue =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const onBar = (event: Event) => {
          if (!(event instanceof CustomEvent)) return
          if (Option.exists(decodeThread(event.detail), detail => detail.thread === thread)) Queue.offerUnsafe(queue, barNow(thread))
        }
        page()?.addEventListener(barEvent, onBar)
        return onBar
      }),
      onBar => Effect.sync(() => page()?.removeEventListener(barEvent, onBar)),
    ),
  )

/** A press on a thread's bar, handed to that thread's chip. */
const pressBar = (thread: string, press: BarPress) =>
  Effect.sync(() => {
    page()?.dispatchEvent(new CustomEvent(pressEvent, { detail: { thread, press } }))
  })

/** Each press on one thread's bar. */
const barPresses = (thread: string) =>
  Stream.callback<BarPress>(queue =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const onPress = (event: Event) => {
          if (!(event instanceof CustomEvent)) return
          Option.map(
            Option.filter(decodePress(event.detail), detail => detail.thread === thread),
            detail => Queue.offerUnsafe(queue, detail.press),
          )
        }
        page()?.addEventListener(pressEvent, onPress)
        return onPress
      }),
      onPress => Effect.sync(() => page()?.removeEventListener(pressEvent, onPress)),
    ),
  )

export const PresentPage = { now, publish, changes, escapes, escapeEnds, barNow, showBar, barShown, barHeld, barChanges, pressBar, barPresses }
