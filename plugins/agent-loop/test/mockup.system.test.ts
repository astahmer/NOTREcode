import { assert, describe, expect, it } from '@effect/vitest'
import { AnswerFiles } from '@notrecode/threads/contracts/answer-files'
import { openSession, openStatus, platform, servedSession, type Viewport } from '@notrecode/web-plugin/testing'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { deliverablesDecisions, deliverablesPage } from './mockup-page.ts'
import { Asked, Created, desktop, ownerOf, type Page, phone } from './review-pages.ts'

/**
 * A mockup set on the real dev app and on the built one, where the page's bridge is minified: opened from the thread's
 * card, each option drawn in place without loading the page again, a comment put on the page by pointer and by keyboard,
 * an answer kept over a reload, and only Send tells the agent. At 1280 and 390 px; `NOTRECODE_SCREENSHOTS=1` writes
 * `artifacts/mockup/{desktop,phone}-*.png`.
 */

const Answered = Schema.Struct({
  status: Schema.String,
  answer: Schema.NullOr(Schema.Struct({ selected: Schema.Array(Schema.String), custom: Schema.NullOr(Schema.String), attachments: AnswerFiles })),
})
type Owner = Effect.Success<ReturnType<typeof ownerOf>>

const walk = Effect.fn('mockup walk')(function* <E, R>(options: {
  readonly page: Page
  readonly viewport: Viewport
  readonly call: Owner['call']
  readonly shoot: (name: string) => Effect.Effect<void, E, R>
}) {
  const { page, viewport, call, shoot } = options
  const onPhone = viewport === phone
  const at = (selector: string) => page.locator(selector).first()
  const sees = (selector: string, text?: string | RegExp) =>
    Effect.promise(() =>
      page
        .locator(selector)
        .filter(text === undefined ? {} : { hasText: text })
        .first()
        .waitFor({ state: 'visible', timeout: 15_000 }),
    )
  const press = (selector: string) => Effect.promise(() => (onPhone ? at(selector).tap() : at(selector).click()))
  const inside = page.frameLocator('[data-mockup-page]')
  const draws = (decision: string, option: string) =>
    Effect.promise(() => inside.locator(`html[data-pick-${decision}="${option}"]`).waitFor({ state: 'attached', timeout: 15_000 }))
  const side = (option: string) => page.frameLocator(`[data-mockup-side-page="${option}"]`)
  /** Every option of a decision is on screen at once, each drawn as itself: real pages on a wide screen, small stills on a phone. */
  const drawsBeside = (decision: string, options: ReadonlyArray<string>) =>
    Effect.forEach(options, option =>
      Effect.promise(() =>
        (onPhone ? page.frameLocator(`[data-mockup-tile="${option}"] iframe`) : side(option))
          .locator(`html${onPhone ? '[data-thumbnail]' : ':not([data-thumbnail])'}[data-pick-${decision}="${option}"]`)
          .waitFor({ state: 'attached', timeout: 15_000 }),
      ),
    )
  const rowSays = (decision: string, text: string | RegExp) =>
    Effect.gen(function* () {
      if (onPhone) yield* press('[data-mockup-list]')
      yield* sees(`[data-mockup-decision="${decision}"]`, text)
      if (onPhone) yield* press('[data-mockup-list]')
    })

  /** Files given as a person gives them without the picker: pasted where the focus is, or dropped on a part of the window. */
  const give = (how: 'paste' | 'drop', selector: string, name: string, type: string, base64: string) =>
    Effect.promise(() =>
      page
        .locator(selector)
        .first()
        .evaluate(
          (node, file) => {
            const data = new DataTransfer()
            data.items.add(new File([Uint8Array.from(atob(file.base64), each => each.charCodeAt(0))], file.name, { type: file.type }))
            if (file.how === 'paste') node.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }))
            else
              for (const kind of ['dragenter', 'dragover', 'drop'])
                node.dispatchEvent(new DragEvent(kind, { dataTransfer: data, bubbles: true, cancelable: true }))
          },
          { how, name, type, base64 },
        ),
    )
  const pictures = (count: number) =>
    Effect.promise(() =>
      page.waitForFunction(
        wanted => {
          const images = [...document.querySelectorAll('[data-mockup-files] img')]
          return (
            document.querySelector('[data-mockup-files] [aria-busy="true"]') === null &&
            images.length === wanted &&
            images.every(each => each instanceof HTMLImageElement && each.complete && each.naturalWidth > 0)
          )
        },
        count,
        { timeout: 20_000 },
      ),
    )

  const thread = yield* call('threads.create', { title: 'Deliverables page' }, Created)
  const { questionId } = yield* call(
    'questions.ask',
    {
      threadId: thread.id,
      questions: [{ question: 'How should the Deliverables page work?', mockup: { page: deliverablesPage, decisions: deliverablesDecisions } }],
    },
    Asked,
  )
  yield* Effect.promise(() => page.goto(`${new URL(page.url()).origin}/?thread=${encodeURIComponent(thread.id)}`))
  const look = `[data-question-look="${questionId}"]`
  const opens = Effect.gen(function* () {
    yield* openStatus(page, '', look)
    yield* Effect.promise(() => at(look).click())
    yield* sees(onPhone ? '[data-mockup-page]' : '[data-mockup-side]')
  })
  yield* opens

  /** What the before/after comparator can do, on real pages: move together, real size, outlines, and answering in place. */
  const compares = Effect.gen(function* () {
    // One page is scrolled, the other follows. These two fit their side, so they are made longer for as long as it takes.
    const longer = (by: string) =>
      Effect.forEach(['list', 'grid'], option =>
        Effect.promise(() =>
          side(option)
            .locator('body')
            .evaluate((body, height) => void (body.style.paddingBottom = height), by),
        ),
      )
    yield* longer('1500px')
    const scrollOf = (option: string) =>
      side(option)
        .locator('html')
        .evaluate(root => (root.ownerDocument.scrollingElement ?? root).scrollTop)
    yield* Effect.promise(() =>
      side('grid')
        .locator('html')
        .evaluate(root => root.ownerDocument.scrollingElement?.scrollTo(0, 60)),
    )
    yield* Effect.promise(() => expect.poll(() => scrollOf('list'), { timeout: 15_000 }).toBeGreaterThan(0))
    yield* Effect.promise(() =>
      side('grid')
        .locator('html')
        .evaluate(root => root.ownerDocument.scrollingElement?.scrollTo(0, 0)),
    )
    yield* Effect.promise(() => expect.poll(() => scrollOf('list'), { timeout: 15_000 }).toBe(0))
    yield* longer('')

    // Real size: a page is drawn at its own width, and moving one sideways moves both.
    const scaleOf = (option: string) =>
      page
        .locator(`[data-mockup-side-page="${option}"]`)
        .evaluate(frame => frame.getBoundingClientRect().width / (frame instanceof HTMLElement ? frame.offsetWidth : 1))
    assert.isBelow(yield* Effect.promise(() => scaleOf('list')), 0.95, 'fitted at first')
    yield* Effect.promise(() => page.keyboard.press('z'))
    yield* Effect.promise(() => expect.poll(() => scaleOf('list'), { timeout: 15_000 }).toBeCloseTo(1, 2))
    const view = (option: string) => page.locator(`[data-mockup-side="${option}"] [data-mockup-view]`)
    yield* Effect.promise(() => view('list').evaluate(node => void (node.scrollLeft = 50)))
    yield* Effect.promise(() => expect.poll(() => view('grid').evaluate(node => node.scrollLeft), { timeout: 15_000 }).toBe(50))
    yield* Effect.promise(() => page.keyboard.press('z'))
    yield* Effect.promise(() => expect.poll(() => scaleOf('list'), { timeout: 15_000 }).toBeLessThan(0.95))

    // List and grid are two different pages: that is said, and nothing is outlined.
    yield* press('[data-mockup-outlines]')
    yield* sees('[data-mockup-message]', 'Too much differs from B · Grid to outline: A · List.')
    yield* press('[data-mockup-outlines]')
    yield* Effect.promise(() => at('[data-mockup-message]').waitFor({ state: 'detached', timeout: 15_000 }))
  })

  // It opens on the first open decision: its options side by side on a wide screen, where a press opens one large and
  // Escape puts it back; on a phone the recommended one is drawn. Nothing is chosen.
  if (!onPhone) {
    yield* drawsBeside('layout', ['list', 'grid'])
    yield* shoot('01-first')
    yield* compares
    yield* press('[data-mockup-large="grid"]')
    yield* sees('[data-mockup-page]')
    yield* Effect.promise(() => page.keyboard.press('Escape'))
    yield* sees('[data-mockup-side="list"]')
    yield* press('[data-mockup-large="grid"]')
  }
  yield* draws('layout', 'grid')
  yield* sees('[data-mockup-recommended="grid"]', 'Recommended.')
  yield* sees('[data-mockup-progress]', '3 open')
  yield* rowSays('layout', 'Not chosen')
  yield* shoot(onPhone ? '01-first' : '01-large')
  const small = yield* Effect.promise(() =>
    page.locator('[data-mockup-window] button:visible').evaluateAll(all =>
      all.flatMap(each => {
        const { height } = each.getBoundingClientRect()
        return height > 0 && height < 44 ? [`${each.textContent ?? ''}: ${String(height)}`] : []
      }),
    ),
  )
  if (onPhone) assert.deepStrictEqual(small, [], 'every button is a finger high')
  assert.isFalse(yield* Effect.promise(() => page.evaluate(() => document.documentElement.scrollWidth > innerWidth)), 'nothing runs out of the window')

  // Another option is drawn in the same document: what the page itself holds stays.
  yield* Effect.promise(() => inside.locator('input').fill('kept'))
  if (onPhone) yield* press('[data-mockup-option="list"]')
  else {
    yield* Effect.promise(() => at('[data-mockup-choose]').focus())
    yield* Effect.promise(() => page.keyboard.press('ArrowRight'))
  }
  yield* draws('layout', 'list')
  assert.strictEqual(yield* Effect.promise(() => inside.locator('input').inputValue()), 'kept', 'the page is not loaded again')
  yield* Effect.promise(() => inside.locator('input').fill(''))

  // A comment on the page itself, on the option it was written about.
  yield* press('[data-mockup-aim]')
  yield* sees('[data-mockup-message]', 'Press what you want to comment on')
  const target = inside.locator('[data-anchor="file-2"] b')
  if (onPhone) yield* Effect.promise(() => target.tap())
  else {
    yield* Effect.promise(() => target.hover())
    yield* shoot('02-aim')
    yield* Effect.promise(() => target.click())
  }
  yield* Effect.promise(() => page.locator('[data-mockup-card-words]:focus').waitFor({ state: 'visible', timeout: 15_000 }))
  yield* Effect.promise(() => page.keyboard.type('Show the size too'))
  yield* sees('[data-mockup-pin="layout-1"]')
  yield* shoot('03-comment')
  yield* press('[data-mockup-card-done]')
  yield* press('[data-mockup-aim]')
  yield* press('[data-mockup-option="grid"]')
  yield* draws('layout', 'grid')
  yield* Effect.promise(() => at('[data-mockup-pin="layout-1"]').waitFor({ state: 'detached', timeout: 15_000 }))
  yield* sees('[data-mockup-comment="layout-1"]', 'on A')
  yield* press('[data-mockup-comment="layout-1"]')
  yield* draws('layout', 'list')
  yield* press('[data-mockup-card-done]')

  yield* press('[data-mockup-compare]')
  yield* drawsBeside('layout', ['list', 'grid'])
  if (!onPhone) {
    // The comment stands on the option it is about, and is written on beside the others.
    yield* sees('[data-mockup-side="list"] [data-mockup-pin="layout-1"]')
    yield* press('[data-mockup-pin="layout-1"]')
    yield* sees('[data-mockup-side="list"] [data-mockup-card="layout-1"]')
    yield* press('[data-mockup-card-done]')
  }
  assert.isTrue(
    yield* Effect.promise(() =>
      page.locator('li:has(> [data-mockup-tile]), [data-mockup-side]').evaluateAll(all => all.every(each => each.scrollHeight <= each.clientHeight + 1)),
    ),
    'no card cuts its Choose button off',
  )
  yield* shoot('04-compare')
  yield* press(onPhone ? '[data-mockup-tile="list"]' : '[data-mockup-large="list"]')
  yield* sees('[data-mockup-page]')

  // Choose goes on to the next open decision, on a page that already has the pick: from a card in Compare, or under the page.
  if (!onPhone) {
    yield* Effect.promise(() => page.keyboard.press('s'))
    yield* sees('[data-mockup-side="list"]')
  }
  yield* press('[data-mockup-choose="list"]')
  yield* sees('h3', 'File actions')
  if (!onPhone) {
    // These differ in a button or two: each is outlined where it stands.
    yield* drawsBeside('actions', ['hover', 'always', 'menu'])
    yield* Effect.promise(() => page.keyboard.press('o'))
    yield* sees('[data-mockup-message]', 'what differs from C · In a menu')
    yield* Effect.promise(() => side('always').locator('[data-notre-differs]').first().waitFor({ state: 'visible', timeout: 15_000 }))
    yield* shoot('09-outlines')
    yield* Effect.promise(() => page.keyboard.press('o'))
    yield* Effect.promise(() => side('always').locator('[data-notre-differs]').first().waitFor({ state: 'detached', timeout: 15_000 }))
    yield* press('[data-mockup-large="menu"]')
  }
  yield* draws('layout', 'list')
  yield* draws('actions', 'menu')
  yield* rowSays('layout', 'A · List')

  // Ask for something else, closest to what is on screen, in the person's words.
  yield* press('[data-mockup-option="always"]')
  yield* press('[data-mockup-change]')
  yield* Effect.promise(() => page.locator('[data-mockup-note]:focus').waitFor({ state: 'visible', timeout: 15_000 }))
  yield* Effect.promise(() => page.keyboard.type('Icons instead of words'))
  yield* sees('[data-mockup-note-saved="true"]', 'Saved')

  // Pictures of what is meant: one from the file picker, one pasted, and a dropped file.
  const fs = yield* FileSystem.FileSystem
  const kept = (name: string) =>
    fs.readFile(new URL(`../artifacts/answer-files/${name}`, import.meta.url).pathname).pipe(Effect.map(bytes => Buffer.from(bytes)))
  const reference = yield* kept('desktop-light.webp')
  const chooser = page.waitForEvent('filechooser')
  yield* press('[data-mockup-attach]')
  yield* Effect.promise(async () => (await chooser).setFiles([{ name: 'icons.webp', mimeType: 'image/webp', buffer: reference }]))
  yield* pictures(1)
  const pasted = yield* kept('phone-light.webp')
  yield* give('paste', '[data-mockup-note]', 'image.webp', 'image/webp', pasted.toString('base64'))
  yield* pictures(2)
  yield* give('drop', '[data-mockup-note]', 'labels.txt', 'text/plain', btoa('Open, Share, Rename'))
  yield* sees('[data-mockup-files]', 'labels.txt')
  yield* sees('[data-mockup-note-saved="true"]', 'Saved')
  yield* shoot('05-change')

  // The browser goes away in the middle: nothing given is lost, and a file can still be taken away.
  yield* Effect.promise(() => page.reload())
  yield* opens
  yield* sees('h3', 'Grouping')
  if (onPhone) yield* press('[data-mockup-list]')
  yield* press('[data-mockup-decision="actions"]')
  yield* pictures(2)
  yield* press('[data-mockup-files] [aria-label="Remove labels.txt"]')
  yield* Effect.promise(() => page.locator('[aria-label="Remove labels.txt"]').waitFor({ state: 'detached', timeout: 15_000 }))
  yield* pictures(2)
  if (onPhone) yield* press('[data-mockup-list]')
  yield* press('[data-mockup-decision="groups"]')
  yield* rowSays('actions', 'To change: B · Always shown')
  yield* Effect.promise(() =>
    page.waitForFunction(() => Object.keys(localStorage).every(name => !name.startsWith('notrecode.mockup.unsaved.')), undefined, { timeout: 15_000 }),
  )

  if (!onPhone) {
    // The same comment without a pointer: C, Tab to the element, Enter; Escape twice goes back to the decision.
    yield* Effect.promise(() => at('[data-mockup-choose]').focus())
    yield* Effect.promise(() => page.keyboard.press('c'))
    yield* Effect.promise(() => page.waitForFunction(() => document.activeElement?.hasAttribute('data-mockup-side-page'), undefined, { timeout: 15_000 }))
    // The options stay side by side: the one Choose has the focus on takes the keys.
    yield* Effect.promise(() => page.keyboard.press('Tab'))
    yield* Effect.promise(() => page.keyboard.press('Enter'))
    yield* Effect.promise(() => page.locator('[data-mockup-card-words]:focus').waitFor({ state: 'visible', timeout: 15_000 }))
    yield* sees('[data-mockup-card]', 'On “Deliverables”')
    yield* Effect.promise(() => page.keyboard.press('Escape'))
    yield* Effect.promise(() => page.keyboard.press('Escape'))
    yield* Effect.promise(() => at('[data-mockup-message]').waitFor({ state: 'detached', timeout: 15_000 }))
    yield* sees('[data-mockup-side]')
  }

  // Every pick on one page; one decision may stay open.
  if (onPhone) {
    yield* press('[data-mockup-list]')
    yield* shoot('06-list')
  }
  yield* press('[data-mockup-decision="together"]')
  yield* sees('h3', 'All together')
  yield* rowSays('actions', 'To change: B · Always shown')
  yield* rowSays('groups', 'A · By day, not chosen')
  yield* draws('layout', 'list')
  yield* draws('actions', 'always')
  yield* press('[data-mockup-comment-all]')
  yield* Effect.promise(() => page.keyboard.type('Calm and clear.'))
  yield* give('paste', '[data-mockup-comment-all]', 'image.webp', 'image/webp', reference.toString('base64'))
  yield* pictures(1)
  yield* shoot('07-together')
  const before = yield* call('questions.get', { id: questionId }, Answered)
  assert.strictEqual(before.status, 'open', 'the agent hears nothing before Send')

  yield* press('[data-mockup-send]')
  yield* Effect.promise(() => at('[data-mockup-window]').waitFor({ state: 'detached', timeout: 20_000 }))
  const sent = yield* call('questions.get', { id: questionId }, Answered)
  assert.strictEqual(sent.status, 'answered')
  const words = sent.answer?.custom ?? ''
  assert.match(
    words,
    /^1\. Layout \(layout\): chosen A · List\n {3}- on A · List at “Startup time, before and after” #file-2 \(.+ px wide\): Show the size too\n/u,
  )
  assert.include(
    words,
    '2. File actions (actions): change it, closest is B · Always shown\n   Note: Icons instead of words\n   Files: icons.webp (file 1), image.webp (file 2)',
  )
  assert.include(words, '3. Grouping (groups): open, not chosen')
  assert.include(words, 'Comment on the whole set: Calm and clear.\nFiles for the whole set: icons.webp (file 1)')
  assert.deepStrictEqual(
    sent.answer?.attachments?.map(file => file.name),
    ['icons.webp', 'image.webp'],
    'a picture given twice is sent once',
  )
  assert.strictEqual(yield* Effect.sync(() => new URL(page.url()).searchParams.get('p.agent-loop.review')), null, 'the address no longer names it')
  // Both the side card and the phone's status sheet stop counting it as waiting.
  yield* Effect.promise(() => page.getByText('1 waiting').first().waitFor({ state: 'hidden', timeout: 15_000 }))
  yield* shoot('08-thread')
})

describe('web: a mockup set', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    for (const viewport of [desktop, phone])
      it.effect(
        `is looked at, commented and answered at ${String(viewport.width)} px`,
        () =>
          Effect.gen(function* () {
            const { open, pageErrors, paths } = yield* openSession('[]', { artifacts: new URL('../artifacts', import.meta.url).pathname })
            const fs = yield* FileSystem.FileSystem
            const path = yield* Path.Path
            yield* fs.makeDirectory(path.join(paths.artifacts, 'mockup'), { recursive: true })
            const page = yield* open(viewport)
            const { call } = yield* ownerOf(page)
            yield* walk({ page, viewport, call, shoot: name => paths.shoot(page, `mockup/${viewport.name}-${name}.png`) })
            assert.deepStrictEqual(pageErrors, [])
          }).pipe(Effect.scoped),
        // A dev server, its page and a Chromium context: the page's frame and its bridge exist only in a browser.
        180_000,
      )

    it.effect(
      'works on the built app, where the bridge is minified',
      () =>
        Effect.gen(function* () {
          const { call, loginLink, open, pageErrors } = yield* servedSession({ mintedOwner: true })
          const page = yield* open(desktop, desktop.name)
          const link = yield* loginLink('owner')
          yield* Effect.promise(() => page.goto(link))
          yield* Effect.promise(() => page.locator('#connection[data-status="connected"]').waitFor({ state: 'attached', timeout: 60_000 }))
          yield* walk({
            page,
            viewport: desktop,
            call: (operation, input, answer) =>
              Effect.flatMap(call('owner', operation, input), body => Schema.decodeUnknownEffect(Schema.fromJsonString(answer))(body)),
            shoot: () => Effect.void,
          })
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // A whole web build, a real `notre serve` and a Chromium context.
      300_000,
    )
  })
})
