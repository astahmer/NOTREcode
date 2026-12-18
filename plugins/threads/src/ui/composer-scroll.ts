import { Mount } from '@effect/ui'
import { Effect, Schema, Stream } from 'effect'

/**
 * Where each thread's field was scrolled: a tab switch draws the thread's composer anew, and its long draft came back
 * scrolled to the top (owner 2026-12-18). Kept for this page only, as the browser keeps a textarea's own scroll.
 */
const positions = new Map<string, number>()

/**
 * Follows the field's scroll for the thread it writes to and puts it back when the field is drawn again for that
 * thread. The draft can land after the mount, so a position the field cannot reach yet waits for its content, until
 * the person scrolls, types or presses there first.
 */
const KeepScroll = Mount.makeStream('KeepComposerScroll', { args: { threadId: Schema.String } }, (field: HTMLElement, args, changes) =>
  Stream.callback<never>(() =>
    Effect.gen(function* () {
      let threadId = args.threadId
      let pending: number | null = positions.get(threadId) ?? null
      const restore = () => {
        if (pending === null || field.scrollHeight - field.clientHeight < pending) return
        field.scrollTop = pending
        pending = null
      }
      const onScroll = () => {
        if (pending === null) positions.set(threadId, field.scrollTop)
      }
      const onPerson = () => {
        pending = null
      }
      const content = new MutationObserver(restore)
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          field.addEventListener('scroll', onScroll, { passive: true })
          field.addEventListener('wheel', onPerson, { passive: true })
          field.addEventListener('pointerdown', onPerson)
          field.addEventListener('keydown', onPerson)
          content.observe(field, { childList: true, subtree: true, characterData: true })
          restore()
        }),
        () =>
          Effect.sync(() => {
            content.disconnect()
            field.removeEventListener('scroll', onScroll)
            field.removeEventListener('wheel', onPerson)
            field.removeEventListener('pointerdown', onPerson)
            field.removeEventListener('keydown', onPerson)
          }),
      )
      return yield* Stream.runForEach(changes, next =>
        Effect.sync(() => {
          if (next.threadId === threadId) return
          threadId = next.threadId
          pending = positions.get(threadId) ?? null
          restore()
        }),
      ).pipe(Effect.andThen(Effect.never))
    }),
  ),
)

export class ComposerScroll {
  static readonly keep = KeepScroll
}
