/**
 * When the composer's `@` and `/` list is first wanted: most messages mention nothing, so the list's chunk
 * (`mention-composer.ts`, with its rows, reads and keys) loads on the first draft that could ask for it or the first `+`
 * press, not with the field. A draft restored with a reference already asks, so its tokens draw as references.
 */
import { Effect, Option, Queue, Stream } from 'effect'
import { composerFieldIn } from '@notrecode/threads/web/composer-field'
import { composerMenuOpens, composerRequest } from '@notrecode/web-plugin/composer-requests'
import type { Host } from '@notrecode/threads/web/mention-composer'

/** Whether a draft could ask for the list: a mention anywhere, or a slash command at its start. */
const mayAskForMentions = (draft: string) => draft.includes('@') || draft.startsWith('/')

/**
 * Waits until the composer around `host` first wants its list; never for a host with no field. A `+` pressed meanwhile
 * is pressed again once this wait lets go of the menu, so the list that binds next opens for it (`composerMenuOpens`).
 */
export const mentionsAsked = (host: Host): Effect.Effect<void> =>
  Effect.suspend(() => {
    const form = host.element.parentElement?.querySelector('form') ?? null
    const field = form === null ? null : composerFieldIn(form)
    if (!(host.element instanceof HTMLElement) || field === null) return Effect.never
    const menuId = host.element.dataset.menuId ?? 'mentions'
    const drafted = Stream.callback<'drafted'>(queue =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const onInput = () => (mayAskForMentions(field.value) ? Queue.offerUnsafe(queue, 'drafted') : undefined)
          field.addEventListener('input', onInput)
          onInput()
          return onInput
        }),
        onInput => Effect.sync(() => field.removeEventListener('input', onInput)),
      ),
    )
    const pressed = composerMenuOpens(menuId).pipe(Stream.map(() => 'pressed' as const))
    return Stream.runHead(Stream.merge(drafted, pressed)).pipe(
      Effect.flatMap(asked => Effect.sync(() => (Option.getOrUndefined(asked) === 'pressed' ? composerRequest({ _tag: 'OpenCommands', menuId }) : undefined))),
    )
  })

/** The list bound to `host` from the moment it is first wanted (`mentionsAsked`). */
export const mentionsWhenAsked = (host: Host) =>
  Stream.unwrap(
    mentionsAsked(host).pipe(
      Effect.andThen(Effect.promise(() => import('./mention-composer.ts'))),
      Effect.map(widget => widget.compose(host)),
    ),
  )
