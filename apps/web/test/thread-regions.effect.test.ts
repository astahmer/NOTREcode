// @vitest-environment happy-dom
import { UiSchema } from '@effect/ui'
import { BrowserHost, Html } from '@effect/ui/html'
import { assert, describe, it } from '@effect/vitest'
import { LayoutMessage } from '@notrecode/docklayout'
import type { Body } from '@notrecode/docklayout/ui/body'
import { IslandEvents } from '@notrecode/web-plugin'
import { threadHeaderChannels } from '@notrecode/web-plugin/thread-header-channels'
import { Effect, Layer, Schema } from 'effect'
import { SceneKernel } from '../../../tooling/ui-scenes/kernel.ts'
import type { SceneFixtureEntry } from '../../../tooling/ui-scenes/contracts.ts'
import { KernelClient } from '../src/web/kernel-client.ts'
import { ThreadContext } from '../src/web/views/thread-context-component.ts'
import type { ShellBodyRequirements } from '../src/web/shell/shell-layout.ts'
import { ShellMessage } from '../src/web/shell/shell-model.ts'
import { ThreadRegions, threadCoreItems, threadRegionExtra } from '@notrecode/threads/web/thread-regions'
import { appeared } from './fixtures/appeared.ts'
import { bootShell, shellRegistry, until } from './fixtures/shell-root.ts'

/**
 * The thread panel's regions as slots (golden rule 1, VISION 1.30 and 10.56): the panel's header, body and composer are
 * each a named slot whose built-in content is a core item, so a plugin reads them as data (`ui.contributions`) and
 * reorders, extends or replaces any of them without a forked view. A panel is drawn once per tab and each of its
 * regions twice on one page, so the shell keys a region's plugin items by the panel and the thread: two tabs keep
 * their own items' state.
 */

/** The regions, in the panel's own words: each region's built-in items, in the order they are drawn. */
const regions = {
  'thread.header': ['core:lead-actions', 'core:title', 'core:actions', 'core:run-state', 'core:replay', 'core:launchers', 'core:trail'],
  'thread.body': ['core:landing', 'core:onboarding', 'core:timeline', 'core:run-control'],
  'thread.composer': ['core:notices', 'core:composer', 'core:reader'],
  'thread.composer.start': ['core:attach', 'core:plan', 'core:quota', 'core:folder'],
  'thread.composer.end': ['core:more', 'core:context', 'core:send'],
  'thread.composer.attachments': ['core:files'],
  'thread.composer.dock': ['core:live', 'core:queue', 'core:context'],
  'thread.composer.working': [],
  'thread.composer.meter': [],
  'thread.composer.binder': [],
  'thread.start': ['core:project', 'core:where'],
  'thread.rail': ['core:rail'],
  'thread.replay': ['core:scrubber'],
  'thread.context': ['core:context'],
} as const

/** One of the panel's regions, as this file names them. */
type Region = keyof typeof regions

// SAFETY: the keys of `regions` are its `Region`s by construction.
const names = Object.keys(regions) as ReadonlyArray<Region>

/**
 * Replay mode's dock is drawn only while the thread replays, in the composer's place (`thread-view-replay.test.ts`); the
 * Working line's items only while a turn runs, on its line. The composer binder is no region of the panel: the composer
 * island draws its plugin items itself, once it knows the thread (`plugins/drafts/test/composer-binder.effect.test.ts`).
 */
const drawnAlways = names.filter(name => name !== 'thread.replay' && name !== 'thread.composer.working' && name !== 'thread.composer.binder')

/** The panel's regions no fixture touches: their items stay the panel's own, in every tab. */
const untouched: ReadonlyArray<Region> = drawnAlways.filter(name => name !== 'thread.header')

/** The panel a thread tab draws: `''` is the new-thread page. */
const panelOf = (root: Element, threadId: string): Element | null => root.querySelector(`[data-thread-panel="${threadId}"]`)

const regionOf = (root: Element, threadId: string, name: Region): Element | null => panelOf(root, threadId)?.querySelector(`[data-ui-region="${name}"]`) ?? null

/** One region's items, by id, in the order drawn. */
const itemsOf = (root: Element, threadId: string, name: Region): ReadonlyArray<string | null> => {
  const region = regionOf(root, threadId, name)
  return region === null ? [] : [...region.children].map(item => item.getAttribute('data-ui-item'))
}

/** Every region of one panel: drawn once, each of its children an item. */
const conform = (root: Element, threadId: string) => {
  const panel = panelOf(root, threadId)
  assert.isNotNull(panel, `the panel of ${threadId} is drawn`)
  if (panel === null) return
  for (const name of drawnAlways) {
    const drawn = panel.querySelectorAll(`[data-ui-region="${name}"]`)
    assert.strictEqual(drawn.length, 1, `${name} is drawn once in the panel of ${threadId}`)
    // A region with no core item is the plugins' alone (the meter line): only their items, maybe none.
    if (regions[name].length === 0) {
      for (const region of drawn) for (const item of region.children) assert.isTrue(item.hasAttribute('data-ui-item'), `every child of ${name} is an item`)
      continue
    }
    for (const region of drawn) {
      assert.isAtLeast(region.children.length, 1, `the region ${name} draws an item`)
      for (const item of region.children) {
        assert.isTrue(item.hasAttribute('data-ui-item'), `every child of ${name} is an item: <${item.tagName.toLowerCase()}> is not`)
      }
    }
    assert.deepStrictEqual(itemsOf(root, threadId, name), regions[name])
  }
}

/** The item's element: a core item's own content, found inside its wrapper. */
const inside = (root: Element, threadId: string, name: Region, item: string, selector: string): Element | null =>
  regionOf(root, threadId, name)?.querySelector(`[data-ui-item="${item}"] ${selector}`) ?? null

const DemoMessage = UiSchema.TaggedEnum({ Bumped: {} })

/**
 * A fixture item's body: one button counting its own presses, as a plugin's module draws. It keeps state per instance,
 * which is exactly what the shell's instance key decides.
 */
const demoBody = (): Body<ShellBodyRequirements> => ({
  component: Html.component({ name: 'Demo', model: Schema.Struct({ count: Schema.Number }), message: DemoMessage, events: IslandEvents }).make({
    init: () => ({ count: 0 }),
    update: { Bumped: $ => $.set({ count: $.model.count + 1 }) },
    view: (h, model) => h.button.attr('data-demo', '').on('click', DemoMessage.Bumped()).children(`count ${model.count}`),
  }),
  events: IslandEvents,
})

/** A second thread tab beside the first: the right dock holds it, so two panels draw at once. */
const secondThread = (threadId: string) =>
  ShellMessage.GotPanelsMessage({
    message: LayoutMessage.OpenedPanel({ kind: 'thread', params: { threadId }, to: { _tag: 'Dock', side: 'right', index: 0 } }),
  })

describe('the thread panel’s regions as slots', () => {
  it.effect('draws the header, the body and the composer through their regions, each built-in item a core item', () =>
    Effect.gen(function* () {
      const page = yield* bootShell()
      yield* appeared(page.element, '#thread-title')
      assert.isAtLeast(page.element.querySelectorAll('[data-ui-region]').length, 3, 'the thread panel draws its regions through slots')
      conform(page.element, '')

      // The panel's own elements are its items', drawn where they were and still doing what they did.
      assert.strictEqual(inside(page.element, '', 'thread.header', 'core:title', '#thread-title')?.textContent, '')
      assert.isNotNull(inside(page.element, '', 'thread.header', 'core:run-state', '#run-state'))
      assert.isNotNull(inside(page.element, '', 'thread.body', 'core:onboarding', '#onboarding-island'))
      assert.isNotNull(inside(page.element, '', 'thread.body', 'core:timeline', '[data-timeline-island]'))
      assert.isNotNull(inside(page.element, '', 'thread.body', 'core:run-control', '[data-run-control-island]'))
      assert.isNotNull(inside(page.element, '', 'thread.composer', 'core:composer', '[data-composer-island]'))
      // The card's control row: two regions inside the card, DSH's start and end groups.
      assert.isNotNull(inside(page.element, '', 'thread.composer.start', 'core:attach', '[data-context-island="plus"]'))
      assert.isNotNull(inside(page.element, '', 'thread.composer.start', 'core:plan', '[data-context-island="plan"]'))
      assert.isNotNull(inside(page.element, '', 'thread.composer.start', 'core:quota', '[data-context-island="quota"]'))
      assert.isNotNull(inside(page.element, '', 'thread.composer.end', 'core:context', '[data-context-island="meter"]'))
      assert.isNotNull(inside(page.element, '', 'thread.composer.end', 'core:send', '#send'))

      // A phone's header draws through the same regions; its way around is the shell's bottom bar, not a header control.
      page.root.send(ShellMessage.GotPanelsMessage({ message: LayoutMessage.ChangedViewport({ phone: true }) }))
      yield* appeared(page.element, '[data-ui-region="thread.header"] [data-ui-item="core:title"]')
      conform(page.element, '')
    }).pipe(Effect.scoped),
  )

  it.effect('draws two thread tabs through their own regions, a plugin’s item first in both and its state its own in each', () =>
    Effect.gen(function* () {
      const registry = shellRegistry()
      registry.registerSlotItem({ slot: 'thread.header', id: 'demo', before: ['core:title'], body: () => Promise.resolve(demoBody()) })
      const page = yield* bootShell({ registry })
      yield* appeared(page.element, '#thread-title')
      page.root.send(secondThread('t2'))
      yield* appeared(page.element, '[data-thread-panel="t2"] [data-ui-region="thread.header"] [data-ui-item="core:title"]')

      // Both headers draw the fixture first: it is unranked and says it comes before `core:title`.
      const ordered: ReadonlyArray<string> = ['demo', ...regions['thread.header']]
      for (const threadId of ['', 't2']) {
        yield* appeared(page.element, `[data-thread-panel="${threadId}"] [data-ui-region="thread.header"] [data-ui-item="demo"] [data-demo]`, 'count 0')
        assert.deepStrictEqual(itemsOf(page.element, threadId, 'thread.header'), ordered)
        // A thread that exists draws no start bar: it never moves.
        for (const name of untouched.filter(region => threadId === '' || region !== 'thread.start'))
          assert.deepStrictEqual(itemsOf(page.element, threadId, name), regions[name])
      }

      yield* appeared(page.element, '[data-thread-panel="t2"] [data-ui-item="core:send"] button')

      // A press in one panel is that panel's instance only: the key names the panel and the thread.
      const first = panelOf(page.element, '')?.querySelector('[data-ui-item="demo"] [data-demo]')
      assert.instanceOf(first, HTMLElement)
      if (first instanceof HTMLElement) first.click()
      yield* appeared(page.element, '[data-thread-panel=""] [data-ui-item="demo"] [data-demo]', 'count 1')
      assert.strictEqual(panelOf(page.element, 't2')?.querySelector('[data-ui-item="demo"] [data-demo]')?.textContent, 'count 0')
    }).pipe(Effect.scoped),
  )

  it.effect('lets a plugin replace a built-in item in every tab, and the replaced one gives its place up', () =>
    Effect.gen(function* () {
      const registry = shellRegistry()
      const unregister = registry.registerSlotItem({
        slot: 'thread.header',
        id: 'no-run-state',
        replace: 'core:run-state',
        body: () => Promise.resolve(demoBody()),
      })
      const page = yield* bootShell({ registry })
      yield* appeared(page.element, '#thread-title')
      page.root.send(secondThread('t2'))
      yield* appeared(page.element, '[data-thread-panel="t2"] [data-ui-region="thread.header"] [data-ui-item="no-run-state"] [data-demo]')
      for (const threadId of ['', 't2']) {
        assert.notInclude(itemsOf(page.element, threadId, 'thread.header'), 'core:run-state')
        assert.isNull(inside(page.element, threadId, 'thread.header', 'core:run-state', '#run-state'), 'the run state is not drawn')
        const header = regionOf(page.element, threadId, 'thread.header')
        assert.isNotNull(header)
        for (const item of header?.children ?? []) assert.isTrue(item.hasAttribute('data-ui-item'), 'every child of the header is an item')
      }

      // Unregistering puts the panel's own item back, in both tabs.
      unregister()
      yield* until(page.element, () => page.element.querySelectorAll('[data-ui-item="core:run-state"] [data-state]').length === 2)
      assert.deepStrictEqual(itemsOf(page.element, '', 'thread.header'), regions['thread.header'])
    }).pipe(Effect.scoped),
  )
})

describe('the thread panel’s region items as data', () => {
  it('lists each core item as a sourceless slot item the panel draws by id, in the panel’s own order', () => {
    assert.deepStrictEqual(Object.values(ThreadRegions).toSorted(), names.toSorted(), 'the panel names every region it draws and no other')
    const slots = threadCoreItems.map(entry => {
      assert.strictEqual(entry._tag, 'SlotItem')
      assert.strictEqual(entry.plugin, 'core')
      assert.notProperty(entry, 'source', 'the panel draws a core item itself: it loads nothing')
      return { slot: entry.slot, id: entry.id, rank: entry.rank }
    })
    const summary = (items: ReadonlyArray<{ readonly slot: string; readonly id: string; readonly rank?: number | undefined }>) =>
      items.map(item => `${item.slot} ${item.id} ${String(item.rank)}`).sort()
    // The rank is the order the panel drew them in: lowest first, one core item per step.
    // The dock leaves 200 to the goals plugin's row (`goals.row`) and 300 to the triggers plugin's thread automations
    // (`triggers.thread-reminders`), between the Working row and the queue.
    // The header leaves 400 to the budgets plugin's chip (`budgets.chip`), between the title and the actions.
    const ranks = new Map([
      // The end group leaves 200 to the models plugin's seat and 300 to the tool running now, between More and the
      // context ring: the core items keep their places around them.
      ['thread.composer.end', [100, 400, 500]],
      // The auto-retry chip sits between plan mode and the folder chip, closer to plan.
      ['thread.composer.start', [100, 200, 250, 300]],
      ['thread.composer.dock', [100, 400, 500]],
      // Replay sits between the run state and the trail.
      ['thread.header', [200, 300, 500, 600, 650, 660, 700]],
    ])
    const expected = Object.entries(regions).flatMap(([slot, ids]) =>
      ids.map((id, index) => ({ slot, id, rank: ranks.get(slot)?.[index] ?? 100 * (index + 1) })),
    )
    assert.deepStrictEqual(summary(slots), summary(expected))
  })

  it('hands the Working line’s region the running turn, and every other region just the thread', () => {
    // The Working line draws only while a turn runs, and its items read that turn from `runId` (the delegation line says
    // how many subagents it keeps at work; `packages/runtime-contracts/src/ui.ts` declares the slot's params); every other
    // region takes the thread and the agent only, the dock's context coming from its items' `when`.
    assert.deepStrictEqual(threadRegionExtra({ name: ThreadRegions.composerWorking, runId: 'r-1' }), { runId: 'r-1' })
    assert.deepStrictEqual(threadRegionExtra({ name: ThreadRegions.composerDock, runId: 'r-1' }), {})
    assert.deepStrictEqual(threadRegionExtra({ name: ThreadRegions.body, runId: 'r-1' }), {})
  })
})

/** A thread in plan mode at 42 % of its window, as `agent.context` reports it with `summary: true`. */
const planReport = {
  agent: 'build',
  model: 'scene/model',
  system: '',
  messages: [],
  tools: [],
  estimatedTokens: 420,
  through: 3,
  instructions: [],
  memory: null,
  mode: 'plan',
  breakdown: [{ section: 'history', tokens: 420, percent: 42, prefix: false }],
  window: { size: 1000, used: 420, percent: 42, compactAt: 800 },
  prefix: { tokens: 0, hash: 'h', ancestors: 0 },
  cache: null,
  cacheBreak: null,
  compaction: { enabled: true, wouldRun: false, prune: { results: 0, tokens: 0 }, summarize: { messages: 0, throughSeq: null, tokens: 0 } },
}

const quotaResumeOn = {
  settings: [
    {
      key: 'agent-runtimes.quotaResume',
      plugin: 'agent-runtimes',
      value: true,
      source: 'thread',
      default: false,
      hasDefault: true,
      modified: true,
      layers: [],
      apply: 'live',
      scopes: ['installation', 'project', 'thread'],
      secret: false,
      description: '',
      note: null,
    },
  ],
}

/** The meter, the plan chip and the auto-retry chip of one thread, each its own component as the row mounts them. */
const mountContextParts = (input: { readonly panel: string; readonly threadId: string; readonly fixtures: ReadonlyArray<SceneFixtureEntry> }) =>
  Effect.gen(function* () {
    const scene = yield* SceneKernel.make({ scene: 'thread-context-quota', fixtures: input.fixtures })
    const kernel = Layer.succeed(KernelClient, KernelClient.of(scene.client))
    threadHeaderChannels.of(input.panel).publish({ scope: '', threadId: input.threadId, runId: '', runActive: false })
    const element = yield* Effect.acquireRelease(
      Effect.sync(() => document.body.appendChild(document.createElement('div'))),
      created => Effect.sync(() => created.remove()),
    )
    for (const part of ['plan', 'quota', 'meter'] as const) {
      const host = element.appendChild(document.createElement('span'))
      host.setAttribute('data-part-host', part)
      yield* BrowserHost.mountEffect(ThreadContext, { panel: input.panel, part }, host, { head: false }).pipe(Effect.provide(kernel))
    }

    return element
  })

describe('the composer row’s auto-retry chip', () => {
  // Without config (or with agent-runtimes off, the setting unregistered) `config.get` refuses: the meter and plan mode
  // must still draw from `agent.context`, and only the chip stays out.
  it.effect('a setting it cannot read hides the chip only: the meter and the plan chip still draw', () =>
    Effect.gen(function* () {
      const element = yield* mountContextParts({
        panel: 'p-quota-unread',
        threadId: 't-quota-unread',
        fixtures: [{ operation: 'agent.context', reply: { ok: true, output: planReport } }],
      })
      yield* appeared(element, '[data-part-host="meter"] [data-percent="42"]')
      yield* appeared(element, '[data-part-host="plan"] #plan-toggle')
      assert.isNull(element.querySelector('#quota-toggle'), 'no auto-retry chip without a readable setting')
    }).pipe(Effect.scoped),
  )

  it.effect('a thread whose setting is on draws the chip pressed', () =>
    Effect.gen(function* () {
      const element = yield* mountContextParts({
        panel: 'p-quota-on',
        threadId: 't-quota-on',
        fixtures: [
          { operation: 'agent.context', reply: { ok: true, output: planReport } },
          { operation: 'config.get', reply: { ok: true, output: quotaResumeOn } },
        ],
      })
      const chip = yield* appeared(element, '[data-part-host="quota"] #quota-toggle')
      assert.strictEqual(chip.getAttribute('aria-pressed'), 'true')
      assert.isNotNull(element.querySelector('[data-part-host="meter"] [data-percent="42"]'))
    }).pipe(Effect.scoped),
  )
})
