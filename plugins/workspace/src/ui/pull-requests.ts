import { KeepListPlace, phoneListOrder, phoneRows } from '@notrecode/web-plugin/phone-list'
import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { IslandEvents, type IslandModule, IslandParams, PluginUrl } from '@notrecode/web-plugin'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { KernelClient } from '@notrecode/web-plugin/client'
import { copyText } from '@notrecode/web-plugin/clipboard'
import { explainError } from '@notrecode/web-plugin/errors'
import { FocusedThread } from '@notrecode/web-plugin/focused-thread'
import { HintActions } from '@notrecode/web-plugin/hint-actions'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { Meta } from '@notrecode/web-plugin/identity'
import { panelClasses, PanelParts } from '@notrecode/web-plugin/panel'
import { runtimeInfo } from '@notrecode/web-plugin/runtime-info'
import { ScopedProject } from '@notrecode/web-plugin/scoped-project'
import { PanelUrl } from '@notrecode/web-plugin/url-state'
import { pageShown, PageVisibility } from '@notrecode/web-plugin/visibility'
import { Clock, Effect, Layer, Option, Schema, Stream } from 'effect'
import { PullRequestListItem, PullRequestListState, vcsPullRequestList } from '../vcs-source-contracts.ts'

/**
 * The Pull requests page (idea from #136 by OzakIOne): one repository's pull requests as its forge lists them, open or
 * closed. A row opens the pull request on the forge; its button starts a new thread's draft that names it and sends
 * nothing. The repository is the page's scoped project, else the panel's own thread's (`threadId`), else the focused
 * thread's, else the project the server was started with; with none, the page says so.
 *
 * A thin view over `vcs.pullRequest.list`, which reads only while someone looks at the page: when it opens, when the
 * person is back at it, every two minutes and on Refresh. The operation keeps an answer for 30 seconds whoever asks. A
 * failed refresh keeps the rows it had. Titles and logins come from outside: they are drawn as text, and the draft
 * carries only the number and the link.
 */

const urlParams = PluginUrl.declare({ threadId: Schema.String })

/** The page's lists: `review` is the open ones that still wait for a review, out of the same answer as `open`. */
const List = Schema.Literals(['open', 'review', 'closed'])
type List = typeof List.Type
const listNames = { open: 'Open', review: 'To review', closed: 'Closed' } satisfies Record<List, string>
/** What the forge is asked for to show a list. */
const askedFor = (list: List): PullRequestListState => (list === 'closed' ? 'closed' : 'open')

/** Which list this panel shows, in the address bar: two panels keep their own, and a link opens the same list. */
export const pullRequestsUrl = PanelUrl.make({ plugin: 'pull-requests', fields: { list: List }, defaults: { list: 'open' } })

/** How often a page someone looks at reads again. */
const refreshEvery = '2 minutes'

const Answer = Schema.Struct({
  repository: Schema.String,
  pullRequests: Schema.Array(PullRequestListItem),
  truncated: Schema.Boolean,
  readAt: Schema.Int,
})

/**
 * Why the list could not be read. `setup`: nothing here reads pull requests yet, which is a step to take, not a fault;
 * `command`: the one that takes it on the server's computer, `''` when the step is a button or there is none.
 */
const Problem = Schema.Struct({ message: Schema.String, hint: Schema.String, setup: Schema.Boolean, command: Schema.String })
type Problem = typeof Problem.Type

const Hinted = Schema.Struct({ hint: Schema.String })
const Unset = Schema.Struct({ _tag: Schema.Literal('PullRequestProviderMissing') })
const Commanded = Schema.Struct({ command: Schema.NonEmptyString })
const problemOf = (error: unknown): Problem => {
  const command = Option.match(Schema.decodeUnknownOption(Commanded)(error), { onNone: () => '', onSome: each => each.command })
  return {
    // The hint is its own line, with its button: `describeError` would say it a second time.
    message: explainError(error).said,
    hint: Option.match(Schema.decodeUnknownOption(Hinted)(error), { onNone: () => '', onSome: hinted => hinted.hint }),
    setup: command !== '' || Option.isSome(Schema.decodeUnknownOption(Unset)(error)),
    command,
  }
}

export const PullRequestsMessage = UiSchema.TaggedEnum({
  ListOrder: { bottom: Schema.Boolean },
  /** What the panel opened with; `scoped` is absent while the page's project scope is off. */
  Opened: {
    list: List,
    thread: Schema.String,
    focused: Schema.String,
    scoped: Schema.optionalKey(Schema.String),
    serverProject: Schema.NullOr(Schema.String),
  },
  FollowedThread: { threadId: Schema.String },
  ScopedProject: { project: Schema.optionalKey(Schema.String) },
  /** Back or Forward changed what the address bar names. */
  PickedByUrl: { list: List },
  PickedList: { list: List },
  /** The page is looked at: again, or still. */
  Looked: {},
  ClickedRefresh: {},
  Loaded: { answer: Answer, now: Schema.Number },
  LoadFailed: { problem: Problem, now: Schema.Number },
  ClickedDraft: { number: Schema.Int },
  ClickedCopy: { command: Schema.String },
  /** `false`: the browser let nothing on the clipboard, so the command is selected by hand. */
  Copied: { copied: Schema.Boolean },
})

/** The one field of `runtime.info` the page reads. */
const ServerInfo = Schema.Struct({ project: Schema.NullOr(Schema.String) })

/** What the panel opens on: its list in the address bar, its thread, the page's thread and project, the server's project. */
export class ReadOpening extends Command.Service<ReadOpening>()('pull-requests/ReadOpening', {
  args: { list: List },
  success: PullRequestsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const params = yield* IslandParams
      const focused = yield* FocusedThread
      const scope = yield* ScopedProject

      return ({ list }: { readonly list: List }) =>
        runtimeInfo(client).pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(ServerInfo)),
          Effect.map(info => info.project),
          // A page that may not read the server's own project still follows a thread or a scoped project.
          Effect.orElseSucceed(() => null),
          Effect.map(serverProject => {
            const scoped = scope.current()
            return PullRequestsMessage.Opened({
              list,
              thread: params['threadId'] ?? '',
              focused: focused.current(),
              ...(scoped === undefined ? {} : { scoped }),
              serverProject,
            })
          }),
        )
    }),
  )
}

/** One repository's list. It waits until the page is looked at, so a tab in the background asks the forge nothing. */
export class LoadPullRequests extends Command.Service<LoadPullRequests>()('pull-requests/Load', {
  args: { root: Schema.String, thread: Schema.String, state: PullRequestListState },
  success: PullRequestsMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ root, thread, state }: { readonly root: string; readonly thread: string; readonly state: PullRequestListState }) =>
        PageVisibility.shown.pipe(
          Effect.andThen(client.invoke(vcsPullRequestList, { ...(root === '' ? { thread } : { root }), state })),
          Effect.flatMap(answer => Effect.map(Clock.currentTimeMillis, now => PullRequestsMessage.Loaded({ answer, now }))),
          Effect.catch(error => Effect.map(Clock.currentTimeMillis, now => PullRequestsMessage.LoadFailed({ problem: problemOf(error), now }))),
        )
    }),
  )
}

/** The setup step's command, onto the clipboard. */
export class CopyCommand extends Command.Service<CopyCommand>()('pull-requests/Copy', {
  args: { command: Schema.String },
  success: PullRequestsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.succeed(({ command }: { readonly command: string }) => copyText(command).pipe(Effect.map(copied => PullRequestsMessage.Copied({ copied })))),
  )
}

const Model = Schema.Struct({
  bottom: Schema.Boolean,
  opened: Schema.Boolean,
  list: List,
  ownThread: Schema.String,
  followed: Schema.String,
  /** The page's scoped project; `''` for All, null while scope is off. */
  scoped: Schema.NullOr(Schema.String),
  serverProject: Schema.NullOr(Schema.String),
  answer: Schema.NullOr(Answer),
  problem: Schema.NullOr(Problem),
  loading: Schema.Boolean,
  /** What the last press on Copy command did; null before one. */
  copied: Schema.NullOr(Schema.Boolean),
  /** The clock at the last answer, which the ages are counted from. */
  now: Schema.Number,
})
type Model = typeof Model.Type

/** The repository the page reads; null when nothing names one. */
const targetOf = (model: Model): { readonly root: string; readonly thread: string } | null => {
  if (model.scoped !== null && model.scoped !== '') return { root: model.scoped, thread: '' }
  const thread = model.ownThread === '' ? model.followed : model.ownThread
  if (thread !== '') return { root: '', thread }
  return model.serverProject === null ? null : { root: model.serverProject, thread: '' }
}

const Def = Html.component({ name: 'PullRequests', model: Model, message: PullRequestsMessage, events: IslandEvents })

type Step = Component.Step<Model, typeof PullRequestsMessage.Type, IslandEvents, any, any>

/** Reads the list the Model names again, keeping the rows it shows. */
const reading = (step: Step): Step => {
  if (!step.model.opened) return step
  const target = targetOf(step.model)
  if (target === null) return step.evolve({ loading: false, answer: null, problem: null })
  return step.evolve({ loading: true }).run(LoadPullRequests.make({ ...target, state: askedFor(step.model.list) }))
}

/** Another repository or another list: the rows on screen are not its rows, so they go first. */
const moving = (step: Step, change: Partial<Model>): Step => {
  const before = targetOf(step.model)
  const next = step.evolve(change)
  const after = targetOf(next.model)
  const same = before?.root === after?.root && before?.thread === after?.thread && askedFor(step.model.list) === askedFor(next.model.list)
  return same && step.model.opened ? next : reading(next.evolve({ answer: null, problem: null }))
}

const styles = {
  /** A phone reads the page from the thumb up, as Search does: the lists' bar at the bottom, the newest row over it. */
  page: css.class({ phone: { height: '100%', minHeight: 0, gap: 0, paddingBottom: 0 } }),
  /** A wide page scrolls whole. A phone's rows scroll alone, from their end, so the page opens on the newest. */
  content: css.class({
    display: 'contents',
    phone: {
      display: 'flex',
      flexDirection: 'column',
      flex: '1 1 0',
      minHeight: 0,
      overflowY: 'auto',
      overscrollBehaviorY: 'contain',
      '&[data-bottom] > :first-child': { marginTop: 'auto' },
      '& > *': { flex: 'none' },
      '&:not([data-rows]) > *': { marginBlock: 'auto' },
    },
  }),
  list: css.class({ phone: { display: 'flex', flexDirection: 'column', borderBlockWidth: 0 } }),
  /** From the end up, each row's hairline is the one over it: the first row, the lowest, needs its own. */
  row: css.class({
    touchAction: 'manipulation',
    phone: { flex: 'none', '&:first-child': { borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' } },
  }),
  /** The row's text is the link, so a thumb has the whole row to press. */
  link: css.class({
    display: 'flex',
    flex: '1 1 0',
    alignItems: 'flex-start',
    gap: 1.25,
    minWidth: 0,
    borderRadius: 'xs',
    color: 'fg',
    textDecoration: 'none',
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '2px' },
    phone: { minHeight: '44px' },
  }),
  icon: css.class({
    display: 'inline-flex',
    flex: 'none',
    paddingTop: 0.25,
    color: 'fg-subtle',
    '&[data-state="open"]': { color: 'success-ink' },
  }),
  /**
   * One line at any width, and never under the row's button: the author gives way first, its `·` with it, and only then
   * the age, which is a whole date once a pull request is a week old. So no row grows a second line that starts with a `·`.
   */
  meta: css.class({ display: 'flex', minWidth: 0, margin: 0, fontSize: 'sm', color: 'fg-muted', whiteSpace: 'nowrap' }),
  fact: css.class({ flex: 'none' }),
  author: css.class({ flex: '0 100000 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' }),
  age: css.class({ flex: '0 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' }),
  branch: css.class({
    flex: '0 100000 auto',
    overflow: 'hidden',
    minWidth: 0,
    maxWidth: '32ch',
    textOverflow: 'ellipsis',
    phone: { display: 'none' },
    paneNarrow: { display: 'none' },
  }),
  /** Someone waits for a review: the one standing that asks this reader for something, so it is not the grey of the facts. */
  needed: css.class({ color: 'accent-ink' }),
  approved: css.class({ color: 'success-ink' }),
  changes: css.class({ color: 'warning-ink' }),
  steps: css.class({ display: 'flex', flexWrap: 'wrap', justifyContent: 'center', gap: 1 }),
  /** Where a phone's New button floats (56 px, 16 from both edges, `phone-nav.ts`), the bar shares its line and ends before it. */
  bar: css.class({
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 1,
    minWidth: 0,
    phone: {
      order: 1,
      flex: 'none',
      boxSizing: 'border-box',
      height: '60px',
      marginInline: -1.5,
      paddingInline: 1.5,
      borderTopWidth: '1px',
      borderTopStyle: 'solid',
      borderTopColor: 'border',
      'body:has(#phone-nav:not([data-phone-dock]) #phone-nav-new:not([data-phone-nav-item])) &': {
        height: '88px',
        $raw: { paddingInlineEnd: '80px' },
      },
    },
  }),
}

interface Standing {
  readonly label: string
  readonly tone: string | undefined
}

/** Where a pull request stands, one word on every row: the one that decides what to do next. */
const standing = (item: PullRequestListItem): Standing => {
  if (item.state === 'merged') return { label: 'Merged', tone: undefined }
  if (item.state === 'closed') return { label: 'Closed', tone: undefined }
  if (item.draft) return { label: 'Draft', tone: undefined }
  if (item.review === 'approved') return { label: 'Approved', tone: styles.approved }
  if (item.review === 'changes-requested') return { label: 'Changes requested', tone: styles.changes }
  return item.review === 'review-required' ? { label: 'Review needed', tone: styles.needed } : { label: 'No review', tone: undefined }
}

/** Open, ready, and nobody approved it or asked for changes: a repository that requires no review says only that there is none. */
const waits = (item: PullRequestListItem) => item.state === 'open' && !item.draft && item.review !== 'approved' && item.review !== 'changes-requested'

const shownIn = (list: List, items: ReadonlyArray<PullRequestListItem>) => (list === 'review' ? items.filter(waits) : items)

const emptyTitles = {
  open: 'No open pull requests',
  review: 'No pull request waits for a review',
  closed: 'No closed pull requests',
} satisfies Record<List, string>

/** The new thread's draft: the number and the link, never the title or text, which someone else wrote. */
export const draftFor = (item: { readonly number: number; readonly url: string }) => `Review pull request #${item.number}: ${item.url}`

const dot = (h: Html.H<typeof PullRequestsMessage.Type>) => h.span.class(Meta.sep).attr('aria-hidden', 'true').children('·')

const rowView = (h: Html.H<typeof PullRequestsMessage.Type>, item: PullRequestListItem, now: number) => {
  const stands = standing(item)
  const open = item.state === 'open' && !item.draft
  return h.li
    .key(String(item.number))
    .attr('data-pull-request', String(item.number))
    .class(panelClasses.row, styles.row)
    .children(
      h.a
        .class(styles.link)
        .attr('href', item.url)
        .attr('target', '_blank')
        .attr('rel', 'noopener noreferrer')
        .children(
          h.span
            .class(styles.icon)
            .attr('data-state', open ? 'open' : 'rest')
            .attr('aria-hidden', 'true')
            .children(h.span.class(item.state === 'merged' ? iconMasks.merge : iconMasks.pullRequest)),
          h.span.class(panelClasses.rowMain).children(
            h.span.class(panelClasses.rowTitle).children(item.title),
            h.span.class(styles.meta).children(
              ...Meta.join(
                [
                  h.span
                    .attr('data-standing', '')
                    .class(styles.fact, stands.tone ?? '')
                    .children(stands.label),
                  h.span.class(styles.fact).children(`#${item.number}`),
                ],
                () => dot(h),
              ),
              // Each of these takes its `·` with it where it has no room.
              h.span.class(styles.author).children(dot(h), item.author),
              h.span
                .attr('data-age', '')
                .class(styles.age)
                .children(dot(h), TextKit.age({ now, at: item.updatedAt, style: 'row' })),
              h.span.class(styles.branch).children(dot(h), item.headName),
            ),
          ),
        ),
      h.button
        .attr('type', 'button')
        .attr('data-draft', '')
        .attr('aria-label', `Review #${item.number} in a new thread`)
        .attr('data-tip', 'Starts a thread’s draft about it. You send the message.')
        .class(buttonClasses.secondarySm)
        .on('click', PullRequestsMessage.ClickedDraft({ number: item.number }))
        .children(h.span.class(iconMasks.bot).attr('aria-hidden', 'true'), 'Review'),
    )
}

/**
 * Nothing to read with yet: what is missing and the one step that adds it, on a calm page rather than as a fault. A step
 * the page can take is its button; one that needs the server's computer is a command to copy there.
 */
const setupView = (h: Html.H<typeof PullRequestsMessage.Type>, problem: Problem, copied: boolean | null) =>
  h.div
    .attr('data-pull-requests-setup', '')
    .class(panelClasses.empty)
    .children(
      h.span.attr('aria-hidden', 'true').class(panelClasses.emptyIcon).children(h.span.class(iconMasks.pullRequest)),
      h.p.class(panelClasses.emptyTitle).children(problem.message),
      h.p.class(panelClasses.emptyText).children(...PanelParts.inlineCode(h, problem.hint)),
      HintActions.buttons(h, problem.hint),
      h.div.class(styles.steps).children(
        problem.command !== '' &&
          h.button
            .attr('type', 'button')
            .attr('data-copy-step', problem.command)
            .class(buttonClasses.primarySm)
            .on('click', PullRequestsMessage.ClickedCopy({ command: problem.command }))
            .children(copied === true ? 'Copied' : 'Copy command'),
        h.button.attr('type', 'button').class(buttonClasses.secondarySm).on('click', PullRequestsMessage.ClickedRefresh()).children('Retry'),
      ),
      copied === false && h.p.attr('role', 'status').class(panelClasses.emptyText).children('Could not copy it: select the command and copy it by hand.'),
    )

/** A list's length, when the answer on screen holds it; none while the forge has more than it sent: it is not the total. */
const countOf = ({ list, answer }: Model, value: List): { readonly count?: number } =>
  answer === null || answer.truncated || askedFor(value) !== askedFor(list) ? {} : { count: shownIn(value, answer.pullRequests).length }

/** Rows, or their placeholders while the first read runs: anything else is one message, in the middle of a phone's page. */
const hasRows = (model: Model) =>
  model.answer === null ? model.problem === null && !(model.opened && targetOf(model) === null) : shownIn(model.list, model.answer.pullRequests).length > 0

const contentView = (h: Html.H<typeof PullRequestsMessage.Type>, model: Model) => {
  const { answer, problem } = model
  if (model.opened && targetOf(model) === null)
    return PanelParts.empty(h, {
      icon: iconMasks.pullRequest,
      title: 'No repository to read',
      text: 'Open a thread or pick a project, and its pull requests show here.',
    })
  if (answer === null) {
    if (problem === null) return PanelParts.loading(h, { label: 'Reading pull requests', rows: 6 })
    if (problem.setup) return setupView(h, problem, model.copied)
    return PanelParts.error(h, {
      message: problem.message,
      ...(problem.hint === '' ? {} : { recovery: problem.hint }),
      action: { label: 'Retry', onPress: PullRequestsMessage.ClickedRefresh() },
    })
  }
  const shown = shownIn(model.list, answer.pullRequests)
  return h.div.class(panelClasses.section).children(
    problem !== null &&
      PanelParts.failedRead(h, {
        title: 'Couldn’t refresh. This is the last list read.',
        reason: problem.hint === '' ? problem.message : `${problem.message.replace(/\.$/u, '')}. ${problem.hint}`,
        retry: PullRequestsMessage.ClickedRefresh(),
        tone: 'warning',
      }),
    shown.length === 0
      ? PanelParts.empty(h, {
          icon: iconMasks.pullRequest,
          title: emptyTitles[model.list],
          text: answer.repository,
        })
      : h.ul
          .class(panelClasses.list, styles.list)
          .attr('aria-label', 'Pull requests')
          .children(...phoneRows(shown, model.bottom).map(item => rowView(h, item, model.now))),
    model.list === 'review' && shown.length > 0 && h.p.class(panelClasses.note).children('Pull requests nobody has reviewed yet are here too.'),
    answer.truncated &&
      h.p.class(panelClasses.note).children(`${model.list === 'review' ? 'Out of the' : 'The'} ${answer.pullRequests.length} newest. The rest are on GitHub.`),
  )
}

export const PullRequestsNoDeps = Def.make({
  init: $ =>
    $.set({
      bottom: false,
      opened: false,
      list: 'open',
      ownThread: '',
      followed: '',
      scoped: null,
      serverProject: null,
      answer: null,
      problem: null,
      loading: false,
      copied: null,
      now: 0,
    }).run(pullRequestsUrl.load(values => PullRequestsMessage.PickedByUrl(values))),
  update: {
    ListOrder: ($, { bottom }) => $.evolve({ bottom }),
    // The address bar answers first: what else the panel opens on is read with it.
    PickedByUrl: ($, { list }) => ($.model.opened ? moving($, { list }) : $.evolve({ list }).run(ReadOpening.make({ list }))),
    Opened: ($, opened) =>
      reading(
        $.evolve({
          opened: true,
          list: opened.list,
          ownThread: opened.thread,
          followed: opened.focused,
          scoped: opened.scoped ?? null,
          serverProject: opened.serverProject,
        }),
      ),
    FollowedThread: ($, { threadId }) => ($.model.opened ? moving($, { followed: threadId }) : $),
    ScopedProject: ($, { project }) => ($.model.opened ? moving($, { scoped: project ?? null }) : $),
    PickedList: ($, { list }) => (list === $.model.list ? $ : moving($.run(pullRequestsUrl.save({ list }, 'push')), { list })),
    // One read at a time; a page still waiting to be looked at has its read already.
    Looked: $ => ($.model.loading ? $ : reading($)),
    // With nothing on screen but why it failed, the press shows that it reads again.
    ClickedRefresh: $ => reading($.model.answer === null ? $.evolve({ problem: null }) : $),
    Loaded: ($, { answer, now }) => $.evolve({ answer, now, problem: null, loading: false }),
    LoadFailed: ($, { problem, now }) => $.evolve({ problem, copied: null, now: $.model.answer === null ? $.model.now : now, loading: false }),
    ClickedCopy: ($, { command }) => $.run(CopyCommand.make({ command })),
    Copied: ($, { copied }) => $.evolve({ copied }),
    ClickedDraft: ($, { number }) => {
      const item = $.model.answer?.pullRequests.find(each => each.number === number)
      return item === undefined ? $ : $.emit(IslandEvents.RunCommand({ command: 'thread.new', input: { draft: draftFor(item) } }))
    },
  },
  view: (h, model) => {
    // Rows with their newest at the bottom keep the row being read in place; rows in reading order need no help.
    const content = h.div.class(styles.content).attr('data-bottom', model.bottom ? '' : undefined)
    return h.div
      .class(panelClasses.pageLane, styles.page)
      .attr('data-pull-requests', model.answer?.repository ?? '')
      .attr('aria-busy', String(model.loading))
      .children(
        PanelParts.header(h, {
          title: 'Pull requests',
          subtitle:
            model.answer === null
              ? undefined
              : `${model.answer.repository} · updated ${TextKit.age({ now: model.now, at: model.answer.readAt, style: 'detail' })}`,
        }),
        // With nothing to read with, there is no list to filter: the one step stands alone.
        !(model.answer === null && model.problem?.setup === true) &&
          h.div.class(styles.bar).children(
            PanelParts.segmented<typeof PullRequestsMessage.Type, List>(h, {
              label: 'Which pull requests',
              value: model.list,
              options: List.literals.map(value => ({ value, label: listNames[value], ...countOf(model, value) })),
              onPick: list => PullRequestsMessage.PickedList({ list }),
              marker: 'data-pull-requests-list',
            }),
            h.button
              .attr('type', 'button')
              .attr('aria-label', 'Refresh')
              .attr('data-tip', 'Refresh')
              .class(buttonClasses.icon)
              .on('click', PullRequestsMessage.ClickedRefresh())
              .children(h.span.class(iconMasks.refresh).attr('aria-hidden', 'true')),
          ),
        (model.bottom ? content.onMount(KeepListPlace({ attribute: 'data-pull-request', scope: model.list })) : content)
          .attr('data-rows', hasRows(model) ? '' : undefined)
          .children(contentView(h, model)),
      )
  },
  subscriptions: () => [
    Subscription.make('phoneListOrder', phoneListOrder.pipe(Stream.map(bottom => PullRequestsMessage.ListOrder({ bottom })))),
    Subscription.make(
      'pullRequestsFocusedThread',
      Stream.unwrap(FocusedThread.use(focused => Effect.succeed(focused.changes))).pipe(
        Stream.map(threadId => PullRequestsMessage.FollowedThread({ threadId })),
      ),
    ),
    Subscription.make(
      'pullRequestsScopedProject',
      Stream.unwrap(
        ScopedProject.use(scope =>
          Effect.succeed(scope.changes.pipe(Stream.map(project => PullRequestsMessage.ScopedProject(project === undefined ? {} : { project })))),
        ),
      ),
    ),
    Subscription.make('pullRequestsUrl', pullRequestsUrl.changes.pipe(Stream.map(values => PullRequestsMessage.PickedByUrl(values)))),
    Subscription.make(
      'pullRequestsLooked',
      // The opening reads the first list itself, so the first tick has nothing to do.
      Stream.merge(PageVisibility.tick(refreshEvery).pipe(Stream.drop(1)), pageShown).pipe(Stream.map(() => PullRequestsMessage.Looked())),
    ),
  ],
})

export const PullRequests = PullRequestsNoDeps.pipe(
  Component.provide(
    [
      ReadOpening.layer.pipe(Layer.provide([FocusedThread.layer, ScopedProject.layer])),
      LoadPullRequests.layer,
      CopyCommand.layer,
      FocusedThread.layer,
      ScopedProject.layer,
    ],
    { local: true },
  ),
)

export default { component: PullRequests, events: IslandEvents, urlParams } satisfies IslandModule
