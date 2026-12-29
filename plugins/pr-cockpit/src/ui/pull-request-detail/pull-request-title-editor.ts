import type { View } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { phoneTargets } from '@notrecode/web-plugin/design'
import { panelClasses } from '@notrecode/web-plugin/panel'
import { PULL_REQUEST_TITLE_MAX_LENGTH } from '../../domain/pull-request-text-edit.ts'
import { PullRequestTitleAreaRef } from '../pull-request-actions/delete-branch-focus.ts'
import { css } from '@notrecode/design/css'
import { gotTitleEditMessage } from './pull-request-detail-panel-message.ts'
import type { PullRequestDetailPanelMessage } from './pull-request-detail-panel-message.ts'
import { shownTitleOf, TITLE_CHANGED_WARNING, TITLE_SAVE_FAILED, TitleEditMessage, titleSaveReasonTextOf } from './pull-request-title-edit.ts'
import type { TitleEditState } from './pull-request-title-edit.ts'

export const TitleEditButtonRef = Html.ref('PullRequestTitleEditButton', 'button')
export const TitleEditInputRef = Html.ref('PullRequestTitleInput', 'input')

const styles = {
  titleRow: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 0.5,
    minWidth: 0,
    minHeight: '28px',
    _hover: { '& [data-pr-title-edit-wrap]': { opacity: 1 } },
    '&:focus-within [data-pr-title-edit-wrap]': { opacity: 1 },
    touch: { '& [data-pr-title-edit-wrap]': { opacity: 1 } },
  }),
  title: css.class({
    flex: '1 1 0',
    minWidth: 0,
    overflowWrap: 'anywhere',
  }),
  leadingEditing: css.class({
    display: 'inline-flex',
    flex: 'none',
    alignSelf: 'flex-start',
    alignItems: 'center',
    height: '32px',
    marginLeft: '-1.5',
    phone: { height: '44px' },
  }),
  pencilWrap: css.class({
    display: 'inline-flex',
    flex: 'none',
    opacity: 0,
    transitionProperty: 'opacity',
    transitionDuration: 'fast',
    transitionTimingFunction: 'out',
    _motionReduce: { transitionProperty: 'none' },
  }),
  pencilGlyph: css.class({
    display: 'inline-flex',
    width: '12px',
    height: '12px',
    backgroundColor: 'currentColor',
    maskRepeat: 'no-repeat',
    maskPosition: 'center',
    maskSize: 'contain',
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='black' stroke-width='1.75' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M12 20h9'/%3E%3Cpath d='M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z'/%3E%3C/svg%3E")`,
  }),
  editor: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 0.5,
    flex: '1 1 0',
    minWidth: 0,
  }),
  input: css.class({ width: '100%', minWidth: 0, boxSizing: 'border-box' }),
  buttons: css.class({ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', flexWrap: 'wrap', gap: 0.5 }),
  warning: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 0.25,
    minWidth: 0,
    paddingBlock: 0.75,
    paddingInline: 1,
    borderRadius: 'md',
    backgroundColor: 'warning-subtle',
    color: 'fg',
    fontSize: 'xs',
  }),
  error: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 0.25,
    minWidth: 0,
    paddingBlock: 0.75,
    paddingInline: 1,
    borderRadius: 'md',
    backgroundColor: 'danger-subtle',
    color: 'danger-ink',
    fontSize: 'xs',
  }),
  noticeTitle: css.class({ margin: 0, fontWeight: 'medium', overflowWrap: 'anywhere' }),
  noticeText: css.class({ margin: 0, overflowWrap: 'anywhere' }),
}

export const PullRequestTitleHeader = <C extends View.Children<PullRequestDetailPanelMessage>>(
  h: Html.H<PullRequestDetailPanelMessage>,
  options: {
    readonly panelKey: string
    readonly number: number
    readonly detailTitle: string
    readonly viewerMayEdit: boolean
    readonly titleEdit: TitleEditState
    readonly titleAreaFinalFocus?: string | null
    readonly leading?: C
    readonly actions?: C
  },
) => {
  const { panelKey, titleEdit } = options
  const shownTitle = shownTitleOf(titleEdit, options.detailTitle)
  const editor = titleEdit.editor
  const saving = titleEdit.saving !== null
  const finalFocus = options.titleAreaFinalFocus ?? null
  const editButton =
    editor === null &&
    options.viewerMayEdit &&
    h.span
      .class(styles.pencilWrap)
      .attr('data-pr-title-edit-wrap', '')
      .children(
        h.button
          .attr('type', 'button')
          .class(`${buttonClasses.ghostXs} ${phoneTargets}`)
          .ref(TitleEditButtonRef.at(panelKey))
          .attr('aria-label', 'Edit title')
          .attr('data-tip', 'Edit title')
          .attr('data-pr-title-edit-button', panelKey)
          .on('click', gotTitleEditMessage(TitleEditMessage.ClickedEdit({ title: shownTitle })))
          .children(h.span.class(styles.pencilGlyph).attr('aria-hidden', 'true')),
      )
  const title =
    editor === null
      ? h.h1.attr('data-panel-title', '').class(`${panelClasses.title} ${styles.title}`).attr('data-tip', shownTitle).children(shownTitle)
      : h.div.class(styles.editor).children(
          h.input
            .class(`${panelClasses.input} ${styles.input}`)
            .ref(TitleEditInputRef.at(panelKey))
            .attr('type', 'text')
            .attr('aria-label', 'Pull request title')
            .attr('autocomplete', 'off')
            .attr('maxlength', String(PULL_REQUEST_TITLE_MAX_LENGTH))
            .attr('data-pr-title-input', panelKey)
            .attr('data-final-focus', finalFocus ?? undefined)
            .value(editor.draft)
            .on('input', ({ value }) => gotTitleEditMessage(TitleEditMessage.TypedTitle({ text: value })))
            .on(
              'keydown',
              ({ key, composing }) => {
                if (composing) {
                  return undefined
                }
                if (key === 'Enter') {
                  return gotTitleEditMessage(TitleEditMessage.ClickedSave())
                }
                return key === 'Escape' ? gotTitleEditMessage(TitleEditMessage.ClickedCancel()) : undefined
              },
              { preventDefault: true },
            ),
          editor.problem !== null &&
            (editor.problem._tag === 'ChangedOnForge'
              ? h.div
                  .class(styles.warning)
                  .attr('role', 'status')
                  .attr('data-pr-title-edit-changed', '')
                  .children(
                    h.p.class(styles.noticeTitle).children(TITLE_CHANGED_WARNING),
                    h.p.class(styles.noticeText).attr('data-pr-title-edit-current', '').children(`GitHub’s present title: ${editor.problem.current}`),
                    editor.problem.attempted !== editor.draft &&
                      h.p
                        .class(styles.noticeText)
                        .attr('data-pr-title-edit-attempted', '')
                        .children(`The title that was not saved: ${editor.problem.attempted}`),
                  )
              : h.div
                  .class(styles.error)
                  .attr('role', 'alert')
                  .attr('data-pr-title-edit-error', '')
                  .children(
                    h.p.class(styles.noticeTitle).children(TITLE_SAVE_FAILED),
                    h.p.class(styles.noticeText).children(titleSaveReasonTextOf(editor.problem.message)),
                    editor.problem.attempted !== editor.draft &&
                      h.p
                        .class(styles.noticeText)
                        .attr('data-pr-title-edit-attempted', '')
                        .children(`The title that was not saved: ${editor.problem.attempted}`),
                  )),
          h.div.class(styles.buttons).children(
            h.button
              .attr('type', 'button')
              .class(`${buttonClasses.ghostXs} ${phoneTargets}`)
              .disabled(saving)
              .attr('data-pr-title-cancel', panelKey)
              .on('keydown', ({ key, composing }) => (key === 'Escape' && !composing ? gotTitleEditMessage(TitleEditMessage.ClickedCancel()) : undefined), {
                preventDefault: true,
              })
              .on('click', gotTitleEditMessage(TitleEditMessage.ClickedCancel()))
              .children('Cancel'),
            h.button
              .attr('type', 'button')
              .class(`${buttonClasses.secondarySm} ${phoneTargets}`)
              .disabled(saving || editor.draft.trim() === '')
              .attr('aria-busy', String(saving))
              .attr('data-pr-title-save', panelKey)
              .on('keydown', ({ key, composing }) => (key === 'Escape' && !composing ? gotTitleEditMessage(TitleEditMessage.ClickedCancel()) : undefined), {
                preventDefault: true,
              })
              .on('click', gotTitleEditMessage(TitleEditMessage.ClickedSave()))
              .children(saving ? 'Saving…' : 'Save'),
          ),
        )
  return h.header
    .attr('data-panel-header', '')
    .attr('tabindex', '-1')
    .attr('data-final-focus', finalFocus !== null && editor === null ? finalFocus : undefined)
    .ref(PullRequestTitleAreaRef.at(panelKey))
    .class(panelClasses.header)
    .children(
      h.span.class(panelClasses.grip).attr('data-grip', 'tab').attr('aria-hidden', 'true'),
      h.div
        .class(panelClasses.heading)
        .children(
          h.div
            .class(`${panelClasses.titleRow} ${styles.titleRow}`)
            .children(
              !(options.leading === undefined || options.leading.length === 0) &&
                h.span.class(editor === null ? panelClasses.leading : styles.leadingEditing).children(options.leading),
              title,
              editButton,
            ),
        ),
      !(options.actions === undefined || options.actions.length === 0) && h.div.class(panelClasses.actions).children(options.actions),
    )
}
