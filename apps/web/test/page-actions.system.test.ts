import { assert, describe, it } from '@effect/vitest'
import {
  composerValue,
  fill,
  openSettings,
  pairedTools,
  platform,
  seeAttached,
  seeText,
  settingsTab,
  type Viewport,
  webmcpBrowser,
} from '@notrecode/web-testing'
import { liveTimeout } from '@notrecode/web-testing/live'
import { openLiveSession } from './fixtures/live-app.ts'
import { Effect, Schema } from 'effect'

const variants: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

/** Per viewport: the sent message's turn writes a file, held for approval, then for review. */
const script = JSON.stringify(
  variants.flatMap(viewport => [{ toolCalls: [{ name: 'demo_write', params: { text: `Notes for ${viewport.name}` } }] }, { text: ['Wrote the notes.'] }]),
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
          const { paths, open, invoke, pageErrors } = yield* openLiveSession(script, { browserArgs: webmcpBrowser, devArgs: ['--review-mode', 'human'] })
          // The checklist below is drawn only while a required step is left.
          yield* invoke('config.unset', { key: 'approvals.mode' })
          // The plain list draws the action rows before a query; a phone's grid keeps them for one.
          yield* invoke('config.set', { key: 'web.searchOpensIn', value: 'palette' })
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
            // Listed again now that the thread and its pending review are open: a page command that needs them is a tool only here.
            const withReview = (yield* list).map(tool => tool.name)
            for (const decision of ['accept', 'requestchanges', 'reject']) assert.notInclude(withReview, `page.reviews.${decision}`)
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
      liveTimeout,
    )

    // What the opt-in installs, and that a disabled plugin fetches none of it, are `agent-boxes`'.
    it.effect(
      'Settings › WebMCP keeps the MCP-B polyfill opt-in in this browser, and disabling the plugin removes the section',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors } = yield* openLiveSession('[]')
          for (const viewport of variants) {
            const page = yield* open(viewport)
            const stored = () => Effect.promise(() => page.evaluate(() => localStorage.getItem('notrecode.webmcp.polyfill')))
            yield* openSettings(page, viewport)
            yield* settingsTab(page, 'WebMCP')
            yield* seeAttached(page, '#webmcp-polyfill:not([disabled])')
            yield* seeAttached(page, '[data-webmcp-settings="off"]')
            assert.isNull(yield* stored(), 'nothing is opted into before the press')
            yield* Effect.promise(() => page.locator('#webmcp-polyfill').click())
            yield* seeAttached(page, '[data-webmcp-settings="on"]')
            assert.strictEqual(yield* stored(), 'mcp-b')
            yield* paths.shoot(page, `page-actions-${viewport.name}-06-polyfill-switch.png`)

            yield* settingsTab(page, 'Plugins')
            yield* fill(page, '#plugin-search', 'webmcp')
            yield* Effect.promise(() => page.locator('#plugin-toggle-webmcp').click())
            yield* seeAttached(page, '#plugin-list li[data-plugin="webmcp"][data-status="disabled"]')
            yield* Effect.promise(() => page.getByRole('tab', { name: 'WebMCP', exact: true }).waitFor({ state: 'detached' }))
            // The next viewport starts with the plugin on again.
            yield* Effect.promise(() => page.locator('#plugin-toggle-webmcp').click())
            yield* seeAttached(page, '#plugin-list li[data-plugin="webmcp"][data-status="enabled"]')
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }).pipe(Effect.scoped),
      liveTimeout,
    )
  })
})
