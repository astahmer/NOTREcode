import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { changeSignals } from '@notrecode/web-plugin/change-signals'
import { classes, popupHeight } from '@notrecode/web-plugin/design'
import { PageDialog } from '@notrecode/web-plugin/dialog'
import { headerChip } from '@notrecode/web-plugin/header-chip'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { Menu } from '@notrecode/web-plugin/menu'
import { PageLooks } from '@notrecode/web-plugin/page-looks'
import { Layer, Match, Schema, Stream } from 'effect'
import { ApprovalMode as ModeSchema } from '../contracts.ts'
import { ApprovalModeMessage, AskConfirm, choiceOf, choices, fullAccessQuestion, LoadComposerMode, ModeSource, SetMode, sourceText } from './approval-mode.ts'

/**
 * The composer's approval mode chip (`thread.composer.start`): the mode the thread's next tool call runs under, where the
 * message is written, as Codex and Claude Code show theirs. Its menu changes the mode of this thread through the panel's
 * own Commands: Ask and Auto-edit at once, full access after the panel's confirmation.
 *
 * A thread that does not exist yet has no setting of its own, so the chip names the mode it will get — its folder's
 * project, else the installation's — and a pick there is a draft kept by the composer: it goes to the panel through
 * `ThreadSettingDrafted` and is written on the thread the first message creates, before its first turn runs, so a refused
 * write leaves the text where it is. A viewer who may not read the mode has none to change and the chip draws nothing. A
 * phone's row has no room for it: the composer's ⋯ names the mode there and opens the panel (`composer-more-component.ts`).
 */

export const ChipMessage = UiSchema.TaggedEnum({
  /** The mode was written somewhere (this chip, the panel, the CLI), or the connection is back. */
  Changed: {},
  /** The words a setting gives each mode changed (`web.modeLabels`). */
  Relabelled: { labels: Schema.Record(Schema.String, Schema.String) },
  Toggled: { open: Schema.Boolean },
  Picked: { value: Schema.String },
  /** What the panel's Commands answer: a read, a write or the person's word on full access. */
  Answered: { answer: ApprovalModeMessage },
})

const ChipModel = Schema.Struct({
  /** `''` on a new thread, whose composer drafts the mode instead of writing it. */
  threadId: Schema.String,
  /** `null` until a read succeeded: nothing is drawn before. */
  mode: Schema.NullOr(ModeSchema),
  source: Schema.NullOr(ModeSource),
  /** The mode picked on a new thread, kept by its composer until the first send writes it. */
  draft: Schema.NullOr(ModeSchema),
  open: Schema.Boolean,
  /** A pick waits for the person's confirmation or for its write. */
  saving: Schema.Boolean,
  error: Schema.String,
  /** The words a setting gives some modes in place of their own names (`web.modeLabels`). */
  labels: Schema.Record(Schema.String, Schema.String),
})

const ChipDef = Html.component({ name: 'ApprovalModeChip', model: ChipModel, message: ChipMessage, events: IslandEvents })

const answered = (answer: typeof ApprovalModeMessage.Type) => ChipMessage.Answered({ answer })
const read = () => Command.map(LoadComposerMode.make(), answered)
const write = (id: string, mode: typeof ModeSchema.Type | null) => Command.map(SetMode.make({ level: 'thread', id, mode }), answered)

/** The menu's last row: this thread's own mode is cleared and the inherited one applies again. */
const inherit = 'inherit'

/**
 * A mark per mode, so a chip whose words the row had to give up still says which mode it is: a bare shield never tells Ask
 * from Auto-edit, and full access keeps the warning ink as well.
 */
const markOf = { ask: iconMasks.shield, 'auto-edit': iconMasks.pencil, 'auto-review': iconMasks.eye, 'full-access': iconMasks.alert } as const

const styles = {
  chip: css.class({
    display: 'inline-flex',
    flex: 'none',
    alignItems: 'center',
    gap: 0.75,
    height: '32px',
    paddingInline: 1,
    borderWidth: 0,
    borderRadius: 'md',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    font: 'inherit',
    fontSize: 'sm',
    whiteSpace: 'nowrap',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    '&[aria-expanded="true"]': { backgroundColor: 'bg-active', color: 'fg' },
    // Nothing asks any more: the one mode that says so at a glance.
    '&[data-full-access]': { color: 'warning-ink' },
    touch: { height: 'tap', composerTight: { minWidth: 'tap', justifyContent: 'center', paddingInline: 0 } },
    composerTouchFull: { minWidth: 'tap', justifyContent: 'center', paddingInline: 0 },
  }),
  /** Existing threads only: a new thread's chip is the only way to pick its first message's mode. */
  folded: css.class({
    '[data-ui-moved] &': { display: 'inline-flex' },
    phoneLayout: { display: 'none' },
    composerTouchLess: { display: 'none' },
    // With touch the narrowest row is attach, ⋯, the model and Send.
    touch: { composerMark: { display: 'none' } },
  }),
  /** On a phone a new thread's chip is its mark alone, a 44 px target. */
  phoneMark: css.class({ phoneLayout: { justifyContent: 'center', minWidth: 'tap', paddingInline: 0 } }),
  /** The mode's name: drawn wherever the row has room for it, and never in a pane that folds it into the mark alone. */
  words: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.5,
    minWidth: 0,
    overflow: 'hidden',
    phoneLayout: { display: 'none' },
    composerPane: { display: 'none' },
    composerTight: { display: 'none' },
    composerTouchFull: { display: 'none' },
  }),
  label: css.class({ overflow: 'hidden', textOverflow: 'ellipsis' }),
  row: css.class({ alignItems: 'flex-start', paddingBlock: 0.75 }),
  text: css.class({ display: 'flex', flex: 1, flexDirection: 'column', gap: 0.25, minWidth: 0 }),
  hint: css.class({ color: 'fg-muted', fontSize: 'sm' }),
  check: css.class({ display: 'grid', placeItems: 'center', flex: 'none', width: '16px', height: '1lh' }),
  source: css.class({ margin: 0, paddingInline: 1.25, paddingBlock: 0.75, color: 'fg-muted', fontSize: 'sm' }),
  error: css.class({ margin: 0, paddingInline: 1.25, paddingBlock: 0.75, color: 'danger-ink', fontSize: 'sm' }),
}

/** A pick on a new thread: the composer keeps it for the thread its first message creates (`ThreadSettingDrafted`). */
const draftedSetting = (value: typeof ModeSchema.Type | null) =>
  IslandEvents.ThreadSettingDrafted({ key: 'approvals.mode', value: value === null ? null : choiceOf(value) })

export const ApprovalModeChipNoDeps = ChipDef.make({
  init: $ =>
    $.set({ threadId: '', mode: null, source: null, draft: null, open: false, saving: false, error: '', labels: PageLooks.modeLabels.remembered() }).run(read()),
  update: {
    Changed: $ => $.run(read()),
    Relabelled: ($, { labels }) => $.evolve({ labels }),
    // A project's mode is no setting the chip hears about: an opening menu reads again.
    Toggled: ($, { open }) => (open ? $.evolve({ open, error: '' }).run(read()) : $.evolve({ open })),
    Picked: ($, { value }) => {
      const { threadId, mode, draft, saving } = $.model
      const closed = $.evolve({ open: false })
      if (mode === null || saving) return closed
      const showing = choiceOf(draft ?? mode)
      if (value === showing) return closed
      const waiting = closed.evolve({ saving: true, error: '' })
      if (value === inherit)
        return threadId === '' ? waiting.evolve({ saving: false, draft: null }).emit(draftedSetting(null)) : waiting.run(write(threadId, null))
      const choice = choices.find(each => each.mode === value)
      if (choice === undefined) return closed
      // Full access asks whoever picks it, before the thread exists as well.
      if (choice.mode === 'full-access') return waiting.run(Command.map(AskConfirm.make(fullAccessQuestion), answered))
      return threadId === ''
        ? waiting.evolve({ saving: false, draft: choice.mode }).emit(draftedSetting(choice.mode))
        : waiting.run(write(threadId, choice.mode))
    },
    Answered: ($, { answer }) =>
      Match.valueTags(answer, {
        Loaded: ({ threadId, mode, source }) => $.evolve({ threadId, mode, source }),
        Confirmed: () =>
          $.model.threadId === ''
            ? $.evolve({ saving: false, draft: 'full-access' }).emit(draftedSetting('full-access'))
            : $.run(write($.model.threadId, 'full-access')),
        // Cancel, Escape or a closed dialog: the draft it had is the one it keeps.
        Cancelled: () => $.evolve({ saving: false }),
        // The chip shows the mode the server answers, never the one it asked for.
        Applied: () => $.evolve({ saving: false }).run(read()),
        // A refused write says why where it was picked, and the chip reads again so both it and its source line are the
        // server's: the mode it showed may be older than the one that refused the write. A read that failed keeps the last one.
        Failed: ({ message }) => ($.model.saving ? $.evolve({ saving: false, open: true, error: message }).run(read()) : $),
        // The panel's own presses never come from a Command, and a composer refuses neither of its params.
        Refused: () => $,
        ClickedMode: () => $,
        ClickedApply: () => $,
        ClickedReset: () => $,
      }),
  },
  subscriptions: () => [
    Subscription.make('approval-mode', changeSignals({ settings: key => key === 'approvals.mode' }).pipe(Stream.map(() => ChipMessage.Changed()))),
    Subscription.make('mode-labels', PageLooks.modeLabels.changes.pipe(Stream.map(labels => ChipMessage.Relabelled({ labels })))),
  ],
  view: (h, model) => {
    if (model.mode === null || model.source === null) return h.span.children()
    const { source, draft } = model
    const showing = draft ?? model.mode
    const current = choices.find(choice => choice.mode === choiceOf(showing)) ?? choices[0]
    const drafted = draft !== null
    const labelOf = (choice: (typeof choices)[number]) => model.labels[choice.mode] ?? choice.label
    const currentLabel = labelOf(current)
    return Menu(h, {
      key: 'approval-mode',
      props: {
        open: model.open,
        // Two tabs draw two of these: each popup is named by its thread.
        id: `approval-mode-menu-${model.threadId}`,
        items: [
          ...choices.map(choice => ({ value: choice.mode, label: labelOf(choice) })),
          ...(drafted || source === 'thread' ? [{ value: inherit, label: 'Reset to the inherited mode' }] : []),
        ],
        side: 'top',
        align: 'start',
        sideOffset: 4,
        collisionPadding: 8,
      },
      onEmit: {
        Picked: ({ value }) => ChipMessage.Picked({ value }),
        Highlighted: () => undefined,
        RequestedQuery: () => undefined,
        Settled: () => undefined,
        RequestedOpen: () => ChipMessage.Toggled({ open: true }),
        RequestedClose: () => ChipMessage.Toggled({ open: false }),
      },
      view: menu =>
        h.span.children(
          menu
            .trigger({ element: h.button })
            .attr('type', 'button')
            .attr('id', `approval-mode-chip-${model.threadId}`)
            .attr('data-approval-mode-chip', current.label)
            .attr('data-ui-part-label', current.label)
            .attr('data-full-access', current.mode === 'full-access' ? '' : undefined)
            .attr('aria-label', `Approval mode: ${currentLabel}`)
            .attr('data-tip', `Approval mode: ${currentLabel}${drafted ? ', drafted for this thread' : ''}`)
            .attr('data-tip-side', 'top')
            .class(model.threadId === '' ? classes(styles.chip, styles.phoneMark) : classes(styles.chip, styles.folded))
            .children(
              h.span.class(markOf[current.mode]).attr('aria-hidden', 'true'),
              h.span
                .class(styles.words)
                .children(h.span.class(styles.label).children(currentLabel), h.span.class(headerChip.chevron).attr('aria-hidden', 'true')),
            ),
          menu.positioner(h.div.class(headerChip.positioner)).children(
            menu
              .popup(h.div.class(classes(headerChip.popup, popupHeight)))
              .attr('aria-label', 'Approval mode for this thread')
              .children(
                menu.radioGroup({ element: h.div, value: current.mode }).children(
                  ...choices.map(choice =>
                    menu
                      .radioItem({ element: h.div, value: choice.mode })
                      .class(classes(headerChip.entry, styles.row))
                      .attr('data-approval-mode-option', choice.mode)
                      .children(
                        h.span.class(styles.text).children(labelOf(choice), h.span.class(styles.hint).children(choice.hint)),
                        h.span.class(styles.check).children(menu.radioItemIndicator({ element: h.span.class(iconMasks.check), value: choice.mode }) ?? []),
                      ),
                  ),
                ),
                h.div.class(headerChip.separator),
                h.p
                  .class(styles.source)
                  .attr('data-approval-mode-source', drafted ? 'draft' : source)
                  .children(drafted ? `${currentLabel}: written on the thread your first message creates.` : `${currentLabel}: ${sourceText[source]}.`),
                ...(drafted || source === 'thread'
                  ? [
                      menu
                        .item({ element: h.div, value: inherit })
                        .class(headerChip.entry)
                        .attr('data-approval-mode-option', inherit)
                        .children('Reset to the inherited mode'),
                    ]
                  : []),
                ...(model.error === '' ? [] : [h.p.class(styles.error).attr('role', 'alert').children(model.error)]),
              ),
          ),
        ),
    })
  },
})

/** The chip with the panel's Commands, in this composer. */
export const ApprovalModeChip = ApprovalModeChipNoDeps.pipe(
  Component.provide([LoadComposerMode.layer, SetMode.layer, AskConfirm.layer.pipe(Layer.provide(PageDialog.layer))], { local: true }),
)

export default { component: ApprovalModeChip, events: IslandEvents } satisfies IslandModule
