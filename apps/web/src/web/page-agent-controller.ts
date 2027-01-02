import { slotCatalog } from '@notrecode/runtime-contracts/slot-catalog'
import { Regions } from './shell/regions.ts'
import { StatusItems } from './shell/status-items.ts'
import type { PageController } from '@notrecode/webmcp/web/page-agent'
import { Effect, type Schema } from 'effect'
import type { ShellRegistry } from './shell/shell-layout.ts'
import type { ShellMessage, ShellMessages, ShellModel } from './shell/shell-model.ts'
import { ShellRead } from './shell/shell-read.ts'
import { SideChatKey } from './shell/side-chat-state.ts'
import { shellPageActions } from './page-actions.ts'
import { pageActions } from './shell-actions.ts'
import { WebCommands } from './ui-control/commands.ts'
import { makeWebUiController } from './ui-control/controller.ts'

/** What `page.state` reports: what the user sees, never drafts, tokens or message bodies. */
const stateOf = (model: ShellModel, renderRevision: number, registry: ShellRegistry) => {
  const layout = model.panels.layout
  const tab = ShellRead.currentTab(model)
  const side = ShellRead.sideOf(model, tab)
  return {
    /**
     * Monotonic renders seen: every Model change moves it, so a caller can wait for the next one instead of sleeping.
     * It is not the frame's `revision`, which counts the commands the controller applied.
     */
    renderRevision,
    connection: model.status,
    // `sideChat`: the side chat open beside that thread (`''`: none), and whether the cursor is in it.
    thread: { panel: tab, threadId: ShellRead.tabThreadId(model), sideChat: side?.threadId ?? '', inSideChat: SideChatKey.is(model.currentPanel) },
    overlays: {
      palette: model.palette.open,
      picker: model.seatPopover !== '',
      settings: model.settings.isOpen,
      quickActions: model.quickActions.open,
    },
    layout: {
      focusedGroup: layout.active,
      // Which menu is open (`menu:<group>`, `tabs:<group>`) and whether the phone layout is the one showing.
      menu: model.panels.menu,
      phone: model.panels.phone,
      maximized: layout.maximized,
      floating: layout.floating.map(floating => floating.group),
      groups: Object.values(layout.groups)
        .slice(0, 32)
        .map(group => ({
          id: group.id,
          active: group.active,
          panels: group.panels.slice(0, 32).flatMap(id => {
            const panel = layout.panels[id]
            return panel === undefined ? [] : [{ id, kind: panel.kind }]
          }),
        })),
    },
    kinds: registry
      .kinds()
      .slice(0, 128)
      // `params` names what `page.layout.open` fills from the focused thread; `instanceKey` the param one tab is per
      // (`threadId` for a thread tab), so an agent knows which kinds show one thread.
      .map(kind => ({ id: kind.id, title: kind.title, multiple: kind.multiple ?? true, params: kind.params ?? [], instanceKey: kind.instanceKey ?? null })),
    parts: slotCatalog.flatMap(({ name }) =>
      Regions.parts(registry, name).map(entry => ({
        slot: name,
        item: entry.id,
        title: entry.title ?? entry.id,
        hideable: entry.hideable !== undefined,
        mode: Regions.viewMode(model.regionLayout, entry),
        viewModes: (entry.viewModes ?? []).map(({ id, title }) => ({ id, title })),
        destination: Regions.destination(registry, model.regionLayout, entry),
        destinations: Regions.destinations(registry, entry).map(({ slot, title }) => ({ slot, title })),
        hidden: StatusItems.isHidden(model.regionLayout[name], entry),
      })),
    ),
    partMenu: model.partMenu,
    plugins: model.enabledPlugins.slice(0, 128),
    walkthrough:
      model.walkthrough === null
        ? null
        : { id: model.walkthrough.id, panel: model.walkthrough.panel, step: model.walkthrough.step + 1, total: model.walkthrough.steps.length },
  }
}

/** The page actions and controller an agent's requests run through: loaded with the tab's first agent request. */
export const pageAgentController = (options: {
  readonly messages: ShellMessages
  readonly model: () => ShellModel
  readonly registry: ShellRegistry
  readonly dispatch: (messages: ReadonlyArray<ShellMessage>) => Effect.Effect<void>
}): Effect.Effect<PageController<ShellMessage>> =>
  makeWebUiController({
    model: options.model,
    url: () => globalThis.location.href,
    commands: () => WebCommands.of(pageActions()),
    action: name => pageActions().find(candidate => candidate.name === name),
    messages: options.messages,
    dispatch: options.dispatch,
  }).pipe(
    Effect.map((controller): PageController<ShellMessage> => ({
      actions: () => shellPageActions(options.messages, options.model),
      /**
       * What an agent reads: the page's summary, and the typed frame (`UiSnapshot`) the controller last published --
       * place, overlays, focus, rows, `composerLength` and the revision a command moved to, never the text on screen.
       */
      state: (renderRevision: number): Schema.Json => ({
        ...stateOf(options.model(), renderRevision, options.registry),
        frame: Effect.runSync(controller.snapshot()),
      }),
      run: call =>
        controller.run(call.id, call.input, { _tag: 'agent', name: 'webmcp' }).pipe(
          Effect.mapError(refused => `${refused.message} ${refused.hint}`),
          Effect.asVoid,
        ),
    })),
  )
