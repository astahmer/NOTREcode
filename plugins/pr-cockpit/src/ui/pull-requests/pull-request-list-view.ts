import type { Html } from '@effect/ui/html'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { panelClasses, panelIcons, PanelParts } from '@notrecode/web-plugin/panel'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { SelectField, selectFieldClasses } from '@notrecode/web-plugin/select-field'
import { Match, Option, Schema } from 'effect'
import { PullRequestListProblem } from '../../contracts/pull-request-list-contract.ts'
import type { PullRequestListReadEnd, RepositoryInScope } from '../../contracts/pull-request-list-contract.ts'
import { repositoryKey } from '../../domain/forge-repository.ts'
import type { ProjectRef } from '../../domain/forge-repository.ts'
import { projectNamesOf, projectsInFilter } from '../../domain/project-filter.ts'
import type { ProjectFilter } from '../../domain/project-filter.ts'
import type { ForgeSignIn } from '../../domain/forge-sign-in.ts'
import { groupPullRequestsByInvolvement } from '../../domain/involvement-groups.ts'
import { PullRequestSort, sortPullRequests } from '../../domain/merge-readiness.ts'
import {
  AUTHOR_FILTER_ME,
  authorOfFilter,
  ChecksFilter,
  DraftFilter,
  matchesPullRequestFilters,
  ReviewFilter,
  sameAuthorFilter,
} from '../../domain/pull-request-filters.ts'
import type { AuthorFilter, InvolvementFilter, LabelFilter, PullRequestStateFilter } from '../../domain/pull-request-filters.ts'
import { pullRequestTargetOf } from '../../domain/pull-request-target.ts'
import type { PullRequestListEntry, ViewerInvolvement } from '../../domain/pull-request.ts'
import { ForgeSignInState } from '../components/forge-sign-in-state.ts'
import { PullRequestRow, pullRequestRowKey } from '../components/pull-request-row.ts'
import { css } from '@notrecode/design/css'
import { nextPullRequestListCursorOf, PullRequestListUnreadable, pullRequestListItemsOf } from '../queries/list-pull-requests.ts'
import type { PullRequestListPage, PullRequestListPages } from '../queries/list-pull-requests.ts'
import { latestValueOf } from '../queries/remote-answer.ts'
import type { RemoteAnswer } from '../queries/remote-answer.ts'
import { RestoreFocusAfterRemount } from './focus-after-remount.ts'
import { PullRequestListPanelMessage } from './pull-request-list-panel-message.ts'
import { hasNonDefaultFilters, labelsOfParams, projectsOfParams, pullRequestFiltersOf, pullRequestListArgsKey } from './pull-request-list-params.ts'
import type { ListPullRequestsArgs, PullRequestListParams } from './pull-request-list-params.ts'
import { describePullRequestListProblem, unreadForgesOf } from './pull-request-list-problems.ts'
import { selectedViewOf } from './saved-views.ts'
import { SavedViewsMenu } from './saved-views-menu.ts'
import type { SavedViewsState } from './saved-views-state.ts'

type H = Html.H<PullRequestListPanelMessage>

export type PullRequestListAnswer = RemoteAnswer<PullRequestListPages, PullRequestListUnreadable>

export const PullRequestListMoreState = Schema.Union([
  Schema.TaggedStruct('Idle', {}),
  Schema.TaggedStruct('Loading', {}),
  Schema.TaggedStruct('Failed', { failure: PullRequestListUnreadable }),
])
export type PullRequestListMoreState = typeof PullRequestListMoreState.Type

export type PullRequestListMore =
  | { readonly _tag: 'End' }
  | { readonly _tag: 'Available' }
  | { readonly _tag: 'Loading' }
  | { readonly _tag: 'Failed'; readonly error: PullRequestListUnreadable }

const styles = {
  searchForm: css.class({ display: 'flex', flex: '1 1 240px', minWidth: 0, maxWidth: '420px' }),
  searchInput: css.class({ maxWidth: 'none' }),
  filters: css.class({ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 1, minWidth: 0 }),
  picker: css.class({ display: 'inline-flex', minWidth: 0, maxWidth: '220px' }),
  stale: css.class({ opacity: 0.6, transitionProperty: 'opacity', transitionDuration: 'base', transitionTimingFunction: 'out' }),
  /** For assistive technology only, since `PanelParts.header` gives its subtitle no role; out of the flow, so it adds no gap. */
  announced: css.class({ position: 'absolute', width: '1px', height: '1px', margin: 0, overflow: 'hidden', clipPath: 'inset(50%)', whiteSpace: 'nowrap' }),
  groups: css.class({ display: 'flex', flexDirection: 'column', gap: 2.5, minWidth: 0 }),
  groupCount: css.class({ color: 'fg-subtle', fontSize: 'sm', fontVariantNumeric: 'tabular-nums' }),
  more: css.class({ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 0.75 }),
  banner: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 0.75,
    margin: 0,
    paddingBlock: 1.25,
    paddingInline: 1.5,
    borderRadius: 'md',
    backgroundColor: 'warning-subtle',
    color: 'warning-ink',
    fontSize: 'sm',
    overflowWrap: 'anywhere',
  }),
  bannerTitle: css.class({ margin: 0, fontSize: 'sm', fontWeight: 'medium' }),
  bannerSentence: css.class({ margin: 0 }),
  bannerList: css.class({ display: 'flex', flexDirection: 'column', gap: 0.5, margin: 0, paddingLeft: 2 }),
  bannerSubject: css.class({ fontWeight: 'medium' }),
}

const stateChoices: ReadonlyArray<{ readonly value: PullRequestStateFilter; readonly label: string }> = [
  { value: 'open', label: 'Open' },
  { value: 'closed', label: 'Closed' },
  { value: 'merged', label: 'Merged' },
  { value: 'all', label: 'All' },
]
const involvementChoices: ReadonlyArray<{ readonly value: InvolvementFilter; readonly label: string }> = [
  { value: 'all', label: 'Everyone' },
  { value: 'authored', label: 'Authored' },
  { value: 'reviewing', label: 'Reviewing' },
]
const draftChoices: ReadonlyArray<{ readonly value: DraftFilter; readonly label: string }> = [
  { value: 'any', label: 'Drafts included' },
  { value: 'only', label: 'Drafts only' },
  { value: 'hide', label: 'No drafts' },
]
const reviewChoices: ReadonlyArray<{ readonly value: ReviewFilter; readonly label: string }> = [
  { value: 'any', label: 'Any review' },
  { value: 'approved', label: 'Approved' },
  { value: 'changes-requested', label: 'Changes requested' },
  { value: 'review-required', label: 'Review required' },
  { value: 'none', label: 'No review needed' },
]
const checksChoices: ReadonlyArray<{ readonly value: ChecksFilter; readonly label: string }> = [
  { value: 'any', label: 'Any checks' },
  { value: 'passing', label: 'Checks passing' },
  { value: 'failing', label: 'Checks failing' },
  { value: 'pending', label: 'Checks pending' },
  { value: 'none', label: 'No checks' },
]
const sortChoices: ReadonlyArray<{ readonly value: PullRequestSort; readonly label: string }> = [
  { value: 'merge-readiness', label: 'Merge readiness' },
  { value: 'blocked-on-me', label: 'Blocked on me' },
  { value: 'recently-updated', label: 'Recently updated' },
  { value: 'newest', label: 'Newest shown' },
  { value: 'oldest', label: 'Oldest shown' },
  { value: 'largest', label: 'Largest shown' },
  { value: 'smallest', label: 'Smallest shown' },
]

const decodeDraft = Schema.decodeUnknownOption(DraftFilter)
const decodeReview = Schema.decodeUnknownOption(ReviewFilter)
const decodeChecks = Schema.decodeUnknownOption(ChecksFilter)
const decodeSort = Schema.decodeUnknownOption(PullRequestSort)

const ToolbarSelect = (
  h: H,
  options: {
    readonly key: string
    readonly label: string
    readonly value: string
    readonly choices: ReadonlyArray<{ readonly value: string; readonly label: string }>
    readonly onChange: (value: string) => PullRequestListPanelMessage | undefined
  },
) =>
  h.span.attr('data-pr-focus', options.key).children(
    SelectField(h, {
      key: options.key,
      props: {
        id: `pr-cockpit-${options.key}`,
        label: options.label,
        value: options.value,
        options: options.choices,
      },
      onEmit: { Changed: ({ value }) => options.onChange(value) },
    }),
  )

const authorChoiceLabel = (author: AuthorFilter): string =>
  author === '' ? 'Any author' : sameAuthorFilter(author, AUTHOR_FILTER_ME) ? 'By me' : `By ${authorOfFilter(author).login}`

const labelChoiceLabel = (labels: LabelFilter): string => {
  const [first] = labels
  return first === undefined ? 'Any label' : labels.length === 1 ? first : `${labels.length} labels`
}

const projectChoiceLabel = (names: ReadonlyArray<string>): string => {
  const [first] = names
  return first === undefined ? 'Every project' : names.length === 1 ? first : `${names.length} projects`
}

const PickerButton = (
  h: H,
  options: {
    readonly key: 'projects' | 'author' | 'labels'
    readonly label: string
    readonly text: string
    readonly names: string
    readonly open: PullRequestListPanelMessage
  },
) =>
  h.span
    .class(styles.picker)
    .attr('data-pr-focus', options.key)
    .children(
      h.button
        .attr('type', 'button')
        .class(selectFieldClasses.trigger)
        .attr('aria-haspopup', 'dialog')
        .attr('aria-label', `${options.label}: ${options.names}`)
        .attr('data-tip', options.names)
        .on('click', () => options.open)
        .children(
          h.span.class(selectFieldClasses.value).children(options.text),
          h.span.class(`${iconMasks.chevronDown} ${selectFieldClasses.chevron}`).attr('aria-hidden', 'true'),
        ),
    )

export const PullRequestListToolbar = (
  h: H,
  options: { readonly params: PullRequestListParams; readonly knownProjects: ReadonlyArray<ProjectRef>; readonly savedViews: SavedViewsState },
) => {
  const { params, savedViews } = options
  const labels = labelsOfParams(params)
  const projectNames = projectNamesOf(projectsOfParams(params), options.knownProjects)
  return h.div
    .class(panelClasses.toolbar)
    .attr('data-pr-toolbar', '')
    .onMount(RestoreFocusAfterRemount({}))
    .children(
      h.form
        .class(styles.searchForm)
        .attr('role', 'search')
        .on('submit', () => PullRequestListPanelMessage.SubmittedSearch())
        .children(
          h.input
            .class(`${panelClasses.search} ${styles.searchInput}`)
            .attr('type', 'search')
            .attr('aria-label', 'Search pull requests')
            .attr('placeholder', 'Search number, title, repository, branch, author')
            .attr('data-pr-focus', 'search')
            .value(params.search)
            .on('input', ({ value }) => PullRequestListPanelMessage.UpdatedSearch({ search: value })),
        ),
      h.div.class(styles.filters).children(
        SavedViewsMenu(h, { state: savedViews, selected: selectedViewOf(savedViews.views, savedViews.pickedId, params) }),
        PanelParts.segmented(h, {
          label: 'State',
          value: params.state,
          options: stateChoices,
          onPick: value => PullRequestListPanelMessage.ClickedStateFilter({ state: stateChoices.find(choice => choice.value === value)?.value ?? 'open' }),
        }).attr('data-pr-focus', 'state'),
        PanelParts.segmented(h, {
          label: 'Involvement',
          value: params.involvement,
          options: involvementChoices,
          onPick: value =>
            PullRequestListPanelMessage.ClickedInvolvementFilter({ involvement: involvementChoices.find(choice => choice.value === value)?.value ?? 'all' }),
        }).attr('data-pr-focus', 'involvement'),
      ),
      h.div.class(styles.filters).children(
        PickerButton(h, {
          key: 'projects',
          label: 'Projects',
          text: projectChoiceLabel(projectNames),
          names: projectNames.length === 0 ? projectChoiceLabel(projectNames) : projectNames.join(', '),
          open: PullRequestListPanelMessage.OpenedFilterPicker({ kind: 'projects' }),
        }),
        ToolbarSelect(h, {
          key: 'draft',
          label: 'Drafts',
          value: params.draft,
          choices: draftChoices,
          onChange: value => Option.getOrUndefined(Option.map(decodeDraft(value), draft => PullRequestListPanelMessage.ChangedDraftFilter({ draft }))),
        }),
        ToolbarSelect(h, {
          key: 'review',
          label: 'Review',
          value: params.review,
          choices: reviewChoices,
          onChange: value => Option.getOrUndefined(Option.map(decodeReview(value), review => PullRequestListPanelMessage.ChangedReviewFilter({ review }))),
        }),
        ToolbarSelect(h, {
          key: 'checks',
          label: 'Checks',
          value: params.checks,
          choices: checksChoices,
          onChange: value => Option.getOrUndefined(Option.map(decodeChecks(value), checks => PullRequestListPanelMessage.ChangedChecksFilter({ checks }))),
        }),
        PickerButton(h, {
          key: 'author',
          label: 'Author',
          text: authorChoiceLabel(params.author),
          names: authorChoiceLabel(params.author),
          open: PullRequestListPanelMessage.OpenedFilterPicker({ kind: 'authors' }),
        }),
        PickerButton(h, {
          key: 'labels',
          label: 'Labels',
          text: labelChoiceLabel(labels),
          names: labels.length === 0 ? labelChoiceLabel(labels) : labels.join(', '),
          open: PullRequestListPanelMessage.OpenedFilterPicker({ kind: 'labels' }),
        }),
        ToolbarSelect(h, {
          key: 'sort',
          label: 'Sort',
          value: params.sort,
          choices: sortChoices,
          onChange: value => Option.getOrUndefined(Option.map(decodeSort(value), sort => PullRequestListPanelMessage.ChangedSort({ sort }))),
        }),
      ),
    )
}

interface ListedPullRequests {
  readonly entries: ReadonlyArray<PullRequestListEntry>
  readonly repositories: ReadonlyArray<RepositoryInScope>
  readonly problems: ReadonlyArray<PullRequestListProblem>
  readonly receivedAtMillis: number
  readonly readEnds: ReadonlyArray<PullRequestListReadEnd>
}

export type PullRequestListDisplay =
  | { readonly _tag: 'Loading' }
  | { readonly _tag: 'Failed'; readonly error: PullRequestListUnreadable }
  | { readonly _tag: 'SignInRequired'; readonly forges: ReadonlyArray<ForgeSignIn> }
  | {
      readonly _tag: 'Listed'
      readonly listed: ListedPullRequests
      readonly more: PullRequestListMore
      readonly reading: boolean
      readonly refetchFailure: PullRequestListUnreadable | null
    }
  | { readonly _tag: 'HeldFromOtherFilters'; readonly listed: ListedPullRequests }

const problemKey = Schema.encodeSync(Schema.fromJsonString(Schema.toCodecJson(PullRequestListProblem)))

const listedOf = (pages: ReadonlyArray<PullRequestListPage>): ListedPullRequests => {
  const answers = pages.flatMap(page => (page.answer._tag === 'Listed' ? [page.answer] : []))
  const problems = new Map(answers.flatMap(answer => answer.problems).map(problem => [problemKey(problem), problem]))
  return {
    entries: pullRequestListItemsOf(pages),
    repositories: answers[0]?.repositories ?? [],
    problems: [...problems.values()],
    receivedAtMillis: pages[0]?.receivedAtMillis ?? 0,
    readEnds: answers[0]?.readEnds ?? [],
  }
}

const moreOf = (pages: ReadonlyArray<PullRequestListPage>, more: PullRequestListMoreState): PullRequestListMore => {
  const last = pages.at(-1)
  if (last === undefined || Option.isNone(nextPullRequestListCursorOf(last))) {
    return { _tag: 'End' }
  }
  return Match.valueTags(more, {
    Idle: (): PullRequestListMore => {
      return { _tag: 'Available' }
    },
    Loading: (): PullRequestListMore => {
      return { _tag: 'Loading' }
    },
    Failed: (more): PullRequestListMore => {
      return { _tag: 'Failed', error: more.failure }
    },
  })
}

const displayOfPages = (
  pages: ReadonlyArray<PullRequestListPage>,
  more: PullRequestListMoreState,
  reading: boolean,
  refetchFailure: PullRequestListUnreadable | null,
): PullRequestListDisplay => {
  const first = pages[0]
  return first !== undefined && first.answer._tag === 'SignInRequired'
    ? { _tag: 'SignInRequired', forges: first.answer.forges }
    : { _tag: 'Listed', listed: listedOf(pages), more: moreOf(pages, more), reading, refetchFailure }
}

export const displayPullRequestList = (answer: PullRequestListAnswer, more: PullRequestListMoreState, args: ListPullRequestsArgs): PullRequestListDisplay => {
  const held = latestValueOf(answer)
  const failure = answer._tag === 'Failure' && !answer.waiting ? answer.failure : null
  if (held !== null && pullRequestListArgsKey(held.args) === pullRequestListArgsKey(args)) {
    return displayOfPages(held.pages, more, answer.waiting, failure)
  }
  if (failure !== null) {
    return { _tag: 'Failed', error: failure }
  }
  return held === null ? { _tag: 'Loading' } : { _tag: 'HeldFromOtherFilters', listed: listedOf(held.pages) }
}

const visiblePullRequests = (listed: ListedPullRequests, params: PullRequestListParams): ReadonlyArray<PullRequestListEntry> => {
  const filters = pullRequestFiltersOf(params)
  return sortPullRequests(
    listed.entries.filter(entry => matchesPullRequestFilters(entry, filters)),
    params.sort,
  )
}

const visibleFromOtherFilters = (listed: ListedPullRequests, params: PullRequestListParams): ReadonlyArray<PullRequestListEntry> => {
  const visible = visiblePullRequests(listed, params)
  const ticked = projectsOfParams(params)
  if (ticked.length === 0) {
    return visible
  }
  const inProjects = new Set(
    listed.repositories
      .filter(({ projects }) => projectsInFilter(projects, ticked).length > 0)
      .flatMap(({ repository, forkParent }) => [repository, ...(forkParent === null ? [] : [forkParent])])
      .map(repositoryKey),
  )
  return visible.filter(entry => inProjects.has(repositoryKey(entry.repository)))
}

interface RowGroup {
  readonly involvement: ViewerInvolvement | null
  readonly title: string | null
  readonly entries: ReadonlyArray<PullRequestListEntry>
}

const rowGroupsOf = (entries: ReadonlyArray<PullRequestListEntry>, params: PullRequestListParams): ReadonlyArray<RowGroup> =>
  params.involvement === 'all' ? groupPullRequestsByInvolvement(entries) : [{ involvement: null, title: null, entries }]

export const LoadingRows = (h: H) => PanelParts.loading(h, { label: 'Loading pull requests', rows: 6, marker: 'data-pr-loading' })

const RowList = (h: H, entries: ReadonlyArray<PullRequestListEntry>, nowMillis: number, label: string) =>
  h.ul
    .class(panelClasses.list)
    .attr('aria-label', label)
    .children(
      entries.map(entry =>
        PullRequestRow(h, { entry, nowMillis, onOpen: PullRequestListPanelMessage.ClickedPullRequest({ pullRequest: pullRequestTargetOf(entry) }) }).key(
          pullRequestRowKey(entry),
        ),
      ),
    )

const RowGroups = (h: H, groups: ReadonlyArray<RowGroup>, nowMillis: number, counted: boolean) =>
  h.div
    .key('rows')
    .class(styles.groups)
    .children(
      groups.map(group =>
        group.title === null
          ? RowList(h, group.entries, nowMillis, 'Pull requests').key('all')
          : h.section
              .key(group.involvement ?? 'all')
              .class(panelClasses.section)
              .attr('aria-label', group.title)
              .attr('data-pr-group', group.involvement ?? 'all')
              .children(
                h.div
                  .class(panelClasses.sectionHead)
                  .children(
                    h.h2.class(panelClasses.sectionTitle).children(group.title),
                    counted && h.span.class(styles.groupCount).attr('data-pr-group-count', '').children(String(group.entries.length)),
                  ),
                RowList(h, group.entries, nowMillis, group.title),
              ),
      ),
    )

const projectsOfProblem = (problem: PullRequestListProblem): ReadonlyArray<ProjectRef> => {
  return Match.value(problem).pipe(
    Match.tag('RepositoryUnreadable', problem => [problem.project]),
    Match.tag('UnsupportedHost', 'RepositoryNotFound', problem => problem.projects),
    Match.tag('SignInRequired', 'ForgeRequestFailed', 'RateLimited', () => []),
    Match.exhaustive,
  )
}

const goneProjectsOf = (listed: ListedPullRequests, ticked: ProjectFilter): ProjectFilter => {
  const answered = new Set([...listed.repositories.flatMap(({ projects }) => projects), ...listed.problems.flatMap(projectsOfProblem)].map(({ path }) => path))
  return ticked.filter(path => !answered.has(path))
}

const EmptyList = (h: H, listed: ListedPullRequests, params: PullRequestListParams) => {
  const search = params.search.trim()
  const ticked = projectsOfParams(params)
  const gone = goneProjectsOf(listed, ticked)
  if (gone.length > 0 && gone.length === ticked.length) {
    return PanelParts.empty(h, {
      icon: panelIcons.box,
      title: gone.length === 1 ? 'This project is no longer in NOTREcode' : 'These projects are no longer in NOTREcode',
      text: gone.join(', '),
      action: { label: 'Show every project', onPress: PullRequestListPanelMessage.ClickedShowEveryProject() },
      marker: 'data-pr-empty',
    })
  }
  const goneText = gone.length === 0 ? null : `No longer in NOTREcode: ${gone.join(', ')}.`
  if (listed.repositories.length === 0 && listed.problems.length === 0) {
    return PanelParts.empty(h, {
      icon: panelIcons.box,
      title: 'No projects',
      text: 'Add a project to NOTREcode: its repositories’ pull requests show here.',
      marker: 'data-pr-empty',
    })
  }
  if (search !== '') {
    return PanelParts.empty(h, {
      icon: panelIcons.search,
      title: `Nothing matches “${search}”`,
      text: ['Try other words: a number, a title, a repository, a branch or an author.', ...(goneText === null ? [] : [goneText])].join(' '),
      action: { label: 'Clear search', onPress: PullRequestListPanelMessage.ClickedClearSearch() },
      marker: 'data-pr-empty',
    })
  }
  if (hasNonDefaultFilters(params)) {
    return PanelParts.empty(h, {
      icon: panelIcons.list,
      title: 'Nothing under these filters',
      ...(goneText === null ? null : { text: goneText }),
      action: { label: 'Reset filters', onPress: PullRequestListPanelMessage.ClickedResetFilters() },
      marker: 'data-pr-empty',
    })
  }
  return PanelParts.empty(h, {
    icon: panelIcons.check,
    title: 'No pull requests',
    text: 'Nothing is open in your projects’ repositories.',
    marker: 'data-pr-empty',
  })
}

const unreadNamesOf = (problems: ReadonlyArray<PullRequestListProblem>): ReadonlyArray<string> => unreadForgesOf(problems).map(({ forgeName }) => forgeName)

const NoRows = (h: H, display: Extract<PullRequestListDisplay, { readonly _tag: 'Listed' }>, params: PullRequestListParams) => {
  const unread = unreadNamesOf(display.listed.problems)
  if (unread.length === 0) {
    return EmptyList(h, display.listed, params)
  }
  return display.reading
    ? LoadingRows(h)
    : PanelParts.error(h, {
        message: `Pull requests could not be read from ${unread.join(' and ')}`,
        recovery: 'Some may match: the reason is below. Retry to read them again.',
        action: { label: 'Retry', onPress: PullRequestListPanelMessage.ClickedRetry() },
      })
}

const LoadMore = (h: H, more: PullRequestListMore) => {
  return Match.valueTags(more, {
    End: (): false => {
      return false
    },
    Available: () => {
      return h.div
        .class(styles.more)
        .children(
          h.button
            .attr('type', 'button')
            .class(buttonClasses.secondarySm)
            .on('click', PullRequestListPanelMessage.ClickedLoadMore())
            .children('Load more pull requests'),
        )
    },
    Loading: () => {
      return h.div
        .class(styles.more)
        .children(
          h.button.attr('type', 'button').class(buttonClasses.secondarySm).attr('aria-busy', 'true').attr('aria-disabled', 'true').children('Loading more…'),
        )
    },
    Failed: more => {
      return h.div.class(styles.more).children(
        PanelParts.error(h, {
          message: `More pull requests could not be read: ${more.error.message}`,
          ...(more.error.hint === null ? null : { recovery: more.error.hint }),
        }),
        h.button
          .attr('type', 'button')
          .class(buttonClasses.secondarySm)
          .on('click', PullRequestListPanelMessage.ClickedLoadMore())
          .children('Retry loading more'),
      )
    },
  })
}

const ProblemsBanner = (
  h: H,
  options: {
    readonly problems: ReadonlyArray<PullRequestListProblem>
    readonly nowMillis: number
    readonly update?: 'total' | 'partial'
    readonly retry?: boolean
  },
) => {
  const { problems, nowMillis, update, retry = false } = options
  if (problems.length === 0) {
    return false
  }
  const title =
    update === 'total' ? 'The list could not be updated' : update === 'partial' ? 'Part of the list could not be updated' : 'Not everything could be listed'
  const sentence =
    update === 'total' ? 'These are the pull requests read before.' : update === 'partial' ? 'Some pull requests may be missing or out of date.' : null
  return h.aside
    .class(styles.banner)
    .attr('aria-label', title)
    .attr('data-pr-problems', String(problems.length))
    .children(
      h.p.class(styles.bannerTitle).children(title),
      sentence !== null && h.p.class(styles.bannerSentence).children(sentence),
      h.ul.class(styles.bannerList).children(
        problems.map((problem, index) => {
          const line = describePullRequestListProblem(problem, nowMillis)
          return h.li
            .key(String(index))
            .attr('data-pr-problem', problem._tag)
            .children(
              h.span.class(styles.bannerSubject).children(`${line.subject}: `),
              line.text,
              line.hint !== null && ' ',
              line.hint !== null && PanelParts.inlineCode(h, line.hint),
            )
        }),
      ),
      retry && h.button.attr('type', 'button').class(buttonClasses.secondarySm).on('click', PullRequestListPanelMessage.ClickedRetry()).children('Retry'),
    )
}

export const PullRequestListContent = (h: H, options: { readonly display: PullRequestListDisplay; readonly params: PullRequestListParams }) => {
  const { display, params } = options
  return Match.valueTags(display, {
    Loading: () => {
      return LoadingRows(h)
    },
    Failed: display => {
      return PanelParts.error(h, {
        message: display.error.message,
        recovery: display.error.hint ?? 'Check that NOTREcode is reachable, then retry.',
        action: { label: 'Retry', onPress: PullRequestListPanelMessage.ClickedRetry() },
      })
    },
    SignInRequired: display => {
      return ForgeSignInState(h, { forges: display.forges, onRetry: PullRequestListPanelMessage.ClickedRetry() })
    },
    HeldFromOtherFilters: display => {
      const visible = visibleFromOtherFilters(display.listed, params)
      return visible.length === 0
        ? LoadingRows(h)
        : h.div.class(styles.groups).children(
            h.p.class(styles.announced).attr('role', 'status').attr('data-pr-list-loading', '').children('Loading pull requests…'),
            h.div
              .key('list')
              .class(`${styles.groups} ${styles.stale}`)
              .attr('aria-busy', 'true')
              .attr('data-pr-list', '')
              .children(RowGroups(h, rowGroupsOf(visible, params), display.listed.receivedAtMillis, false)),
          )
    },
    Listed: display => {
      const visible = visiblePullRequests(display.listed, params)
      const hasForgeProblems = unreadForgesOf(display.listed.problems).length > 0
      const problemsAboveRows = visible.length > 0 && hasForgeProblems
      const problemsBelowList = visible.length === 0 || !hasForgeProblems
      return h.div.class(styles.groups).children(
        h.div
          .key('list')
          .class(styles.groups)
          .attr('aria-busy', 'false')
          .attr('data-pr-list', '')
          .children(
            display.refetchFailure !== null && PanelParts.error(h, { message: `The list could not be read again: ${display.refetchFailure.message}` }),
            problemsAboveRows &&
              ProblemsBanner(h, {
                problems: display.listed.problems,
                nowMillis: display.listed.receivedAtMillis,
                update: display.listed.readEnds.length === 0 ? 'total' : 'partial',
                retry: true,
              }),
            visible.length === 0 ? NoRows(h, display, params) : RowGroups(h, rowGroupsOf(visible, params), display.listed.receivedAtMillis, true),
            LoadMore(h, display.more),
            problemsBelowList && ProblemsBanner(h, { problems: display.listed.problems, nowMillis: display.listed.receivedAtMillis }),
          ),
      )
    },
  })
}

interface PullRequestListHeaderSummary {
  readonly count?: number
  readonly subtitle: string
}

export const headerSummaryOf = (display: PullRequestListDisplay, params: PullRequestListParams): PullRequestListHeaderSummary => {
  return Match.value(display).pipe(
    Match.tag('Loading', 'HeldFromOtherFilters', () => ({ subtitle: 'Loading pull requests…' })),
    Match.tag('Failed', () => ({ subtitle: 'The pull requests could not be read' })),
    Match.tag('SignInRequired', () => ({ subtitle: 'A sign-in is needed to read the pull requests' })),
    Match.tag('Listed', display => {
      const repositories = display.listed.repositories.length
      const count = visiblePullRequests(display.listed, params).length
      const unread = unreadNamesOf(display.listed.problems)
      if (unread.length > 0) {
        return {
          ...(count === 0 ? null : { count }),
          subtitle:
            display.listed.readEnds.length === 0
              ? `Not updated: ${unread.join(' and ')} could not be read`
              : `Partly updated: ${unread.join(' and ')} could not be read in full`,
        }
      }
      return {
        count,
        subtitle: `Across ${repositories} ${repositories === 1 ? 'repository' : 'repositories'} of your projects`,
      }
    }),
    Match.exhaustive,
  )
}
