// @vitest-environment happy-dom
import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { approveCommand, interruptCommand, rejectCommand } from '@notrecode/agent-loop/ui-metadata'
import { Layouts } from '@notrecode/runtime-contracts/layout'
import { ShellMessage } from '../src/web/shell/shell-model.ts'
import { shellPageActions } from '../src/web/page-actions.ts'
import { ThreadPanelPart } from '@notrecode/threads/web/thread-panel-part'
import { loadShellActions } from '../src/web/views/palette.ts'
import { WebCommands } from '../src/web/ui-control/commands.ts'
import { webPlaceOf, webUiSnapshot } from '../src/web/ui-control/snapshot.ts'
import { pageRegistry } from '../src/web/shell/page-registry.ts'
import { bootModel, shellUpdate } from './fixtures/shell-root.ts'

/**
 * The page's commands, as data (golden rule 12): every action the palette lists, every generated island row and every key
 * the shell answers names one declared command, and every command says who may run it and what the frame must show. The
 * table is the contract a driver reads, so a new control that is not bound here fails the last test instead of drifting.
 */

const place = webPlaceOf('http://127.0.0.1:7340/')

/** The shell with one thread tab focused, its message box holding `draft`, a gate parked at `approval`. */
const frame = (options: { readonly draft?: string; readonly busy?: boolean; readonly approval?: string | null } = {}) => {
  const shell = bootModel()
  const panel = ThreadPanelPart.init().model
  const tab = {
    ...panel,
    threadView: { ...panel.threadView, threadId: 't1', draft: options.draft ?? '', busy: options.busy ?? false },
    runControl: {
      ...panel.runControl,
      runId: options.busy === true || options.approval != null ? 'run-1' : '',
      pendingApproval: options.approval == null ? null : { key: options.approval },
    },
  }
  return webUiSnapshot({ ...shell, currentPanel: 'p1', threads: { p1: tab } }, place, 1)
}

// Run control is agent-loop's, registered on every page that runs it.
for (const command of [approveCommand, rejectCommand, interruptCommand]) pageRegistry.registerPageCommand(command)

const commands = (await Effect.runPromise(loadShellActions))()
const declared = WebCommands.of(commands)
const byId = new Map(declared.map(command => [command.id, command]))

describe('the web command catalog', () => {
  it('declares one command per action, with an id a driver can name and no id twice', () => {
    const ids = declared.map(command => command.id)
    assert.deepEqual(new Set(ids).size, ids.length)
    assert.include(ids, WebCommands.id('panel.open'))
    assert.include(ids, WebCommands.id('settings.section'))
    for (const command of declared) assert.include(command.label, command.label.trim(), `${command.id} has a label`)
  })

  // Found 2026-12-07: `page.run.retryNow` broke every WebMCP pairing in the browser, because a page tool name takes
  // lowercase words between dots only. The catalog says so before a browser does.
  it('names every command in lowercase words between dots, the only shape a page tool takes', () => {
    for (const command of declared) assert.match(command.id, /^[a-z][a-z0-9]*(\.[a-z][a-z0-9-]*)+$/u, `${command.id} is lowercase and dotted`)
  })

  it('says who may run each command: a page tool for an agent, a person for everything else', () => {
    const forAgents = declared.filter(command => command.authority === 'any').map(command => command.id.replace('page.', ''))
    assert.deepEqual(
      forAgents.toSorted(),
      commands
        .filter(action => action.webmcpLocal)
        .map(action => action.name)
        .toSorted(),
    )
    // The decisions a person answers: the approval, the send, the file chooser, the interrupt, the budget.
    for (const name of ['agentloop.approve', 'agentloop.reject', 'composer.send', 'composer.pickfiles'])
      assert.equal(byId.get(WebCommands.id(name))?.authority, 'human', name)
    for (const name of ['thread.new', 'thread.open', 'palette.open', 'panel.open', 'composer.type'])
      assert.equal(byId.get(WebCommands.id(name))?.authority, 'any', name)
  })

  it('reads its preconditions off the frame, so commands() answers without running anything', () => {
    const idle = frame()
    assert.isFalse(byId.get(WebCommands.id('agentloop.approve'))?.allows(idle))
    assert.isFalse(byId.get(WebCommands.id('agentloop.interrupt'))?.allows(idle))
    assert.isFalse(byId.get(WebCommands.id('overlays.dismiss'))?.allows(idle))
    assert.isFalse(byId.get(WebCommands.id('composer.removeattachment'))?.allows(idle))
    assert.isTrue(byId.get(WebCommands.id('palette.open'))?.allows(idle))

    const gate = frame({ draft: 'go', busy: true, approval: 'a7' })
    for (const name of ['agentloop.approve', 'agentloop.reject', 'agentloop.interrupt']) assert.isTrue(byId.get(WebCommands.id(name))?.allows(gate), name)
  })

  it('sets the focused panel’s turn scope through the typed page command', () => {
    const panel = ThreadPanelPart.init().model
    const tab = { ...panel, threadView: { ...panel.threadView, threadId: 't1' } }
    const model = { ...bootModel(), currentPanel: 'p1', threads: { p1: tab, p2: tab } }
    const action = commands.find(each => each.name === 'thread.turns.filter')
    const call = { m: ShellMessage, model, correlationId: '' }
    assert.isString(action?.run({ ...call, input: { scope: 'assistant' } }))
    const result = action?.run({ ...call, input: { scope: 'users' } })
    const picked = typeof result === 'string' ? undefined : result?.[0]
    if (picked?._tag !== 'GotThreadsMessage') return assert.fail('expected a typed thread command')
    assert.strictEqual(picked.key, 'p1')
    const next = ThreadPanelPart.update(tab, picked.message).model
    const state = webUiSnapshot({ ...model, threads: { ...model.threads, p1: next } }, place, 1)
    assert.deepEqual(
      state.items.filter(item => item.list === 'turnScope' && item.selected).map(item => item.id),
      ['users'],
    )
    assert.strictEqual(model.threads.p2.turnScope, 'all')
  })

  it('opens the focused panel’s Messages list, jumps and comes back through typed page commands', () => {
    const panel = ThreadPanelPart.init().model
    const turn = { id: 'm1', seq: 1, at: 1, label: 'Fix the build', preview: '', state: 'answered' as const, failed: false, question: false, work: null }
    const tab: typeof panel = { ...panel, threadView: { ...panel.threadView, threadId: 't1', turns: [turn] } }
    const model = { ...bootModel(), currentPanel: 'p1', threads: { p1: tab, p2: tab } }
    const run = (name: string, input: Readonly<Record<string, string | number | boolean>>, from: typeof tab) => {
      const action = commands.find(each => each.name === name)
      const result = action?.run({ m: ShellMessage, model: { ...model, threads: { ...model.threads, p1: from } }, correlationId: '', input })
      const sent = typeof result === 'string' ? undefined : result?.[0]
      if (sent?._tag !== 'GotThreadsMessage') return assert.fail(`${name}: expected a typed thread command`)
      assert.strictEqual(sent.key, 'p1')
      return ThreadPanelPart.update(from, sent.message).model
    }
    const rows = (p1: typeof tab) =>
      webUiSnapshot({ ...model, threads: { ...model.threads, p1 } }, place, 1)
        .items.filter(item => item.list === 'messages')
        .map(item => `${item.id}:${String(item.selected)}`)

    const opened = run('thread.messages', {}, tab)
    assert.deepEqual(rows(opened), ['list:true'])
    assert.deepEqual(rows(run('thread.messages', {}, opened)), ['list:false'])
    assert.isTrue(run('thread.messages', { open: true }, opened).messages.open, 'open: true never closes it')

    // A jump closes the list. The reader was at the newest message, which has its own arrow, so there is no way back.
    const jumped = run('thread.messages.jump', { seq: 1 }, opened)
    assert.deepEqual(rows(jumped), ['list:false'])
    const away = { ...jumped, returnTo: { seq: 9 } }
    assert.deepEqual(rows(away), ['list:false', 'back:undefined'])
    assert.isNull(run('thread.messages.back', {}, away).returnTo)
    assert.isFalse(model.threads.p2.messages.open, 'the other panel keeps its own')
  })

  it('names the state paths a command changes', () => {
    assert.deepEqual(byId.get(WebCommands.id('composer.type'))?.affects, ['composer.length'])
    assert.deepEqual(byId.get(WebCommands.id('thread.new'))?.affects, ['place', 'items.tabs'])
    assert.deepEqual(byId.get(WebCommands.id('agentloop.approve'))?.affects, ['items.approvals'])
  })

  it('pins a view to the top of the left rail and unpins it again, through the typed page command', () => {
    const update = shellUpdate()
    const action = commands.find(each => each.name === 'rail.pin')
    assert.isDefined(action)
    if (action === undefined) return
    const run = (model: ReturnType<typeof bootModel>, input: { readonly kind: string; readonly pinned?: boolean }) => {
      const sent = action.run({ m: ShellMessage, model, correlationId: '', input })
      if (typeof sent === 'string') throw new Error(sent)
      return sent.reduce((current, message) => update.update(current, message).model, model)
    }
    const leftOf = (model: ReturnType<typeof bootModel>) => Layouts.docksOf(model.panels.layout).left
    const topKind = (model: ReturnType<typeof bootModel>) => {
      const left = leftOf(model)
      const group = left.group === null ? undefined : model.panels.layout.groups[left.group]
      const first = group?.panels[0]
      return first === undefined ? undefined : model.panels.layout.panels[first]?.kind
    }
    const start = update.init('').model
    const pinned = run(start, { kind: 'settings', pinned: true })
    assert.strictEqual(topKind(pinned), 'settings')
    const settingsPanel = Object.values(pinned.panels.layout.panels).find(panel => panel.kind === 'settings')
    assert.isDefined(settingsPanel)
    const unpinned = run(pinned, { kind: 'settings', pinned: false })
    assert.include(leftOf(unpinned).hidden ?? [], settingsPanel?.id ?? '')
    const again = run(unpinned, { kind: 'settings' })
    assert.notInclude(leftOf(again).hidden ?? [], settingsPanel?.id ?? '')
    assert.strictEqual(topKind(again), 'settings')
  })

  it('binds every row of the palette and every key the shell answers to a declared command', () => {
    for (const action of commands) {
      const bound = WebCommands.binding(action.name, {})
      assert.isTrue(byId.has(bound.id), `${action.name} binds to ${bound.id}, which is declared`)
    }
    const keys = WebCommands.keys(commands)
    for (const binding of keys) assert.isTrue(byId.has(binding.command), `${binding.keys} runs ${binding.command}`)
    // The sheet's own row, bound where the shell can answer it before the sheet's chunk has loaded (QA web #2).
    assert.strictEqual(keys.find(binding => binding.keys === '?')?.command, WebCommands.id('shortcuts.open'))
    // Every command is reachable: a palette row, a key, or a named reason it is reached another way.
    const boundIds = new Set([...commands.map(action => WebCommands.binding(action.name, {})).map(bound => bound.id), ...keys.map(binding => binding.command)])
    const unbound = declared.filter(command => !boundIds.has(command.id)).map(command => command.id)
    assert.deepEqual(unbound, [], 'every command has a binding')
  })

  it('reads a key the frame decides from the action that declares it, before the keys that always run', () => {
    const keys = WebCommands.keys(commands)
    const escape = keys.filter(binding => binding.keys === 'Escape').map(binding => binding.command)
    assert.includeMembers(escape, [WebCommands.id('overlays.dismiss'), WebCommands.id('menu.toggle'), WebCommands.id('replay.close')])
    const modK = keys.filter(binding => binding.keys === 'Mod+K').map(binding => binding.command)
    assert.deepEqual(modK, [WebCommands.id('overlays.dismiss'), WebCommands.id('palette.open')], 'the closing ⌘K comes first')
    assert.strictEqual(WebCommands.key({ snapshot: frame(), keys: 'Mod+K', actions: commands })?.command, WebCommands.id('palette.open'))
    assert.isUndefined(WebCommands.key({ snapshot: frame(), keys: ',', actions: commands }), 'the replay keys answer only while a thread replays')
  })

  it('registers a page tool exactly for the commands an agent may run', () => {
    const tools = shellPageActions(ShellMessage, () => bootModel())
    // Both lists are written out here on purpose: the tools an agent may drive are a decision a person reviews, so a new
    // one fails this case until it is named, and a tool that loses its command cannot slip out of the comparison.
    const shellTools = [
      // Clone a repository… and Add a machine… open their forms; cloning and pairing stay the person's press.
      'composer.clone',
      // The new-thread page's folder: where a thread will run, chosen before anything is sent.
      'composer.folder',
      // Where it works (in the folder or a new workspace) and the machine it runs on: also chosen before anything is sent.
      'composer.host',
      'composer.machine.add',
      // A plugin's popover above the message box (MCP servers): it shows a quick panel and leaves the draft alone.
      'composer.popover',
      // ↑ recall walks the thread's own earlier messages into the box: like composer.reuse, nothing is sent.
      'composer.recall',
      'composer.removeattachment',
      'composer.reuse',
      'composer.type',
      'composer.where',
      // The connection card's Later puts the reload off; Retry now dials again or reloads. Neither sends anything.
      'connection.later',
      'connection.retry',
      // The thread's context column (owner round 39): shown or folded, and one card folded, on this device; its cards'
      // order and the ones taken off, for the person (`web.regions`).
      'context.arrange',
      'context.fold',
      'context.toggle',
      'context.width',
      // An agent answers the page dialog only where the question lets anyone answer; page.dialog.answer stays a person's.
      'dialog.choose',
      // DSH's sidebar head: Back and Forward through the page's own history.
      'history.back',
      'history.forward',
      // Project scope on the layout shown (views-and-projects VP4): a presentation switch, like a sidebar's collapse.
      // The layout's bubbles (VP18): which projects show and their order, a presentation choice saved with the layout.
      'layout.bottom.toggle',
      'layout.projects',
      'layout.apps',
      'layout.projectscope',
      'menu.close',
      'menu.toggle',
      'overlays.dismiss',
      // A row's actions (Mod+.): it opens the palette on them; each one's form still runs it.
      'palette.forobject',
      'palette.open',
      'palette.pin',
      // The order of the pinned results, on this device, like the pin itself.
      'palette.reorder',
      'panel.focus',
      'panel.open',
      // Reset to default place (the places chevron's last row): a device-local presentation change, like the context column.
      'panel.place.reset',
      // A panel kind's own name (`web.panelNames`), as a rail item's or a tab's Rename writes it.
      'panel.rename',
      'picker.open',
      // Follow mode (M2): navigation an agent may drive too; it never changes the layout.
      'presence.follow',
      'presence.unfollow',
      // The phone corner button: what a pick, a press and hold and the palette's Add to quick actions run.
      'quickactions.add',
      'quickactions.open',
      'quickactions.run',
      // The rail's folders, its + and Organize rail (owner round 11): what a drop, a click or Organize rail runs.
      'rail.add',
      'rail.folder.add',
      'rail.folder.create',
      'rail.folder.delete',
      'rail.folder.icon',
      'rail.folder.open',
      'rail.folder.remove',
      'rail.folder.rename',
      'rail.hide',
      'rail.organize',
      'rail.pin',
      'rail.reorder',
      'rail.reset',
      'rail.section',
      // Replay mode: reading the thread's history, read-only; nothing is sent or decided.
      'replay.close',
      'replay.filter',
      'replay.next',
      'replay.play',
      'replay.previous',
      'replay.rejoin',
      'replay.seek',
      'replay.skipidle',
      'replay.zoom',
      'settings.expand',
      'settings.open',
      'settings.section',
      'settings.tab',
      'shortcuts.open',
      'sidebar.collapse',
      // The status bar's items (owner round 35): its items popover, a drag between two items, a row's eye, Reset to default.
      'status.hide',
      'status.menu',
      'status.move',
      'status.reset',
      // A tab's menu and its entries (`shell/tab-menu-view.ts`): the layout and the thread entries a person runs from a tab.
      'tab.bind',
      'tab.close',
      'tab.closeothers',
      'tab.closeright',
      'tab.keep',
      'tab.layout',
      'tab.menu',
      'tab.new',
      'tab.pin',
      'tab.rename',
      'tab.reopen',
      // Ctrl+Alt+PageDown / PageUp (the t3code keymap's next and previous tab): it only changes the shown tab.
      'tab.step',
      'thread.copy',
      'thread.find',
      // A plain chat's folder, picked once it needs one: it sends nothing.
      'thread.folder',
      'thread.folder.pick',
      'thread.image.close',
      // An image's menu: Copy image and Download; Show in Finder opens a window on the server's screen, a person's choice.
      'thread.image.copy',
      'thread.image.download',
      'thread.image.open',
      'thread.image.step',
      'thread.mark',
      'thread.mention',
      'thread.messages',
      'thread.messages.back',
      'thread.messages.jump',
      'thread.new',
      // Alt+↓ / Alt+↑ and / (keyboard plan S3): they show a thread or the list's search, and change nothing.
      'thread.next',
      'thread.open',
      'thread.previous',
      'thread.rename',
      'thread.replay',
      // The side chat beside its thread: they open, show, size, name or put away a chat, and send nothing.
      'thread.side.close',
      'thread.side.discard',
      'thread.side.focus',
      'thread.side.history',
      'thread.side.open',
      'thread.side.rename',
      'thread.side.toggle',
      'thread.side.width',
      // Status: what runs, waits or is queued, shown over the messages; it decides nothing.
      'thread.status',
      'thread.turns.filter',
      'thread.width',
      'threads.search.focus',
      'timeline.calls.toggle',
      'timeline.earlier',
      'timeline.message.lines',
      'timeline.message.reveal',
      'timeline.tool.reveal',
      'timeline.tool.toggle',
      'timeline.turn.reveal',
      // A plugin's UI item shown where it lives (the plugin panel's Contributions › Show).
      'ui.locate',
      'ui.part.hide',
      'ui.part.menu',
      'ui.part.move',
      'ui.part.view',
      'webmcp.hide',
      'webmcp.menu',
      'webmcp.show',
      // Show me around: it opens help over a view and decides nothing.
      'walkthrough.start',
      'layout.preset.apply',
      'layout.preset.save',
      'layout.preset.revert',
      'layout.preset.rename',
      'layout.preset.remove',
      'layout.reset',
    ].toSorted()
    const layoutTools = [
      'layout.activate',
      'layout.close',
      'layout.command',
      'layout.dock.split',
      'layout.focusGroup',
      'layout.group',
      'layout.menu',
      'layout.move',
      'layout.open',
    ]
    assert.deepEqual(tools.map(tool => tool.name).toSorted(), [...shellTools, ...layoutTools].toSorted())
    // The other direction: every command an agent may run is a tool, so nothing is declared and left unreachable.
    assert.deepEqual(
      declared
        .filter(command => command.authority === 'any')
        .map(command => command.id.replace(/^page\./u, ''))
        .toSorted(),
      shellTools,
    )
    for (const name of shellTools) assert.equal(byId.get(WebCommands.id(name))?.authority, 'any', name)
    // A decision a person answers is not a tool, so an agent cannot reach it by name.
    assert.notInclude(
      tools.map(tool => tool.name),
      'composer.send',
    )
  })

  it('reads every command’s state paths from the action that declares it', () => {
    for (const command of declared) assert.isAbove(command.affects.length, 0, `${command.id} names the state it moves`)
    for (const action of commands) {
      const command = byId.get(WebCommands.id(action.name))
      if (command !== undefined) assert.deepEqual(command.affects, action.affects, action.name)
    }
  })
})
