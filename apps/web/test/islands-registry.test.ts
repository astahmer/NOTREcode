// @vitest-environment happy-dom
import { Command, Component, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { assert, describe, it } from '@effect/vitest'
import { LayoutMessage } from '@notrecode/docklayout'
import { Effect, Layer, Queue, Schema } from 'effect'
import { IslandEvents, IslandParams, mountIsland } from '../src/web/effect-ui/island.ts'
import type { IslandEntry } from '../src/web/effect-ui/islands.ts'
import { islands } from '../src/web/effect-ui/islands.ts'
import { islandActions, panelOpenAction } from '../src/web/shell-actions.ts'
import { pageRegistry } from '../src/web/shell/page-registry.ts'
import { IslandHostMessage } from '../src/web/shell/chrome-parts.ts'
import { islandChild } from '../src/web/shell/children.ts'
import { ShellMessage } from '../src/web/shell/shell-model.ts'
import { ThreadPanelPart } from '@notrecode/threads/web/thread-panel-part'
import { bootModel, shellUpdate } from './fixtures/shell-root.ts'

/**
 * The registry every web view lands in (plans/work/ui-parity.md W0): one entry gives a palette row, a panel kind and a host
 * that mounts the view with its own params. The entries here are the example the plan asks for: a real Effect UI
 * component reading `IslandParams`, mounted twice, so two panels never share one.
 */
const FakeMessage = UiSchema.TaggedEnum({ Loaded: { threadId: Schema.String } })

/** Reads the panel's params as a component does: a Mount's props are fixed, the panel's params are a service. */
class ReadParams extends Command.Service<ReadParams>()('island-test/ReadParams', { args: {}, success: FakeMessage, mode: 'switch' }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const params = yield* IslandParams

      return () => Effect.succeed(FakeMessage.Loaded({ threadId: params['threadId'] ?? '' }))
    }),
  )
}

const FakeIsland = Html.component({ name: 'FakeIsland', model: Schema.Struct({ threadId: Schema.String }), message: FakeMessage, events: IslandEvents })
  .make({
    init: $ => $.set({ threadId: '' }).run(ReadParams.make()),
    // The view got its params: it says so with the one event an island has, which is also the test's ready signal.
    update: { Loaded: ($, { threadId }) => $.set({ threadId }).emit(IslandEvents.OpenPanel({ kind: 'fake-panel', params: { threadId } })) },
    view: (h, model) => h.div.attr('id', 'fake-thread').children(model.threadId),
  })
  .pipe(Component.provide([ReadParams.layer]))

const entry = (id: string, label: string, place: IslandEntry['place'], onLoad: () => void = () => undefined): IslandEntry => ({
  id,
  label,
  icon: '',
  place,
  load: () => {
    onLoad()
    return Promise.resolve({ component: FakeIsland, events: IslandEvents })
  },
})

const everything = {
  query: '',
  threadId: 't1',
  followedThreadId: 't1',
  runId: '',
  busy: false,
  runFailed: false,
  pendingApproval: null,
  composerOpen: false,
  canSend: false,
  canAttach: false,
  enabledPlugins: [],
  pluginsLoaded: false,
}

/** The shell with one thread tab focused on `threadId`. */
const withThread = (threadId: string) => {
  const shell = bootModel()
  const panel = ThreadPanelPart.init().model
  return { ...shell, currentPanel: 'p1', threads: { p1: { ...panel, threadView: { ...panel.threadView, threadId } } } }
}

describe('islands registry', () => {
  it('gives each island one palette row, whose panel row opens that kind', () => {
    const [panelRow] = islandActions([entry('fake-panel', 'Fake panel', 'panel')])
    assert.isDefined(panelRow)
    if (panelRow === undefined) return
    assert.deepStrictEqual(
      panelRow.palette(everything).map(row => row.label),
      ['Open Fake panel'],
    )
    assert.deepStrictEqual(panelRow.run({ m: ShellMessage, model: withThread('t1'), correlationId: '', input: {} }), [
      ShellMessage.GotPanelsMessage({ message: LayoutMessage.OpenedPanel({ kind: 'fake-panel', params: {} }) }),
    ])
  })

  it('opens a Settings section island on its own tab', () => {
    const [settingsRow] = islandActions([entry('fake-settings', 'Fake settings', 'settings')])
    assert.isDefined(settingsRow)
    if (settingsRow === undefined) return
    assert.deepStrictEqual(
      settingsRow.palette(everything).map(row => row.label),
      ['Settings: Fake settings'],
    )
    assert.deepStrictEqual(settingsRow.run({ m: ShellMessage, model: withThread('t1'), correlationId: '', input: {} }), [
      ShellMessage.OpenedSettings(),
      ShellMessage.GotSettingsSectionsMessage({ message: { _tag: 'Opened', value: 'island:fake-settings', push: false } }),
    ])
  })

  it('lists only views the core answers: a plugin’s view is its plugin’s own panel kind or Settings section', () => {
    assert.deepStrictEqual(
      islands.map(each => each.id),
      [],
    )
  })

  it('opens a plugin’s per-thread panel kind on the focused thread, as a built-in island did', () => {
    // Approval mode is tools-core's panel now (audit finding 3): the generic opener reads its `params` and fills the
    // focused thread, so two threads' panels never share one mode control.
    const remove = pageRegistry.registerKind({ id: 'approval-mode', title: 'Approval mode', plugin: 'tools-core', multiple: true, params: ['threadId'] })
    try {
      assert.deepStrictEqual(
        panelOpenAction.palette(everything).flatMap(row => (row.key === 'approval-mode' ? [row.label] : [])),
        ['Open Approval mode'],
      )
      assert.deepStrictEqual(panelOpenAction.run({ m: ShellMessage, model: withThread('t1'), correlationId: '', input: { kind: 'approval-mode' } }), [
        ShellMessage.GotPanelsMessage({ message: LayoutMessage.OpenedPanel({ kind: 'approval-mode', params: { threadId: 't1' } }) }),
      ])
    } finally {
      remove()
    }
  })

  // r54 (VS Code's Open to the Side, JetBrains' Move to): a place picked from a card's chevron moves the panel there.
  it('opens a kind in the place `to` names, moving an open instance there', () => {
    const remove = pageRegistry.registerKind({ id: 'graph-r54', title: 'VCS graph', plugin: 'workspace', multiple: true, params: ['threadId'] })
    try {
      assert.deepStrictEqual(panelOpenAction.run({ m: ShellMessage, model: withThread('t1'), correlationId: '', input: { kind: 'graph-r54', to: 'left' } }), [
        ShellMessage.GotPanelsMessage({
          message: LayoutMessage.OpenedPanel({ kind: 'graph-r54', params: { threadId: 't1' }, to: { _tag: 'Dock', side: 'left', index: 0 }, move: true }),
        }),
      ])
    } finally {
      remove()
    }
  })

  it('loads an island’s component on its first draw, not when the shell names it', () => {
    let loads = 0
    const fake = entry('fake-panel', 'Fake panel', 'panel', () => loads++)
    const first = islandChild(fake, { threadId: 't1' }, 'p1')
    assert.strictEqual(loads, 0, 'naming the child loads nothing')
    assert.strictEqual(islandChild(fake, { threadId: 't1' }, 'p1'), first, 'one child per entry, params and panel, kept between draws')
    assert.notStrictEqual(islandChild(fake, { threadId: 't2' }, 'p1'), first, 'another thread is another child')
    // Each panel reads its own `IslandInstance`, so its `PanelUrl` state is its own (rule 7).
    assert.notStrictEqual(islandChild(fake, { threadId: 't1' }, 'p2'), first, 'another panel is another child')
  })

  it.effect('mounts two panels of one view into their own elements, each reading its own params', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const first = document.createElement('div')
        const second = document.createElement('div')
        document.body.append(first, second)
        const module = { component: FakeIsland, events: IslandEvents }
        // Each view reports its own params once they arrived: that event is the signal the two mounts settled, no timer.
        const loaded = yield* Queue.unbounded<IslandEvents>()
        const onEvent = (event: IslandEvents) => Queue.offerUnsafe(loaded, event)
        yield* Effect.all([
          mountIsland({
            component: module.component,
            events: module.events,
            props: {},
            element: first,
            layer: Layer.succeed(IslandParams, { threadId: 't1' }),
            onEvent,
          }),
          mountIsland({
            component: module.component,
            events: module.events,
            props: {},
            element: second,
            layer: Layer.succeed(IslandParams, { threadId: 't2' }),
            onEvent,
          }),
        ])
        yield* Queue.take(loaded)
        yield* Queue.take(loaded)
        yield* Effect.yieldNow
        assert.strictEqual(first.querySelector('#fake-thread')?.textContent, 't1')
        assert.strictEqual(second.querySelector('#fake-thread')?.textContent, 't2')
        first.remove()
        second.remove()
      }),
    ),
  )
})

describe('islands in the shell', () => {
  it('turns an island’s OpenPanel event into the layout’s open', () => {
    // `OpenedIslandPanel` opens the kind in the layout; the browser test drives it from a mounted island.
    const next = shellUpdate().update(
      bootModel(),
      ShellMessage.GotIslandHostMessage({ message: IslandHostMessage.OpenPanel({ kind: 'thread', params: { threadId: 't2' } }) }),
    )
    assert.deepStrictEqual(
      next.commands.map(command => (command._tag === 'Interrupt' ? command.name : { name: command.name, args: command.args })),
      [{ name: 'OpenedIslandPanel', args: { kind: 'thread', params: { threadId: 't2' }, background: false } }],
    )
  })
})
