import { assert, describe, it } from '@effect/vitest'
import { desktop, openPanel, openSession, phone, platform, seeAttached, seeCount, seeText, seeVisible, type Viewport, waitStep } from '@notrecode/web-testing'
import { Effect, FileSystem, Path, Schema } from 'effect'

type Page = Parameters<typeof seeVisible>[0]

/**
 * The Questions panel with more questions than one page holds, on the served page at 1280 and 390 px. The tabs count every
 * question (the server counts them, not the rows drawn), a tab reads its rows 50 at a time while the list is scrolled to its
 * end, Answered has its rows, and a question answered from the second page leaves Open and moves the two counts by one.
 *
 * Every name, thread and text is invented: the asks are "Alice asks n", over three invented threads.
 *
 * Screenshots under `plugins/agent-loop/artifacts/questions-pages/` with `NOTRECODE_SCREENSHOTS=1`.
 */

const viewports: ReadonlyArray<Viewport> = [desktop, phone]
/** Questions waiting for the owner: more than two pages of 50. */
const openCount = 130
/** Questions the owner answered before the page opens. */
const answeredCount = 30
const pageSize = 50
/** The index of the first row of the second page of Open. */
const pageSizeIndex = pageSize + 10
const threadTitles = ['Alice: backup plan', 'Alice: machines', 'Alice: travel notes'] as const

const Created = Schema.Struct({ id: Schema.String })
const Listed = Schema.Array(Schema.Struct({ id: Schema.String, question: Schema.String, threadId: Schema.NullOr(Schema.String) }))

const rows = '[data-question-row]'
const tab = (status: 'open' | 'answered' | 'history') => `[data-questions-status="${status}"]`

/** Drawn: the list is on the screen for this tab, and nothing still reads "Reading the questions…". */
const drawn = (page: Page, status: 'open' | 'answered') =>
  Effect.gen(function* () {
    yield* seeVisible(page, '[data-questions-list]', 30_000)
    yield* seeAttached(page, `${tab(status)}[aria-pressed="true"]`)
  })

/** Scrolls the list to its last row inside the page: the list re-draws as a page arrives, so a locator's own scroll can race it. */
const scrollToEnd = (page: Page) =>
  Effect.promise(() =>
    page.evaluate(() => {
      document
        .querySelectorAll('[data-question-row]')
        .item(document.querySelectorAll('[data-question-row]').length - 1)
        ?.scrollIntoView({ block: 'end' })
    }),
  )

/** The row ids on the screen, in order. */
const idsOnScreen = (page: Page) =>
  Effect.promise(() => page.locator(rows).evaluateAll(nodes => nodes.map(node => node.getAttribute('data-question-row') ?? '')))

/**
 * A question on the second page of Open, answered by a press in the page at one width. The list is read to its end first. It leaves
 * Open, the row next to it stays on the screen, and each count moves by one. Nothing is scrolled after the press.
 */
const answerSecondPage = (page: Page, counts: { readonly open: number; readonly answered: number }) =>
  Effect.gen(function* () {
    const [secondId, neighbourId] = yield* Effect.promise(() =>
      page.evaluate(index => {
        const nodes = document.querySelectorAll('[data-question-row]')
        nodes.item(index)?.scrollIntoView({ block: 'center' })
        return [nodes.item(index)?.getAttribute('data-question-row') ?? '', nodes.item(index + 1)?.getAttribute('data-question-row') ?? '']
      }, pageSizeIndex),
    )
    assert.notStrictEqual(secondId, '', 'a row on the second page exists')
    yield* Effect.promise(() => page.locator(`[data-question-row="${secondId}"]`).click())
    yield* Effect.promise(() => page.locator(`[data-question-item="${secondId}"] [data-question-choice="No"]`).click())
    yield* Effect.promise(() => page.locator(`[data-question-item="${secondId}"] [data-question-submit]`).click())
    yield* seeText(page, tab('open'), `Open (${counts.open - 1})`)
    yield* seeText(page, tab('answered'), `Answered (${counts.answered + 1})`)
    yield* waitStep({
      page,
      step: 'the answered question leaves Open',
      locator: page.locator(`[data-question-row="${secondId}"]`),
      state: 'detached',
    })
    yield* seeCount(page, rows, counts.open - 1)
    const neighbourOnScreen = yield* Effect.promise(() => page.locator(`[data-question-row="${neighbourId}"]`).isVisible())
    assert.isTrue(neighbourOnScreen, 'the row next to the answered one stays on the screen')
  })

describe('web: the Questions panel past one page', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'counts every question, reads the rest 50 at a time, and moves the counts when a second-page question is answered',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const { open, pageErrors, invoke, paths } = yield* openSession('[]', {
            artifacts: path.resolve(import.meta.dirname, '..', 'artifacts'),
          })
          yield* fs.makeDirectory(path.join(paths.artifacts, 'questions-pages'), { recursive: true })

          // The owner's questions, invented: the threads first, then one ask per question, a few at a time.
          const threads = yield* Effect.forEach(threadTitles, title =>
            Effect.map(invoke('threads.create', { title }), made => Schema.decodeUnknownSync(Created)(made).id),
          )
          const total = openCount + answeredCount
          yield* Effect.forEach(
            Array.from({ length: total }, (_, index) => index + 1),
            n =>
              invoke('questions.ask', {
                threadId: threads[n % threads.length] ?? threads[0]!,
                wait: false,
                questions: [
                  {
                    question: n <= openCount ? `Alice asks ${n}: which region should the backup use?` : `Alice asks ${n}: keep the old machine?`,
                    options: [{ label: 'Yes' }, { label: 'No' }],
                  },
                ],
              }),
            { concurrency: 8, discard: true },
          )
          const listed = yield* Effect.map(invoke('questions.list', {}), value => Schema.decodeUnknownSync(Listed)(value))
          const answeredIds = listed.filter(question => Number(/^Alice asks (\d+):/u.exec(question.question)?.[1]) > openCount).map(question => question.id)
          assert.strictEqual(answeredIds.length, answeredCount, 'the answered questions are all listed')
          yield* Effect.forEach(answeredIds, id => invoke('questions.answer', { id, selected: ['Yes'] }), { concurrency: 8, discard: true })

          // Reads only, at both widths: every viewport starts from the same 130 open and 30 answered.
          for (const viewport of viewports) {
            const page = yield* open(viewport)
            yield* seeAttached(page, '#connection[data-status="connected"]')
            yield* openPanel({ page, kind: 'questions.questions' })
            yield* seeVisible(page, '[data-questions-panel]', 30_000)
            yield* drawn(page, 'open')

            // The pictures come before any check, so the old code's screen is kept whatever it does next.
            yield* paths.shoot(page, `questions-pages/open-${viewport.width}.png`)

            // The counts are the server's: they say all of the questions, though the list holds one page.
            yield* seeText(page, tab('open'), `Open (${openCount})`)
            yield* seeText(page, tab('answered'), `Answered (${answeredCount})`)
            yield* seeText(page, tab('history'), 'History (0)')
            yield* seeCount(page, rows, pageSize)

            // Scrolled to its end, the list reads the next page, and then the last one, until every open row is on the screen.
            yield* scrollToEnd(page)
            yield* seeCount(page, rows, pageSize * 2)
            yield* scrollToEnd(page)
            yield* seeCount(page, rows, openCount)
            const lastVisible = yield* Effect.promise(() => page.locator(rows).last().isVisible())
            assert.isTrue(lastVisible, `${viewport.name}: the last open row is on the screen`)
            const openIds = yield* idsOnScreen(page)
            assert.strictEqual(new Set(openIds).size, openCount, `${viewport.name}: each open row is drawn once`)

            // Answered: its own rows, all of them, read with the tab.
            yield* Effect.promise(() => page.locator(tab('answered')).click())
            yield* drawn(page, 'answered')
            yield* paths.shoot(page, `questions-pages/answered-${viewport.width}.png`)
            yield* seeCount(page, rows, answeredCount)
            // A new tab starts at its top: the list was scrolled to its end in Open, and the first answered row is on the screen.
            const atTop = yield* Effect.promise(() =>
              page.evaluate(() => {
                const list = document.querySelector('[data-questions-list]')
                return {
                  scrollTop: list?.scrollTop ?? -1,
                  firstRowInList: list?.querySelector('[data-question-row]') !== null && list?.querySelector('[data-question-row]') !== undefined,
                }
              }),
            )
            assert.strictEqual(atTop.scrollTop, 0, `${viewport.name}: Answered starts at the top of its list`)
            assert.isTrue(atTop.firstRowInList, `${viewport.name}: the first answered row is in the list`)
            const firstOnScreen = yield* Effect.promise(() => page.locator(rows).first().isVisible())
            assert.isTrue(firstOnScreen, `${viewport.name}: the first answered row is on the screen`)
            const answeredOnScreen = yield* idsOnScreen(page)
            assert.strictEqual(new Set(answeredOnScreen).size, answeredCount, `${viewport.name}: each answered row is drawn`)

            yield* Effect.promise(() => page.close())
          }

          // Answers change the shared server, so each one runs once, after the reads at both widths. The desktop pass answers
          // a second-page question in the page, then one more from elsewhere through the server; the phone pass answers next.
          const page = yield* open(desktop)
          yield* seeAttached(page, '#connection[data-status="connected"]')
          yield* openPanel({ page, kind: 'questions.questions' })
          yield* seeVisible(page, '[data-questions-panel]', 30_000)
          yield* drawn(page, 'open')
          yield* scrollToEnd(page)
          yield* seeCount(page, rows, openCount)

          yield* answerSecondPage(page, { open: openCount, answered: answeredCount })

          // One more answer from elsewhere, through the server: the list keeps its rows, no scrolling.
          const third = yield* Effect.promise(() => page.locator(rows).nth(20).getAttribute('data-question-row'))
          yield* invoke('questions.answer', { id: (third ?? '').replace(/^q:/u, ''), selected: ['Yes'] })
          yield* seeText(page, tab('open'), `Open (${openCount - 2})`)
          yield* seeCount(page, rows, openCount - 2)

          yield* Effect.promise(() => page.close())

          // The same press at phone width, after the desktop page is closed: Open starts at what the desktop pass left.
          const phone1 = yield* open(phone)
          yield* seeAttached(phone1, '#connection[data-status="connected"]')
          yield* openPanel({ page: phone1, kind: 'questions.questions' })
          yield* seeVisible(phone1, '[data-questions-panel]', 30_000)
          yield* drawn(phone1, 'open')
          yield* seeText(phone1, tab('open'), `Open (${openCount - 2})`)
          yield* seeText(phone1, tab('answered'), `Answered (${answeredCount + 2})`)
          yield* seeCount(phone1, rows, pageSize)
          yield* scrollToEnd(phone1)
          yield* seeCount(phone1, rows, pageSize * 2)
          yield* scrollToEnd(phone1)
          yield* seeCount(phone1, rows, openCount - 2)

          yield* answerSecondPage(phone1, { open: openCount - 2, answered: answeredCount + 2 })

          yield* Effect.promise(() => phone1.close())
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }).pipe(Effect.scoped),
      // Justified: 160 asks and 30 answers over the dev server, then two pages each read in full at two widths, and an answer at each width.
      300_000,
    )
  })
})
