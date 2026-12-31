import { assert, describe, it } from '@effect/vitest'
import { invokeOperation } from '@notrecode/kernel-test/child'
import type { Page } from '@playwright/test'
import { Effect, Path } from 'effect'
import { panelsOf, stateOf } from './all-kinds-session.ts'
import { pairedTools, pickOption, platform, seeAttached, seeText, type Viewport, webmcpBrowser, writeScreenshotReported } from '@notrecode/web-testing'
import { liveTimeout } from '@notrecode/web-testing/live'
import { openLiveSession } from './fixtures/live-app.ts'

/**
 * Managing the fleet's machines from a server that coordinates a fleet (the r28 fleet gaps): a host renamed in the
 * Fleet panel reads by its name with its id beside it, Forget… in the row's menu shows what forgetting removes before anything goes,
 * and the Host panel's machine picker offers that fleet worker and, as it is not connected, says so with the step
 * that brings it back. With `NOTRECODE_SCREENSHOTS=1` it refreshes
 * `plugins/fleet/artifacts/fleet-{desktop,phone}-03-forget.png` and `plugins/host-monitor/artifacts/host-{desktop,phone}-worker.png`.
 */

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

const screenshots = globalThis.process?.env.NOTRECODE_SCREENSHOTS === '1'

/** `fleet.hostSet` on the running server, which coordinates the fleet: a CLI beside it would boot a kernel of its own. */
const hostSet = (page: Page, input: { readonly host: string; readonly name?: string; readonly note?: string; readonly weight?: 1 | 2 | 4 }) =>
  Effect.gen(function* () {
    const meta = (name: string) => Effect.promise(() => page.locator(`meta[name="${name}"]`).getAttribute('content'))
    yield* invokeOperation({
      server: (yield* meta('notrecode-server')) ?? '',
      token: (yield* meta('notrecode-token')) ?? '',
      operation: 'fleet.hostSet',
      input,
    })
  })

const shoot = (page: Page, plugin: string, name: string) =>
  Effect.gen(function* () {
    if (!screenshots) return
    const directory = yield* Path.Path.pipe(Effect.map(path => path.resolve(import.meta.dirname, '..', '..', '..', 'plugins', plugin, 'artifacts')))
    const bytes = yield* Effect.promise(() => page.screenshot({ fullPage: true, animations: 'disabled' }))
    yield* writeScreenshotReported({ file: `${directory}/${name}`, bytes })
  })

const click = (page: Page, selector: string) => Effect.promise(() => page.locator(selector).first().click())

/** Picks a machine in the Host panel's picker as a person does. */
const pickMachine = (page: Page, value: string) => pickOption(page, 'host-target', value)

/** Opens a panel kind and brings it to the front through the page commands, so a phone shows it too. */
const openPanel = (tools: Effect.Success<ReturnType<typeof pairedTools>>, page: Page, kind: string) =>
  Effect.gen(function* () {
    const opened = yield* tools.call('page.layout.open', { kind })
    assert.isFalse(opened.isError, `${kind} opens: ${opened.content[0]?.text ?? ''}`)
    const panel = panelsOf(stateOf(opened))
      .filter(each => each.kind === kind)
      .at(-1)
    assert.isDefined(panel, `${kind} is in the layout`)
    yield* tools.call('page.layout.activate', { panel: panel?.id ?? '' })
    yield* seeAttached(page, `[data-wb-body="${panel?.id ?? ''}"]`)
  })

describe('web: managing fleet machines', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'a renamed host reads by its name, Forget… previews what goes, and the Host panel says a worker that never connected is not reachable, at 1280 and 390 px',
      () =>
        Effect.gen(function* () {
          const { open, pageErrors } = yield* openLiveSession('[]', { env: { NOTRECODE_WEB_ENABLE: 'fleet' }, browserArgs: webmcpBrowser })
          for (const viewport of viewports) {
            const page = yield* open(viewport)
            // Two machines the fleet knows by name before they joined.
            yield* hostSet(page, { host: 'wsl-box', name: 'WSL Windows box', note: 'Windows; at most one suite', weight: 2 })
            yield* hostSet(page, { host: 'studio', note: 'eval box' })
            const tools = yield* pairedTools(page, viewport)
            yield* openPanel(tools, page, 'fleet.machines')
            yield* seeText(page, '[data-fleet-host="wsl-box"] [data-fleet-name]', 'WSL Windows box')
            // The row reads by the name; the id it was made with is among the facts a press opens (`790361c9540`), so
            // two machines with close names still tell apart.
            yield* click(page, '[data-fleet-host="wsl-box"] button[aria-expanded="false"]')
            yield* seeText(page, '[data-fleet-host="wsl-box"] [data-fleet-fact="Id"]', 'wsl-box')
            yield* click(page, '[data-fleet-more="wsl-box"]')
            yield* click(page, '[data-fleet-forget="forget"]')
            yield* seeText(
              page,
              '[data-fleet-forget-preview="wsl-box"]',
              'Remove WSL Windows box (wsl-box)? Its note “Windows; at most one suite” and share of work (double) go too.',
            )
            yield* seeAttached(page, '[data-fleet-forget-confirm="wsl-box"]')
            yield* shoot(page, 'fleet', `fleet-${viewport.name}-03-forget.png`)

            yield* openPanel(tools, page, 'host')
            yield* seeAttached(page, '#host-panel [data-host-tile="cpu"]')
            yield* pickMachine(page, 'worker:wsl-box')
            yield* seeText(page, '#host-panel #host-error', 'WSL Windows box is not reachable')
            yield* seeText(page, '#host-panel #host-error', 'Check that the worker is connected')
            // The pick is in the URL, so a link opens the machine it names.
            yield* Effect.promise(() => page.waitForURL(url => [...url.searchParams.values()].includes('worker:wsl-box'), { timeout: 10_000 }))
            yield* shoot(page, 'host-monitor', `host-${viewport.name}-worker.png`)
          }
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }).pipe(Effect.scoped),
      liveTimeout,
    )
  })
})
