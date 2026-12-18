// @vitest-environment happy-dom
import { assert, describe, it } from '@effect/vitest'
import { Effect, Fiber, Stream } from 'effect'
import { keystrokesOf } from '../src/ui/typing-beat.ts'

/**
 * What the composer's typing beat hears from its field (plan §8.1): a person's edit, and a field emptied by a send. The
 * Send, Queue and Steer buttons sit outside the composer's form and the composer clears the field by setting its value,
 * so a send reaches the beat as the field turning empty (`data-empty`), with no `input` and no `submit`. What each
 * keystroke then sends is `typing-line.effect.test.ts`. Focus leaving the field is a blur, which ends typing too.
 */

const fieldIn = () => {
  const form = document.createElement('form')
  const field = document.createElement('div')
  field.dataset.empty = 'true'
  form.append(field)
  document.body.append(form)
  return { form, field }
}

/** The reader is listening once its fiber has run to its first wait: a few turns of the scheduler, no clock. */
const listening = Effect.repeat(Effect.yieldNow, { times: 4 })

const type = (field: HTMLElement, text: string) => {
  field.textContent = text
  field.dataset.empty = text === '' ? 'true' : 'false'
  field.dispatchEvent(new InputEvent('input', { bubbles: true }))
}

describe('the composer typing beat', () => {
  it.live('hears an edit, and a send by a button that empties the field with no input event', () =>
    Effect.gen(function* () {
      const { form, field } = fieldIn()
      const heard = yield* Effect.forkChild(Stream.runCollect(keystrokesOf(field).pipe(Stream.take(3))))
      yield* listening

      type(field, 'Shall we')
      type(field, 'Shall we pair')
      // Send: the composer sets the field's value to '' and redraws it, which marks it empty and sends no input.
      field.textContent = ''
      field.dataset.empty = 'true'

      assert.deepStrictEqual(yield* Fiber.join(heard), ['edit', 'edit', 'empty'])
      form.remove()
    }),
  )

  it.live('hears an emptied field once, and nothing from a remote edit that leaves text', () =>
    Effect.gen(function* () {
      const { form, field } = fieldIn()
      const heard = yield* Effect.forkChild(Stream.runCollect(keystrokesOf(field).pipe(Stream.take(2))))
      yield* listening

      // A shared draft's remote edit sets the value: text, no input event, nothing heard.
      field.textContent = 'from Bea'
      field.dataset.empty = 'false'
      type(field, 'from Bea and me')
      // Select all and delete: the input event and the mark both say empty; the beat stops once either way.
      type(field, '')

      assert.deepStrictEqual(yield* Fiber.join(heard), ['edit', 'empty'])
      form.remove()
    }),
  )

  it.live('hears focus leaving the field as a blur, and nothing from focus moving inside it', () =>
    Effect.gen(function* () {
      const { form, field } = fieldIn()
      const inner = document.createElement('span')
      const elsewhere = document.createElement('button')
      field.append(inner)
      document.body.append(elsewhere)
      const heard = yield* Effect.forkChild(Stream.runCollect(keystrokesOf(field).pipe(Stream.take(2))))
      yield* listening

      type(field, 'Shall we')
      // The editor moves focus to its own part: still typing.
      field.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: inner }))
      // Another control (or another tab, no related target) takes focus: typing ends.
      field.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: elsewhere }))

      assert.deepStrictEqual(yield* Fiber.join(heard), ['edit', 'blur'])
      form.remove()
      elsewhere.remove()
    }),
  )
})
