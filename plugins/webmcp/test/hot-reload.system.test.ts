import { assert, describe, it } from '@effect/vitest'
import { Effect, Schema } from 'effect'
import { openSession, pageCaller, pairedTools, pairingWithdrawn, platform, type Viewport, webmcpBrowser } from '@notrecode/web-testing'
import { polyfillKey, pageToolsOp } from '../src/contracts.ts'
import { pageTools } from '../src/driver.ts'

/**
 * WM2 ([plans/17-verification-debt.md](../../plans/17-verification-debt.md)): the tools a page registers follow a hot
 * reload. `apps/web/test/webmcp-generations.system.test.ts` proves the `page.tools` answer follows the generations; this
 * one reads the registry itself, through the plugin's own driver (`getTools()`, the API an in-browser agent calls), so a
 * bridge that kept answering `page.tools` while never touching `document.modelContext` would fail here.
 *
 * A plugin enabled into a new kernel generation adds its exposed operations to the set the page registered, and
 * disabling it withdraws them, with the tab never reloaded. The bridge registers only for a browser that opted in
 * (`webmcp/ui/settings.ts` stores `polyfillKey`), so this page opts in before it pairs; the browser has native WebMCP
 * (`--enable-blink-features=WebMCP`), and the opt-in makes the registry that API the same one the driver reads.
 *
 * A pairing belongs to one kernel generation (`pages.ts` refuses a pairing "from an earlier kernel generation"), and the
 * page's strip lets it go when the next generation's plugins load: the person pairs the tab again with its button, and
 * that click is what this test performs between the generations. The document itself is never loaded again, which the
 * `load` count and the marker on `<body>` prove.
 *
 * The surface is pinned to the plugin's operations first (`plugins configure webmcp` — the `webmcp.surface` a person
 * sets): the catalog is 403 tools, so `tools.surface` answers in progressive mode and lists the core plus the open
 * panels' tools, and a plugin's own tools would not be one of them.
 */

const desktop: Viewport = { name: 'desktop', width: 1280, height: 800 }

/** The tools one plugin's operations add to the pinned surface while that plugin is on. */
const discoveryTools = ['discovery.list', 'discovery.publish', 'discovery.revoke', 'discovery.search']

type Reply = { readonly ok: boolean; readonly body: Schema.Json }

const reasonOf = (reply: Reply) => JSON.stringify(reply.body)

describe('webmcp: the tools a page registers follow the plugin generations that expose them', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'registers an enabled plugin’s tools on the page’s own model context and unregisters them when it is disabled, without reloading the tab',
      () =>
        Effect.gen(function* () {
          const { open, pageErrors } = yield* openSession(JSON.stringify([{ text: ['Noted.'] }]), { browserArgs: webmcpBrowser })
          const page = yield* open(desktop)
          // The page registers a tool only when this browser opted in (`diagnosticContext` in `src/web/page-agent.ts`).
          yield* Effect.promise(() => page.evaluate(key => localStorage.setItem(key, 'mcp-b'), polyfillKey))
          // The page's own token: what a person's `notre plugins …` and Settings › WebMCP go through on this installation.
          const request = yield* pageCaller(page)
          const configured = yield* request('plugins.configure', { id: 'webmcp', config: { surface: { core: ['discovery.*'] } } })
          assert.isTrue(configured.ok, `webmcp.surface is configured: ${reasonOf(configured)}`)
          // The write reconnects the page before it is paired; the toggles below never load it again.
          yield* Effect.promise(() => page.reload())
          yield* Effect.promise(() => page.locator('#connection[data-status="connected"]').waitFor({ state: 'attached', timeout: 0 }))
          const loads: Array<string> = []
          yield* Effect.sync(() => void page.on('load', () => void loads.push(page.url())))
          yield* Effect.promise(() => page.evaluate(() => void document.body.setAttribute('data-generation-marker', 'alive')))
          /** `getTools()` in this page: the set the bridge registered, as an in-browser agent reads it. */
          const registered = pageTools(page)

          // The documented way a person pairs: the button in the App group, then the id it shows.
          const first = yield* pairedTools(page, desktop)
          // A `page.tools` request is the `List` dispatch the page answers by syncing its registry, so every read below
          // runs after one.
          const listed = yield* first.list
          assert.isAbove(listed.length, 0, 'the paired tab listed its tools')
          const registeredBefore = yield* Effect.promise(() => registered.names())
          for (const name of discoveryTools) assert.notInclude(registeredBefore, name, `${name} is no page tool before its plugin is on`)
          assert.include(registeredBefore, 'page.state', 'the page actions are registered by the page')
          assert.include(registeredBefore, 'tools.call', 'the meta tool that reaches the deferred catalog')

          const enabled = yield* request('plugins.enable', { id: 'federation-discovery' })
          assert.isTrue(enabled.ok, `plugins.enable federation-discovery: ${reasonOf(enabled)}`)
          // The generation swap is what withdraws the pairing, and the one step the person repeats: another click.
          const stale = yield* request(pageToolsOp.id, { pairing: first.pairing })
          assert.isFalse(stale.ok, 'a pairing does not outlive its kernel generation')
          assert.include(reasonOf(stale), 'earlier kernel generation')
          yield* pairingWithdrawn(page)
          const second = yield* pairedTools(page, desktop)
          assert.notStrictEqual(second.pairing, first.pairing, 'the tab paired again, in the same document')
          yield* second.list
          const registeredAfter = yield* Effect.promise(() => registered.names())
          for (const name of discoveryTools) assert.include(registeredAfter, name, `${name} is a page tool while discovery is enabled`)
          assert.include(registeredAfter, 'tools.search', 'the rest of the surface keeps its tools')
          assert.include(registeredAfter, 'page.thread.open', 'the page actions are the page’s own, not the plugin’s')

          const disabled = yield* request('plugins.disable', { id: 'federation-discovery' })
          assert.isTrue(disabled.ok, `plugins.disable federation-discovery: ${reasonOf(disabled)}`)
          yield* pairingWithdrawn(page)
          const third = yield* pairedTools(page, desktop)
          yield* third.list
          const withdrawn = yield* Effect.promise(() => registered.names())
          for (const name of discoveryTools) assert.notInclude(withdrawn, name, `${name} is withdrawn from the page with its plugin`)
          assert.include(withdrawn, 'tools.search', 'the rest of the surface keeps its tools')
          assert.include(withdrawn, 'page.state', 'the page actions stay')

          assert.deepStrictEqual(loads, [], 'the tab never loaded again')
          assert.strictEqual(
            yield* Effect.promise(() => page.locator('body[data-generation-marker="alive"]').count()),
            1,
            'the same document the marker was written into',
          )
          // The set is the bridge's diagnostic registry: a native in-page callback cannot authenticate, so it refuses and
          // the pairing's `page.call` is how an agent runs a tool (`page-actions.system.test.ts` says the same of the
          // polyfilled API).
          const state = yield* Effect.promise(() => registered.call('page.state'))
          assert.isTrue(state.isError, 'the page’s own registry refuses a call it cannot authenticate')
          assert.include(state.content[0]?.text ?? '', 'Pair this tab')
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }),
      // Justified: one dev process, one Chromium, three generations each built, swapped and paired.
      180_000,
    )
  })
})
