import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect } from 'effect'
import { click, fill, notreCli, openSession, platform, press, seeAttached, seeText, type Viewport } from '@notrecode/web-testing'
import { openFolds } from '@notrecode/web-testing/folds'

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

const answer = ['Here is a helper:\n\n', '```ts\nexport const add = (a: number, b: number) => a + b\n```\n\n', '| a | b |\n| - | -: |\n| 1 | 2 |\n']

/** An agent's mail whose body is a table wider than any card: a land queue's status, as agents mail one another. */
const wideMail = [
  '| status | owner thread | revision | note |',
  '| - | - | - | - |',
  ...Array.from(
    { length: 14 },
    (_, row) =>
      `| landed 6b18637260${String(row)} | Debugging fullscreen setup and stuck turns ${String(row)} | ${'f'.repeat(40)} | pushed after the gate ${String(row)} |`,
  ),
].join('\n')

/** Where a card and its first table cell sit, against the turn that holds the card. */
const mailBox = (page: Page) =>
  Effect.promise(() =>
    page.locator('#messages [data-mail]').evaluate(turn => {
      const left = (selector: string) => turn.querySelector(selector)?.getBoundingClientRect().left ?? Number.NaN
      const bubble = turn.querySelector('[data-part="message-bubble"]')?.getBoundingClientRect()
      const scroll = turn.querySelector('[data-markdown-table="scroll"]')
      return {
        turnLeft: turn.getBoundingClientRect().left,
        turnRight: turn.getBoundingClientRect().right,
        bubbleLeft: bubble?.left ?? Number.NaN,
        bubbleRight: bubble?.right ?? Number.NaN,
        bubbleBottom: bubble?.bottom ?? Number.NaN,
        cellLeft: left('td'),
        cellTop: turn.querySelector('td')?.getBoundingClientRect().top ?? Number.NaN,
        scrolls: scroll !== null && scroll.scrollWidth > scroll.clientWidth,
      }
    }),
  )

/** Per viewport: an answer with a code block and a table, then a tool call held for approval and the answer after it. */
const script = JSON.stringify(
  viewports.flatMap(() => [{ text: answer }, { text: ['Writing.'], toolCalls: [{ name: 'demo_write', params: { text: 'hello' } }] }, { text: ['Saved.'] }]),
)

describe('web: the timeline is an Effect UI body the thread view hosts', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'draws an answer as Markdown, a tool row that opens to its input and result, and the turn footer under it',
      () =>
        Effect.gen(function* () {
          const { paths, open, home, pageErrors } = yield* openSession(script)
          for (const viewport of viewports) {
            const page = yield* open(viewport)
            const shoot = (name: string) => paths.shoot(page, `timeline-${viewport.name}-${name}.png`)

            yield* fill(page, '#message-draft', `Explain add (${viewport.name})`)
            yield* press(page, '#message-draft', 'Enter')
            yield* seeText(page, '#messages [data-language="ts"]', 'export const add')
            yield* seeAttached(page, '#messages [data-markdown-table="scroll"] td[data-align="right"]')
            yield* shoot('01-markdown')

            yield* fill(page, '#message-draft', 'Write a note')
            yield* press(page, '#message-draft', 'Enter')
            yield* seeText(page, '#approval', 'Demo write')
            yield* click(page, 'button', 'Allow once')
            yield* seeText(page, '#messages', 'Saved.')
            // The run ended: its settled tool calls fold under one "Worked for" row, opened to read them.
            yield* openFolds(page)
            yield* seeText(page, '#messages [data-part="tool"][data-status="done"]', 'Demo write')
            yield* Effect.promise(() => page.locator('[data-part="tool-head"]', { hasText: 'Demo write' }).click())
            yield* seeText(page, '[data-part="tool-body"]', 'hello')
            assert.strictEqual(
              yield* Effect.promise(() => page.locator('[data-part="tool-head"]', { hasText: 'Demo write' }).getAttribute('aria-expanded')),
              'true',
            )
            // The agent loop's slot bodies draw inside the Effect UI timeline: the turn's summary line under it.
            yield* Effect.promise(() =>
              page.locator('#messages [data-part="turn-footer"] [data-turn-summary]').first().waitFor({ state: 'attached', timeout: 0 }),
            )
            yield* shoot('02-tool-open')

            // A mail whose body is a wide table: folded, its first lines show inside the card; open, the table scrolls in it.
            const thread = new URL(page.url()).searchParams.get('thread') ?? ''
            yield* notreCli(home, ['agents', 'send', `thread:${thread}`, '--body', wideMail, '--wake', 'false'])
            yield* seeAttached(page, '#messages [data-mail] [data-part="message-folded"] tr:first-child > td:first-child')
            const folded = yield* mailBox(page)
            assert.isAtLeast(folded.bubbleLeft, Math.max(0, folded.turnLeft - 0.5), `the folded card stays in its turn: ${JSON.stringify(folded)}`)
            assert.isAtMost(folded.bubbleRight, folded.turnRight + 0.5, `the folded card stays in its turn: ${JSON.stringify(folded)}`)
            assert.isAtLeast(folded.cellLeft, folded.bubbleLeft, `the table's first column shows: ${JSON.stringify(folded)}`)
            assert.isBelow(folded.cellTop, folded.bubbleBottom, `the folded card shows the table's first lines: ${JSON.stringify(folded)}`)
            yield* shoot('03-mail-folded')
            yield* Effect.promise(() => page.locator('#messages [data-mail] [data-part="message-lines"]').click())
            yield* seeAttached(page, '#messages [data-mail] [data-part="message-text"] tr:first-child > td:first-child')
            const unfolded = yield* mailBox(page)
            assert.isAtLeast(unfolded.bubbleLeft, Math.max(0, unfolded.turnLeft - 0.5), `the open card stays in its turn: ${JSON.stringify(unfolded)}`)
            assert.isAtMost(unfolded.bubbleRight, unfolded.turnRight + 0.5, `the open card stays in its turn: ${JSON.stringify(unfolded)}`)
            assert.isAtLeast(unfolded.cellLeft, unfolded.bubbleLeft, `the table's first column shows: ${JSON.stringify(unfolded)}`)
            assert.isTrue(unfolded.scrolls, `the wide table scrolls inside the card: ${JSON.stringify(unfolded)}`)
            yield* shoot('04-mail-open')
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Boots the dev server (Vite + runtime) and Chromium, then three scripted turns and a mail per viewport.
      120_000,
    )
  })
})
