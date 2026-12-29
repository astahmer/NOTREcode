import type { Html } from '@effect/ui/html'
import { UiSchema } from '@effect/ui'
import { Dialog } from '@effect/ui-kit'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { closeButton, dialogClasses } from '@notrecode/web-plugin/dialog-chrome'
import { Schema } from 'effect'
import { PullRequestAction } from '../../domain/pull-request-action.ts'
import type { PullRequestDetail } from '../../domain/pull-request-detail.ts'
import { repositorySlug } from '../../domain/forge-repository.ts'
import { PullRequestTarget, pullRequestTargetKey } from '../../domain/pull-request-target.ts'
import { css } from '@notrecode/design/css'

export const DELETE_BRANCH_DIALOG_ID = 'pull-request-delete-branch'

// oxlint-disable-next-line antislop/no-export-bag -- the delete branch dialog seam: the actions menu, detail panel and view and the delete branch tests share its state, message schema, ids and action decoding
export const deleteBranchDialogIdOf = (panelKey: string): string => `${DELETE_BRANCH_DIALOG_ID}-${panelKey.replaceAll(/[^A-Za-z0-9_-]+/gu, '-')}`

export const DeleteBranchDialogState = Schema.Struct({
  pullRequest: PullRequestTarget,
  branch: Schema.NonEmptyString,
  headRepository: Schema.String,
  headSha: Schema.NonEmptyString,
})
export type DeleteBranchDialogState = typeof DeleteBranchDialogState.Type

export const DeleteBranchMessage = UiSchema.TaggedEnum({
  Cancelled: {},
  Confirmed: {},
})
export type DeleteBranchMessage = typeof DeleteBranchMessage.Type

export const deleteBranchHeadRepositoryOf = (detail: PullRequestDetail): string => detail.headRepository ?? repositorySlug(detail.repository)

export const openedDeleteBranchDialog = (detail: PullRequestDetail, pullRequest: PullRequestTarget): DeleteBranchDialogState | null =>
  detail.state === 'open' || !detail.headBranchExists || detail.headBranch === '' || detail.headSha === ''
    ? null
    : {
        pullRequest,
        branch: detail.headBranch,
        headRepository: deleteBranchHeadRepositoryOf(detail),
        headSha: detail.headSha,
      }

export const deleteBranchActionOfDialog = (dialog: DeleteBranchDialogState): PullRequestAction =>
  PullRequestAction.cases['delete-branch'].make({ expectedHeadSha: dialog.headSha })

export const deleteBranchDialogClosesOnRefresh = (detail: PullRequestDetail): boolean => detail.state === 'open' || !detail.headBranchExists

const styles = {
  text: css.class({ margin: 0, fontSize: 'sm', overflowWrap: 'anywhere' }),
}

export interface DeleteBranchDialogMessages<M> {
  readonly cancelled: M
  readonly confirmed: M
}

export const DeleteBranchDialog = <M>(
  h: Html.H<M>,
  options: { readonly dialog: DeleteBranchDialogState; readonly messages: DeleteBranchDialogMessages<M> },
) => {
  const { dialog, messages } = options
  const panelKey = pullRequestTargetKey(dialog.pullRequest)
  return Dialog(h, {
    key: DELETE_BRANCH_DIALOG_ID,
    props: { open: true, id: deleteBranchDialogIdOf(panelKey), modal: true, disablePointerDismissal: true },
    onEmit: {
      RequestedOpen: () => undefined,
      RequestedClose: ({ reason }) => (reason === 'outside-press' ? undefined : messages.cancelled),
      Settled: () => undefined,
    },
    view: kitDialog =>
      h.div.attr('data-pr-delete-branch-dialog', `${dialog.pullRequest.repository}#${dialog.pullRequest.number}`).children(
        kitDialog
          .portal(h.dialog)
          ?.attr('role', 'alertdialog')
          .children(
            kitDialog.backdrop(h.div.class(dialogClasses.backdrop)),
            kitDialog
              .viewport(h.div.class(dialogClasses.layer))
              .children(
                kitDialog
                  .popup(h.div.class(dialogClasses.sheet))
                  .children(
                    h.div
                      .class(dialogClasses.head)
                      .children(
                        kitDialog.title(h.h2.class(dialogClasses.title)).children(`Delete branch ${dialog.branch}?`),
                        closeButton(h, { onPress: messages.cancelled }),
                      ),
                    kitDialog
                      .description(h.p.class(styles.text).attr('data-pr-delete-branch-description', ''))
                      .children(`This deletes ${dialog.branch} from ${dialog.headRepository}. Local branches and worktrees are not changed.`),
                    h.div
                      .class(dialogClasses.actions)
                      .children(
                        kitDialog.initialFocus(
                          h.button
                            .attr('type', 'button')
                            .class(buttonClasses.secondarySm)
                            .attr('data-pr-delete-branch-cancel', '')
                            .on('click', messages.cancelled)
                            .children('Cancel'),
                        ),
                        h.button
                          .attr('type', 'button')
                          .class(buttonClasses.danger)
                          .attr('data-pr-delete-branch-confirm', '')
                          .on('click', messages.confirmed)
                          .children('Confirm'),
                      ),
                  ),
              ),
          ),
      ),
  })
}
