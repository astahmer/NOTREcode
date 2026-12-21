import { assert, describe, it } from '@effect/vitest'
import { invokeOperation } from '@notrecode/kernel-test/child'
import type { Page } from '@playwright/test'
import { Effect, FileSystem, Schema } from 'effect'
import { openPanel, openSession, platform, seeGone, seeText, type Viewport } from '@notrecode/web-plugin/testing'

/**
 * Owner ask 2026-12-07 (r66): a memory clean-up never acts on its own. On the real app, Suggest clean-up stores a
 * proposal and changes no note; Review shows each change as a removed and an added line with its reason; Apply on one
 * item writes it, the rest wait; the dropped and replaced notes land in Archived, still findable, and Unarchive brings one
 * back. `NOTRECODE_SCREENSHOTS=1` writes `plugins/memory/artifacts/r66-memory/*.png`.
 */

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 900 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

const dir = 'r66-memory'

/** The first match attached: these lists hold several rows, and Playwright's strict locator refuses a plural. */
const seeFirst = (page: Page, selector: string) => Effect.promise(() => page.locator(selector).first().waitFor({ state: 'attached', timeout: 15_000 }))

/** `/invoke` answers the output as JSON text: a list operation's rows. */
const rows = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Array(Schema.Json)))

const call = (page: Page, operation: string, input: Schema.Json) =>
  Effect.gen(function* () {
    const server = yield* Effect.promise(() => page.locator('meta[name="notrecode-server"]').getAttribute('content'))
    const token = yield* Effect.promise(() => page.locator('meta[name="notrecode-token"]').getAttribute('content'))
    assert.isNotNull(server, 'the page carries its transport URL')
    assert.isNotNull(token, 'the page carries its token')
    return yield* invokeOperation({ server, token, operation, input })
  })

const notes: ReadonlyArray<Schema.Json> = [
  { scope: 'project', kind: 'project', text: 'Staging deploys from the main branch every night at 02:00 UTC.' },
  { scope: 'personal', kind: 'user', text: 'Alex prefers short answers that lead with the evidence.' },
  { scope: 'project', kind: 'project', text: 'Run jj, not git; every revision gets a Conventional Commit title.' },
  { scope: 'project', kind: 'project', text: 'Use jj instead of git, and give every revision a Conventional Commit title.' },
  {
    scope: 'personal',
    kind: 'feedback',
    text: 'Keep answers short and lead with the evidence. Explain the root cause only after the fix is proven. Keep the full log in an artifact, never pasted into the reply. Name the command that proves the claim, with its result, and the machine it ran on. Say what is still unverified in a separate line, never mixed with what was checked. When a check is slow, say how long it took and why it was worth the wait.',
  },
  { scope: 'project', kind: 'project', text: 'staging deploys from the main branch every night at 02:00 UTC' },
  { scope: 'project', kind: 'reference', text: 'Grafana dashboards for the fleet live at grafana.internal/fleet.' },
]

describe('Settings › Memory reviews every change before it happens (r66)', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'Suggest clean-up proposes, Review applies one item, Archived keeps the dropped note and Unarchive brings it back',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors } = yield* openSession('[]', { artifacts: new URL('../artifacts', import.meta.url).pathname })
          if (globalThis.process?.env.NOTRECODE_SCREENSHOTS === '1')
            yield* (yield* FileSystem.FileSystem).makeDirectory(`${paths.artifacts}/${dir}`, { recursive: true })
          for (const viewport of viewports) {
            const page = yield* open(viewport)
            yield* Effect.forEach(notes, note => call(page, 'memory.note', note), { discard: true })
            yield* openPanel({ page, kind: 'memory' })
            yield* seeFirst(page, '[data-note-list] [data-note]')
            yield* paths.shoot(page, `${dir}/${viewport.name}-01-notes.png`)

            // Suggest clean-up only proposes: the notes stay, the Review tab counts what waits.
            const countNotes = Effect.map(Effect.flatMap(call(page, 'memory.list', { limit: 200 }), rows), listed => listed.length)
            const before = yield* countNotes
            assert.isAbove(before, 0, 'the seeded notes are listed')
            yield* Effect.promise(() => page.locator('[data-view-tab="review"]').click())
            yield* Effect.promise(() => page.locator('[data-action="clean"]').first().click())
            yield* seeFirst(page, '[data-proposal] [data-item]')
            assert.strictEqual(yield* countNotes, before, 'a suggestion changes no note')
            yield* seeFirst(page, '[data-item] [data-line="removed"]')
            yield* paths.shoot(page, `${dir}/${viewport.name}-02-review.png`)

            // Apply one item: that change is made, the others keep waiting.
            const first = page.locator('[data-item][data-item-state="pending"]').first()
            const itemId = yield* Effect.promise(() => first.getAttribute('data-item'))
            assert.isNotNull(itemId)
            yield* Effect.promise(() => first.locator('[data-item-action="apply"]').click())
            yield* seeText(page, '#memory-notice', 'Applied 1 change.')
            yield* seeFirst(page, `[data-item="${itemId}"][data-item-state="applied"]`)
            yield* seeFirst(page, '[data-item][data-item-state="pending"]')
            yield* paths.shoot(page, `${dir}/${viewport.name}-03-applied.png`)

            // The dropped or replaced note is archived, not deleted, and Unarchive brings it back.
            yield* Effect.promise(() => page.locator('[data-view-tab="archived"]').click())
            yield* seeFirst(page, '[data-archived-list] [data-note-archived]')
            yield* paths.shoot(page, `${dir}/${viewport.name}-04-archived.png`)
            const archivedId = yield* Effect.promise(() => page.locator('[data-archived-list] [data-note-archived]').first().getAttribute('data-note'))
            yield* Effect.promise(() => page.locator('[data-archived-list] [data-note-action="unarchive"]').first().click())
            yield* seeGone(page, `[data-archived-list] [data-note="${archivedId}"]`)

            // Skip all leaves the rest of the proposal unapplied, and Review says nothing waits.
            yield* Effect.promise(() => page.locator('[data-view-tab="review"]').click())
            // Several: a checked item brings the selection bar, which applies only the picks.
            yield* Effect.promise(() => page.locator('[data-item-pick]').first().check())
            yield* seeFirst(page, '[data-selection-bar]')
            yield* paths.shoot(page, `${dir}/${viewport.name}-05-selected.png`)
            // While items are checked, Skip all steps aside for the selection bar; Clear brings it back.
            yield* Effect.promise(() => page.locator('[data-proposal-action="clear-selection"]').first().click())
            yield* Effect.promise(() => page.locator('[data-proposal-action="skip-all"]').first().click())
            yield* seeText(page, '#memory-notice', 'Skipped; no note changed.')
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Boots the dev server (Vite + runtime) and Chromium, then two viewports that each seed, review and apply.
      180_000,
    )
  })
})
