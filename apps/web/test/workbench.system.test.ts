import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { ToolAnswer } from '@notrecode/webmcp/driver'
import { Effect, Schema } from 'effect'
import {
  centerGroup,
  fill,
  openMenu,
  openSession,
  openSettings,
  pairedTools,
  platform,
  press,
  pressKey,
  seeAttached,
  seeText,
  settingsTab,
  type Viewport,
  webmcpBrowser,
} from '@notrecode/web-testing'

/**
 * The workbench in the real app: thread tabs per thread with live titles, a plugin's panel kind opened twice with
 * independent state, drag to split, keyboard maximize and float, a plugin slot item in the sidebar footer, a
 * built-in plugin's settings section (members, now a shared island), and the phone's one-panel switcher. The plugins are
 * the guide's scratchpad example (docs/guide/hello-panel) and the members built-in: apps/web has no code for either.
 * `NOTRECODE_SCREENSHOTS=1` writes `artifacts/workbench/<viewport>-NN-<step>.png`.
 */
const turns = [{ text: ['Noted.'] }]

const variants: ReadonlyArray<Viewport> = [
  { name: 'desktop-light', width: 1280, height: 800, colorScheme: 'light' },
  { name: 'desktop-dark', width: 1280, height: 800, colorScheme: 'dark' },
  { name: 'phone-light', width: 390, height: 844, colorScheme: 'light' },
  { name: 'phone-dark', width: 390, height: 844, colorScheme: 'dark' },
]

const isPhone = (viewport: Viewport) => viewport.width < 768
const plugin = new URL('../../../docs/guide/hello-panel/src/plugin.ts', import.meta.url).pathname

const box = (page: Page, selector: string) =>
  Effect.promise(async () => {
    const found = await page.locator(selector).first().boundingBox()
    if (found === null) throw new Error(`${selector} is not drawn`)
    return found
  })

const drag = (page: Page, from: { x: number; y: number }, to: { x: number; y: number }, during: string) =>
  Effect.promise(async () => {
    await page.mouse.move(from.x, from.y)
    await page.mouse.down()
    await page.mouse.move(from.x + 8, from.y + 8, { steps: 4 })
    await page.mouse.move(to.x, to.y, { steps: 12 })
    await page.locator(during).waitFor()
    await page.mouse.up()
    await page.locator('[data-wb-root][data-gesture="idle"]').waitFor()
  })

const count = (page: Page, selector: string) => Effect.promise(() => page.locator(selector).count())

const OpenedPanels = Schema.Struct({
  layout: Schema.Struct({
    groups: Schema.Array(Schema.Struct({ id: Schema.String, panels: Schema.Array(Schema.Struct({ id: Schema.String, kind: Schema.String })) })),
  }),
})
const groupsOf = (answer: ToolAnswer) => Schema.decodeUnknownSync(OpenedPanels)(answer.structuredContent).layout.groups
const panelsOf = (answer: ToolAnswer, kind: string) =>
  groupsOf(answer)
    .flatMap(group => group.panels)
    .filter(panel => panel.kind === kind)
    .map(panel => panel.id)

type PageTools = Effect.Success<ReturnType<typeof pairedTools>>

interface PairedAnswer {
  readonly isError: boolean
  readonly content: ReadonlyArray<{ readonly text: string }>
  readonly structuredContent?: unknown
}

/**
 * A paired tool call's answer (`page.call`) as MCP's `CallToolResult`: the operation carries each text part without its
 * `type`, which `ToolAnswer` requires, so the decode is the boundary and a change on either side fails here.
 */
const answerOf = (answer: PairedAnswer): ToolAnswer => {
  const parts = { content: answer.content.map(part => ({ type: 'text', text: part.text })), isError: answer.isError }
  const full = answer.structuredContent === undefined ? parts : { ...parts, structuredContent: answer.structuredContent }
  return Schema.decodeUnknownSync(ToolAnswer)(full)
}

/**
 * Opens a kind through the `page.layout.open` action of a tab paired over WebMCP (as an agent would; the group menu's
 * click path is covered by live-tabs, layout-store and phone-tabs) and waits until the new instance's body is drawn.
 * The bridge registers a page's tools only once a tab is paired (`pairedTools`), so there is no tool to call before.
 */
const openKind = (page: Page, tools: PageTools, kind: string) =>
  Effect.gen(function* () {
    const state = answerOf(yield* tools.call('page.state'))
    const before = panelsOf(state, kind)
    // Into the group holding the thread, as that group's menu did (the focused group may be a side dock).
    const main = groupsOf(state).find(group => group.panels.some(panel => panel.kind === 'thread'))
    const to = main === undefined ? {} : { to: { _tag: 'Center', group: main.id } }
    const after = panelsOf(answerOf(yield* tools.call('page.layout.open', { kind, ...to })), kind)
    const id = after.find(candidate => !before.includes(candidate))
    assert.isDefined(id, `page.layout.open made a new ${kind} panel`)
    yield* Effect.promise(() => page.locator(`[data-wb-body="${id ?? ''}"] [data-scratchpad]`).waitFor())
  })

describe('workbench: panels, plugin UI and slots in the real app', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'tabs threads, opens a plugin panel twice, splits, maximizes, floats, draws plugin slots and settings sections',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors } = yield* openSession(JSON.stringify(variants.flatMap(() => turns)), {
            env: { NOTRECODE_WEB_PLUGINS: plugin, NOTRECODE_WEB_ENABLE: 'members' },
            browserArgs: webmcpBrowser,
          })
          for (const viewport of variants) {
            const page = yield* open(viewport)
            const shoot = (name: string) => paths.shoot(page, `workbench/${viewport.name}-${name}.png`)
            yield* seeAttached(page, '#thread-view [data-wb-root]:not([data-wb-loading])')

            // A thread's tab follows its title.
            yield* fill(page, '#message-draft', `Alpha ${viewport.name}`)
            yield* press(page, '#message-draft', 'Enter')
            yield* seeText(page, '#messages', 'Noted.')
            if (!isPhone(viewport)) yield* seeText(page, `${centerGroup} [data-wb-tab]`, `Alpha ${viewport.name}`)

            // The plugin's statusbar item sits in the status bar along a wide window's bottom, with its own state. A phone
            // draws no bar there: its status items are on the More sheet (phone-nav.system.test.ts), so open it first.
            yield* openMenu(page, viewport)
            yield* Effect.promise(() => page.locator('[data-statusbar] [data-scratchpad-status]').click())
            yield* seeAttached(page, '[data-statusbar] [data-scratchpad-status="pinned"]')
            if (isPhone(viewport)) {
              yield* Effect.promise(() => page.locator('#sidebar [aria-label="Close"]').first().click())
              yield* seeAttached(page, '[data-sidebar="closed"]')
            }

            // Two instances of the plugin's panel kind. Opening one goes through the page's tools, which exist once
            // this tab is paired: pair it here, as a person does from the app menu.
            if (!isPhone(viewport)) {
              // The page's own tools exist once this tab is paired, as a person pairs one from the app menu.
              const tools = yield* pairedTools(page, viewport)
              yield* openKind(page, tools, 'scratchpad.note')
              yield* openKind(page, tools, 'scratchpad.note')
              yield* shoot('01-two-scratchpads')

              // Drag the second pad's tab onto the right edge of the group: a split, one pad on each side.
              const tabs = page.locator(`${centerGroup} [data-wb-tab]`)
              const last = yield* Effect.promise(() => tabs.last().boundingBox())
              const group = yield* box(page, centerGroup)
              assert.isNotNull(last)
              if (last === null) return
              yield* drag(
                page,
                { x: last.x + last.width / 2, y: last.y + last.height / 2 },
                // Inside the group's right zone, short of the 60 px strip a dragged tab opens at the window's edge: a drop
                // there docks the tab (`dockDrop`, `plugins/docklayout`) instead of splitting the group.
                { x: group.x + group.width * 0.88, y: group.y + group.height / 2 },
                '[data-wb-overlay="right"]',
              )
              assert.strictEqual(yield* count(page, centerGroup), 2, 'the drop split the group')
              const pads = panelsOf(answerOf(yield* tools.call('page.state')), 'scratchpad.note')
              assert.lengthOf(pads, 2, 'two instances of the plugin kind, one per group')
              // Both bodies are drawn at once, so each pad keeps the text typed into it. That text is the island's
              // model (docs/guide/hello-panel/ui/note.js): it lives in the page, and a tab whose body leaves the DOM
              // takes it along, which is why the two are typed after the split rather than before it.
              const [firstPad = '', secondPad = ''] = pads
              const padText = (id: string) => Effect.promise(() => page.locator(`[data-wb-body="${id}"] [data-scratchpad]`).inputValue())
              yield* fill(page, `[data-wb-body="${firstPad}"] [data-scratchpad]`, 'first pad')
              yield* fill(page, `[data-wb-body="${secondPad}"] [data-scratchpad]`, 'second pad')
              assert.strictEqual(yield* padText(firstPad), 'first pad', 'each pad keeps its own text in its own group')
              assert.strictEqual(yield* padText(secondPad), 'second pad', 'and the split pad its own')
              yield* shoot('02-split')

              // Keyboard: maximize and restore the focused group, then float and dock it.
              yield* Effect.promise(() => page.locator(`${centerGroup} [data-wb-tab][aria-selected="true"]`).last().focus())
              yield* pressKey(page, 'Control+Alt+Enter')
              yield* seeAttached(page, `${centerGroup}[data-maximized]`)
              yield* shoot('03-maximized')
              yield* pressKey(page, 'Control+Alt+Enter')
              yield* Effect.promise(() => page.locator(`${centerGroup}[data-maximized]`).waitFor({ state: 'detached' }))
              yield* pressKey(page, 'Control+Alt+f')
              // A floating group is a window over the whole layout, sidebars included: the root holds it, not the center.
              const floating = '[data-wb-root] [data-wb-group][data-wb-floating]'
              yield* seeAttached(page, floating)
              yield* shoot('04-floating')
              yield* pressKey(page, 'Control+Alt+f')
              yield* Effect.promise(() => page.locator(floating).waitFor({ state: 'detached' }))

              // The arrangement comes back after a reload, with a fresh body per pad: the layout is the server's,
              // the pads' text is the page's, and a reload starts it empty (the guide's note.js says so).
              yield* Effect.promise(() => page.locator('[data-wb-root][data-wb-saved="true"]').waitFor())
              yield* Effect.promise(() => page.reload())
              yield* seeAttached(page, '#thread-view [data-wb-root]:not([data-wb-loading])')
              yield* Effect.promise(() => page.locator(centerGroup).nth(1).waitFor())
              yield* Effect.promise(() => page.locator('[data-scratchpad]').nth(1).waitFor())
              const restored = yield* Effect.promise(() =>
                page.locator('[data-scratchpad]').evaluateAll(nodes => nodes.map(node => (node instanceof HTMLTextAreaElement ? node.value : ''))),
              )
              assert.strictEqual(restored.length, 2, 'both pads came back after the reload')
              assert.deepStrictEqual(
                [...restored].filter(value => value !== ''),
                [],
                'a reload starts the pads empty',
              )
            } else {
              // Phone: one panel at a time; the switcher lists every open panel.
              yield* seeAttached(page, '[data-wb-root][data-phone]')
              yield* shoot('01-phone-thread')
            }

            // Settings › Members is a shared island now: the empty state, in the app's own styles, never a blank frame.
            yield* openSettings(page, viewport)
            // A phone opens on the section list, so only a wide screen draws General before the switch.
            if (!isPhone(viewport)) yield* seeAttached(page, '#config')
            yield* settingsTab(page, 'Members')
            yield* seeAttached(page, '#members-panel')
            yield* seeText(page, '#members-panel', 'No organization yet')
            yield* shoot('05-members-settings')
            yield* pressKey(page, 'Escape')
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }),
      // Justified: one dev process, one Chromium, four pages with a reload and a drag each.
      120_000,
    )
  })
})
