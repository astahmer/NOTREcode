import { PageCommandRuns } from '@notrecode/runtime-contracts/ui'
import { Effect, Option, Queue, Schema, Stream } from 'effect'

/**
 * Present (M12, spotlight) is this page's own state, as inspect mode is: the chip's Present and Stop, the palette's
 * Present and Stop presenting (`page.presence.present`, a `PageEvent` run) and Escape all send one `CustomEvent` on
 * `document` that every watching chip hears, and its last detail stays on `<html>`
 * (`PageCommandRuns.pageEventAttribute`), so the chip a thread opened next starts presenting there: the presenter's
 * followers follow it to that thread (`presence.whereabouts`). The lease carries it to everyone else
 * (`presence.watch { presenting }`). Outside a page every read answers "not presenting" and no change ever comes.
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

/** Escape, while presenting: it ends the presentation, as it ends a follow. Listened to only while presenting. */
const escapes = Stream.callback<void>(queue =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const onKey = (event: KeyboardEvent) => {
        if (event.key === 'Escape') Queue.offerUnsafe(queue, undefined)
      }
      page()?.addEventListener('keydown', onKey)
      return onKey
    }),
    onKey => Effect.sync(() => page()?.removeEventListener('keydown', onKey)),
  ),
)

export const PresentPage = { now, publish, changes, escapes }
