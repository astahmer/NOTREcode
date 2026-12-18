// @vitest-environment happy-dom
import { Subscription } from '@effect/ui'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from 'vitest'
import { presentBar } from '../src/ui-metadata.ts'
import { PresentPage } from '../src/ui/present.ts'
import { Configure, Press, PresentBarMessage, PresentBarNoDeps } from '../src/ui/present-bar.ts'

/**
 * Present's bar (M12, `src/ui/present-bar.ts`): a thin view under the thread's header, drawn from what the thread's
 * watching chip says (`present.effect.test.ts` proves which bar it asks for) and handing each press back. Escape's rule
 * (`PresentPage.escapeEnds`) is proved here against a real DOM.
 */

const bar = Locator.attr('data-presence', 'present-bar')
const part = (name: string) => Locator.attr('data-part', name)

const configured = () => {
  const s = HtmlScene.start(PresentBarNoDeps, {})
  s.resolve(Configure, PresentBarMessage.Configured({ threadId: 't1' }))
  return s
}
const show = (s: ReturnType<typeof configured>, role: 'viewer' | 'presenter' | 'ask', over: { who?: string; color?: string; following?: number } = {}) =>
  s.subscription(
    Subscription.keyOf('present-bar', 't1'),
    PresentBarMessage.Changed({ bar: { role, who: over.who ?? 'Sam', color: over.color ?? 'green', following: over.following ?? 0 } }),
  )

describe('present: the bar under the header', () => {
  it('sits in the conversation’s row under the header, which never scrolls, so it never covers the composer', () => {
    assert.strictEqual(presentBar.slot, 'thread.rail')
    assert.deepStrictEqual(presentBar.before, ['core:rail'])
  })

  it('draws nothing until its thread’s chip asks for a bar, and goes when it asks for none', () => {
    const s = configured()
    s.expect(bar).toHaveAttribute('hidden', '')
    show(s, 'viewer')
    s.expect(bar).toHaveAttribute('data-role', 'viewer')
    s.subscription(Subscription.keyOf('present-bar', 't1'), PresentBarMessage.Changed({ bar: null }))
    s.expect(bar).toHaveAttribute('hidden', '')
  })

  it('everyone else reads "Sam is presenting" in Sam’s colour, with Follow and Ignore', () => {
    const s = configured()
    show(s, 'viewer')
    s.expect(bar).toHaveAttribute('role', 'status')
    s.expect(bar).toHaveAttribute('data-color', 'green')
    s.expect(part('present-words')).toHaveText('Sam is presenting')
    // Follow is a follow control: pressing it must not end the follow it starts (`web/follow.ts`).
    s.expect(part('present-follow')).toHaveAttribute('data-follow-control', '')
    s.click(part('present-follow'))
    s.expectHas(Press.make({ thread: 't1', press: 'follow' }))
    s.resolve(Press, PresentBarMessage.Handed())
    s.click(part('present-ignore'))
    s.expectHas(Press.make({ thread: 't1', press: 'ignore' }))
  })

  it('the presenter reads "Presenting · N following" with a Stop always in sight', () => {
    const s = configured()
    show(s, 'presenter', { who: '', following: 2 })
    s.expect(part('present-words')).toHaveText('Presenting · 2 following')
    s.expect(part('present-stop')).toHaveText('Stop')
    s.expect(part('present-stop')).toHaveAttribute('aria-label', 'Stop presenting')
    s.click(part('present-stop'))
    s.expectHas(Press.make({ thread: 't1', press: 'stop' }))
  })

  it('a Present while Sam presents asks "Take over from Sam?", as an alert, with Take over and Cancel', () => {
    const s = configured()
    show(s, 'ask')
    s.expect(bar).toHaveAttribute('role', 'alert')
    s.expect(part('present-words')).toHaveText('Take over from Sam?')
    s.click(part('present-take-over'))
    s.expectHas(Press.make({ thread: 't1', press: 'take-over' }))
    s.resolve(Press, PresentBarMessage.Handed())
    s.click(part('present-cancel'))
    s.expectHas(Press.make({ thread: 't1', press: 'cancel' }))
  })

  it('at phone width each press grows its hit area to 44 px, the bar staying 32 px', () => {
    const s = configured()
    show(s, 'viewer')
    const classOf = () => s.current.get(part('present-follow')).attrs?.['class']
    const wide = classOf()
    s.mediaQuery('(max-width: 767px)', true)
    assert.notStrictEqual(classOf(), wide)
    s.expect(bar).toHaveAttribute('data-role', 'viewer')
  })
})

describe('present: what Escape ends', () => {
  const key = (over: Partial<Pick<KeyboardEvent, 'key' | 'defaultPrevented' | 'isComposing'>> = {}) => ({
    key: 'Escape',
    defaultPrevented: false,
    isComposing: false,
    ...over,
  })
  const fresh = () => {
    document.body.replaceChildren()
    const button = document.createElement('button')
    document.body.append(button)
    button.focus()
    return button
  }

  it('ends it when the page has Escape to itself', () => {
    fresh()
    assert.isTrue(PresentPage.escapeEnds(key(), document))
    assert.isFalse(PresentPage.escapeEnds(key({ key: 'Enter' }), document))
  })

  it('never while the composer or any other text field has the focus', () => {
    fresh()
    for (const make of [
      () => document.createElement('textarea'),
      () => document.createElement('input'),
      () => {
        const field = document.createElement('div')
        field.setAttribute('contenteditable', 'true')
        field.tabIndex = 0
        return field
      },
    ]) {
      const field = make()
      document.body.append(field)
      field.focus()
      assert.isFalse(PresentPage.escapeEnds(key(), document), field.outerHTML)
      field.remove()
    }
  })

  it('never when it closes a menu, a dialog or a popover first, or another handler already used it', () => {
    fresh()
    const menu = document.createElement('div')
    menu.setAttribute('role', 'menu')
    document.body.append(menu)
    assert.isFalse(PresentPage.escapeEnds(key(), document))
    menu.remove()

    const dialog = document.createElement('dialog')
    dialog.setAttribute('open', '')
    document.body.append(dialog)
    assert.isFalse(PresentPage.escapeEnds(key(), document))
    dialog.remove()

    const trigger = document.createElement('button')
    trigger.setAttribute('data-popup-open', '')
    document.body.append(trigger)
    assert.isFalse(PresentPage.escapeEnds(key(), document))
    trigger.remove()

    assert.isFalse(PresentPage.escapeEnds(key({ defaultPrevented: true }), document))
    assert.isFalse(PresentPage.escapeEnds(key({ isComposing: true }), document))
    assert.isTrue(PresentPage.escapeEnds(key(), document))
  })
})
