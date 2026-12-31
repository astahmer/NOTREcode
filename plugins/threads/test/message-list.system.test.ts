import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Clock, Effect, FileSystem, Schema } from 'effect'
import { closeStatus, openSession, openStatus, platform, seeGone, seeVisible, type Viewport } from '@notrecode/web-plugin/testing'

/**
 * The Messages list over a whole thread (owner, 2026-12-24: the turn rail did not show the night's turns): what the
 * person wrote, newest first, whatever page the panel has loaded, and between two messages what the agents did when that
 * went on for hours. A press on a message the page has not loaded reads the page around it and lands on it; Back returns.
 * It stands beside the rail's marks, which stay (owner, 2026-12-24): `web.threadMarks` picks the marks, the button or both,
 * and a phone always has the list.
 *
 * The thread is made up: eighteen messages over three days, one of them followed by a night of agents at work.
 */

const artifacts = `${import.meta.dirname}/../artifacts`

const minute = 60_000

const human = { id: 'local', kind: 'human', installation: null } as const
const agent = { id: 'agent', kind: 'agent', installation: null } as const

/** What the person wrote, oldest first: minutes since the message before, the words, and how the answer starts. */
const asked: ReadonlyArray<readonly [number, string, string]> = [
  [0, 'Set up the bookshop site from the old catalogue export', 'The export has 4,210 books. I kept the ids, so old links still work.'],
  [22, 'The covers are blurry on my laptop', 'They were scaled up from 120 px thumbnails. The site now asks for the 480 px ones.'],
  [35, 'Can people search by author?', 'Yes: the search box takes a title, an author or an ISBN.'],
  [18, 'Put the opening hours in the footer', 'Added, with the holiday hours read from the same calendar.'],
  [260, 'Orders over 40 should ship for free', 'Done. The basket says how much is missing until then.'],
  [41, 'The basket forgets everything when I reload', 'It was kept in memory only. It is stored in the browser now.'],
  [16, 'Write a test for that', 'The test reloads the page with two books in the basket and finds both.'],
  [900, 'Morning. Did the import finish?', 'It did, at 02:14, with 12 books skipped because they have no price.'],
  [9, 'List the 12 so I can fill in the prices', 'They are in skipped.csv, sorted by publisher.'],
  [75, 'Prices are in, import them again', 'All 12 are in the shop. Nothing else changed.'],
  [663, 'The checkout button is hard to find on my phone', 'It sits at the bottom of the screen now, over the summary.'],
  [25, 'Better. Make the total larger too', 'The total is the largest text of the summary now.'],
  [48, 'What is left before we can open?', 'Payment in test mode, the returns page, and the mails after an order.'],
  [12, 'Do all three tonight, I will look in the morning', 'I start with the mails, then the returns page, then payments.'],
  [640, 'Good morning, what is the state?', 'The mails and the returns page are done. Payments wait for your test key.'],
  [14, 'The key is in the vault now', 'Payments work in test mode: three orders went through, one was refused as it should be.'],
  [31, 'Send yourself a test order and show me the mail', 'The mail names the books, the total and the delivery day.'],
  [8, 'Looks good. Shorten the subject line', 'It reads “Your order is on its way” now.'],
]
/** The message followed by the night: how many messages the agents wrote, two minutes apart. */
const nightAfter = 13
const nightMessages = 300

/** The last half past ten in the morning: the messages say good morning, and the night before it is a night. */
const lastMorning = (now: number) => {
  const today = new Date(now).setHours(10, 30, 0, 0)
  return today <= now ? today : new Date(today).setDate(new Date(today).getDate() - 1)
}

/** A `threads.export` document of that thread, its newest message a few minutes before `now`. */
const exported = (now: number) => {
  const spans = asked.reduce((sum, [wait]) => sum + wait, 0)
  let at = now - (spans + 5) * minute
  let seq = 0
  const messages: Array<Schema.Json> = []
  const bea = { ...human, id: 'Bea' } as const
  const say = (author: typeof human | typeof bea | typeof agent, when: number, parts: ReadonlyArray<Schema.Json>) => {
    seq += 1
    messages.push({ id: `m${seq}`, thread: 'bookshop', seq, parts, author, onBehalfOf: null, correlationId: `c${seq}`, at: when })
  }
  for (const [index, [wait, question, answer]] of asked.entries()) {
    at += wait * minute
    say(index === asked.length - 2 ? bea : human, at, [{ _tag: 'Text', text: question }])
    say(agent, at + 20_000, [
      { _tag: 'ToolCall', callId: `read${index}`, tool: 'fs.read', input: { path: 'shop/page.ts' } },
      { _tag: 'ToolResult', callId: `read${index}`, output: { ok: true }, isError: false },
      { _tag: 'Text', text: `${answer}\n\n${'The change is small and the page still loads as fast as before. '.repeat(6)}` },
    ])
    if (index !== nightAfter) continue
    for (let step = 1; step <= nightMessages; step += 1) {
      const edits = step % 10 === 0
      const fails = step % 60 === 0
      say(agent, at + step * 2 * minute, [
        { _tag: 'ToolCall', callId: `night${step}`, tool: edits ? 'fs.edit' : 'fs.read', input: { path: 'shop/mail.ts' } },
        { _tag: 'ToolResult', callId: `night${step}`, output: { ok: !fails }, isError: fails },
        {
          _tag: 'Text',
          text: step === nightMessages ? 'The night is done: mails and returns page finished, payments wait for the test key.' : `Step ${step} is done.`,
        },
      ])
    }
  }
  return {
    format: 'notrecode.threads.export',
    version: 1,
    exportedAt: now,
    thread: {
      id: 'bookshop',
      title: 'Open the bookshop site',
      project: null,
      createdBy: human,
      createdAt: now - (spans + 5) * minute,
      updatedAt: now,
      archivedAt: null,
      forkedFrom: null,
      importedFrom: null,
    },
    messages,
  }
}

const Imported = Schema.Struct({ id: Schema.String })

const rowOf = (words: string) => `#messages [data-turn="user"]:has-text("${words}")`
const list = '[data-part="message-list"]'
const search = '[data-part="message-search"]'
const back = '[data-part="jump-back"]'

/** The words of the row the list is at, and whether it is on screen. */
const active = (page: Page) =>
  Effect.promise(() =>
    page.evaluate(() => {
      const box = document.querySelector('[data-part="message-list"]')
      const row = document.getElementById(box?.getAttribute('aria-activedescendant') ?? '')
      if (box === null || row === null) return ''
      const [pane, own] = [box.getBoundingClientRect(), row.getBoundingClientRect()]
      return own.top >= pane.top - 1 && own.bottom <= pane.bottom + 1 ? row.textContent : `out of view: ${row.textContent}`
    }),
  )

/** Waits until the list's active row holds `words` and is on screen. */
const activeIs = (page: Page, words: string) =>
  Effect.promise(() =>
    page.waitForFunction(
      text => {
        const box = document.querySelector('[data-part="message-list"]')
        const row = document.getElementById(box?.getAttribute('aria-activedescendant') ?? '')
        if (box === null || row === null || !row.textContent.includes(text)) return false
        const [pane, own] = [box.getBoundingClientRect(), row.getBoundingClientRect()]
        return own.top >= pane.top - 1 && own.bottom <= pane.bottom + 1
      },
      words,
      { timeout: 5_000 },
    ),
  ).pipe(Effect.tapDefect(() => Effect.flatMap(active(page), row => Effect.logError(`the active row is: ${row}`))))

/** Waits until the message holding `words` is in the transcript's pane and has held its place for six frames. */
const landedOn = (page: Page, words: string) =>
  Effect.promise(() =>
    page.evaluate(async text => {
      const frame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
      let held = 0
      let last = Number.NaN
      for (let attempt = 0; attempt < 600 && held < 6; attempt += 1) {
        await frame()
        const pane = document.querySelector('[id^="thread-scroll"]')?.getBoundingClientRect()
        const row = [...document.querySelectorAll('#messages [data-turn]')].find(each => each.textContent.includes(text))?.getBoundingClientRect()
        const inView = pane !== undefined && row !== undefined && row.top >= pane.top - 1 && row.top < pane.bottom
        held = inView && Math.abs((row?.top ?? 0) - last) <= 1 ? held + 1 : 0
        last = row?.top ?? Number.NaN
      }
      return held >= 6
    }, words),
  ).pipe(Effect.map(held => assert.isTrue(held, `the thread landed on “${words}”`)))

/** Whether a finger 42 px over a button's foot still meets it: its target is 44 px high. */
const reached = (page: Page, selector: string) =>
  Effect.promise(() =>
    page
      .locator(selector)
      .first()
      .evaluate(button => {
        const box = button.getBoundingClientRect()
        return button.contains(document.elementFromPoint(box.x + box.width / 2, box.bottom - 42))
      }),
  )

/** The buttons `selector` finds that are not whole: a corner or the middle is off the screen or under something else. */
const hidden = (page: Page, selector: string) =>
  Effect.promise(() =>
    page.locator(selector).evaluateAll(buttons =>
      buttons
        .filter(button => {
          const box = button.getBoundingClientRect()
          const [x, y] = [box.x + box.width / 2, box.y + box.height / 2]
          // Words wider than their button are drawn over what is beside it. The words themselves are measured
          // (a Range over the contents), not scrollWidth: an invisible touch target (`::after`) widens scrollWidth
          // without any word leaving the button.
          const words = document.createRange()
          words.selectNodeContents(button)
          const spills = button instanceof HTMLElement && button.innerText.trim() !== '' && words.getBoundingClientRect().width > button.clientWidth + 1
          return (
            spills ||
            [
              [x, y],
              [box.left + 5, box.top + 5],
              [box.right - 5, box.top + 5],
              [box.left + 5, box.bottom - 5],
              [box.right - 5, box.bottom - 5],
            ].some(([left = 0, top = 0]) => !button.contains(document.elementFromPoint(left, top)))
          )
        })
        .map(button => button.textContent),
    ),
  )

/** The outline around the Messages button: `none`, or the focus ring. */
const ring = (page: Page) =>
  Effect.promise(() =>
    page.locator('[data-part="messages-open"]').evaluate(node => (node === document.activeElement ? getComputedStyle(node).outlineStyle : 'not focused')),
  )

/** Moves the pointer off everything it could light up, for a picture. */
const still = (page: Page) => Effect.promise(() => page.mouse.move(0, 0))

/** G then M, with the focus on nothing that would take the letters. */
const openByKeys = (page: Page) =>
  Effect.promise(async () => {
    await page.evaluate(() => (document.activeElement instanceof HTMLElement ? document.activeElement.blur() : undefined))
    await page.keyboard.press('g')
    await page.keyboard.press('m')
    await page.locator(list).waitFor({ state: 'visible', timeout: 20_000 })
  })

const boxOf = (page: Page, selector: string) =>
  Effect.promise(() => page.locator(selector).first().boundingBox()).pipe(Effect.map(box => box ?? assert.fail(`${selector} has no box`)))

/**
 * The popup is placed again once its content has its height. Its positioner is its direct parent (ui-kit writes the inline top and
 * `--available-height` there at every placement). Waits up to 5 s for the placement, then for the box to be the same in two frames
 * in a row, and fails with the facts when either does not come.
 */
const settledBox = (page: Page, selector: string) =>
  Effect.promise(async () => {
    const placed = await page
      .waitForFunction(
        (sel: string) => {
          const el = document.querySelector<HTMLElement>(sel)
          const positioner = el?.parentElement
          return Boolean(
            el &&
            positioner &&
            positioner.style.getPropertyValue('--available-height') !== '' &&
            positioner.style.top !== '' &&
            el.getBoundingClientRect().height > 0,
          )
        },
        selector,
        { timeout: 5_000 },
      )
      .then(
        () => true,
        () => false,
      )
    if (!placed) {
      const viewport = await page.viewportSize()
      const facts = await page.evaluate((sel: string) => {
        const el = document.querySelector<HTMLElement>(sel)
        const parent = el?.parentElement
        return {
          popups: document.querySelectorAll(sel).length,
          popupStyle: el?.getAttribute('style') ?? null,
          popupBox: el?.getBoundingClientRect().toJSON() ?? null,
          parentTag: parent?.tagName ?? null,
          parentStyle: parent?.getAttribute('style') ?? null,
        }
      }, selector)
      assert.fail(`${selector} is not placed within 5 s: viewport ${JSON.stringify(viewport)}, ${JSON.stringify(facts)}`)
    }
    const read = () => page.locator(selector).first().boundingBox()
    const frames = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    const readings = [await read()]
    for (let attempt = 0; attempt < 50; attempt++) {
      await frames()
      const next = await read()
      if (JSON.stringify(next) === JSON.stringify(readings.at(-1))) return next
      readings.push(next)
    }
    return assert.fail(`${selector} did not come to rest in 50 readings: last two ${JSON.stringify(readings.slice(-2))}`)
  }).pipe(Effect.map(box => box ?? assert.fail(`${selector} has no box`)))

describe('web: the Messages list', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'lists the person’s messages newest first over the whole thread, goes to one with the keys or a finger, and comes back',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          yield* fs.makeDirectory(`${artifacts}/message-list`, { recursive: true })
          const { paths, openAt, pageErrors, invoke } = yield* openSession('[]', { artifacts })
          const imported = Schema.decodeUnknownSync(Imported)(
            yield* invoke('threads.import', { document: exported(lastMorning(yield* Clock.currentTimeMillis)), asNew: true }),
          )
          for (const viewport of [
            { name: 'desktop', width: 1280, height: 800 } satisfies Viewport,
            { name: 'phone', width: 390, height: 844, touch: true } satisfies Viewport,
          ]) {
            const phone = viewport.name === 'phone'
            yield* invoke('config.unset', { key: 'web.threadMarks' })
            const page = yield* openAt(viewport, `/?panel=p1&view=thread&thread=${encodeURIComponent(imported.id)}`)
            yield* seeVisible(page, rowOf('Shorten the subject line'), 20_000)
            // The name above the person's first message is the invented one: the session never shows the host's login.
            yield* Effect.promise(() => page.locator('[data-part="author"]:has-text("Robin")').first().waitFor({ timeout: 20_000 }))
            const authors = yield* Effect.promise(() => page.locator('[data-part="author"]').allInnerTexts())
            assert.isTrue(
              authors.some(name => /Robin/u.test(name)),
              `no author reads Robin: ${authors.join(' | ')}`,
            )
            const opener = page.locator('[data-part="messages-open"]')
            const tap = (selector: string) => Effect.promise(() => (phone ? page.locator(selector).first().tap() : page.locator(selector).first().click()))

            yield* landedOn(page, 'Your order is on its way')
            if (phone) {
              yield* Effect.promise(() => opener.waitFor({ state: 'attached' }))
              assert.strictEqual(yield* Effect.promise(() => page.locator('[data-part="turn-rail"]').count()), 0)
            } else {
              yield* seeVisible(page, '[data-part="turn-rail"] [data-turn-seq="1"]', 20_000)
              assert.strictEqual(yield* Effect.promise(() => opener.count()), 0, 'no button beside the marks')
              yield* still(page)
              yield* paths.shoot(page, 'message-list/desktop-06-rail.png')
              // The mark before the night says what the night was, inside its card.
              yield* Effect.promise(() => page.locator('[data-part="turn-rail"] [data-turn-mark][aria-label*="Do all three tonight"]').hover())
              const card = '[data-turn-mark][aria-label*="Do all three tonight"] [data-part="turn-card"]'
              yield* seeVisible(page, card)
              assert.match(
                yield* Effect.promise(() => page.locator(card).innerText()),
                /^User message[^]*Do all three tonight[^]*Agent worked 10 hours\s+\d+:\d\d.* – .*\d+:\d\d.*\s+30 file edits · 5 failed tool calls\s+The night is done/u,
              )
              yield* paths.shoot(page, `message-list/${viewport.name}-07-night-card.png`)
              // The filter's last row opens the list beside the marks, with the caret in its field, each time.
              for (const opening of ['first', 'second']) {
                yield* tap('[data-part="turn-scopes"]')
                yield* seeVisible(page, '[data-part="turn-messages"]')
                yield* tap('[data-part="turn-messages"]')
                yield* seeVisible(page, list, 20_000)
                yield* Effect.promise(() => page.locator('[data-part="turn-messages"]').waitFor({ state: 'hidden', timeout: 5_000 }))
                yield* Effect.promise(() => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))))
                assert.isTrue(
                  yield* Effect.promise(() => page.locator(search).evaluate(node => node === document.activeElement)),
                  `the ${opening} opening has the caret`,
                )
                const [beside, filter] = [yield* settledBox(page, '[data-part="messages"]'), yield* boxOf(page, '[data-part="turn-scopes"]')]
                assert.isAtMost(beside.x + beside.width, filter.x, 'the list hangs beside the marks')
                assert.isAtLeast(beside.y, 0, 'inside the window')
                assert.isAtMost(beside.y + beside.height, viewport.height, 'inside the window')
                assert.strictEqual(yield* Effect.promise(() => page.locator('[data-part="messages"] [role="switch"]').count()), 0, 'the filter hides the calls')
                yield* still(page)
                if (opening === 'first') yield* paths.shoot(page, `message-list/${viewport.name}-08-from-filter.png`)
                yield* Effect.promise(() => page.keyboard.press('Escape'))
                yield* Effect.promise(() => page.locator(list).waitFor({ state: 'detached', timeout: 5_000 }))
              }
            }
            if (!phone) {
              // Two jumps with the marks alone: Back is the only button that comes.
              for (const words of ['search by author', 'covers are blurry']) {
                yield* openByKeys(page)
                yield* Effect.promise(() => page.locator(search).fill(words))
                yield* activeIs(page, words)
                yield* Effect.promise(() => page.keyboard.press('Enter'))
                yield* landedOn(page, words)
              }
              yield* seeVisible(page, back)
              assert.strictEqual(yield* Effect.promise(() => opener.count()), 0)
              yield* still(page)
              yield* paths.shoot(page, `message-list/${viewport.name}-09-jumped-by-default.png`)
              yield* tap('[id$="to-bottom"]')
            }
            // The setting adds the button to the marks, or puts it in their place. The open page follows. A phone folds the
            // button into ⋯, its number with it (`messagesSeat`): there the row keeps that room for Send and the model.
            yield* invoke('config.set', { key: 'web.threadMarks', value: phone ? 'list' : 'both' })
            if (phone) yield* Effect.promise(() => opener.waitFor({ state: 'attached', timeout: 20_000 }))
            else yield* seeVisible(page, '[data-part="messages-open"]', 20_000)
            // The way to the list: the button where the row draws it, the ⋯ entry where it folds it away.
            const openList = Effect.gen(function* () {
              if (!phone) return yield* tap('[data-part="messages-open"]')
              yield* tap('#composer-more')
              yield* seeVisible(page, '[data-more-entry="page:messages"]')
              yield* tap('[data-more-entry="page:messages"]')
            })
            assert.strictEqual(yield* Effect.promise(() => page.locator('[data-part="turn-rail"]').count()), phone ? 0 : 1)

            // At the newest message the buttons cover no word: the transcript ends above them.
            yield* landedOn(page, 'Your order is on its way')
            const words = yield* Effect.promise(() => page.locator('#messages [data-turn="agent"]').last().boundingBox())
            const buttons = yield* boxOf(page, phone ? '#composer-more' : '[data-part="messages-open"]')
            assert.isAtMost((words?.y ?? 0) + (words?.height ?? 0), buttons.y + 1, 'the last message ends above the buttons')
            if (phone) assert.isTrue(yield* reached(page, '#composer-more'), 'a 44 px target')
            if (!phone) yield* still(page)
            yield* paths.shoot(page, `message-list/${viewport.name}-01-thread.png`)

            // G then M opens it on a desktop, a press on a phone. The focus is in the search field, or on a phone in the list,
            // so its keyboard stays down; the active row is the newest message.
            if (phone) yield* openList
            else yield* openByKeys(page)
            yield* seeVisible(page, list, 20_000)
            yield* activeIs(page, 'Shorten the subject line')
            const fieldLabel = page.locator(search)
            assert.strictEqual(yield* Effect.promise(() => fieldLabel.getAttribute('aria-label')), 'Search messages')
            assert.strictEqual(yield* Effect.promise(() => fieldLabel.getAttribute('placeholder')), `Search ${asked.length} messages`)
            const options = page.locator(`${list} [role="option"]`)
            const other = options.filter({ hasText: 'Send yourself a test order' })
            const own = options.filter({ hasText: 'Shorten the subject line' })
            assert.include(yield* Effect.promise(() => other.innerText()), 'Bea: Send yourself a test order')
            assert.notInclude(yield* Effect.promise(() => own.innerText()), 'local:')
            const focused = page.locator(phone ? list : search)
            assert.isTrue(yield* Effect.promise(() => focused.evaluate(node => document.activeElement === node)), 'the focus is in the popup')
            const popup = yield* settledBox(page, '[data-part="messages"]')
            assert.isAtLeast(popup.x, 0, 'inside the window')
            assert.isAtMost(popup.x + popup.width, viewport.width, 'inside the window')
            assert.isAtLeast(popup.y, 0, 'inside the window')
            assert.isAtMost(popup.y + popup.height, viewport.height, 'inside the window')
            // The night between two messages says how long it went on, how much it was and what went wrong.
            const night = page.locator('[data-message-row="work"]').first()
            yield* seeVisible(page, '[data-message-row="work"]')
            assert.match(
              yield* Effect.promise(() => night.innerText()),
              /Agent worked 10 hours\s+\d+:\d\d.* – .*\d+:\d\d.*\s+30 file edits · 5 failed tool calls\s+The night is done/u,
            )
            // A time ends before the words beside it, and opening the list moves nothing under it.
            const overlap = yield* Effect.promise(() =>
              page.locator(`${list} [role="option"]`).evaluateAll(rows =>
                rows.some(row => {
                  const [time, words] = [...row.children].map(cell => {
                    const range = document.createRange()
                    range.selectNodeContents(cell)
                    return range.getBoundingClientRect()
                  })
                  return time !== undefined && words !== undefined && time.right > words.left
                }),
              ),
            )
            assert.isFalse(overlap, 'a time runs into the words beside it')
            assert.deepStrictEqual(yield* boxOf(page, phone ? '#composer-more' : '[data-part="messages-open"]'), buttons, 'the way to it stays where it was')
            if (!phone) assert.isAtLeast(popup.y, 40, 'the tabs stay in sight')
            if (phone) {
              assert.isAtLeast((yield* boxOf(page, '[data-message-row="message"]')).height, 44, 'a row is a 44 px target')
              const cut = yield* Effect.promise(() =>
                page
                  .locator('[data-message-row="message"] > :nth-child(2)')
                  .evaluateAll(titles =>
                    titles.flatMap(each => (each.scrollHeight > each.clientHeight + 1 || each.scrollWidth > each.clientWidth ? [each.textContent] : [])),
                  ),
              )
              assert.deepStrictEqual(cut, [], 'a phone shows these messages whole, on two lines')
              const worked = yield* Effect.promise(() => night.locator('> :nth-child(2)').evaluate(node => node.scrollWidth - node.clientWidth))
              assert.isAtMost(worked, 0, 'and how long the agent worked, whole')
            }
            if (!phone) yield* still(page)
            yield* paths.shoot(page, `message-list/${viewport.name}-02-list.png`)

            // Words in the field leave the messages that hold them, under their days, with the words marked; the field stays put.
            const field = yield* boxOf(page, search)
            yield* Effect.promise(() => page.locator(search).fill('BASKET reload'))
            // The newest of them: the words are in its answer.
            yield* activeIs(page, 'Write a test for that')
            const hits = yield* Effect.promise(() => page.locator(`${list} [role="option"]`).allInnerTexts())
            assert.isTrue(
              hits.length > 0 && hits.every(text => /basket/iu.test(text) && /reload/iu.test(text)),
              `every row holds both words: ${JSON.stringify(hits)}`,
            )
            assert.isAbove(yield* Effect.promise(() => page.locator(`${list} mark`).count()), 1, 'the words are marked')
            assert.isAtMost(Math.abs((yield* boxOf(page, search)).y - field.y), phone ? 24 : 1, 'the field stays under the typing')
            if (!phone) yield* still(page)
            yield* paths.shoot(page, `message-list/${viewport.name}-04-search.png`)
            yield* Effect.promise(() => page.locator(search).fill('zebra'))
            yield* seeVisible(page, `${list} :text("No message has “zebra”.")`)
            yield* Effect.promise(() => page.locator(search).fill(''))
            yield* activeIs(page, 'Shorten the subject line')

            // The oldest message, three days back and not in the loaded page: the thread lands on it.
            if (phone) {
              yield* Effect.promise(() => page.locator(list).evaluate(node => node.scrollTo(0, node.scrollHeight)))
              yield* seeVisible(page, `${list} [role="option"]:has-text("Set up the bookshop site")`)
              yield* tap(`${list} [role="option"]:has-text("Set up the bookshop site")`)
            } else {
              yield* Effect.promise(() => page.keyboard.press('End'))
              yield* activeIs(page, 'Set up the bookshop site')
              yield* Effect.promise(() => page.keyboard.press('Enter'))
            }
            yield* Effect.promise(() => page.locator(list).waitFor({ state: 'detached', timeout: 5_000 }))
            yield* landedOn(page, 'Set up the bookshop site')
            assert.strictEqual(yield* ring(page), phone ? 'not focused' : 'solid', 'the button gets the focus back after a row chosen with the keys')
            // The reader was at the newest message, which has its own arrow: no second way to the same place.
            assert.strictEqual(yield* Effect.promise(() => page.locator(back).count()), 0)
            yield* seeVisible(page, '[id$="to-bottom"]')

            // The list opens on the message the reader is at; Escape closes it and gives the focus back.
            yield* openList
            yield* seeVisible(page, list)
            yield* activeIs(page, 'Set up the bookshop site')
            assert.match(yield* active(page), /You are here/u, 'the list says where the reader is')
            // Opened with the mouse or a finger, the row is only filled: the focus mark is for the keyboard.
            const mark = () => Effect.promise(() => page.locator(`${list} [aria-selected="true"]`).evaluate(row => getComputedStyle(row).boxShadow))
            assert.strictEqual(yield* mark(), 'none', 'no focus mark after a press')
            if (!phone) {
              yield* Effect.promise(() => page.keyboard.press('Escape'))
              yield* Effect.promise(() => page.locator(list).waitFor({ state: 'detached', timeout: 5_000 }))
              assert.isTrue(yield* Effect.promise(() => opener.evaluate(node => document.activeElement === node)), 'the focus is back on the button')
              assert.strictEqual(yield* ring(page), 'solid', 'and says so after Escape')
              yield* Effect.promise(() => page.keyboard.press('Enter'))
              yield* seeVisible(page, list)
              yield* activeIs(page, 'Set up the bookshop site')
              yield* Effect.promise(() => page.keyboard.press('ArrowUp'))
              yield* activeIs(page, 'The covers are blurry')
              assert.notStrictEqual(yield* mark(), 'none', 'the keys mark the row they are on')
              assert.notMatch(yield* active(page), /You are here/u, 'the reader has not moved yet')
            }

            // From here a second jump offers the way back, and Back takes it.
            yield* tap(`${list} [role="option"]:has-text("Can people search by author?")`)
            yield* landedOn(page, 'Can people search by author?')
            yield* seeVisible(page, back)
            assert.match(
              yield* Effect.promise(() => page.locator(back).innerText()),
              phone ? /^Go back$/u : /^Back to where you were$/u,
              'Back says where it goes',
            )
            if (phone) assert.isTrue(yield* reached(page, back), 'a 44 px target')
            assert.strictEqual(yield* ring(page), 'not focused', 'no ring after a row chosen with the mouse or a finger')
            if (!phone) yield* still(page)
            yield* paths.shoot(page, `message-list/${viewport.name}-03-jumped.png`)
            // Every button of the row stays whole, in a low window and with Status open; a phone's Status is a sheet over the
            // message box, and the way back to the newest message stands on it.
            const jumps = '[data-part="jumps"] button'
            assert.deepStrictEqual(yield* hidden(page, jumps), [], 'every button is whole')
            yield* Effect.promise(() => page.setViewportSize({ width: viewport.width, height: 420 }))
            assert.deepStrictEqual(yield* hidden(page, jumps), [], 'and in a low window')
            yield* openStatus(page)
            yield* seeVisible(page, '[data-part="thread-status"][data-open]')
            // The sheet's height reaches the buttons a frame after it is drawn.
            yield* Effect.promise(() => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))))
            assert.deepStrictEqual(yield* hidden(page, phone ? '[data-part="thread-edge"] button' : jumps), [], 'and with Status open')
            yield* Effect.promise(() => page.setViewportSize({ width: viewport.width, height: viewport.height }))
            yield* Effect.promise(() => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))))
            assert.deepStrictEqual(yield* hidden(page, phone ? '[data-part="thread-edge"] button' : jumps), [], 'at any height')
            if (phone) {
              const beside = yield* Effect.promise(() =>
                page.evaluate(() =>
                  [...document.querySelectorAll('[data-part="jumps"] button')]
                    .filter(each => each.closest('[data-part="thread-edge"]') === null && each.checkVisibility({ visibilityProperty: true }))
                    .map(each => each.getAttribute('aria-label')),
                ),
              )
              assert.deepStrictEqual(beside, [], "no button of the row under the sheet looks out beside the sheet's own")
              const above = yield* Effect.promise(() =>
                page.evaluate(() => {
                  const card = document.querySelector('[data-part="composer-card"]')!
                  const sheet = document.querySelector('[data-part="thread-status"][data-open]')!
                  const { clipPath, outlineStyle, outlineWidth, outlineOffset } = getComputedStyle(card)
                  const clipped = /^inset\((\d+)px/u.exec(clipPath)
                  const ring = outlineStyle === 'none' ? 0 : parseFloat(outlineWidth) + parseFloat(outlineOffset)
                  const drawnFrom = card.getBoundingClientRect().top + (clipped === null ? -ring : Number(clipped[1]))
                  return Math.max(0, sheet.getBoundingClientRect().top - drawnFrom)
                }),
              )
              assert.strictEqual(above, 0, 'nothing of the message box, its focus ring included, looks out above the sheet')
            }
            yield* paths.shoot(page, `message-list/${viewport.name}-05-status.png`)
            if (phone) yield* closeStatus(page)
            else yield* tap('[data-ui-item="core:status"] button')
            yield* seeGone(page, '[data-part="thread-status"][data-open]')
            yield* tap(back)
            yield* landedOn(page, 'Set up the bookshop site')
            assert.strictEqual(yield* Effect.promise(() => page.locator(back).count()), 0, 'one step back, then the button leaves')

            if (phone) {
              yield* invoke('config.set', { key: 'web.threadMarks', value: 'both' })
              yield* Effect.promise(() => page.reload())
              yield* Effect.promise(() => opener.waitFor({ state: 'attached' }))
              assert.strictEqual(yield* Effect.promise(() => page.locator('[data-part="turn-rail"]').count()), 0, 'both applies only on wide screens')
            }
            if (!phone) {
              // Without the marks the list offers what their filter did. Hide tool calls leaves the conversation alone, in the
              // address, so a reload keeps it.
              yield* invoke('config.set', { key: 'web.threadMarks', value: 'list' })
              yield* seeGone(page, '[data-part="turn-rail"]')
              const calls = '#messages [data-part="tool"], #messages [data-part="calls"]'
              yield* tap('[data-part="messages-open"]')
              yield* seeVisible(page, list)
              yield* tap('[data-part="messages"] [role="switch"]')
              yield* Effect.promise(() => page.waitForURL(/turnScope=users/u))
              yield* Effect.promise(() => page.waitForFunction(selector => document.querySelector(selector) === null, calls, { timeout: 5_000 }))
              // The reader is at the oldest message, and the reload puts them back there: the newest one is not on the page.
              yield* landedOn(page, 'Set up the bookshop site')
              yield* Effect.promise(() => page.reload())
              yield* landedOn(page, 'Set up the bookshop site')
              yield* tap('[data-part="messages-open"]')
              yield* seeVisible(page, '[data-part="messages"] [role="switch"][aria-checked="true"]', 20_000)
            }

            assert.deepStrictEqual(pageErrors, [], 'no page errors')
            yield* Effect.promise(() => page.close())
          }
        }).pipe(Effect.scoped),
      // Boots the dev server and Chromium, imports a 336-message thread, then walks it on two screens.
      240_000,
    )
  })
})
