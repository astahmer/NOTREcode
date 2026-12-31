// @vitest-environment happy-dom
import { composerAnswers } from '@notrecode/web-plugin/composer-answers'
import { assert, describe, it } from '@effect/vitest'
import { approveCommand, interruptCommand, rejectCommand, rememberCommand } from '@notrecode/agent-loop/ui-metadata'
import { WebMcpBridge } from '@notrecode/webmcp/bridge'
import { pagePanels } from '@notrecode/web-plugin/page-panels'
import { Effect } from 'effect'
import { LayoutMessage } from '@notrecode/docklayout/ui/model'
import { type DockSide, type DropTarget, emptyLayout, Layouts } from '@notrecode/runtime-contracts/layout'
import { pageRegistry as registry } from '../src/web/shell/page-registry.ts'
import { PanelActions } from '../src/web/shell/panel-actions.ts'
import { PanelPlacesStore } from '../src/web/shell/panel-places.ts'
import { ShellMessage } from '../src/web/shell/shell-model.ts'
import { ShellRead } from '../src/web/shell/shell-read.ts'
import { loadShellActions } from '../src/web/views/palette.ts'
import { PaletteRows } from '../src/web/views/palette-rows.ts'
import { shellPageActions } from '../src/web/page-actions.ts'
import { type PaletteQuery, pageActions, shellActions } from '../src/web/shell-actions.ts'
import { ThreadPanelMessage, ThreadPanelPart } from '@notrecode/threads/web/thread-panel-part'
import { bootModel } from './fixtures/shell-root.ts'

const everything: PaletteQuery = {
  query: '',
  threadId: 't1',
  followedThreadId: 't1',
  runId: 'run-1',
  busy: true,
  runFailed: true,
  pendingApproval: { runId: 'run-1', approval: 'a1' },
  composerOpen: true,
  canSend: true,
  canAttach: true,
  enabledPlugins: [],
  pluginsLoaded: false,
}

/** The shell with one thread tab focused, its message box holding `draft`. */
const withThread = (draft: string) => {
  const shell = bootModel()
  const panel = ThreadPanelPart.init().model
  return { ...shell, currentPanel: 'p1', threads: { p1: { ...panel, threadView: { ...panel.threadView, threadId: 't1', draft } } } }
}

const tools = (model: () => ReturnType<typeof withThread>) => {
  const dispatched: Array<unknown> = []
  const page = { dispatch: (messages: ReadonlyArray<unknown>) => Effect.sync(() => void dispatched.push(...messages)), state: () => ({}) }
  const list = shellPageActions(ShellMessage, model).map(action => WebMcpBridge.pageTool({ action, page }))
  return { list, dispatched, byName: (name: string) => list.find(tool => tool.name === name) }
}

describe('shell actions: one list for the palette and WebMCP', () => {
  it('lists panel kinds registered after the palette loads, without loading their bodies, and removes them when unregistered', async () => {
    const actions = (await Effect.runPromise(loadShellActions))()
    const remove = registry.registerKind({
      id: 'test.tasks',
      title: 'Tasks',
      plugin: 'test',
      body: () => Promise.reject(new Error('Listing a panel must not load its body')),
    })
    try {
      const rows = PaletteRows.rows({ query: 'tasks', context: everything, actions })
      const row = rows.find(row => row.label === 'Open Tasks')
      assert.deepStrictEqual(row?.action, { _tag: 'Page', name: 'panel.open', input: { kind: 'test.tasks' } })
      const opener = actions.find(action => action.name === 'panel.open')
      assert.deepStrictEqual(opener?.run({ m: ShellMessage, model: withThread(''), input: { kind: 'test.tasks' }, correlationId: '' }), [
        ShellMessage.GotPanelsMessage({ message: { _tag: 'OpenedPanel', kind: 'test.tasks', params: {} } }),
      ])
      remove()
      assert.notInclude(
        PaletteRows.rows({ query: 'tasks', context: everything, actions }).map(row => row.label),
        'Open Tasks',
      )
      const refused = opener?.run({ m: ShellMessage, model: withThread(''), input: { kind: 'test.tasks' }, correlationId: '' })
      assert.isString(refused)
    } finally {
      remove()
    }
  })

  it('lists each declared panel action as a row of its view, which runs the action’s page command as its button does', async () => {
    const actions = (await Effect.runPromise(loadShellActions))()
    const remove = registry.registerKind({
      id: 'test.tasks',
      title: 'Tasks',
      plugin: 'test',
      actions: [
        { id: 'new', title: 'New task', command: 'page.palette.tool', input: { operation: 'tasks.add' }, primary: true },
        { id: 'archive', title: 'Show archived', command: 'page.panel.open', input: { kind: 'test.tasks' } },
      ],
    })
    try {
      // Rows for a query only, so a view's actions never crowd the resting list.
      assert.notInclude(
        PaletteRows.rows({ query: '', context: everything, actions }).map(row => row.label),
        'Tasks: New task',
      )
      const rows = PaletteRows.rows({ query: 'tasks', context: everything, actions })
      assert.deepStrictEqual(
        rows.filter(row => row.label.startsWith('Tasks: ')).map(row => [row.label, row.action]),
        [
          ['Tasks: New task', { _tag: 'Page', name: 'panel.action', input: { kind: 'test.tasks', action: 'new' } }],
          ['Tasks: Show archived', { _tag: 'Page', name: 'panel.action', input: { kind: 'test.tasks', action: 'archive' } }],
        ],
      )
      const runner = actions.find(action => action.name === 'panel.action')
      assert.deepStrictEqual(runner?.run({ m: ShellMessage, model: withThread(''), input: { kind: 'test.tasks', action: 'new' }, correlationId: '' }), [
        ShellMessage.PressedCommand({ command: { id: 'page.palette.tool', input: { operation: 'tasks.add' } } }),
      ])
      assert.isString(runner?.run({ m: ShellMessage, model: withThread(''), input: { kind: 'test.tasks', action: 'gone' }, correlationId: '' }))
    } finally {
      remove()
    }
  })

  it('an action opening a view no plugin registers is dimmed in the frame with the way to turn it on, and not offered in the palette', async () => {
    const actions = (await Effect.runPromise(loadShellActions))()
    const removeUsage = registry.registerKind({
      id: 'test.usage',
      title: 'Spend',
      plugin: 'test',
      actions: [{ id: 'traces', title: 'Show spans', command: 'page.panel.open', input: { kind: 'test.spans' }, primary: true }],
    })
    const layout = Layouts.openPanel(emptyLayout, { kind: 'test.usage', params: {} })
    const panel = Object.values(layout.panels)[0]
    if (panel === undefined) throw new Error('the layout opened the panel')
    const frame = () => PanelActions.of({ registry, panel, threadId: '', run: command => command })
    const rowLabels = () => PaletteRows.rows({ query: 'spend', context: everything, actions }).map(row => row.label)
    try {
      assert.strictEqual(frame()[0]?.disabled, 'Show spans: enable the plugin that adds it in Settings › Plugins')
      assert.notInclude(rowLabels(), 'Spend: Show spans')
      const removeSpans = registry.registerKind({ id: 'test.spans', title: 'Spans', plugin: 'test' })
      try {
        assert.isUndefined(frame()[0]?.disabled)
        assert.include(rowLabels(), 'Spend: Show spans')
      } finally {
        removeSpans()
      }
    } finally {
      removeUsage()
    }
  })

  it('an action input naming {panel} acts on the panel it is drawn for, or the focused one of its kind from the palette; any other input passes as written', async () => {
    const actions = (await Effect.runPromise(loadShellActions))()
    const remove = registry.registerKind({
      id: 'test.store',
      title: 'Store',
      plugin: 'test',
      actions: [
        { id: 'own', title: 'Rescan', command: 'page.palette.tool', input: { operation: 'store.scan', panel: '{panel}' }, primary: true },
        { id: 'plain', title: 'Show all', command: 'page.palette.tool', input: { operation: 'store.list' } },
      ],
    })
    const first = Layouts.openPanel(emptyLayout, { kind: 'test.store', params: {} })
    const layout = Layouts.openPanel(first, { kind: 'test.store', params: {} })
    const [left, right] = Object.values(layout.panels)
    if (left === undefined || right === undefined) throw new Error('the layout opened two Store panels')
    const runner = actions.find(action => action.name === 'panel.action')
    const run = (model: ReturnType<typeof bootModel>, action: string) =>
      runner?.run({ m: ShellMessage, model, input: { kind: 'test.store', action }, correlationId: '' })
    const shell = bootModel()
    try {
      const frame = (panel: typeof left) => PanelActions.of({ registry, panel, threadId: '', run: command => command }).map(action => action.message.input)
      assert.deepStrictEqual(frame(left), [{ operation: 'store.scan', panel: left.id }, { operation: 'store.list' }])
      assert.deepStrictEqual(frame(right), [{ operation: 'store.scan', panel: right.id }, { operation: 'store.list' }])

      const focused = ShellRead.focusedPanel(layout)?.id
      assert.include([left.id, right.id], focused)
      const withStores = { ...shell, panels: { ...shell.panels, layout } }
      assert.deepStrictEqual(run(withStores, 'own'), [
        ShellMessage.PressedCommand({ command: { id: 'page.palette.tool', input: { operation: 'store.scan', panel: focused ?? '' } } }),
      ])
      assert.deepStrictEqual(run(withStores, 'plain'), [
        ShellMessage.PressedCommand({ command: { id: 'page.palette.tool', input: { operation: 'store.list' } } }),
      ])
      assert.isString(run(shell, 'own'), 'no Store panel is open: the palette names how to open one')
      assert.deepStrictEqual(run(shell, 'plain'), [ShellMessage.PressedCommand({ command: { id: 'page.palette.tool', input: { operation: 'store.list' } } })])
    } finally {
      remove()
    }
  })

  it('offers a view that follows a thread while that thread is off screen (a phone showing its thread list), not once no thread was focused', async () => {
    const actions = (await Effect.runPromise(loadShellActions))()
    const remove = registry.registerKind({ id: 'test.follows', title: 'Follower', plugin: 'test', params: ['threadId'] })
    const labels = (context: Pick<PaletteQuery, 'threadId' | 'followedThreadId'>) =>
      PaletteRows.rows({ query: 'follower', context: { ...everything, ...context }, actions }).map(row => row.label)
    try {
      assert.include(labels({ threadId: '', followedThreadId: 't1' }), 'Open Follower')
      assert.notInclude(labels({ threadId: '', followedThreadId: '' }), 'Open Follower')
    } finally {
      remove()
    }
  })

  it('a kind that needs a param is never offered bare: no palette row, no launcher view, and a bare open names the param', async () => {
    const actions = (await Effect.runPromise(loadShellActions))()
    const remove = registry.registerKind({ id: 'test.plugin', title: 'Plugin', plugin: 'test', params: ['plugin'], needs: ['plugin'] })
    try {
      assert.notInclude(
        PaletteRows.rows({ query: 'plugin', context: everything, actions }).map(row => row.label),
        'Open Plugin',
      )
      const opener = actions.find(action => action.name === 'panel.open')
      const bare = opener?.run({ m: ShellMessage, model: withThread(''), input: { kind: 'test.plugin' }, correlationId: '' })
      assert.isString(bare)
      assert.match(String(bare), /params\.plugin/u)
      assert.deepStrictEqual(
        opener?.run({ m: ShellMessage, model: withThread(''), input: { kind: 'test.plugin', params: { plugin: 'usage' } }, correlationId: '' }),
        [ShellMessage.GotPanelsMessage({ message: { _tag: 'OpenedPanel', kind: 'test.plugin', params: { plugin: 'usage' } } })],
      )
      const views = await pagePanels.views()
      assert.isUndefined(
        views.find(view => view.kind === 'test.plugin'),
        'the launcher leaves a view needing a named value out',
      )
    } finally {
      remove()
    }
  })

  // Files is keyed by the path it shows (`instanceKey`), so VS Code's ⌘P — a Go to file open naming no path — would add a
  // second Files tab beside the one open. A keyless open of a keyed kind reuses the instance open for that thread, and
  // hands it the opener's params (its own kept: the panel keeps the file it shows); none open, it opens one.
  it('a keyless open of a kind keyed by one param reuses the instance open for that thread', async () => {
    const actions = (await Effect.runPromise(loadShellActions))()
    const remove = registry.registerKind({
      id: 'test.files',
      title: 'Files',
      plugin: 'test',
      multiple: true,
      params: ['threadId', 'path'],
      instanceKey: 'path',
    })
    try {
      const opener = actions.find(action => action.name === 'panel.open')
      const shell = withThread('')
      const layout = Layouts.openPanel(shell.panels.layout, { kind: 'test.files', params: { threadId: 't1', path: 'src/a.ts' } })
      const model = { ...shell, panels: { ...shell.panels, layout } }
      const goToFile = (from: ReturnType<typeof withThread>) =>
        opener?.run({ m: ShellMessage, model: from, input: { kind: 'test.files', params: { threadId: 't1' } }, correlationId: '' })
      const open = Object.values(layout.panels).find(panel => panel.kind === 'test.files')?.id
      assert.isDefined(open)
      // By id: two Files panels may show one file, and the one chosen here is the one to focus.
      assert.deepStrictEqual(goToFile(model), [
        ShellMessage.GotPanelsMessage({ message: { _tag: 'OpenedPanel', kind: 'test.files', panel: open, params: { threadId: 't1', path: 'src/a.ts' } } }),
      ])
      const dock = Layouts.openPanel(layout, { kind: 'test.files', params: { threadId: 't1' }, to: { _tag: 'Dock', side: 'right', index: 0 } })
      const explorer = Object.values(dock.panels).find(panel => panel.kind === 'test.files' && !panel.params['path'])
      assert.isDefined(explorer)
      assert.deepStrictEqual(goToFile({ ...model, panels: { ...model.panels, layout: dock } }), [
        ShellMessage.GotPanelsMessage({ message: { _tag: 'OpenedPanel', kind: 'test.files', panel: explorer.id, params: { threadId: 't1' } } }),
      ])
      assert.deepStrictEqual(goToFile(shell), [
        ShellMessage.GotPanelsMessage({ message: { _tag: 'OpenedPanel', kind: 'test.files', params: { threadId: 't1' } } }),
      ])
    } finally {
      remove()
    }
  })

  // Workstreams left on one thread by that thread's card, then opened from the palette (owner, 2026-12-23).
  it('a keyless open drops what only narrowed the open view, and keeps the rest', async () => {
    const actions = (await Effect.runPromise(loadShellActions))()
    const remove = registry.registerKind({
      id: 'test.work',
      title: 'Work',
      plugin: 'test',
      multiple: true,
      params: ['thread', 'item', 'project'],
      instanceKey: 'thread',
      narrowedBy: ['thread', 'item'],
    })
    try {
      const opener = actions.find(action => action.name === 'panel.open')
      const shell = withThread('')
      const layout = Layouts.openPanel(shell.panels.layout, { kind: 'test.work', params: { thread: 't9', item: 'i1', project: '/app' } })
      const open = Object.values(layout.panels).find(panel => panel.kind === 'test.work')?.id
      assert.isDefined(open)
      const model = { ...shell, panels: { ...shell.panels, layout } }
      assert.deepStrictEqual(opener?.run({ m: ShellMessage, model, input: { kind: 'test.work' }, correlationId: '' }), [
        ShellMessage.GotPanelsMessage({ message: { _tag: 'OpenedPanel', kind: 'test.work', panel: open, params: { project: '/app' } } }),
      ])
    } finally {
      remove()
    }
  })

  it('`besideSameKind` tells the layout which panel asks, and a picked place wins over it', async () => {
    const actions = (await Effect.runPromise(loadShellActions))()
    const remove = registry.registerKind({ id: 'test.pull', title: 'Pull', plugin: 'test', params: ['number'], instanceKey: 'number', opensIn: 'main' })
    try {
      const opener = actions.find(action => action.name === 'panel.open')
      const shell = withThread('')
      interface AskedFields {
        readonly to?: DockSide
        readonly besideSameKind?: boolean
      }
      interface OpenedFields {
        readonly to?: DropTarget
        readonly beside?: boolean
        readonly besideSameKind?: string
        readonly move?: boolean
      }
      const open = (layout: typeof shell.panels.layout, extra: AskedFields) =>
        opener?.run({
          m: ShellMessage,
          model: { ...shell, panels: { ...shell.panels, layout } },
          input: { kind: 'test.pull', params: { number: '2' }, ...extra },
          correlationId: '',
        })
      const opened = (extra: OpenedFields) => [
        ShellMessage.GotPanelsMessage({ message: { _tag: 'OpenedPanel', kind: 'test.pull', params: { number: '2' }, ...extra } }),
      ]
      const list = Layouts.openPanel(emptyLayout, { kind: 'test.list' })
      const asking = Layouts.activePanel(list)?.id ?? ''
      assert.deepStrictEqual(open(list, { besideSameKind: true }), opened({ beside: true, besideSameKind: asking }))
      const main = Layouts.mainGroups(list)[0] ?? ''
      assert.deepStrictEqual(open(list, {}), opened({ to: { _tag: 'Center', group: main } }), 'left out, it opens where the kind declares')
      const railed = Layouts.openPanel(list, { kind: 'test.pull', params: { number: '1' }, to: { _tag: 'Dock', side: 'right', index: 0 } })
      const focused = Layouts.activatePanel(railed, { panel: asking })
      assert.deepStrictEqual(open(focused, { besideSameKind: true }), opened({ beside: true, besideSameKind: asking }), 'one in a sidebar is not a place')
      const keyless = opener?.run({
        m: ShellMessage,
        model: { ...shell, panels: { ...shell.panels, layout: focused } },
        input: { kind: 'test.pull', besideSameKind: true },
        correlationId: '',
      })
      const shown = Object.values(focused.panels).find(panel => panel.kind === 'test.pull')?.id ?? ''
      assert.deepStrictEqual(
        keyless,
        [
          ShellMessage.GotPanelsMessage({
            message: { _tag: 'OpenedPanel', kind: 'test.pull', params: { number: '1' }, panel: shown, beside: true, besideSameKind: asking },
          }),
        ],
        'the one shown again also says who asks',
      )
      const picked = open(list, { besideSameKind: true, to: 'right' })
      assert.deepStrictEqual(picked, opened({ to: { _tag: 'Dock', side: 'right', index: 0 }, move: true }), 'a picked place wins')
    } finally {
      PanelPlacesStore.forget('test.pull')
      remove()
    }
  })

  it('`besideSameKind` tells the layout which panel asks, and a picked place wins over it', async () => {
    const actions = (await Effect.runPromise(loadShellActions))()
    const remove = registry.registerKind({ id: 'test.pull', title: 'Pull', plugin: 'test', params: ['number'], instanceKey: 'number', opensIn: 'main' })
    try {
      const opener = actions.find(action => action.name === 'panel.open')
      const shell = withThread('')
      interface AskedFields {
        readonly to?: DockSide
        readonly besideSameKind?: boolean
      }
      interface OpenedFields {
        readonly to?: DropTarget
        readonly beside?: boolean
        readonly besideSameKind?: string
        readonly move?: boolean
      }
      const open = (layout: typeof shell.panels.layout, extra: AskedFields) =>
        opener?.run({
          m: ShellMessage,
          model: { ...shell, panels: { ...shell.panels, layout } },
          input: { kind: 'test.pull', params: { number: '2' }, ...extra },
          correlationId: '',
        })
      const opened = (extra: OpenedFields) => [
        ShellMessage.GotPanelsMessage({ message: { _tag: 'OpenedPanel', kind: 'test.pull', params: { number: '2' }, ...extra } }),
      ]
      const list = Layouts.openPanel(emptyLayout, { kind: 'test.list' })
      const asking = Layouts.activePanel(list)?.id ?? ''
      assert.deepStrictEqual(open(list, { besideSameKind: true }), opened({ beside: true, besideSameKind: asking }))
      const main = Layouts.mainGroups(list)[0] ?? ''
      assert.deepStrictEqual(open(list, {}), opened({ to: { _tag: 'Center', group: main } }), 'left out, it opens where the kind declares')
      const railed = Layouts.openPanel(list, { kind: 'test.pull', params: { number: '1' }, to: { _tag: 'Dock', side: 'right', index: 0 } })
      const focused = Layouts.activatePanel(railed, { panel: asking })
      assert.deepStrictEqual(open(focused, { besideSameKind: true }), opened({ beside: true, besideSameKind: asking }), 'one in a sidebar is not a place')
      const keyless = opener?.run({
        m: ShellMessage,
        model: { ...shell, panels: { ...shell.panels, layout: focused } },
        input: { kind: 'test.pull', besideSameKind: true },
        correlationId: '',
      })
      const shown = Object.values(focused.panels).find(panel => panel.kind === 'test.pull')?.id ?? ''
      assert.deepStrictEqual(
        keyless,
        [
          ShellMessage.GotPanelsMessage({
            message: { _tag: 'OpenedPanel', kind: 'test.pull', params: { number: '1' }, panel: shown, beside: true, besideSameKind: asking },
          }),
        ],
        'the one shown again also says who asks',
      )
      const picked = open(list, { besideSameKind: true, to: 'right' })
      assert.deepStrictEqual(picked, opened({ to: { _tag: 'Dock', side: 'right', index: 0 }, move: true }), 'a picked place wins')
    } finally {
      PanelPlacesStore.forget('test.pull')
      remove()
    }
  })

  // The VCS graph's rail tab opens with no thread and follows the focused one. Its thread header icon and the Changes
  // card open it on the focused thread: they showed a second VCS graph beside the rail's (owner, 2026-12-13).
  it('an open on the focused thread shows the panel that follows focus instead of adding one beside it', async () => {
    const actions = (await Effect.runPromise(loadShellActions))()
    const remove = registry.registerKind({
      id: 'test.graph',
      title: 'Graph',
      plugin: 'test',
      multiple: true,
      rail: true,
      threadLauncher: true,
    })
    try {
      const opener = actions.find(action => action.name === 'panel.open')
      const shell = withThread('')
      const layout = Layouts.openPanel(shell.panels.layout, { kind: 'test.graph', params: {}, to: { _tag: 'Dock', side: 'left', index: 0 } })
      const rail = Object.values(layout.panels).find(panel => panel.kind === 'test.graph')?.id ?? ''
      const railed = { ...shell, panels: { ...shell.panels, layout } }
      const open = (model: ReturnType<typeof withThread>, params: Record<string, string>) =>
        opener?.run({ m: ShellMessage, model, input: { kind: 'test.graph', params }, correlationId: '' })
      assert.deepStrictEqual(
        open(railed, { threadId: 't1' }),
        [ShellMessage.GotPanelsMessage({ message: { _tag: 'OpenedPanel', kind: 'test.graph', params: {}, panel: rail } })],
        'the rail tab is shown and keeps following: it is not pinned to the thread',
      )
      assert.deepStrictEqual(
        open(railed, { threadId: 't1', revision: 'abc' }),
        [ShellMessage.GotPanelsMessage({ message: { _tag: 'OpenedPanel', kind: 'test.graph', params: { revision: 'abc' }, panel: rail } })],
        'it takes what else the opener names',
      )
      // The code viewer's VCS button names no thread: it goes back to the graph open, not to one more copy of it.
      assert.deepStrictEqual(
        open(railed, {}),
        [ShellMessage.GotPanelsMessage({ message: { _tag: 'OpenedPanel', kind: 'test.graph', params: {}, panel: rail } })],
        'an open naming no thread returns to the panel already open',
      )
      // The rail's Browser button names no thread either: one pinned to another thread would show that thread's page.
      const pinnedTo = (threadId: string) => {
        const pinned = Layouts.openPanel(shell.panels.layout, { kind: 'test.graph', params: { threadId }, to: { _tag: 'Dock', side: 'left', index: 0 } })
        const panel = Object.values(pinned.panels).find(each => each.kind === 'test.graph')?.id ?? ''
        return { panel, model: { ...shell, panels: { ...shell.panels, layout: pinned } } }
      }
      const own = pinnedTo('t1')
      assert.deepStrictEqual(
        open(own.model, {}),
        [ShellMessage.GotPanelsMessage({ message: { _tag: 'OpenedPanel', kind: 'test.graph', params: { threadId: 't1' }, panel: own.panel } })],
        'one pinned to the focused thread is shown again',
      )
      const asked = JSON.stringify(open(pinnedTo('t2').model, {}))
      assert.include(asked, '"kind":"test.graph","params":{}', 'beside one pinned to another thread, a new one follows the focused thread')
      assert.notInclude(asked, '"panel":')
      // The Changes card's places chevron: a pick reuses only a panel already there, so the rail tab stays in the rail.
      const pick = (to: 'main' | 'left') =>
        opener?.run({ m: ShellMessage, model: railed, input: { kind: 'test.graph', params: { threadId: 't1' }, to }, correlationId: '' })
      const main = Layouts.mainGroups(layout)[0] ?? ''
      assert.deepStrictEqual(
        pick('main'),
        [
          ShellMessage.GotPanelsMessage({
            message: { _tag: 'OpenedPanel', kind: 'test.graph', params: { threadId: 't1' }, to: { _tag: 'Center', group: main }, move: true },
          }),
        ],
        'Main area opens one there and leaves the rail tab where it is',
      )
      assert.deepStrictEqual(
        pick('left'),
        [ShellMessage.GotPanelsMessage({ message: { _tag: 'OpenedPanel', kind: 'test.graph', params: {}, panel: rail } })],
        'Left sidebar is where the rail tab sits: it is shown',
      )
      PanelPlacesStore.forget('test.graph')
      assert.deepStrictEqual(
        open(railed, { threadId: 't2' }),
        [
          ShellMessage.GotPanelsMessage({
            message: { _tag: 'OpenedPanel', kind: 'test.graph', params: { threadId: 't2' } },
          }),
        ],
        'another thread than the focused one gets its own, where the view declares: the rail tab of the kind never decides',
      )
      const pinned = Layouts.openPanel(layout, { kind: 'test.graph', params: { threadId: 't1' } })
      const pinnedId = Object.values(pinned.panels).find(panel => panel.kind === 'test.graph' && panel.params['threadId'] === 't1')?.id ?? ''
      assert.deepStrictEqual(
        open({ ...shell, panels: { ...shell.panels, layout: pinned } }, { threadId: 't1' }),
        [ShellMessage.GotPanelsMessage({ message: { _tag: 'OpenedPanel', kind: 'test.graph', params: { threadId: 't1' }, panel: pinnedId } })],
        'one pinned to the thread (a pick of Main area) wins, and a second click shows it instead of a third',
      )
    } finally {
      remove()
    }
  })

  // Run in terminal: the server picks the terminal, so the command sends it the open ones and keeps the code out of the
  // params, which the layout saves.
  it('a command that opens the panel an operation names calls it with the open ones, the one shown last first', async () => {
    const actions = await Effect.runPromise(loadShellActions)
    const removeKind = registry.registerKind({ id: 'test.shell', title: 'Shell', plugin: 'test', multiple: true })
    const removeCommand = registry.registerPageCommand({
      _tag: 'PageCommand',
      plugin: 'test',
      id: 'page.test.run',
      title: 'Run in shell',
      description: 'Run text in a shell.',
      input: { type: 'object', properties: { thread: { type: 'string' }, text: { type: 'string' }, folder: { type: 'string' } }, required: ['thread', 'text'] },
      authority: 'human',
      run: {
        _tag: 'OpenPanel',
        kind: 'test.shell',
        params: { thread: '{input.thread}' },
        from: {
          operation: 'test.shell.run',
          input: { thread: '{input.thread}', text: '{input.text}', folder: '{input.folder}', open: '{open.key}' },
          params: { key: 'key' },
        },
      },
    })
    try {
      const shell = withThread('')
      const opened = (layout: typeof emptyLayout, params: Record<string, string>) => Layouts.openPanel(layout, { kind: 'test.shell', params })
      const layout = opened(opened(opened(emptyLayout, { key: 'a', thread: 't1' }), { key: 'b', thread: 't1' }), { thread: 't1' })
      const idOf = (at: typeof emptyLayout, key: string) => Object.values(at.panels).find(panel => panel.params['key'] === key)?.id ?? ''
      const run = (model: Partial<typeof shell.panels>, input: Record<string, string>) =>
        actions()
          .find(action => action.name === 'test.run')
          ?.run({ m: ShellMessage, model: { ...shell, panels: { ...shell.panels, ...model } }, input, correlationId: '' })
      const sent = (commandInput: Record<string, string>, input: Record<string, string | ReadonlyArray<string>>, open?: string) => [
        ShellMessage.PaletteRan({
          action: {
            _tag: 'OpenAnswered',
            operation: 'test.shell.run',
            input,
            kind: 'test.shell',
            params: { thread: 't1' },
            answered: { key: 'key' },
            press: JSON.stringify(['test.run', commandInput]),
            fresh: {},
            ...(open === undefined ? {} : { open }),
          },
        }),
      ]

      assert.deepStrictEqual(
        run({ layout, recent: [idOf(layout, 'b'), idOf(layout, 'a')] }, { thread: 't1', text: 'ls' }),
        sent({ thread: 't1', text: 'ls' }, { thread: 't1', text: 'ls', open: ['b', 'a'] }, idOf(layout, 'b')),
      )
      assert.deepStrictEqual(
        run({ layout: emptyLayout, recent: [] }, { thread: 't1', text: 'ls', folder: 'app' }),
        sent({ thread: 't1', text: 'ls', folder: 'app' }, { thread: 't1', text: 'ls', folder: 'app', open: [] }),
      )
      // A code block sends `folder: ''`, the workspace root: an empty string is a value the operation receives, not a
      // missing field the template drops.
      assert.deepStrictEqual(
        run({ layout: emptyLayout, recent: [] }, { thread: 't1', text: 'ls', folder: '' }),
        sent({ thread: 't1', text: 'ls', folder: '' }, { thread: 't1', text: 'ls', folder: '', open: [] }),
      )

      // After a reload `recent` is empty: the shown tab (c) leads the hidden ones (a, b) still in tab order.
      const three = opened(opened(opened(emptyLayout, { key: 'a', thread: 't1' }), { key: 'b', thread: 't1' }), { key: 'c', thread: 't1' })
      assert.deepStrictEqual(
        run({ layout: three, recent: [] }, { thread: 't1', text: 'ls' }),
        sent({ thread: 't1', text: 'ls' }, { thread: 't1', text: 'ls', open: ['c', 'a', 'b'] }, idOf(three, 'c')),
        'recent first, then the active tab of its group, then the rest',
      )
      assert.deepStrictEqual(
        run({ layout: three, recent: [idOf(three, 'a')] }, { thread: 't1', text: 'ls' }),
        sent({ thread: 't1', text: 'ls' }, { thread: 't1', text: 'ls', open: ['a', 'c', 'b'] }, idOf(three, 'a')),
        'a recent panel leads, then the shown tab, then the rest',
      )
    } finally {
      removeCommand()
      removeKind()
    }
  })

  it('a command reading {new.<param>} gets a made id per param and press, and names the press by its command and own input', async () => {
    const actions = await Effect.runPromise(loadShellActions)
    const removeKind = registry.registerKind({ id: 'test.shell', title: 'Shell', plugin: 'test', multiple: true })
    const removeCommand = registry.registerPageCommand({
      _tag: 'PageCommand',
      plugin: 'test',
      id: 'page.test.runnew',
      title: 'Run in a new shell',
      description: 'Run text in a new shell.',
      input: { type: 'object', properties: { thread: { type: 'string' }, text: { type: 'string' } }, required: ['thread', 'text'] },
      authority: 'human',
      run: {
        _tag: 'OpenPanel',
        kind: 'test.shell',
        params: { thread: '{input.thread}' },
        from: {
          operation: 'test.shell.run',
          input: { thread: '{input.thread}', text: '{input.text}', key: '{new.key}' },
          params: { key: 'key' },
        },
      },
    })
    try {
      const shell = withThread('')
      const input = { thread: 't1', text: 'ls' }
      const actionOf = (messages: ReadonlyArray<ShellMessage> | string | undefined) => {
        if (messages === undefined || typeof messages === 'string') return undefined
        const message = messages[0]
        if (message?._tag !== 'PaletteRan') return undefined
        return message.action._tag === 'OpenAnswered' ? message.action : undefined
      }
      const first = actionOf(
        actions()
          .find(action => action.name === 'test.runnew')
          ?.run({ m: ShellMessage, model: shell, input, correlationId: '' }),
      )
      assert.isDefined(first)
      if (first === undefined) return
      const firstKey = first.input['key']
      assert.isString(firstKey)
      if (typeof firstKey !== 'string') return
      assert.match(firstKey, /^[\w-]{1,64}$/u)
      assert.isTrue(firstKey.startsWith('run-'))
      assert.deepStrictEqual(first.fresh, { key: firstKey })
      assert.strictEqual(first.press, JSON.stringify(['test.runnew', input]))

      const second = actionOf(
        actions()
          .find(action => action.name === 'test.runnew')
          ?.run({ m: ShellMessage, model: shell, input, correlationId: '' }),
      )
      assert.isDefined(second)
      if (second === undefined) return
      const secondKey = second.input['key']
      assert.isString(secondKey)
      if (typeof secondKey !== 'string') return
      assert.notStrictEqual(secondKey, firstKey, 'a new id for every press')
      assert.deepStrictEqual(second.fresh, { key: secondKey })
      assert.strictEqual(second.press, first.press, 'the same command and input are the same press')
    } finally {
      removeCommand()
      removeKind()
    }
  })

  // A page on plain HTTP over the LAN or a tailnet is not a secure context: crypto.randomUUID does not exist there.
  it('a command reading {new.<param>} still makes a key where crypto.randomUUID is missing (plain HTTP)', async () => {
    const actions = await Effect.runPromise(loadShellActions)
    const removeKind = registry.registerKind({ id: 'test.shell', title: 'Shell', plugin: 'test', multiple: true })
    const removeCommand = registry.registerPageCommand({
      _tag: 'PageCommand',
      plugin: 'test',
      id: 'page.test.runnew',
      title: 'Run in a new shell',
      description: 'Run text in a new shell.',
      input: { type: 'object', properties: { thread: { type: 'string' }, text: { type: 'string' } }, required: ['thread', 'text'] },
      authority: 'human',
      run: {
        _tag: 'OpenPanel',
        kind: 'test.shell',
        params: { thread: '{input.thread}' },
        from: {
          operation: 'test.shell.run',
          input: { thread: '{input.thread}', text: '{input.text}', key: '{new.key}' },
          params: { key: 'key' },
        },
      },
    })
    try {
      const shell = withThread('')
      const input = { thread: 't1', text: 'ls' }
      const actionOf = (messages: ReadonlyArray<ShellMessage> | string | undefined) => {
        if (messages === undefined || typeof messages === 'string') return undefined
        const message = messages[0]
        if (message?._tag !== 'PaletteRan') return undefined
        return message.action._tag === 'OpenAnswered' ? message.action : undefined
      }
      const readKey = () => {
        const action = actionOf(
          actions()
            .find(action => action.name === 'test.runnew')
            ?.run({ m: ShellMessage, model: shell, input, correlationId: '' }),
        )
        const key = action?.input['key']
        return typeof key === 'string' ? key : undefined
      }
      let firstKey: string | undefined
      let secondKey: string | undefined
      await Effect.runPromise(
        Effect.scoped(
          Effect.acquireRelease(
            Effect.sync(() => {
              const original = globalThis.crypto.randomUUID
              Object.defineProperty(globalThis.crypto, 'randomUUID', { configurable: true, writable: true, value: undefined })
              return original
            }),
            original =>
              Effect.sync(() => {
                Object.defineProperty(globalThis.crypto, 'randomUUID', { configurable: true, writable: true, value: original })
              }),
          ).pipe(
            Effect.andThen(
              Effect.sync(() => {
                firstKey = readKey()
                secondKey = readKey()
              }),
            ),
          ),
        ),
      )
      assert.isString(firstKey)
      assert.isString(secondKey)
      if (firstKey === undefined || secondKey === undefined) return
      assert.match(firstKey, /^[\w-]{1,64}$/u)
      assert.isTrue(firstKey.startsWith('run-'))
      assert.notStrictEqual(secondKey, firstKey, 'a new id for every press')
    } finally {
      removeCommand()
      removeKind()
    }
  })

  it('opens a view that declares the main area there, moving its tab out of a side area’s rail', async () => {
    const actions = (await Effect.runPromise(loadShellActions))()
    const remove = registry.registerKind({ id: 'test.dashboard', title: 'Dashboard', plugin: 'test', multiple: false, rail: true, opensIn: 'main' })
    try {
      const opener = actions.find(action => action.name === 'panel.open')
      const open = (model: ReturnType<typeof withThread>) => opener?.run({ m: ShellMessage, model, input: { kind: 'test.dashboard' }, correlationId: '' })
      const shell = withThread('')
      const layout = shell.panels.layout
      const left = Layouts.docksOf(layout).left.group ?? ''
      const main = Layouts.mainGroups(layout)[0] ?? ''
      const railPanels: readonly [string, ...string[]] = [...layout.groups[left]!.panels, 'p9']
      const railed = {
        ...shell,
        panels: {
          ...shell.panels,
          layout: {
            ...layout,
            groups: { ...layout.groups, [left]: { ...layout.groups[left]!, panels: railPanels } },
            panels: { ...layout.panels, p9: { id: 'p9', kind: 'test.dashboard', params: {} } },
          },
        },
      }
      assert.deepStrictEqual(
        open(railed),
        [
          ShellMessage.GotPanelsMessage({
            message: { _tag: 'OpenedPanel', kind: 'test.dashboard', params: {}, to: { _tag: 'Center', group: main }, move: true },
          }),
        ],
        'the open tab in the sidebar moves to the main area instead of being shown 240 px wide',
      )
      assert.deepStrictEqual(
        open(shell),
        [ShellMessage.GotPanelsMessage({ message: { _tag: 'OpenedPanel', kind: 'test.dashboard', params: {}, to: { _tag: 'Center', group: main } } })],
        'with no tab open it opens in the main area, even when a side area has the focus',
      )
    } finally {
      remove()
    }
  })

  it('refuses a view that opens on one value when the call names none, and opens it when it does', async () => {
    const actions = (await Effect.runPromise(loadShellActions))()
    const remove = registry.registerKind({ id: 'test.revision', title: 'Revision', plugin: 'test', multiple: true, params: ['revision'], needs: ['revision'] })
    try {
      const opener = actions.find(action => action.name === 'panel.open')
      const open = (params: Record<string, string>) =>
        opener?.run({ m: ShellMessage, model: withThread(''), input: { kind: 'test.revision', params }, correlationId: '' })
      const refusal = 'Revision opens on one revision: pass params.revision, or open it from a row that names one.'
      assert.strictEqual(open({}), refusal, 'opened bare it names the missing value instead of opening an empty tab')
      assert.strictEqual(open({ revision: '' }), refusal, 'an empty value is no value')
      const opened = open({ revision: 'abc' })
      assert.isArray(opened)
      assert.deepStrictEqual(
        (Array.isArray(opened) ? opened : []).map(message => (message._tag === 'GotPanelsMessage' ? message.message._tag : message._tag)),
        ['OpenedPanel'],
      )
    } finally {
      remove()
    }
  })

  it('lists one opener per built-in: Processes once while its plugin owns the kind, Settings with its tab row', async () => {
    const actions = (await Effect.runPromise(loadShellActions))()
    const labels = (query: string) => PaletteRows.rows({ query, context: everything, actions }).map(row => row.label)
    // The generic opener lists the kind once the processes plugin registers it; no curated row duplicates it.
    const remove = registry.registerKind({ id: 'processes', title: 'Processes', plugin: 'processes', multiple: false })
    try {
      assert.deepStrictEqual(
        labels('processes').filter(label => label === 'Open Processes'),
        ['Open Processes'],
      )
      // The generic opener stays a declared, callable action: only its duplicate row goes.
      assert.isDefined(
        actions.find(action => action.name === 'panel.open'),
        'page.panel.open stays callable',
      )
    } finally {
      remove()
    }
    // Plugin disabled: its kind is gone, and so is its row.
    assert.deepStrictEqual(labels('processes'), [])
    const settings = labels('settings')
    assert.deepStrictEqual(
      settings.filter(label => label.toLowerCase() === 'open settings'),
      ['Open settings'],
    )
    assert.include(settings, 'Open settings as a tab')
  })

  it('Merge all schedules the next turn and becomes Split in the palette', () => {
    const action = shellActions.find(item => item.name === 'thread.queue.sendall')
    assert.isDefined(action)
    assert.deepStrictEqual(action.palette(everything), [])
    for (const [mode, label] of [
      ['next', 'Merge all'],
      ['split', 'Split'],
    ] as const) {
      const rows = action.palette({ ...everything, queueAction: mode })
      assert.deepStrictEqual(
        rows.map(row => [row.label, row.input]),
        [[label, { mode }]],
      )
    }
  })

  it('every shell action is a palette row, or says why the palette leaves it out', () => {
    // One declared walkthrough, so the palette's walkthrough action has a row to list here.
    const removeWalkthrough = registry.registerWalkthrough({
      _tag: 'Walkthrough',
      plugin: 'test',
      id: 'test.board',
      title: 'Show me around the board',
      panel: 'test.board',
      steps: [{ target: '#one', title: 'One', text: 'One sentence.' }],
    })
    const listed = new Set([
      ...['', 'theme', 'profile', 'tab', 'attach'].flatMap(query =>
        shellActions.filter(action => action.palette({ ...everything, query }).length > 0).map(action => action.name),
      ),
      ...shellActions.filter(action => action.palette({ ...everything, queueAction: 'next' }).length > 0).map(action => action.name),
      // The new-thread page's own rows (where it works) show only there.
      ...shellActions.filter(action => action.palette({ ...everything, threadId: '', busy: false, runId: '' }).length > 0).map(action => action.name),
      // A replaying thread's own rows (step, back to live) show only while it replays.
      ...shellActions.filter(action => action.palette({ ...everything, replaying: true, query: 'replay' }).length > 0).map(action => action.name),
    ])
    const names = shellActions.map(action => action.name)
    try {
      assert.deepStrictEqual(new Set(names).size, names.length, 'names are unique')
      for (const action of shellActions)
        assert.isTrue(
          listed.has(action.name) !== (action.paletteless !== undefined),
          `${action.name}: list it in the palette or say why not in its \`paletteless\``,
        )
      assert.isTrue(listed.has('walkthrough.start'), 'a declared walkthrough is a palette row')
    } finally {
      removeWalkthrough()
    }
  })

  it('offers local actions but keeps approvals and downstream writes in the human UI', () => {
    const { list } = tools(() => withThread(''))
    const names = list.map(tool => tool.name)
    assert.includeMembers(names, ['page.composer.type', 'page.layout.open', 'page.thread.open'])
    for (const name of ['composer.send', 'theme.choose']) {
      assert.notInclude(names, `page.${name}`)
      assert.isDefined(
        shellActions.find(action => action.name === name),
        'the human action still exists',
      )
    }
  })

  it('refuses to send an answer whose files are still on their way, in the words the card shows', () => {
    const model = withThread('')
    const answers = composerAnswers.of(model.currentPanel)
    const before = answers.current()
    const held = 'Files are still uploading. Send when they are done.'
    answers.publish({ ...before, as: 'codex', question: 'q-1', held })
    try {
      const send = shellActions.find(action => action.name === 'composer.send')
      assert.strictEqual(send?.run({ m: ShellMessage, model, input: { text: 'See the log' }, correlationId: '' }), held)
      assert.strictEqual(answers.current().sent, before.sent)
    } finally {
      answers.publish(before)
    }
  })

  it('opens a thread at one of its messages in every tab it can open in', () => {
    const open = shellActions.find(action => action.name === 'thread.open')
    const run = (input: { readonly beside?: true; readonly newTab?: true; readonly background?: true }) =>
      open?.run({ m: ShellMessage, model: withThread(''), input: { threadId: 't2', message: 'm7', ...input }, correlationId: '' })
    const tab = (how: { readonly beside?: true; readonly background?: true }) =>
      ShellMessage.OpenedTabAt({ threadId: 't2', message: 'm7', open: LayoutMessage.OpenedPanel({ kind: 'thread', params: { threadId: 't2' }, ...how }) })
    assert.deepStrictEqual(run({ beside: true }), [tab({ beside: true })])
    assert.deepStrictEqual(run({ newTab: true, background: true }), [tab({ background: true })])
  })

  it('finds on the page’s own search field when it has one, and never refuses the new-thread page in the palette', () => {
    const find = shellActions.find(action => action.name === 'thread.find')
    assert.isDefined(find)
    const fresh = withThread('')
    const newThread = { ...fresh, threads: { p1: { ...fresh.threads.p1, threadView: { ...fresh.threads.p1.threadView, threadId: '' } } } }
    const quiet = find?.run({ m: ShellMessage, model: newThread, input: {}, correlationId: '' })
    assert.deepStrictEqual(quiet, [], 'no open thread and no page search: nothing happens, no refusal text')
    const host = document.createElement('div')
    host.setAttribute('data-settings-dialog', '')
    const field = document.createElement('input')
    field.setAttribute('type', 'search')
    field.setAttribute('data-page-search', '')
    host.append(field)
    document.body.append(host)
    try {
      assert.deepStrictEqual(find?.run({ m: ShellMessage, model: newThread, input: {}, correlationId: '' }), [
        ShellMessage.FocusedPageSearch({ selector: '[data-settings-dialog] input[data-page-search]' }),
      ])
    } finally {
      host.remove()
    }
  })

  it('lets the paired browser type but not submit a draft', async () => {
    const { byName, dispatched } = tools(() => withThread(''))
    await byName('page.composer.type')?.execute({ text: 'hello' })
    assert.isUndefined(byName('page.composer.send'))
    assert.deepStrictEqual(dispatched, [
      ShellMessage.GotThreadsMessage({
        key: 'p1',
        message: ThreadPanelMessage.GotThreadViewMessage({ message: { _tag: 'UpdatedDraft', value: 'hello' } }),
      }),
    ])
    const refused = await byName('page.composer.removeattachment')?.execute({ index: 0 })
    assert.isTrue(refused?.isError)
    assert.lengthOf(dispatched, 1)
  })

  it('appends a paragraph to the draft: a blank line after what is there, nothing before an empty draft', async () => {
    const draft = (value: string) =>
      ShellMessage.GotThreadsMessage({ key: 'p1', message: ThreadPanelMessage.GotThreadViewMessage({ message: { _tag: 'UpdatedDraft', value } }) })
    const written = tools(() => withThread('see this:  \n'))
    await written.byName('page.composer.type')?.execute({ text: '> **Lee** commented:\n> why?\n\n', append: true, paragraph: true })
    assert.deepStrictEqual(written.dispatched, [draft('see this:\n\n> **Lee** commented:\n> why?\n\n')])
    const empty = tools(() => withThread(''))
    await empty.byName('page.composer.type')?.execute({ text: '> quoted\n\n', append: true, paragraph: true })
    assert.deepStrictEqual(empty.dispatched, [draft('> quoted\n\n')])
  })

  it('puts a saved draft and its attachments in the message box, and a page command gets the focused panel id', async () => {
    const restored = shellActions.find(action => action.name === 'composer.restore')
    assert.isDefined(restored)
    const file = { name: 'shot.png', mediaType: 'image/png', size: 4, dataUrl: 'data:image/png;base64,AAAA', imageRef: '@Image1' }
    assert.deepStrictEqual(restored?.run({ m: ShellMessage, model: withThread(''), input: { text: 'saved @Image1', files: [file] }, correlationId: '' }), [
      ShellMessage.GotThreadsMessage({
        key: 'p1',
        message: ThreadPanelMessage.GotThreadViewMessage({ message: { _tag: 'RestoredDraft', text: 'saved @Image1', files: [file] } }),
      }),
    ])

    const remove = registry.registerPageCommand({
      _tag: 'PageCommand',
      plugin: 'test',
      id: 'page.test.panel',
      title: 'Test panel event',
      description: 'Sends a page event carrying the focused panel id.',
      input: { type: 'object', properties: {}, additionalProperties: true },
      authority: 'human',
      run: { _tag: 'PageEvent', event: 'notre:test-panel', input: { panel: '{panel}' } },
    })
    try {
      const action = pageActions().find(each => each.name === 'test.panel')
      assert.deepStrictEqual(action?.run({ m: ShellMessage, model: withThread(''), input: {}, correlationId: '' }), [
        ShellMessage.PaletteRan({ action: { _tag: 'PageEvent', event: 'notre:test-panel', input: { panel: 'p1' } } }),
      ])
    } finally {
      remove()
    }
  })

  it('types into the named thread’s own message box, not the focused one: a Quote pressed in a tab beside it', async () => {
    const two = () => {
      const shell = withThread('mine')
      const p1 = shell.threads.p1
      return { ...shell, threads: { ...shell.threads, p2: { ...p1, threadView: { ...p1.threadView, threadId: 't2', draft: 'other' } } } }
    }
    const typed = tools(two)
    await typed.byName('page.composer.type')?.execute({ text: '> quoted\n\n', append: true, paragraph: true, thread: 't2' })
    assert.deepStrictEqual(typed.dispatched, [
      ShellMessage.GotThreadsMessage({
        key: 'p2',
        message: ThreadPanelMessage.GotThreadViewMessage({ message: { _tag: 'UpdatedDraft', value: 'other\n\n> quoted\n\n' } }),
      }),
    ])
    const refused = await typed.byName('page.composer.type')?.execute({ text: 'x', append: true, thread: 't9' })
    assert.isTrue(refused?.isError, 'a thread no tab shows is refused, never typed into the focused one')
    assert.lengthOf(typed.dispatched, 1)
  })
})

/** The focused thread's run waiting on approval `a1` for the call whose digest is `d1`. */
const waitingOnApproval = () => {
  const model = withThread('')
  const thread = model.threads.p1
  return {
    ...model,
    threads: {
      p1: {
        ...thread,
        threadView: { ...thread.threadView, busy: true, runId: 'run-1' },
        runControl: {
          ...thread.runControl,
          runId: 'run-1',
          pendingApproval: { key: 'a1', reason: 'shell', request: { tool: 'shell', agent: null, cwd: null, digest: 'd1' } },
        },
      },
    },
  }
}

describe('run control: agent-loop page commands under their old ids', () => {
  const runControl = [approveCommand, rememberCommand, rejectCommand, interruptCommand]

  it('runs the moved command under its new id and its old one alike, and lists it once', () => {
    const removes = runControl.map(command => registry.registerPageCommand(command))
    try {
      const actions = pageActions()
      const run = (name: string) =>
        actions.find(action => action.name === name)?.run({ m: ShellMessage, model: waitingOnApproval(), input: {}, correlationId: 'c1' })
      for (const [moved, old] of [
        ['agentloop.approve', 'approval.approve'],
        ['agentloop.remember', 'approval.remember'],
        ['agentloop.reject', 'approval.reject'],
        ['agentloop.interrupt', 'run.interrupt'],
      ] as const) {
        assert.isArray(run(moved), `${moved} runs`)
        assert.deepStrictEqual(run(old), run(moved), `${old} is ${moved}`)
      }
      // The card's own key for the same approval, so a palette press and a card press are one write.
      assert.deepStrictEqual(run('agentloop.approve'), [
        ShellMessage.PaletteRan({
          action: {
            _tag: 'Operation',
            operation: 'runs.approve',
            input: { runId: 'run-1', approval: 'a1', request: 'd1', idempotencyKey: 'approve:run-1:a1' },
            correlationId: 'c1',
          },
        }),
      ])
      const keys = PaletteRows.rows({ query: '', context: everything, actions }).map(row => row.key)
      assert.include(keys, 'action:agentloop.approve:0')
      assert.notInclude(keys, 'action:approval.approve:0')
    } finally {
      for (const remove of removes) remove()
    }
  })

  it('names no run fact outside the state its command answers', () => {
    const removes = runControl.map(command => registry.registerPageCommand(command))
    try {
      const idle = withThread('')
      const run = (name: string) =>
        pageActions()
          .find(action => action.name === name)
          ?.run({ m: ShellMessage, model: idle, input: {}, correlationId: '' })
      assert.strictEqual(run('agentloop.approve'), "The focused thread's run waits on no permission request.")
      assert.strictEqual(run('run.interrupt'), 'The focused thread runs no turn.')
      const rows = PaletteRows.rows({ query: '', context: { ...everything, busy: false, pendingApproval: null }, actions: pageActions() })
      assert.notInclude(
        rows.map(row => row.key),
        'action:agentloop.interrupt:0',
      )
    } finally {
      for (const remove of removes) remove()
    }
  })

  it('renames a thread through page.thread.rename with an optional expectedTitle for Undo', () => {
    const action = pageActions().find(each => each.name === 'thread.rename')
    const plain = action?.run({ m: ShellMessage, model: withThread(''), input: { threadId: 't1', title: 'Hello' }, correlationId: '' })
    assert.deepStrictEqual(plain, [ShellMessage.ActedOnThread({ threadId: 't1', act: { _tag: 'Rename', title: 'Hello' } })])
    const undo = action?.run({
      m: ShellMessage,
      model: withThread(''),
      input: { threadId: 't1', title: 'Hello', expectedTitle: 'Plan the launch' },
      correlationId: '',
    })
    assert.deepStrictEqual(undo, [ShellMessage.ActedOnThread({ threadId: 't1', act: { _tag: 'Rename', title: 'Hello', expectedTitle: 'Plan the launch' } })])
  })

  it('keeps the decisions in the human UI under both ids', () => {
    const removes = runControl.map(command => registry.registerPageCommand(command))
    try {
      const names = tools(() => withThread('')).list.map(tool => tool.name)
      for (const name of ['page.agentloop.approve', 'page.approval.approve', 'page.agentloop.interrupt', 'page.run.interrupt']) assert.notInclude(names, name)
    } finally {
      for (const remove of removes) remove()
    }
  })
})
