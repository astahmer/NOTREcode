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
   * and Token usage). It has no core item: every reading on it is a plugin's.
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

/**
 * What the shell adds to a region's input beside the thread and the agent (`shell-view.ts`): the Working line takes the
 * turn it draws, which its items read from `runId` (the slot declares that param, `packages/runtime-contracts/src/ui.ts`);
 * every other region takes the thread and the agent only. The dock needs none: its items' `when` reads where the context
 * column stands, which stays out of their params.
 */
export const threadRegionExtra = (input: { readonly name: ThreadRegionName; readonly runId: string }): Record<string, string> =>
  input.name === ThreadRegions.composerWorking ? { runId: input.runId } : {}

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

const coreItem = (slot: ThreadRegionName, id: string, rank: number, when?: ThreadSlotItem['when']): ThreadSlotItem => ({
  _tag: 'SlotItem',
  plugin: 'core',
  slot,
  id,
  rank,
  ...(when === undefined ? {} : { when }),
})

/**
 * The `scope` a region's `when` carries: `draft` on a new thread's page until its first send. An item that only a thread
 * with turns can fill declares `threadOnly`, so a new tab neither draws it nor loads its code.
 */
export const threadScope = { param: 'scope', draft: 'draft' } as const

const threadOnly: ThreadSlotItem['when'] = [{ param: threadScope.param, not: threadScope.draft }]

/**
 * The panel's own content, as the items it stands in for. `rank` is the order the panel draws them in: the lead control,
 * the plugins' lead chips, the title, the budget and goal chips, the plugins' actions and the run state in the header; the first-run card and the
 * landing list above the timeline, the run's card; the composer card, whose control row
 * is two regions of its own (attach and plan mode at the start, the model, the context ring and Send at the end).
 */
export const threadCoreItems: ReadonlyArray<ThreadSlotItem> = [
  // DSH's top bar starts with what the thread is doing (plan progress, ports): the `thread.header.lead` slot.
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
  coreItem(ThreadRegions.body, 'core:timeline', 300, threadOnly),
  coreItem(ThreadRegions.body, 'core:run-control', 400, threadOnly),
  coreItem(ThreadRegions.composer, 'core:notices', 100),
  coreItem(ThreadRegions.composer, 'core:composer', 200),
  // A person who may not send reads one line in the card's place; a plugin may stand in for it (the Comment bar).
  coreItem(ThreadRegions.composer, 'core:reader', 300),
  coreItem(ThreadRegions.composerAttachments, 'core:files', 100),
  coreItem(ThreadRegions.composerStart, 'core:attach', 100),
  coreItem(ThreadRegions.composerStart, 'core:plan', 200),
  // The thread's own auto-retry after a quota reset: a tick the row keeps, beside plan mode.
  coreItem(ThreadRegions.composerStart, 'core:quota', 250),
  // t3code's folder chip, quiet: where an open thread runs (a new thread picks it in the start bar).
  coreItem(ThreadRegions.composerStart, 'core:folder', 300),
  // DSH's order (owner round 5): more actions, the model (the models plugin's seat, rank 200), the tool running now, the
  // context ring, the send seat.
  coreItem(ThreadRegions.composerEnd, 'core:more', 100),
  coreItem(ThreadRegions.composerEnd, 'core:context', 400),
  coreItem(ThreadRegions.composerEnd, 'core:send', 500),
  coreItem(ThreadRegions.composerDock, 'core:live', 100),
  coreItem(ThreadRegions.composerDock, 'core:queue', 400),
  // A narrow pane's one line of the context column, right above the card (DeepSeek Flash's round 2 status strip).
  coreItem(ThreadRegions.composerDock, 'core:context', 500),
  coreItem(ThreadRegions.start, 'core:project', 100),
  // Where it works (in the folder or a new workspace from a base) and the machine it runs on.
  coreItem(ThreadRegions.start, 'core:where', 200),
  coreItem(ThreadRegions.rail, 'core:rail', 100),
  coreItem(ThreadRegions.replay, 'core:scrubber', 100),
  coreItem(ThreadRegions.context, 'core:context', 100),
]
