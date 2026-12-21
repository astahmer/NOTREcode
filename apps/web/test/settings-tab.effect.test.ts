// @vitest-environment happy-dom
import { assert, describe, it } from '@effect/vitest'
import { Layouts, type Panel } from '@notrecode/runtime-contracts/layout'
import { Effect } from 'effect'
import { LayoutMessage } from '@notrecode/docklayout'
import { ShellMessage, type ShellModel } from '../src/web/shell/shell-model.ts'
import { appeared } from './fixtures/appeared.ts'
import { bootShell, commandMessages, until } from './fixtures/shell-root.ts'

/**
 * Settings as a tab of its own: Open in a new tab in the sidebar's menu, and ⌘/Ctrl-click on the rail's Settings icon,
 * both open it among the main area's tabs while the side panel keeps its own (`page.settings.tab`); Settings stays one
 * tab until a person asks for a second one on purpose.
 */

const booted = bootShell()

/** What `bootShell` answers with: the mounted root, its element, and a reader of its Model. */
type Page = Effect.Success<ReturnType<typeof bootShell>>

const settingsPanels = (model: ShellModel): ReadonlyArray<Panel> => Object.values(model.panels.layout.panels).filter(panel => panel.kind === 'settings')

const groupOf = (model: ShellModel, panel: string | undefined) => Layouts.groupOf(model.panels.layout, panel ?? '')?.id ?? ''

const inMainArea = (model: ShellModel, panel: string | undefined) => Layouts.mainGroups(model.panels.layout).includes(groupOf(model, panel))

/** `page.settings.tab` as the palette, a rail press or WebMCP runs it: its messages, sent to the mounted root. */
const ranSettingsTab = (page: Page) => {
  for (const message of commandMessages('settings.tab', page.model())) page.root.send(message)
}

/** Puts Settings in the left sidebar, as a person who moved the tab there has. */
const dockSettings = (page: Page) => {
  page.root.send(
    ShellMessage.GotPanelsMessage({ message: LayoutMessage.OpenedPanel({ kind: 'settings', params: {}, to: { _tag: 'Dock', side: 'left', index: 0 } }) }),
  )
}

describe('web: Settings as a tab of its own', () => {
  it.effect('page.settings.tab opens Settings among the main area tabs, not where a sidebar had the focus', () =>
    Effect.gen(function* () {
      const page = yield* booted
      const left = Layouts.docksOf(page.model().panels.layout).left.group ?? ''
      page.root.send(ShellMessage.GotPanelsMessage({ message: LayoutMessage.FocusedGroup({ group: left }) }))
      ranSettingsTab(page)
      yield* until(page.element, () => settingsPanels(page.model()).length === 1)
      const [opened] = settingsPanels(page.model())
      assert.isTrue(inMainArea(page.model(), opened?.id), 'a main-area tab, not a sidebar one')
      assert.isNotTrue(opened?.copy, 'the first Settings is no copy')
    }).pipe(Effect.scoped),
  )

  it.effect('with Settings in the sidebar, page.settings.tab opens the second instance in the main area and keeps the first', () =>
    Effect.gen(function* () {
      const page = yield* booted
      const left = Layouts.docksOf(page.model().panels.layout).left.group ?? ''
      dockSettings(page)
      yield* until(page.element, () => settingsPanels(page.model()).length === 1)
      ranSettingsTab(page)
      yield* until(page.element, () => settingsPanels(page.model()).length === 2)
      const [sidebar, copy] = settingsPanels(page.model())
      assert.strictEqual(groupOf(page.model(), sidebar?.id), left, 'the sidebar keeps its own Settings')
      assert.isTrue(inMainArea(page.model(), copy?.id), 'the second one is a main-area tab')
      assert.isTrue(copy?.copy)
    }).pipe(Effect.scoped),
  )

  it.effect('the sidebar menu offers Open in a new tab for Settings, and the copy opens in the main area', () =>
    Effect.gen(function* () {
      const page = yield* booted
      const left = Layouts.docksOf(page.model().panels.layout).left.group ?? ''
      dockSettings(page)
      yield* until(page.element, () => settingsPanels(page.model()).length === 1)
      const menu = yield* appeared(page.element, '[data-wb-menu]')
      assert.instanceOf(menu, HTMLElement)
      menu.click()
      const entry = yield* appeared(page.element, '[data-wb-action="openCopy"]', 'Open in a new tab')
      assert.instanceOf(entry, HTMLElement)
      entry.click()
      yield* until(page.element, () => settingsPanels(page.model()).length === 2)
      const [sidebar, copy] = settingsPanels(page.model())
      assert.strictEqual(groupOf(page.model(), sidebar?.id), left, 'the sidebar keeps its own')
      assert.isTrue(inMainArea(page.model(), copy?.id))
    }).pipe(Effect.scoped),
  )

  it.effect('⌘-click on the rail Settings icon opens a tab of its own while the side panel stays', () =>
    Effect.gen(function* () {
      const page = yield* booted
      const left = Layouts.docksOf(page.model().panels.layout).left.group ?? ''
      dockSettings(page)
      yield* until(page.element, () => settingsPanels(page.model()).length === 1)
      const icon = yield* appeared(page.element, '#open-settings')
      assert.instanceOf(icon, HTMLElement)
      icon.dispatchEvent(new MouseEvent('click', { bubbles: true, metaKey: true }))
      yield* until(page.element, () => settingsPanels(page.model()).length === 2)
      const [sidebar, opened] = settingsPanels(page.model())
      assert.strictEqual(groupOf(page.model(), sidebar?.id), left, 'the side panel keeps its Settings')
      assert.isTrue(inMainArea(page.model(), opened?.id), 'the tab is a main-area one')
      assert.isTrue(opened?.copy)
    }).pipe(Effect.scoped),
  )

  it.effect('a plain click on the rail Settings icon opens the one Settings, not a copy', () =>
    Effect.gen(function* () {
      const page = yield* booted
      const icon = yield* appeared(page.element, '#open-settings')
      assert.instanceOf(icon, HTMLElement)
      icon.click()
      yield* until(page.element, () => settingsPanels(page.model()).length === 1)
      ranSettingsTab(page)
      ranSettingsTab(page)
      assert.strictEqual(settingsPanels(page.model()).length, 1, 'one Settings tab, focused each time')
      assert.isFalse(settingsPanels(page.model())[0]?.copy === true)
    }).pipe(Effect.scoped),
  )
})
