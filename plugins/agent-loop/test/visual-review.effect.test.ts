import { HtmlCommand } from '@effect/ui/html'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import type { ReviewChange } from '../src/question-contracts.ts'
import { SaveMark, SaveSoon, SendReview, Stage, VisualReviewEvents, VisualReviewMessage, VisualReviewNoDeps } from '../src/ui/visual-review.ts'

/**
 * The review's window without a browser: which change comes next, what is saved and when, and that no answer is lost when
 * a save fails or another window answered first. Sizes, keys and pictures are `visual-review.system.test.ts`.
 */

const change = (name: string, over: Partial<ReviewChange> = {}): ReviewChange => ({
  title: `Change ${name}`,
  note: '',
  after: `after-${name}`,
  before: `before-${name}`,
  mark: null,
  replaced: null,
  ...over,
})
const three = [change('a'), change('b'), change('c')]
const props = {
  id: 'q-1',
  title: 'Is it good?',
  threadId: 't-1',
  callId: null,
  changes: three,
  comment: '',
  open: true,
  next: '',
  refused: false,
  shell: 'window' as const,
  place: null,
}
const pictures = (name: string) => ({ after: `after-${name}`, before: `before-${name}` })
const key = (name: string) => `after-${name}|before-${name}`
/** The running read of one change's pictures, as the scene names it. */
const reading = (name: string) => `pictures:"after-${name}","before-${name}"`

type Over = Partial<Omit<typeof props, 'shell'>> & { readonly shell?: 'window' | 'tab' }

const opened = (over: Over = {}) =>
  Effect.gen(function* () {
    const s = yield* HtmlScene.make(VisualReviewNoDeps, { ...props, ...over })
    const first = (over.changes ?? three).find(each => each.mark === null) ?? three[0]
    s.expectMount(Stage({ view: `${first?.after ?? ''}|${first?.before ?? ''} reading fit`, spot: null, centre: false }))

    return s
  })

/** This browser's storage for one test, as a page that opens again finds it. */
const browserStorage = Effect.gen(function* () {
  const kept = new Map<string, string>()
  const storage = {
    getItem: (name: string) => kept.get(name) ?? null,
    setItem: (name: string, value: string) => void kept.set(name, value),
    removeItem: (name: string) => void kept.delete(name),
  }
  yield* Effect.acquireRelease(
    Effect.sync(() => {
      const held = Object.getOwnPropertyDescriptor(globalThis, 'localStorage')
      Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true })
      return held
    }),
    held =>
      Effect.sync(() => {
        if (held === undefined) Reflect.deleteProperty(globalThis, 'localStorage')
        else Object.defineProperty(globalThis, 'localStorage', held)
      }),
  )

  return kept
})

const title = Locator.attr('data-review-title')
const good = Locator.attr('data-review-answer', 'good')
const wrong = Locator.attr('data-review-answer', 'change')
const send = Locator.attr('data-review-send')
const comment = Locator.attr('data-review-comment')
const progress = Locator.attr('data-review-progress')
const saved = (index: number, name: string, verdict: 'good' | 'change', words: string, at: number) =>
  VisualReviewMessage.Saved({ index, mark: { verdict, words, ...pictures(name), at } })

describe('the visual review window', () => {
  it.effect('"Next unanswered" goes to the next change without an answer, and is gone when only the one on screen is left', () =>
    Effect.gen(function* () {
      const mark = { verdict: 'good' as const, words: '', by: 'me', at: 10 }
      const s = yield* opened({ changes: [change('a'), change('b', { mark: { ...mark, ...pictures('b') } }), change('c')] })
      s.click(Locator.attr('data-review-missing'))
        .expect(title)
        .toHaveText('Change c')
        .click(good)
        .expect(title)
        .toHaveText('Change a')
        .expect(Locator.attr('data-review-missing'))
        .toBeAbsent()
        .resolve(SaveMark, saved(2, 'c', 'good', '', 11))
    }),
  )

  it.effect('"Good" is saved for exactly the pictures shown and moves on to the next change', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.expect(title)
        .toHaveText('Change a')
        .click(good)
        .expect(title)
        .toHaveText('Change b')
        .expect(progress)
        .toHaveText('1 of 3 answered')
        .expectHas(SaveMark.make({ id: 'q-1', change: 0, verdict: 'good', words: '', seen: null, ...pictures('a') }))
        .resolve(SaveMark, saved(0, 'a', 'good', '', 10))
        .expect(Locator.inside(Locator.attr('data-review-item', '0'), Locator.attr('data-state')))
        .toHaveText('Good')
    }),
  )

  it.effect('"Change this" is saved at once without words, and typed words follow it', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.click(wrong)
        .expect(title)
        .toHaveText('Change a')
        .resolve(HtmlCommand.Focus, { found: true })
        .expectHas(SaveMark.make({ id: 'q-1', change: 0, verdict: 'change', words: '', seen: null, ...pictures('a') }))
        .resolve(SaveMark, saved(0, 'a', 'change', '', 10))
        .fire(Locator.attr('data-review-words'), 'input', { value: 'More room' })
        .resolve(SaveSoon, VisualReviewMessage.SaveNow())
        .expectHas(SaveMark.make({ id: 'q-1', change: 0, verdict: 'change', words: 'More room', seen: 10, ...pictures('a') }))
        .resolve(SaveMark, saved(0, 'a', 'change', 'More room', 11))
        .expect(Locator.inside(Locator.attr('data-review-item', '1'), Locator.attr('data-review-item-words')))
        .toBeAbsent()
        .click(Locator.attr('data-review-done'))
        .expect(title)
        .toHaveText('Change b')
        .expect(Locator.inside(Locator.attr('data-review-item', '0'), Locator.attr('data-review-item-words')))
        .toHaveText('More room')
        // A word typed and then "Good": the list no longer says what should change.
        .click(Locator.attr('data-review-item', '0'))
        .click(good)
        .expect(Locator.inside(Locator.attr('data-review-item', '0'), Locator.attr('data-review-item-words')))
        .toBeAbsent()
        .resolve(SaveMark, saved(0, 'a', 'good', '', 12))
    }),
  )

  it.effect('Send is never off: with answers missing it goes to the first one and says so, else it sends what was seen', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.click(Locator.attr('data-review-item', '2'))
        .click(good)
        .resolve(SaveMark, saved(2, 'c', 'good', '', 12))
        .click(send)
        .expect(Locator.attr('data-review-notice'))
        .toHaveText(/^2 changes have no answer yet/u)
        .expect(title)
        .toHaveText('Change a')
        .click(good)
        .resolve(SaveMark, saved(0, 'a', 'good', '', 13))
        .click(good)
        .resolve(SaveMark, saved(1, 'b', 'good', '', 14))
        // The last answer leaves the focus on Send review: the press that follows is on that button.
        .resolve(HtmlCommand.Focus, { found: true })
        .click(send)
        .expectHas(
          SendReview.make({ id: 'q-1', threadId: 't-1', callId: null, seen: [13, 14, 12], selected: 'Good', custom: null, comment: '', refuse: false }),
        )
        .resolve(SendReview, VisualReviewMessage.Sent())
        .emitted(VisualReviewEvents.Changed({ sent: true }))
        .expect(Locator.attr('data-review-sent'))
        .toHaveText(/3 changes are good/u)
    }),
  )

  it.effect('a comment on the whole review is one press away, never asked for, and leaves all Good as Good', () =>
    Effect.gen(function* () {
      yield* browserStorage
      const marked = (name: string, at: number) => change(name, { mark: { verdict: 'good', words: '', ...pictures(name), by: 'me', at } })
      const sending = { id: 'q-1', threadId: 't-1', callId: null, seen: [11, 12, 13], selected: 'Good', refuse: false }
      const s = yield* opened({ changes: [marked('a', 11), marked('b', 12), change('c')] })
      s.expect(comment)
        .toBeAbsent()
        .click(good)
        .resolve(HtmlCommand.Focus, { found: true })
        .resolve(SaveMark, saved(2, 'c', 'good', '', 13))
        .expect(comment)
        .toBeAbsent()
        .click(Locator.attr('data-review-comment-open'))
        .resolve(HtmlCommand.Focus, { found: true })
        .expect(comment)
        .toHaveValue('')
        .fire(comment, 'input', { value: 'Does it work offline too?' })
        // Enter and Space write in the field; only with ⌘ or Ctrl does Enter send.
        .fire(comment, 'keydown', { key: 'Enter' })
        .expectIgnored()
        .fire(comment, 'keydown', { key: ' ' })
        .expectIgnored()
        .fire(comment, 'keydown', { key: 'Enter', ctrl: true })
        .expectHas(
          SendReview.make({ ...sending, custom: 'Comment on the whole visual review: Does it work offline too?', comment: 'Does it work offline too?' }),
        )
        // Not sent: what was written is still there, and the next press sends it.
        .resolve(SendReview, VisualReviewMessage.SendFailed({ message: 'offline' }))
        .emitted(VisualReviewEvents.Changed({ sent: false }))
        .expect(comment)
        .toHaveValue('Does it work offline too?')
        .fire(comment, 'keydown', { key: 'Enter', meta: true })
        .resolve(SendReview, VisualReviewMessage.Sent())
        .emitted(VisualReviewEvents.Changed({ sent: true }))
        .expect(Locator.attr('data-review-sent'))
        .toHaveText(/3 changes are good\. Your comment went with them\./u)
    }),
  )

  it.effect('a comment written before the last answer survives a reload, and is forgotten once it is sent', () =>
    Effect.gen(function* () {
      const kept = yield* browserStorage
      const gone = yield* opened()
      gone
        .click(Locator.attr('data-review-comment-open'))
        .resolve(HtmlCommand.Focus, { found: true })
        .fire(comment, 'input', { value: 'Good as it is' })
        // Sending still needs every answer: the comment waits, and says nothing about a change.
        .fire(comment, 'keydown', { key: 'Enter', ctrl: true })
        .expect(Locator.attr('data-review-notice'))
        .toHaveText(/^3 changes have no answer yet/u)
      // Reopened and emptied with answers still missing: the field stays under the caret.
      const emptied = yield* opened()
      emptied.expect(comment).toHaveValue('Good as it is').fire(comment, 'input', { value: '' }).expect(comment).toHaveValue('')
      emptied.fire(comment, 'input', { value: 'Good as it is' })
      const marked = ['a', 'b', 'c'].map((name, index) => change(name, { mark: { verdict: 'good', words: '', ...pictures(name), by: 'me', at: index } }))
      const again = yield* opened({ changes: marked })
      again
        .expect(comment)
        .toHaveValue('Good as it is')
        .click(send)
        .resolve(SendReview, VisualReviewMessage.Sent())
        .emitted(VisualReviewEvents.Changed({ sent: true }))
      assert.strictEqual(kept.size, 0, 'nothing is kept once it is sent')
    }),
  )

  it.effect('closing waits for the last save, and a failed one keeps the window open with the answer', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.click(good)
        .keepPending(SaveMark)
        .click(Locator.attr('aria-label', 'Close, and go on later'))
        .resolve(SaveMark, VisualReviewMessage.SaveFailed({ message: 'offline' }))
        .expect(Locator.attr('data-review-problem'))
        .toHaveText(/not saved yet: offline/u)
        .expect(progress)
        .toHaveText('1 of 3 answered')
        .click(Locator.attr('aria-label', 'Close, and go on later'))
        .resolve(SaveMark, saved(0, 'a', 'good', '', 10))
        .emitted(VisualReviewEvents.Closed())
    }),
  )

  it.effect('an answer whose save never came back is saved when the review opens again, on top of what did arrive', () =>
    Effect.gen(function* () {
      const kept = yield* browserStorage
      // The page goes away while "Change this" is on its way and the words typed after it wait for their turn.
      const gone = yield* opened()
      gone
        .click(wrong)
        .resolve(HtmlCommand.Focus, { found: true })
        .keepPending(SaveMark)
        .fire(Locator.attr('data-review-words'), 'input', { value: 'More room' })
        .keepPending(SaveSoon)

      // "Change this" did arrive, without the words.
      const arrived = change('a', { mark: { verdict: 'change', words: '', ...pictures('a'), by: 'owner', at: 10 } })
      const again = yield* opened({ changes: [arrived, change('b'), change('c')] })
      again
        .expect(title)
        .toHaveText('Change b')
        .resolve(SaveSoon, VisualReviewMessage.SaveNow())
        .expectHas(SaveMark.make({ id: 'q-1', change: 0, verdict: 'change', words: 'More room', seen: 10, ...pictures('a') }))
        .resolve(SaveMark, saved(0, 'a', 'change', 'More room', 11))
      assert.strictEqual(kept.size, 0, 'nothing is kept once the server has it')
      // A scene has to end settled: the window that went away gets its two late answers.
      gone
        .resolve(SaveSoon, VisualReviewMessage.SaveNow())
        .resolve(SaveMark, saved(0, 'a', 'change', '', 10))
        .resolve(SaveMark, saved(0, 'a', 'change', 'More room', 11))
    }),
  )

  it.effect('an answer another window got ahead of stays on screen with its words until the person decides', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      s.click(wrong)
        .resolve(HtmlCommand.Focus, { found: true })
        .resolve(SaveMark, VisualReviewMessage.Refused({ index: 0, verdict: 'change', words: 'Mine', ...pictures('a'), message: 'another window saved.' }))
        .emitted(VisualReviewEvents.Changed({ sent: false }))
        .expect(Locator.attr('data-review-refused'))
        .toHaveText(/another window saved\. Your answer was “Change this”: Mine/u)
        .props({ ...props, changes: [change('a', { mark: { verdict: 'good', words: '', ...pictures('a'), by: 'me', at: 20 } }), ...three.slice(1)] })
        .click(Locator.attr('data-review-mine'))
        .expectHas(SaveMark.make({ id: 'q-1', change: 0, verdict: 'change', words: 'Mine', seen: 20, ...pictures('a') }))
        .resolve(SaveMark, saved(0, 'a', 'change', 'Mine', 21))
    }),
  )

  it.effect('a replaced picture asks again, says why, and an answer about the old one is never saved for it', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      const next = change('a', {
        after: 'after-a2',
        replaced: { why: 'the header was cut off', at: 30, earlier: { verdict: 'change', words: 'Cut off', ...pictures('a'), by: 'me', at: 20 } },
      })
      s.click(good)
        .resolve(SaveMark, VisualReviewMessage.Refused({ index: 0, verdict: 'good', words: '', ...pictures('a'), message: 'replaced.' }))
        .emitted(VisualReviewEvents.Changed({ sent: false }))
        .props({ ...props, changes: [next, ...three.slice(1)] })
        .expect(progress)
        .toHaveText('0 of 3 answered')
        .click(Locator.attr('data-review-mine'))
        .expect(title)
        .toHaveText('Change a')
        .expect(Locator.attr('data-review-replaced'))
        .toHaveText('Picture replaced: the header was cut off You answered “Change this” about the earlier one: Cut off.')
        .expect(progress)
        .toHaveText('0 of 3 answered')
    }),
  )

  it.effect('outlines are drawn only where pictures line up; else it says why there are none', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      const picture = { src: 'data:image/png;base64,AAAA', width: 800, height: 400 }
      const pair = { after: picture, before: picture, error: '' }
      const area = { x: 0.1, y: 0.2, width: 0.3, height: 0.1 }
      s.subscription(reading('a'), VisualReviewMessage.PairRead({ key: key('a'), pair: { ...pair, diff: 'areas', areas: [area] } }))
        .expect(Locator.attr('data-review-area'))
        .toHaveCount(1)
        .click(Locator.attr('data-review-outlines'))
        .expect(Locator.attr('data-review-area'))
        .toBeAbsent()
        .subscription(reading('b'), VisualReviewMessage.PairRead({ key: key('b'), pair: { ...pair, diff: 'sizes', areas: [] } }))
        .click(Locator.attr('data-review-item', '1'))
        .expect(Locator.attr('data-review-diff'))
        .toHaveText(/^Sizes differ/u)
        .expect(Locator.attr('data-review-outlines'))
        .toBeAbsent()
    }),
  )

  it.effect('pictures that cannot be read say why and can be asked for again', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      const none = { after: null, before: null, diff: 'none', areas: [], error: 'offline' } as const
      s.subscription(reading('a'), VisualReviewMessage.PairRead({ key: key('a'), pair: none }))
        .expect(Locator.attr('data-review-stage'))
        .toHaveText(/could not be read: offline/u)
        .click(Locator.attr('data-review-retry'))
        .expect(Locator.attr('data-review-stage'))
        .toHaveText('Reading the pictures…')
    }),
  )

  it.effect('the answer that fills the last change leaves the focus on Send review, where Enter and Space press it', () =>
    Effect.gen(function* () {
      const mark = { verdict: 'good' as const, words: '', by: 'me', at: 10 }
      const s = yield* opened({
        changes: [change('a', { mark: { ...mark, ...pictures('a') } }), change('b', { mark: { ...mark, ...pictures('b') } }), change('c')],
      })
      s.click(Locator.attr('data-review-item', '2'))
        .click(good)
        .expectHas(HtmlCommand.Focus)
        .resolve(HtmlCommand.Focus, { found: true })
        .resolve(SaveMark, saved(2, 'c', 'good', '', 11))
        .expect(progress)
        .toHaveText('3 of 3 answered')
        // A button, and its own key hint: from here Enter and Space are the button's, not a shortcut of the window.
        .expect(send)
        .toHaveAttribute('type', 'button')
        .expect(Locator.attr('data-review-enter'))
        .toHaveText('↵')
    }),
  )

  it.effect('an answer that leaves a change open moves no focus: Enter and Space do what they did before', () =>
    Effect.gen(function* () {
      const s = yield* opened()
      // Send review is there, and says nothing about Enter: with a change still open it would do nothing new.
      s.expect(Locator.attr('data-review-enter'))
        .toBeAbsent()
        .expect(send)
        .toExist()
        .click(good)
        .expectHas(SaveMark.make({ id: 'q-1', change: 0, verdict: 'good', words: '', seen: null, ...pictures('a') }))
        .resolve(SaveMark, saved(0, 'a', 'good', '', 10))
        .expectNone()
        .expect(Locator.attr('data-review-enter'))
        .toBeAbsent()
    }),
  )

  it.effect('"Change this" on the last change keeps the caret in its words, and Done moves it to Send review', () =>
    Effect.gen(function* () {
      const mark = { verdict: 'good' as const, words: '', by: 'me', at: 10 }
      const s = yield* opened({
        changes: [change('a', { mark: { ...mark, ...pictures('a') } }), change('b', { mark: { ...mark, ...pictures('b') } }), change('c')],
      })
      s.click(Locator.attr('data-review-item', '2'))
        .click(wrong)
        .expectHas(HtmlCommand.Focus)
        .resolve(HtmlCommand.Focus, { found: true })
        .resolve(SaveMark, saved(2, 'c', 'change', '', 11))
        .click(Locator.attr('data-review-done'))
        .expectHas(HtmlCommand.Focus)
        .resolve(HtmlCommand.Focus, { found: true })
        .expect(progress)
        .toHaveText('3 of 3 answered')
    }),
  )

  it.effect('a review opened with every change answered starts on Send review, not on the pictures', () =>
    Effect.gen(function* () {
      const mark = { verdict: 'good' as const, words: '', by: 'me', at: 1 }
      const marked = ['a', 'b', 'c'].map(name => change(name, { mark: { ...mark, ...pictures(name) } }))
      const s = yield* HtmlScene.make(VisualReviewNoDeps, { ...props, changes: marked })
      s.expectMount(Stage({ view: `${key('a')} reading fit`, spot: null, centre: false }))
        .expect(send)
        .toHaveAttribute('autofocus', '')
        .expect(progress)
        .toHaveText('3 of 3 answered')
    }),
  )

  it.effect('Refuse takes the whole review from the first picture, with a reason and the answers already given', () =>
    Effect.gen(function* () {
      const kept = yield* browserStorage
      const s = yield* opened()
      s.click(good)
        .resolve(SaveMark, saved(0, 'a', 'good', '', 10))
        .click(Locator.attr('data-review-refuse-open'))
        .resolve(HtmlCommand.Focus, { found: true })
        .expect(Locator.attr('data-review-strip-says'))
        .toHaveText('Refuses all 3 pictures. Your answer goes with it.')
        // One way out at a time: while refusing, nothing offers to send.
        .expect(send)
        .toBeAbsent()
        .expect(Locator.attr('data-review-refuse'))
        .toBeDisabled()
        // Without words it stays where the words go.
        .fire(comment, 'keydown', { key: 'Enter', ctrl: true })
        .resolve(HtmlCommand.Focus, { found: true })
        .expectNone()
        .fire(comment, 'input', { value: 'Wrong page' })
        .click(Locator.attr('data-review-refuse'))
        .expectHas(
          SendReview.make({
            id: 'q-1',
            threadId: 't-1',
            callId: null,
            seen: [10, null, null],
            selected: 'Refused',
            custom: 'Wrong page\nAnswered before that:\n1. Change a: good',
            comment: 'Wrong page',
            refuse: true,
          }),
        )
        .resolve(SendReview, VisualReviewMessage.Sent())
        .emitted(VisualReviewEvents.Changed({ sent: true }))
        .expect(Locator.attr('data-review-sent'))
        .toHaveText(/^Review refused\s*The agent reads why, with what you had answered\./u)
      assert.strictEqual(kept.size, 0, 'nothing is kept once it is sent')
    }),
  )

  it.effect('Refuse pressed again, or Escape, puts the strip away and refuses nothing', () =>
    Effect.gen(function* () {
      const s = yield* opened({ shell: 'tab' })
      const refuse = Locator.attr('data-review-refuse-open')
      const strip = Locator.attr('data-review-strip')
      s.resolve(HtmlCommand.Focus, { found: true })
        .click(refuse)
        .resolve(HtmlCommand.Focus, { found: true })
        .click(refuse)
        .resolve(HtmlCommand.Focus, { found: true })
        .expect(strip)
        .toBeAbsent()
        .click(refuse)
        .resolve(HtmlCommand.Focus, { found: true })
        .fire(Locator.attr('data-visual-review'), 'keydown', { key: 'Escape' })
        .resolve(HtmlCommand.Focus, { found: true })
        .expect(strip)
        .toBeAbsent()
    }),
  )

  it.effect('in a tab it says which review of how many, apart from the pictures, and Escape does not close it', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(VisualReviewNoDeps, { ...props, shell: 'tab', place: { at: 3, of: 10 } })
      s.expectMount(Stage({ view: `${key('a')} reading fit`, spot: null, centre: false }))
        .expect(Locator.attr('data-review-all'))
        .toHaveText('Visual review 3 of 10')
        .resolve(HtmlCommand.Focus, { found: true })
        .fire(Locator.attr('data-visual-review'), 'keydown', { key: 'g' })
        .resolve(SaveMark, saved(0, 'a', 'good', '', 10))
        .expect(progress)
        .toHaveText('1 of 3 answered')
        .fire(Locator.attr('data-visual-review'), 'keydown', { key: 'Escape' })
        .resolve(HtmlCommand.Focus, { found: true })
        .click(Locator.attr('data-review-all'))
        .emitted(VisualReviewEvents.Listed())
    }),
  )

  it.effect('a sent review shows its answers and takes no new one', () =>
    Effect.gen(function* () {
      const marked = [change('a', { mark: { verdict: 'change', words: 'More room', ...pictures('a'), by: 'me', at: 1 } })]
      const s = yield* HtmlScene.make(VisualReviewNoDeps, { ...props, changes: marked, open: false })
      s.expectMount(Stage({ view: `${key('a')} reading fit`, spot: null, centre: false }))
        .expect(Locator.attr('data-review-words'))
        .toHaveAttribute('readonly', '')
        .expect(good)
        .toBeAbsent()
        .expect(send)
        .toBeAbsent()
    }),
  )
})
