import { assert, describe, it } from '@effect/vitest'
import { openSession, openStatus, platform, waitStep } from '@notrecode/web-plugin/testing'
import { Effect, Fiber, FileSystem, Path, Schema } from 'effect'
import {
  Asked,
  Created,
  desktop,
  machinesMock,
  ownerOf,
  type Page,
  phone,
  pictureOf,
  settingsSearchPage,
  settingsSidebarPage,
  settingsTabsPage,
  tall,
  wide,
} from './review-pages.ts'

/**
 * Reviews and questions as one design, on the served page: several waiting reviews are one line with their number, which
 * opens them one after the other in a tab; a review can be refused with a reason; a question opens large in the same
 * window, and its pictures in the gallery; its page choices compare side by side and on a phone under each other.
 * `NOTRECODE_SCREENSHOTS=1` writes `artifacts/review-design/{desktop,phone}-*.webp` and `artifacts/question-large/*.webp`.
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
      'the settings question compares three pages side by side, switches to one large and stacks on a phone',
      () =>
        Effect.gen(function* () {
          const { open, pageErrors, paths } = yield* openSession('[]', { artifacts: new URL('../artifacts', import.meta.url).pathname })
          const variants = [
            { name: '1280-light', viewport: { ...desktop, colorScheme: 'light' as const } },
            { name: '1280-dark', viewport: { ...desktop, colorScheme: 'dark' as const } },
            { name: '390-light', viewport: { ...phone, colorScheme: 'light' as const } },
            { name: '390-dark', viewport: { ...phone, colorScheme: 'dark' as const } },
          ]
          const first = yield* open(variants[0]?.viewport ?? desktop)
          const origin = new URL(first.url()).origin
          const { call } = yield* ownerOf(first)
          const thread = yield* call('threads.create', { title: 'Settings layout' }, Created)
          const options = [
            { label: 'Sidebar list', preview: settingsSidebarPage() },
            { label: 'Tabs on top', preview: settingsTabsPage(), recommended: true },
            { label: 'One searchable list', preview: settingsSearchPage() },
          ]
          yield* call(
            'questions.ask',
            { threadId: thread.id, questions: [{ question: 'Which layout should the settings page get?', options }] },
            Schema.Unknown,
          ).pipe(Effect.forkScoped)
          let id = ''
          for (const [index, variant] of variants.entries()) {
            const page = index === 0 ? first : yield* open(variant.viewport)
            const press = (selector: string) =>
              Effect.promise(() => (variant.viewport.touch === true ? page.locator(selector).first().tap() : page.locator(selector).first().click()))
            /** The pointer off the content, so no tip or hover the person never gave shows in the picture. */
            const rest = Effect.promise(() => page.mouse.move(0, 0))
            yield* Effect.promise(() => page.goto(`${origin}/?thread=${encodeURIComponent(thread.id)}`, { timeout: 90_000, waitUntil: 'domcontentloaded' }))
            yield* seen(page, '[data-question-large]')
            if (id === '') {
              const [asked] = yield* call('questions.pending', { threadId: thread.id }, Pending)
              id = asked?.id ?? ''
            }
            assert.notStrictEqual(id, '', 'the asked question is waiting')
            yield* press(`[data-question-large="${id}"]`)
            yield* opened(page, `[data-question-window="${id}"]`)
            yield* Effect.promise(async () => {
              for (let frame = 0; frame < 3; frame += 1)
                await page.locator('[data-question-window] iframe').nth(frame).contentFrame().locator('h1').waitFor({ timeout: 15_000 })
            })
            if (variant.viewport.width === 1280) {
              yield* seen(page, '[data-question-window] [data-question-columns]')
              const boxes = yield* Effect.promise(() =>
                page.evaluate(() =>
                  [...document.querySelectorAll<HTMLElement>('[data-question-window] [data-question-column]')].map(column => {
                    const rect = column.getBoundingClientRect()
                    const frame = column.querySelector('iframe')?.getBoundingClientRect()
                    const label = column.querySelector('[data-question-column-label]')?.getBoundingClientRect()
                    return {
                      label: column.querySelector('[data-question-column-label]')?.getAttribute('data-question-column-label') ?? '',
                      width: rect.width,
                      top: rect.top,
                      frameTop: frame?.top ?? 0,
                      frameBottom: frame?.bottom ?? 0,
                      labelTop: label?.top ?? 0,
                    }
                  }),
                ),
              )
              assert.strictEqual(boxes.length, 3)
              assert.isTrue(
                boxes.every(box => box.width >= 300),
                `each column is at least 300 px wide: ${boxes.map(box => box.width).join(', ')}`,
              )
              assert.isTrue(
                boxes.every(box => Math.abs(box.width - (boxes[0]?.width ?? 0)) < 0.5),
                `the columns are equal: ${boxes.map(box => box.width).join(', ')}`,
              )
              // Three whole columns fit the stage: the last one's right edge stays inside, with nothing to scroll.
              const fit = yield* Effect.promise(() =>
                page.evaluate(() => {
                  const stage = document.querySelector<HTMLElement>('[data-question-window] [data-question-layout]')
                  const row = document.querySelector<HTMLElement>('[data-question-window] [data-question-columns]')
                  const last = [...document.querySelectorAll<HTMLElement>('[data-question-window] [data-question-column]')].at(-1)
                  return {
                    stageRight: stage?.getBoundingClientRect().right ?? 0,
                    lastRight: last?.getBoundingClientRect().right ?? 0,
                    scrollWidth: row?.scrollWidth ?? 0,
                    clientWidth: row?.clientWidth ?? 0,
                  }
                }),
              )
              assert.isAtMost(
                Math.round(fit.lastRight),
                Math.round(fit.stageRight),
                `the third column ends inside the stage (${String(fit.lastRight)} in ${String(fit.stageRight)})`,
              )
              assert.isAtMost(
                fit.scrollWidth,
                fit.clientWidth,
                `the three columns fit without scrolling sideways (${String(fit.scrollWidth)} in ${String(fit.clientWidth)})`,
              )
              // Before the assertions, so a column that does not fill still leaves the picture that says why.
              yield* rest
              yield* paths.shoot(page, `question-large/${variant.name}.png`)
              for (const box of boxes)
                assert.isTrue(
                  box.frameTop <= box.top + 1 && box.frameBottom >= box.labelTop - 1,
                  `the page fills its column down to its label: ${box.label} leaves ${String(Math.round(box.frameTop - box.top))} px above and ${String(Math.round(box.labelTop - box.frameBottom))} px below`,
                )
              yield* Effect.promise(() =>
                page.locator('[data-question-window] [data-question-column] iframe').first().contentFrame().locator('.row').first().click(),
              )
              assert.strictEqual(
                yield* Effect.promise(() => page.locator('[data-question-window] [data-question-picked]').count()),
                0,
                'a press inside a page picks nothing',
              )
              assert.isTrue(
                yield* Effect.promise(() => page.locator('[data-question-large-send]').isDisabled()),
                'a press inside a page leaves the send button disabled',
              )
              const second = boxes[1]?.label ?? ''
              yield* Effect.promise(() => page.locator('[data-question-large-choices]').focus())
              yield* Effect.promise(() => page.keyboard.press('2'))
              yield* seen(page, `[data-question-window] [data-question-column-label="${second}"][data-question-picked]`)
              yield* seen(page, `[data-question-window] [data-question-column="${second}"] [data-question-picked-mark]`)
              yield* rest
              yield* paths.shoot(page, `question-large/${variant.name}.png`)
              yield* press('[data-question-window] [data-question-layout-toggle]')
              yield* seen(page, '[data-question-window] [data-question-layout="one"]')
              assert.strictEqual(yield* Effect.promise(() => page.locator('[data-question-window] [data-question-column]').count()), 0)
              yield* seen(page, '[data-question-window] [data-question-stage]')
              yield* rest
              if (variant.name === '1280-light') yield* paths.shoot(page, 'question-large/1280-light-one.png')
              yield* press('[data-question-window] [data-question-layout-toggle]')
              yield* seen(page, '[data-question-window] [data-question-layout="side"]')
            } else {
              assert.strictEqual(
                yield* Effect.promise(() => page.locator('[data-question-window] [data-question-columns]').count()),
                0,
                'a phone has no side by side columns',
              )
              assert.strictEqual(
                yield* Effect.promise(() => page.locator('[data-question-window] [data-question-layout-toggle]').count()),
                0,
                'a phone has no layout button',
              )
              yield* Effect.promise(() =>
                page.waitForFunction(
                  () =>
                    [...document.querySelectorAll<HTMLElement>('[data-question-window] iframe[data-choice-preview]')].every(frame => frame.style.height !== ''),
                  undefined,
                  { timeout: 15_000 },
                ),
              )
              const stack = yield* Effect.promise(async () => {
                const frames = page.locator('[data-question-window] iframe[data-choice-preview]')
                const count = await frames.count()
                const out: Array<{
                  readonly label: string | null
                  readonly rect: { readonly top: number; readonly left: number; readonly height: number }
                  readonly inner: { readonly scrollHeight: number; readonly clientHeight: number; readonly height: number }
                }> = []
                for (let frame = 0; frame < count; frame += 1) {
                  const one = frames.nth(frame)
                  const rect = await one.evaluate(element => {
                    const box = element.getBoundingClientRect()
                    return { top: box.top, left: box.left, height: box.height }
                  })
                  const inner = await one
                    .contentFrame()
                    .locator('html')
                    .evaluate(element => {
                      const box = element.getBoundingClientRect()
                      return { scrollHeight: element.scrollHeight, clientHeight: element.clientHeight, height: box.height }
                    })
                  out.push({ label: await one.getAttribute('aria-label'), rect, inner })
                }
                const noScroll = await page.evaluate(() => ({
                  scrollWidth: document.documentElement.scrollWidth,
                  innerWidth: window.innerWidth,
                }))
                return { out, noScroll }
              })
              assert.strictEqual(stack.out.length, 3)
              for (const [at, one] of stack.out.entries()) {
                if (at > 0) assert.isAbove(one.rect.top, stack.out[at - 1]?.rect.top ?? 0, 'each page stands under the one before')
                assert.isTrue(Math.abs(one.rect.left - (stack.out[0]?.rect.left ?? 0)) < 1, 'the pages share one column')
                assert.isTrue(
                  one.inner.scrollHeight <= one.inner.clientHeight + 1,
                  `${one.label ?? 'the page'} shows its whole height (${one.inner.scrollHeight} in ${one.inner.clientHeight})`,
                )
                assert.isAtLeast(one.rect.height, one.inner.height - 1)
              }
              assert.isTrue(
                stack.noScroll.scrollWidth <= stack.noScroll.innerWidth,
                `the window does not scroll sideways (${stack.noScroll.scrollWidth} in ${stack.noScroll.innerWidth})`,
              )
              yield* paths.shoot(page, `question-large/${variant.name}.png`)
            }
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // One dev server, its pages in both schemes and Chromium contexts.
      360_000,
    )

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
