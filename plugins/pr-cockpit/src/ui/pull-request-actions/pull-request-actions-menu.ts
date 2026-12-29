import type { Html } from '@effect/ui/html'
import { Dialog } from '@effect/ui-kit'
import { UiSchema } from '@effect/ui'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { phoneTargets } from '@notrecode/web-plugin/design'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { Match, Schema } from 'effect'
import { MergeMethod } from '../../domain/forge-capabilities.ts'
import type { ForgeCapabilities } from '../../domain/forge-capabilities.ts'
import { PullRequestAction } from '../../domain/pull-request-action.ts'
import type { PullRequestDetail } from '../../domain/pull-request-detail.ts'
import type { ChecksState } from '../../domain/pull-request.ts'
import { css } from '@notrecode/design/css'
import { choiceListClasses } from '../pull-requests/choice-list.ts'
import { MoveFocusWithArrows } from '../pull-requests/move-focus-with-arrows.ts'
import { autoMergeMenuEntries } from './auto-merge-menu-entries.ts'
import type { PullRequestActionControl, PullRequestActionState } from './pull-request-action-state.ts'
import { deleteBranchDialogIdOf } from './delete-branch-dialog.ts'
import { PullRequestActionsButtonRef } from './delete-branch-focus.ts'
import { deleteBranchMenuEntries } from './delete-branch-menu-entry.ts'
import {
  armInlineConfirm,
  confirmGuardRepeatedKey,
  InlineConfirmState,
  inlineConfirmArmedKey,
  inlineConfirmForScope,
  isInlineConfirmArmed,
  markInlineConfirmConfirmable,
  pressInlineConfirm,
} from './inline-confirm.ts'
import { revertMenuEntries } from './revert-menu-entry.ts'

export const PULL_REQUEST_ACTIONS_MENU_ID = 'pull-request-actions-menu'
const PULL_REQUEST_ACTIONS_BUTTON_ID = 'pull-request-actions-button'

export const PullRequestActionsMenuChoice = Schema.TaggedUnion({
  Run: { action: PullRequestAction },
  OpenMergeWindow: {},
  AskDeleteBranch: {},
  SelectMergeMethod: { method: MergeMethod },
})
export type PullRequestActionsMenuChoice = typeof PullRequestActionsMenuChoice.Type

type PullRequestActionsMenuTone = 'normal' | 'destructive'

export interface PullRequestActionsMenuEntry {
  readonly _tag: 'Entry'
  readonly id: string
  readonly label: string
  readonly icon?: string
  readonly secondLine?: string
  readonly tone: PullRequestActionsMenuTone
  readonly confirmWords?: string
  readonly confirmTone?: PullRequestActionsMenuTone
  readonly pendingWords?: string
  readonly runs?: PullRequestAction['_tag']
  readonly choice: PullRequestActionsMenuChoice
}

interface PullRequestActionsMenuSeparator {
  readonly _tag: 'Separator'
  readonly id: string
}

interface PullRequestActionsMenuRadioOption {
  readonly method: MergeMethod
  readonly label: string
}

export interface PullRequestActionsMenuRadioGroup {
  readonly _tag: 'RadioGroup'
  readonly id: string
  readonly label: string
  readonly value: MergeMethod
  readonly options: ReadonlyArray<PullRequestActionsMenuRadioOption>
}

export type PullRequestActionsMenuRow = PullRequestActionsMenuEntry | PullRequestActionsMenuSeparator | PullRequestActionsMenuRadioGroup

export const PullRequestActionsMenuMessage = UiSchema.TaggedEnum({
  Opened: {},
  Closed: {},
  Armed: { scopeKey: Schema.String, actionId: Schema.String },
  Confirmable: { scopeKey: Schema.String, actionId: Schema.String },
  Disarmed: {},
  Expired: { scopeKey: Schema.String, actionId: Schema.String },
  Chosen: { scopeKey: Schema.String, actionId: Schema.String, choice: PullRequestActionsMenuChoice },
})
export type PullRequestActionsMenuMessage = typeof PullRequestActionsMenuMessage.Type

export const PullRequestActionsMenuState = Schema.Struct({
  open: Schema.Boolean,
  confirm: Schema.NullOr(InlineConfirmState),
})
export type PullRequestActionsMenuState = typeof PullRequestActionsMenuState.Type

export const initialPullRequestActionsMenuState: PullRequestActionsMenuState = { open: false, confirm: null }

export interface PullRequestActionsMenuTransition {
  readonly state: PullRequestActionsMenuState
  readonly chosen: PullRequestActionsMenuChoice | null
}

// oxlint-disable-next-line antislop/no-export-bag -- the actions menu state machine: its entries modules, the detail panel and the menu scene tests use the menu model, transition, reconciliation and entry helpers together
export const pullRequestActionsMenuTransition = (
  state: PullRequestActionsMenuState,
  scopeKey: string,
  message: PullRequestActionsMenuMessage,
): PullRequestActionsMenuTransition => {
  return Match.valueTags(message, {
    Opened: () => {
      return { state: { open: true, confirm: null }, chosen: null }
    },
    Closed: () => {
      return state.open || state.confirm !== null ? { state: { open: false, confirm: null }, chosen: null } : { state, chosen: null }
    },
    Armed: message => {
      return message.scopeKey !== scopeKey
        ? { state, chosen: null }
        : { state: { ...state, confirm: armInlineConfirm(message.scopeKey, message.actionId) }, chosen: null }
    },
    Confirmable: message => {
      if (!isInlineConfirmArmed(state.confirm, message.scopeKey, message.actionId)) {
        return { state, chosen: null }
      }
      const confirm = markInlineConfirmConfirmable(state.confirm, message.scopeKey, message.actionId)
      return confirm === state.confirm ? { state, chosen: null } : { state: { ...state, confirm }, chosen: null }
    },
    Disarmed: () => {
      return state.confirm === null ? { state, chosen: null } : { state: { ...state, confirm: null }, chosen: null }
    },
    Expired: message => {
      return state.confirm?.scopeKey === message.scopeKey && state.confirm.actionId === message.actionId
        ? { state: { ...state, confirm: null }, chosen: null }
        : { state, chosen: null }
    },
    Chosen: message => {
      return message.scopeKey !== scopeKey ? { state, chosen: null } : { state: { ...state, open: false, confirm: null }, chosen: message.choice }
    },
  })
}

export const reconcilePullRequestActionsMenu = (
  state: PullRequestActionsMenuState,
  entries: ReadonlyArray<PullRequestActionsMenuRow>,
): PullRequestActionsMenuState => {
  const entryIds = new Set(entries.flatMap(row => (row._tag === 'Entry' ? [row.id] : [])))
  if (entries.length === 0) {
    return state.open || state.confirm !== null ? { open: false, confirm: null } : state
  }
  if (state.confirm !== null && !entryIds.has(state.confirm.actionId)) {
    return { ...state, confirm: null }
  }
  return state
}

export interface PullRequestActionsMenuContext {
  readonly capabilities: ForgeCapabilities
  readonly actionState: PullRequestActionState
  readonly selectedMergeMethod: MergeMethod
  readonly checksRollup?: ChecksState
  readonly baseControl?: PullRequestActionControl
  readonly forgeName?: string
}

const joinPullRequestActionsMenuGroups = (groups: ReadonlyArray<ReadonlyArray<PullRequestActionsMenuRow>>): ReadonlyArray<PullRequestActionsMenuRow> => {
  const nonEmpty = groups.filter(group => group.length > 0)
  return nonEmpty.flatMap((group, index) => [...(index === 0 ? [] : [{ _tag: 'Separator' as const, id: `separator-${index}` }]), ...group])
}

const pullRequestActionsMenuGroups = (
  detail: PullRequestDetail,
  context: PullRequestActionsMenuContext,
): ReadonlyArray<ReadonlyArray<PullRequestActionsMenuRow>> => [
  autoMergeMenuEntries(detail, context),
  revertMenuEntries(detail, context),
  deleteBranchMenuEntries(detail, context),
]

export const pullRequestActionsMenuEntries = (detail: PullRequestDetail, context: PullRequestActionsMenuContext): ReadonlyArray<PullRequestActionsMenuRow> =>
  joinPullRequestActionsMenuGroups(pullRequestActionsMenuGroups(detail, context))

export interface PullRequestActionsMenuMessages<M> {
  readonly opened: M
  readonly closed: M
  readonly armed: (scopeKey: string, actionId: string) => M
  readonly disarmed: () => M
  readonly chosen: (scopeKey: string, actionId: string, choice: PullRequestActionsMenuChoice) => M
}

export interface PullRequestActionsMenuOptions<M> {
  readonly open: boolean
  readonly scopeKey: string
  readonly confirm: InlineConfirmState | null
  readonly entries: ReadonlyArray<PullRequestActionsMenuRow>
  readonly runningAction: PullRequestAction | null
  readonly disabled?: boolean
  readonly messages: PullRequestActionsMenuMessages<M>
}

const styles = {
  anchor: css.class({ flex: 'none' }),
  trigger: css.class({ flex: 'none' }),
  place: css.class({
    position: 'absolute',
    top: 'calc(100% + 4px)',
    left: 0,
    zIndex: 10,
    maxWidth: '100%',
    phone: { position: 'fixed', top: 'auto', bottom: '4px', left: '4px', right: '4px', width: 'auto', maxWidth: 'none' },
  }),
  sheet: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 0.5,
    boxSizing: 'border-box',
    width: '240px',
    maxWidth: '100%',
    maxHeight: 'calc(100dvh - 16px)',
    overflowY: 'auto',
    padding: 0.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    backgroundColor: 'bg-raised',
    color: 'fg',
    $raw: { boxShadow: '0 8px 24px rgb(0 0 0 / 0.16)' },
    outline: 'none',
    phone: { width: '100%', maxWidth: 'none' },
  }),
  rows: css.class({ display: 'flex', flexDirection: 'column', gap: 0.25, margin: 0, padding: 0, listStyle: 'none' }),
  dots: css.class({ fontSize: 'md', lineHeight: 'none' }),
  entry: css.class({ alignItems: 'flex-start' }),
  icon: css.class({ flex: 'none', marginTop: 0.25 }),
  text: css.class({ display: 'flex', flexDirection: 'column', gap: 0.25, minWidth: 0, flex: '1 1 0' }),
  secondLine: css.class({ color: 'fg-muted', fontSize: 'xs', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  separator: css.class({ marginBlock: 0.25, borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' }),
  destructive: css.class({ color: 'danger-ink' }),
  radioGroup: css.class({ display: 'flex', flexDirection: 'column', gap: 0.25, margin: 0, padding: 0, listStyle: 'none' }),
  radioGroupLabel: css.class({ paddingInline: 1, paddingBlock: 0.25, color: 'fg-muted', fontSize: 'xs', fontWeight: 'medium' }),
  radioOption: css.class({ alignItems: 'center' }),
  radioMark: css.class({ flex: 'none', width: '1em', height: '1em' }),
}

const toneClasses = {
  normal: '',
  destructive: styles.destructive,
} satisfies Readonly<Record<PullRequestActionsMenuTone, string>>

const EntryRow = <M>(
  h: Html.H<M>,
  options: {
    readonly entry: PullRequestActionsMenuEntry
    readonly scopeKey: string
    readonly confirm: InlineConfirmState | null
    readonly runningAction: PullRequestAction | null
    readonly disabled: boolean
    readonly messages: PullRequestActionsMenuMessages<M>
  },
) => {
  const { entry, scopeKey, confirm, runningAction, messages } = options
  const armed = isInlineConfirmArmed(confirm, scopeKey, entry.id)
  const pending = runningAction !== null && entry.runs !== undefined && entry.runs === runningAction._tag
  const disabled = options.disabled || runningAction !== null
  const needsConfirm = entry.confirmWords !== undefined
  const shownLabel = pending ? (entry.pendingWords ?? entry.label) : armed && entry.confirmWords !== undefined ? entry.confirmWords : entry.label
  const tone = armed && entry.confirmTone !== undefined ? entry.confirmTone : entry.tone
  const content = [
    entry.icon !== undefined && h.span.class(`${entry.icon} ${styles.icon}`).attr('aria-hidden', 'true'),
    h.span
      .class(styles.text)
      .children(h.span.children(shownLabel), entry.secondLine !== undefined && h.span.class(styles.secondLine).children(entry.secondLine)),
  ]
  const button = h.button
    .attr('type', 'button')
    .class(`${choiceListClasses.choice} ${phoneTargets} ${styles.entry} ${toneClasses[tone]}`)
    .attr('data-pr-actions-entry', entry.id)
    .attr('aria-busy', pending ? 'true' : undefined)
    .attr('aria-label', armed && entry.confirmWords !== undefined ? entry.confirmWords : undefined)
    .attr('data-pr-inline-confirm-armed', armed ? inlineConfirmArmedKey({ scopeKey, actionId: entry.id }) : undefined)
    .disabled(disabled)
    .on('pointerdown', () => undefined)
    .on('click', () => {
      if (disabled) {
        return undefined
      }
      if (!needsConfirm) {
        return messages.chosen(scopeKey, entry.id, entry.choice)
      }
      const press = pressInlineConfirm(confirm, scopeKey, entry.id)
      if (press.confirms) {
        return messages.chosen(scopeKey, entry.id, entry.choice)
      }
      return press.state === confirm ? undefined : messages.armed(scopeKey, entry.id)
    })
    .on('keydown', ({ key, repeat }) => (needsConfirm && confirmGuardRepeatedKey(key, repeat) ? messages.disarmed() : undefined), { preventDefault: true })
    .on('blur', () => (armed ? messages.disarmed() : undefined))
    .children(content)
  return h.li.key(entry.id).children(button)
}

const RadioGroupRow = <M>(
  h: Html.H<M>,
  options: {
    readonly group: PullRequestActionsMenuRadioGroup
    readonly scopeKey: string
    readonly runningAction: PullRequestAction | null
    readonly disabled: boolean
    readonly messages: PullRequestActionsMenuMessages<M>
  },
) => {
  const { group, scopeKey, disabled: outerDisabled, messages } = options
  const disabled = outerDisabled || options.runningAction !== null
  return h.li.key(group.id).children(
    h.div
      .class(styles.radioGroup)
      .attr('role', 'radiogroup')
      .attr('aria-label', group.label)
      .attr('data-pr-actions-radio-group', group.id)
      .children([
        h.span.class(styles.radioGroupLabel).attr('aria-hidden', 'true').children(group.label),
        ...group.options.map(option => {
          const selected = option.method === group.value
          const optionId = `${group.id}-${option.method}`
          return h.button
            .key(option.method)
            .attr('type', 'button')
            .attr('role', 'radio')
            .attr('aria-checked', String(selected))
            .attr('data-pr-actions-merge-method', option.method)
            .class(`${choiceListClasses.choice} ${phoneTargets} ${styles.entry} ${styles.radioOption}`)
            .disabled(disabled)
            .on('click', () =>
              disabled ? undefined : messages.chosen(scopeKey, optionId, PullRequestActionsMenuChoice.cases.SelectMergeMethod.make({ method: option.method })),
            )
            .children(
              h.span.class(selected ? `${iconMasks.check} ${choiceListClasses.picked} ${styles.radioMark}` : styles.radioMark).attr('aria-hidden', 'true'),
              h.span.class(styles.text).children(option.label),
            )
        }),
      ]),
  )
}

export const PullRequestActionsMenu = <M>(h: Html.H<M>, options: PullRequestActionsMenuOptions<M>) => {
  const { entries, messages } = options
  if (entries.length === 0) {
    return null
  }
  const active = inlineConfirmForScope(options.confirm, options.scopeKey)
  const disabled = options.disabled === true
  return Dialog(h, {
    key: PULL_REQUEST_ACTIONS_MENU_ID,
    props: { open: options.open, id: PULL_REQUEST_ACTIONS_MENU_ID, modal: false, topLayer: false },
    onEmit: {
      RequestedOpen: () => messages.opened,
      RequestedClose: () => messages.closed,
      Settled: () => undefined,
    },
    view: kitDialog =>
      h.div.class(styles.anchor).children(
        kitDialog
          .trigger(h.button.attr('id', PULL_REQUEST_ACTIONS_BUTTON_ID))
          .attr('type', 'button')
          .class(`${buttonClasses.ghostSm} ${phoneTargets} ${styles.trigger}`)
          .attr('aria-label', 'More pull request actions')
          .attr('data-tip', 'More pull request actions')
          .attr('aria-haspopup', 'dialog')
          .attr('data-final-focus', deleteBranchDialogIdOf(options.scopeKey))
          .ref(PullRequestActionsButtonRef.at(options.scopeKey))
          .children(h.span.class(styles.dots).attr('aria-hidden', 'true').children('⋯')),
        kitDialog.portal(h.dialog)?.children(
          kitDialog.viewport(h.div.class(styles.place)).children(
            kitDialog.popup(h.div.class(styles.sheet)).children(
              h.ul
                .class(styles.rows)
                .attr('aria-label', 'More pull request actions')
                .attr('data-pr-actions-menu', '')
                .onMount(MoveFocusWithArrows({}))
                .on('pointerdown', () => (active !== null ? messages.disarmed() : undefined))
                .children(
                  entries.map(row =>
                    row._tag === 'Separator'
                      ? h.li.key(row.id).attr('role', 'separator').class(styles.separator)
                      : row._tag === 'RadioGroup'
                        ? RadioGroupRow(h, {
                            group: row,
                            scopeKey: options.scopeKey,
                            runningAction: options.runningAction,
                            disabled,
                            messages,
                          })
                        : EntryRow(h, {
                            entry: row,
                            scopeKey: options.scopeKey,
                            confirm: options.confirm,
                            runningAction: options.runningAction,
                            disabled,
                            messages,
                          }),
                  ),
                ),
            ),
          ),
        ),
      ),
  })
}
