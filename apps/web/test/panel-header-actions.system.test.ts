import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect, FileSystem, Path } from 'effect'
import { invokeOperation, jj } from '@notrecode/kernel-test/child'
import { fill, openSession, platform, pressKey, type Viewport } from '@notrecode/web-testing'

/**
 * A view's own actions in the frame round it (owner round 29: a mix of both layouts). The Processes kind declares New
 * terminal and Open preview as primary and Show machine load as folded; the frame draws that one declaration in the
 * view's own title row in the main area and on a phone (B), and in the sidebar's title bar when the panel sits in a
 * sidebar, where the view's own header is dropped (A). Moving the panel switches between them and keeps the panel.
 * Three real processes seed the list. Screenshots under `apps/web/artifacts/panel-header-actions/` with
 * `NOTRECODE_SCREENSHOTS=1`.
 */

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

const script = JSON.stringify([])
const modKey = globalThis.process?.platform === 'darwin' ? 'Meta' : 'Control'

const see = (page: Page, selector: string, timeout = 15_000) => Effect.promise(() => page.locator(selector).first().waitFor({ state: 'attached', timeout }))

/** Runs the palette row `query` names, opening the palette again until the plugin's row has arrived. */
const openFromPalette = (page: Page, query: string) =>
  Effect.gen(function* () {
    // Anchored: the palette's "1 operation matches …" hint row holds the query too, and lists before the shell's rows load.
    const row = page.locator('#palette-list [role="option"]', { hasText: new RegExp(`^\\s*${query}`, 'u') }).first()
    for (let attempt = 0; attempt < 12; attempt++) {
      yield* pressKey(page, `${modKey}+k`)
      yield* see(page, '#palette-input')
      yield* fill(page, '#palette-input', query)
      if (
        yield* Effect.promise(() =>
          row.waitFor({ timeout: 1_500 }).then(
            () => true,
            () => false,
          ),
        )
      ) {
        yield* Effect.promise(() => row.click())
        return
      }
      yield* pressKey(page, 'Escape')
    }
    throw new Error(`the palette never offered a row for ${query}`)
  })

const makeProject = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-panel-actions-' })
  const project = path.join(root, 'project')
  yield* fs.makeDirectory(project, { recursive: true })
  yield* jj({ args: ['git', 'init'], cwd: project })

  return project
})

const actionsIn = (page: Page, scope: string) => Effect.promise(() => page.locator(`${scope} [data-wb-panel-action]`).count())

const attrsOf = (page: Page, selector: string, attribute: string) =>
  Effect.promise(() => page.locator(selector).evaluateAll((nodes, name) => nodes.map(node => node.getAttribute(name) ?? ''), attribute))

/** Every action a person reaches from one bar: its drawn buttons, then the items its ⋯ opens with. */
const reachable = (page: Page, options: { readonly scope: string; readonly menu: string }) =>
  Effect.gen(function* () {
    const drawn = yield* attrsOf(page, `${options.scope} [data-wb-panel-action]`, 'data-wb-panel-action')
    yield* Effect.promise(() => page.locator(`${options.scope} ${options.menu}`).first().click())
    yield* see(page, `${options.scope} [data-wb-panel-action-item]`)
    const folded = yield* attrsOf(page, `${options.scope} [data-wb-panel-action-item]`, 'data-wb-panel-action-item')
    yield* pressKey(page, 'Escape')

    return { drawn, all: [...drawn, ...folded] }
  })

/** The panel a body draws: the move keeps the panel (its id and params), only the frame round it changes. */
const bodyOf = (page: Page, scope: string) => Effect.promise(() => page.locator(`${scope} [data-wb-body]`).first().getAttribute('data-wb-body'))

/** The title row's cluster (layout B): the view's own header, where the panel sits in the main area or on a phone. */
const titleRow = '[data-wb-title-actions]'

describe('web: panel header actions', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'one declaration: the title row in the main area and on a phone, the sidebar bar in a sidebar, the same commands in both',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors } = yield* openSession(script)
          const project = yield* makeProject
          let seeded = false
          for (const viewport of viewports) {
            const page = yield* open(viewport)
            const shoot = (name: string) => paths.shoot(page, `panel-header-actions/${viewport.name}-${name}.png`)
            const server = yield* Effect.promise(() => page.locator('meta[name="notrecode-server"]').getAttribute('content'))
            const token = yield* Effect.promise(() => page.locator('meta[name="notrecode-token"]').getAttribute('content'))
            assert.isNotNull(server, 'the page carries its transport URL')
            assert.isNotNull(token, 'the page carries its token')
            if (!seeded) {
              const start = (name: string, command: string) =>
                invokeOperation({ server, token, operation: 'processes.start', input: { name, command, cwd: project } })
              yield* start('web-dev', 'echo "VITE ready on :5173"; sleep 120')
              yield* start('typecheck-watch', 'echo "watching 412 files"; sleep 120')
              yield* start('storybook', 'echo "port 6006 in use"; exit 1')
              seeded = true
            }
            yield* openFromPalette(page, 'Open Processes')
            yield* see(page, '[data-process="web-dev"]')
            if (viewport.name === 'phone') {
              // A phone draws the view alone: its title row carries the actions, the switcher row stays the tabs'.
              yield* see(page, `${titleRow} [data-wb-panel-action]`)
              assert.strictEqual(yield* actionsIn(page, titleRow), 2, 'the phone title row draws both primaries')
              assert.strictEqual(yield* actionsIn(page, '[data-wb-phone-actions]'), 0, 'the switcher row draws none')
              yield* shoot('center')
              const phone = yield* reachable(page, { scope: titleRow, menu: '[data-wb-menu="panel-actions"]' })
              assert.deepStrictEqual(phone.all, ['terminal', 'preview', 'host'])
            } else {
              // B: in the main area the view keeps its own header, and the actions sit in its title row, not the strip.
              yield* see(page, `[data-wb-center] ${titleRow} [data-wb-panel-action]`)
              assert.strictEqual(yield* actionsIn(page, `[data-wb-center] ${titleRow}`), 2, 'the title row draws the two primaries')
              assert.strictEqual(yield* actionsIn(page, '[data-wb-center]'), 2, 'nothing else draws them in the main area')
              // The thread's preview needs a thread: it stays in its place, dimmed, saying why.
              const preview = page.locator(`[data-wb-center] ${titleRow} [data-wb-panel-action="preview"]`).first()
              assert.strictEqual(yield* Effect.promise(() => preview.getAttribute('aria-disabled')), 'true')
              const panel = yield* bodyOf(page, '[data-wb-center] [data-active-group="true"]')
              yield* shoot('center')
              const center = yield* reachable(page, { scope: `[data-wb-center] ${titleRow}`, menu: '[data-wb-menu="panel-actions"]' })
              yield* Effect.promise(() => page.locator(`[data-wb-center] ${titleRow} [data-wb-menu="panel-actions"]`).first().click())
              yield* shoot('center-menu')
              yield* pressKey(page, 'Escape')
              // A: moved into a sidebar, the view's header is dropped and the sidebar's own bar takes the same actions.
              yield* Effect.promise(() => page.locator('[data-wb-center] [data-active-group="true"] [data-wb-menu]').first().click())
              yield* Effect.promise(() => page.locator('[data-wb-action="toLeft"]').first().click())
              yield* see(page, '[data-wb-dock="left"] [data-process="web-dev"]')
              assert.strictEqual(yield* actionsIn(page, '[data-wb-dock="left"]'), 2, 'the sidebar bar draws the two primaries')
              assert.strictEqual(yield* Effect.promise(() => page.locator(titleRow).count()), 0, 'no title row cluster in a sidebar')
              assert.strictEqual(yield* bodyOf(page, '[data-wb-dock="left"]'), panel, 'the move keeps the panel')
              yield* shoot('sidebar')
              const sidebar = yield* reachable(page, { scope: '[data-wb-dock="left"]', menu: '[data-wb-menu]' })
              assert.deepStrictEqual(center.drawn, sidebar.drawn, 'the same primaries, in the same order')
              assert.deepStrictEqual(center.all, ['terminal', 'preview', 'host'])
              assert.deepStrictEqual(
                sidebar.all.filter(id => center.all.includes(id)),
                center.all,
                'the same commands are reachable',
              )
              yield* Effect.promise(() => page.locator('[data-wb-dock="left"] [data-wb-menu]').first().click())
              yield* see(page, '[data-wb-dock="left"] [data-wb-panel-action-item="host"]')
              yield* shoot('sidebar-menu')
              yield* pressKey(page, 'Escape')
              yield* Effect.promise(() => page.locator('[data-wb-dock="left"] [data-wb-panel-action="terminal"]').click())
              yield* Effect.promise(() =>
                page
                  .getByRole('tab', { name: /Terminal/ })
                  .first()
                  .waitFor({ timeout: 15_000 }),
              )
              yield* shoot('terminal-opened')
              yield* Effect.promise(() => page.getByRole('button', { name: 'Close Terminal' }).first().click())
              // Back to the main area: the same panel, its title row again with the same commands.
              yield* Effect.promise(() => page.locator('[data-wb-dock="left"] [data-wb-menu]').first().click())
              yield* Effect.promise(() => page.locator('[data-wb-dock="left"] [data-wb-action="toMain"]').first().click())
              yield* see(page, `[data-wb-center] ${titleRow} [data-wb-panel-action]`)
              assert.strictEqual(yield* bodyOf(page, '[data-wb-center] [data-active-group="true"]'), panel)
              assert.deepStrictEqual(
                (yield* reachable(page, { scope: `[data-wb-center] ${titleRow}`, menu: '[data-wb-menu="panel-actions"]' })).all,
                center.all,
              )
              // The phone pass opens it again from the palette, which offers no opener for an open single-instance view.
              yield* Effect.promise(() => page.getByRole('button', { name: 'Close Processes' }).first().click())
            }
            // The last page leaves the installation clean: the supervisor stops with its processes.
            if (viewport === viewports.at(-1)) yield* invokeOperation({ server, token, operation: 'processes.shutdown', input: { confirm: true } })
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Boots the dev server and Chromium, then two viewports.
      180_000,
    )

    it.effect(
      'Ready work, Runs and Usage draw their declared actions on their title row, and each action is a palette row',
      () =>
        Effect.gen(function* () {
          // The backlog and tracing are off on a fresh installation; the session turns them on, so Usage's Show traces runs.
          const { paths, open, pageErrors } = yield* openSession(script, { env: { NOTRECODE_WEB_ENABLE: 'backlog,tracing' } })
          for (const viewport of viewports) {
            const page = yield* open(viewport)
            const shoot = (name: string) => paths.shoot(page, `panel-header-actions/${viewport.name}-${name}.png`)
            for (const [query, kind, view, ids] of [
              ['Open Ready work', 'ready', '#backlog-ready', ['new', 'board']],
              ['Open Runs', 'runs', '#runs-panel', ['elsewhere']],
              ['Open Usage', 'usage', '#usage', ['traces']],
            ] as const) {
              yield* openFromPalette(page, query)
              yield* see(page, view)
              // Where it opened picks the bar: the title row in the main area and on a phone, the bar of a sidebar.
              const bar = `[data-wb-body]:has(${view}) ${titleRow}, [data-wb-dock]:has(${view})`
              yield* see(page, `:is(${bar}) [data-wb-panel-action="${ids[0]}"]`)
              assert.deepStrictEqual(yield* attrsOf(page, `:is(${bar}) [data-wb-panel-action]`, 'data-wb-panel-action'), [...ids], kind)
              yield* shoot(kind)
            }
            // The palette lists the view's action under its name; picking it runs what the button runs: the board opens
            // with its composer (`page.backlog.compose`).
            yield* openFromPalette(page, 'Ready work: New item')
            yield* see(page, '#backlog #backlog-dump')
            yield* shoot('ready-new-item')
            yield* pressKey(page, 'Escape')
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Boots the dev server and Chromium, then two viewports.
      180_000,
    )
  })
})
