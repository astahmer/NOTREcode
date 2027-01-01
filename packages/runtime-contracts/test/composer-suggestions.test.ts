import { assert, describe, it } from '@effect/vitest'
import { Schema } from 'effect'
import { type ComposerOffer, ComposerSuggestions } from '../src/composer-suggestions.ts'
import { UiContribution } from '../src/ui-contribution.ts'

/**
 * Text a plugin offers inside the composer (the t3code port of "suggest next prompt", and the as-you-type completion
 * built on the same seam): declared as data, shown only while it still fits, taken with Tab or →, left with Escape.
 */

const next = {
  _tag: 'ComposerSuggestion',
  plugin: 'next-prompt',
  id: 'next',
  offers: 'empty',
  query: { operation: 'next-prompt.read', input: { threadId: '{threadId}', runId: '{runId}', limit: 1 } },
  text: 'text',
}
const completion = {
  _tag: 'ComposerSuggestion',
  plugin: 'complete',
  id: 'words',
  offers: 'typing',
  query: { operation: 'complete.read', input: { draft: '{draft}' } },
}

const idle = { threadId: 't1', runId: 'r1', draft: '', busy: false }
const offer = (fields: Partial<ComposerOffer>): ComposerOffer => ({
  source: 'next-prompt.next',
  offers: 'empty',
  for: 't1 r1',
  text: 'Run the tests',
  ...fields,
})
const press = (key: string, fields: Partial<{ shift: boolean; alt: boolean; ctrl: boolean; meta: boolean; composing: boolean }> = {}) => ({
  key,
  shift: false,
  alt: false,
  ctrl: false,
  meta: false,
  composing: false,
  ...fields,
})

describe('ComposerSuggestions', () => {
  it('decodes the declarations among every contribution and is a UiContribution itself', () => {
    const found = ComposerSuggestions.of([
      next,
      completion,
      { _tag: 'PanelKind', plugin: 'x', id: 'y', title: 'Y' },
      { _tag: 'ComposerSuggestion', plugin: 'bad' },
    ])
    assert.deepStrictEqual(
      found.map(each => `${each.plugin}.${each.id}:${each.offers}`),
      ['next-prompt.next:empty', 'complete.words:typing'],
    )
    assert.strictEqual(Schema.decodeUnknownSync(UiContribution)(next)._tag, 'ComposerSuggestion')
  })

  it('asks for a message in the empty field of an idle thread, and for what follows the words typed', () => {
    assert.deepStrictEqual(ComposerSuggestions.ask(idle), { offers: 'empty', for: 't1 r1' })
    assert.strictEqual(ComposerSuggestions.ask({ ...idle, busy: true }), null)
    assert.strictEqual(ComposerSuggestions.ask({ ...idle, threadId: '' }), null)
    assert.strictEqual(ComposerSuggestions.ask({ ...idle, draft: '   ' }), null)
    assert.deepStrictEqual(ComposerSuggestions.ask({ ...idle, draft: 'fix the', busy: true }), { offers: 'typing', for: 'fix the' })
  })

  it('keeps a completion while the person types its first letters, and drops it when they type something else', () => {
    const shown = offer({ offers: 'typing', for: 'fix the', text: ' failing test' })
    const typed = (draft: string) => ComposerSuggestions.current({ offer: shown, ask: ComposerSuggestions.ask({ ...idle, draft }), dismissed: '' })
    assert.deepStrictEqual(typed('fix the fai'), { ...shown, for: 'fix the fai', text: 'ling test' })
    assert.strictEqual(typed('fix the faz'), null)
    assert.strictEqual(typed('fix the failing test'), null)
    assert.strictEqual(typed('fix th'), null)
    assert.strictEqual(ComposerSuggestions.current({ offer: shown, ask: ComposerSuggestions.ask({ ...idle, draft: 'fix the f' }), dismissed: ComposerSuggestions.keyOf(shown) }), null)
  })

  it("fills the query's placeholders and reads the text where the declaration says", () => {
    const [empty, typing] = ComposerSuggestions.of([next, completion])
    if (empty === undefined || typing === undefined) return assert.fail('both declarations decode')
    assert.deepStrictEqual(ComposerSuggestions.inputOf(empty, idle), { threadId: 't1', runId: 'r1', limit: 1 })
    assert.deepStrictEqual(ComposerSuggestions.inputOf(typing, { ...idle, draft: 'fix the' }), { draft: 'fix the' })
    assert.strictEqual(ComposerSuggestions.textOf(empty, { text: '  Run the tests \n' }), 'Run the tests')
    assert.strictEqual(ComposerSuggestions.textOf(empty, { other: 'x' }), '')
    // A completion keeps the space that joins it to the last word.
    assert.strictEqual(ComposerSuggestions.textOf(typing, ' failing test  '), ' failing test')
  })

  it('shows an offer only while it answers what the field asks and the person did not leave it', () => {
    const shown = offer({})
    const ask = ComposerSuggestions.ask(idle)
    assert.strictEqual(ComposerSuggestions.current({ offer: shown, ask, dismissed: '' }), shown)
    // The next turn, or a word typed, asks something else.
    assert.strictEqual(ComposerSuggestions.current({ offer: shown, ask: ComposerSuggestions.ask({ ...idle, runId: 'r2' }), dismissed: '' }), null)
    assert.strictEqual(ComposerSuggestions.current({ offer: shown, ask: ComposerSuggestions.ask({ ...idle, draft: 'h' }), dismissed: '' }), null)
    assert.strictEqual(ComposerSuggestions.current({ offer: shown, ask, dismissed: ComposerSuggestions.keyOf(shown) }), null)
    assert.strictEqual(ComposerSuggestions.current({ offer: offer({ text: '' }), ask, dismissed: '' }), null)
    // An idle composer asks the same after every turn: Escape hid one prediction, a newer one shows.
    const newer = offer({ text: 'add a test' })
    assert.strictEqual(ComposerSuggestions.current({ offer: newer, ask, dismissed: ComposerSuggestions.keyOf(shown) }), newer)
  })

  it('draws nothing while an IME composes or the @ or / list is open, and a completion only at the end', () => {
    const base = { draft: '', caretAtEnd: true, composing: false, menuOpen: false }
    assert.isTrue(ComposerSuggestions.drawn({ ...base, offer: offer({}) }))
    assert.isFalse(ComposerSuggestions.drawn({ ...base, offer: offer({}), composing: true }))
    assert.isFalse(ComposerSuggestions.drawn({ ...base, offer: offer({}), menuOpen: true }))
    assert.isFalse(ComposerSuggestions.drawn({ ...base, offer: offer({}), draft: 'x' }))
    const typing = offer({ offers: 'typing', for: 'fix the', text: ' failing test' })
    assert.isTrue(ComposerSuggestions.drawn({ ...base, offer: typing, draft: 'fix the' }))
    assert.isFalse(ComposerSuggestions.drawn({ ...base, offer: typing, draft: 'fix the', caretAtEnd: false }))
    assert.isFalse(ComposerSuggestions.drawn({ ...base, offer: typing, draft: 'fix th' }))
  })

  it('takes the offer as the draft: the whole message, or the completion after the words', () => {
    assert.strictEqual(ComposerSuggestions.accept('', offer({})), 'Run the tests')
    assert.strictEqual(ComposerSuggestions.accept('fix the', offer({ offers: 'typing', for: 'fix the', text: ' failing test' })), 'fix the failing test')
  })

  it('takes one word of the offer at a time, with the space before it', () => {
    const rest = offer({ offers: 'typing', for: 'fix the', text: ' failing test, please' })
    assert.strictEqual(ComposerSuggestions.acceptWord('fix the', rest), 'fix the failing')
    assert.strictEqual(ComposerSuggestions.acceptWord('fix the failing', offer({ offers: 'typing', for: 'fix the failing', text: ' test, please' })), 'fix the failing test')
    assert.strictEqual(ComposerSuggestions.acceptWord('fix the failing test', offer({ offers: 'typing', for: 'fix the failing test', text: ', please' })), 'fix the failing test,')
    assert.strictEqual(ComposerSuggestions.acceptWord('', offer({})), 'Run')
  })

  it('Tab or → takes a drawn offer, Ctrl/Cmd+→ one word, and Escape leaves it; a modifier, an IME or no drawn offer leaves the key alone', () => {
    assert.strictEqual(ComposerSuggestions.keyAction(press('Tab'), true), 'accept')
    assert.strictEqual(ComposerSuggestions.keyAction(press('ArrowRight'), true), 'accept')
    assert.strictEqual(ComposerSuggestions.keyAction(press('Escape'), true), 'dismiss')
    assert.strictEqual(ComposerSuggestions.keyAction(press('Tab'), false), null)
    assert.strictEqual(ComposerSuggestions.keyAction(press('Tab', { shift: true }), true), null)
    assert.strictEqual(ComposerSuggestions.keyAction(press('ArrowRight', { meta: true }), true), 'word')
    assert.strictEqual(ComposerSuggestions.keyAction(press('ArrowRight', { ctrl: true }), true), 'word')
    assert.strictEqual(ComposerSuggestions.keyAction(press('ArrowRight', { ctrl: true }), false), null)
    assert.strictEqual(ComposerSuggestions.keyAction(press('ArrowRight', { ctrl: true, meta: true }), true), null)
    assert.strictEqual(ComposerSuggestions.keyAction(press('Tab', { ctrl: true }), true), null)
    assert.strictEqual(ComposerSuggestions.keyAction(press('ArrowRight', { alt: true }), true), null)
    assert.strictEqual(ComposerSuggestions.keyAction(press('Escape', { composing: true }), true), null)
    assert.strictEqual(ComposerSuggestions.keyAction(press('Enter'), true), null)
  })
})
