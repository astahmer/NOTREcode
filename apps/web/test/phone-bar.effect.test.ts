// @vitest-environment happy-dom
import { assert, describe, it } from '@effect/vitest'
import { LayoutMessage } from '@notrecode/docklayout'
import { PluginUi } from '@notrecode/docklayout/sources'
import { usagePanel, usagePhonePlace } from '@notrecode/usage/ui-metadata'
import { slotCatalog } from '@notrecode/runtime-contracts/slot-catalog'
import { iconMasks, isMask } from '@notrecode/web-plugin/icons'
import { pageOperations } from '@notrecode/web-plugin/page-sources'
import { viewer } from '@notrecode/web-plugin/viewer'
import { SceneKernel } from '@notrecode/web-testing/scenes/kernel'
import { Effect, Option } from 'effect'
import { pageRegistry } from '../src/web/shell/page-registry.ts'
import { coreRegionItems, ShellRegions } from '../src/web/shell/regions.ts'
import { type RegionLayout, ShellMessage } from '../src/web/shell/shell-model.ts'
import { appeared } from '@notrecode/web-testing/appeared'
import { bootShell, shellRegistry, until } from './fixtures/shell-root.ts'

/**
 * The places of a phone's bottom bar are items of `shell.phone-bar`: the shell's Threads, Inbox, Projects and Search,
 * and what plugins declare between them. Usage and Settings are offered and start out of the bar.
 * `web.regions` hides, moves and adds them; Search holds every other place, so a bar with everything taken off still
 * ends with it.
 */
const bar = 'shell.phone-bar'

const labels = (root: Element) => [...root.querySelectorAll('#phone-nav [data-phone-nav-item]')].map(item => item.textContent)

/** A phone page with the inbox's and usage's panels, whose server serves `operations` to this page. */
const bootPhone = (options: { readonly operations: ReadonlyArray<string>; readonly participant?: string }) =>
  Effect.gen(function* () {
    const previous = viewer.participant
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        viewer.participant = previous
        pageOperations.provide(null)
      }),
    )
    viewer.participant = Option.some(options.participant ?? 'local')
    pageOperations.provide(new Set(options.operations))
    const registry = shellRegistry()
    registry.registerKind({
      id: 'notification-inbox',
      inbox: true,
      title: 'Notifications',
      plugin: 'inbox',
      multiple: false,
      body: () => new Promise(() => undefined),
    })
    const scene = yield* SceneKernel.make({ scene: 'phone-bar', fixtures: [] })
    PluginUi.registerContributions({
      registry,
      entries: [usagePanel, usagePhonePlace],
      invoke: scene.client.invoke,
      icons: name => (isMask(name) ? iconMasks[name] : undefined),
    })
    const page = yield* bootShell({ registry })
    yield* appeared(page.element, '#thread-title')
    page.root.send(ShellMessage.GotPanelsMessage({ message: LayoutMessage.ChangedViewport({ phone: true }) }))
    yield* appeared(page.element, '#phone-nav')
    const arrange = (layout: RegionLayout, expected: ReadonlyArray<string>) =>
      Effect.gen(function* () {
        page.root.send(ShellMessage.ReceivedRegionLayout({ layout }))
        yield* until(page.element, () => labels(page.element).join() === expected.join())
      })

    return { page, arrange }
  })

const served = { operations: ['usage.dashboard'] }

const usageAdded = { [bar]: { shown: ['usage'] } }

describe('the phone bar’s places', () => {
  it.effect('are the shell’s, and Usage and Settings only once a person adds them', () =>
    Effect.gen(function* () {
      const { page, arrange } = yield* bootPhone(served)
      const today = ['Threads', 'Inbox', 'Projects', 'Search']
      assert.deepStrictEqual(labels(page.element), today)
      yield* arrange(usageAdded, ['Threads', 'Inbox', 'Projects', 'Usage', 'Search'])
      yield* arrange({ [bar]: { shown: ['usage', 'core:settings'] } }, ['Threads', 'Inbox', 'Projects', 'Usage', 'Search', 'Settings'])
      yield* arrange({ [bar]: { hidden: ['core:projects'] } }, ['Threads', 'Inbox', 'Search'])
      yield* arrange({ [bar]: { shown: ['usage'], order: ['usage', 'core:threads'] } }, ['Usage', 'Threads', 'Inbox', 'Projects', 'Search'])
      yield* arrange({}, today)
    }).pipe(Effect.scoped),
  )

  it.effect('keep Search when every item is taken off, so nothing is out of reach', () =>
    Effect.gen(function* () {
      const { page, arrange } = yield* bootPhone(served)
      yield* arrange({ [bar]: { hidden: ['core:threads', 'core:inbox', 'core:projects', 'core:search'] } }, ['Search'])
      page.element.querySelector<HTMLElement>('#phone-nav-search')?.click()
      yield* until(page.element, () => page.model().palette.open)
    }).pipe(Effect.scoped),
  )

  it.effect('open a plugin’s panel by its page command', () =>
    Effect.gen(function* () {
      const { page, arrange } = yield* bootPhone(served)
      yield* arrange(usageAdded, ['Threads', 'Inbox', 'Projects', 'Usage', 'Search'])
      const place = page.element.querySelector<HTMLElement>('#phone-nav-usage')
      assert.isNull(place?.getAttribute('aria-current') ?? null, 'the thread is on screen')
      assert.isNotNull(place?.querySelector(`.${CSS.escape(iconMasks.chart.split(' ')[0] ?? '')}`) ?? null, 'the glyph its plugin names')
      // The page actions read the page's own registry, so the kind is registered there as `ui.contributions` would.
      yield* Effect.acquireRelease(
        Effect.sync(() => pageRegistry.registerKind({ id: usagePanel.id, title: usagePanel.title, plugin: usagePanel.plugin, multiple: false })),
        remove => Effect.sync(remove),
      )
      place?.click()
      yield* until(page.element, () => page.element.querySelector('#phone-nav-usage')?.getAttribute('aria-current') === 'page')
      assert.strictEqual(page.element.querySelectorAll('#phone-nav [aria-current="page"]').length, 1, 'one place at a time')
    }).pipe(Effect.scoped),
  )

  it.effect('have no Usage where its read is not served: a guest’s page, or the plugin off', () =>
    Effect.gen(function* () {
      const { page, arrange } = yield* bootPhone({ operations: [], participant: 'guest:inv_1:1' })
      assert.deepStrictEqual(labels(page.element), ['Threads', 'Projects', 'Search'])
      yield* arrange({ [bar]: { shown: ['usage', 'core:settings'] } }, ['Threads', 'Projects', 'Search', 'Settings'])
    }).pipe(Effect.scoped),
  )

  it('are named in Settings › Page regions, the same items at the same ranks as the page draws', () => {
    const drawn = coreRegionItems
      .filter(item => item.slot === ShellRegions.phoneBar)
      .map(item => ({ id: item.id, rank: item.rank, hiddenByDefault: item.hiddenByDefault === true }))
    const named = (slotCatalog.find(entry => entry.name === bar)?.items ?? []).map(item => ({
      id: item.id,
      rank: item.rank,
      hiddenByDefault: item.hiddenByDefault === true,
    }))
    assert.isAbove(drawn.length, 0)
    assert.deepStrictEqual(named, drawn)
  })
})
