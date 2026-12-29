import { Dialog } from '@effect/ui-kit'
import type { Html } from '@effect/ui/html'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { closeButton, dialogClasses } from '@notrecode/web-plugin/dialog-chrome'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { panelClasses, PanelParts } from '@notrecode/web-plugin/panel'
import { projectChoicesOf } from '../../domain/project-filter.ts'
import type { ProjectChoice, ProjectFilter } from '../../domain/project-filter.ts'
import type { RealProjects } from '../../domain/real-projects.ts'
import { authorChoicesOf, labelChoicesOf } from '../../domain/pull-request-filter-options.ts'
import type { PullRequestFilterChoice, PullRequestFilterChoicesRequest } from '../../domain/pull-request-filter-options.ts'
import { AUTHOR_FILTER_ME, authorFilterOf, LABEL_FILTER_MAX, sameAuthorFilter } from '../../domain/pull-request-filters.ts'
import type { AuthorFilter, LabelFilter } from '../../domain/pull-request-filters.ts'
import type { PullRequestLabel, PullRequestListEntry } from '../../domain/pull-request.ts'
import { AuthorMark, LabelDot } from '../components/pull-request-meta.ts'
import { css } from '@notrecode/design/css'
import type { ProjectListUnreadable } from '../queries/list-projects.ts'
import { latestValueOf } from '../queries/remote-answer.ts'
import type { RemoteAnswer } from '../queries/remote-answer.ts'
import { choiceListClasses } from './choice-list.ts'
import { isLabelTicked } from './filter-picker-state.ts'
import type { FilterPickerKind, FilterPickerState, ForgeOptionsPicker } from './filter-picker-state.ts'
import { PullRequestListPanelMessage } from './pull-request-list-panel-message.ts'
import { describePullRequestListProblem } from './pull-request-list-problems.ts'

type H = Html.H<PullRequestListPanelMessage>

const FILTER_SEARCH_MAX_LENGTH = 100

interface PickerWords {
  readonly title: string
  readonly search: string
  readonly list: string
  readonly none: string
  readonly truncated: string | null
}

const words = {
  authors: {
    title: 'Filter by author',
    search: 'Search authors',
    list: 'Authors',
    none: 'No author matches.',
    truncated: 'More people match: narrow the search.',
  },
  projects: { title: 'Filter by project', search: 'Search projects', list: 'Projects', none: 'No project matches.', truncated: null },
  labels: { title: 'Filter by labels', search: 'Search labels', list: 'Labels', none: 'No label matches.', truncated: 'More labels match: narrow the search.' },
} as const satisfies Record<FilterPickerKind, PickerWords>

const styles = {
  path: css.class({ display: 'block', color: 'fg-muted', fontSize: 'xs' }),
  gone: css.class({ flex: 'none', color: 'warning-ink', fontSize: 'xs' }),
  count: css.class({ flex: 'none', color: 'fg-muted', fontSize: 'xs', fontVariantNumeric: 'tabular-nums' }),
}

const LoadedCount = (h: H, count: number) => count > 0 && h.span.class(styles.count).children(`${count} loaded`)

const AuthorButton = (
  h: H,
  options: {
    readonly value: AuthorFilter
    readonly picked: AuthorFilter
    readonly name: string | ReturnType<typeof AuthorMark<PullRequestListPanelMessage>>
    readonly loadedCount: number
  },
) => {
  const isPicked = sameAuthorFilter(options.value, options.picked)
  return h.li.key(options.value).children(
    h.button
      .attr('type', 'button')
      .class(choiceListClasses.choice)
      .attr('aria-pressed', String(isPicked))
      .on('click', () => PullRequestListPanelMessage.PickedAuthor({ author: options.value }))
      .children(
        h.span.class(choiceListClasses.name).children(options.name),
        LoadedCount(h, options.loadedCount),
        isPicked && h.span.class(`${iconMasks.check} ${choiceListClasses.picked}`).attr('aria-hidden', 'true'),
      ),
  )
}

const LabelCheckbox = (h: H, choice: PullRequestFilterChoice<PullRequestLabel>, ticked: LabelFilter) => {
  const checked = isLabelTicked(ticked, choice.option.name)
  return h.li.key(choice.key).children(
    h.label.class(choiceListClasses.choice).children(
      h.input
        .attr('type', 'checkbox')
        .checked(checked)
        .disabled(!checked && ticked.length >= LABEL_FILTER_MAX)
        .on('change', () => PullRequestListPanelMessage.ToggledLabel({ name: choice.option.name })),
      LabelDot(h, choice.option),
      h.span.class(choiceListClasses.name).children(choice.option.name),
      LoadedCount(h, choice.loadedCount),
    ),
  )
}

const ProjectCheckbox = (h: H, { project, isGone }: ProjectChoice, ticked: ProjectFilter) =>
  h.li.key(project.path).children(
    h.label.class(choiceListClasses.choice).children(
      h.input
        .attr('type', 'checkbox')
        .checked(ticked.includes(project.path))
        .on('change', () => PullRequestListPanelMessage.ToggledProject({ path: project.path })),
      h.span.class(choiceListClasses.name).children(project.name, h.span.class(styles.path).children(project.path)),
      isGone && h.span.class(styles.gone).children('No longer in NOTREcode'),
    ),
  )

const TickActions = (h: H, ticked: ReadonlyArray<string>, close: PullRequestListPanelMessage) =>
  h.div.class(dialogClasses.actions).children(
    ticked.length > 0 &&
      h.button
        .attr('type', 'button')
        .class(buttonClasses.ghostSm)
        .on('click', () => PullRequestListPanelMessage.ClickedClearTicks())
        .children('Clear'),
    h.button
      .attr('type', 'button')
      .class(buttonClasses.secondarySm)
      .on('click', () => close)
      .children('Cancel'),
    h.button
      .attr('type', 'button')
      .class(buttonClasses.primarySm)
      .on('click', () => PullRequestListPanelMessage.ClickedApplyTicks())
      .children('Apply'),
  )

interface FilterPickerOptions {
  readonly picker: FilterPickerState
  readonly loaded: ReadonlyArray<PullRequestListEntry>
  readonly author: AuthorFilter
  readonly labels: LabelFilter
  readonly projects: ProjectFilter
  readonly projectList: RemoteAnswer<RealProjects, ProjectListUnreadable>
}

const choiceRowsOf = (h: H, { picker, loaded, author, labels, projects, projectList }: FilterPickerOptions) => {
  if (picker.kind === 'projects') {
    return projectChoicesOf({ known: latestValueOf(projectList)?.projects ?? null, applied: projects, ticked: picker.ticked, search: picker.search }).map(
      choice => ProjectCheckbox(h, choice, picker.ticked),
    )
  }
  const found = latestValueOf(picker.options)
  const request: PullRequestFilterChoicesRequest = { loaded, offered: found?.answer ?? null, offeredFor: found?.args.search ?? null, search: picker.search }
  return picker.kind === 'authors'
    ? authorChoicesOf({ ...request, picked: author }).map(choice =>
        AuthorButton(h, { value: authorFilterOf(choice.option), picked: author, name: AuthorMark(h, choice.option), loadedCount: choice.loadedCount }),
      )
    : labelChoicesOf({ ...request, applied: labels, ticked: picker.ticked }).map(choice => LabelCheckbox(h, choice, picker.ticked))
}

const ReadProblems = (h: H, { options, kind }: ForgeOptionsPicker) => {
  if (options._tag === 'Failure') {
    return PanelParts.error(h, {
      message: `More ${kind} could not be read: ${options.failure.message}`,
      ...(options.failure.hint === null ? null : { recovery: options.failure.hint }),
    })
  }
  return options._tag === 'Success'
    ? options.value.answer.problems.map(problem => {
        const { subject, text, hint } = describePullRequestListProblem(problem, options.value.receivedAtMillis)
        return PanelParts.error(h, { message: `More ${kind} could not be read from ${subject}: ${text}`, ...(hint === null ? null : { recovery: hint }) })
      })
    : false
}

const PickerProblems = (h: H, { picker, projectList }: FilterPickerOptions) => {
  if (picker.kind !== 'projects') {
    return ReadProblems(h, picker)
  }
  return projectList._tag === 'Failure' && PanelParts.error(h, { message: `The projects could not be read: ${projectList.failure.message}` })
}

const tickNotes = {
  projects: 'With nothing ticked, the pull requests of every project show.',
  labels: `A pull request must carry every label ticked, at most ${LABEL_FILTER_MAX}.`,
} as const

export const FilterPickerDialog = (h: H, options: FilterPickerOptions) => {
  const { picker, author } = options
  const { kind, ticked } = picker
  const isWaiting = picker.kind === 'projects' ? options.projectList.waiting : picker.options.waiting
  const isTruncated = picker.kind !== 'projects' && latestValueOf(picker.options)?.answer.truncated === true
  const close = PullRequestListPanelMessage.ClosedFilterPicker()
  const rows = choiceRowsOf(h, options)
  return Dialog(h, {
    key: 'pull-request-filter-picker',
    props: { open: true, id: 'pull-request-filter-picker' },
    onEmit: { RequestedOpen: () => undefined, RequestedClose: () => close, Settled: () => undefined },
    view: kitDialog =>
      h.div.attr('data-pr-filter-picker', kind).children(
        kitDialog.portal(h.dialog)?.children(
          kitDialog.backdrop(h.div.class(dialogClasses.backdrop)),
          kitDialog.viewport(h.div.class(dialogClasses.layer)).children(
            kitDialog.popup(h.div.class(dialogClasses.sheet)).children(
              h.div
                .class(dialogClasses.head)
                .children(kitDialog.title(h.h2.class(dialogClasses.title)).children(words[kind].title), closeButton(h, { onPress: close })),
              kitDialog.initialFocus(
                h.input
                  .class(panelClasses.input)
                  .attr('type', 'search')
                  .attr('aria-label', words[kind].search)
                  .attr('placeholder', words[kind].search)
                  .attr('maxlength', String(FILTER_SEARCH_MAX_LENGTH))
                  .value(picker.search)
                  .on('input', ({ value }) => PullRequestListPanelMessage.TypedFilterPickerSearch({ search: value })),
              ),
              (kind === 'authors' || rows.length > 0) &&
                h.ul
                  .class(choiceListClasses.list)
                  .attr('aria-label', words[kind].list)
                  .attr('aria-busy', String(isWaiting))
                  .children(
                    kind === 'authors' && [
                      AuthorButton(h, { value: '', picked: author, name: 'Anyone', loadedCount: 0 }),
                      AuthorButton(h, { value: AUTHOR_FILTER_ME, picked: author, name: 'Me', loadedCount: 0 }),
                    ],
                    rows,
                  ),
              rows.length === 0 &&
                (isWaiting
                  ? PanelParts.loading(h, { label: `Loading the ${kind}`, rows: 4, marker: 'data-pr-filter-options-loading' })
                  : h.p.class(panelClasses.note).children(words[kind].none)),
              PickerProblems(h, options),
              isTruncated && h.p.class(panelClasses.note).children(words[kind].truncated),
              kind !== 'authors' && h.p.class(panelClasses.note).children(tickNotes[kind]),
              kind !== 'authors' && TickActions(h, ticked, close),
            ),
          ),
        ),
      ),
  })
}
