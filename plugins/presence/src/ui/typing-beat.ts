import { Command, Component, Mount, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { composerEditorTag } from '@notrecode/web-plugin/composer'
import { Clock, Effect, Queue, Ref, Schema, Stream } from 'effect'
import { presenceTyping } from '../contracts.ts'

/**
 * The composer says its person types (plan §8.1): drawn inside the thread composer's form (`thread.composer.binder`),
 * this hidden item listens to the field's own edits and sends `presence.typing`. It reads keystrokes, not the draft, so
 * the others see "is typing" before a draft is shared, and it never reads the text. One call starts it, one renewal
 * every half window keeps it, and a send (Enter, the Send button) or an emptied field ends it at once; a quiet field
 * lets it lapse on the server. Nothing runs until a key is pressed; a refused call (a viewer who may not type here)
 * stops it for good.
 */

export const TypingBeatMessage = UiSchema.TaggedEnum({ Configured: { threadId: Schema.String } })

/** What the field did: an edit with text left, an edit that emptied it, or a send. */
export type Keystroke = 'edit' | 'empty' | 'send'

/** What this composer last told the server: whether it types, when it said so, and how often to say it again. */
export interface Beat {
  readonly typing: boolean
  readonly sentAt: number
  readonly renewMillis: number
  /** The server refused once: this composer says nothing more. */
  readonly muted: boolean
}

/** Before the server answers with its window, renew every two and a half seconds: half the default five. */
export const firstBeat: Beat = { typing: false, sentAt: 0, renewMillis: 2_500, muted: false }

/** The call a keystroke makes (`send`, null for none) and what the composer then knows. */
export interface BeatStep {
  readonly send: boolean | null
  readonly beat: Beat
}

/**
 * The call a keystroke makes, if any: the first edit starts typing, an edit within the half window is quiet, a later
 * one renews, and a send or an emptied field stops it once.
 */
export const nextBeat = (beat: Beat, keystroke: Keystroke, now: number): BeatStep => {
  if (beat.muted) return { send: null, beat }
  if (keystroke === 'edit') {
    if (beat.typing && now - beat.sentAt < beat.renewMillis) return { send: null, beat }
    return { send: true, beat: { ...beat, typing: true, sentAt: now } }
  }
  if (!beat.typing) return { send: null, beat }
  return { send: false, beat: { ...beat, typing: false, sentAt: now } }
}

/** The composer's thread, read once: another thread is another item, keyed by its params. */
export class Configure extends Command.Service<Configure>()('presence-typing-beat/Configure', { args: {}, success: TypingBeatMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const params = yield* IslandParams

      return () => Effect.succeed(TypingBeatMessage.Configured({ threadId: params.threadId ?? '' }))
    }),
  )
}

/** The field's text, read only to know whether an edit emptied it: the editor answers `value`, else its text. */
const isEmpty = (field: Element) => {
  const text = 'value' in field && typeof field.value === 'string' ? field.value : (field.textContent ?? '')
  return text.trim() === ''
}

/** Listens to the field of the form this element is drawn in, for as long as the element is on the page. */
export const TypingBeat = Mount.makeStream('PresenceTypingBeat', { args: { threadId: Schema.String } }, (element: Element, { threadId }) =>
  Stream.callback<never, never, KernelClient>(() =>
    Effect.gen(function* () {
      const form = element.closest('form')
      const field = form?.querySelector(composerEditorTag) ?? null
      // Drawn outside a composer form there is nothing to listen to.
      if (form === null || field === null) return yield* Effect.never
      const client = yield* KernelClient
      const keystrokes = yield* Queue.unbounded<Keystroke>()
      const beat = yield* Ref.make(firstBeat)

      // The field's `input` is a person's edit; a shared draft's remote edit sets the value without one.
      const onInput = () => void Queue.offerUnsafe(keystrokes, isEmpty(field) ? 'empty' : 'edit')
      const onKey = (event: Event) => {
        if (event instanceof KeyboardEvent && event.key === 'Enter' && !event.shiftKey && !event.isComposing) Queue.offerUnsafe(keystrokes, 'send')
      }
      const onSubmit = () => void Queue.offerUnsafe(keystrokes, 'send')
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          field.addEventListener('input', onInput)
          field.addEventListener('keydown', onKey)
          form.addEventListener('submit', onSubmit)
        }),
        () =>
          Effect.sync(() => {
            field.removeEventListener('input', onInput)
            field.removeEventListener('keydown', onKey)
            form.removeEventListener('submit', onSubmit)
          }),
      )

      const say = (typing: boolean) =>
        client.invoke(presenceTyping, { thread: threadId, typing }).pipe(
          Effect.flatMap(answer => Ref.update(beat, current => ({ ...current, renewMillis: Math.max(500, answer.typingMillis / 2) }))),
          // Presence is a courtesy: a refusal mutes this composer, never the send.
          Effect.catchCause(() => Ref.update(beat, current => ({ ...current, muted: true }))),
        )
      // Leaving the thread mid-word ends the flag rather than leaving it to lapse.
      yield* Effect.addFinalizer(() => Effect.flatMap(Ref.get(beat), current => (current.typing && !current.muted ? say(false) : Effect.void)))

      return yield* Stream.fromQueue(keystrokes).pipe(
        Stream.runForEach(keystroke =>
          Effect.gen(function* () {
            const now = yield* Clock.currentTimeMillis
            const next = nextBeat(yield* Ref.get(beat), keystroke, now)
            yield* Ref.set(beat, next.beat)
            if (next.send !== null) yield* say(next.send)
          }),
        ),
      )
    }),
  ),
)

/** The publisher without its services: what a scene test drives. */
export const TypingBeatNoDeps = Html.component({
  name: 'PresenceTypingBeat',
  model: Schema.String,
  message: TypingBeatMessage,
  events: IslandEvents,
}).make({
  init: $ => $.set('').run(Configure.make()),
  update: { Configured: ($, { threadId }) => $.set(threadId) },
  view: (h, threadId) => {
    const host = h.span.attr('data-part', 'typing-beat').attr('hidden', '')
    if (threadId === '') return host
    return host.attr('data-thread', threadId).onMount(TypingBeat({ threadId }).pipe(Mount.map(() => Component.noop)))
  },
})

export default {
  component: TypingBeatNoDeps.pipe(Component.provide([Configure.layer], { local: true })),
  events: IslandEvents,
} satisfies IslandModule
