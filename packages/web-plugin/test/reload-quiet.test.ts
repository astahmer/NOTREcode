// @vitest-environment happy-dom
import { assert, describe, it } from '@effect/vitest'
import { Effect, Fiber } from 'effect'
import { TestClock } from 'effect/testing'
import { ReloadQuiet } from '../src/reload-quiet.ts'

/**
 * A page that has to reload by itself (a session that ended, a strict boot): it waits out the person's typing, holds a
 * composer draft no longer than the longest wait, and never drops the words of a field the draft store does not keep
 * (owner 2026-12-22: a half-written message kept a served page from ever reaching sign-in, with nothing on screen saying
 * why).
 */
const composer = (markup = '<div id="editor" data-draft-kept="" contenteditable="true">half a message</div>') =>
  `<div data-part="composer-card"><div data-part="composer-attachments"></div>${markup}</div>`

describe('a page that has to reload by itself', () => {
  it.effect('reloads through a composer draft once the longest wait passes, so a session that ended still reaches sign-in', () =>
    Effect.gen(function* () {
      document.body.innerHTML = composer()
      document.getElementById('editor')?.focus()
      const reloaded: Array<string> = []
      const held: Array<string> = []
      const fiber = yield* Effect.forkChild(
        ReloadQuiet.whenQuiet(
          Effect.sync(() => void reloaded.push('reload')),
          { ifHeld: Effect.sync(() => void held.push('held')) },
        ),
      )
      yield* TestClock.adjust('121 seconds')
      yield* Fiber.join(fiber)
      assert.deepStrictEqual(held, [], 'the composer holds no notice: its words are kept')
      assert.deepStrictEqual(reloaded, ['reload'], 'the wait ends: the page reloads onto its sign-in screen')
    }),
  )

  it.effect('never drops the words of a field the draft store does not keep: it says why instead of reloading', () =>
    Effect.gen(function* () {
      document.body.innerHTML = composer('<input id="rename" type="text" value="typed, not kept">')
      const rename = document.getElementById('rename')
      if (!(rename instanceof HTMLInputElement)) return assert.fail('the field is drawn')
      rename.focus()
      const reloaded: Array<string> = []
      const held: Array<string> = []
      const fiber = yield* Effect.forkChild(
        ReloadQuiet.whenQuiet(
          Effect.sync(() => void reloaded.push('reload')),
          { ifHeld: Effect.sync(() => void held.push('held')) },
        ),
      )
      yield* TestClock.adjust('10 minutes')
      yield* Fiber.join(fiber)
      assert.deepStrictEqual(reloaded, [], 'a reload never lands on that field, however long the page waits')
      assert.deepStrictEqual(held, ['held'], 'the page says why, with the way out')
    }),
  )
})
