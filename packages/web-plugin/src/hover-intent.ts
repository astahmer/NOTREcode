import { Subscription } from '@effect/ui'
import type { PreviewCard } from '@effect/ui-kit'
import { Duration, Effect, Schema, Stream } from 'effect'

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
   * The two timers: `<key>-rest` opens the card of an item the pointer stayed on, once the card's chunk is in too,
   * `<key>-linger` closes an open card nothing points at any more. Both are keyed by the item, so moving on restarts them.
   */
  subscriptions: <Rested, Closed>(options: {
    readonly key: string
    readonly state: HoverIntent
    readonly rested: (id: string) => Rested
    readonly closed: () => Closed
    readonly restMillis?: number
    readonly lingerMillis?: number
  }) => {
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
    ] as const
  },
}
