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
import { Layer, Match, Schema, Stream } from 'effect'
import { ApprovalMode as ModeSchema } from '../contracts.ts'
import { ApprovalModeMessage, AskConfirm, choiceOf, choices, fullAccessQuestion, LoadMode, ModeSource, SetMode, sourceText } from './approval-mode.ts'

/**
 * The composer's approval mode chip (`thread.composer.start`): the mode the thread's next tool call runs under, where the
 * message is written, as Codex and Claude Code show theirs. Its menu changes the mode of this thread through the panel's
 * own Commands: Ask and Auto-edit at once, full access after the panel's confirmation. A new thread has no mode of its own
 * yet and a viewer who may not read one has none to change, so neither draws it. A phone's row has no room for it: the
 * composer's ⋯ names the mode there and opens the panel (`composer-more-component.ts`).
 */

export const ChipMessage = UiSchema.TaggedEnum({
  /** The mode was written somewhere (this chip, the panel, the CLI), or the connection is back. */
  Changed: {},
  Toggled: { open: Schema.Boolean },
  Picked: { value: Schema.String },
  /** What the panel's Commands answer: a read, a write or the person's word on full access. */
  Answered: { answer: ApprovalModeMessage },
})

const ChipModel = Schema.Struct({
  threadId: Schema.String,
  /** `null` until a read for a thread succeeded: nothing is drawn before. */
  mode: Schema.NullOr(ModeSchema),
  source: Schema.NullOr(ModeSource),
  open: Schema.Boolean,
  /** A pick waits for the person's confirmation or for its write. */
  saving: Schema.Boolean,
  error: Schema.String,
})

const ChipDef = Html.component({ name: 'ApprovalModeChip', model: ChipModel, message: ChipMessage, events: IslandEvents })

const answered = (answer: typeof ApprovalModeMessage.Type) => ChipMessage.Answered({ answer })
const read = () => Command.map(LoadMode.make(), answered)
const write = (id: string, mode: typeof ModeSchema.Type | null) => Command.map(SetMode.make({ level: 'thread', id, mode }), answered)

/** The menu's last row: this thread's own mode is cleared and the inherited one applies again. */
const inherit = 'inherit'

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
    touch: { height: '44px' },
    phoneLayout: { display: 'none' },
    composerPane: { display: 'none' },
  }),
  // A pane as narrow as a phone keeps the icon, as the agent menu beside it does; the mode stays the button's name and tip.
  words: css.class({ display: 'inline-flex', alignItems: 'center', gap: 0.5, '@container (inline-size < 30rem)': { display: 'none' } }),
  row: css.class({ alignItems: 'flex-start', paddingBlock: 0.75 }),
  text: css.class({ display: 'flex', flex: 1, flexDirection: 'column', gap: 0.25, minWidth: 0 }),
  hint: css.class({ color: 'fg-muted', fontSize: 'sm' }),
  check: css.class({ display: 'grid', placeItems: 'center', flex: 'none', width: '16px', height: '1lh' }),
  source: css.class({ margin: 0, paddingInline: 1.25, paddingBlock: 0.75, color: 'fg-muted', fontSize: 'sm' }),
  error: css.class({ margin: 0, paddingInline: 1.25, paddingBlock: 0.75, color: 'danger-ink', fontSize: 'sm' }),
}

export const ApprovalModeChipNoDeps = ChipDef.make({
  init: $ => $.set({ threadId: '', mode: null, source: null, open: false, saving: false, error: '' }).run(read()),
  update: {
    Changed: $ => $.run(read()),
    // A project's mode is no setting the chip hears about: an opening menu reads again.
    Toggled: ($, { open }) => (open ? $.evolve({ open, error: '' }).run(read()) : $.evolve({ open })),
    Picked: ($, { value }) => {
      const { threadId, mode, saving } = $.model
      const closed = $.evolve({ open: false })
      if (mode === null || saving || value === choiceOf(mode)) return closed
      const waiting = closed.evolve({ saving: true, error: '' })
      if (value === inherit) return waiting.run(write(threadId, null))
      const choice = choices.find(each => each.mode === value)
      if (choice === undefined) return closed
      return waiting.run(choice.mode === 'full-access' ? Command.map(AskConfirm.make(fullAccessQuestion), answered) : write(threadId, choice.mode))
    },
    Answered: ($, { answer }) =>
      Match.valueTags(answer, {
        Loaded: ({ threadId, mode, source }) => $.evolve({ threadId, mode, source }),
        Confirmed: () => $.run(write($.model.threadId, 'full-access')),
        Cancelled: () => $.evolve({ saving: false }),
        // The chip shows the mode the server answers, never the one it asked for.
        Applied: () => $.evolve({ saving: false }).run(read()),
        // A refused write says why where it was picked; a read that failed leaves the mode last read.
        Failed: ({ message }) => ($.model.saving ? $.evolve({ saving: false, open: true, error: message }) : $),
        // A new thread has no mode to show, and the panel's own presses never come from a Command.
        Refused: () => $,
        ClickedMode: () => $,
        ClickedApply: () => $,
        ClickedReset: () => $,
      }),
  },
  subscriptions: () => [
    Subscription.make('approval-mode', changeSignals({ settings: key => key === 'approvals.mode' }).pipe(Stream.map(() => ChipMessage.Changed()))),
  ],
  view: (h, model) => {
    if (model.mode === null || model.source === null) return h.span.children()
    const { mode, source } = model
    const current = choices.find(choice => choice.mode === choiceOf(mode)) ?? choices[0]
    return Menu(h, {
      key: 'approval-mode',
      props: {
        open: model.open,
        // Two tabs draw two of these: each popup is named by its thread.
        id: `approval-mode-menu-${model.threadId}`,
        items: [
          ...choices.map(choice => ({ value: choice.mode, label: choice.label })),
          ...(source === 'thread' ? [{ value: inherit, label: 'Reset to the inherited mode' }] : []),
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
            .attr('data-full-access', current.mode === 'full-access' ? '' : undefined)
            .attr('aria-label', `Approval mode: ${current.label}`)
            .attr('data-tip', `Approval mode: ${current.label}`)
            .attr('data-tip-side', 'top')
            .class(styles.chip)
            .children(
              h.span.class(iconMasks.shield).attr('aria-hidden', 'true'),
              h.span.class(styles.words).children(current.label, h.span.class(headerChip.chevron).attr('aria-hidden', 'true')),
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
                        h.span.class(styles.text).children(choice.label, h.span.class(styles.hint).children(choice.hint)),
                        h.span.class(styles.check).children(menu.radioItemIndicator({ element: h.span.class(iconMasks.check), value: choice.mode }) ?? []),
                      ),
                  ),
                ),
                h.div.class(headerChip.separator),
                h.p.class(styles.source).attr('data-approval-mode-source', source).children(`${current.label}: ${sourceText[source]}.`),
                ...(source === 'thread'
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

/** The chip with the panel's Commands, on this instance's thread. */
export const ApprovalModeChip = ApprovalModeChipNoDeps.pipe(
  Component.provide([LoadMode.layer, SetMode.layer, AskConfirm.layer.pipe(Layer.provide(PageDialog.layer))], { local: true }),
)

export default { component: ApprovalModeChip, events: IslandEvents } satisfies IslandModule
