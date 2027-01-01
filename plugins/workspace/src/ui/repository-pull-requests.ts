import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Button } from '@effect/ui-kit'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { KernelClient } from '@notrecode/web-plugin/client'
import { classes, inlineError, phoneTargets } from '@notrecode/web-plugin/design'
import { describeError } from '@notrecode/web-plugin/errors'
import { panelClasses, PanelParts } from '@notrecode/web-plugin/panel'
import { Refusal } from '@notrecode/web-plugin/refusal'
import { statusDot } from '@notrecode/web-plugin/status-dot'
import { PanelUrl } from '@notrecode/web-plugin/url-state'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { Clock, Effect, Option, Schema, Stream } from 'effect'
import {
  type PullRequestChecks,
  type PullRequestFilter,
  PullRequestFilter as PullRequestFilterSchema,
  type PullRequestRow,
  PullRequestRow as PullRequestRowSchema,
  vcsPullRequestOverview,
} from '../repository-pull-request-contracts.ts'
import { PullRequestUi } from './pull-request-shared.ts'

/**
 * The Pull requests tab of a project page (`project.tabs`, id `workspace.pull-requests`): one repository's pull
 * requests, read by `vcs.pullRequest.overview` for the state picked (Open, Closed or All), grouped under Open, Merged and
 * Closed. Each row shows its number, title, author, age, lines when the forge reports them and a checks dot; joined on a
 * phone, a row opens the pull request detail panel. A read that refuses (a missing token, a repository with no remote)
 * shows the operation's own message and next step with a copy button, never an empty list; rows already read stay with
 * their age while a newer read runs or fails.
 */

/** This tab's shareable state: the state filter (`open`, `closed`, `all`), in the address bar beside its panel. */
export const pullRequestsUrl = PanelUrl.make({
  plugin: 'repository-pull-requests',
  fields: { filter: PullRequestFilterSchema },
  defaults: { filter: 'open' },
})

export const RepositoryPullRequestsMessage = UiSchema.TaggedEnum({
  Loaded: {
    root: Schema.String,
    slug: Schema.String,
    readAt: Schema.Int,
    now: Schema.Number,
    state: PullRequestFilterSchema,
    rows: Schema.Array(PullRequestRowSchema),
    /** The open pull requests were read but the merged ones were not: the rows stay and the page says what is missing. */
    mergedProblem: Schema.optionalKey(PullRequestUi.Problem),
  },
  Refused: {
    root: Schema.String,
    state: PullRequestFilterSchema,
    message: Schema.String,
    hint: Schema.String,
    quiet: Schema.optionalKey(Schema.Boolean),
    now: Schema.Number,
  },
  Failed: { root: Schema.String, state: PullRequestFilterSchema, message: Schema.String, now: Schema.Number },
  /** The slot named no project folder: a project tab always carries one. */
  MissingProject: {},
  /** The state filter was picked: the read runs again on that state while the last rows stay. */
  PickedState: { state: PullRequestFilterSchema },
  ClickedRefresh: {},
  OpenedRow: { number: Schema.Int },
  /** The address bar's filter, read when the tab opens and on Back or Forward. */
  ReadUrl: { filter: PullRequestFilterSchema },
})

type RepositoryPullRequestsMessage = typeof RepositoryPullRequestsMessage.Type

/** The repository's pull requests, for one state filter. */
export class LoadPullRequests extends Command.Service<LoadPullRequests>()('repository-pull-requests/LoadPullRequests', {
  args: { state: PullRequestFilterSchema },
  success: RepositoryPullRequestsMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const params = yield* IslandParams
      const root = params['project'] ?? ''

      const mergedProblemOf = (error: unknown) => {
        const refusal = Option.getOrElse(PullRequestUi.refusalOf(error), () => ({ message: describeError(error), hint: '' }))

        return { message: `Merged pull requests could not be read. ${refusal.message}`, hint: refusal.hint }
      }

      const failed = (error: unknown, state: PullRequestFilter, now: number): RepositoryPullRequestsMessage =>
        Option.match(PullRequestUi.refusalOf(error), {
          onSome: refusal =>
            RepositoryPullRequestsMessage.Refused({
              root,
              state,
              message: refusal.message,
              hint: refusal.hint,
              quiet: refusal.reason === 'noRemote' || refusal.reason === 'notRepository',
              now,
            }),
          onNone: () => RepositoryPullRequestsMessage.Failed({ root, state, message: describeError(error), now }),
        })

      return ({ state }: { readonly state: PullRequestFilter }) =>
        root === ''
          ? Effect.succeed(RepositoryPullRequestsMessage.MissingProject())
          : Effect.gen(function* () {
              const list = (which: PullRequestFilter) => Effect.result(client.invoke(vcsPullRequestOverview, { root, state: which }))
              if (state === 'open') {
                const [opened, closed] = yield* Effect.all([list('open'), list('closed')], { concurrency: 2 })
                const now = yield* Clock.currentTimeMillis
                if (opened._tag === 'Failure') return failed(opened.failure, state, now)
                const read = { root: opened.success.root, slug: opened.success.slug, now, state }
                if (closed._tag === 'Failure')
                  return RepositoryPullRequestsMessage.Loaded({
                    ...read,
                    readAt: opened.success.readAt,
                    rows: [...opened.success.rows],
                    mergedProblem: mergedProblemOf(closed.failure),
                  })

                // Open lists the merged pull requests below the open ones, so a project shows what just landed.
                return RepositoryPullRequestsMessage.Loaded({
                  ...read,
                  readAt: Math.min(opened.success.readAt, closed.success.readAt),
                  rows: [...opened.success.rows, ...closed.success.rows.filter(row => row.state === 'merged')],
                })
              }
              const answer = yield* list(state)
              const now = yield* Clock.currentTimeMillis
              if (answer._tag === 'Failure') return failed(answer.failure, state, now)

              return RepositoryPullRequestsMessage.Loaded({
                root: answer.success.root,
                slug: answer.success.slug,
                readAt: answer.success.readAt,
                now,
                state,
                rows: [...answer.success.rows],
              })
            })
    }),
  )
}

const styles = {
  tab: css.class({ display: 'flex', flexDirection: 'column', minWidth: 0 }),
  toolbar: css.class({
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 1.5,
    flexWrap: 'wrap',
    paddingInline: 1.5,
    paddingBlock: 0.75,
    minWidth: 0,
  }),
  toolbarLeft: css.class({ display: 'flex', alignItems: 'center', gap: 1.5, flexWrap: 'wrap', minWidth: 0 }),
  readAge: css.class({ color: 'fg-subtle', fontSize: 'xs', fontVariantNumeric: 'tabular-nums' }),
  notice: css.class({ margin: 0, paddingInline: 1.5, paddingBlock: 1 }),
  section: css.class({ display: 'flex', flexDirection: 'column', minWidth: 0 }),
  sectionHead: css.class({
    display: 'flex',
    alignItems: 'baseline',
    justifyContent: 'space-between',
    gap: 1,
    margin: 0,
    paddingInline: 1.5,
    paddingBlock: 0.75,
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
  }),
  sectionTitle: css.class({ color: 'fg-muted', fontSize: 'sm', fontWeight: 'medium' }),
  sectionCount: css.class({ color: 'fg-subtle', fontSize: 'xs', fontVariantNumeric: 'tabular-nums' }),
  list: css.class({ listStyle: 'none', margin: 0, padding: 0, display: 'flex', flexDirection: 'column' }),
  rowItem: css.class({
    '& + &': { borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' },
  }),
  row: css.class({
    display: 'flex',
    alignItems: 'flex-start',
    gap: 1.25,
    width: '100%',
    minWidth: 0,
    minHeight: '56px',
    paddingBlock: 1.25,
    paddingInline: 1.5,
    borderWidth: 0,
    backgroundColor: 'transparent',
    color: 'fg',
    textAlign: 'left',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'accent' },
    phone: { minHeight: '64px' },
  }),
  rowDot: css.class({ paddingTop: 0.75, flex: 'none' }),
  rowBody: css.class({ display: 'flex', flexDirection: 'column', gap: 0.25, flex: '1 1 0', minWidth: 0 }),
  rowTitle: css.class({ display: 'flex', alignItems: 'center', gap: 0.75, flexWrap: 'wrap', minWidth: 0 }),
  title: css.class({ fontWeight: 'medium', fontSize: 'md', color: 'fg', overflowWrap: 'anywhere', minWidth: 0 }),
  draft: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    flex: 'none',
    height: '18px',
    paddingInline: 0.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border-strong',
    borderRadius: 'xs',
    color: 'fg-muted',
    fontSize: '3xs',
    fontFamily: 'mono',
  }),
  meta: css.class({ color: 'fg-muted', fontSize: 'sm', overflowWrap: 'anywhere', minWidth: 0 }),
  mono: css.class({ fontFamily: 'mono', fontSize: 'xs' }),
  checks: css.class({ color: 'fg-muted', fontSize: 'sm', overflowWrap: 'anywhere', minWidth: 0 }),
  failing: css.class({ color: 'danger-ink' }),
  lines: css.class({
    flex: 'none',
    fontFamily: 'mono',
    fontSize: 'xs',
    color: 'fg-muted',
    fontVariantNumeric: 'tabular-nums',
    whiteSpace: 'nowrap',
    paddingTop: 0.25,
  }),
  added: css.class({ color: 'success-ink' }),
  removed: css.class({ color: 'danger-ink' }),
  unknown: css.class({ color: 'fg-subtle' }),
}

const checksDot = (checks: PullRequestChecks) => {
  if (checks === 'passing') return statusDot.success
  if (checks === 'failing') return statusDot.danger
  if (checks === 'pending') return statusDot.warning
  if (checks === 'none') return statusDot.neutral
  return statusDot.unknown
}

const linesCell = <M>(h: Html.H<M>, row: PullRequestRow) =>
  row.additions !== null && row.deletions !== null
    ? h.span
        .attr('data-pr-lines', String(row.number))
        .class(styles.lines)
        .children(h.span.class(styles.added).children(`+${row.additions}`), ' ', h.span.class(styles.removed).children(`−${row.deletions}`))
    : h.span.attr('data-pr-lines', String(row.number)).class(classes(styles.lines, styles.unknown)).children('lines unknown')

const stateLabel = { open: 'Open', closed: 'Closed', all: 'All' } satisfies Record<PullRequestFilter, string>

const stateOption = (state: PullRequestFilter) => ({ value: state, label: stateLabel[state] })

const filterOptions = [stateOption('open'), stateOption('closed'), stateOption('all')]

const sectionOf = (id: 'open' | 'closed' | 'merged', title: string, rows: ReadonlyArray<PullRequestRow>) => ({ id, title, rows })

const sectionsOf = (rows: ReadonlyArray<PullRequestRow>) => {
  const open = rows.filter(row => row.state === 'open')
  const merged = rows.filter(row => row.state === 'merged')
  const closed = rows.filter(row => row.state === 'closed')
  return [sectionOf('open', 'Open', open), sectionOf('merged', 'Merged', merged), sectionOf('closed', 'Closed', closed)].filter(
    section => section.rows.length > 0,
  )
}

const emptyText = (state: PullRequestFilter): string =>
  state === 'open' ? 'No open pull requests' : state === 'closed' ? 'No closed pull requests' : 'No pull requests yet'

const RepositoryPullRequestsModel = Schema.Struct({
  root: Schema.String,
  filter: PullRequestFilterSchema,
  rows: Schema.Array(PullRequestRowSchema),
  readAt: Schema.NullOr(Schema.Int),
  now: Schema.Number,
  loading: Schema.Boolean,
  problem: Schema.NullOr(PullRequestUi.Problem),
})

type RepositoryPullRequestsModel = typeof RepositoryPullRequestsModel.Type

const RepositoryPullRequestsDef = Html.component({
  name: 'RepositoryPullRequests',
  model: RepositoryPullRequestsModel,
  message: RepositoryPullRequestsMessage,
  events: IslandEvents,
})

const rowView = RepositoryPullRequestsDef.fragment((h, model: RepositoryPullRequestsModel, row: PullRequestRow) =>
  h.li
    .key(String(row.number))
    .class(styles.rowItem)
    .children(
      h.button
        .attr('type', 'button')
        .attr('data-pr-row', String(row.number))
        .class(styles.row)
        .on('click', () => RepositoryPullRequestsMessage.OpenedRow({ number: row.number }))
        .children(
          h.span
            .class(styles.rowDot)
            .children(
              h.span.attr('data-pr-checks', String(row.number)).attr('data-state', row.checks).attr('aria-hidden', 'true').class(checksDot(row.checks)),
            ),
          h.div
            .class(styles.rowBody)
            .children(
              h.div
                .class(styles.rowTitle)
                .children(
                  h.span.attr('data-pr-title', String(row.number)).class(styles.title).children(row.title),
                  row.draft && h.span.class(styles.draft).children('Draft'),
                ),
              h.div
                .class(styles.meta)
                .children(
                  h.span.attr('data-pr-number', String(row.number)).class(styles.mono).children(`#${row.number}`),
                  ' ',
                  h.span.attr('data-pr-author', String(row.number)).children(row.author === null ? 'author unknown' : `by ${row.author}`),
                  ', ',
                  h.span.attr('data-pr-age', String(row.number)).children(TextKit.age({ now: model.now, at: row.updatedAt, style: 'detail' })),
                ),
              h.div
                .class(classes(styles.checks, row.checks === 'failing' ? styles.failing : false))
                .children(h.span.attr('data-pr-checks-text', String(row.number)).children(PullRequestUi.checksText(row))),
            ),
          linesCell(h, row),
        ),
    ),
)

export const RepositoryPullRequestsNoDeps = RepositoryPullRequestsDef.make({
  init: $ =>
    $.set({
      root: '',
      filter: 'open',
      rows: [],
      readAt: null,
      now: 0,
      loading: true,
      problem: null,
    }).run(pullRequestsUrl.load(values => RepositoryPullRequestsMessage.ReadUrl({ filter: values.filter }))),
  update: {
    Loaded: ($, { root, rows, readAt, now, state, mergedProblem }) =>
      $.evolve({ root, rows: [...rows], readAt, now, filter: state, loading: false, problem: mergedProblem ?? null }),
    Refused: ($, { root, state, message, hint, quiet, now }) =>
      $.evolve({ root, filter: state, now, loading: false, problem: { message, hint, quiet: quiet === true } }),
    Failed: ($, { root, state, message, now }) => $.evolve({ root, filter: state, now, loading: false, problem: { message, hint: '' } }),
    MissingProject: $ => $.evolve({ root: '', loading: false, problem: null }),
    ReadUrl: ($, { filter }) => $.evolve({ filter, loading: true, problem: null }).run(LoadPullRequests.make({ state: filter })),
    PickedState: ($, { state }) =>
      state === $.model.filter
        ? $.evolve({})
        : $.evolve({ filter: state, loading: true, problem: null }).run(pullRequestsUrl.save({ filter: state }, 'push'), LoadPullRequests.make({ state })),
    ClickedRefresh: $ => $.evolve({ loading: true, problem: null }).run(LoadPullRequests.make({ state: $.model.filter })),
    OpenedRow: ($, { number }) =>
      $.evolve({}).emit(
        IslandEvents.OpenPanel({
          kind: 'repository-pull-request',
          params: { root: $.model.root, number: String(number) },
        }),
      ),
  },
  view: (h, model) => {
    const rows = model.rows
    const hideEmpty = model.loading || model.problem !== null || model.root === '' || rows.length > 0
    return h.section
      .attr('id', 'repository-pull-requests')
      .attr('data-pull-request-root', model.root)
      .attr('aria-busy', String(model.loading))
      .class(classes(styles.tab, phoneTargets))
      .children(
        h.div.class(styles.toolbar).children(
          h.div.class(styles.toolbarLeft).children(
            PanelParts.segmented(h, {
              label: 'Pull request state',
              value: model.filter,
              marker: 'data-pr-state',
              options: filterOptions,
              onPick: state => RepositoryPullRequestsMessage.PickedState({ state }),
            }),
            model.readAt !== null &&
              h.span
                .attr('data-pr-read-age', '')
                .class(styles.readAge)
                .children(`Read ${TextKit.age({ now: model.now, at: model.readAt, style: 'detail' })}`),
          ),
          Button(h, { props: { type: 'button', disabled: model.loading }, onPress: RepositoryPullRequestsMessage.ClickedRefresh() })
            .attr('data-pr-refresh', '')
            .class(buttonClasses.secondarySm)
            .children('Refresh'),
        ),
        model.root === '' && !model.loading && model.problem === null
          ? h.p
              .attr('data-pr-no-project', '')
              .class(classes(panelClasses.note, styles.notice))
              .children('Open a project to see its pull requests.')
          : [],
        model.problem === null
          ? []
          : model.problem.hint === ''
            ? h.p.attr('role', 'alert').attr('data-pr-failure', '').class(classes(inlineError, styles.notice)).children(model.problem.message)
            : h.div.class(styles.notice).children(Refusal.view(h, model.problem)),
        model.loading && rows.length === 0 && model.root !== '' ? PanelParts.loading(h, { label: 'Reading pull requests…', marker: 'data-pr-loading' }) : [],
        ...sectionsOf(rows).map(section =>
          h.div
            .key(section.id)
            .attr('data-pr-section', section.id)
            .class(styles.section)
            .children(
              h.p.class(styles.sectionHead).children(
                h.span.class(styles.sectionTitle).children(section.title),
                h.span
                  .attr('data-pr-section-count', section.id)
                  .class(styles.sectionCount)
                  .children(`${section.rows.length} ${section.id === 'open' ? 'open' : section.id}`),
              ),
              h.ul.class(styles.list).children(...section.rows.map(row => rowView(h, model, row))),
            ),
        ),
        hideEmpty ? [] : h.p.attr('data-pr-empty', '').class(classes(panelClasses.note, styles.notice)).children(emptyText(model.filter)),
      )
  },
  subscriptions: () => [
    Subscription.make('pullRequestsUrl', pullRequestsUrl.changes.pipe(Stream.map(values => RepositoryPullRequestsMessage.ReadUrl({ filter: values.filter })))),
  ],
})

export const RepositoryPullRequestsEvents = IslandEvents

export const RepositoryPullRequests = RepositoryPullRequestsNoDeps.pipe(Component.provide([LoadPullRequests.layer], { local: true }))

export default {
  component: RepositoryPullRequests,
  events: RepositoryPullRequestsEvents,
} satisfies IslandModule
