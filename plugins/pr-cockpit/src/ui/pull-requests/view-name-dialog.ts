import { Dialog } from '@effect/ui-kit'
import type { Html } from '@effect/ui/html'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { closeButton, dialogClasses } from '@notrecode/web-plugin/dialog-chrome'
import { panelClasses, PanelParts } from '@notrecode/web-plugin/panel'
import { css } from '@notrecode/design/css'
import { PullRequestListPanelMessage } from './pull-request-list-panel-message.ts'
import { SAVED_VIEW_NAME_MAX_LENGTH, viewNameProblem } from './saved-views.ts'
import type { SavedView } from './saved-views.ts'
import { SAVED_VIEWS_BUTTON_ID } from './saved-views-menu.ts'
import type { ViewNameDialogState } from './saved-views-state.ts'

type H = Html.H<PullRequestListPanelMessage>

const PROBLEM_ID = 'pull-request-view-name-problem'

const styles = {
  form: css.class({ display: 'flex', flexDirection: 'column', gap: 1.5, margin: 0, minWidth: 0 }),
  field: css.class({ display: 'flex', flexDirection: 'column', gap: 0.5, minWidth: 0, fontSize: 'sm' }),
  problem: css.class({ minHeight: '20px', margin: 0, color: 'danger-ink', fontSize: 'sm' }),
}

export const ViewNameDialog = (h: H, options: { readonly dialog: ViewNameDialogState; readonly views: ReadonlyArray<SavedView> }) => {
  const { dialog, views } = options
  const problem = dialog.touched || dialog.name !== '' ? viewNameProblem(views, dialog.name, dialog.renamedId) : null
  const close = PullRequestListPanelMessage.ClosedViewNameDialog()
  return Dialog(h, {
    key: 'pull-request-view-name',
    props: { open: true, id: 'pull-request-view-name', triggerId: SAVED_VIEWS_BUTTON_ID },
    onEmit: { RequestedOpen: () => undefined, RequestedClose: () => close, Settled: () => undefined },
    view: kitDialog =>
      h.div.attr('data-pr-view-name', '').children(
        kitDialog.portal(h.dialog)?.children(
          kitDialog.backdrop(h.div.class(dialogClasses.backdrop)),
          kitDialog.viewport(h.div.class(dialogClasses.layer)).children(
            kitDialog.popup(h.div.class(dialogClasses.sheet)).children(
              h.div
                .class(dialogClasses.head)
                .children(
                  kitDialog.title(h.h2.class(dialogClasses.title)).children(dialog.renamedId === null ? 'Save current view' : 'Rename view'),
                  closeButton(h, { onPress: close }),
                ),
              dialog.notice !== null && PanelParts.error(h, { message: dialog.notice }),
              h.form
                .class(styles.form)
                .attr('novalidate', '')
                .on('submit', () => PullRequestListPanelMessage.SubmittedViewName())
                .children(
                  h.label.class(styles.field).children(
                    'Name',
                    kitDialog.initialFocus(
                      h.input
                        .class(panelClasses.input)
                        .attr('type', 'text')
                        .attr('autocomplete', 'off')
                        .attr('maxlength', String(SAVED_VIEW_NAME_MAX_LENGTH))
                        .attr('aria-invalid', String(problem !== null))
                        .attr('aria-describedby', PROBLEM_ID)
                        .value(dialog.name)
                        .on('input', ({ value }) => PullRequestListPanelMessage.UpdatedViewName({ name: value })),
                    ),
                  ),
                  h.p.class(styles.problem).attr('id', PROBLEM_ID).attr('aria-live', 'polite').children(problem),
                  h.div.class(dialogClasses.actions).children(
                    h.button
                      .attr('type', 'button')
                      .class(buttonClasses.secondarySm)
                      .on('click', () => close)
                      .children('Cancel'),
                    h.button
                      .attr('type', 'submit')
                      .class(buttonClasses.primarySm)
                      .children(dialog.renamedId === null ? 'Save' : 'Rename'),
                  ),
                ),
            ),
          ),
        ),
      ),
  })
}
