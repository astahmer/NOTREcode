import { assert, describe, it } from '@effect/vitest'
import { pageToolsOp } from '@notrecode/webmcp/contracts'
import { Effect, Schema } from 'effect'
import { openSession, pageCaller, pairedTools, pairingWithdrawn, platform, type Viewport, webmcpBrowser } from '@notrecode/web-testing'

/**
 * WM2 ([plans/17-verification-debt.md](../plans/17-verification-debt.md)): an open page's registered tools follow a hot
 * reload. A plugin enabled into a new kernel generation adds its exposed operations to `page.tools` — the operation
 * `notre page tools` calls — and disabling it withdraws them, with the tab never reloaded.
 *
 * A pairing belongs to one kernel generation (`plugins/webmcp/src/pages.ts` refuses a pairing "from an earlier kernel
 * generation"), and the page's strip lets it go when the next generation's plugins load, so the person pairs the tab again with its button:
 * that click is what this test performs between the generations. The document itself is never loaded again, which the
 * `load` count and the marker on `<body>` prove.
 *
 * The surface is pinned to the plugin's operations first (`plugins configure webmcp` — the `webmcp.surface` a person
 * sets): the catalog is 403 tools, so `tools.surface` answers in progressive mode and lists the core plus the open
 * panels' tools, and a plugin's own tool would not be one of them.
 */

const desktop: Viewport = { name: 'desktop', width: 1280, height: 800 }

/** What `page.tools` reports, cut to the names this test reads. */
const Listed = Schema.Struct({ tools: Schema.Array(Schema.Struct({ name: Schema.String })) })

/** The tools one plugin's operations add to the pinned surface while that plugin is on. */
const discoveryTools = ['discovery.list', 'discovery.publish', 'discovery.revoke', 'discovery.search']

type Reply = { readonly ok: boolean; readonly body: Schema.Json }

const namesOf = (reply: Reply) => (reply.ok ? Schema.decodeUnknownSync(Listed)(reply.body).tools.map(tool => tool.name) : [])
const reasonOf = (reply: Reply) => JSON.stringify(reply.body)

describe('webmcp: a page tool follows the plugin generations that expose it', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'exposes an enabled plugin’s operations as page tools and withdraws them when it is disabled, without reloading the tab',
      () =>
        Effect.gen(function* () {
          const { open, pageErrors } = yield* openSession(JSON.stringify([{ text: ['Noted.'] }]), { browserArgs: webmcpBrowser })
          const page = yield* open(desktop)
          // The page's own token: what a person's `notre plugins …` and Settings › WebMCP go through on this installation.
          const request = yield* pageCaller(page)
          const configured = yield* request('plugins.configure', { id: 'webmcp', config: { surface: { core: ['discovery.*'] } } })
          assert.isTrue(configured.ok, `webmcp.surface is configured: ${reasonOf(configured)}`)
          // The write reconnects the page before it is paired; the toggles below never reload it again.
          yield* Effect.promise(() => page.reload())
          yield* Effect.promise(() => page.locator('#connection[data-status="connected"]').waitFor({ state: 'attached', timeout: 0 }))
          const loads: Array<string> = []
          yield* Effect.sync(() => void page.on('load', () => void loads.push(page.url())))
          yield* Effect.promise(() => page.evaluate(() => void document.body.setAttribute('data-generation-marker', 'alive')))

          // The documented way a person pairs: the button in the drawer, then the id it shows.
          const first = yield* pairedTools(page, desktop)
          const before = namesOf(yield* request(pageToolsOp.id, { pairing: first.pairing }))
          for (const name of discoveryTools) assert.notInclude(before, name, `${name} is no page tool before its plugin is on`)
          assert.include(before, 'tools.call', 'the meta-tools that reach the deferred catalog')
          assert.include(before, 'page.state', 'the page actions')

          const enabled = yield* request('plugins.enable', { id: 'federation-discovery' })
          assert.isTrue(enabled.ok, `plugins.enable federation-discovery: ${reasonOf(enabled)}`)
          // The generation swap is what withdraws the pairing, and the one step the person repeats: another click, no reload.
          const stale = yield* request(pageToolsOp.id, { pairing: first.pairing })
          assert.isFalse(stale.ok, 'a pairing does not outlive its kernel generation')
          assert.include(reasonOf(stale), 'earlier kernel generation')
          yield* pairingWithdrawn(page)
          const second = yield* pairedTools(page, desktop)
          assert.notStrictEqual(second.pairing, first.pairing, 'the tab paired again, in the same document')
          const exposed = namesOf(yield* request(pageToolsOp.id, { pairing: second.pairing }))
          for (const name of discoveryTools) assert.include(exposed, name, `${name} is a page tool while discovery is enabled`)
          assert.include(exposed, 'tools.search', 'the rest of the surface keeps its tools')

          const disabled = yield* request('plugins.disable', { id: 'federation-discovery' })
          assert.isTrue(disabled.ok, `plugins.disable federation-discovery: ${reasonOf(disabled)}`)
          yield* pairingWithdrawn(page)
          const third = yield* pairedTools(page, desktop)
          const withdrawn = namesOf(yield* request(pageToolsOp.id, { pairing: third.pairing }))
          for (const name of discoveryTools) assert.notInclude(withdrawn, name, `${name} is withdrawn with its plugin`)
          assert.include(withdrawn, 'tools.search', 'the rest of the surface keeps its tools')
          assert.include(withdrawn, 'page.thread.open', 'the page actions are registered by the page, not the plugin')

          assert.deepStrictEqual(loads, [], 'the tab never loaded again')
          assert.strictEqual(
            yield* Effect.promise(() => page.locator('body[data-generation-marker="alive"]').count()),
            1,
            'the same document the marker was written into',
          )
          const state = yield* third.call('page.state')
          assert.isFalse(state.isError, `the re-paired tab answers: ${state.content[0]?.text ?? ''}`)
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }),
      // Justified: one dev process, one Chromium, three generations each built, swapped and paired.
      180_000,
    )
  })
})
