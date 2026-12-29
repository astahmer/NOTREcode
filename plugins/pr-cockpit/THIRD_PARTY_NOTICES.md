# Third-party notices

## T3 Code

`plugins/pr-cockpit/src/domain/test-file.ts` adapted from `packages/shared/src/changedFileKind.ts`.
`plugins/pr-cockpit/src/domain/pull-request-labels.ts` adapted from `packages/client-runtime/src/pullRequestSelection.ts`, `packages/shared/src/pullRequestComposerTrigger.ts` and `packages/shared/src/path.ts`.
`plugins/pr-cockpit/src/ui/pull-request-labels/labels-view.ts` adapted from `apps/web/src/components/pullRequest/PullRequestLabelPicker.tsx` and `PullRequestCandidatePicker.tsx`.
`plugins/pr-cockpit/src/ui/pull-request-actions/inline-confirm.ts` adapted from `apps/web/src/components/pullRequest/useInlineActionConfirm.ts`.
`plugins/pr-cockpit/src/ui/pull-request-actions/pull-request-actions-menu.ts` adapted from `apps/web/src/components/pullRequest/PullRequestActionsMenu.tsx`.
`plugins/pr-cockpit/src/ui/pull-request-actions/pull-request-action-state.ts` and `plugins/pr-cockpit/src/ui/pull-request-actions/pull-request-action-view.ts` take action words from `apps/web/src/components/pullRequest/usePullRequestActions.ts` and `apps/web/src/components/pullRequest/PullRequestDetailPanel.tsx`.
`plugins/pr-cockpit/src/ui/pull-request-actions/revert-menu-entry.ts` adapted from `apps/web/src/components/pullRequest/PullRequestActionsMenu.tsx`.
`plugins/pr-cockpit/src/server/github/github-pull-request-revert.ts` adapted from `packages/source-control-github/src/server/GitHubPullRequestApi.ts` and its `revertPullRequest` mutation.
`plugins/pr-cockpit/src/domain/markdown-task-edits.ts` adapted from `packages/shared/src/markdownTaskEdits.ts`.
`plugins/pr-cockpit/src/ui/components/markdown.ts` task checkbox handling adapted from `apps/web/src/markdown/wordsHast.ts` and `apps/web/src/components/ChatMarkdown.tsx`.
`plugins/pr-cockpit/src/ui/pull-request-detail/description-edit-state.ts` description draft adapted from `packages/client-runtime/src/pullRequestEditing.ts`.
`plugins/pr-cockpit/src/ui/pull-request-detail/description-edit-view.ts` description editor adapted from `apps/web/src/components/pullRequest/PullRequestMarkdownEditor.tsx` and `apps/web/src/components/pullRequest/PullRequestSummaryTab.tsx`.

`plugins/pr-cockpit/src/server/github/github-branch-deletion.ts` adapted from `packages/source-control-github/src/server/GitHubPullRequestApi.ts`.

`plugins/pr-cockpit/src/ui/pull-request-actions/delete-branch-dialog.ts` adapted from `apps/web/src/components/pullRequest/PullRequestDetailPanel.tsx`.

`plugins/pr-cockpit/src/ui/pull-request-actions/delete-branch-menu-entry.ts` adapted from `apps/web/src/components/pullRequest/PullRequestActionsMenu.tsx`.

`plugins/pr-cockpit/src/ui/pull-request-actions/pull-request-action-view.ts` includes failure hint wording from `apps/web/src/components/pullRequest/PullRequestDetailPanel.tsx`.

`plugins/pr-cockpit/src/server/github/github-auto-merge.ts` adapts the auto-merge refusal hints from `apps/web/src/components/pullRequest/PullRequestDetailPanel.tsx`.

`plugins/pr-cockpit/src/ui/pull-request-actions/auto-merge-state.ts` and `plugins/pr-cockpit/src/ui/pull-request-actions/auto-merge-menu-entries.ts` adapt auto-merge labels, method choice and control rules from `apps/web/src/components/pullRequest/pullRequestDetail.logic.ts`, `PullRequestDetailPanel.tsx` and `PullRequestActionsMenu.tsx`.

`plugins/pr-cockpit/src/ui/pull-request-actions/pull-request-action-view.ts` also adapts the auto-merge button and badge from `apps/web/src/components/pullRequest/PullRequestDetailActions.tsx`.

MIT License

Copyright (c) 2026 T3 Tools Inc.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
