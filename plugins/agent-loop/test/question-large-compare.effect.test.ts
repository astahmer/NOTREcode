import * as NodeServices from '@effect/platform-node/NodeServices'
import { Subscription } from '@effect/ui'
import { HtmlCommand } from '@effect/ui/html'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { RadioGroup, RadioGroupEvents } from '@effect/ui-kit'
import { assert, describe, it } from '@effect/vitest'
import { fileInput } from '@notrecode/threads/web/answer-files'
import { ImageGallery } from '@notrecode/threads/web/image-gallery-component'
import { AskNumbers } from '@notrecode/web-plugin/ask-card'
import { SandboxedPage } from '@notrecode/web-plugin/sandboxed-page'
import { Effect, FileSystem, Path } from 'effect'
import type { Question } from '../src/question-contracts.ts'
import { QuestionPictures } from '../src/question-pictures.ts'
import { QuestionCardMessage, QuestionCardNoDeps } from '../src/ui/question-card.ts'

/**
 * A question opened large compares its choices side by side when two or more carry a page or a picture: one column each,
 * a toggle to and from one large, the pick on its label, and a phone left with its choices under each other.
 */

const reading = Subscription.keyOf('questions', [0])
const picture = (bytes: string) => `<img src="data:image/png;base64,${bytes}" alt="">`
const page = (words: string) => `<p>${words}</p>`

const question = (over: Partial<Question> = {}): Question => ({
  id: 'q-1',
  askedBy: 'agent:coder',
  recipient: 'person:alice',
  threadId: 't-1',
  question: 'Which design?',
  options: [
    { label: 'Close', preview: picture('AAAA') },
    { label: 'Airy', preview: picture('BBBB') },
  ],
  multiSelect: false,
  allowCustom: false,
  preview: null,
  status: 'open',
  answer: null,
  links: [],
  createdAt: 1_796_490_000_000,
  expiresAt: 1_796_491_800_000,
  ...over,
})

const card = (...questions: ReadonlyArray<Question>) =>
  Effect.map(HtmlScene.make(QuestionCardNoDeps, {}), scene => {
    const s = scene.subscription(reading, QuestionCardMessage.Read({ questions, thread: 't-1', place: 'composer', panel: 'p1' }))
    const asked = questions.length === 1 ? questions[0] : undefined
    const frames = [
      ...(asked?.preview == null ? [] : [{ label: 'Preview', html: asked.preview, max: 320 }]),
      ...questions.flatMap(each =>
        each.options.flatMap(option => (option.preview == null ? [] : [{ label: `Preview: ${option.label}`, html: option.preview, max: 200 }])),
      ),
    ]
    const framed = frames.reduce(
      (next, { label, html, max }) => next.expectMount(SandboxedPage.drawn({ label, html: QuestionPictures.whole(html, max), fit: { min: 48, max } })),
      s,
    )
    return questions.length > 1
      ? questions.reduce((next, { id }) => next.expectMount(fileInput({ id })), framed)
      : framed.expectMount(fileInput({})).expectMount(AskNumbers({}))
  })

const large = (id: string) => Locator.attr('data-question-large', id)
const shown = Locator.attr('data-question-window')
const choices = Locator.attr('data-question-large-choices')
const send = Locator.attr('data-question-large-send')
const layout = Locator.attr('data-question-layout')
const columns = Locator.attr('data-question-columns')
const column = (label: string) => Locator.attr('data-question-column', label)
const columnLabel = (label: string) => Locator.attr('data-question-column-label', label)
const toggle = Locator.attr('data-question-layout-toggle')
const prompt = Locator.attr('data-question-prompt')
const recommended = Locator.attr('data-question-recommended')

const recipe = (source: string, name: string) => {
  const start = source.indexOf(`  ${name}: css.class({`)
  assert.isAtLeast(start, 0, `the ${name} recipe exists`)
  return source.slice(start, source.indexOf('\n  }),', start))
}

describe('the side by side stage of a large question', () => {
  it.effect('two to four choices with a page stand side by side, each labelled, the pick marked', () =>
    Effect.gen(function* () {
      const s = yield* card(
        question({
          options: [{ label: 'Close', preview: picture('AAAA') }, { label: 'Airy', preview: picture('BBBB') }, { label: 'Plain' }],
        }),
      )
      s.click(large('q-1'))
        .expect(layout)
        .toHaveAttribute('data-question-layout', 'side')
        .expect(Locator.inside(prompt, toggle))
        .toExist()
        .expect(Locator.inside(Locator.attr('data-question-stage'), toggle))
        .toBeAbsent()
        .expect(columns)
        .toExist()
        .expect(Locator.attr('data-question-column'))
        .toHaveCount(2)
        .expect(column('Close'))
        .toExist()
        .expect(column('Airy'))
        .toExist()
        .expect(column('Plain'))
        .toBeAbsent()
        .expect(columnLabel('Close'))
        .toHaveText('Close')
        .expect(Locator.attr('data-question-picked'))
        .toBeAbsent()
        // No room is kept for the check: nothing is drawn before the name, and no mark without a pick.
        .expect(Locator.inside(columnLabel('Close'), Locator.attr('data-question-picked-mark')))
        .toBeAbsent()
        .expect(columnLabel('Close'))
        .toHaveText('Close')
        .expect(Locator.attr('data-question-stage'))
        .toHaveAttribute('data-question-stage', 'Close')
        .expect(send)
        .toBeDisabled()
        .fire(choices, 'keydown', { key: '2' })
        .expect(Locator.attr('data-question-stage'))
        .toHaveAttribute('data-question-stage', 'Airy')
        .expect(columnLabel('Airy'))
        .toHaveAttribute('data-question-picked', '')
        .expect(columnLabel('Close'))
        .toHaveAttribute('data-question-picked', false)
        .expect(Locator.inside(column('Airy'), Locator.attr('data-question-picked-mark')))
        .toExist()
        .expect(Locator.inside(column('Close'), Locator.attr('data-question-picked-mark')))
        .toBeAbsent()
        .expect(Locator.attr('data-question-column'))
        .toHaveCount(2)
        .expect(send)
        .toBeDisabled(false)
    }),
  )

  it.effect('one ghost icon button switches between side by side and one large, and the pick stays', () =>
    Effect.gen(function* () {
      const s = yield* card(question())
      s.click(large('q-1'))
        .expect(layout)
        .toHaveAttribute('data-question-layout', 'side')
        .expect(toggle)
        .toHaveCount(1)
        .expect(Locator.inside(prompt, toggle))
        .toExist()
        .expect(toggle)
        .toHaveAttribute('aria-label', 'Show one large')
        .expect(toggle)
        .toHaveAttribute('data-tip', 'Show one large')
        .expect(toggle)
        .toHaveText('')
        .expect(Locator.inside(toggle, Locator.attr('aria-hidden', 'true')))
        .toExist()
        .click(toggle)
        .expect(layout)
        .toHaveAttribute('data-question-layout', 'one')
        .expect(columns)
        .toBeAbsent()
        .expect(Locator.inside(prompt, toggle))
        .toExist()
        .expect(toggle)
        .toHaveAttribute('aria-label', 'Show side by side')
        .expect(toggle)
        .toHaveAttribute('data-tip', 'Show side by side')
        .expect(Locator.attr('data-question-stage'))
        .toHaveAttribute('data-question-stage', 'Close')
        .fire(choices, 'keydown', { key: '2' })
        .expect(layout)
        .toHaveAttribute('data-question-layout', 'one')
        .expect(Locator.attr('data-question-stage'))
        .toHaveAttribute('data-question-stage', 'Airy')
        .click(toggle)
        .expect(layout)
        .toHaveAttribute('data-question-layout', 'side')
        .expect(columnLabel('Airy'))
        .toHaveAttribute('data-question-picked', '')
    }),
  )

  it.effect('a single choice with a page keeps one large, and has no button', () =>
    Effect.gen(function* () {
      const s = yield* card(question({ options: [{ label: 'Close', preview: picture('AAAA') }, { label: 'Plain' }] }))
      s.click(large('q-1'))
        .expect(layout)
        .toHaveAttribute('data-question-layout', 'one')
        .expect(columns)
        .toBeAbsent()
        .expect(toggle)
        .toBeAbsent()
        .expect(Locator.attr('data-question-stage'))
        .toHaveAttribute('data-question-stage', 'Close')
    }),
  )

  it.effect('the band names the recommended choice with the list own mark, after the name', () =>
    Effect.gen(function* () {
      const s = yield* card(
        question({
          options: [
            { label: 'Close', preview: picture('AAAA'), recommended: true },
            { label: 'Airy', preview: picture('BBBB') },
          ],
        }),
      )
      s.click(large('q-1'))
        .expect(Locator.inside(columnLabel('Close'), recommended))
        .toExist()
        .expect(Locator.inside(columnLabel('Airy'), recommended))
        .toBeAbsent()
        .expect(columnLabel('Close'))
        .toHaveText('CloseRecommended')
        .expect(columnLabel('Airy'))
        .toHaveText('Airy')
    }),
  )

  it.effect('more than four choices start as one large, with the same button to compare them', () =>
    Effect.gen(function* () {
      const options = ['One', 'Two', 'Three', 'Four', 'Five'].map((label, index) => ({
        label,
        preview: picture(String(index).repeat(4)),
      }))
      const s = yield* card(question({ options }))
      s.click(large('q-1'))
        .expect(layout)
        .toHaveAttribute('data-question-layout', 'one')
        .expect(columns)
        .toBeAbsent()
        .expect(Locator.inside(prompt, toggle))
        .toExist()
        .expect(toggle)
        .toHaveAttribute('aria-label', 'Show side by side')
        .click(toggle)
        .expect(layout)
        .toHaveAttribute('data-question-layout', 'side')
        .expect(Locator.attr('data-question-column'))
        .toHaveCount(5)
    }),
  )

  it.effect('two cards keep their own layout', () =>
    Effect.gen(function* () {
      const left = yield* card(question())
      const right = yield* card(question())
      left.click(large('q-1')).expect(layout).toHaveAttribute('data-question-layout', 'side')
      right.click(large('q-1')).expect(layout).toHaveAttribute('data-question-layout', 'side')
      left.click(toggle).expect(layout).toHaveAttribute('data-question-layout', 'one')
      right.expect(layout).toHaveAttribute('data-question-layout', 'side')
      left.expect(layout).toHaveAttribute('data-question-layout', 'one')
    }),
  )

  it.effect('each column is at least 300 px, equal, full height, a thin gap, no box, scrolling sideways', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const source = yield* fs.readFileString(path.resolve(import.meta.dirname, '../src/ui/question-large.ts'))
      const columns = recipe(source, 'columns')
      assert.match(columns, /display: 'flex'/)
      assert.match(columns, /overflowX: 'auto'/)
      assert.match(columns, /gap: 0\.5/)
      const one = recipe(source, 'column')
      assert.match(one, /flex: '1 0 300px'/)
      assert.match(one, /minWidth: '300px'/)
      assert.match(one, /minHeight: 0/)
      assert.notMatch(one, /border|backgroundColor/)
      const body = recipe(source, 'columnBody')
      assert.match(body, /flex: '1 1 0'/)
      assert.match(body, /minHeight: 0/)
      assert.notMatch(body, /border|backgroundColor/)
      assert.match(recipe(source, 'page'), /height: '100%'/)
      // One band per column, in the foot's own colour and height, the name starting at the foot's own padding.
      const band = recipe(source, 'columnLabel')
      assert.match(band, /minHeight: '40px'/)
      assert.match(band, /paddingInline: 2/)
      assert.match(band, /backgroundColor: 'bg'/)
      assert.notMatch(band, /color:/)
      // The band carries one colour class or the other, never both.
      assert.match(source, /picked: css\.class\(\{ color: 'accent-ink' \}\)/)
      assert.match(source, /quiet: css\.class\(\{ color: 'fg-muted' \}\)/)
      assert.match(source, /picked \? styles\.picked : styles\.quiet/)
      // The name comes first, the check only when picked, and the mark is the list's own part.
      const view = source.slice(source.indexOf('const columnView'), source.indexOf('const stageView'))
      assert.isBelow(view.indexOf('styles.columnName'), view.indexOf('data-question-picked-mark'))
      assert.match(view, /choice\.recommended && QuestionAnswer\.recommendedBadge\(h\)/)
      assert.notMatch(source, /children\('Recommended'\)/)
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('a page in a column stays sandboxed and answers nothing, while the rows pick', () =>
    Effect.gen(function* () {
      const first = page('One')
      const second = page('Two')
      const s = yield* card(
        question({
          options: [
            { label: 'Close', preview: first },
            { label: 'Airy', preview: second },
          ],
        }),
      )
      s.click(large('q-1'))
        .expectMount(SandboxedPage.drawn({ label: 'Close', html: first }))
        .expectMount(SandboxedPage.drawn({ label: 'Airy', html: second }))
        .expect(Locator.inside(column('Close'), Locator.tag('iframe')))
        .toHaveAttribute('sandbox', 'allow-scripts')
        .expect(Locator.inside(column('Close'), Locator.tag('iframe')))
        .toHaveAttribute('referrerpolicy', 'no-referrer')
        .expect(Locator.inside(column('Close'), Locator.tag('button')))
        .toBeAbsent()
        .childEmit(RadioGroup, 'choices:large-q-1', RadioGroupEvents.Picked({ value: 'Airy' }))
        .expect(columnLabel('Airy'))
        .toHaveAttribute('data-question-picked', '')
        .expect(Locator.attr('data-question-stage'))
        .toHaveAttribute('data-question-stage', 'Airy')
        .expect(send)
        .toBeDisabled(false)
        .expect(shown)
        .toExist()
      assert.deepStrictEqual(s.current.emitted, [])
    }),
  )

  it.effect('a picture in a column opens the gallery, and closing it returns to the question', () =>
    Effect.gen(function* () {
      const s = yield* card(question())
      s.click(large('q-1'))
        .click(Locator.inside(column('Airy'), Locator.attr('data-question-picture')))
        .childEmit(ImageGallery, 'gallery:q-1', { _tag: 'Stepped', delta: 1 })
        .childEmit(ImageGallery, 'gallery:q-1', { _tag: 'Closed' })
        .resolve(HtmlCommand.Focus, { found: true })
        .expect(shown)
        .toExist()
    }),
  )

  it.effect('a phone keeps its choices under each other, each page whole, and the picks reachable', () => {
    Reflect.set(globalThis, 'matchMedia', (query: string) => ({ matches: query === '(max-width: 767px)', media: query }))
    const asked = page('Asked page')
    const yes = page('Yes page')
    const no = picture('BBBB')
    return Effect.gen(function* () {
      const s = yield* card(
        question({
          preview: asked,
          options: [
            { label: 'Yes', preview: yes },
            { label: 'No', preview: no },
          ],
        }),
      )
      s.click(large('q-1'))
        .expectMount(SandboxedPage.drawn({ label: 'Preview', html: asked, fit: { min: 48, max: 4000 } }))
        .expectMount(SandboxedPage.drawn({ label: 'Preview: Yes', html: yes, fit: { min: 48, max: 4000 } }))
        .expectMount(SandboxedPage.drawn({ label: 'Preview: No', html: QuestionPictures.whole(no, 4000), fit: { min: 48, max: 4000 } }))
        .expect(columns)
        .toBeAbsent()
        .expect(toggle)
        .toBeAbsent()
        .expect(Locator.inside(choices, Locator.attr('data-question-choice')))
        .toHaveCount(2)
        .childEmit(RadioGroup, 'choices:large-q-1', RadioGroupEvents.Picked({ value: 'Yes' }))
        .expect(send)
        .toBeDisabled(false)
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          Reflect.deleteProperty(globalThis, 'matchMedia')
        }),
      ),
    )
  })
})
