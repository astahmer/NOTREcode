import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect } from 'effect'
import { click, count, fill, openSession, platform, press, pressKey, seeAttached, seeText, text, type Viewport } from '@notrecode/web-testing'
import { openFolds } from '@notrecode/web-testing/folds'

const answer = ['Here is a helper:\n\n', '```ts\nexport const add = (a: number, b: number) => a + b\n```\n\n', 'It adds two numbers.']
const secondAnswer = ['This answer came from the picked model.']

/**
 * Four scripted turns per viewport: an answer with a code block, an answer after the model picker, an
 * approval-requiring tool call, then the answer after the approval. The scripted provider is a real provider, so this
 * runs the production model path without a key.
 */
const turns = [
  { text: answer },
  { text: secondAnswer },
  { text: ['Writing.'], toolCalls: [{ name: 'demo_write', params: { text: 'hello' } }] },
  { text: ['Saved.'] },
]
const script = JSON.stringify([...turns, ...turns])

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844 },
]

const phone = (viewport: Viewport) => viewport.width < 768
const modKey = globalThis.process?.platform === 'darwin' ? 'Meta' : 'Control'

/** On a phone one area shows at a time: the thread list is the switcher's Threads panel. */
const openSidebar = (page: Page, viewport: Viewport) =>
  phone(viewport) ? Effect.promise(() => page.locator('[data-wb-switch]', { hasText: 'Threads' }).click()) : Effect.void
/** On a phone the app's controls (Settings, theme) are a menu drawer; a wide screen has them at the rail's foot. */
const openMenu = (page: Page, viewport: Viewport) => (phone(viewport) ? Effect.promise(() => page.locator('#open-sidebar').click()) : Effect.void)

describe('NOTREcode web app', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'picks a model, steers a running turn, searches threads, and runs the command palette',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors } = yield* openSession(script)

          for (const viewport of viewports) {
            const page = yield* open(viewport)
            const shoot = (name: string) => paths.shoot(page, `${viewport.name}-${name}.png`)

            // No thread selected: the composer, with the first-run checklist above it until setup is done. The checklist
            // arrives with its own read after the page connects, so the shot waits for it instead of racing it.
            yield* seeAttached(page, '#thread-view[data-empty="true"]')
            yield* seeAttached(page, 'section#onboarding')
            yield* shoot('01-empty')

            // The first message creates the thread (`threads.create`), then sends and runs it; Enter sends.
            yield* fill(page, '#message-draft', 'Say hi')
            yield* press(page, '#message-draft', 'Enter')
            yield* seeText(page, '#thread-title', 'Say hi')
            yield* seeText(page, '#messages', 'It adds two numbers.')
            yield* seeText(page, '#messages pre', 'export const add')
            // The streamed preview gives way to the posted message: the answer is drawn once, with no internal labels.
            assert.strictEqual(yield* count(page, '#messages [data-turn="agent"]', 'It adds two numbers.'), 1)
            const transcript = yield* text(page, '#messages')
            assert.notInclude(transcript, 'agent.step')
            assert.notInclude(transcript, 'web-dev')
            assert.notInclude(transcript, 'agent:default')
            yield* shoot('02-conversation')

            // The header chip opens the picker; picking a model changes what the next turn runs with.
            yield* Effect.promise(() => page.locator('#model-chip').click())
            yield* seeAttached(page, '#model-picker')
            yield* fill(page, '#picker-search', 'alt')
            yield* seeAttached(page, '#model-picker [data-value="model:scripted/alt"]')
            yield* shoot('07-picker')
            yield* Effect.promise(() => page.locator('#model-picker [data-value="model:scripted/alt"]').click())
            yield* seeText(page, '#model-chip', 'scripted/alt')
            yield* fill(page, '#message-draft', 'Use the other model')
            yield* press(page, '#message-draft', 'Enter')
            yield* seeText(page, '#messages', 'This answer came from the picked model.')
            // The answer can arrive before the turn ends; a message sent while it is still running would be a steer.
            yield* seeAttached(page, '#run-state[data-state="completed"]')
            yield* Effect.promise(() => page.locator('#interrupt').waitFor({ state: 'detached', timeout: 0 }))

            // A running turn's composer steers instead of starting a new run; Stop stays beside it.
            yield* fill(page, '#message-draft', 'Write a note')
            yield* press(page, '#message-draft', 'Enter')
            yield* seeText(page, '#approval', 'Demo write')
            yield* seeText(page, '#approval-preview', 'hello')
            yield* seeText(page, '#approval-reason', 'demo.write')
            yield* seeText(page, '#run-state[data-state="waitingApproval"]', 'Needs approval')
            // An empty draft on a busy turn puts Stop in the right seat; text in the draft turns that seat into Queue.
            yield* seeText(page, '#interrupt', 'Stop')
            yield* shoot('03-approval')

            // Steering posts into the parked turn instead of calling agent.run again.
            yield* fill(page, '#message-draft', 'One more thing')
            yield* seeAttached(page, '#steer')
            // Beside the seat, the other actions steer at the next step or interrupt instead of waiting.
            yield* seeAttached(page, '#steer-now')
            yield* press(page, '#message-draft', 'Alt+Enter')
            yield* seeText(page, '#messages', 'One more thing')
            yield* seeAttached(page, '#interrupt')
            // The steered bubble shows its delivery state.
            yield* seeText(page, '[data-part="steer-status"][data-state="queued"][data-mode="next-step"]', 'Queued for the next step')
            yield* shoot('10-steer-queued')

            // Approving resumes the run: the tool result is posted and the model's next answer arrives.
            yield* click(page, 'button', 'Allow once')
            yield* seeText(page, '#messages', 'Saved.')
            // The run ended: its settled tool calls fold under one "Worked for" row, opened to read them.
            yield* openFolds(page)
            yield* seeAttached(page, '#run-state[data-state="completed"]')
            yield* seeText(page, '[data-part="steer-status"][data-state="applied"]', 'Applied')
            yield* shoot('11-steer-applied')
            yield* seeText(page, '[data-part="tool"][data-status="done"]', 'Demo write')

            // A tool row opens to its input and result.
            yield* Effect.promise(() => page.locator('[data-part="tool-head"]', { hasText: 'Demo write' }).click())
            yield* seeText(page, '[data-part="tool-body"]', 'written')
            yield* shoot('04-tool-expanded')

            // The sidebar search replaces the list with `threads.search` hits and Escape restores it.
            yield* openSidebar(page, viewport)
            yield* fill(page, '#thread-search', 'Say hi')
            yield* seeText(page, '#threads[aria-label="Search results"]', 'Say hi')
            yield* shoot('09-search')
            yield* fill(page, '#thread-search', 'zzzzzz')
            yield* seeText(page, '#threads-empty', 'No threads found.')
            yield* press(page, '#thread-search', 'Escape')
            yield* seeAttached(page, '#threads[aria-label="Threads"]')

            // ⌘K / Ctrl-K opens the palette; its first action starts a new thread and leaves the empty composer.
            yield* pressKey(page, `${modKey}+k`)
            yield* seeAttached(page, '#palette')
            yield* fill(page, '#palette-input', 'new thread')
            yield* shoot('08-palette')
            yield* press(page, '#palette-input', 'Enter')
            yield* seeAttached(page, '#thread-view[data-empty="true"]')

            // Plugins and usage live behind Settings; usage names the thread and the picked model, not ids.
            yield* openMenu(page, viewport)
            if (phone(viewport)) yield* shoot('05-drawer')
            yield* click(page, 'button', 'Settings')
            yield* click(page, 'tab', 'Plugins')
            yield* seeText(page, '#plugins', 'Generation')
            // A phone pushes the picked section's panel over the list: Back returns to the list before the next section.
            if (phone(viewport)) yield* Effect.promise(() => page.locator('#settings-section-back').click())
            yield* click(page, 'tab', 'Usage')
            // The overview draws the real rows the turns recorded, by model, and the request log lists each call.
            yield* seeAttached(page, '#usage-chart')
            yield* seeText(page, '#usage-table', 'scripted/')
            yield* Effect.promise(() => page.getByRole('dialog').locator('#usage-tab-requests').click())
            yield* seeText(page, '#usage-requests-table', 'scripted/')
            yield* Effect.promise(() => page.getByRole('dialog').locator('#usage-tab-overview').click())
            yield* seeAttached(page, '#usage-chart')
            yield* shoot('06-settings')
            yield* press(page, '#usage', 'Escape')
            yield* Effect.promise(() => page.close())
          }

          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }),
      // One Node dev process (runtime + SQLite + Vite), one Chromium and eight scripted turns over two pages. Every wait
      // above is a DOM signal, so this deadline only bounds a hung run. Measured 21 s alone on the Linux lander (2026-11-30):
      // 3 s session boot, 9 s for the first page while Vite transforms it cold, 9 s of steps; a loaded gate host needs room.
      90_000,
    )
  })
})
