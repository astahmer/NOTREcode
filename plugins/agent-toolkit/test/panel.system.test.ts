import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect, Path } from 'effect'
import { fill, openSession, platform, press, pressKey, seeAttached, seeText, seeVisible, text, type Viewport } from '@notrecode/web-plugin/testing'

/**
 * The Agent toolkit panel on the real dev app, at 1280 and 390 px (DSH's page, owner round 7): the palette opens it on
 * the thread that just ran, the Tools table lists what that thread's agent is offered with its source and a read-only or
 * may-write pill, the filter narrows the rows and a tab switches the source. Screenshots under
 * `plugins/agent-toolkit/artifacts/` with `NOTRECODE_SCREENSHOTS=1`.
 */

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

const modKey = globalThis.process?.platform === 'darwin' ? 'Meta' : 'Control'

const openToolkit = (page: Page) =>
  Effect.gen(function* () {
    yield* pressKey(page, `${modKey}+k`)
    yield* seeAttached(page, '#palette-input')
    yield* fill(page, '#palette-input', 'Open Agent toolkit')
    const row = page.locator('#palette-list [role="option"][data-value="action:panel.open:agent-toolkit"]')
    yield* Effect.promise(() => row.waitFor({ timeout: 15_000 }))
    yield* Effect.promise(() => row.click())
    yield* seeAttached(page, '[data-agent-toolkit] [data-panel-header]')
  })

const rowsOf = (page: Page) =>
  Effect.promise(() =>
    page.locator('[data-agent-toolkit] [data-toolkit-tool]').evaluateAll(rows => rows.map(row => row.getAttribute('data-toolkit-tool') ?? '')),
  )

describe('Agent toolkit panel', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'opens on a thread, lists its tools by source, filters them and switches tab, on desktop and phone',
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path
          const { paths, open, pageErrors } = yield* openSession(JSON.stringify([{ text: ['Noted.'] }, { text: ['Noted again.'] }]), {
            artifacts: path.resolve(import.meta.dirname, '..', 'artifacts'),
          })

          for (const viewport of viewports) {
            const page = yield* open(viewport)
            // The pointer rests on the header first, so no segment is caught in its hover state.
            const shoot = (name: string) =>
              Effect.promise(() => page.mouse.move(Math.round(viewport.width * 0.6), 100)).pipe(
                Effect.andThen(paths.shoot(page, `${name}-${viewport.name}.png`)),
              )
            if (viewport.name === 'desktop') {
              // A thread with one turn: the panel opens on the newest thread, this one.
              yield* fill(page, '#message-draft', 'What can you use?')
              yield* press(page, '#message-draft', 'Enter')
              yield* seeText(page, '#messages', 'Noted.')
            }
            yield* openToolkit(page)
            // The dev app's agent: the demo tools and the goal tools, what this thread's agent is offered there.
            yield* seeVisible(page, '[data-agent-toolkit] [data-toolkit-tool="demo_write"]', 30_000)

            const heading = yield* text(page, '[data-agent-toolkit] [data-toolkit-heading="tools"]')
            const listed = Number(/\((\d+)\)/u.exec(heading)?.[1] ?? '0')
            assert.isAtLeast(listed, 3, `the thread's agent is offered its tools (${heading})`)
            assert.strictEqual(listed, (yield* rowsOf(page)).length, 'the heading counts the rows')
            assert.strictEqual(yield* text(page, '[data-agent-toolkit] [data-toolkit-note="tools"]'), 'As the agent of this thread sees them.')
            assert.strictEqual(yield* text(page, '[data-toolkit-tool="demo_write"] [data-toolkit-source]'), 'plugin')
            assert.strictEqual(yield* text(page, '[data-toolkit-tool="demo_write"] [data-toolkit-access]'), 'may write')
            assert.strictEqual(yield* text(page, '[data-toolkit-tool="goals_get"] [data-toolkit-access]'), 'read-only')
            assert.strictEqual(yield* text(page, '[data-toolkit-tool="goals_get"] [data-toolkit-owner]'), 'Goals')
            yield* shoot('panel')

            // The filter narrows to the goal tools, by name.
            yield* fill(page, '[data-agent-toolkit] [data-toolkit-search]', 'goals_')
            yield* seeText(page, '[data-agent-toolkit] [data-toolkit-heading="tools"]', 'Tools (')
            const filtered = yield* rowsOf(page)
            assert.isAbove(filtered.length, 2)
            assert.isBelow(filtered.length, listed)
            assert.isTrue(
              filtered.every(name => name.startsWith('goals_')),
              `only goal tools stay: ${filtered.join(', ')}`,
            )
            yield* fill(page, '[data-agent-toolkit] [data-toolkit-search]', '')

            // A tab picks one source: Plugins keeps only plugins' tools, and the plugins behind them.
            yield* Effect.promise(() => page.locator('[data-agent-toolkit] [data-toolkit-tab="plugin"]').click())
            yield* seeAttached(page, '[data-agent-toolkit] [data-toolkit-tab="plugin"][aria-pressed="true"]')
            yield* seeVisible(page, '[data-agent-toolkit] [data-toolkit-section="plugins"]')
            const sources = yield* Effect.promise(() =>
              page
                .locator('[data-agent-toolkit] [data-toolkit-tool] [data-toolkit-source]')
                .evaluateAll(cells => [...new Set(cells.map(cell => cell.textContent))]),
            )
            assert.deepStrictEqual(sources, ['plugin'])
            if (viewport.touch) {
              const box = yield* Effect.promise(() => page.locator('[data-agent-toolkit] [data-toolkit-tab="plugin"]').boundingBox())
              assert.isAtLeast(box?.height ?? 0, 44, 'a tab keeps a 44 px target on a phone')
            }
            yield* shoot('plugins')
            // MCP: no server is configured in a fresh installation, and the panel names the way to add one.
            yield* Effect.promise(() => page.locator('[data-agent-toolkit] [data-toolkit-tab="mcp"]').click())
            yield* seeText(page, '[data-agent-toolkit] [data-toolkit-section="mcp"]', 'notre mcp add')
            yield* Effect.promise(() => page.close())
          }

          assert.deepStrictEqual(pageErrors, [], 'the page reported no error')
        }).pipe(Effect.scoped),
      // Boots the dev server (Vite + runtime) and Chromium, runs one turn, then drives two viewports.
      240_000,
    )
  })
})
