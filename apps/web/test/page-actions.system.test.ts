import { assert, describe, it } from '@effect/vitest'
import { pageTools } from '@notrecode/webmcp/driver'
import {
  clearApprovalsChoice,
  composerValue,
  openSession,
  openSettings,
  pairedTools,
  platform,
  seeAttached,
  seeText,
  settingsTab,
  type Viewport,
  webmcpBrowser,
} from '@notrecode/web-testing'
import { Effect, Schema } from 'effect'

const variants: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

/** Per viewport: the sent message's turn writes a file, held for approval, then for review. */
const script = JSON.stringify(
  variants.flatMap(viewport => [{ toolCalls: [{ name: 'demo_write', params: { text: `Notes for ${viewport.name}` } }] }, { text: ['Wrote the notes.'] }]),
)

const boxInsideReviewCard = (page: Parameters<typeof pairedTools>[0], selector: string) =>
  Effect.promise(() =>
    page.evaluate(target => {
      const card = document.querySelector('[data-review-card]')
      const box = document.querySelector(target)
      if (!(card instanceof HTMLElement) || !(box instanceof HTMLElement)) return null
      const cardRect = card.getBoundingClientRect()
      const cardStyle = getComputedStyle(card)
      const boxRect = box.getBoundingClientRect()
      return {
        left: boxRect.left,
        right: boxRect.right,
        contentLeft: cardRect.left + Number.parseFloat(cardStyle.borderLeftWidth) + Number.parseFloat(cardStyle.paddingLeft),
        contentRight: cardRect.right - Number.parseFloat(cardStyle.borderRightWidth) - Number.parseFloat(cardStyle.paddingRight),
      }
    }, selector),
  )

const Layout = Schema.Struct({
  layout: Schema.Struct({ groups: Schema.Array(Schema.Struct({ panels: Schema.Array(Schema.Struct({ id: Schema.String, kind: Schema.String })) })) }),
})

describe('page actions: the palette and WebMCP share one list', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'the paired agent types; only the human can submit, approve, and accept the review',
      () =>
        Effect.gen(function* () {
          const { paths, open, home, pageErrors } = yield* openSession(script, { browserArgs: webmcpBrowser, devArgs: ['--review-mode', 'human'] })
          // The checklist below is drawn only while a required step is left.
          yield* clearApprovalsChoice(home)
          for (const viewport of variants) {
            const page = yield* open(viewport)
            const shoot = (name: string) => paths.shoot(page, `page-actions-${viewport.name}-${name}.png`)
            const { call, list } = yield* pairedTools(page, viewport)
            // The strip shows the pairing, its participant and its id: the consent the rest of this test exercises.
            yield* shoot('07-pairing')
            const ok = (tool: string, input: typeof Schema.Json.Type = {}) =>
              Effect.tap(call(tool, input), answer => Effect.sync(() => assert.isFalse(answer.isError, `${tool}: ${answer.content[0]?.text ?? ''}`)))
            const names = (yield* list).map(tool => tool.name)
            assert.notInclude(names, 'page.approval.approve')
            assert.notInclude(names, 'page.reviews.accept')

            // Every action row of the palette, at rest and for a query, is the page tool of the same name.
            const rowNames = (query: string) =>
              Effect.gen(function* () {
                yield* ok('page.palette.open', { query })
                yield* seeAttached(page, '#palette-list [data-value="action:settings.open"]')
                const values = yield* Effect.promise(() =>
                  page.locator('#palette-list [data-value^="action:"]').evaluateAll(rows => rows.map(row => row.getAttribute('data-value') ?? '')),
                )

                return values.map(value => value.split(':')[1] ?? '')
              })
            const resting = yield* rowNames('')
            yield* shoot('01-palette')
            yield* rowNames('sett')
            assert.includeMembers(resting, ['thread.new', 'picker.open', 'settings.open'])
            for (const name of ['thread.new', 'picker.open', 'settings.open']) assert.include(names, `page.${name}`)
            yield* ok('page.overlays.dismiss')

            // The message box, as the user would: type, attach, send.
            yield* ok('page.thread.new')
            yield* ok('page.composer.type', { text: `Write the notes (${viewport.name})` })
            assert.strictEqual(yield* Effect.promise(() => composerValue(page.locator('#message-draft').first())), `Write the notes (${viewport.name})`)
            yield* shoot('02-composer-by-agent')
            assert.isTrue((yield* call('page.composer.send', { confirm: true })).isError)
            yield* Effect.promise(() => page.locator('#send').click())

            yield* seeAttached(page, '#approve')
            const forged = yield* call('page.approval.approve', { confirm: true })
            assert.isTrue(forged.isError)
            assert.isTrue((yield* call('tools.call', { operation: 'runs.approve', input: { confirm: true } })).isError)
            yield* seeAttached(page, '#approve')
            yield* Effect.promise(() => page.locator('#approve').click())
            yield* seeAttached(page, '[data-review-card][data-status="pending"]')
            yield* shoot('03-review-by-agent')
            yield* Effect.promise(() => page.locator('[data-review-card] [data-review-part="toggle"]').click())
            yield* seeText(page, '[data-review-card] [data-review-part="summary"]', 'Wrote the notes.')
            yield* Effect.promise(() => page.locator('[data-review-card] [data-review-part="diff-toggle"]').click())
            yield* Effect.promise(() => page.locator('[data-review-card] [data-review-part="diff"] [data-line] button').first().click())
            yield* seeAttached(page, '[data-review-card] [data-review-part="comment-draft"]')
            for (const part of ['changes', 'comment-draft'] as const) {
              const box = yield* boxInsideReviewCard(page, `[data-review-card] [data-review-part="${part}"]`)
              if (box === null) return yield* Effect.die(new Error(`${viewport.name}: the ${part} box is missing`))
              assert.isAtMost(box.right, box.contentRight + 0.5, `${viewport.name}: the ${part} box stays inside the card's right content edge`)
              assert.isAtLeast(box.left, box.contentLeft - 0.5, `${viewport.name}: the ${part} box stays inside the card's left content edge`)
            }
            assert.isTrue((yield* call('reviews.accept', { confirm: true })).isError)
            yield* Effect.promise(() => page.locator('[data-review-card] [data-review-action="accept"]').click())
            yield* seeText(page, '[data-review-card] [data-review-part="decided"]', 'accepted by web-dev')
            yield* shoot('04-accepted-by-agent')

            // Two New thread panels side by side: one draws the checklist, the other a line; no duplicate slot crash.
            if (viewport.width >= 768) {
              const threadPanels = Effect.map(call('page.state'), answer =>
                Schema.decodeUnknownSync(Layout)(answer.structuredContent)
                  .layout.groups.flatMap(group => group.panels)
                  .flatMap(panel => (panel.kind === 'thread' ? [panel.id] : [])),
              )
              const [original] = yield* threadPanels
              yield* ok('page.layout.open', { kind: 'thread', params: { threadId: '' } })
              const fresh = (yield* threadPanels).find(id => id !== original)
              yield* ok('page.layout.command', { command: 'splitRight', panel: fresh ?? '' })
              yield* ok('page.layout.activate', { panel: original ?? '' })
              yield* ok('page.thread.new')
              yield* Effect.promise(() => page.locator('notre-composer-editor[placeholder^="Ask anything"]').nth(1).waitFor())
              // Since chunk F the checklist is an Effect UI island: wait for its mount, then count what the two panels drew.
              yield* Effect.promise(() => page.locator('#onboarding-title').waitFor())
              assert.strictEqual(yield* Effect.promise(() => page.locator('#onboarding:not([hidden])').count()), 1, 'one checklist, in the focused one')
              yield* shoot('05-two-new-threads')
            }
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }).pipe(Effect.scoped),
      // Justified: one dev process, one Chromium, two viewports each with a gated turn, an approval and a review; the
      // shared machine runs 12 agents (load ~50), where the review-card test alone takes ~80 s.
      240_000,
    )

    it.effect(
      'Settings › WebMCP turns the MCP-B polyfill on in a browser without WebMCP; disabling the plugin removes the switch and the bridge',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors } = yield* openSession('[]')
          for (const viewport of variants) {
            const page = yield* open(viewport)
            const shoot = (name: string) => paths.shoot(page, `page-actions-${viewport.name}-${name}.png`)
            const chunks: Array<string> = []
            page.on('request', request => chunks.push(request.url()))
            // The section is URL state, so a reload reopens the dialog by itself once the layout restores, and on a phone
            // the Menu drawer's button sits under it: wait for that dialog, and reach for the app's controls only when
            // the page has none up.
            const restoredDialog = () =>
              Effect.promise(() =>
                page
                  .getByRole('dialog')
                  .waitFor({ state: 'visible', timeout: 5_000 })
                  .then(
                    () => true,
                    () => false,
                  ),
              )
            const openSettingsTab = (name: string) =>
              Effect.gen(function* () {
                if (!(yield* restoredDialog())) yield* openSettings(page, viewport)
                yield* settingsTab(page, name)
              })
            assert.isFalse(yield* Effect.promise(() => page.evaluate(() => 'modelContext' in document)), 'this Chromium has no WebMCP')
            yield* openSettingsTab('WebMCP')
            yield* seeAttached(page, '#webmcp-polyfill:not([disabled])')
            // The switch flips on this browser's own storage through a run, so its checked state lands a moment after the
            // click: `check()` reads the state straight back and cannot see it, the section's own attribute can.
            yield* Effect.promise(() => page.locator('#webmcp-polyfill').click())
            yield* seeAttached(page, '[data-webmcp-settings="on"]')
            assert.strictEqual(yield* Effect.promise(() => page.evaluate(() => localStorage.getItem('notrecode.webmcp.polyfill'))), 'mcp-b')
            yield* shoot('06-polyfill-switch')
            // The opt-in loads the bridge with the polyfill: the page registers its tools on the polyfilled API.
            yield* Effect.promise(() => page.reload())
            yield* seeAttached(page, '#connection[data-status="connected"]')
            assert.isFalse(yield* Effect.promise(() => page.evaluate(() => 'modelContext' in document)), 'diagnostics stay off until a trusted pairing')
            // The WebMCP section is in the address since fa6801be4, so the reload reopened it over the page: a person shuts
            // it before reaching the Pair control behind it.
            if (yield* restoredDialog()) {
              yield* Effect.promise(() => page.keyboard.press('Escape'))
              yield* Effect.promise(() => page.getByRole('dialog').waitFor({ state: 'detached', timeout: 10_000 }))
            }
            const paired = yield* pairedTools(page, viewport)
            yield* paired.list
            yield* Effect.promise(() => pageTools(page).ready(['page.state']))
            assert.isTrue((yield* Effect.promise(() => pageTools(page).call('page.state'))).isError, 'the diagnostic registry cannot authenticate a caller')

            // Disabled, the plugin takes its Settings section and the feature check with it: no bridge, no polyfill.
            yield* openSettingsTab('Plugins')
            yield* Effect.promise(() => page.fill('#plugin-search', 'webmcp'))
            yield* Effect.promise(() => page.locator('#plugin-toggle-webmcp').click())
            yield* seeAttached(page, '#plugin-list li[data-plugin="webmcp"][data-status="disabled"]')
            yield* Effect.promise(() => page.getByRole('tab', { name: 'WebMCP', exact: true }).waitFor({ state: 'detached' }))
            chunks.length = 0
            yield* Effect.promise(() => page.reload())
            yield* seeAttached(page, '#connection[data-status="connected"]')
            yield* seeAttached(page, '#thread-view')
            assert.isFalse(yield* Effect.promise(() => page.evaluate(() => 'modelContext' in document)), 'the polyfill is not installed')
            assert.deepStrictEqual(
              chunks.filter(url => /\/(page-agent|polyfill)[^/]*\.(js|ts)/u.test(url)),
              [],
              'the bridge and the polyfill are not fetched',
            )
            // The next viewport starts with the plugin on again.
            yield* openSettingsTab('Plugins')
            yield* Effect.promise(() => page.fill('#plugin-search', 'webmcp'))
            yield* Effect.promise(() => page.locator('#plugin-toggle-webmcp').click())
            yield* seeAttached(page, '#plugin-list li[data-plugin="webmcp"][data-status="enabled"]')
            yield* Effect.promise(() => page.evaluate(() => localStorage.removeItem('notrecode.webmcp.polyfill')))
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }).pipe(Effect.scoped),
      // Justified: one dev process, one Chromium, two viewports each reloading twice and toggling a plugin live.
      180_000,
    )
  })
})
