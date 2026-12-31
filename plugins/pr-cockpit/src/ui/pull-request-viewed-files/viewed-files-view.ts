import { Match } from 'effect'
import { Html } from '@effect/ui/html'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import type { PullRequestFile } from '../../domain/pull-request-files.ts'
import { css } from '@notrecode/design/css'
import { gotViewedFilesMessage } from '../pull-request-detail/pull-request-detail-panel-message.ts'
import type { ReviewH } from '../pull-request-review/review-context.ts'
import { ViewedFilesMessage } from './viewed-files-message.ts'
import { ownValueOf, viewedCountOf, viewedFileStateIn } from './viewed-files-state.ts'
import type { ViewedFilesHere, ViewedFileWrite } from './viewed-files-state.ts'

const styles = {
  toggle: css.class({
    flex: 'none',
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    minHeight: '28px',
    paddingBlock: 0.25,
    paddingInline: 0.75,
    marginRight: 0.75,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border-strong',
    borderRadius: 'sm',
    backgroundColor: 'bg',
    color: 'fg-muted',
    fontSize: 'xs',
    whiteSpace: 'nowrap',
    cursor: 'pointer',
    '&[aria-pressed="true"]': { borderColor: 'accent', backgroundColor: 'accent-subtle', color: 'accent-ink' },
    '&[aria-busy="true"]': { cursor: 'progress' },
    phone: { minHeight: 'tap', paddingInline: 1.25 },
  }),
  aside: css.class({ display: 'flex', flexDirection: 'column', minWidth: 0 }),
  changed: css.class({
    margin: 0,
    paddingBlock: 0.5,
    paddingInline: 1,
    backgroundColor: 'warning-subtle',
    color: 'warning-ink',
    fontSize: 'xs',
    overflowWrap: 'anywhere',
  }),
  problem: css.class({
    margin: 0,
    paddingBlock: 0.5,
    paddingInline: 1,
    backgroundColor: 'danger-subtle',
    color: 'danger-ink',
    fontSize: 'sm',
    overflowWrap: 'anywhere',
  }),
  readProblem: css.class({ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 0.75, minWidth: 0 }),
  readProblemText: css.class({ margin: 0, color: 'danger-ink', fontSize: 'sm', overflowWrap: 'anywhere' }),
  note: css.class({ margin: 0, color: 'fg-muted', fontSize: 'sm', overflowWrap: 'anywhere' }),
  count: css.class({ color: 'fg-muted', fontSize: 'sm' }),
}

export const ViewedFileToggleRef = Html.ref('ViewedFileToggle', 'button')

export const ViewedFileToggle = (h: ReviewH, options: { readonly file: PullRequestFile; readonly viewed: ViewedFilesHere | undefined }) => {
  const { file, viewed } = options
  if (viewed === undefined || viewed.answer === null) {
    return false
  }
  const state = viewedFileStateIn(viewed.answer, file.path)
  if (state === 'unknown') {
    return false
  }
  const write = ownValueOf(viewed.writes, file.path)
  const busy = write?._tag === 'Busy'
  return h.button
    .attr('type', 'button')
    .class(styles.toggle)
    .ref(ViewedFileToggleRef.at(file.path))
    .attr('data-pr-viewed-toggle', file.path)
    .attr('aria-label', `Mark ${file.path} as viewed`)
    .attr('aria-pressed', String(state === 'viewed'))
    .attr('aria-busy', String(busy))
    .attr('aria-disabled', String(busy))
    .on('click', gotViewedFilesMessage(ViewedFilesMessage.ClickedToggle({ path: file.path })))
    .on('keydown', ({ key, repeat }) => (key === 'Enter' && repeat ? gotViewedFilesMessage(ViewedFilesMessage.CompletedFocusToggle()) : undefined), {
      preventDefault: true,
    })
    .children(busy ? 'Saving…' : 'Viewed')
}

const problemTexts = (write: Exclude<ViewedFileWrite, { readonly _tag: 'Busy' }>, forgeName: string): string => {
  return Match.valueTags(write, {
    HeadMoved: () => {
      return 'New commits were pushed since you read this file, so it was not marked as viewed.'
    },
    Failed: write => {
      return `Not changed: ${write.message}`
    },
    Unconfirmed: write => {
      return `${forgeName} did not confirm the change. ${write.message}`
    },
  })
}

export const ViewedFileAside = (
  h: ReviewH,
  options: { readonly file: PullRequestFile; readonly viewed: ViewedFilesHere | undefined; readonly forgeName: string },
) => {
  const { file, viewed, forgeName } = options
  if (viewed === undefined) {
    return false
  }
  const changedSince = viewed.answer !== null && viewedFileStateIn(viewed.answer, file.path) === 'changed-since-viewed'
  const write = ownValueOf(viewed.writes, file.path)
  const problem = write !== undefined && write._tag !== 'Busy' ? write : null
  if (!changedSince && problem === null) {
    return false
  }
  return h.div
    .class(styles.aside)
    .children(
      changedSince && h.p.class(styles.changed).attr('data-pr-viewed-changed', '').children('Changed since you viewed it'),
      problem !== null &&
        h.p
          .class(styles.problem)
          .attr('role', 'alert')
          .attr('data-pr-viewed-problem', file.path)
          .attr('data-pr-viewed-write', problem._tag)
          .children(problemTexts(problem, forgeName)),
    )
}

export const ViewedFilesReadProblem = (h: ReviewH, options: { readonly viewed: ViewedFilesHere }) => {
  const { viewed } = options
  if (viewed.failure === null) {
    return false
  }
  const again = viewed.answer !== null
  return h.div
    .class(styles.readProblem)
    .attr('data-pr-viewed-read-problem', '')
    .children(
      h.p
        .class(styles.readProblemText)
        .attr('role', 'alert')
        .children(`${again ? 'The marks could not be read again' : 'The marks could not be read'}: ${viewed.failure}`),
      h.button
        .attr('type', 'button')
        .class(buttonClasses.secondarySm)
        .on('click', gotViewedFilesMessage(ViewedFilesMessage.RetriedRead()))
        .children('Retry'),
    )
}

export const ViewedFilesCount = (h: ReviewH, options: { readonly files: ReadonlyArray<PullRequestFile>; readonly viewed: ViewedFilesHere }) => {
  const { answer } = options.viewed
  if (answer === null) {
    return false
  }
  const { viewed, total } = viewedCountOf(options.files, answer)
  if (total === 0) {
    return false
  }
  return h.span
    .class(styles.count)
    .attr('data-pr-files-viewed', String(viewed))
    .attr('data-pr-files-viewed-total', String(total))
    .children(`${viewed} of ${total} files viewed`)
}

export const ViewedFilesTruncatedNote = (h: ReviewH, options: { readonly viewed: ViewedFilesHere; readonly forgeName: string }) =>
  options.viewed.answer?.truncated === true &&
  h.p
    .class(styles.note)
    .attr('data-pr-viewed-truncated', '')
    .children(`${options.forgeName}'s marks were only read for part of the files; files without a mark are unknown.`)
