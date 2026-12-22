import { Component, type View } from '@effect/ui'
import type { Html } from '@effect/ui/html'
import { Effect, Layer, Option, Queue, Schema, Stream } from 'effect'
import { IslandEvents, IslandParams } from './island.ts'
import { slotSource } from './page-sources.ts'
import { runAsks } from './shell-channel.ts'

/**
 * A named slot drawn by an Effect UI view (`timeline.card:<tool>`, `thread.row.badges`): each contributed item, in its
 * declared order, is the body the page's registry loaded for it, drawn as a child of the view (a second root inside the
 * first would never get its clicks), with the slot input handed over as `IslandParams`. The shell names the registry
 * once at boot (`pageSlots.provide`, `page-sources.ts`), so a plugin's view draws slots without importing the shell.
 */

class SlotItemGone extends Error {
  override readonly name = 'SlotItemGone'
}

/** The page registry's version on every registration: a view drawing slots redraws as plugin UI arrives after its first frame. */
export const registryVersions = Stream.callback<number>(queue =>
  Effect.gen(function* () {
    yield* Effect.acquireRelease(
      Effect.sync(() => slotSource().subscribe(() => Queue.offerUnsafe(queue, slotSource().version()))),
      unsubscribe => Effect.sync(unsubscribe),
    )
    return yield* Effect.never
  }),
)

/** What an item emits, decoded once: the host acts on the events it knows and drops the rest. */
const decodeEvent = Schema.decodeUnknownOption(IslandEvents)

/** One lazy child per item and input: the component loads once, and its input is its own. */
const children = new Map<string, ReturnType<typeof childOf>>()

/**
 * A load that failed (the connection dropped while the chunk was fetched) forgets its child, so the next draw (the
 * registry registers the page's plugin UI again once reconnected) loads it again instead of keeping the failure.
 */
const childOf = (key: string, slot: string, id: string, params: Readonly<Record<string, string>>) =>
  Component.lazy(`Slot:${id}`, () =>
    slotSource()
      .load(slot, id)
      .then(
        body => {
          if (body === undefined) throw new SlotItemGone(id)
          return body.component.pipe(Component.provide([Layer.succeed(IslandParams, IslandParams.of(params))]))
        },
        (error: unknown) => {
          children.delete(key)
          throw error
        },
      ),
  )

/** The child `slotItems` draws for `id` in `slot` with `params`: the same one every draw, so a scene can name it (`childEmit`). */
export const slotItemChild = (slot: string, id: string, params: Readonly<Record<string, string>>) => {
  const key = `${slot}\u0000${id}\u0000${JSON.stringify(params)}`
  const known = children.get(key)
  if (known !== undefined) return known
  const made = childOf(key, slot, id, params)
  children.set(key, made)
  return made
}

/**
 * The items contributed to `slot`, one keyed host and child each: two rows never share a child, nor its state. `inline`
 * hosts them in a `span`, inside a line of text (`markdown.inline:<scheme>`); `onEmit` takes what an item asks its host
 * for (open a panel), which a slot without it drops — but an ask of the page (`RunAsked`) always reaches the page.
 */
export const slotItems = <Msg, R = never>(
  h: Html.H<Msg>,
  options: {
    readonly slot: string
    readonly params: Readonly<Record<string, string>>
    /**
     * Input that changes while the item is drawn (a comment's text as it streams), handed over as the component's props:
     * other `params` are another child, mounted afresh, while new props update the one on screen. An item reads them from
     * `props` of its own, each optional, and one that declares none ignores them.
     */
    readonly live?: Readonly<Record<string, string>>
    readonly key: string
    /** Draw only the item with this id (a host that chose one item, such as a settings field's control). */
    readonly only?: string | undefined
    /** Leave out the items with these ids (a host's own switch turned them off): never drawn, so they read nothing. */
    readonly skip?: ReadonlyArray<string> | undefined
    readonly inline?: boolean
    readonly onEmit?: (event: IslandEvents) => Msg | undefined
    /** What an item draws while its chunk loads: the host's own rendering of the same data, never an empty box. */
    readonly pending?: () => View.Content<Msg, R>
  },
) => {
  const onEmit = options.onEmit
  const pending = options.pending
  return slotSource()
    .ordered(options.slot, options.params)
    .filter(item => (options.only === undefined || item.id === options.only) && options.skip?.includes(item.id) !== true)
    .map(item => {
      const key = `${options.key}:${item.id}`
      const child = slotItemChild(
        options.slot,
        item.id,
        options.params,
      )(h, {
        key,
        props: options.live ?? {},
        // What an item emits is decoded before the host sees it: an event it does not know is dropped. An ask of the page
        // (`RunAsked`) is not the host's to drop: the item asks something the answer outlives it for (a turn's Land, whose
        // row may go before the person answers), so it goes to the page, which asks and runs it.
        onEmit: event => {
          const decoded = Option.getOrUndefined(decodeEvent(event))
          if (decoded === undefined) return undefined
          if (decoded._tag === 'RunAsked') {
            runAsks.publish(decoded)
            return undefined
          }
          return onEmit?.(decoded)
        },
        fallback: result => {
          if (result._tag === 'Failure') return h.span.children(`${item.id} could not load: reload the page, or update the plugin.`)
          return pending === undefined ? h.span : pending()
        },
      })
      // Two branches, not `(inline ? h.span : h.div)`: a union of builders widens the child's requirements to `any`.
      return options.inline === true
        ? h.span.key(key).attr('data-slot-item', item.id).children(child)
        : h.div.key(key).attr('data-slot-item', item.id).children(child)
    })
}
