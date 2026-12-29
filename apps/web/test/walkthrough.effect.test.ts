// @vitest-environment happy-dom
import { UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { assert, describe, it } from '@effect/vitest'
import { LayoutMessage } from '@notrecode/docklayout'
import type { Body } from '@notrecode/docklayout/ui/body'
import { Layouts } from '@notrecode/runtime-contracts/layout'
import { IslandEvents } from '@notrecode/web-plugin'
import { anchoredPanel } from '@notrecode/web-plugin/anchored-panel'
import type { Walkthrough } from '@notrecode/runtime-contracts/ui-contribution'
import { Effect, Schema } from 'effect'
import { pageRegistry as registry } from '../src/web/shell/page-registry.ts'
import { bootModel, bootShell, shellRegistry, until, untilDrawn } from './fixtures/shell-root.ts'
import { appeared } from './fixtures/appeared.ts'
import { ShellMessage } from '../src/web/shell/shell-model.ts'
import { ShellRead } from '../src/web/shell/shell-read.ts'
import { pageActions } from '../src/web/shell-actions.ts'
import { PaletteRows } from '../src/web/views/palette-rows.ts'
import type { PaletteContext } from '../src/web/views/palette.ts'
import { WebItems, webPlaceOf, webUiSnapshot } from '../src/web/ui-control/snapshot.ts'
import type { ShellBodyRequirements } from '../src/web/shell/shell-layout.ts'

const place = webPlaceOf('http://127.0.0.1:7340/')

const context: PaletteContext = {
  threadId: '',
  followedThreadId: '',
  runId: '',
  busy: false,
  runFailed: false,
  pendingApproval: null,
  composerOpen: false,
  canSend: false,
  canAttach: false,
  enabledPlugins: ['backlog'],
  pluginsLoaded: true,
}

const walkthrough = {
  _tag: 'Walkthrough',
  plugin: 'backlog',
  id: 'backlog.board',
  title: 'Show me around the board',
  panel: 'backlog.board',
  steps: [
    { target: '[data-backlog-layout]', title: 'Pick a layout', text: 'Switch between the board, a list and the feed.' },
    { target: '#backlog-search', title: 'Filter the board', text: 'Type to narrow the items shown.' },
    { target: '#backlog-display-toggle', title: 'Open display options', text: 'Choose grouping, ordering and what each card shows.' },
    { target: '#backlog-new', title: 'Add an item', text: 'Add an item in the first column.' },
  ],
} satisfies Walkthrough

const steps = [...walkthrough.steps]

const ProbeMessage = UiSchema.TaggedEnum({ Noop: {} })

interface ProbeSpec {
  readonly missing?: ReadonlyArray<string>
  readonly hidden?: ReadonlyArray<string>
}

const probeBody = (spec: ProbeSpec = {}): Body<ShellBodyRequirements> => ({
  component: Html.component({ name: 'WalkthroughProbe', model: Schema.Null, message: ProbeMessage, events: IslandEvents }).make({
    init: $ => $.set(null),
    update: { Noop: $ => $ },
    view: h => {
      const controls = ['wt-layout', 'backlog-search', 'backlog-display-toggle', 'backlog-new', 'wt-extra', 'wt-field'].map(id => {
        if (spec.missing?.includes(id) === true) return h.div.key(id)
        if (id === 'backlog-search' || id === 'wt-field') {
          const field = h.input.attr('id', id).attr('type', id === 'backlog-search' ? 'search' : 'text')
          return h.div.key(id).children(spec.hidden?.includes(id) === true ? field.attr('hidden', '') : field)
        }
        const button = h.button.attr('id', id).attr('type', 'button')
        const withHidden = spec.hidden?.includes(id) === true ? button.attr('hidden', '') : button
        const marked = id === 'wt-layout' ? withHidden.attr('data-backlog-layout', 'board') : withHidden
        return h.div.key(id).children(marked.children(id))
      })
      return h.div.attr('data-walkthrough-probe', '').children(...controls)
    },
  }),
  events: IslandEvents,
})

const stubTargets = (element: ParentNode, lefts: Readonly<Record<string, number>> = {}) => {
  for (const target of element.querySelectorAll<HTMLElement>('button, input')) {
    if (target.id === '') continue
    const left = lefts[target.id] ?? 100
    target.getBoundingClientRect = () => new DOMRect(left, 100, 80, 30)
  }
}

const bootWithProbe = (spec: ProbeSpec = {}) =>
  Effect.gen(function* () {
    const custom = shellRegistry()
    custom.registerKind({ id: 'test.board', title: 'Board', plugin: 'test', multiple: true, body: () => Promise.resolve(probeBody(spec)) })
    const page = yield* bootShell({ registry: custom })
    page.root.send(ShellMessage.GotPanelsMessage({ message: LayoutMessage.OpenedPanel({ kind: 'test.board', params: {} }) }))
    yield* appeared(page.element, '#wt-extra')
    stubTargets(page.element)

    return page
  })

const start = (page: { readonly root: { send: (message: ShellMessage) => void } }, list = steps) =>
  page.root.send(ShellMessage.WalkthroughStarted({ id: 'test.board', title: 'Show me around', panel: 'test.board', steps: list }))

const click = (element: Element, selector: string) =>
  Effect.gen(function* () {
    const found = yield* appeared(element, selector)
    if (!(found instanceof HTMLElement)) return yield* Effect.die(`nothing to press at ${selector}`)
    found.click()
  })

const fireKey = (target: EventTarget, key: string) => {
  target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
}

const nextFrame = () => Effect.promise(() => new Promise<void>(resolve => requestAnimationFrame(() => resolve())))
/** Room for the frames this page waits on: a loaded host runs these beside a hundred other files. */
const testTimeout = 20_000

describe('the walkthrough page command', () => {
  it('offers one palette row per declared walkthrough, starts it, opens its panel first when needed, and says so when none is declared', async () => {
    const removeWalkthrough = registry.registerWalkthrough(walkthrough)
    const removeKind = registry.registerKind({ id: 'backlog.board', title: 'Board', plugin: 'backlog' })
    try {
      const actions = pageActions()
      const rows = PaletteRows.rows({ query: 'Show me around', context, actions })
      const row = rows.find(each => each.label === 'Show me around the board')
      assert.deepStrictEqual(row?.action, { _tag: 'Page', name: 'walkthrough.start', input: { id: 'backlog.board' } })
      assert.deepStrictEqual(rows.find(each => each.label === 'Show me around the board')?.key, 'action:walkthrough.start:backlog.board')

      const action = actions.find(each => each.name === 'walkthrough.start')
      assert.isDefined(action)
      assert.isTrue(action?.readOnly === true)
      assert.isTrue(action?.webmcpLocal === true, 'authority any')
      // No board open yet: opens it first, then starts the walkthrough.
      const booted = bootModel()
      const opened = action?.run({ m: ShellMessage, model: booted, correlationId: '', input: { id: 'backlog.board' } })
      assert.isArray(opened)
      if (!Array.isArray(opened)) return
      assert.strictEqual(opened.length, 2)
      assert.strictEqual(opened[0]?._tag, 'GotPanelsMessage')
      assert.deepStrictEqual(
        opened[1],
        ShellMessage.WalkthroughStarted({ id: walkthrough.id, title: walkthrough.title, panel: walkthrough.panel, steps: walkthrough.steps }),
      )

      // A board already visible beside another panel is focused and used, never opened a second time.
      const main = booted.panels.layout.active ?? Object.keys(booted.panels.layout.groups)[0] ?? ''
      const beside = Layouts.openPanel(booted.panels.layout, {
        kind: 'backlog.board',
        params: {},
        to: { _tag: 'Edge', group: main, edge: 'right' },
      })
      const boardPanel = Object.values(beside.panels).find(panel => panel.kind === 'backlog.board')
      assert.isDefined(boardPanel)
      if (boardPanel === undefined) return
      const focusedEarlier = Layouts.focusGroup(beside, { group: main })
      const besideModel = { ...booted, panels: { ...booted.panels, layout: focusedEarlier } }
      assert.notStrictEqual(ShellRead.focusedPanel(focusedEarlier)?.kind, 'backlog.board', 'the board is visible beside the focus, not focused')
      const besideRan = action?.run({ m: ShellMessage, model: besideModel, correlationId: '', input: { id: 'backlog.board' } })
      assert.isArray(besideRan)
      if (!Array.isArray(besideRan)) return
      assert.strictEqual(besideRan.length, 2)
      assert.deepStrictEqual(besideRan[0], ShellMessage.GotPanelsMessage({ message: LayoutMessage.ActivatedTab({ panel: boardPanel.id }) }))
      assert.strictEqual(besideRan[1]?._tag, 'WalkthroughStarted')
      assert.strictEqual(Object.values(besideModel.panels.layout.panels).filter(panel => panel.kind === 'backlog.board').length, 1, 'no second board opened')

      // No walkthrough declared (plugin off): no palette row, and the command names the way on.
      removeWalkthrough()
      assert.notInclude(
        PaletteRows.rows({ query: 'Show me around', context, actions: pageActions() }).map(each => each.label),
        'Show me around the board',
      )
      const refused = pageActions()
        .find(each => each.name === 'walkthrough.start')
        ?.run({ m: ShellMessage, model: booted, correlationId: '', input: { id: 'backlog.board' } })
      assert.isString(refused)
      assert.match(String(refused), /No walkthrough “backlog\.board” is declared/u)
      assert.match(String(refused), /Settings › Plugins/u)
    } finally {
      removeKind()
      removeWalkthrough()
    }
  })
})

describe('the walkthrough on the page', () => {
  it.effect(
    'Next, Back, Done, Esc and ✕ do what they say, the count is right, the current step is page state, and nothing starts on load',
    () =>
      Effect.gen(function* () {
        const page = yield* bootWithProbe()
        assert.isNull(page.model().walkthrough, 'nothing starts on load')
        assert.isNull(page.element.querySelector('[data-walkthrough-card]'))
        yield* until(page.element, () => page.element.querySelector('#wt-layout') !== null)
        stubTargets(page.element)

        const extra = page.element.querySelector<HTMLElement>('#wt-extra')
        extra?.focus()
        start(page)
        yield* appeared(page.element, '[data-walkthrough-card]')
        const card = page.element.querySelector<HTMLElement>('[data-walkthrough-card]')
        if (card === null) return
        yield* appeared(page.element, '[data-walkthrough-title]', 'Pick a layout')
        assert.strictEqual(card.querySelector('[data-walkthrough-count]')?.textContent, '1 of 4')
        assert.isNull(card.querySelector('[data-walkthrough-prev]'), 'Back is not there on the first step')
        assert.strictEqual(card.querySelector('[data-walkthrough-next]')?.textContent, 'Next')
        yield* untilDrawn(page.element, () => document.activeElement === card)

        const snapshot = webUiSnapshot(page.model(), place, 1)
        assert.deepStrictEqual(
          snapshot.items.filter(item => item.list === WebItems.walkthrough).map(item => `${item.id}:${String(item.selected)}`),
          ['test.board:1:true', 'test.board:2:false', 'test.board:3:false', 'test.board:4:false'],
        )

        yield* click(page.element, '[data-walkthrough-next]')
        yield* appeared(page.element, '[data-walkthrough-title]', 'Filter the board')
        yield* appeared(page.element, '[data-walkthrough-count]', '2 of 4')
        yield* untilDrawn(page.element, () => page.model().walkthrough?.step === 1)
        assert.strictEqual(card.querySelector('[data-walkthrough-count]')?.textContent, '2 of 4')
        const prevButton = card.querySelector<HTMLButtonElement>('[data-walkthrough-prev]')
        assert.isNotNull(prevButton, 'Back is there from the second step on')
        assert.isFalse(prevButton?.disabled === true)

        yield* click(page.element, '[data-walkthrough-prev]')
        yield* appeared(page.element, '[data-walkthrough-title]', 'Pick a layout')
        yield* untilDrawn(page.element, () => page.model().walkthrough?.step === 0)
        assert.isNull(card.querySelector('[data-walkthrough-prev]'), 'Back comes out again on the first step')

        // Arrows move; a field being typed in keeps its own arrows.
        const field = page.element.querySelector<HTMLElement>('#wt-field')
        field?.focus()
        fireKey(field ?? document, 'ArrowRight')
        assert.strictEqual(page.model().walkthrough?.step, 0, 'a typed field keeps the right arrow')
        card.focus()
        fireKey(card, 'ArrowRight')
        yield* untilDrawn(page.element, () => page.model().walkthrough?.step === 1)
        fireKey(card, 'ArrowLeft')
        yield* untilDrawn(page.element, () => page.model().walkthrough?.step === 0)

        yield* click(page.element, '[data-walkthrough-next]')
        yield* click(page.element, '[data-walkthrough-next]')
        yield* click(page.element, '[data-walkthrough-next]')
        yield* appeared(page.element, '[data-walkthrough-title]', 'Add an item')
        assert.strictEqual(card.querySelector('[data-walkthrough-count]')?.textContent, '4 of 4')
        assert.strictEqual(card.querySelector('[data-walkthrough-next]')?.textContent, 'Done')
        yield* click(page.element, '[data-walkthrough-next]')
        yield* untilDrawn(page.element, () => page.model().walkthrough === null)
        assert.isNull(page.element.querySelector('[data-walkthrough-card]'))

        start(page)
        yield* appeared(page.element, '[data-walkthrough-card]')
        fireKey(document, 'Escape')
        yield* untilDrawn(page.element, () => page.model().walkthrough === null)
        assert.isNull(page.element.querySelector('[data-walkthrough-card]'))

        start(page)
        yield* appeared(page.element, '[data-walkthrough-card]')
        yield* untilDrawn(page.element, () => document.activeElement?.hasAttribute('data-walkthrough-card') === true)
        yield* click(page.element, '[data-walkthrough-close]')
        yield* untilDrawn(page.element, () => page.model().walkthrough === null)
        assert.isNull(page.element.querySelector('[data-walkthrough-card]'))
        yield* untilDrawn(page.element, () => document.activeElement === extra)
      }),
    testTimeout,
  )

  it.effect(
    'the card has no header, body or footer band that draws a divider line',
    () =>
      Effect.gen(function* () {
        const page = yield* bootWithProbe()
        start(page)
        yield* appeared(page.element, '[data-walkthrough-card]')
        yield* appeared(page.element, '[data-walkthrough-title]', 'Pick a layout')
        const card = page.element.querySelector<HTMLElement>('[data-walkthrough-card]')
        assert.isNotNull(card)
        if (card === null) return
        for (const [part, name] of [
          [anchoredPanel.header, 'header'],
          [anchoredPanel.body, 'body'],
          [anchoredPanel.footer, 'footer'],
        ] as const)
          assert.notInclude(card.innerHTML, part, `the card has no ${name} band with a divider line`)
      }),
    testTimeout,
  )

  it.effect(
    'Back is absent on step 1, and the focus lands on Next when Back disappears',
    () =>
      Effect.gen(function* () {
        const page = yield* bootWithProbe()
        start(page)
        yield* appeared(page.element, '[data-walkthrough-card]')
        yield* appeared(page.element, '[data-walkthrough-title]', 'Pick a layout')
        const card = page.element.querySelector<HTMLElement>('[data-walkthrough-card]')
        if (card === null) return
        assert.isNull(card.querySelector('[data-walkthrough-prev]'), 'step 1 draws no Back')
        yield* click(page.element, '[data-walkthrough-next]')
        yield* appeared(page.element, '[data-walkthrough-title]', 'Filter the board')
        yield* appeared(page.element, '[data-walkthrough-count]', '2 of 4')
        const prev = card.querySelector<HTMLButtonElement>('[data-walkthrough-prev]')
        assert.isNotNull(prev, 'step 2 draws Back')
        prev?.focus()
        prev?.click()
        yield* appeared(page.element, '[data-walkthrough-title]', 'Pick a layout')
        yield* untilDrawn(page.element, () => page.model().walkthrough?.step === 0)
        assert.isNull(card.querySelector('[data-walkthrough-prev]'), 'step 1 draws no Back again')
        assert.strictEqual(document.activeElement, card.querySelector('[data-walkthrough-next]'), 'focus falls on Next, never the page body')
      }),
    testTimeout,
  )

  it.effect(
    'a step with a second text for a phone shows that one there and its main text on a computer',
    () =>
      Effect.gen(function* () {
        const original = window.innerWidth
        const resize = (width: number) => Object.defineProperty(window, 'innerWidth', { value: width, configurable: true, writable: true })
        yield* Effect.addFinalizer(() => Effect.sync(() => resize(original)))
        const addSteps = [
          {
            target: '#wt-layout',
            title: 'Add an item',
            text: 'Press C to add one from anywhere on the board.',
            phoneText: 'Write a title first; a description can follow.',
          },
        ]
        resize(390)
        const phone = yield* bootWithProbe()
        start(phone, addSteps)
        yield* appeared(phone.element, '[data-walkthrough-card]')
        yield* appeared(phone.element, '[data-walkthrough-title]', 'Add an item')
        assert.strictEqual(phone.element.querySelector('[data-walkthrough-text]')?.textContent, 'Write a title first; a description can follow.')
        resize(1024)
        const computer = yield* bootWithProbe()
        start(computer, addSteps)
        yield* appeared(computer.element, '[data-walkthrough-card]')
        yield* appeared(computer.element, '[data-walkthrough-title]', 'Add an item')
        assert.strictEqual(computer.element.querySelector('[data-walkthrough-text]')?.textContent, 'Press C to add one from anywhere on the board.')
      }),
    testTimeout,
  )

  it.effect(
    'the arrows answer only with the focus inside the card or on the body, while Esc closes from anywhere',
    () =>
      Effect.gen(function* () {
        const page = yield* bootWithProbe()
        const extra = page.element.querySelector<HTMLElement>('#wt-extra')
        const target = page.element.querySelector<HTMLElement>('#wt-layout')
        extra?.focus()
        start(page)
        yield* appeared(page.element, '[data-walkthrough-card]')
        yield* appeared(page.element, '[data-walkthrough-title]', 'Pick a layout')
        const card = page.element.querySelector<HTMLElement>('[data-walkthrough-card]')
        if (card === null) return
        yield* untilDrawn(page.element, () => document.activeElement === card)

        target?.focus()
        fireKey(target ?? document, 'ArrowRight')
        yield* nextFrame()
        assert.strictEqual(page.model().walkthrough?.step, 0, 'a control outside the card keeps the right arrow')

        target?.blur()
        fireKey(document.body, 'ArrowRight')
        yield* untilDrawn(page.element, () => page.model().walkthrough?.step === 1)

        card.focus()
        fireKey(card, 'ArrowLeft')
        yield* untilDrawn(page.element, () => page.model().walkthrough?.step === 0)

        target?.focus()
        fireKey(target ?? document, 'Escape')
        yield* untilDrawn(page.element, () => page.model().walkthrough === null)
      }),
    testTimeout,
  )

  it.effect(
    'closing returns the focus to where it was only when it is in the card, on the body or gone',
    () =>
      Effect.gen(function* () {
        const page = yield* bootWithProbe()
        const extra = page.element.querySelector<HTMLElement>('#wt-extra')
        extra?.focus()
        start(page)
        yield* appeared(page.element, '[data-walkthrough-card]')
        yield* appeared(page.element, '[data-walkthrough-title]', 'Pick a layout')
        const card = page.element.querySelector<HTMLElement>('[data-walkthrough-card]')
        if (card === null) return
        yield* untilDrawn(page.element, () => document.activeElement === card)

        const field = page.element.querySelector<HTMLElement>('#wt-field')
        field?.focus()
        fireKey(field ?? document, 'Escape')
        yield* untilDrawn(page.element, () => page.model().walkthrough === null)
        yield* untilDrawn(page.element, () => page.element.querySelector('[data-walkthrough-card]') === null)
        assert.strictEqual(document.activeElement, field, 'the field keeps the cursor when the card closes')

        extra?.focus()
        start(page)
        yield* appeared(page.element, '[data-walkthrough-card]')
        yield* untilDrawn(page.element, () => document.activeElement?.hasAttribute('data-walkthrough-card') === true)
        fireKey(document.activeElement ?? document, 'Escape')
        yield* untilDrawn(page.element, () => page.model().walkthrough === null)
        yield* untilDrawn(page.element, () => document.activeElement === extra)
      }),
    testTimeout,
  )

  it.effect(
    'a missing or hidden control is skipped both ways',
    () =>
      Effect.gen(function* () {
        const page = yield* bootWithProbe({ missing: ['backlog-search'], hidden: ['backlog-display-toggle'] })
        start(page)
        yield* appeared(page.element, '[data-walkthrough-title]', 'Pick a layout')
        yield* appeared(page.element, '[data-walkthrough-count]', '1 of 2')
        yield* click(page.element, '[data-walkthrough-next]')
        yield* appeared(page.element, '[data-walkthrough-title]', 'Add an item')
        yield* appeared(page.element, '[data-walkthrough-count]', '2 of 2')
        yield* click(page.element, '[data-walkthrough-prev]')
        yield* appeared(page.element, '[data-walkthrough-title]', 'Pick a layout')
        yield* appeared(page.element, '[data-walkthrough-count]', '1 of 2')
      }),
    testTimeout,
  )

  it.effect(
    'with no step’s control left, nothing opens and a toast says so',
    () =>
      Effect.gen(function* () {
        const empty = yield* bootWithProbe({ missing: ['wt-layout', 'backlog-search', 'backlog-display-toggle', 'backlog-new'] })
        start(empty)
        yield* until(empty.element, () => {
          const card = empty.element.querySelector<HTMLElement>('[data-walkthrough-card]')
          return empty.model().walkthrough === null && empty.model().toast !== null && (card === null || card.style.display === 'none')
        })
        const card = empty.element.querySelector<HTMLElement>('[data-walkthrough-card]')
        assert.isTrue(card === null || card.style.display === 'none', 'no card is shown')
        assert.match(empty.model().toast?.message ?? '', /Nothing to show here right now/u)
      }),
    testTimeout,
  )

  it.effect(
    'with two boards open, the ring is on the focused one’s control',
    () =>
      Effect.gen(function* () {
        const page = yield* bootWithProbe()
        const first = page.model().panels.layout
        const firstPanel = Object.values(first.panels).find(panel => panel.kind === 'test.board')
        assert.isDefined(firstPanel)
        if (firstPanel === undefined) return
        const firstGroup = Object.values(first.groups).find(group => group.panels.includes(firstPanel.id))
        assert.isDefined(firstGroup)
        if (firstGroup === undefined) return
        page.root.send(
          ShellMessage.GotPanelsMessage({
            message: LayoutMessage.OpenedPanel({ kind: 'test.board', params: {}, to: { _tag: 'Edge', group: firstGroup.id, edge: 'right' } }),
          }),
        )
        yield* untilDrawn(page.element, () => Object.values(page.model().panels.layout.panels).filter(panel => panel.kind === 'test.board').length === 2)
        const boards = Object.values(page.model().panels.layout.panels).filter(panel => panel.kind === 'test.board')
        const secondPanel = boards.find(panel => panel.id !== firstPanel.id)
        assert.isDefined(secondPanel)
        if (secondPanel === undefined) return
        yield* appeared(page.element, `[data-wb-body="${secondPanel.id}"] #wt-layout`)
        const firstRoot = page.element.querySelector(`[data-wb-body="${firstPanel.id}"]`)
        const secondRoot = page.element.querySelector(`[data-wb-body="${secondPanel.id}"]`)
        assert.isNotNull(firstRoot)
        assert.isNotNull(secondRoot)
        if (firstRoot === null || secondRoot === null) return
        stubTargets(firstRoot, { 'wt-layout': 20 })
        stubTargets(secondRoot, { 'wt-layout': 600 })
        page.root.send(ShellMessage.GotPanelsMessage({ message: LayoutMessage.FocusedGroup({ group: firstGroup.id }) }))
        start(page)
        yield* appeared(page.element, '[data-walkthrough-ring]')
        const ring = page.element.querySelector<HTMLElement>('[data-walkthrough-ring]')
        assert.isNotNull(ring)
        if (ring === null) return
        yield* until(page.element, () => ring.getAttribute('data-walkthrough-panel') === firstPanel.id)
        assert.strictEqual(ring.getAttribute('data-walkthrough-panel'), firstPanel.id)
        assert.strictEqual(ring.style.left, '17px', 'the ring wraps the focused board’s control')

        // Focus the other board: the walkthrough stays with the board it was started on.
        const secondGroup = Object.values(page.model().panels.layout.groups).find(group => group.panels.includes(secondPanel.id))
        assert.isDefined(secondGroup)
        if (secondGroup === undefined) return
        page.root.send(ShellMessage.GotPanelsMessage({ message: LayoutMessage.FocusedGroup({ group: secondGroup.id }) }))
        yield* nextFrame()
        assert.strictEqual(ring.getAttribute('data-walkthrough-panel'), firstPanel.id)
        assert.strictEqual(ring.style.left, '17px')
        assert.isNotNull(page.element.querySelector('[data-walkthrough-card]'))

        // Closing that board closes the walkthrough.
        page.root.send(ShellMessage.GotPanelsMessage({ message: LayoutMessage.ClosedTab({ panel: firstPanel.id }) }))
        yield* until(page.element, () => {
          const card = page.element.querySelector<HTMLElement>('[data-walkthrough-card]')
          return page.model().walkthrough === null && (card === null || card.style.display === 'none')
        })
        const card = page.element.querySelector<HTMLElement>('[data-walkthrough-card]')
        assert.isTrue(card === null || card.style.display === 'none', 'the walkthrough closes with its board')
      }),
    testTimeout,
  )

  it.effect(
    'starting the walkthrough on a second board while it is open on a first one moves its mount and observer there',
    () =>
      Effect.gen(function* () {
        const page = yield* bootWithProbe()
        const first = page.model().panels.layout
        const firstPanel = Object.values(first.panels).find(panel => panel.kind === 'test.board')
        assert.isDefined(firstPanel)
        if (firstPanel === undefined) return
        const firstGroup = Object.values(first.groups).find(group => group.panels.includes(firstPanel.id))
        assert.isDefined(firstGroup)
        if (firstGroup === undefined) return
        page.root.send(
          ShellMessage.GotPanelsMessage({
            message: LayoutMessage.OpenedPanel({ kind: 'test.board', params: {}, to: { _tag: 'Edge', group: firstGroup.id, edge: 'right' } }),
          }),
        )
        yield* untilDrawn(page.element, () => Object.values(page.model().panels.layout.panels).filter(panel => panel.kind === 'test.board').length === 2)
        const boards = Object.values(page.model().panels.layout.panels).filter(panel => panel.kind === 'test.board')
        const secondPanel = boards.find(panel => panel.id !== firstPanel.id)
        assert.isDefined(secondPanel)
        if (secondPanel === undefined) return
        yield* appeared(page.element, `[data-wb-body="${secondPanel.id}"] #wt-layout`)
        const firstRoot = page.element.querySelector(`[data-wb-body="${firstPanel.id}"]`)
        const secondRoot = page.element.querySelector(`[data-wb-body="${secondPanel.id}"]`)
        assert.isNotNull(firstRoot)
        assert.isNotNull(secondRoot)
        if (firstRoot === null || secondRoot === null) return
        stubTargets(firstRoot, { 'wt-layout': 20 })
        stubTargets(secondRoot, { 'wt-layout': 600 })
        page.root.send(ShellMessage.GotPanelsMessage({ message: LayoutMessage.FocusedGroup({ group: firstGroup.id }) }))
        start(page)
        yield* appeared(page.element, '[data-walkthrough-ring]')
        const ring = page.element.querySelector<HTMLElement>('[data-walkthrough-ring]')
        assert.isNotNull(ring)
        if (ring === null) return
        yield* untilDrawn(page.element, () => ring.getAttribute('data-walkthrough-panel') === firstPanel.id)
        assert.strictEqual(ring.style.left, '17px')

        page.root.send(ShellMessage.WalkthroughStarted({ id: 'test.board', title: 'Show me around', panel: 'test.board', panelId: secondPanel.id, steps }))
        yield* untilDrawn(page.element, () => {
          const current = page.element.querySelector<HTMLElement>('[data-walkthrough-ring]')
          return current !== null && current !== ring && current.getAttribute('data-walkthrough-panel') === secondPanel.id
        })
        const moved = page.element.querySelector<HTMLElement>('[data-walkthrough-ring]')
        assert.isNotNull(moved)
        if (moved === null) return
        assert.notStrictEqual(moved, ring, 'the second board gets its own mount')
        assert.strictEqual(moved.style.left, '597px')
        const secondTarget = secondRoot.querySelector('#wt-layout')
        secondTarget?.setAttribute('hidden', '')
        yield* untilDrawn(page.element, () => page.model().walkthrough?.step === 1)
      }),
    testTimeout,
  )

  it.effect(
    'after a step is shown, a scroll event or a class change in the panel moves nothing into view again',
    () =>
      Effect.gen(function* () {
        const page = yield* bootWithProbe()
        const scrolled: Array<string> = []
        const original = HTMLElement.prototype.scrollIntoView
        HTMLElement.prototype.scrollIntoView = function (this: HTMLElement) {
          scrolled.push(this.id || this.tagName)
        }
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            HTMLElement.prototype.scrollIntoView = original
          }),
        )
        start(page)
        yield* appeared(page.element, '[data-walkthrough-title]', 'Pick a layout')
        assert.deepStrictEqual(scrolled, ['wt-layout'], 'the first step scrolls its control into view once')
        page.element.ownerDocument.defaultView?.dispatchEvent(new Event('scroll'))
        assert.deepStrictEqual(scrolled, ['wt-layout'], 'a scroll moves the ring only')
        const root = page.element.querySelector('[data-wb-body]')
        root?.setAttribute('class', 'changed-in-the-panel')
        yield* nextFrame()
        assert.deepStrictEqual(scrolled, ['wt-layout'], 'a class change in the panel moves the ring only')
        yield* click(page.element, '[data-walkthrough-next]')
        yield* appeared(page.element, '[data-walkthrough-title]', 'Filter the board')
        assert.deepStrictEqual(scrolled, ['wt-layout', 'backlog-search'], 'the next step scrolls its own control into view once')
        page.element.ownerDocument.defaultView?.dispatchEvent(new Event('scroll'))
        assert.deepStrictEqual(scrolled, ['wt-layout', 'backlog-search'])
      }),
    testTimeout,
  )

  it.effect(
    'closing is final until started again: a reload, another board and a later visit keep it closed',
    () =>
      Effect.gen(function* () {
        const page = yield* bootWithProbe()
        start(page)
        yield* appeared(page.element, '[data-walkthrough-card]')
        yield* click(page.element, '[data-walkthrough-next]')
        yield* click(page.element, '[data-walkthrough-next]')
        yield* click(page.element, '[data-walkthrough-next]')
        yield* click(page.element, '[data-walkthrough-next]')
        yield* untilDrawn(page.element, () => page.model().walkthrough === null)

        // Reload: the fresh model starts with nothing open.
        assert.isNull(bootModel().walkthrough)
        // Another board opened on the same page.
        page.root.send(ShellMessage.GotPanelsMessage({ message: LayoutMessage.OpenedPanel({ kind: 'test.board', params: {} }) }))
        yield* untilDrawn(page.element, () => Object.values(page.model().panels.layout.panels).filter(panel => panel.kind === 'test.board').length >= 1)
        assert.isNull(page.model().walkthrough)
        assert.isNull(page.element.querySelector('[data-walkthrough-card]'))
        // Started again from the menu or the palette: it comes back.
        start(page)
        yield* appeared(page.element, '[data-walkthrough-card]')
      }),
    testTimeout,
  )

  it.effect(
    'a late echo of an older step does not move the card: the next key counts from the step the card shows',
    () =>
      Effect.gen(function* () {
        const page = yield* bootWithProbe()
        start(page)
        yield* appeared(page.element, '[data-walkthrough-card]')
        yield* appeared(page.element, '[data-walkthrough-title]', 'Pick a layout')
        const card = page.element.querySelector<HTMLElement>('[data-walkthrough-card]')
        if (card === null) return
        yield* click(page.element, '[data-walkthrough-next]')
        yield* appeared(page.element, '[data-walkthrough-title]', 'Filter the board')
        yield* click(page.element, '[data-walkthrough-next]')
        yield* appeared(page.element, '[data-walkthrough-title]', 'Open display options')
        yield* untilDrawn(page.element, () => page.model().walkthrough?.step === 2)

        // The shell's copy of an older step comes back after the card has moved on: the card keeps its own step.
        page.root.send(ShellMessage.WalkthroughStepped({ step: 1 }))
        yield* untilDrawn(page.element, () => page.model().walkthrough?.step === 1)
        yield* nextFrame()
        yield* nextFrame()
        assert.strictEqual(card.querySelector('[data-walkthrough-count]')?.textContent, '3 of 4', 'the card still shows its own step')
        assert.strictEqual(card.querySelector('[data-walkthrough-title]')?.textContent, 'Open display options')

        yield* click(page.element, '[data-walkthrough-next]')
        yield* appeared(page.element, '[data-walkthrough-title]', 'Add an item')
        assert.strictEqual(card.querySelector('[data-walkthrough-count]')?.textContent, '4 of 4')
        yield* untilDrawn(page.element, () => page.model().walkthrough?.step === 3)
      }),
    testTimeout,
  )

  it.effect(
    'starting the walkthrough again while it is open mounts one new card at step 1, focused, and Esc closes it',
    () =>
      Effect.gen(function* () {
        const page = yield* bootWithProbe()
        start(page)
        yield* appeared(page.element, '[data-walkthrough-card]')
        yield* appeared(page.element, '[data-walkthrough-title]', 'Pick a layout')
        yield* click(page.element, '[data-walkthrough-next]')
        yield* click(page.element, '[data-walkthrough-next]')
        yield* appeared(page.element, '[data-walkthrough-count]', '3 of 4')

        start(page)
        yield* appeared(page.element, '[data-walkthrough-title]', 'Pick a layout')
        yield* until(page.element, () => page.element.querySelectorAll('[data-walkthrough-card]').length === 1)
        const card = page.element.querySelector<HTMLElement>('[data-walkthrough-card]')
        assert.strictEqual(card?.querySelector('[data-walkthrough-count]')?.textContent, '1 of 4')
        yield* untilDrawn(page.element, () => document.activeElement?.hasAttribute('data-walkthrough-card') === true)
        assert.strictEqual(document.activeElement, card, 'the focus is in the one card')

        fireKey(document, 'Escape')
        yield* untilDrawn(page.element, () => page.model().walkthrough === null)
        assert.isNull(page.element.querySelector('[data-walkthrough-card]'))
      }),
    testTimeout,
  )

  it.effect(
    'with the walkthrough undeclared the page works as before and no card opens',
    () =>
      Effect.gen(function* () {
        const custom = shellRegistry()
        custom.registerKind({ id: 'test.board', title: 'Board', plugin: 'test', multiple: true, body: () => Promise.resolve(probeBody()) })
        const page = yield* bootShell({ registry: custom })
        page.root.send(ShellMessage.GotPanelsMessage({ message: LayoutMessage.OpenedPanel({ kind: 'test.board', params: {} }) }))
        yield* appeared(page.element, '#wt-layout')
        assert.isNull(page.model().walkthrough)
        assert.isNull(page.element.querySelector('[data-walkthrough-card]'))
        // The palette still opens and lists commands.
        page.root.send(ShellMessage.OpenedPalette({ from: '' }))
        yield* untilDrawn(page.element, () => page.model().palette.open)
        assert.isNull(page.model().walkthrough)
      }),
    testTimeout,
  )
})
