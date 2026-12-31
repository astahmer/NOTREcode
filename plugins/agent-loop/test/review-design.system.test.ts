import { assert, describe, it } from '@effect/vitest'
import { openSession, openStatus, platform, waitStep } from '@notrecode/web-plugin/testing'
import { Effect, Fiber, FileSystem, Path, Schema } from 'effect'
import { Asked, Created, desktop, machinesMock, ownerOf, type Page, phone, pictureOf, tall, wide } from './review-pages.ts'

/**
 * Reviews and questions as one design, on the served page: several waiting reviews are one line with their number, which
 * opens them one after the other in a tab; a review can be refused with a reason; a question opens large in the same
 * window, and its pictures in the gallery. `NOTRECODE_SCREENSHOTS=1` writes `artifacts/review-design/{desktop,phone}-*.png`.
 */

const pages = ['Machines', 'Threads', 'Settings', 'Plugins'] as const
const Pending = Schema.Array(Schema.Struct({ id: Schema.String, question: Schema.String }))
const Read = Schema.Struct({
  status: Schema.String,
  answer: Schema.NullOr(Schema.Struct({ selected: Schema.Array(Schema.String), custom: Schema.NullOr(Schema.String) })),
  review: Schema.optionalKey(Schema.Struct({ refused: Schema.optionalKey(Schema.Boolean) })),
})
const AskedSizes = Schema.Struct({
  questionId: Schema.String,
  pictures: Schema.optionalKey(Schema.Array(Schema.Struct({ width: Schema.Number, height: Schema.Number, small: Schema.Boolean }))),
})

const seen = (page: Page, selector: string) => waitStep({ page, step: `${selector} shows`, locator: page.locator(selector).first() })
/** Something of the open window: its own element has no size, what it holds is in the top layer. */
const opened = (page: Page, selector: string) => seen(page, `${selector} :visible`)
const gone = (page: Page, selector: string) => waitStep({ page, step: `${selector} is gone`, locator: page.locator(selector), state: 'detached' })
/** Closed by Escape, once it holds the focus: before that the key goes to what stands under it. */
const closeGallery = Effect.fn('close the gallery')(function* (page: Page) {
  yield* Effect.promise(() => page.waitForFunction(() => document.activeElement?.id === 'image-gallery-close', undefined, { timeout: 15_000 }))
  yield* Effect.promise(() => page.keyboard.press('Escape'))
  yield* Effect.promise(() => page.locator('[data-part="gallery-stage"]').waitFor({ state: 'hidden', timeout: 15_000 }))
})
const textOf = (page: Page, selector: string) => Effect.promise(() => page.locator(selector).first().innerText())
/** The buttons of a bar something else stands on: another button, a key, or what the page floats over it. */
const covered = (page: Page, selector: string) =>
  Effect.promise(() =>
    page.evaluate(
      bar =>
        [...document.querySelectorAll<HTMLElement>(`${bar} button`)].flatMap(button => {
          const { left, right, top, height, width } = button.getBoundingClientRect()
          if (width === 0) return []
          const free = [left + 3, (left + right) / 2, right - 3].every(x => button.contains(document.elementFromPoint(x, top + height / 2)))
          return free ? [] : [button.textContent ?? '']
        }),
      selector,
    ),
  )
const focusOn = (page: Page, selector: string) =>
  Effect.promise(() => page.waitForFunction(wanted => document.activeElement?.matches(wanted) === true, selector, { timeout: 15_000 }))

const session = Effect.fn('review design session')(function* (viewport: typeof desktop) {
  const { open, pageErrors, paths } = yield* openSession('[]', { artifacts: new URL('../artifacts', import.meta.url).pathname })
  const page = yield* open(viewport)
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  yield* fs.makeDirectory(path.join(paths.artifacts, 'review-design'), { recursive: true })
  const { call, stored } = yield* ownerOf(page)
  const thread = yield* call('threads.create', { title: 'Machines page' }, Created)
  const goto = Effect.promise(() => page.goto(`${new URL(page.url()).origin}/?thread=${encodeURIComponent(thread.id)}`))
  const shoot = (name: string) => paths.shoot(page, `review-design/${viewport.name}-${name}.png`)
  /** A finger on the phone, the mouse elsewhere: a mouse on a touch page hovers, which no phone does. */
  const press = (selector: string) =>
    Effect.promise(() => (viewport.touch === true ? page.locator(selector).first().tap() : page.locator(selector).first().click()))

  return { page, call, stored, thread, goto, shoot, press, pageErrors }
})

describe('web: reviews and questions as one design', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    for (const viewport of [desktop, phone]) {
      it.effect(
        `several reviews are one line, and a tab does them one after the other at ${viewport.width} px`,
        () =>
          Effect.gen(function* () {
            const { page, call, stored, thread, goto, shoot, press, pageErrors } = yield* session(viewport)
            const size = viewport === phone ? tall : wide
            const ids: Array<string> = []
            for (const [index, heading] of pages.entries()) {
              const before = yield* stored(`before-${String(index)}`, { gap: 16, since: false, heading, from: index }, size)
              const after = yield* stored(`after-${String(index)}`, { gap: 9, since: true, heading, from: index }, size)
              const asked = yield* call(
                'questions.ask',
                {
                  threadId: thread.id,
                  questions: [
                    {
                      question: `Is the ${heading} page good?`,
                      review: {
                        changes: [
                          { title: `${heading}: rows sit closer`, before: before.id, after: after.id },
                          { title: `${heading}: an offline machine says since when`, before: before.id, after: after.id },
                        ],
                      },
                    },
                  ],
                },
                Asked,
              )
              ids.push(asked.questionId)
            }
            const [first = '', second = ''] = ids
            yield* goto
            yield* openStatus(page, '', '[data-question-reviews]')
            yield* seen(page, '[data-question-reviews]')
            assert.strictEqual(yield* textOf(page, '[data-question-reviews-count]'), '4')
            assert.strictEqual(yield* Effect.promise(() => page.locator('[data-question-look]').count()), 0, 'folded, it is one line')
            // The line is drawn a moment after the bands it opened: it names them no more, and still folds them.
            yield* seen(page, '[data-part="line-fold"]')
            // What a screen reader is told once (`data-announced`) stands nowhere on the screen: it is no second count.
            const words = yield* Effect.promise(() =>
              page.evaluate(() =>
                [...document.querySelectorAll('[data-announced]')].reduce((text, told) => text.replace(told.textContent, ''), document.body.innerText),
              ),
            )
            assert.notMatch(words, /\d+ questions? to answer|\d+ waiting|\d+ visual reviews? to answer/u, 'the reviews are counted once, on their own line')
            // A phone has no pointer to rest: no hint at all. A mouse left on a button shows that button's, until it moves on.
            if (viewport.touch !== true) yield* Effect.promise(() => page.mouse.move(640, 240))
            const hint = page.locator('[data-shell-tip]:popover-open')
            if (viewport.touch === true) assert.strictEqual(yield* Effect.promise(() => hint.count()), 0, 'no hint lies over it')
            else yield* Effect.promise(() => hint.waitFor({ state: 'hidden', timeout: 5_000 }))
            yield* shoot('01-reviews-folded')

            yield* press('[data-question-reviews-fold]')
            yield* seen(page, `[data-question-look="${first}"]`)
            yield* shoot('02-reviews-open')
            yield* goto
            yield* openStatus(page, '', '[data-question-reviews]')
            yield* seen(page, `[data-question-look="${first}"]`)

            yield* press(`[data-question-look="${first}"]`)
            yield* opened(page, `[data-visual-review="${first}"]`)
            yield* press('[data-review-answer="good"]')
            yield* Effect.promise(() => page.keyboard.press('Escape'))
            yield* gone(page, `[data-visual-review="${first}"]`)
            yield* focusOn(page, `[data-question-look="${first}"]`)

            yield* press('[data-question-reviews-all]')
            yield* opened(page, `[data-reviews-panel] [data-visual-review="${first}"]`)
            yield* seen(page, '[data-reviews-panel] [data-review-title]')
            assert.include(yield* textOf(page, '[data-reviews-panel] [data-review-all]'), '1 of 4')
            assert.include(yield* textOf(page, '[data-reviews-panel] [data-review-progress]'), '1 of 2', 'what was answered over the thread is there')
            yield* seen(page, '[data-reviews-panel] [data-review-picture]')
            yield* seen(page, '[data-reviews-panel] [data-review-outlines]')
            yield* shoot('03-tab')
            assert.deepStrictEqual(
              yield* covered(page, '[data-reviews-panel] [data-panel-bottom-bar]'),
              [],
              'each tool under the picture can be read and pressed',
            )

            yield* press('[data-reviews-panel] [data-review-refuse-open]')
            yield* seen(page, '[data-reviews-panel] [data-review-strip]')
            assert.isTrue(yield* Effect.promise(() => page.locator('[data-reviews-panel] [data-review-refuse]').first().isDisabled()), 'a refusal says why')
            yield* Effect.promise(() =>
              page.locator('[data-reviews-panel] [data-review-strip] textarea').first().fill('Just no: the rows are too tight to read.'),
            )
            yield* shoot('04-refuse')
            yield* press('[data-reviews-panel] [data-review-refuse]')
            yield* opened(page, `[data-reviews-panel] [data-visual-review="${second}"]`)
            assert.include(yield* textOf(page, '[data-reviews-panel] [data-review-all]'), '2 of 4')
            const read = yield* call('questions.get', { id: first }, Read)
            assert.strictEqual(read.review?.refused, true)
            assert.deepStrictEqual(read.answer?.selected, ['Refused'])
            assert.match(read.answer?.custom ?? '', /^Just no: .*\nAnswered before that:\n1\. Machines: rows sit closer: good/u)
            yield* seen(page, '[data-reviews-panel] [data-review-picture]')
            yield* shoot('05-next-review')
            assert.deepStrictEqual(pageErrors, [])
          }).pipe(Effect.scoped),
        // A dev server, its page and a Chromium context.
        180_000,
      )

      it.effect(
        `a question opens large and its pictures in the gallery at ${viewport.width} px`,
        () =>
          Effect.gen(function* () {
            const { page, call, thread, goto, shoot, press, pageErrors } = yield* session(viewport)
            const drawn = (gap: number, since: boolean, size: typeof wide) =>
              Effect.map(
                pictureOf(page, machinesMock({ gap, since, wide: size === wide }), size),
                base64 => `<img src="data:image/png;base64,${base64}" alt="">`,
              )
            const close = yield* drawn(9, true, wide)
            const airy = yield* drawn(22, true, wide)
            const small = yield* drawn(16, false, { width: 240, height: 150 })
            const options = [
              { label: 'Rows close together', description: 'Five machines fit without scrolling.', recommended: true, preview: close },
              { label: 'Rows with room', description: 'Easier to press on a phone.', preview: airy },
              { label: 'As it is today', preview: small },
            ]
            // One the agent waits for: it is docked on the message box, as the ask card.
            const asking = yield* call(
              'questions.ask',
              { threadId: thread.id, questions: [{ question: 'Which spacing should the Machines page have?', options }] },
              Schema.Struct({ questionId: Schema.String, status: Schema.String }),
            ).pipe(Effect.forkScoped)
            yield* goto
            yield* seen(page, '[data-question-large]')
            const [asked] = yield* call('questions.pending', { threadId: thread.id }, Pending)
            const id = asked?.id ?? ''
            yield* shoot('06-question')

            // Its picture, from the card and back.
            yield* press('[data-question-picture="0"]')
            yield* opened(page, '[data-part="image-gallery"]')
            yield* shoot('07-gallery')
            yield* closeGallery(page)
            yield* focusOn(page, '[data-question-picture="0"]')

            yield* press(`[data-question-large="${id}"]`)
            yield* opened(page, `[data-question-window="${id}"]`)
            yield* shoot('08-large')
            yield* Effect.promise(() => page.goBack())
            yield* gone(page, `[data-question-window="${id}"]`)
            yield* focusOn(page, `[data-question-large="${id}"]`)

            yield* press(`[data-question-large="${id}"]`)
            yield* opened(page, `[data-question-window="${id}"]`)
            const picture = `[data-question-window="${id}"] [data-question-picture]`
            yield* press(picture)
            yield* opened(page, '[data-part="gallery-stage"]')
            yield* closeGallery(page)
            yield* focusOn(page, picture)
            yield* opened(page, `[data-question-window="${id}"]`)

            yield* Effect.promise(() => page.locator('[data-question-large-choices]').focus())
            yield* Effect.promise(() => page.keyboard.press('2'))
            if (viewport === desktop) yield* seen(page, '[data-question-stage="Rows with room"]')
            yield* shoot('09-large-picked')
            if (viewport === desktop) {
              // The picture on the stage is the picked one: pressed, it opens on itself, and the question under it is dimmed.
              yield* press('[data-question-stage="Rows with room"] [data-question-picture]')
              yield* opened(page, '[data-part="gallery-stage"]')
              assert.include(yield* textOf(page, '[data-part="gallery-count"]'), 'Rows with room')
              // The pointer rests on the picture it opened, whose zoom hint lies over the name.
              yield* Effect.promise(() => page.mouse.move(4, 400))
              yield* Effect.promise(() =>
                page.waitForFunction(() => document.querySelector('[data-shell-tip]:popover-open') === null, undefined, { timeout: 15_000 }),
              )
              yield* shoot('10-large-gallery')
              yield* closeGallery(page)
            }
            const still = yield* call('questions.get', { id }, Read)
            assert.strictEqual(still.status, 'open', 'a pick in the large question is not sent by itself')
            yield* Effect.promise(() => page.locator('[data-question-large-choices]').focus())
            yield* Effect.promise(() => page.keyboard.press('Enter'))
            // The card can disappear before the waiting agent receives the stored answer.
            const outcome = yield* Fiber.join(asking)
            assert.strictEqual(outcome.questionId, id)
            assert.strictEqual(outcome.status, 'answered')
            const read = yield* call('questions.get', { id }, Read)
            assert.strictEqual(read.status, 'answered')
            assert.deepStrictEqual(read.answer?.selected, ['Rows with room'])
            yield* gone(page, `[data-question-window="${id}"]`)
            yield* gone(page, `[data-question-answer="${id}"]`)
            assert.deepStrictEqual(pageErrors, [])
          }).pipe(Effect.scoped),
        // A dev server, its page and a Chromium context.
        180_000,
      )
    }

    it.effect(
      'the agent hears the pixel size of what it asks with, and that a small picture is small',
      () =>
        Effect.gen(function* () {
          const { page, call, thread } = yield* session(desktop)
          const small = yield* pictureOf(page, machinesMock({ gap: 16, since: false, wide: false }), { width: 240, height: 150 })
          const asked = yield* call(
            'questions.ask',
            {
              threadId: thread.id,
              wait: false,
              questions: [{ question: 'Keep it?', options: [{ label: 'Yes', preview: `<img src="data:image/png;base64,${small}">` }, { label: 'No' }] }],
            },
            AskedSizes,
          )
          const [size] = asked.pictures ?? []
          assert.strictEqual(size?.width, 240)
          assert.isTrue(size?.small)
        }).pipe(Effect.scoped),
      120_000,
    )
  })
})
