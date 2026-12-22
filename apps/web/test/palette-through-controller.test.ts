import { assert, describe, it } from '@effect/vitest'
import { makeDialogHost } from '@notrecode/ui-control/dialog'
import { replayLog, type UiController } from '@notrecode/ui-control'
import { Effect } from 'effect'
import { createRegistry } from '@notrecode/docklayout/ui/body'
import { type ShellBodyRequirements, ShellLayout } from '../src/web/shell/shell-layout.ts'
import { ShellMessage, type ShellModel } from '../src/web/shell/shell-model.ts'
import { makeShellActions, makeShellUpdate } from '../src/web/shell/shell-update.ts'
import { pageActions } from '../src/web/shell-actions.ts'
import type { PaletteContext } from '../src/web/views/palette.ts'
import { PaletteRows, type ScopedRows } from '../src/web/views/palette-rows.ts'
import { type PaletteTool } from '../src/web/views/palette-tools.ts'
import { type BoundPaletteRow, WebCommands } from '../src/web/ui-control/commands.ts'
import { webPlaceOf, webUiSnapshot } from '../src/web/ui-control/snapshot.ts'
import { makeWebUiController } from '../src/web/ui-control/controller.ts'

// @vitest-environment happy-dom

/**
 * The page's own rows and keys, held to the same contract as a WebMCP call (golden rule 12): a palette row, a key and a
 * `page.*` tool all name one controller command id, so a replayed palette log and a replayed WebMCP log reach the same
 * frame. A row that runs its own action instead would be a path a driver, a replay and a test cannot see.
 */

const place = webPlaceOf('http://127.0.0.1:7340/')

const registry = createRegistry<ShellBodyRequirements>()
ShellLayout.registerKinds(registry)
const shellActions = makeShellActions(Effect.succeed(pageActions))
await Effect.runPromise(shellActions.load)
const shell = makeShellUpdate({ registry, shellActions, dialogs: makeDialogHost() })
const initial = (): ShellModel => shell.init('').model

/** What a plugin's scope found for a query: the threads tab, one thread row. */
const threadScoped: ScopedRows = {
  scopes: [
    {
      _tag: 'PaletteScope',
      plugin: 'threads',
      id: 'threads.threads',
      title: 'Threads',
      rank: 10,
      search: { operation: 'threads.search', input: { query: '{query}' }, list: 'hits', target: 'thread.id' },
      open: { command: 'page.thread.open', input: { threadId: '{target}' } },
    },
  ],
  rows: { 'threads.threads': [{ target: 'th-9', label: 'Release notes', detail: '', state: 'idle' }] },
}

const context: PaletteContext = {
  threadId: 't1',
  followedThreadId: 't1',
  runId: 'run-1',
  busy: true,
  runFailed: false,
  pendingApproval: { runId: 'run-1', approval: 'approval-1' },
  composerOpen: true,
  canSend: true,
  canAttach: true,
  enabledPlugins: [],
  pluginsLoaded: false,
}

const tool: PaletteTool = {
  operation: 'threads.archive',
  kind: 'mutation',
  title: 'Archive a thread',
  description: 'Archives one thread. Run only when the user asked.',
  inputSchema: { type: 'object', properties: { threadId: { type: 'string' } }, required: ['threadId'] },
  outputSchema: {},
  readOnly: false,
  destructive: false,
}

/** Every shape of row the palette can list: at rest, with a query, with an operation, and with a thread hit. */
const scenarios: ReadonlyArray<{ readonly label: string; readonly rows: ReadonlyArray<BoundPaletteRow> }> = [
  { label: 'at rest', rows: WebCommands.rows(PaletteRows.rows({ query: '', context, actions: pageActions() })) },
  { label: 'with a query', rows: WebCommands.rows(PaletteRows.rows({ query: 'theme dark', context, actions: pageActions() })) },
  { label: 'with an operation', rows: WebCommands.rows(PaletteRows.rows({ query: 'archive', context, tools: [tool], actions: pageActions() })) },
  {
    label: 'with a scope row',
    rows: WebCommands.rows(PaletteRows.rows({ query: 'release', scoped: threadScoped, context, actions: pageActions() })),
  },
]

describe('the palette and the keys through the page’s controller', () => {
  it('names a controller command for every row it lists', () => {
    const declared = new Set(WebCommands.of(pageActions()).map(command => command.id))
    const unnamed = scenarios.flatMap(({ label, rows }) =>
      rows.filter(row => !declared.has(row.command.id)).map(row => `${label}: ${row.key} names ${row.command.id}, which is not a command`),
    )
    assert.deepEqual(unnamed, [], 'a palette row runs the page’s controller command by id, never an action of its own')
    // A row that names one of the page's verbs carries the command that verb binds to: the row and the tool agree.
    const mismatched = scenarios.flatMap(({ label, rows }) =>
      rows.flatMap(row => {
        if (row.action._tag !== 'Page') return []
        const bound = WebCommands.binding(row.action.name, row.action.input)
        return typeof bound === 'string' || bound.id === row.command.id
          ? []
          : [`${label}: ${row.key} runs ${row.command.id} where ${row.action.name} binds ${bound.id}`]
      }),
    )
    assert.deepEqual(mismatched, [])
  })

  it('answers each key with the command the catalog binds it to, and ⌘K closes the palette it opened', () => {
    const actions = pageActions()
    const declared = new Set(WebCommands.of(actions).map(command => command.id))
    const closed = initial()
    const opened = { ...closed, palette: { ...closed.palette, open: true } }
    for (const binding of WebCommands.keys(actions)) assert.isTrue(declared.has(binding.command), `${binding.keys} runs ${binding.command}`)
    assert.equal(WebCommands.key({ snapshot: webUiSnapshot(closed, place, 1), keys: 'Mod+K', actions })?.command, WebCommands.id('palette.open'))
    assert.equal(WebCommands.key({ snapshot: webUiSnapshot(opened, place, 1), keys: 'Mod+K', actions })?.command, WebCommands.id('overlays.dismiss'))
    assert.equal(WebCommands.key({ snapshot: webUiSnapshot(closed, place, 1), keys: 'Escape', actions }), undefined)
  })

  it('runs ⌘K and Escape through the controller, and gives the focus back to the control ⌘K was pressed in', () => {
    const opened = shell.update(initial(), ShellMessage.PressedShortcut({ keys: 'Mod+K', from: 'message-draft' })).model
    assert.isTrue(opened.palette.open)
    assert.equal(opened.paletteFocus, 'message-draft')
    assert.isNull(opened.pageRun)
    assert.isFalse(shell.update(opened, ShellMessage.PressedShortcut({ keys: 'Mod+K', from: '' })).model.palette.open)
    assert.isFalse(shell.update(opened, ShellMessage.PressedShortcut({ keys: 'Escape', from: '' })).model.palette.open)
  })

  it('runs a row by its command id, and shows a refusal with its next step', () => {
    // `web.settingsOpensIn: overlay`: Settings is the dialog (a tab is the default).
    const overlaid = shell.update(initial(), ShellMessage.ReceivedSettingsPlacement({ opensIn: 'overlay' })).model
    const mounted = shell.update(overlaid, ShellMessage.PaletteCommandRan({ command: { id: WebCommands.id('settings.open'), input: {} } })).model
    // The first open mounts the Settings frame closed and asks it to open once it is in the page; a second run is the
    // later-open path, the one a frame already in the page takes.
    assert.isTrue(mounted.settingsShown)
    const settings = shell.update(mounted, ShellMessage.PaletteCommandRan({ command: { id: WebCommands.id('settings.open'), input: {} } })).model
    assert.isTrue(settings.settings.isOpen)
    const refused = shell.update(initial(), ShellMessage.PaletteCommandRan({ command: { id: 'page.not-a-command', input: {} } })).model
    assert.isTrue(refused.palette.open)
    assert.match(refused.palette.error, /is not a command on this web surface/u)
  })

  it('asks the agent: New thread with a draft opens the new-thread page with the text in its message box, unsent', () => {
    const asked = shell.update(
      initial(),
      ShellMessage.PaletteCommandRan({ command: { id: WebCommands.id('thread.new'), input: { draft: 'Plan the palette' } } }),
    )
    const view = asked.model.threads[asked.model.currentPanel]?.threadView
    assert.strictEqual(view?.threadId, '')
    assert.strictEqual(view?.draft, 'Plan the palette')
    assert.isFalse(asked.model.palette.open)
  })

  it('mounts a fresh body for each tool row, so a second form opens after the first', () => {
    const toolRow = (model: ShellModel, operation: string) =>
      shell.update(model, ShellMessage.PaletteCommandRan({ command: { id: WebCommands.id('palette.tool'), input: { operation } } })).model
    const first = toolRow(shell.update(initial(), ShellMessage.OpenedPalette({ from: '' })).model, 'runs.list')
    const second = toolRow(first, 'threads.create')
    assert.equal(second.palette.tool, 'threads.create')
    assert.isAbove(second.palette.revision, first.palette.revision, 'the palette body is keyed by its revision: a repeated one keeps the old body')
  })

  it('records the same log for a palette row and the WebMCP call that stands for it', async () => {
    const ids = [
      { id: WebCommands.id('palette.open'), input: {} },
      { id: WebCommands.id('settings.open'), input: {} },
    ]
    const palette = await Effect.runPromise(recordsAs(ids, 'human'))
    const webmcp = await Effect.runPromise(recordsAs(ids, 'agent'))
    assert.deepEqual(
      palette.map(record => ({ id: record.id, input: record.input, outcome: record.outcome, before: record.revisionBefore, after: record.revisionAfter })),
      webmcp.map(record => ({ id: record.id, input: record.input, outcome: record.outcome, before: record.revisionBefore, after: record.revisionAfter })),
    )
    // And both replay: a fresh controller reproduces each log call for call, caller included.
    const paletteReplay = await Effect.runPromise(replayLog({ controller: await Effect.runPromise(controller()), records: palette }))
    const webmcpReplay = await Effect.runPromise(replayLog({ controller: await Effect.runPromise(controller()), records: webmcp }))
    assert.deepEqual(paletteReplay, { _tag: 'Matched', calls: ids.length, revision: ids.length })
    assert.deepEqual(webmcpReplay, paletteReplay)
  })
})

/** A controller over one shell page: the real commands, the real actions, and the shell's own update. */
const controller = (): Effect.Effect<UiController> =>
  Effect.sync(() => {
    let model = initial()
    return { model: () => model, dispatch: (message: ShellMessage) => (model = shell.update(model, message).model) }
  }).pipe(
    Effect.flatMap(shell =>
      makeWebUiController({
        model: shell.model,
        url: () => 'http://127.0.0.1:7340/',
        commands: () => WebCommands.of(pageActions()),
        action: name => pageActions().find(action => action.name === name),
        messages: ShellMessage,
        dispatch: messages => Effect.sync(() => messages.forEach(shell.dispatch)),
      }),
    ),
  )

/** One command per entry, run by a person or by a WebMCP caller: the controller's log is what a replay compares. */
const recordsAs = (calls: ReadonlyArray<{ readonly id: string; readonly input: Readonly<Record<string, never>> }>, caller: 'human' | 'agent') =>
  Effect.gen(function* () {
    const page = yield* controller()
    for (const call of calls) {
      yield* page.run(call.id, call.input, caller === 'agent' ? { _tag: 'agent', name: 'webmcp' } : { _tag: 'human' }).pipe(Effect.exit)
    }
    yield* page.settled()
    return yield* page.records()
  })
