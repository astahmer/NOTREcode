import { pageCode } from '@notrecode/web-plugin/page-part'
import { resolveSlot } from '@notrecode/runtime-contracts/slot-order'
import { slotCatalog } from '@notrecode/runtime-contracts/slot-catalog'
import { createRegistry, type Registry, slotItemKey } from '@notrecode/docklayout/ui/body'
import { slotWhenHolds } from '@notrecode/runtime-contracts/slot-when'
import { pageMenuItems } from '@notrecode/web-plugin/menu-items'
import { pagePanels } from '@notrecode/web-plugin/page-panels'
import { pageApprovalViews } from '@notrecode/web-plugin/approval-views'
import { pageCodeBlockActions } from '@notrecode/web-plugin/code-block-actions'
import { pagePathOpeners } from '@notrecode/web-plugin/path-openers'
import { pageSettingsFixes } from '@notrecode/web-plugin/settings-fix'
import { pageOperations, pageSlots, pageThemeDecorations, pageToolViews, pageTurns, type SlotSource } from '@notrecode/web-plugin/page-sources'
import { pageRegistry as pluginPageRegistry } from '@notrecode/web-plugin/page-registry'
import { agentReads, type AgentReads } from '@notrecode/web-plugin/agent-reads'
import { loadChunkOnce } from '@notrecode/web-plugin/chunk-load'
import { Effect, Stream, Struct } from 'effect'
import { provideAttachmentReads } from './attachment-reads.ts'
import { provideFleetLink } from './fleet-link.ts'
import { ShellLayout, shellKinds, type ShellRegistry } from './shell-layout.ts'
import { type SlotRegions, slotRegions } from './slot-regions.ts'

/**
 * The registry with its page commands and menu entries filtered by `requires`: one whose operations `serves` does not
 * answer is left out (Share from here with share-links off). The registry it wraps is unchanged.
 */
export const withRequires = <R>(registry: Registry<R>, serves: (requires: ReadonlyArray<string> | undefined) => boolean): Registry<R> => ({
  ...registry,
  pageCommands: () => registry.pageCommands().filter(command => serves(command.requires)),
  menuItems: () => registry.menuItems().filter(item => serves(item.requires)),
})

/**
 * The page's one registry of panel kinds and slot items: the shell's own kinds and what plugins contribute once
 * connected. The entry mounts the root on it; the shell actions and the WebMCP glue read the kinds it holds when they
 * list them. A slot item stands aside while the page serves the control it stands in for (`SlotItem.unlessServed`: the
 * solo Share on a home that shares).
 */
export const pageRegistry: ShellRegistry = withRequires(createRegistry({ servesAny: pageOperations.servesAny }), pageOperations.serves)
ShellLayout.registerKinds(pageRegistry)

// What a plugin's view may offer to open (the new tab's launcher, from the same offers the rail `+` lists), after the
// thread tab as New thread. The shell's descriptions and the offers policy load with the list, never with the first paint.
pagePanels.provide(() =>
  Promise.all([import('./view-descriptions.ts'), import('@notrecode/web-plugin/panel-offers')]).then(([{ viewDescriptions }, { PanelOffers }]) =>
    [...pageRegistry.kinds().filter(kind => kind.id === shellKinds.thread), ...PanelOffers.of(pageRegistry.kinds())].map(kind => ({
      kind: kind.id,
      title: kind.id === shellKinds.thread ? 'New thread' : PanelOffers.title(kind),
      ...Struct.pick(kind, ['icon', 'plugin', 'badge', 'keywords', 'project']),
      description: kind.description ?? viewDescriptions.get(kind.id),
    })),
  ),
)

/** The items a view draws itself in each slot, by slot: a plugin item may stand in for one of them (`replace`). */
const catalogItems = new Map(slotCatalog.flatMap(entry => (entry.items === undefined ? [] : [[entry.name, entry.items] as const])))

/**
 * The page's slots as a view reads them, built over one registry: an item draws for `params` when its `when` holds and an
 * enabled plugin serves every operation it `requires`; `declared` answers them all, so a view that supplies its own
 * fallback (the settings form) reads what a kind declares. One implementation for the shell and the tests that drive a
 * form.
 */
export const pageSlotSource = (registry: ShellRegistry, regions: SlotRegions = slotRegions): SlotSource => {
  /** The order of each list of items the registry handed out: it hands out the same one until something registers. */
  const orders = new WeakMap<ReturnType<ShellRegistry['slotItems']>, ReturnType<ShellRegistry['slotItems']>>()
  /**
   * The slot's settled items. A view's own items (the slot catalog's `items`) settle with them, so a plugin item that
   * `replace`s one stands in for it instead of being dropped as naming nothing; the view's own are left out of the answer,
   * which `replaced` reports.
   */
  const ordered = (slot: string) => {
    const items = registry.slotItems(slot)
    const known = orders.get(items)
    if (known !== undefined) return known
    const own = (catalogItems.get(slot) ?? []).map(item => ({ id: item.id, rank: item.rank }))
    const plugins = new Map(items.map(item => [item.id, item]))
    const made = resolveSlot([...own, ...items]).ordered.flatMap(item => {
      const plugin = plugins.get(item.id)
      return plugin === undefined ? [] : [plugin]
    })
    orders.set(items, made)
    return made
  }
  /** The slot's items that hold for `params`, in their declared order, whether or not their operations are served. */
  const settled = (slot: string, params: Readonly<Record<string, string>>) => {
    const hidden = regions.hidden(slot)
    return ordered(slot)
      .filter(item => !hidden.has(item.id) && slotWhenHolds({ when: item.when, params }))
      .map(item => ({ id: item.id, title: item.title, requires: item.requires, fallback: item.fallback, ...(item.silent === true ? { silent: true } : {}) }))
  }
  return {
    ordered: (slot, params) => settled(slot, params).filter(item => pageOperations.serves(item.requires)),
    replaced: (slot, params) => {
      const own = new Set((catalogItems.get(slot) ?? []).map(item => item.id))
      return ordered(slot).flatMap(item =>
        item.replace !== undefined && own.has(item.replace) && slotWhenHolds({ when: item.when, params }) && pageOperations.serves(item.requires)
          ? [item.replace]
          : [],
      )
    },
    declared: settled,
    load: (slot, id) => registry.load(slotItemKey({ slot, id })),
    // A region change redraws the slots as a registration does: both counters only grow, so their sum does too.
    version: () => registry.version() + regions.version(),
    subscribe: listener => {
      const fromRegistry = registry.subscribe(listener)
      const fromRegions = regions.subscribe(listener)
      return () => {
        fromRegistry()
        fromRegions()
      }
    },
  }
}

pageSlots.provide(pageSlotSource(pageRegistry))

/** What the slots of the parts a message carries start with (`timeline.part:<kind>`). */
const partSlot = 'timeline.part:'

// What a plugin's view reads of the same registry without importing the layout type (`@notrecode/web-plugin/page-registry`):
// whether a slot holds an item it must draw, and how a tool's row draws. The thread panel reads it after 4f-panel.
pluginPageRegistry.provide({
  hasItems: slot => pageRegistry.slotItems(slot).length > 0,
  groups: slot => pageRegistry.slotItems(slot).some(item => item.group === true),
  kindOfText: text => {
    const slot = pageRegistry.slotOfText(text)
    return slot?.startsWith(partSlot) === true ? slot.slice(partSlot.length) : undefined
  },
  toolView: pageRegistry.toolView,
  composerCommand: pageRegistry.composerCommand,
  settingsSections: pageRegistry.settingsSections,
  kinds: pageRegistry.kinds,
  registerSlotItem: item => pageRegistry.registerSlotItem(item),
  version: pageRegistry.version,
  subscribe: pageRegistry.subscribe,
})

// The entries plugins add to a context menu, which a plugin's own menu (a thread row's) lists after its entries.
pageMenuItems.provide(pageRegistry.menuItems)

// What opens a workspace file an answer links to: the plugins' openers, highest priority first.
pagePathOpeners.provide(pageRegistry.pathOpeners)

// The buttons plugins put in a fenced code block's bar, by the block's language. A `local` one is drawn only once its own
// plugin's page code answered (`pageCodeBlockActions.answer`): the shell names no plugin and asks nothing by name.
pageCodeBlockActions.provide(pageRegistry.codeBlockActions)

// The answers a run waiting on a tool offers in place of Approve and Reject, by the tool it waits on.
pageApprovalViews.provide({ views: pageRegistry.approvalViews, subscribe: pageRegistry.subscribe })

// The Settings sections a plugin's view offers as the fix for a failure (`SettingsSection.fixes`), live.
pageSettingsFixes.provide({ sections: pageRegistry.settingsSections, subscribe: pageRegistry.subscribe })

// The view a tool declares (`ToolView`): what a run card reads of the call it waits on.
pageToolViews.provide(pageRegistry.toolView)

// The turns a plugin's thread list follows, read from `agent.events` only once a view subscribes.
pageTurns.provide(() => Stream.unwrap(pageCode(() => import('./turn-steps.ts')).pipe(Effect.map(module => module.turnSteps))))

// The theme cards' previews read the generated decorations table, which only the shell carries.
pageThemeDecorations.provide(() => import('../theme-decorations.gen.ts').then(module => module.themeDecorations))

// What a plugin's panel reads of the plugins that depend on `threads` itself (`fleet-link`, `agent-reads`,
// `attachment-reads`): the panel moves into `plugins/threads` (`4f-panel`), so the page names these views once at boot,
// as it names the registry above.
provideFleetLink()
provideAttachmentReads()

// The agent loop's and AI accounts' contracts load with the panel's first call, not with the entry (index.html preloads
// the chunk, so a new thread's agent and model read it without a round trip of their own). `loadChunkOnce` keeps the views
// the chunk loaded and drops a load that failed, so a read after a short drop asks for the chunk again.
const agentReadViews = loadChunkOnce(pageCode(() => import('./agent-reads.ts')).pipe(Effect.map(module => module.agentReadViews)))
const views = <A, E>(read: (loaded: AgentReads) => Effect.Effect<A, E>) => Effect.flatMap(agentReadViews, read)
agentReads.provide({
  run: (client, input, options) => views(loaded => loaded.run(client, input, options)),
  prompt: (client, input, options) => views(loaded => loaded.prompt(client, input, options)),
  steer: (client, input, options) => views(loaded => loaded.steer(client, input, options)),
  interrupt: (client, input) => views(loaded => loaded.interrupt(client, input)),
  backgroundCommands: (client, input) => views(loaded => loaded.backgroundCommands(client, input)),
  deliver: (client, input) => views(loaded => loaded.deliver(client, input)),
  events: (client, input, options) => Stream.unwrap(Effect.map(agentReadViews, loaded => loaded.events(client, input, options))),
  agents: (client, input) => views(loaded => loaded.agents(client, input)),
  ofThread: (client, input) => views(loaded => loaded.ofThread(client, input)),
  accounts: client => views(loaded => loaded.accounts(client)),
  queue: {
    list: (client, input) => views(loaded => loaded.queue.list(client, input)),
    find: (client, input) => views(loaded => loaded.queue.find(client, input)),
    add: (client, input, options) => views(loaded => loaded.queue.add(client, input, options)),
    move: (client, input) => views(loaded => loaded.queue.move(client, input)),
    remove: (client, input) => views(loaded => loaded.queue.remove(client, input)),
    send: (client, input) => views(loaded => loaded.queue.send(client, input)),
    sendAll: (client, input) => views(loaded => loaded.queue.sendAll(client, input)),
    pause: (client, input) => views(loaded => loaded.queue.pause(client, input)),
    resume: (client, input) => views(loaded => loaded.queue.resume(client, input)),
    transfer: (client, input) => views(loaded => loaded.queue.transfer(client, input)),
  },
})
