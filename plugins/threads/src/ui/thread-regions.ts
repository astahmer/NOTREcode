import type { UiContribution } from '@notrecode/runtime-contracts/ui'

/**
 * The thread panel's regions as slots (golden rule 1, VISION 1.30 and 10.56): the panel draws its header, its body, its
 * composer and the composer's control row through `resolveSlot`, its own content one core item in each, so a plugin
 * reorders (`before`/`after`), extends or replaces (`replace`) any of them from `ui.contributions` alone and the panel's
 * view never learns which.
 *
 * The names are the panel's own, not the shell's: a thread panel is drawn once per tab, and each of its regions twice on
 * one page (two tabs). The shell passes the panel and the thread as the region's instance key (`shell-view.ts`), so two
 * tabs keep their own plugin items' state.
 */

/** The regions, by the name a plugin says in `contributeUi`: `thread.<part>`. */
export const ThreadRegions = {
  header: 'thread.header',
  body: 'thread.body',
  composer: 'thread.composer',
  /**
   * The composer card's attachment row, above the draft (DSH's): the files the person attached (`core:files`) and what
   * a plugin attaches beside them (the annotations' chip).
   */
  composerAttachments: 'thread.composer.attachments',
  /** Inside the composer's form, after its field: an item that binds the field (the drafts plugin's shared draft). */
  composerBinder: 'thread.composer.binder',
  /** The composer card, above its field: what an item says about the words being typed (the names plugin's drawer). */
  composerLead: 'thread.composer.lead',
  /** The composer card's control row, start group: attach, plan mode, the folder chip, then plugin controls (an agent preset). */
  composerStart: 'thread.composer.start',
  /** The composer card's control row, end group: the model and effort picker, the context ring, Send. */
  composerEnd: 'thread.composer.end',
  /**
   * DSH's stack above the composer card, top to bottom (owner round 5): the Working row with the jobs and subagents still
   * working, the goal, the triggers plugin's automations (300), then the queue on the card; the plan's steps are a plugin's item.
   */
  composerDock: 'thread.composer.dock',
  /**
   * The Working line (subagents round 4: one running line, "Working 7s · 3 subagents, 1 running ↗"): agent-loop's
   * Working row, then what else the running turn keeps at work. Drawn only while a turn works; `runId` is that turn.
   * It has no core item.
   */
  composerWorking: 'thread.composer.working',
  /**
   * DSH's meter line under the composer card: what the thread has run and cost so far (the usage plugin's Thread statistics
   * and Token usage), after the open thread's settings on a wide page (`threadControls`): its folder and auto-retry.
   */
  composerMeter: 'thread.composer.meter',
  /**
   * The new-thread page's start bar under the composer card (t3code's run context, DSH's own workspace): the folder, where
   * the thread works in it, and the machine it runs on. A thread that exists draws none: it never moves.
   */
  start: 'thread.start',
  /** The turn rail on the panel's right edge (DSH's minimap): one mark per message a person sent. */
  rail: 'thread.rail',
  /** Replay mode's dock, in the composer's place while the thread replays: the scrubber. */
  replay: 'thread.replay',
  /**
   * The context column beside the conversation on a wide pane (owner round 39, t3code's and Claude's right-side cards):
   * the cards plugins declare (`ContextCard`), drawn by its core item; a plugin may stand in for it or add beside it.
   */
  context: 'thread.context',
} as const
export type ThreadRegions = typeof ThreadRegions

/** One region's name: what `data-ui-region` carries and what a plugin fills. */
export type ThreadRegionName = ThreadRegions[keyof ThreadRegions]

/** The slot params only some regions take. */
type ThreadRegionExtra = { readonly runId: string; readonly panel: string } | { readonly panel: string } | Readonly<Record<never, string>>

/**
 * What the shell adds to a region's input beside the thread and the agent (`shell-view.ts`; the slots declare them,
 * `packages/runtime-contracts/src/ui.ts`): the dock and the Working line take the `panel` that draws them, which their
 * strips keep their fold for (`StripFold`), and the Working line the turn it draws (`runId`). The meter line takes the
 * `panel` too: its jump list lists the turns that panel's own rail drew, so two tabs on one thread list their own. Every
 * other region takes the thread and the agent only. Where the context column stands is for the dock items' `when`, out of
 * their params.
 */
export const threadRegionExtra = (input: { readonly name: ThreadRegionName; readonly runId: string; readonly panel: string }): ThreadRegionExtra => {
  if (input.name === ThreadRegions.composerWorking) return { runId: input.runId, panel: input.panel }
  return input.name === ThreadRegions.composerDock || input.name === ThreadRegions.composerStart || input.name === ThreadRegions.composerMeter
    ? { panel: input.panel }
    : {}
}

/**
 * DSH's `conversation.input.overlay` (owner round 35, item 7): the popover hanging above the focused composer card. It has
 * no core item and draws nothing at rest: `page.composer.popover { item }` names the one item drawn, which declares
 * `when: [{ param: 'popover', equals: <its id> }]`, so the draft stays where it is while a plugin's quick panel is open.
 */
export const composerPopoverSlot = 'thread.composer.popover'

/**
 * One core item: the panel's own content in a region, as a slot item with no source (the panel draws it by id), so a
 * plugin item orders against it or replaces it.
 */
type ThreadSlotItem = Omit<Extract<UiContribution, { readonly _tag: 'SlotItem' }>, 'source'>

const coreItem = (slot: ThreadRegionName, id: string, rank: number, when?: ThreadSlotItem['when'], folds?: boolean): ThreadSlotItem => ({
  _tag: 'SlotItem',
  plugin: 'core',
  slot,
  id,
  rank,
  ...(when === undefined ? {} : { when }),
  ...(folds === undefined ? {} : { folds }),
})

/**
 * The `scope` a region's `when` carries: `draft` on a new thread's page until its first send. An item that only a thread
 * with turns can fill declares `threadOnly`, so a new tab neither draws it nor loads its code.
 */
export const threadScope = { param: 'scope', draft: 'draft' } as const

const threadOnly: ThreadSlotItem['when'] = [{ param: threadScope.param, not: threadScope.draft }]

/**
 * Where an open thread's settings stand (`when` only, owner 2026-12-31): on a wide page the folder, the approval mode and
 * auto-retry sit on the meter line under the card, beside the turns, steps and cache hit, so the card's row keeps the
 * draft's own controls. A phone, whose meter line folds behind ⋯, and a new thread, which has no meter line yet, keep
 * them in the row.
 */
export const threadControls = { param: 'controls', meter: 'meter' } as const

const inRow: ThreadSlotItem['when'] = [{ param: threadControls.param, not: threadControls.meter }]
const onMeter: ThreadSlotItem['when'] = [{ param: threadControls.param, equals: threadControls.meter }]

/**
 * The panel's own content, as the items it stands in for. `rank` is the order the panel draws them in: the lead control,
 * the plugins' lead chips, the title, the budget and goal chips, the plugins' actions and the run state in the header; the first-run card and the
 * landing list above the timeline, the run's card; the composer card, whose control row
 * is two regions of its own (attach and plan mode at the start, the model, the context ring and Send at the end).
 */
export const threadCoreItems: ReadonlyArray<ThreadSlotItem> = [
  // DSH's top bar starts with what the thread is doing (plan progress, ports): the `thread.header.lead` slot.
  coreItem(ThreadRegions.header, 'core:back', 100),
  coreItem(ThreadRegions.header, 'core:lead-actions', 200),
  coreItem(ThreadRegions.header, 'core:title', 300),
  coreItem(ThreadRegions.header, 'core:actions', 500),
  coreItem(ThreadRegions.header, 'core:run-state', 600),
  // Replay this thread (`page.thread.replay`): the history as a timeline, pressed while it replays.
  coreItem(ThreadRegions.header, 'core:replay', 650),
  // The thread's own panels (owner 2026-12-07, VS Code's editor title actions): each view declaring `threadLauncher`.
  coreItem(ThreadRegions.header, 'core:launchers', 660),
  // DSH's top bar ends with the right panel's toggle (owner round 4, r4-img8).
  coreItem(ThreadRegions.header, 'core:trail', 700),
  coreItem(ThreadRegions.body, 'core:landing', 100),
  coreItem(ThreadRegions.body, 'core:onboarding', 200),
  // A side chat's first line: up to when it knows its thread, and the way to the messages the two share.
  coreItem(ThreadRegions.body, 'core:shared', 250, threadOnly),
  coreItem(ThreadRegions.body, 'core:timeline', 300, threadOnly),
  coreItem(ThreadRegions.body, 'core:run-control', 400, threadOnly),
  // The request the run is parked on (an approval, a question), whole, on the composer whatever the messages show.
  coreItem(ThreadRegions.composer, 'core:request', 50, threadOnly),
  coreItem(ThreadRegions.composer, 'core:notices', 100),
  coreItem(ThreadRegions.composer, 'core:composer', 200),
  // A person who may not send reads one line in the card's place; a plugin may stand in for it (the Comment bar).
  coreItem(ThreadRegions.composer, 'core:reader', 300),
  coreItem(ThreadRegions.composerAttachments, 'core:files', 100),
  coreItem(ThreadRegions.composerStart, 'core:attach', 100),
  coreItem(ThreadRegions.composerStart, 'core:plan', 200),
  // The thread's own auto-retry after a quota reset: a tick the row keeps, beside plan mode.
  {
    ...coreItem(ThreadRegions.composerStart, 'core:quota', 250, inRow),
    title: 'Auto-retry',
    destinations: [{ slot: ThreadRegions.composerMeter, title: 'footer under the message box' }],
    hideable: { peer: { slot: ThreadRegions.composerMeter, id: 'core:quota' } },
  },
  // t3code's folder chip, quiet: where an open thread runs (a new thread picks it in the start bar).
  {
    ...coreItem(ThreadRegions.composerStart, 'core:folder', 300, inRow),
    title: 'Folder',
    destinations: [{ slot: ThreadRegions.composerMeter, title: 'footer under the message box' }],
    hideable: { peer: { slot: ThreadRegions.composerMeter, id: 'core:folder' } },
  },
  // Status: the rows folded into the thread's one line, reachable when there is no line too.
  coreItem(ThreadRegions.composerStart, 'core:status', 350, threadOnly),
  // Your messages, where `web.threadMarksPlace` puts it in the box's row: the list icon and how many messages it holds,
  // after the row's last control (owner, 2026-12-27: the button above the box "taking a whole row kinda annoys me"). It is
  // an item like the row's others, so `web.regions` hides or orders it with them.
  coreItem(ThreadRegions.composerStart, 'core:messages', 400, threadOnly),
  // DSH's order (owner round 5): more actions, the model (the models plugin's seat, rank 200), the tool running now, the
  // context ring, the send seat.
  coreItem(ThreadRegions.composerEnd, 'core:more', 100),
  coreItem(ThreadRegions.composerEnd, 'core:context', 400),
  coreItem(ThreadRegions.composerEnd, 'core:send', 500),
  // The dock's own rows fold into the thread's one line, as the plugins' do (`SlotItem.folds`).
  // The settings the row gives up on a wide page (`threadControls`): the folder first, then auto-retry; the approval
  // mode's chip goes between them and the usage readings close the line.
  {
    ...coreItem(ThreadRegions.composerMeter, 'core:folder', 100, onMeter),
    title: 'Folder',
    destinations: [{ slot: ThreadRegions.composerStart, title: 'message box' }],
    hideable: { peer: { slot: ThreadRegions.composerStart, id: 'core:folder' } },
  },
  {
    ...coreItem(ThreadRegions.composerMeter, 'core:quota', 300, onMeter),
    title: 'Auto-retry',
    destinations: [{ slot: ThreadRegions.composerStart, title: 'message box' }],
    hideable: { peer: { slot: ThreadRegions.composerStart, id: 'core:quota' } },
  },
  coreItem(ThreadRegions.composerDock, 'core:live', 100, undefined, true),
  coreItem(ThreadRegions.composerDock, 'core:queue', 400, undefined, true),
  // A narrow pane's one line of the context column, right above the card (DeepSeek Flash's round 2 status strip).
  coreItem(ThreadRegions.composerDock, 'core:context', 500, undefined, true),
  coreItem(ThreadRegions.start, 'core:project', 100),
  // Where it works (in the folder or a new workspace from a base) and the machine it runs on.
  coreItem(ThreadRegions.start, 'core:where', 200),
  coreItem(ThreadRegions.rail, 'core:rail', 100),
  coreItem(ThreadRegions.replay, 'core:scrubber', 100),
  coreItem(ThreadRegions.context, 'core:context', 100),
]
