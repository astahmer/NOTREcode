import { pageCode } from '@notrecode/web-plugin/page-part'
import { resolveSlot } from '@notrecode/runtime-contracts/slot-order'
import { createRegistry, slotItemKey } from '@notrecode/docklayout/ui/body'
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

/**
 * The page's one registry of panel kinds and slot items: the shell's own kinds and what plugins contribute once
 * connected. The entry mounts the root on it; the shell actions and the WebMCP glue read the kinds it holds when they
 * list them. A slot item stands aside while the page serves the control it stands in for (`SlotItem.unlessServed`: the
 * solo Share on a home that shares).
 */
export const pageRegistry: ShellRegistry = createRegistry({ servesAny: pageOperations.servesAny })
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

/**
 * The page's slots as a view reads them, built over one registry: an item draws for `params` when its `when` holds and an
 * enabled plugin serves every operation it `requires`; `declared` answers them all, so a view that supplies its own
 * fallback (the settings form) reads what a kind declares. One implementation for the shell and the tests that drive a
 * form.
 */
export const pageSlotSource = (registry: ShellRegistry): SlotSource => {
  /** The order of each list of items the registry handed out: it hands out the same one until something registers. */
  const orders = new WeakMap<ReturnType<ShellRegistry['slotItems']>, ReturnType<ShellRegistry['slotItems']>>()
  const ordered = (slot: string) => {
    const items = registry.slotItems(slot)
    const known = orders.get(items)
    if (known !== undefined) return known
    const made = resolveSlot(items).ordered
    orders.set(items, made)
    return made
  }
  /** The slot's items that hold for `params`, in their declared order, whether or not their operations are served. */
  const settled = (slot: string, params: Readonly<Record<string, string>>) =>
    ordered(slot)
      .filter(item => slotWhenHolds({ when: item.when, params }))
      .map(item => ({ id: item.id, requires: item.requires, fallback: item.fallback }))
  return {
    ordered: (slot, params) => settled(slot, params).filter(item => pageOperations.serves(item.requires)),
    declared: settled,
    load: (slot, id) => registry.load(slotItemKey({ slot, id })),
    version: registry.version,
    subscribe: registry.subscribe,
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

// The buttons plugins put in a fenced code block's bar, by the block's language.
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
