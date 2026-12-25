// @vitest-environment happy-dom
import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { RowFold } from '../src/row-fold.ts'

/** A stack row's line as the rows draw it: its fold, its words, a cut text that takes the focus, and controls of its own. */
const drawn = () => {
  RowFold.watch(document)
  document.body.innerHTML =
    '<div data-row-fold><button id="fold" aria-expanded="false"><span></span></button><span id="word">Goal</span><span id="text" tabindex="0">Ship it</span><button id="other">Remind</button><a id="link" href="#x"><span id="in-link">Open</span></a></div>'
  const at = (id: string) => document.getElementById(id) ?? document.body
  const pressed = { fold: 0, other: 0 }
  at('fold').addEventListener('click', () => {
    pressed.fold += 1
    at('fold').setAttribute('aria-expanded', String(at('fold').getAttribute('aria-expanded') !== 'true'))
  })
  at('other').addEventListener('click', () => {
    pressed.other += 1
  })
  return { at, pressed }
}

/** Owner 2026-12-25: the whole row opens and closes it, except its own buttons and links. */
describe('a press on a stack row', () => {
  it.effect('a press on the words presses the fold once, and its own buttons and links keep theirs', () =>
    Effect.sync(() => {
      const { at, pressed } = drawn()
      at('word').click()
      assert.deepStrictEqual(pressed, { fold: 1, other: 0 })
      at('fold').click()
      assert.deepStrictEqual(pressed, { fold: 2, other: 0 }, 'the fold itself is pressed once')
      at('other').click()
      at('in-link').click()
      assert.deepStrictEqual(pressed, { fold: 2, other: 1 })
      RowFold.watch(document)
      at('word').click()
      assert.strictEqual(pressed.fold, 3, 'a page that starts twice still presses once')
    }),
  )

  it.effect('a press that ends a selection of the text only selects', () =>
    Effect.sync(() => {
      const { at, pressed } = drawn()
      document.getSelection()?.selectAllChildren(at('text'))
      at('text').click()
      assert.strictEqual(pressed.fold, 0)
      document.getSelection()?.removeAllRanges()
      at('text').click()
      assert.strictEqual(pressed.fold, 1)
    }),
  )

  it.effect('the cut text keeps the focus when the row opens and gives it up when it folds', () =>
    Effect.sync(() => {
      const { at } = drawn()
      at('text').focus()
      at('text').click()
      assert.strictEqual(document.activeElement, at('text'))
      at('text').click()
      assert.notStrictEqual(document.activeElement, at('text'))
    }),
  )
})
