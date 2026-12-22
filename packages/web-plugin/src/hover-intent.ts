import { Subscription } from '@effect/ui'
import type { PreviewCard } from '@effect/ui-kit'
import { Duration, Effect, Queue, Schema, Stream } from 'effect'

/**
 * One hover card shared by a list of items (Linear's sidebar, VS Code's activity bar peek, GitHub's hovercards): it opens
 * once the pointer rests on an item, follows the pointer to a neighbour at once while it is open, and lingers a moment
 * after the pointer leaves, so crossing a gap or the next item never closes and reopens it.
 */
export const HoverIntent = Schema.Struct({
  /** The item the pointer or keyboard focus is on (`''` none). */
  pointing: Schema.String,
  /** The item whose card is open (`''` none). */
  open: Schema.String,
})
export type HoverIntent = typeof HoverIntent.Type

const idle: HoverIntent = { pointing: '', open: '' }

let previewCard: typeof PreviewCard | undefined

/** ui-kit's card, fetched while the pointer rests (the sidebar and status bar are on every page, their cards are not). */
const loadPreviewCard = Effect.tryPromise(() => import('@effect/ui-kit/PreviewCard')).pipe(
  Effect.map(module => {
    previewCard = module.PreviewCard
  }),
  Effect.ignore,
)

/**
 * Emits `message` when the mouse moves outside the elements `selector` matches. `mouseleave` alone misses two ways out: a
 * browser sends none for an item that moved out from under a still pointer (a list that re-sorts), and an item that
 * keyboard focus opened was never entered. `mousemove` is a real move: scrolling under a still pointer sends none.
 */
const movedOff = <Message>(selector: string, message: Message) =>
  Stream.callback<Message>(queue =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const page = globalThis.document
        const moved = (event: MouseEvent) => {
          if (!(event.target instanceof Element && event.target.closest(selector) !== null)) Queue.offerUnsafe(queue, message)
        }
        page.addEventListener('mousemove', moved, { capture: true, passive: true })
        return () => page.removeEventListener('mousemove', moved, { capture: true })
      }),
      unlisten => Effect.sync(unlisten),
    ).pipe(Effect.andThen(Effect.never)),
  )

export const hoverIntent = {
  idle,
  /** The pointer came onto an item: an open card follows it there, a closed one waits for the rest. */
  pointed: (state: HoverIntent, id: string): HoverIntent => ({ pointing: id, open: state.open === '' ? '' : id }),
  /** Keyboard focus came onto an item: its card opens at once, as a focused trigger's does. */
  focused: (id: string): HoverIntent => ({ pointing: id, open: id }),
  /** The pointer left an item: the card stays open for the linger, in case it lands on a neighbour or the card. */
  left: (state: HoverIntent, id: string): HoverIntent => (state.pointing === id ? { pointing: '', open: state.open } : state),
  /** The pointer rested on the item it still points at: its card opens. */
  rested: (state: HoverIntent, id: string): HoverIntent => (state.pointing === id ? { pointing: id, open: id } : state),
  closed: (): HoverIntent => idle,
  /** The card to draw an open item with, once a rest loaded it (`rested` waits for it): nothing before. */
  previewCard: () => previewCard,
  /** What a rest waits for: a scene that rests by message loads it first. */
  loadPreviewCard,
  /**
   * Two timers and a watch: `<key>-rest` opens the card of an item the pointer stayed on, once the card's chunk is in too,
   * `<key>-linger` closes an open card nothing points at any more. Both are keyed by the item, so moving on restarts them.
   * `<key>-off` tells a list whose items move or take focus that the mouse is no longer on the pointed one (`item` selects it).
   */
  subscriptions: <Rested, Closed, Left = never>(options: {
    readonly key: string
    readonly state: HoverIntent
    readonly rested: (id: string) => Rested
    readonly closed: () => Closed
    readonly off?: { readonly item: (id: string) => string; readonly left: (id: string) => Left }
    readonly restMillis?: number
    readonly lingerMillis?: number
  }) => {
    const { off } = options
    const after = <Message>(millis: number, message: Message) => Stream.fromEffect(Effect.sleep(Duration.millis(millis)).pipe(Effect.as(message)))
    return [
      options.state.pointing !== '' && options.state.open === ''
        ? Subscription.make(`${options.key}-rest`, options.state.pointing, id =>
            Stream.fromEffect(
              Effect.all([Effect.sleep(Duration.millis(options.restMillis ?? 450)), loadPreviewCard], { concurrency: 2, discard: true }).pipe(
                Effect.as(options.rested(id)),
              ),
            ),
          )
        : false,
      options.state.pointing === '' && options.state.open !== ''
        ? Subscription.make(`${options.key}-linger`, options.state.open, () => after(options.lingerMillis ?? 150, options.closed()))
        : false,
      off !== undefined && options.state.pointing !== ''
        ? Subscription.make(`${options.key}-off`, options.state.pointing, id => movedOff(off.item(id), off.left(id)))
        : false,
    ] as const
  },
}
