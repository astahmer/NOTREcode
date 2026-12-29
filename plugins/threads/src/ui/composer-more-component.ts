import { Command, Component, Mount, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Menu } from '@notrecode/web-plugin/menu'
import type { ComposerCommand } from '@notrecode/runtime-contracts/ui'
import { uiContributions } from '@notrecode/runtime-contracts/ui-contribution'
import { Effect, Queue, Record, Schema, Stream } from 'effect'
import { classes, popupHeight } from '@notrecode/web-plugin/design'
import { css } from '@notrecode/design/css'
import { describeError } from '@notrecode/web-plugin/errors'
import { iconMasks, isMask } from '@notrecode/web-plugin/icons'
import { KernelClient } from '@notrecode/web-plugin/client'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { composerRequest } from '@notrecode/web-plugin/composer-requests'
import { folderPicker } from '@notrecode/web-plugin/folder-picker'

/**
 * DSH's more-actions menu beside the composer's model (owner round 5, r5-img7): the actions a thread's plugins offer
 * there (`ComposerCommand` with `more: true`: Ask a side question, plan mode, Saved prompts…, Rewind to an earlier
 * turn…), then the page's own Reuse your last message. A pick runs the entry's page command through the shell, as the
 * palette does, or its operation on this thread.
 */

const Entry = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  icon: Schema.String,
  section: Schema.String,
  needsThread: Schema.Boolean,
  run: Schema.Json,
})
type Entry = typeof Entry.Type

/** `folderId`: the composer's folder picker, which a tight pane folds into this menu. */
const MoreProps = Schema.Struct({ id: Schema.String, threadId: Schema.String, folderId: Schema.String })

/** The folder chip this menu stands in for while a tight pane hides it: its name, and whether it can still be chosen. */
const FoldedFolder = Schema.Struct({ name: Schema.String, choosable: Schema.Boolean })

const MoreMessage = UiSchema.TaggedEnum({
  Toggled: { open: Schema.Boolean },
  Loaded: { entries: Schema.Array(Entry) },
  /** What a narrow composer folded out of its row: the folder chip, the auto-retry tick, the context gauge, usage, Status, a plan's Approve the approval mode and Your messages. */
  Folded: {
    folder: Schema.NullOr(FoldedFolder),
    meter: Schema.NullOr(Schema.Boolean),
    quota: Schema.NullOr(Schema.Boolean),
    context: Schema.NullOr(Schema.String),
    status: Schema.Boolean,
    approve: Schema.Boolean,
    mode: Schema.NullOr(Schema.String),
    /** The works chooser's words while it is out of sight (`hidden` on a phone's New page), else `null`. */
    where: Schema.NullOr(Schema.String),
    /** The folded agent chip's words while it is out of the row (the default profile under a quiet phone setting), else `null`. */
    agent: Schema.NullOr(Schema.String),
    messages: Schema.NullOr(Schema.Number),
  },
  /** Whether the page folded any control into this menu, as it was drawn. */
  Seated: { offers: Schema.Boolean },
  ToggledUsage: { meter: Schema.Boolean },
  ToggledQuota: { quota: Schema.Boolean },
  Picked: { value: Schema.String },
  Ran: { error: Schema.String },
})

/** The page's own entry, after the plugins': the last message you sent, back in the box. */
const reuse = 'page:reuse'
/** The folder chip, folded into this menu by a tight pane (`paneTight`). */
const folderEntry = 'page:folder'
/** The usage ⓘ beside the seat chip, folded into this menu on a phone (the row has no room for it). */
const usageEntry = 'page:usage'
/** The auto-retry tick beside plan mode, folded into this menu when the composer is narrow. */
const quotaEntry = 'page:quota'
/** The context gauge beside Send, folded into this menu when the composer is narrow. */
const contextEntry = 'page:context'
/** The works chooser, out of the row while "In the folder" is the default on a phone's New page (`threads.newPageHeading`). */
const whereEntry = 'page:where'
/** The agent chip, out of the row while the thread runs the default profile under a quiet phone setting. */
const agentEntry = 'page:agent'
/** The Status button, folded into this menu on a phone while a tool runs: its clock takes the room. */
const statusEntry = 'page:status'
/** Plan mode's Approve, folded into this menu on a phone while Stop, Steer and Queue take the room. */
const approveEntry = 'page:approve-plan'
/** The approval mode chip, folded into this menu on a phone and in plan mode's narrow row. */
const modeEntry = 'page:approval-mode'
/** Your messages, folded into this menu on a phone whose row already holds every way to send, or plan mode's chip. */
const messagesEntry = 'page:messages'

/**
 * Whether the composer this menu sits in shows its folder chip, auto-retry tick and context gauge: the container
 * queries (`paneCompact`) decide on screen, and the menu reads that once as it opens, so the two never disagree. The
 * usage ⓘ is the same: a phone folds it here.
 */
const panelOf = (menuId: string): HTMLElement | null => {
  const menu = document.getElementById(menuId)
  return menu?.closest<HTMLElement>('[data-thread-panel]') ?? menu?.closest<HTMLElement>('[data-part="composer-card"]') ?? null
}

const hidden = (element: HTMLElement | null | undefined): element is HTMLElement =>
  element !== null && element !== undefined && (element.hasAttribute('hidden') || !element.checkVisibility({ visibilityProperty: true }))

/** What a panel folded into its ⋯ menu, read from its own DOM: the hidden controls and the chip in place of its picker. */
const foldedOf = (panel: HTMLElement | null) => {
  const chip = panel?.querySelector<HTMLElement>('[data-project-chip]')
  const toggle = panel?.querySelector<HTMLElement>('[data-meter-toggle]')
  const quotaButton = panel?.querySelector<HTMLElement>('[data-quota-toggle]')
  const contextButton = panel?.querySelector<HTMLElement>('[data-context-meter]')
  const whereChip = panel?.querySelector<HTMLElement>('[data-start-where]')
  const agentChip = panel?.querySelector<HTMLElement>('[data-thread-tools]')
  const meter =
    toggle === null || toggle === undefined || toggle.checkVisibility({ visibilityProperty: true }) ? null : toggle.querySelector('input')?.checked === true
  const folder =
    chip === null || chip === undefined || chip.checkVisibility({ visibilityProperty: true })
      ? null
      : { name: chip.textContent.trim(), choosable: chip.tagName === 'BUTTON' }
  const where = hidden(whereChip) && whereChip.tagName === 'BUTTON' ? whereChip.textContent.trim() : null
  const quota = hidden(quotaButton) ? quotaButton?.getAttribute('aria-pressed') === 'true' : null
  const context = hidden(contextButton) ? (contextButton?.getAttribute('data-percent') ?? '') : null
  const status = hidden(panel?.querySelector<HTMLElement>('[data-status-button]'))
  const approve = hidden(panel?.querySelector<HTMLElement>('[data-plan-approve]'))
  const agent = hidden(agentChip) ? agentChip.querySelector<HTMLElement>('[data-part="tools-label"]')?.textContent?.trim() || 'Agent' : null
  const modeChip = panel?.querySelector<HTMLElement>('[data-approval-mode-chip]')
  const mode = hidden(modeChip) ? (modeChip.getAttribute('data-approval-mode-chip') ?? '') : null
  const count = Number.parseInt(panel?.querySelector('[data-messages-count]')?.textContent ?? '', 10)
  const messages = hidden(panel?.querySelector<HTMLElement>('[data-messages-button]')) && !Number.isNaN(count) ? count : null
  return { folder, meter, quota, context, status, approve, mode, where, agent, messages }
}

const ReadFolder = Command.make('composer-more/ReadFolded', { args: { menuId: Schema.String } }, ({ menuId }) =>
  Effect.sync(() => MoreMessage.Folded(foldedOf(panelOf(menuId)))),
)

/**
 * Read as the menu mounts, so a new thread whose only entry is a folded control still draws its ⋯. It answers only
 * whether there is one: a panel still being drawn shows no control yet, so entries named from this read (Status, on a
 * phone) would leave the menu under the finger that opens it. Opening reads the entries themselves.
 *
 * A new thread is read again as its composer fills: the agent chip is another plugin's and can be drawn after this menu,
 * which would then stay away on a phone, the one way there to choose the agent.
 */
const FoldedOnMount = Mount.makeStream('ComposerMoreFolded', { args: { menuId: Schema.String } }, (element: Element, { menuId }) =>
  Stream.callback<typeof MoreMessage.Type>(queue =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const panel = element.closest<HTMLElement>('[data-thread-panel]') ?? panelOf(menuId)
        const read = () => {
          const offers = Object.values(foldedOf(panel)).some(folded => folded !== null && folded !== false)
          Queue.offerUnsafe(queue, MoreMessage.Seated({ offers }))
          return offers
        }
        const observer = new MutationObserver(() => {
          if (element.closest('[data-thread-empty="true"]') === null || read()) observer.disconnect()
        })
        if (!read() && panel !== null) observer.observe(panel, { childList: true, subtree: true, attributeFilter: ['data-agent-default'] })
        return observer
      }),
      observer => Effect.sync(() => observer.disconnect()),
    ).pipe(Effect.andThen(Effect.never)),
  ),
)

/** The folded usage ⓘ: the same checkbox press the row's toggle took, so the meter line keeps its one state. */
const ToggleUsage = Command.make('composer-more/ToggleUsage', { args: { menuId: Schema.String } }, ({ menuId }) =>
  Effect.sync(() => {
    const input = panelOf(menuId)?.querySelector<HTMLInputElement>('[data-meter-toggle] > input')
    input?.click()
    return MoreMessage.ToggledUsage({ meter: input?.checked === true })
  }),
)

/** The folded auto-retry tick: the same press the hidden chip takes. */
const ToggleQuota = Command.make('composer-more/ToggleQuota', { args: { menuId: Schema.String } }, ({ menuId }) =>
  Effect.sync(() => {
    const button = panelOf(menuId)?.querySelector<HTMLButtonElement>('[data-quota-toggle]')
    button?.click()
    return MoreMessage.ToggledQuota({ quota: button?.getAttribute('aria-pressed') === 'true' })
  }),
)

/** The folded context gauge: opens the same context sheet from its hidden anchor at the card's end. */
const OpenContext = Command.make('composer-more/OpenContext', { args: { menuId: Schema.String } }, ({ menuId }) =>
  Effect.sync(() => {
    panelOf(menuId)?.querySelector<HTMLButtonElement>('[data-context-meter]')?.click()
    return MoreMessage.Ran({ error: '' })
  }),
)

/** The folded Status button: the same press, so its overlay opens above the card. */
const OpenStatus = Command.make('composer-more/OpenStatus', { args: { menuId: Schema.String } }, ({ menuId }) =>
  Effect.sync(() => {
    panelOf(menuId)?.querySelector<HTMLButtonElement>('[data-status-button]')?.click()
    return MoreMessage.Ran({ error: '' })
  }),
)

/** The folded Your messages: the same press, so its list opens above the card as from the row. */
const OpenMessages = Command.make('composer-more/OpenMessages', { args: { menuId: Schema.String } }, ({ menuId }) =>
  Effect.sync(() => {
    panelOf(menuId)?.querySelector<HTMLButtonElement>('[data-messages-button]')?.click()
    return MoreMessage.Ran({ error: '' })
  }),
)

/** The folded Approve: the same press, so the plan's build turn starts as from the row. */
const ApprovePlan = Command.make('composer-more/ApprovePlan', { args: { menuId: Schema.String } }, ({ menuId }) =>
  Effect.sync(() => {
    panelOf(menuId)?.querySelector<HTMLButtonElement>('[data-plan-approve]')?.click()
    return MoreMessage.Ran({ error: '' })
  }),
)

/** The folded chip's entry: its picker opens where the chip sits, as a press on the chip would. */
const OpenFolder = Command.make('composer-more/OpenFolder', { args: { pickerId: Schema.String } }, ({ pickerId }) =>
  Effect.sync(() => (folderPicker.open(pickerId), MoreMessage.Ran({ error: '' }))),
)

/** The folded agent chip: the same press its unseen trigger takes, so its menu opens above the card. */
const OpenAgent = Command.make('composer-more/OpenAgent', { args: { menuId: Schema.String } }, ({ menuId }) =>
  Effect.sync(() => {
    panelOf(menuId)?.querySelector<HTMLButtonElement>('[data-thread-tools]')?.click()
    return MoreMessage.Ran({ error: '' })
  }),
)

/** The folded works chooser: opens the same sheet as a press on the chip does. */
const OpenWhere = Command.make('composer-more/OpenWhere', { args: { menuId: Schema.String } }, ({ menuId }) =>
  Effect.sync(() => {
    panelOf(menuId)?.querySelector<HTMLButtonElement>('button[data-start-where]')?.click()
    return MoreMessage.Ran({ error: '' })
  }),
)

const entryOf = (command: ComposerCommand): Entry => ({
  id: command.id,
  title: command.title,
  icon: command.icon,
  section: command.section,
  needsThread: command.needsThread === true,
  run: command.run,
})

/** The entries plugins offer in this menu, read when it opens: a plugin that turned on since is there. */
class LoadEntries extends Command.Service<LoadEntries>()('composer-more/Load', { args: {}, success: MoreMessage, mode: 'switch' }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        client.invoke(uiContributions, { evaluated: false }).pipe(
          Effect.map(entries =>
            MoreMessage.Loaded({ entries: entries.flatMap(entry => (entry._tag === 'ComposerCommand' && entry.more === true ? [entryOf(entry)] : [])) }),
          ),
          Effect.orElseSucceed(() => MoreMessage.Loaded({ entries: [] })),
        )
    }),
  )
}

const RunPayload = Schema.Union([
  Schema.TaggedStruct('Page', { command: Schema.String, input: Schema.Record(Schema.String, Schema.Json) }),
  Schema.TaggedStruct('Operation', { operation: Schema.String, input: Schema.Record(Schema.String, Schema.Json) }),
])

/** An entry's run: a page command through the shell, or its operation on this thread (`{threadId}` in its input). */
class RunEntry extends Command.Service<RunEntry>()('composer-more/Run', { args: { run: Schema.Json, threadId: Schema.String }, success: MoreMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ run, threadId }) =>
        Schema.decodeUnknownEffect(RunPayload)(run).pipe(
          Effect.flatMap((payload): Effect.Effect<unknown, unknown> => {
            if (payload._tag === 'Page') return Effect.sync(() => composerRequest({ _tag: 'RunPage', command: { id: payload.command, input: payload.input } }))
            const input = Record.map(payload.input, value => (value === '{threadId}' ? threadId : value))
            return client
              .invokeById(payload.operation, input)
              .pipe(Effect.tap(() => Effect.sync(() => composerRequest({ _tag: 'Ran', threadId, operation: payload.operation }))))
          }),
          Effect.as(MoreMessage.Ran({ error: '' })),
          Effect.catch(error => Effect.succeed(MoreMessage.Ran({ error: describeError(error) }))),
        )
    }),
  )
}

const styles = {
  positioner: css.class({ margin: 0, padding: 0, border: 0, backgroundColor: 'transparent', overflow: 'visible', outline: 'none' }),
  popup: css.class({
    display: 'flex',
    flexDirection: 'column',
    minWidth: '260px',
    padding: 0.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    backgroundColor: 'bg-raised',
    color: 'fg',
    boxShadow: 'popover',
    outline: 'none',
  }),
  entry: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1.25,
    minHeight: '32px',
    paddingInline: 1.25,
    borderRadius: 'md',
    fontSize: 'md',
    cursor: 'pointer',
    outline: 'none',
    '&[data-highlighted]': { backgroundColor: 'bg-hover' },
    '&[data-disabled]': { color: 'fg-subtle', cursor: 'default' },
    touch: { minHeight: '44px' },
  }),
  icon: css.class({ flex: 'none', color: 'fg-muted' }),
  separator: css.class({ height: '1px', marginBlock: 0.5, backgroundColor: 'border' }),
  error: css.class({ margin: 0, paddingInline: 1.25, paddingBlock: 0.75, color: 'danger-ink', fontSize: 'sm' }),
}

const MoreDef = Html.component({
  name: 'ComposerMore',
  props: MoreProps,
  model: Schema.Struct({
    open: Schema.Boolean,
    entries: Schema.Array(Entry),
    /** The plugins' entries were read once: a new thread's menu with none to offer draws no ⋯ at all. */
    loaded: Schema.Boolean,
    error: Schema.String,
    folder: Schema.NullOr(FoldedFolder),
    /** `null` when the row draws the usage ⓘ; else whether its meter line is on, as this menu's entry toggles it. */
    meter: Schema.NullOr(Schema.Boolean),
    /** `null` when the row draws the auto-retry tick; else whether this thread resumes after a quota reset. */
    quota: Schema.NullOr(Schema.Boolean),
    /** `null` when the row draws the context gauge; else its percent used (`''` when unknown). */
    context: Schema.NullOr(Schema.String),
    /** Whether the row folded its Status button here. */
    status: Schema.Boolean,
    /** Whether the row folded plan mode's Approve here. */
    approve: Schema.Boolean,
    /** `null` when the row draws the approval mode chip, or has none; else the mode it names. */
    mode: Schema.NullOr(Schema.String),
    /** The works chooser's words while it is out of sight, else `null`. */
    where: Schema.NullOr(Schema.String),
    /** The folded agent chip's words while it is out of the row, else `null`. */
    agent: Schema.NullOr(Schema.String),
    /** Whether a folded control may be waiting here: true until the page was read, so a new thread's ⋯ stays in sight. */
    offers: Schema.Boolean,
    /** The number of messages Your messages lists, when the row folded it here; `null` when the row draws it. */
    messages: Schema.NullOr(Schema.Number),
  }),
  message: MoreMessage,
})

/** DSH groups the menu: the thread's own actions, then the commands, the page's entry last. */
const sectionOrder = ['thread', 'commands', 'mcp']

const ComposerMoreNoDeps = MoreDef.make({
  // The entries are read at once too, so a new thread's composer knows whether its ⋯ has anything to offer.
  init: $ =>
    $.set({
      open: false,
      entries: [],
      loaded: false,
      error: '',
      folder: null,
      meter: null,
      quota: null,
      context: null,
      status: false,
      approve: false,
      messages: null,
      mode: null,
      where: null,
      agent: null,
      offers: true,
    }).run(LoadEntries.make()),
  update: {
    Toggled: ($, { open }) =>
      open
        ? $.evolve({ open, error: '' })
            .run(LoadEntries.make())
            .run(ReadFolder.make({ menuId: $.props.id }))
        : $.evolve({ open }),
    Loaded: ($, { entries }) => $.evolve({ entries, loaded: true }),
    Folded: ($, { folder, meter, quota, context, status, approve, messages, mode, where, agent }) =>
      $.evolve({ folder, meter, quota, context, status, approve, messages, mode, where, agent, offers: false }),
    Seated: ($, { offers }) => $.evolve({ offers }),
    ToggledUsage: ($, { meter }) => $.evolve({ meter }),
    ToggledQuota: ($, { quota }) => $.evolve({ quota }),
    Picked: ($, { value }) => {
      const closed = $.evolve({ open: false })
      if (value === folderEntry) return $.model.folder?.choosable === true ? closed.run(OpenFolder.make({ pickerId: $.props.folderId })) : closed
      if (value === whereEntry) return closed.run(OpenWhere.make({ menuId: $.props.id }))
      if (value === agentEntry) return closed.run(OpenAgent.make({ menuId: $.props.id }))
      if (value === usageEntry) return closed.run(ToggleUsage.make({ menuId: $.props.id }))
      if (value === quotaEntry) return closed.run(ToggleQuota.make({ menuId: $.props.id }))
      if (value === contextEntry) return closed.run(OpenContext.make({ menuId: $.props.id }))
      if (value === approveEntry) return closed.run(ApprovePlan.make({ menuId: $.props.id }))
      if (value === statusEntry) return closed.run(OpenStatus.make({ menuId: $.props.id }))
      // Its own menu would hang from a chip nobody sees: the panel holds the same choices.
      if (value === modeEntry)
        return closed.run(
          RunEntry.make({
            run: { _tag: 'Page', command: 'page.panel.open', input: { kind: 'approval-mode', params: { threadId: $.props.threadId } } },
            threadId: $.props.threadId,
          }),
        )
      if (value === messagesEntry) return closed.run(OpenMessages.make({ menuId: $.props.id }))
      if (value === reuse) return closed.run(RunEntry.make({ run: { _tag: 'Page', command: 'page.composer.reuse', input: {} }, threadId: $.props.threadId }))
      const entry = $.model.entries.find(each => each.id === value)
      return entry === undefined ? closed : closed.run(RunEntry.make({ run: entry.run, threadId: $.props.threadId }))
    },
    Ran: ($, { error }) => (error === '' ? $ : $.evolve({ error, open: true })),
  },
  view: (h, model) => {
    const usable = model.entries
      .filter(entry => h.props.threadId !== '' || !entry.needsThread)
      .toSorted((a, b) => sectionOrder.indexOf(a.section) - sectionOrder.indexOf(b.section))
    const folder =
      model.folder === null ? [] : [{ value: folderEntry, label: `Folder: ${model.folder.name}`, icon: 'folder', disabled: !model.folder.choosable }]
    const usage =
      model.meter === null
        ? []
        : [{ value: usageEntry, label: model.meter ? 'Hide usage of this thread' : 'Usage of this thread', icon: 'chart', disabled: false }]
    const quota =
      model.quota === null
        ? []
        : [
            {
              value: quotaEntry,
              label: model.quota ? 'Turn off auto-retry on quota reset' : 'Turn on auto-retry on quota reset',
              icon: 'clock',
              disabled: false,
            },
          ]
    const context =
      model.context === null
        ? []
        : [
            {
              value: contextEntry,
              label: model.context === '' ? 'Context window' : `Context window · ${model.context}% used`,
              icon: 'chart',
              disabled: false,
            },
          ]
    const where = model.where === null ? [] : [{ value: whereEntry, label: `Works: ${model.where}`, icon: 'folder', disabled: false }]
    const pageEntries = [
      ...(model.messages === null ? [] : [{ value: messagesEntry, label: `Your messages · ${String(model.messages)}`, icon: 'list', disabled: false }]),
      ...(model.approve ? [{ value: approveEntry, label: 'Approve the plan and build it', icon: 'check', disabled: false }] : []),
      ...(model.status ? [{ value: statusEntry, label: 'Status', icon: 'activity', disabled: false }] : []),
      ...(model.mode === null ? [] : [{ value: modeEntry, label: `Approval mode: ${model.mode}`, icon: 'shield', disabled: false }]),
      ...where,
      ...(model.agent === null ? [] : [{ value: agentEntry, label: model.agent, icon: 'bot', disabled: false }]),
      ...folder,
      ...quota,
      ...context,
      ...usage,
      ...(h.props.threadId === '' ? [] : [{ value: reuse, label: 'Reuse your last message', icon: 'copy', disabled: false }]),
    ]
    const items = [
      ...usable.map(entry => ({ value: entry.id, label: entry.title })),
      ...pageEntries.map(entry => ({ value: entry.value, label: entry.label, disabled: entry.disabled })),
    ]
    const iconOf = (name: string) => (isMask(name) ? iconMasks[name] : iconMasks.dots)
    // A new thread whose menu holds nothing (no plugin entry, its folder chip in sight) draws no ⋯: an empty menu was a
    // dead tap on a phone (owner, 2026-12-16). The folded controls are read on mount, so a control out of sight still
    // gives the menu its entry.
    const hiddenForNow = h.props.threadId === '' && model.loaded && !model.offers && items.length === 0 && !model.open
    const menu = Menu(h, {
      key: 'composer-more',
      props: { open: model.open, id: `${h.props.id}-menu`, items, side: 'top', align: 'end' },
      onEmit: {
        Picked: ({ value }) => MoreMessage.Picked({ value }),
        Highlighted: () => undefined,
        RequestedQuery: () => undefined,
        Settled: () => undefined,
        RequestedOpen: () => MoreMessage.Toggled({ open: true }),
        RequestedClose: () => MoreMessage.Toggled({ open: false }),
      },
      view: menu =>
        h.span.children(
          menu
            .trigger({ element: h.button })
            .attr('type', 'button')
            .attr('id', h.props.id)
            .attr('aria-label', 'More actions')
            .attr('data-tip', 'More actions')
            .attr('data-tip-side', 'top')
            .class(buttonClasses.iconHeader)
            .children(h.span.class(iconMasks.dots).attr('aria-hidden', 'true')),
          menu.positioner(h.div.class(styles.positioner)).children(
            menu.popup(h.div.class(classes(styles.popup, popupHeight)).attr('data-composer-more', '')).children(
              ...usable.map(entry =>
                menu
                  .item({ element: h.div, value: entry.id })
                  .class(styles.entry)
                  .attr('data-more-entry', entry.id)
                  .children(h.span.class(`${iconOf(entry.icon)} ${styles.icon}`).attr('aria-hidden', 'true'), entry.title),
              ),
              ...(pageEntries.length === 0 || usable.length === 0 ? [] : [h.div.class(styles.separator)]),
              ...pageEntries.map(entry =>
                menu
                  .item({ element: h.div, value: entry.value })
                  .class(styles.entry)
                  .attr('data-more-entry', entry.value)
                  .children(h.span.class(`${iconOf(entry.icon)} ${styles.icon}`).attr('aria-hidden', 'true'), entry.label),
              ),
              ...(model.error === '' ? [] : [h.p.class(styles.error).attr('role', 'alert').children(model.error)]),
            ),
          ),
        ),
    })
    return h.span.onMount(FoldedOnMount({ menuId: h.props.id }).pipe(Mount.map(message => message))).children(!hiddenForNow && menu)
  },
})

export const ComposerMore = ComposerMoreNoDeps.pipe(Component.provide([LoadEntries.layer, RunEntry.layer], { local: true }))
