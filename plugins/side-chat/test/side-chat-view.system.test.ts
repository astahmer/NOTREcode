import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect, Path, Schema } from 'effect'
import { composerValue, fill, openSession, platform, press, pressKey, seeGone, seeText, seeVisible, type Viewport } from '@notrecode/web-plugin/testing'

/**
 * A side chat on the real app: the thread's own view a second time, beside its thread. From the keyboard alone at 1280 px:
 * one key opens it with the cursor in its message box and moves between the two, its question is answered there, the
 * shared messages show on request, `/btw` makes another, each keeps its own draft, and closing, discarding and Undo leave
 * the thread as it was. On a phone it takes the whole tab. `NOTRECODE_SCREENSHOTS=1` writes
 * `plugins/side-chat/artifacts/side-chat-view/{desktop,phone}-*.webp`.
 */

const desktop: Viewport = { name: 'desktop', width: 1280, height: 800 }
const phone: Viewport = { name: 'phone', width: 390, height: 844, touch: true }

const threadAnswer = 'The sweep reads the due wakes, then marks them. Two sweeps can read the same one.'
const sideAnswer = 'Two sweeps overlap: the second reads before the first has marked the wake.'
const nextAnswer = 'Mark and read in one transaction.'
const script = JSON.stringify([{ text: [threadAnswer] }, { text: [sideAnswer] }, { text: [nextAnswer] }])
const modKey = globalThis.process?.platform === 'darwin' ? 'Meta' : 'Control'
const side = '[data-part="side-chat"]'
const main = '[data-part="thread-main"]'
/** The message box with the cursor keeps the plain id; for one draw both may carry it, so each is named by its place. */
const box = '#message-draft'
const sideBox = `${side} ${box}`
const mainBox = `${main} ${box}`

const Created = Schema.Struct({ id: Schema.String })
const Listed = Schema.Struct({ messages: Schema.Array(Schema.Struct({ id: Schema.String })) })

const Quotable = Schema.Struct({
  messages: Schema.Array(Schema.Struct({ id: Schema.String, parts: Schema.Array(Schema.Struct({ text: Schema.optionalKey(Schema.String) })) })),
})
const passage = 'Two sweeps can read the same one.'

/** A thread with one question and its answer, open in the page's one tab. */
const opened = (viewport: Viewport, options: { readonly turns?: string; readonly tools?: ReadonlyArray<string>; readonly onlyReads?: boolean } = {}) =>
  Effect.gen(function* () {
    const path = yield* Path.Path
    const session = yield* openSession(options.turns ?? script, { artifacts: path.join(import.meta.dirname, '..', 'artifacts') })
    if (options.tools !== undefined) yield* session.invoke('config.set', { key: 'agent-loop.agents', value: [{ id: 'default', tools: options.tools }] })
    if (options.onlyReads === true) yield* session.invoke('config.set', { key: 'side-chat.onlyReads', value: true })
    const thread = yield* Effect.flatMap(session.invoke('threads.create', { title: 'Fix the double wake' }), Schema.decodeUnknownEffect(Created))
    yield* session.invoke('messages.send', { thread: thread.id, parts: [{ _tag: 'Text', text: 'Why does the sweep wake the same thread twice?' }] })
    yield* session.invoke('agent.run', { threadId: thread.id, wait: true })
    const page = yield* session.open(viewport)
    yield* Effect.promise(() => page.goto(`${page.url().split('?')[0] ?? ''}?thread=${encodeURIComponent(thread.id)}`))
    yield* seeText(page, '#messages', threadAnswer)
    yield* seeVisible(page, box)
    const count = session.invoke('messages.list', { thread: thread.id, limit: 100 }).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Listed)),
      Effect.map(list => list.messages.length),
    )

    return { session, page, thread: thread.id, count, shoot: (name: string) => session.paths.shoot(page, `side-chat-view/${viewport.name}-${name}.png`) }
  })

/** Whether the cursor is in a message box inside `within`. */
const cursorIn = (page: Page, within: string) =>
  Effect.promise(() => page.waitForFunction(where => document.activeElement?.closest(where) !== null && document.activeElement?.id === 'message-draft', within))
/** Waits until the page paints `highlight`, and only on text inside `within`. */
const markedOnlyIn = (page: Page, highlight: string, within: string) =>
  Effect.promise(() =>
    page.waitForFunction(
      ([name, where]) => {
        const ranges = [...(CSS.highlights.get(name) ?? [])]
        return ranges.length > 0 && ranges.every(range => range.startContainer.parentElement?.closest(where) !== null)
      },
      [highlight, within] as const,
    ),
  )
/** The same screen in the dark theme, then the light one again. */
const inTheDark = <A, E, R>(page: Page, look: Effect.Effect<A, E, R>) =>
  Effect.promise(() => page.emulateMedia({ colorScheme: 'dark' })).pipe(
    Effect.andThen(look),
    Effect.andThen(Effect.promise(() => page.emulateMedia({ colorScheme: 'light' }))),
  )
const count = (page: Page, selector: string) => Effect.promise(() => page.locator(selector).count())
const pressName = (page: Page, name: string) => Effect.promise(() => page.locator(side).getByRole('button', { name, exact: true }).click())
const valueOf = (page: Page, where: string) => Effect.promise(() => composerValue(page.locator(where)))

describe('a side chat is a thread beside its thread', () => {
  it.live(
    'desktop: one key opens it and moves between the two; its answer, its draft and its discard stay its own',
    () =>
      Effect.gen(function* () {
        const { session, page, count: messages, shoot, thread } = yield* opened(desktop)
        const before = yield* messages

        yield* pressKey(page, `${modKey}+Alt+s`)
        yield* seeVisible(page, side)
        yield* cursorIn(page, side)
        yield* seeText(page, `${side} [data-part="side-chat-shared"]`, 'Knows the main thread up to')
        yield* seeVisible(page, `${main} [data-thread-panel="${thread}"]`)
        assert.strictEqual(yield* count(page, `${side} #messages :text("${threadAnswer}")`), 0, 'what it shares is folded away')
        yield* shoot('01-open')

        yield* fill(page, sideBox, 'Which sweep reads first?')
        yield* press(page, sideBox, 'Enter')
        yield* seeText(page, `${side} #messages`, sideAnswer)
        // Its first question is on the page already: the bar says what this is, and of which thread.
        yield* seeText(page, `${side} h2`, 'Side chat')
        yield* seeText(page, `${side} [data-part="side-label"]`, 'Main thread: Fix the double wake')
        assert.strictEqual(yield* messages, before, 'the thread gained nothing')
        assert.strictEqual(yield* count(page, `${side} [data-only-reads-line]`), 0, 'it may write like its thread')
        yield* seeText(page, `${side} [data-part="meter-line"]`, '1 turn')
        yield* shoot('02-answer')
        yield* inTheDark(page, shoot('02-answer-dark'))
        const plus = yield* Effect.promise(() => page.locator(side).getByRole('button', { name: 'Commands, skills and files' }).boundingBox())
        assert.strictEqual(Math.round(plus?.width ?? 0), 32, 'the narrow message box keeps its + whole')
        const agentWord = (where: string) =>
          Effect.promise(() =>
            page
              .locator(`${where} [data-part="tools-label"]`)
              .boundingBox()
              .then(box => box?.width ?? 0),
          )
        assert.isAtMost(yield* agentWord(side), 1, 'its agent chip is the icon alone')
        assert.isAbove(yield* agentWord(main), 1, 'the thread beside it keeps the word')
        const topOf = (where: string) =>
          Effect.promise(() =>
            page
              .locator(`${where} [data-part="composer-card"]`)
              .boundingBox()
              .then(box => Math.round(box?.y ?? -1)),
          )
        assert.strictEqual(yield* topOf(side), yield* topOf(main), 'both message boxes start on one line')

        // The same key moves the cursor between the two, and each keeps its own draft.
        yield* fill(page, sideBox, 'Half a side question')
        yield* pressKey(page, `${modKey}+Alt+s`)
        yield* cursorIn(page, main)
        assert.strictEqual(yield* valueOf(page, mainBox), '')
        yield* fill(page, mainBox, 'Half a message')
        yield* pressKey(page, `${modKey}+Alt+s`)
        yield* cursorIn(page, side)
        assert.strictEqual(yield* valueOf(page, sideBox), 'Half a side question')

        yield* pressName(page, 'Show history')
        yield* seeText(page, `${side} #messages`, threadAnswer)
        yield* seeText(page, `${side} [data-part="side-start"]`, 'Side chat starts here')
        // However far the shared messages were read, the way to hide them stays in sight.
        yield* seeVisible(page, `${side} button:text-is("Hide history")`)
        // Read from its first shared message, as a person does who wants to know what it was given.
        yield* Effect.promise(() =>
          page
            .locator(`${side} #messages [data-message-id]`)
            .first()
            .evaluate(node => node.scrollIntoView({ block: 'center' })),
        )
        yield* shoot('03-shared')
        yield* pressName(page, 'Hide history')
        yield* Effect.promise(() => page.locator(`${side} #messages`, { hasText: threadAnswer }).waitFor({ state: 'detached' }))

        // Its thread goes on: a new side chat from now takes the draft along.
        yield* session.invoke('messages.send', { thread, parts: [{ _tag: 'Text', text: 'Also look at the lease.' }] })
        yield* seeText(page, `${side} [data-part="side-chat-ahead"]`, '1 newer message in the main thread')
        yield* shoot('04-ahead')
        yield* pressName(page, 'Start a new one from here')
        yield* seeText(page, `${side} h2`, 'Side chat')
        yield* cursorIn(page, side)
        assert.strictEqual(yield* valueOf(page, sideBox), 'Half a side question')

        // The list names every side chat of the thread and opens the first again.
        yield* pressName(page, 'Other side chats')
        yield* Effect.promise(() => page.locator('[data-side-chat-menu="list"] [role="menuitem"]').nth(1).waitFor())
        assert.strictEqual(yield* count(page, '[data-side-chat-menu="list"] [role="menuitem"]'), 2)
        yield* shoot('05-list')
        yield* Effect.promise(() => page.locator('[data-side-chat-menu="list"] [role="menuitem"]', { hasText: 'Which sweep reads first?' }).click())
        yield* seeText(page, `${side} #messages`, sideAnswer)

        // Closing gives the cursor back, and the thread its own draft; the header's button shows it again.
        yield* pressKey(page, `${modKey}+Alt+Shift+s`)
        yield* seeGone(page, side)
        yield* cursorIn(page, main)
        assert.strictEqual(yield* valueOf(page, mainBox), 'Half a message')

        // `/btw <question>` always makes another and asks it there.
        yield* fill(page, mainBox, '/btw How is it fixed?')
        yield* press(page, mainBox, 'Enter')
        yield* seeText(page, `${side} #messages`, nextAnswer)
        assert.strictEqual(yield* messages, before + 1, 'only the message the thread was sent')

        // This device keeps it open over a reload.
        yield* Effect.promise(() => page.reload())
        yield* seeText(page, `${side} [data-thread-panel]`, nextAnswer)

        yield* pressName(page, 'Side chat actions')
        yield* shoot('06-actions')
        yield* Effect.promise(() => page.locator('[data-side-chat-menu="more"] [role="menuitem"]', { hasText: 'Archive' }).click())
        yield* seeGone(page, side)
        // Undo opens it again, with what was said in it.
        yield* Effect.promise(() => page.getByRole('button', { name: 'Undo', exact: true }).click())
        yield* seeText(page, `${side} [data-thread-panel]`, nextAnswer)

        // A narrow column keeps every control in sight.
        yield* Effect.promise(() => page.locator(`${side} [role="separator"]`).first().dblclick())
        yield* Effect.promise(() => page.setViewportSize({ width: 1100, height: 800 }))
        const over = yield* Effect.promise(() => page.locator(side).evaluate(node => node.scrollWidth - node.clientWidth))
        assert.isAtMost(over, 0, 'nothing runs out of the column')
        yield* shoot('07-narrow')
        assert.deepStrictEqual(session.pageErrors, [])
      }).pipe(Effect.scoped, Effect.provide(platform)),
    // Justified: one dev server and Chromium, three answered turns and a reload.
    120_000,
  )

  it.live(
    'a passage of the shared messages marked in the side chat is marked and shown there, not in its thread',
    () =>
      Effect.gen(function* () {
        const { session, page, shoot } = yield* opened(desktop)
        yield* pressKey(page, `${modKey}+Alt+s`)
        yield* cursorIn(page, side)
        yield* pressName(page, 'Show history')
        yield* seeText(page, `${side} #messages`, threadAnswer)

        // The draft belongs to the side chat: its mark is drawn in the column alone, though both show the message.
        const fork = yield* Effect.promise(() => page.locator(`${side} [data-thread-panel]`).getAttribute('data-thread-panel'))
        // A fork gives the messages it shares ids of its own.
        const { messages } = yield* Effect.flatMap(session.invoke('messages.list', { thread: fork, limit: 100 }), Schema.decodeUnknownEffect(Quotable))
        const shared = messages.find(each => each.parts.some(part => part.text === threadAnswer))
        assert.isDefined(shared)
        yield* session.invoke('annotations.add', { threadId: fork, text: passage, comment: 'Is this the gap?', messageId: shared?.id })
        yield* seeText(page, `${side} [data-annotations="open"]`, '1 annotation')
        yield* markedOnlyIn(page, 'notre-quote', side)
        assert.strictEqual(yield* count(page, `${main} [data-annotations="open"]`), 0, 'its thread has no draft')
        yield* shoot('08-marked')

        // Sent, then opened again with the shared messages folded away: the quote unfolds them and goes to the passage.
        yield* fill(page, sideBox, 'See my note')
        yield* press(page, sideBox, 'Enter')
        yield* seeText(page, `${side} [data-part="message-quote"]`, 'Is this the gap?')
        yield* seeText(page, `${side} #messages`, sideAnswer)
        yield* pressName(page, 'Hide history')
        yield* Effect.promise(() => page.locator(`${side} [data-message-id="${shared?.id ?? ''}"]`).waitFor({ state: 'detached' }))
        yield* Effect.promise(() => page.locator(`${side} [data-part="message-quote"]`).click())
        yield* seeVisible(page, `${side} [data-message-id="${shared?.id ?? ''}"]`)
        yield* seeVisible(page, `${side} button:text-is("Hide history")`)

        // Now that it is drawn, the same press washes the passage itself, in the column.
        yield* Effect.promise(() => page.locator(`${side} [data-part="message-quote"]`).click())
        yield* markedOnlyIn(page, 'notre-quote-flash', side)
        assert.deepStrictEqual(session.pageErrors, [])
      }).pipe(Effect.scoped, Effect.provide(platform)),
    // Justified: one dev server and Chromium, two answered turns.
    90_000,
  )

  it.live(
    'set to only read, a side chat says so and refuses the change its agent tries, there and nowhere else',
    () =>
      Effect.gen(function* () {
        const turns = JSON.stringify([
          { text: [threadAnswer] },
          { text: ['I will write it down.'], toolCalls: [{ name: 'fs_write', params: { path: 'notes.txt', content: 'from a side chat' } }] },
          { text: ['I can only read here. I would add a lease to the sweep.'] },
        ])
        const { session, page, shoot } = yield* opened(desktop, { turns, tools: ['fs.write'], onlyReads: true })
        yield* pressKey(page, `${modKey}+Alt+s`)
        yield* cursorIn(page, side)
        yield* fill(page, sideBox, 'Write the fix to notes.txt')
        yield* press(page, sideBox, 'Enter')
        yield* seeText(page, `${side} #messages`, 'I can only read here.')
        yield* seeVisible(page, `${side} [data-only-reads-line]`)
        // The refusal did what it should: it is named as one, and nothing reads as a failure.
        yield* seeText(page, `${side} [data-part="fold-refused"]`, '1 refused')
        assert.strictEqual(yield* count(page, `${side} #messages :text("failed")`), 0, 'a refusal is not a failure')
        // Nothing was changed, so the turn's last line names no edited file.
        yield* Effect.promise(() => page.locator(`${side} [data-turn-summary="quiet"]`).waitFor({ state: 'attached' }))
        yield* shoot('09-refused')
        assert.deepStrictEqual(session.pageErrors, [])
      }).pipe(Effect.scoped, Effect.provide(platform)),
    // Justified: one dev server and Chromium, two answered turns.
    90_000,
  )

  it.live(
    'phone: it takes the whole tab, its thread steps out of reach, and closing brings it back',
    () =>
      Effect.gen(function* () {
        const { session, page, shoot, thread } = yield* opened(phone)
        yield* Effect.promise(() => page.locator('#composer-more').tap())
        yield* seeVisible(page, '[data-more-entry="side-chat.btw"]')
        yield* Effect.promise(() => page.locator('[data-more-entry="side-chat.btw"]').tap())
        yield* seeVisible(page, side)
        yield* Effect.promise(() => page.locator(main).waitFor({ state: 'hidden' }))
        const width = yield* Effect.promise(() => page.locator(side).evaluate(node => node.getBoundingClientRect().width))
        assert.approximately(width, 390, 1)
        yield* shoot('01-open')

        const draft = `${side} [id^="message-draft"]`
        yield* fill(page, draft, 'Which sweep reads first?')
        yield* Effect.promise(() => page.locator(side).getByRole('button', { name: /^Send/u }).first().tap())
        yield* seeText(page, `${side} [data-thread-panel]`, sideAnswer)
        // The Send button's tip goes with the pointer.
        yield* Effect.promise(() => page.mouse.move(195, 300))
        yield* Effect.promise(() => page.locator('[role="tooltip"]:visible').waitFor({ state: 'detached' }))
        yield* shoot('02-answer')
        yield* inTheDark(page, shoot('02-answer-dark'))
        for (const name of ['Back to the thread', 'Other side chats', 'Side chat actions']) {
          const target = yield* Effect.promise(() => page.locator(side).getByRole('button', { name, exact: true }).boundingBox())
          assert.isAtLeast(Math.round(target?.height ?? 0), 44, `a finger finds ${name}`)
          assert.isAtLeast(Math.round(target?.width ?? 0), 44, `a finger finds ${name}`)
        }
        const over = yield* Effect.promise(() => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth))
        assert.isAtMost(over, 0, 'nothing runs out of the page')

        // Its thread goes on: what a runtime records there is no message, what somebody says is one.
        yield* session.invoke('messages.send', { thread, parts: [{ _tag: 'Extension', kind: 'agent.external.spent', data: {} }] })
        yield* session.invoke('messages.send', { thread, parts: [{ _tag: 'Text', text: 'Also look at the lease.' }] })
        yield* seeText(page, `${side} [data-part="side-chat-ahead"]`, '1 newer message in the main thread')
        yield* shoot('03-ahead')

        yield* Effect.promise(() => page.locator(side).getByRole('button', { name: 'Back to the thread', exact: true }).tap())
        yield* seeGone(page, side)
        yield* seeVisible(page, main)
        assert.deepStrictEqual(session.pageErrors, [])
      }).pipe(Effect.scoped, Effect.provide(platform)),
    // Justified: one dev server and Chromium, two answered turns.
    90_000,
  )
})
