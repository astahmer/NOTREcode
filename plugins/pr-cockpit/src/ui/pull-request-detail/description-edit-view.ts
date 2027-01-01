import type { Html } from '@effect/ui/html'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { phoneTargets } from '@notrecode/web-plugin/design'
import { iconMasks } from '@notrecode/web-plugin/icons'
import type { ForgeLinks } from '../../domain/forge-links.ts'
import type { PullRequestDetail } from '../../domain/pull-request-detail.ts'
import { PULL_REQUEST_DESCRIPTION_MAX_LENGTH } from '../../domain/pull-request-text-edit.ts'
import { pullRequestTargetKey } from '../../domain/pull-request-target.ts'
import type { PullRequestTarget } from '../../domain/pull-request-target.ts'
import type { MentionSuggestion } from '../../domain/writing-completion.ts'
import { Markdown } from '../components/markdown.ts'
import { css } from '@notrecode/design/css'
import { reviewFieldCardClass } from '../pull-request-review/review-field-view.ts'
import { WritingFieldSurface } from '../pull-request-review/writing-field.ts'
import type { WritingFieldState, WritingMode } from '../pull-request-review/writing-state.ts'
import { DescriptionMessage } from './description-edit-message.ts'
import { DescriptionEditButtonRef } from './description-edit-focus.ts'
import { parsedDescriptionOf } from './description-parsed-cache.ts'
import {
  descriptionBodyOf,
  descriptionEditorOf,
  descriptionFieldOf,
  descriptionNoticeOf,
  descriptionSavingOf,
  descriptionWaitingOf,
  descriptionWritingModeOf,
  descriptionWritingOf,
  textareaTextOf,
} from './description-edit-state.ts'
import type { DescriptionEditState, DescriptionEditor, DescriptionNotice } from './description-edit-state.ts'
import { gotDescriptionMessage } from './pull-request-detail-panel-message.ts'
import type { PullRequestDetailPanelMessage } from './pull-request-detail-panel-message.ts'
import { remarkLinkMessageFor } from './remark-link-press.ts'

type H = Html.H<PullRequestDetailPanelMessage>

const styles = {
  description: css.class({ display: 'flex', flexDirection: 'column', gap: 0.75, minWidth: 0 }),
  row: css.class({
    display: 'flex',
    alignItems: 'flex-start',
    gap: 0.5,
    minWidth: 0,
    _hover: { '& [data-pr-description-edit]': { opacity: 1 } },
    '&:focus-within [data-pr-description-edit]': { opacity: 1 },
  }),
  body: css.class({ flex: '1 1 0', minWidth: 0 }),
  quiet: css.class({ margin: 0, color: 'fg-muted', fontSize: 'sm' }),
  editWrap: css.class({
    display: 'flex',
    flex: 'none',
    opacity: 0,
    transitionProperty: 'opacity',
    transitionDuration: 'fast',
    transitionTimingFunction: 'hover',
    _motionReduce: { transitionProperty: 'none' },
    touch: { opacity: 1 },
  }),
  editIcon: css.class({ width: '12px', height: '12px' }),
  notice: css.class({
    display: 'flex',
    alignItems: 'flex-start',
    gap: 0.5,
    minWidth: 0,
    paddingBlock: 1,
    paddingInline: 1.5,
    borderRadius: 'md',
    backgroundColor: 'warning-subtle',
    color: 'fg',
    fontSize: 'xs',
  }),
  noticeDanger: css.class({ backgroundColor: 'danger-subtle' }),
  noticeIcon: css.class({
    display: 'inline-flex',
    flex: 'none',
    width: '14px',
    height: '14px',
    marginTop: 0.25,
    color: 'warning-ink',
    '& > span': { width: '14px', height: '14px' },
  }),
  noticeDangerIcon: css.class({ color: 'danger-ink' }),
  noticeText: css.class({ margin: 0, color: 'fg', fontSize: 'xs', overflowWrap: 'anywhere' }),
  editor: css.class({ display: 'flex', flexDirection: 'column', minWidth: 0, fontFamily: 'sans', fontSize: 'sm' }),
  changed: css.class({ display: 'flex', flexDirection: 'column', gap: 0.75, minWidth: 0, padding: 1.5 }),
  warningText: css.class({ margin: 0, color: 'warning-ink', fontSize: 'xs', overflowWrap: 'anywhere' }),
  currentBox: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 0.5,
    minWidth: 0,
    padding: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg-muted',
  }),
  currentLabel: css.class({ color: 'warning-ink', fontSize: 'xs', fontWeight: 'medium' }),
  currentBody: css.class({ minWidth: 0, color: 'fg', fontSize: 'sm' }),
  failure: css.class({ margin: 0, paddingInline: 1.5, paddingTop: 0.75, color: 'danger-ink', fontSize: 'xs', overflowWrap: 'anywhere' }),
  footer: css.class({ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 0.75, minWidth: 0, padding: 0.75, paddingLeft: 1.5 }),
}

const Pencil = (h: H, pullRequest: PullRequestTarget) => {
  const key = pullRequestTargetKey(pullRequest)
  return h.span
    .class(styles.editWrap)
    .attr('data-pr-description-edit', key)
    .children(
      h.button
        .attr('type', 'button')
        .class(buttonClasses.iconSm)
        .ref(DescriptionEditButtonRef.at(key))
        .attr('aria-label', 'Edit description')
        .attr('data-pr-description-edit-button', key)
        .on('click', gotDescriptionMessage(DescriptionMessage.ClickedEdit({ pullRequest })))
        .children(h.span.class(`${iconMasks.pencil} ${styles.editIcon}`).attr('aria-hidden', 'true')),
    )
}

const TickNotice = (h: H, notice: DescriptionNotice, forgeName: string) => {
  const failed = notice._tag === 'Failed'
  return h.div
    .class(`${styles.notice} ${failed ? styles.noticeDanger : ''}`)
    .attr('role', failed ? 'alert' : 'status')
    .attr('data-pr-description-notice', failed ? 'failed' : 'changed')
    .children(
      h.span
        .class(`${styles.noticeIcon} ${failed ? styles.noticeDangerIcon : ''}`)
        .attr('aria-hidden', 'true')
        .children(h.span.class(iconMasks.alert).attr('aria-hidden', 'true')),
      h.p
        .class(styles.noticeText)
        .children(
          failed
            ? [h.strong.children('Could not save the description'), `: ${notice.message}`]
            : `The description changed on ${forgeName}. Nothing was overwritten; the description now on ${forgeName} is shown.`,
        ),
    )
}

const ChangedWarning = (
  h: H,
  options: {
    readonly current: string
    readonly forgeName: string
    readonly links: ForgeLinks
    readonly pullRequest: PullRequestTarget
    readonly detail: PullRequestDetail
  },
) =>
  h.div
    .class(styles.changed)
    .attr('data-pr-description-changed', '')
    .attr('role', 'status')
    .children(
      h.p
        .class(styles.warningText)
        .children(
          `This description changed on ${options.forgeName}. Your text is kept; the description now on ${options.forgeName} is shown below. Saving again replaces it.`,
        ),
      h.div
        .class(styles.currentBox)
        .attr('data-pr-description-current', '')
        .children(
          h.span.class(styles.currentLabel).children(`Current description on ${options.forgeName}`),
          options.current.trim() === ''
            ? h.p.class(styles.quiet).children('No description provided.')
            : h.div.class(styles.currentBody).children(
                Markdown(h, {
                  document: parsedDescriptionOf(options.current),
                  baseUrl: options.detail.url,
                  pullRequest: options.pullRequest,
                  imageText: { _tag: 'Description' },
                  onRemarkLink: address => remarkLinkMessageFor(address, options.pullRequest, options.links),
                }),
              ),
        ),
    )

const DescriptionEditorView = (
  h: H,
  options: {
    readonly detail: PullRequestDetail
    readonly pullRequest: PullRequestTarget
    readonly forgeName: string
    readonly links: ForgeLinks
    readonly editor: DescriptionEditor
    readonly saving: boolean
    readonly waiting: boolean
    readonly mode: WritingMode
    readonly writing: WritingFieldState
    readonly people: ReadonlyArray<MentionSuggestion>
  },
) => {
  const { detail, pullRequest, forgeName, links, editor, saving, waiting, mode, writing, people } = options
  const key = pullRequestTargetKey(pullRequest)
  return h.div
    .class(`${reviewFieldCardClass} ${styles.editor}`)
    .attr('data-pr-description-editor', key)
    .attr('aria-busy', String(saving))
    .on(
      'keydown',
      payload => {
        if (saving || payload.composing || payload.repeat) {
          return undefined
        }
        if (payload.key === 'Enter' && (payload.ctrl || payload.meta)) {
          return gotDescriptionMessage(DescriptionMessage.Submitted({ pullRequest }))
        }
        if (payload.key === 'Escape') {
          return gotDescriptionMessage(DescriptionMessage.Cancelled({ pullRequest }))
        }
        return undefined
      },
      { preventDefault: true },
    )
    .children(
      editor.changedCurrent !== null && ChangedWarning(h, { current: editor.changedCurrent, forgeName, links, pullRequest, detail }),
      editor.failure !== null &&
        h.p
          .class(styles.failure)
          .attr('role', 'alert')
          .attr('data-pr-description-failure', '')
          .children(h.strong.children('Could not save the description'), `: ${editor.failure}`),
      WritingFieldSurface(h, {
        field: descriptionFieldOf(key),
        text: textareaTextOf(editor.body),
        label: 'Pull request description',
        placeholder: 'Describe this pull request',
        closes: true,
        closesWhenFilled: true,
        choosingLines: false,
        pullRequestUrl: detail.url,
        pullRequest,
        links,
        mode,
        writing,
        people,
        finalFocus: null,
        rows: 6,
        maxLength: PULL_REQUEST_DESCRIPTION_MAX_LENGTH,
        emptyPreview: 'Nothing to preview.',
        disabled: saving,
      }),
      h.div.class(styles.footer).children(
        h.button
          .attr('type', 'button')
          .class(`${buttonClasses.ghostSm} ${phoneTargets}`)
          .disabled(saving)
          .on('click', gotDescriptionMessage(DescriptionMessage.Cancelled({ pullRequest })))
          .children('Cancel'),
        h.button
          .attr('type', 'button')
          .class(`${buttonClasses.secondarySm} ${phoneTargets}`)
          .attr('aria-busy', String(saving))
          .disabled(saving || waiting)
          .on('click', gotDescriptionMessage(DescriptionMessage.Submitted({ pullRequest })))
          .children(saving ? 'Saving...' : 'Save'),
      ),
    )
}

export const DescriptionContent = (
  h: H,
  options: {
    readonly detail: PullRequestDetail
    readonly pullRequest: PullRequestTarget
    readonly forgeName: string
    readonly links: ForgeLinks
    readonly state: DescriptionEditState
    readonly people: ReadonlyArray<MentionSuggestion>
  },
) => {
  const key = pullRequestTargetKey(options.pullRequest)
  const editor = descriptionEditorOf(options.state, key)
  if (editor !== null) {
    return h.div
      .class(styles.description)
      .attr('data-pr-description', '')
      .children(
        DescriptionEditorView(h, {
          detail: options.detail,
          pullRequest: options.pullRequest,
          forgeName: options.forgeName,
          links: options.links,
          editor,
          saving: descriptionSavingOf(options.state, key),
          waiting: descriptionWaitingOf(options.state, key),
          mode: descriptionWritingModeOf(options.state, key),
          writing: descriptionWritingOf(options.state, key),
          people: options.people,
        }),
      )
  }
  const body = descriptionBodyOf(options.detail.body, options.state, key)
  const notice = descriptionNoticeOf(options.state, key)
  const editable = options.detail.viewerMayEdit
  return h.div.class(styles.description).children(
    notice !== null && TickNotice(h, notice, options.forgeName),
    h.div.class(styles.row).children(
      body.trim() === ''
        ? h.div.attr('data-pr-description', '').children(h.p.class(styles.quiet).children('No description provided.'))
        : h.div
            .class(styles.body)
            .attr('data-pr-description', '')
            .children(
              Markdown(h, {
                document: parsedDescriptionOf(body),
                baseUrl: options.detail.url,
                pullRequest: options.pullRequest,
                imageText: { _tag: 'Description' },
                onRemarkLink: address => remarkLinkMessageFor(address, options.pullRequest, options.links),
                ...(editable
                  ? {
                      onTaskListChange: (change: { readonly markerOffset: number; readonly checked: boolean }) =>
                        gotDescriptionMessage(DescriptionMessage.ClickedTask({ pullRequest: options.pullRequest, ...change })),
                    }
                  : null),
              }),
            ),
      editable && Pencil(h, options.pullRequest),
    ),
  )
}
