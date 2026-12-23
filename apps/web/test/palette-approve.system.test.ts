import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect } from 'effect'
import { fill, platform, press, seeAttached, seeText, type Viewport } from '@notrecode/web-testing'
import { liveTimeout } from '@notrecode/web-testing/live'
import { openLiveSession } from './fixtures/live-app.ts'
import { openFolds } from '@notrecode/web-testing/folds'

/**
 * The palette's own rows for a parked tool call (`action:approval.approve`, `action:approval.reject`) reach the kernel
 * through the shell actions' `run` (the same transition WebMCP registers as `page.approval.approve`), so the human
 * decides with ⌘K, a typed query and Enter instead of reaching for the card's button. This is the W8 slice of the QA debt
 * sweep: Approve runs the parked call exactly once, its card settles when the tool finishes, and Reject leaves nothing
 * parked behind it. A row bound to the wrong action would leave the call unanswered: one tool row, one turn footer, one
 * completed run.
 */
const desktop: Viewport = { name: 'desktop', width: 1280, height: 800 }

/** Two parked turns: each scripted step parks on the demo tool's ask guard, and the next one answers once decided. */
const script = JSON.stringify([
  { text: ['Writing.'], toolCalls: [{ name: 'demo_write', params: { text: 'approved note' } }] },
  { text: ['Saved.'] },
  { text: ['Writing again.'], toolCalls: [{ name: 'demo_write', params: { text: 'rejected note' } }] },
  { text: ['Dropped.'] },
])

const modK = process.platform === 'darwin' ? 'Meta+k' : 'Control+k'

/** The row the keys would run: the palette highlights the first match, and the resting order is fuzzy, not fixed. */
const highlighted = (page: Page) =>
  Effect.promise(() =>
    page
      .locator('#palette-list [data-active="true"]')
      .first()
      .getAttribute('data-value')
      .catch(() => null),
  )

const highlight = (page: Page, key: string) =>
  Effect.gen(function* () {
    for (let attempt = 0; attempt < 20; attempt++) {
      if ((yield* highlighted(page)) === key) return
      yield* Effect.promise(() => page.keyboard.press('ArrowDown'))
    }
    assert.fail(`${key} never became the highlighted row`)
  })

/** ⌘K, the query, then Enter on the row the keys point at: the whole decision stays in the page. */
const decideFromPalette = (page: Page, query: string, key: string) =>
  Effect.gen(function* () {
    yield* Effect.promise(() => page.keyboard.press(modK))
    yield* seeAttached(page, '#palette-input')
    yield* fill(page, '#palette-input', query)
    yield* seeAttached(page, `#palette-list [data-value="${key}"]`)
    yield* highlight(page, key)
    yield* press(page, '#palette-input', 'Enter')
    // The palette answers and closes: the decision left the list.
    yield* Effect.promise(() => page.locator('#palette-input').waitFor({ state: 'detached', timeout: 5_000 }))
  })

const seeDetached = (page: Page, selector: string) => Effect.promise(() => page.locator(selector).waitFor({ state: 'detached', timeout: 5_000 }))

/** Every tool row the timeline drew, with the status it carries. */
const toolStatuses = (page: Page) =>
  Effect.promise(() => page.locator('[data-part="tool"]').evaluateAll(rows => rows.map(row => row.getAttribute('data-status') ?? '')))

describe('web: deciding a parked tool call from the palette', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      '⌘K → Approve runs the parked call once and settles the card; Reject leaves nothing parked',
      () =>
        Effect.gen(function* () {
          const { open, pageErrors } = yield* openLiveSession(script)
          const page = yield* open(desktop)

          // A turn that parks: the scripted model calls the demo tool, whose ask guard holds the run.
          yield* fill(page, '#message-draft', 'Write a note')
          yield* press(page, '#message-draft', 'Enter')
          yield* seeText(page, '#approval', 'Demo write')

          yield* decideFromPalette(page, 'approve', 'action:agentloop.approve:0')
          yield* seeDetached(page, '#approval')
          yield* seeText(page, '#messages', 'Saved.')
          yield* seeAttached(page, '#run-state[data-state="completed"]')
          // The run ended: its settled tool call folds under one "Worked for" row, opened to read it.
          yield* openFolds(page)
          // One call, one result: the row ran the approval once, not twice (`demo.write` would journal two notes).
          assert.deepStrictEqual(yield* toolStatuses(page), ['done'], 'one tool row, done')
          assert.isAtMost(yield* Effect.promise(() => page.locator('[data-part="turn-footer"]').count()), 1, 'one footer for the one run')

          // A second turn parks the same way; Reject answers it and the run goes on without the call.
          yield* fill(page, '#message-draft', 'Write another note')
          yield* press(page, '#message-draft', 'Enter')
          yield* seeText(page, '#approval', 'Demo write')
          yield* decideFromPalette(page, 'reject', 'action:agentloop.reject:0')
          yield* seeDetached(page, '#approval')
          yield* seeText(page, '#messages', 'Dropped.')
          yield* seeAttached(page, '#run-state[data-state="completed"]')
          // The rejected call folds with the rest of its finished turn: open it to read the row.
          yield* openFolds(page)
          // Nothing parked a third time: the second call is answered, and the first keeps its own one result.
          assert.deepStrictEqual(yield* toolStatuses(page), ['done', 'failed'], 'one row per call: approved, then rejected')
          assert.isAtMost(yield* Effect.promise(() => page.locator('[data-part="turn-footer"]').count()), 2, 'two footers for the two runs')

          assert.deepStrictEqual(pageErrors, [], 'no page errors')
          yield* Effect.promise(() => page.close())
        }).pipe(Effect.scoped),
      liveTimeout,
    )
  })
})
