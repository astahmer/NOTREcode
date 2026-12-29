import { assert, describe, it } from '@effect/vitest'
import { invokeOperation } from '@notrecode/kernel-test/child'
import type { Page } from '@playwright/test'
import { Effect, Path, Schema } from 'effect'
import { fill, openSession, platform, press, seeCount, seeText, seeVisible, type Viewport } from '@notrecode/web-plugin/testing'

/**
 * "Prompt history…" in the composer's ⋯ menu, on the real dev app at 1280 and 390 px: what the person wrote in other
 * threads, searched, and put after the draft without sending. The desktop pass uses the keyboard alone inside the
 * popover, the phone pass taps and measures a row, so both are drawn by a real browser. Screenshots under `plugins/prompt-stash/artifacts/prompt-history/` with `NOTRECODE_SCREENSHOTS=1`.
 */

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 900 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

const review = 'Review the diff before merging.\n\nCheck the edge cases a test would catch.'
const prompts = {
  'Release 2.4': ['Write the release notes from the last tag', review],
  'Fix the login redirect': ['The login redirect loops on Safari', 'Continue', 'Continue'],
}

const Created = Schema.fromJsonString(Schema.Struct({ id: Schema.String }))

/** Two threads of prompts, written through the page's own door as the person it is signed in as. */
const seed = Effect.fn('seed prompts')(function* (page: Page) {
  const server = yield* Effect.promise(() => page.locator('meta[name="notrecode-server"]').getAttribute('content'))
  const token = yield* Effect.promise(() => page.locator('meta[name="notrecode-token"]').getAttribute('content'))
  assert.isNotNull(server)
  assert.isNotNull(token)
  for (const [title, texts] of Object.entries(prompts)) {
    const thread = yield* invokeOperation({ server, token, operation: 'threads.create', input: { title } }).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Created)),
    )
    for (const text of texts)
      yield* invokeOperation({ server, token, operation: 'messages.send', input: { thread: thread.id, parts: [{ _tag: 'Text', text }] } })
  }
})

const draft = '#message-draft'
const row = '[data-history-prompt]'
const search = '#prompt-history-search'

const openHistory = Effect.fnUntraced(function* (page: Page) {
  yield* Effect.promise(() => page.locator('#composer-more').click())
  yield* Effect.promise(() => page.locator('[data-more-entry="prompts.history"]').click())
  yield* seeVisible(page, '#prompt-history', 20_000)
})

const draftIs = (page: Page, value: string) =>
  Effect.promise(() =>
    page.waitForFunction(
      wanted => {
        const box = document.querySelector('#message-draft')
        return box !== null && 'value' in box && box.value === wanted
      },
      value,
      { timeout: 10_000 },
    ),
  )

describe('web: prompt history', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'lists the person’s prompts of every thread, finds one, and puts it after the draft without sending',
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path
          const { open, paths, pageErrors } = yield* openSession('[]', {
            env: { NOTRECODE_WEB_ENABLE: 'prompt-stash' },
            artifacts: path.resolve(import.meta.dirname, '..', 'artifacts'),
          })
          const first = yield* open(viewports[0]!)
          yield* seed(first)
          yield* Effect.promise(() => first.close())

          for (const viewport of viewports) {
            const page = yield* open(viewport)
            const phone = viewport.touch === true
            yield* fill(page, draft, 'Half a thought')
            yield* openHistory(page)
            // "Continue" was sent twice and stands once, and the newest prompt opens the list.
            yield* seeCount(page, row, 4)
            yield* seeText(page, `${row}:first-child`, 'Continue')
            yield* seeText(page, '#prompt-history', 'Fix the login redirect')
            yield* paths.shoot(page, `prompt-history/list-${viewport.name}.png`)

            if (phone) {
              const height = yield* Effect.promise(() => page.locator(row).first().boundingBox())
              assert.isAtLeast(height?.height ?? 0, 44, 'a row is a finger tall')
              yield* fill(page, search, 'DIFF review')
              yield* seeCount(page, row, 1)
              yield* Effect.promise(() => page.locator(row).tap())
            } else {
              // The mouse rests on the third row: rows that change under it leave the arrow keys and Enter where they were.
              yield* Effect.promise(() => page.locator(row).nth(2).hover())
              // The search box has the focus: typing, the arrow keys and Enter are all it takes.
              yield* Effect.promise(() => page.keyboard.type('re'))
              yield* seeCount(page, row, 3)
              yield* seeText(page, `${row}[data-highlighted]`, 'The login redirect loops')
              yield* Effect.promise(() => page.keyboard.press('ArrowDown'))
              yield* seeText(page, `${row}[data-highlighted]`, 'Review the diff')
              yield* Effect.promise(() => page.keyboard.press('Enter'))
            }

            yield* draftIs(page, `Half a thought\n\n${review}`)
            yield* seeCount(page, '#prompt-history', 0)
            yield* seeCount(page, '[data-message]', 0)
            if (!phone) assert.isTrue(yield* Effect.promise(() => page.locator(draft).evaluate(box => box === document.activeElement)), 'back in the box')

            yield* openHistory(page)
            yield* fill(page, search, 'no such prompt')
            yield* seeText(page, '#prompt-history', 'No prompt of yours holds “no such prompt”')
            yield* paths.shoot(page, `prompt-history/none-${viewport.name}.png`)
            yield* press(page, search, 'Escape')
            yield* seeCount(page, '#prompt-history', 0)
            yield* draftIs(page, `Half a thought\n\n${review}`)
            yield* fill(page, draft, '')
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      180_000,
    )
  })
})
