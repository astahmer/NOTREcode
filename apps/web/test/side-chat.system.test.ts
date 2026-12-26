import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect, Schema } from 'effect'
import { invokeOperation } from '@notrecode/kernel-test/child'
import { fill, openSession, openThreads, platform, pressKey, seeAttached, seeText, seeVisible, type Viewport } from '@notrecode/web-testing'

/**
 * The side chat on the real app: the palette's "Copy side chat answers into the thread" opens the panel in the right dock, the thread keeps
 * its own panel next to it, a question typed there is answered in the side thread, and Promote copies that answer into the
 * thread as a note. The parent's message count proves the panel never posts on its own. At 1280 and 390 px; on a phone the
 * panel is a sheet under a 44 px Ask button. `NOTRECODE_SCREENSHOTS=1` writes
 * `apps/web/artifacts/side-chat-{desktop,phone}-0{1-open,2-answer,3-promoted}.png`.
 * Closed and opened again, it is the same side chat, with its question and its answer, and it goes on.
 */

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

const title = 'Side chat scratch thread'
const parentText = 'the parser drops the last line'
const answerText = 'Read line buffering, not the parser.'
const threadAnswer = 'I look at the parser first.'
const furtherAnswer = 'Yes, the buffer keeps the last line.'
const script = JSON.stringify([{ text: [threadAnswer] }, { text: [answerText] }, { text: [furtherAnswer] }])
const modKey = globalThis.process?.platform === 'darwin' ? 'Meta' : 'Control'
const phone = (viewport: Viewport) => viewport.width < 768

const Thread = Schema.Struct({ id: Schema.String })
const Page = Schema.Struct({ messages: Schema.Array(Schema.Struct({ id: Schema.String, parts: Schema.Array(Schema.Json) })) })

/** The page's transport URL and token, a thread with one message, and the message ids to count later. */
const fixture = (page: Page) =>
  Effect.gen(function* () {
    const server = yield* Effect.promise(() => page.locator('meta[name="notrecode-server"]').getAttribute('content'))
    const token = yield* Effect.promise(() => page.locator('meta[name="notrecode-token"]').getAttribute('content'))
    assert.isNotNull(server, 'the page carries its transport URL')
    assert.isNotNull(token, 'the page carries its token')
    const created = yield* invokeOperation({ server, token, operation: 'threads.create', input: { title } }).pipe(
      Effect.flatMap(body => Schema.decodeUnknownEffect(Schema.fromJsonString(Thread))(body)),
    )
    yield* invokeOperation({ server, token, operation: 'messages.send', input: { thread: created.id, parts: [{ _tag: 'Text', text: parentText }] } })

    return { thread: created.id, server, token }
  })

/** The thread's messages, read from the same connection the page uses. */
const messagesOf = (fixture: { readonly server: string; readonly token: string; readonly thread: string }) =>
  invokeOperation({ server: fixture.server, token: fixture.token, operation: 'messages.list', input: { thread: fixture.thread, limit: 100 } }).pipe(
    Effect.flatMap(body => Schema.decodeUnknownEffect(Schema.fromJsonString(Page))(body)),
  )

const textOf = (message: Schema.Schema.Type<typeof Page>['messages'][number]) =>
  message.parts.flatMap(part => (typeof part === 'object' && part !== null && '_tag' in part && part._tag === 'Text' ? [String(part.text)] : [])).join('\n')

/** Opens the fixture's thread from the list: a phone shows the list from the switcher's Threads tab first. */
const openThread = (page: Page, viewport: Viewport) =>
  Effect.gen(function* () {
    yield* openThreads(page, viewport)
    yield* seeText(page, '#threads li[data-thread]', title)
    yield* Effect.promise(() => page.locator('#threads li[data-thread] button', { hasText: title }).first().click())
    yield* seeText(page, '#thread-title', title)
  })

/** Opens the side chat from the keyboard alone: the palette row, then the panel. */
const openFromPalette = (page: Page) =>
  Effect.gen(function* () {
    yield* pressKey(page, `${modKey}+k`)
    yield* seeAttached(page, '#palette-input')
    yield* fill(page, '#palette-input', 'Copy side chat answers into the thread')
    yield* Effect.promise(async () => {
      const row = page.locator('#palette-list [role="option"]', { hasText: 'Copy side chat answers into the thread' }).first()
      await row.waitFor({ timeout: 0 })
      await row.click()
    })
    yield* seeVisible(page, '#side-chat')
    yield* seeText(page, '#side-chat-title', 'Side chat')
  })

/** The person closes the side chat: on a desktop with Delete on its rail item, on a phone with the button back to the thread. */
const closeSideChat = (page: Page, viewport: Viewport) =>
  Effect.gen(function* () {
    if (phone(viewport)) yield* Effect.promise(() => page.locator('#side-chat-close').click())
    else yield* Effect.promise(() => page.locator('[data-wb-rail="right"] [data-wb-rail-item]', { hasText: 'Side chat' }).first().press('Delete'))
    yield* Effect.promise(() => page.locator('#side-chat').waitFor({ state: 'hidden', timeout: 0 }))
    yield* seeText(page, '#thread-title', title)
  })

/** Asks in the open side chat and waits for the answer to it. */
const askThere = (page: Page, question: string, answer: string) =>
  Effect.gen(function* () {
    yield* fill(page, '#side-chat-input', question)
    yield* pressKey(page, `${modKey}+Enter`)
    yield* seeText(page, '#side-chat-transcript li[data-side-message]', answer)
  })

const sideMessages = (page: Page) => Effect.promise(() => page.locator('#side-chat-transcript li[data-side-message]').allInnerTexts())
/** The id of the thread the open panel shows, from its line under the title. */
const sideThread = (page: Page) =>
  Effect.gen(function* () {
    yield* seeText(page, '#side-chat', 'was opened · ')
    const shown = yield* Effect.promise(() => page.locator('#side-chat').innerText())

    return /was opened · (\S+)/.exec(shown)?.[1]
  })

/** One test per viewport, with the title a `features.json` proof names: the checker matches the string, not a template. */
const titles = {
  desktop: 'desktop: the palette opens the side panel, its question is answered there, and Promote notes it in the thread',
  phone: 'phone: the palette opens the side panel, its question is answered there, and Promote notes it in the thread',
} as const

describe('side chat in the web app', () => {
  for (const viewport of viewports)
    it.live(
      viewport.name === 'phone' ? titles.phone : titles.desktop,
      () =>
        openSession(script).pipe(
          Effect.flatMap(session =>
            Effect.gen(function* () {
              const page = yield* session.open(viewport)
              const scratch = yield* fixture(page)
              const { server, token, thread } = scratch
              yield* invokeOperation({ server, token, operation: 'agent.run', input: { threadId: thread, wait: true } })
              const written = { thread, parts: [{ _tag: 'Text', text: 'and the writer drops one too' }] }
              yield* invokeOperation({ server, token, operation: 'messages.send', input: written })
              yield* openThread(page, viewport)

              const before = yield* messagesOf(scratch)
              assert.isAtLeast(before.messages.length, 3, 'the thread has a few messages, one of them an answer')
              yield* openFromPalette(page)
              // A desktop keeps the thread beside the dock: the side chat opened next to it, never in place of it.
              if (!phone(viewport)) yield* seeVisible(page, '#thread-title')
              yield* session.paths.shoot(page, `side-chat-${viewport.name}-01-open.png`)

              // Keyboard-only: the question is typed into the panel's own box and sent with Mod+Enter.
              yield* Effect.promise(() => page.locator('#side-chat-input').click())
              yield* Effect.promise(() => page.keyboard.type('where should I look?x'))
              yield* pressKey(page, 'Backspace')
              yield* pressKey(page, 'Shift+Enter')
              yield* Effect.promise(() => page.keyboard.type('Next line'))
              assert.strictEqual(yield* Effect.promise(() => page.locator('#side-chat-input').inputValue()), 'where should I look?\nNext line')
              yield* pressKey(page, `${modKey}+Enter`)
              yield* seeText(page, '#side-chat-transcript li[data-side-message]', answerText)
              yield* session.paths.shoot(page, `side-chat-${viewport.name}-02-answer.png`)

              // Asking alone wrote nothing into the thread.
              const asked = yield* messagesOf(scratch)
              assert.strictEqual(asked.messages.length, before.messages.length, 'the answer stayed in the side chat')

              yield* Effect.promise(() => page.locator('button[data-promote]').last().click())
              yield* seeText(page, '#side-chat', 'Copied into the thread as note')
              const promoted = yield* messagesOf(scratch)
              assert.strictEqual(promoted.messages.length, before.messages.length + 1, 'promoting wrote exactly one note')
              assert.include(textOf(promoted.messages.at(-1)!), answerText)
              assert.include(textOf(promoted.messages.at(-1)!), 'From a side chat')
              yield* session.paths.shoot(page, `side-chat-${viewport.name}-03-promoted.png`)

              if (phone(viewport)) {
                // A phone shows the side panel as a sheet, and its Ask button is a 44 px target.
                const box = yield* Effect.promise(() => page.locator('#side-chat').boundingBox())
                const width = yield* Effect.promise(() => page.locator('#side-chat').evaluate(element => element.getBoundingClientRect().width))
                assert.isNotNull(box)
                assert.approximately(Math.round(width), 390, 1)
                const target = yield* Effect.promise(() => page.locator('#side-chat-ask').boundingBox())
                assert.isNotNull(target)
                assert.isAtLeast(Math.round(target!.height), 44, 'the Ask button keeps the 44 px touch target')
                assert.isAtLeast(Math.round(target!.width), 44)
              }

              const first = { thread: yield* sideThread(page), messages: yield* sideMessages(page) }
              assert.isString(first.thread)
              assert.notStrictEqual(first.thread, thread, 'the side chat is a thread of its own')
              assert.lengthOf(first.messages, 2, 'it shows its own question and answer, not the messages it shares')
              // Closing it leaves the same thread: it was never disturbed.
              yield* closeSideChat(page, viewport)
              yield* openFromPalette(page)
              yield* seeText(page, '#side-chat-transcript li[data-side-message]', answerText)
              assert.strictEqual(yield* sideThread(page), first.thread, 'the same side chat')
              assert.deepStrictEqual(yield* sideMessages(page), first.messages)
              yield* askThere(page, 'is the last line kept?', furtherAnswer)
              assert.lengthOf(yield* sideMessages(page), 4, 'it goes on after it was opened again')
              assert.strictEqual((yield* messagesOf(scratch)).messages.length, promoted.messages.length, 'asking again wrote nothing into the thread')

              assert.deepEqual(session.pageErrors, [])
            }),
          ),
          Effect.scoped,
          Effect.provide(platform),
        ),
      120_000,
    )
})
