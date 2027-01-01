import type { Html } from '@effect/ui/html'
import { Dialog } from '@effect/ui-kit'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { phoneTargets } from '@notrecode/web-plugin/design'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { panelClasses, PanelParts } from '@notrecode/web-plugin/panel'
import type { PullRequestDetail } from '../../domain/pull-request-detail.ts'
import type { PullRequestLabelCandidate } from '../../domain/pull-request-labels.ts'
import type { PullRequestTarget } from '../../domain/pull-request-target.ts'
import { pullRequestTargetKey } from '../../domain/pull-request-target.ts'
import { LabelDot } from '../components/pull-request-meta.ts'
import { pullRequestGlyphs } from '../components/pull-request-glyphs.ts'
import { css } from '@notrecode/design/css'
import { gotLabelsMessage } from '../pull-request-detail/pull-request-detail-panel-message.ts'
import type { PullRequestDetailPanelMessage } from '../pull-request-detail/pull-request-detail-panel-message.ts'
import { scrollWritingOptionIntoList } from '../pull-request-review/writing-field.ts'
import { choiceListClasses } from '../pull-requests/choice-list.ts'
import { activeLabelIndexOf, isCandidateSelected, LabelMessage, shownLabelsOf, visibleLabelCandidatesOf } from './labels-state.ts'
import type { LabelFailure, PullRequestLabelsState } from './labels-state.ts'

type H = Html.H<PullRequestDetailPanelMessage>

export const labelPickerIdsOf = (pullRequest: PullRequestTarget) => {
  const base = `${pullRequestTargetKey(pullRequest)}-labels`.replaceAll(/[^A-Za-z0-9_-]+/gu, '-')
  return {
    dialog: base,
    button: `${base}-button`,
    list: `${base}-list`,
    option: (index: number) => `${base}-option-${index}`,
  }
}

export const LABEL_CHANGE_DISABLED_REASON = 'Changing labels needs triage access on this repository'
const LABEL_CHANGE_FAILED_REASON = 'The host refused it. Check that you have triage access on this repository.'

const styles = {
  anchor: css.class({ position: 'relative', display: 'inline-flex', flex: 'none' }),
  trigger: css.class({
    flex: 'none',
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: 'control-sm',
    height: 'control-sm',
    padding: 0,
  }),
  glyph: css.class({ flex: 'none' }),
  place: css.class({
    position: 'absolute',
    top: 'calc(100% + 4px)',
    left: 0,
    zIndex: 10,
    phone: { position: 'fixed', top: 'auto', bottom: '4px', left: '4px', right: '4px', width: 'auto', maxWidth: 'none' },
  }),
  sheet: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 0.5,
    boxSizing: 'border-box',
    width: '18rem',
    maxWidth: 'calc(100vw - 24px)',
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
  search: css.class({ width: '100%', boxSizing: 'border-box' }),
  list: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 0.25,
    maxHeight: '18rem',
    margin: 0,
    padding: 0,
    overflowY: 'auto',
    listStyle: 'none',
  }),
  option: css.class({ width: '100%', textAlign: 'start' }),
  optionActive: css.class({ backgroundColor: 'accent-subtle', color: 'accent-ink' }),
  dotFallback: css.class({ flex: 'none', width: '8px', height: '8px', borderRadius: 'full', backgroundColor: 'fg-muted' }),
  text: css.class({ flex: '1 1 0', minWidth: 0, overflowWrap: 'anywhere' }),
  description: css.class({ color: 'fg-muted' }),
  applied: css.class({ flex: 'none', color: 'fg-muted' }),
  note: css.class({ margin: 0, paddingInline: 1, paddingBlock: 0.5, color: 'fg-muted', fontSize: 'xs' }),
  failure: css.class({ margin: 0, color: 'danger-ink', fontSize: 'sm', overflowWrap: 'anywhere' }),
  failureTitle: css.class({ margin: 0, fontWeight: 'medium' }),
  failureText: css.class({ margin: 0 }),
}

const TriggerGlyph = (h: H) => h.span.class(`${pullRequestGlyphs.tag} ${styles.glyph}`).attr('aria-hidden', 'true')
type LabelPickerIds = ReturnType<typeof labelPickerIdsOf>

const DisabledTrigger = (h: H, ids: LabelPickerIds) =>
  h.button
    .attr('id', ids.button)
    .attr('type', 'button')
    .attr('aria-label', 'Change labels')
    .attr('aria-disabled', 'true')
    .attr('data-tip', LABEL_CHANGE_DISABLED_REASON)
    .attr('aria-description', LABEL_CHANGE_DISABLED_REASON)
    .class(`${buttonClasses.ghostSm} ${phoneTargets} ${styles.trigger}`)
    .children(TriggerGlyph(h))

const LabelRow = (
  h: H,
  options: {
    readonly label: PullRequestLabelCandidate
    readonly selected: boolean
    readonly active: boolean
    readonly optionId: string
  },
) => {
  const { label, selected, active, optionId } = options
  const dot = LabelDot(h, label)
  return h.li.key(label.name).children(
    h.button
      .attr('type', 'button')
      .attr('id', optionId)
      .attr('role', 'option')
      .attr('aria-selected', String(selected))
      .attr('data-pr-label-option', label.name)
      .attr('data-pr-label-active', active ? '' : undefined)
      .class(`${choiceListClasses.choice} ${styles.option} ${active ? styles.optionActive : ''}`)
      .on('mousedown', () => gotLabelsMessage(LabelMessage.KeptLabelSearchFocus()), { preventDefault: true })
      .on('click', gotLabelsMessage(LabelMessage.ToggledLabel({ label })))
      .children(
        dot === false ? h.span.class(styles.dotFallback).attr('aria-hidden', 'true') : dot,
        h.span
          .class(styles.text)
          .children(
            label.name,
            label.description !== null &&
              label.description !== '' && [h.span.class(styles.description).children(' · '), h.span.class(styles.description).children(label.description)],
          ),
        selected && h.span.class(`${iconMasks.check} ${styles.applied}`).attr('role', 'img').attr('aria-label', 'Applied'),
      ),
  )
}

const CandidatesList = (h: H, detail: PullRequestDetail, labels: PullRequestLabelsState, ids: LabelPickerIds) => {
  const { read } = labels
  if (read._tag === 'Unread' || read._tag === 'Reading') {
    return PanelParts.loading(h, { label: 'Loading the labels', rows: 4, marker: 'data-pr-labels-loading' })
  }
  if (read._tag === 'Failed') {
    return h.p.class(styles.note).attr('role', 'alert').attr('data-pr-labels-error', '').children('The labels could not be read.')
  }
  const visible = visibleLabelCandidatesOf(labels)
  if (read.labels.length === 0) {
    return h.p
      .class(styles.note)
      .attr('data-pr-labels-empty', '')
      .children(labels.query.length > 0 ? 'No label matches that.' : 'This repository has no labels.')
  }
  if (visible.length === 0) {
    return h.p.class(styles.note).attr('data-pr-labels-no-match', '').children('No label matches that.')
  }
  const active = activeLabelIndexOf(labels)
  const shown = shownLabelsOf(labels, detail.labels)
  return h.ul
    .class(styles.list)
    .attr('id', ids.list)
    .attr('role', 'listbox')
    .attr('aria-label', 'Labels')
    .children(
      visible.map((label, index) =>
        LabelRow(h, {
          label,
          selected: isCandidateSelected(labels.draft, shown, label.name),
          active: index === active,
          optionId: ids.option(index),
        }),
      ),
    )
}

export const LabelPicker = (
  h: H,
  options: { readonly detail: PullRequestDetail; readonly labels: PullRequestLabelsState; readonly pullRequest: PullRequestTarget },
) => {
  const { detail, labels, pullRequest } = options
  const ids = labelPickerIdsOf(pullRequest)
  if (!detail.viewerMayLabel) {
    return h.div.class(styles.anchor).children(DisabledTrigger(h, ids))
  }
  const visible = visibleLabelCandidatesOf(labels)
  const active = activeLabelIndexOf(labels)
  const input = h.input
    .class(`${panelClasses.input} ${styles.search}`)
    .attr('type', 'search')
    .attr('aria-label', 'Search labels')
    .attr('placeholder', 'Search labels')
    .attr('autocomplete', 'off')
    .attr('aria-controls', ids.list)
    .attr('aria-autocomplete', 'list')
    .attr('aria-activedescendant', active === -1 ? undefined : ids.option(active))
    .value(labels.query)
    .on('input', ({ value }) => gotLabelsMessage(LabelMessage.TypedLabelSearch({ query: value })))
    .on(
      'keydown',
      ({ key, composing, repeat }) => {
        if (composing) {
          return undefined
        }
        if (key === 'ArrowDown' || key === 'ArrowUp') {
          if (visible.length === 0) {
            return undefined
          }
          const current = Math.max(0, Math.min(visible.length - 1, active))
          const next = (current + (key === 'ArrowDown' ? 1 : -1) + visible.length) % visible.length
          scrollWritingOptionIntoList(ids.list, ids.option(next))
          return gotLabelsMessage(LabelMessage.MovedLabelHighlight({ delta: key === 'ArrowDown' ? 1 : -1 }))
        }
        if (key === 'Enter') {
          return visible.length === 0 || repeat ? undefined : gotLabelsMessage(LabelMessage.ToggledActiveLabel())
        }
        if (key === 'Escape') {
          return repeat ? undefined : gotLabelsMessage(LabelMessage.ClosedLabelPicker())
        }
        return undefined
      },
      { preventDefault: true },
    )
  return Dialog(h, {
    key: ids.dialog,
    props: { open: labels.open, id: ids.dialog, modal: false, topLayer: false },
    onEmit: {
      RequestedOpen: () => gotLabelsMessage(LabelMessage.OpenedLabelPicker()),
      RequestedClose: () => gotLabelsMessage(LabelMessage.ClosedLabelPicker()),
      Settled: () => undefined,
    },
    view: kitDialog =>
      h.div
        .class(styles.anchor)
        .children(
          kitDialog
            .trigger(h.button.attr('id', ids.button))
            .attr('type', 'button')
            .attr('aria-label', 'Change labels')
            .class(`${buttonClasses.ghostSm} ${phoneTargets} ${styles.trigger}`)
            .children(TriggerGlyph(h)),
          kitDialog
            .portal(h.dialog)
            ?.children(
              kitDialog
                .viewport(h.div.class(styles.place))
                .children(
                  kitDialog
                    .popup(h.div.class(styles.sheet).attr('data-pr-labels-popover', ''))
                    .children(
                      kitDialog.initialFocus(input),
                      CandidatesList(h, detail, labels, ids),
                      labels.read._tag === 'Found' &&
                        labels.read.hasMore &&
                        h.p
                          .class(styles.note)
                          .attr('data-pr-labels-more', '')
                          .children('This repository has more labels than are listed here. Apply the rest on the forge.'),
                    ),
                ),
            ),
        ),
  })
}

export const LabelFailureNotice = (h: H, failure: LabelFailure | null) => {
  if (failure === null) {
    return false
  }
  const namesFor = (change: 'add' | 'remove', uncertain: boolean) => [
    ...new Set(failure.entries.filter(entry => entry.change === change && entry.uncertain === uncertain).map(entry => entry.name)),
  ]
  const categories = [
    { key: 'add-refused', names: namesFor('add', false), title: (names: string) => `Could not put ${names} on` },
    { key: 'remove-refused', names: namesFor('remove', false), title: (names: string) => `Could not take ${names} off` },
    { key: 'add-unknown', names: namesFor('add', true), title: (names: string) => `Could not tell whether ${names} went on` },
    { key: 'remove-unknown', names: namesFor('remove', true), title: (names: string) => `Could not tell whether ${names} came off` },
  ].filter(category => category.names.length > 0)
  const showRefusalReason = failure.entries.some(entry => !entry.uncertain)
  const details = [...new Set(failure.entries.map(entry => entry.message).filter(message => message !== '' && message !== LABEL_CHANGE_FAILED_REASON))]
  return h.div
    .class(styles.failure)
    .attr('role', 'alert')
    .attr('data-pr-labels-failure', '')
    .children(
      categories.map(category =>
        h.p
          .key(category.key)
          .class(styles.failureTitle)
          .children(category.title(category.names.join(', '))),
      ),
      showRefusalReason && h.p.class(styles.failureText).children(LABEL_CHANGE_FAILED_REASON),
      details.map((detail, index) => h.p.key(`detail-${index}`).class(styles.failureText).children(detail)),
    )
}
