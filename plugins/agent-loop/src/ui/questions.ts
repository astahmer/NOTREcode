import { Draft, FileEvent, UploadAnswer, FileDraft, DraftFiles } from '@notrecode/threads/web/answer-files'
import { answerPictures } from '@notrecode/threads/web/answer-pictures'
import { Command, Component, Mount, Subscription, UiSchema, type View } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { ContextCards } from '@notrecode/runtime-contracts/context-cards'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { threadsTitles } from '@notrecode/threads/contracts'
import { projectsList } from '@notrecode/threads/projects'
import { threadsSeenMany } from '@notrecode/threads/seen'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { NavigateListRows } from '@notrecode/web-plugin/list-keys'
import { KernelClient } from '@notrecode/web-plugin/client'
import { describeError } from '@notrecode/web-plugin/errors'
import { srOnly } from '@notrecode/web-plugin/design'
import { Meta } from '@notrecode/web-plugin/identity'
import { LiveRead } from '@notrecode/web-plugin/live-read'
import { ReachEdge } from '@notrecode/web-plugin/reach-edge'
import { InlineMarkdown } from '@notrecode/web-plugin/markdown'
import { deviceStore } from '@notrecode/web-plugin/device-store'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { PanelParts } from '@notrecode/web-plugin/panel'
import { SelectField } from '@notrecode/web-plugin/select-field'
import { PanelUrl } from '@notrecode/web-plugin/url-state'
import { Array, Effect, Record, Schema, Stream } from 'effect'
import { QuestionBoardRows, QuestionLine, QuestionNames, QuestionState } from '../question-board.ts'
import {
  QuestionBoard as QuestionBoardSchema,
  QuestionRow as QuestionRowSchema,
  type QuestionRow,
  questionsAnswer,
  questionsBoard,
} from '../question-contracts.ts'
import { QuestionAnswer } from './question-answer.ts'
import { AnswerOverlay } from './answer-overlay.ts'
import { questionChanges } from './question-changes.ts'
import { MockupWindow } from './mockup-window.ts'
import { reviewProps, VisualReview } from './visual-review.ts'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

/**
 * The Questions panel (`plugins/agent-loop/README.md`): the owner's "everything asked and
 * answered", one list. Questions read "Asked you" and the work items the workstream contributes "You asked"; three tabs
 * (Open, Answered, History) are the filter and the settled groups fold to one counted line at the end, as GitHub folds a
 * pull request's resolved conversations, and one direction menu keeps the bar on one row on a phone. An open row answers
 * in place through `QuestionAnswer.form` — the composer the timeline card draws, sending what the CLI sends. A
 * proposed chat reply gets one press: "Use this reply". A visual review's row says how many of its changes are answered
 * and opens it over the whole window (`visual-review.ts`), where it is looked at and answered.
 *
 * Borrowed from GitHub's review threads (unresolved first, a resolved thread folds to a counted chevron) and Linear's
 * issue list and comments (a grouped list, a row that expands in place, filters in the URL). Every filter and the open
 * row are the panel's own URL state, so two Questions panels keep their own view, and the thread card opens one on a row.
 */

const Group = Schema.Literals(['open', 'answered', 'history'])
type Group = typeof Group.Type

/** Who asked, or only the visual reviews: one menu, so the filter bar stays one row on a phone. */
type Direction = 'all' | 'asked-me' | 'me-asked' | 'reviews'
const DirectionSchema = Schema.Literals(['all', 'asked-me', 'me-asked', 'reviews'])
const directionOf = (value: string): Direction => (value === 'asked-me' || value === 'me-asked' || value === 'reviews' ? value : 'all')

const questionsUrlFields = {
  thread: Schema.String,
  item: Schema.String,
  status: Group,
  direction: DirectionSchema,
  q: Schema.String,
  /** One project's rows across threads, by its folder; '' for every project. A panel pinned to a thread ignores it. */
  project: Schema.String,
  /** The visual review open over the window, by row id; '' for none. */
  review: Schema.String,
}
const QuestionsUrlValues = Schema.Struct(questionsUrlFields)

export const questionsUrl = PanelUrl.make({
  plugin: 'questions',
  fields: questionsUrlFields,
  defaults: { thread: '', item: '', status: 'open', direction: 'all', q: '', project: '', review: '' },
})

/** One open row's draft: the choices pressed and the words typed, kept per row so two rows never share a draft. */

/** One thread of the viewer's list, for the "where" a row names: the panel reads titles, never rescans a thread. */
const ThreadRef = Schema.Struct({ id: Schema.String, title: Schema.String })
type ThreadRef = typeof ThreadRef.Type

/** One row of a given status group, and the words the tabs and the counted folds use. */
const groups: ReadonlyArray<{ readonly id: Group; readonly title: string; readonly empty: string }> = [
  { id: 'open', title: 'Open', empty: 'No open questions.' },
  { id: 'answered', title: 'Answered', empty: 'No answered questions.' },
  { id: 'history', title: 'History', empty: 'Nothing settled.' },
]

/**
 * One loaded page: `key` is the `questions.board` input it was read for (`AnswerOverlay.keyOf`), `board` the kernel's own
 * answer (what the server counted), `drawn` the same answer with every pressed answer still pending on top (what shows).
 */
const PageSchema = Schema.Struct({ key: Schema.String, board: QuestionBoardSchema, drawn: QuestionBoardSchema })
type Page = typeof PageSchema.Type
/** A page as `pageRead` reads it: its titles too. */
type PageRead = Page & { readonly threads: ReadonlyArray<ThreadRef> }

export const QuestionsMessage = UiSchema.TaggedEnum({
  /** The panel's URL state, as it opened or as Back and Forward left it. */
  ReadUrl: {
    thread: Schema.String,
    item: Schema.String,
    status: Group,
    direction: DirectionSchema,
    q: Schema.String,
    project: Schema.String,
    review: Schema.String,
  },
  /** The params the panel was opened with: what the thread card pressed. */
  Opened: { thread: Schema.String, item: Schema.String, review: Schema.String },
  /** A read's page. `filter` is the key of the tab, direction and search it was read for: another one is dropped. */
  Loaded: {
    key: Schema.String,
    board: QuestionBoardSchema,
    drawn: QuestionBoardSchema,
    threads: Schema.optionalKey(Schema.Array(ThreadRef)),
    now: Schema.optionalKey(Schema.Number),
    filter: Schema.optionalKey(Schema.String),
  },
  /** The search the list reads, 200 ms after the last key (the URL's `q` changes at once). */
  SearchSettled: { value: Schema.String },
  /** The row a URL names, read on its own when no loaded page holds it (null when it is gone). `row` is the drawn copy. */
  RowRead: { id: Schema.String, row: Schema.NullOr(QuestionRowSchema) },
  /** The drawn board of the page (or of the opened row, `key` its input) as a watch gives it: a pressed answer on it settles here. */
  Watched: { key: Schema.String, board: QuestionBoardSchema },
  /** The board could not be read: what the panel showed stays, and the next change reads again. */
  Failed: { message: Schema.String },
  /** The page after the last row loaded (`ReadPage`): its rows join the loaded ones; a page for another filter or cursor is dropped. */
  PageAdded: {
    key: Schema.String,
    board: QuestionBoardSchema,
    drawn: QuestionBoardSchema,
    after: Schema.String,
    threads: Schema.optionalKey(Schema.Array(ThreadRef)),
    filter: Schema.String,
  },
  /** The page after the last row could not be read: the end of the list says so and offers Try again. */
  PageFailed: { message: Schema.String, after: Schema.String, filter: Schema.String },
  /** The loaded rows read again from the start (`ReloadPages`): their pages replace the loaded ones at once. */
  PagesReloaded: {
    pages: Schema.Array(PageSchema),
    threads: Schema.optionalKey(Schema.Array(ThreadRef)),
    now: Schema.optionalKey(Schema.Number),
    filter: Schema.String,
  },
  /** The end of the list came into view (`QuestionsReachEnd`), or Try again was pressed. */
  ReachedEnd: {},
  Searched: { value: Schema.String },
  Filtered: { status: Group },
  Directed: { direction: DirectionSchema },
  /** The project menu: one project's rows across threads, '' for every project. */
  Projected: { project: Schema.String },
  /** The projects the menu offers, by folder and name. */
  ProjectsRead: { projects: Schema.Array(Schema.Struct({ path: Schema.String, name: Schema.String })) },
  Cleared: {},
  /** The scope chip's ×: the panel lists every thread again. */
  Unscoped: {},
  ToggledRow: { id: Schema.String },
  Choice: { id: Schema.String, label: Schema.String },
  Files: FileEvent,
  Typed: { id: Schema.String, text: Schema.String },
  Answer: { id: Schema.String },
  Skip: { id: Schema.String },
  /** A visual review opened over the window by its row id, or closed ('') with its answers kept. */
  Reviewing: { id: Schema.String },
  /** The open visual review was sent, or heard that the server holds something else: the board is read at once. */
  ReviewChanged: {},
  UseReply: { id: Schema.String, messageId: Schema.String },
  OpenedLink: { threadId: Schema.String, revision: Schema.String },
  Answered: { id: Schema.String },
  /** `questions.answer` refused the row's answer: the row goes back to waiting, with why. */
  AnswerFailed: { id: Schema.String, message: Schema.String },
  /** A group's or an "Earlier" subgroup's header pressed: it folds, or opens again. */
  Folded: { key: Schema.String },
  /** The viewer's last read of each listed thread (`threads.seen`): the baseline that thread's card counts new from. */
  SawThreads: { seen: Schema.Array(Schema.Struct({ thread: Schema.String, at: Schema.NullOr(Schema.Number) })) },
})

/**
 * The key of one read's filters: the thread, the tab, the direction and the settled search. A page is kept only for the
 * key it was read for, so a late page of a tab the person left never lands on the tab they are on.
 */
const filterKeyOf = (filter: {
  readonly thread: string
  readonly status: string
  readonly direction: string
  readonly search: string
  readonly project: string
}): string => JSON.stringify([filter.thread, filter.status, filter.direction, filter.search, filter.thread === '' ? filter.project : ''])

/** The `questions.board` input of one page, on top of the panel's scope: the tab, the direction, the search, the cursor after and the size. */
type PageInput = {
  readonly group?: Group
  readonly direction?: Direction
  readonly search?: string
  readonly project?: string
  readonly after?: string
  readonly limit?: number
  readonly row?: string
}

/** The params the panel was opened with (`thread`, `item`): the row the thread's Questions card pressed. */
export class ReadOpening extends Command.Service<ReadOpening>()('questions-island/ReadOpening', {
  args: {},
  success: QuestionsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const params = yield* IslandParams

      return () => Effect.succeed(QuestionsMessage.Opened({ thread: params['thread'] ?? '', item: params['item'] ?? '', review: params['review'] ?? '' }))
    }),
  )
}

/** The `questions.board` input of a panel's scope: one thread's, or the person's own list. */
const boardInput = (thread: string) => (thread === '' ? {} : { threadId: thread })

/** How many ids `threads.titles` takes in one call. */
const titlesPerRead = 100

/** The titles of the threads `board` names, and of the one the panel is pinned to: none when the read fails, and a row then names no thread. */
const titlesOf = (client: KernelClient['Service'], board: typeof QuestionBoardSchema.Type, thread: string): Effect.Effect<ReadonlyArray<ThreadRef>> => {
  const named = board.rows.flatMap(row => (row.threadId === null ? [] : [row.threadId]))
  const threads = [...new Set(thread === '' ? named : [thread, ...named])].toSorted()
  return Effect.forEach(Array.chunksOf(threads, titlesPerRead), chunk => client.invoke(threadsTitles, { threads: chunk }), { concurrency: 2 }).pipe(
    Effect.map(pages => pages.flatMap(page => page.threads.map(each => ({ id: each.id, title: each.title })))),
    Effect.orElseSucceed((): ReadonlyArray<ThreadRef> => []),
  )
}

/**
 * One page's `questions.board` read: the kernel's answer and its drawn copy, the titles the board's rows name, and the key
 * the input is watched under. Only the threads the board names are read, on every write to a question: the first 200 of the
 * whole list were, and a row asked in an older thread had no name.
 */
const pageRead = (client: KernelClient['Service'], thread: string, page: PageInput) => {
  // A project narrows the list across threads only: a panel pinned to a thread reads that thread whole.
  const { project, ...rest } = page
  const input = { ...boardInput(thread), ...rest, ...(thread !== '' || project === undefined || project === '' ? {} : { project }) }
  return AnswerOverlay.readPair(client, questionsBoard, input).pipe(
    Effect.flatMap(({ board, drawn }) =>
      Effect.map(titlesOf(client, board, thread), threads => ({ key: AnswerOverlay.keyOf(questionsBoard, input), board, drawn, threads })),
    ),
  )
}

/** `pageRead` as a `Loaded` message; `filter` is the key of the tab, direction and search the page was read for. */
export const readBoard = (client: KernelClient['Service'], thread: string, page: PageInput = {}, filter?: string) =>
  pageRead(client, thread, page).pipe(
    Effect.map(read => QuestionsMessage.Loaded({ ...read, now: WallClock.currentTimeMillis(), ...(filter === undefined ? {} : { filter }) })),
  )

/** The first page of one tab, direction and search of a scope, read again as questions change (`readBoard`). */
const followBoard = ([thread, , status, direction, search, project]: readonly [string, number, Group, Direction, string, string]) => {
  const page = { group: status, direction, ...(search === '' ? {} : { search }), project }
  const filter = filterKeyOf({ thread, status, direction, search, project })
  return LiveRead.follow({
    changes: questionChanges(thread, { asks: true }),
    read: KernelClient.use(client => readBoard(client, thread, page, filter)),
    failed: error => QuestionsMessage.Failed({ message: describeError(error) }),
  })
}

/** The row a URL names (its review, else its open row), when no loaded page holds it: its drawn copy, null when it is gone. */
const readRow = (client: KernelClient['Service'], thread: string, id: string) =>
  AnswerOverlay.readPair(client, questionsBoard, { ...boardInput(thread), row: id }).pipe(
    Effect.map(({ drawn }) => QuestionsMessage.RowRead({ id, row: drawn.opened })),
    Effect.orElseSucceed(() => QuestionsMessage.RowRead({ id, row: null })),
  )

/** The row a URL names that no loaded page holds, read again as questions change and when an answer is pressed (`asked`). */
const openedRead = ([thread, id]: readonly [string, string, number]) =>
  id === ''
    ? Stream.empty
    : LiveRead.follow({
        changes: questionChanges(thread),
        read: KernelClient.use(client => readRow(client, thread, id)),
        failed: () => QuestionsMessage.RowRead({ id, row: null }),
      })

/** The drawn board of one watched key (a page's, or the opened row's), as every view of it draws it now. */
const watchPage = ([key]: readonly [string]) =>
  Stream.unwrap(KernelClient.use(client => Effect.succeed(AnswerOverlay.watchedKey(client, questionsBoard, key)))).pipe(
    Stream.map(board => QuestionsMessage.Watched({ key, board })),
  )

/** The groups this device folded ("needs", "answered-earlier"): presentation, kept like the thread list's folds, never the URL. */
const foldsStore = deviceStore('notrecode.questions.folds', Schema.Array(Schema.String), [])

export const RememberQuestionFolds = Command.make('RememberQuestionFolds', { args: { folded: Schema.Array(Schema.String) } }, ({ folded }) =>
  Effect.sync(() => foldsStore.write(folded)).pipe(Effect.as(Component.noop)),
)

/** The question a row stands for: a row id is `q:<question id>`, and `questions.answer` takes the bare id. */
const questionIdOf = (rowId: string): string => (rowId.startsWith('q:') ? rowId.slice('q:'.length) : rowId)

/** A row's pressed answer, with where it was asked: the thread and the call whose card shows it settle with the panel. */
const PressedRow = {
  attachments: FileDraft.attachments,
  id: Schema.String,
  selected: Schema.Array(Schema.String),
  custom: Schema.String,
  threadId: Schema.NullOr(Schema.String),
  callId: Schema.NullOr(Schema.String),
}

/** Where a row was asked, as its pressed answer names it. */
const askedWhere = (row: QuestionRow | undefined) => ({ threadId: row?.threadId ?? null, callId: row?.anchor?.callId ?? null })

/**
 * `write` for one row, shown settled at once in every view of the question (`answerOptimistically`): the message the
 * panel reads back, answered or failed with why.
 */
const answeringRow = <E>(client: (typeof KernelClient)['Service'], row: Schema.Struct.Type<typeof PressedRow>, write: Effect.Effect<unknown, E>) =>
  AnswerOverlay.answerOptimistically({ client, answers: [{ ...row, id: questionIdOf(row.id) }], write }).pipe(
    Effect.match({
      onSuccess: () => QuestionsMessage.Answered({ id: row.id }),
      onFailure: error => QuestionsMessage.AnswerFailed({ id: row.id, message: describeError(error) }),
    }),
  )

/** One row's answer over the page's connection. */
export const answerRow = (client: (typeof KernelClient)['Service'], row: Schema.Struct.Type<typeof PressedRow>) =>
  answeringRow(client, row, client.invoke(questionsAnswer, QuestionAnswer.inputOf({ id: questionIdOf(row.id), draft: row })))

/** `questions.answer`: the person's choice, or a skip with nothing chosen. */
export class AnswerQuestion extends Command.Service<AnswerQuestion>()('questions-island/Answer', {
  args: PressedRow,
  success: QuestionsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return row => answerRow(client, row)
    }),
  )
}

/** `questions.answer` with the reply the agent proposed: the one press that confirms it, never an agent's own. */
export class UseReplyCommand extends Command.Service<UseReplyCommand>()('questions-island/UseReply', {
  args: { ...PressedRow, messageId: Schema.String },
  success: QuestionsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return row => answeringRow(client, row, client.invoke(questionsAnswer, { id: questionIdOf(row.id), fromMessageId: row.messageId }))
    }),
  )
}

/** The search settles 200 ms after its last key (thread-list's `WaitSlowMore` pattern): a settle for a text typed since is ignored. */
export class SettleSearch extends Command.Service<SettleSearch>()('questions-island/SettleSearch', {
  args: { value: Schema.String },
  success: QuestionsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.succeed(({ value }: { readonly value: string }) => Effect.sleep('200 millis').pipe(Effect.as(QuestionsMessage.SearchSettled({ value })))),
  )
}

/** The page after the last row loaded: the tab's read from `after` (the `next` of the last loaded page). */
export class ReadPage extends Command.Service<ReadPage>()('questions-island/ReadPage', {
  args: {
    threadId: Schema.String,
    group: Group,
    direction: DirectionSchema,
    search: Schema.String,
    project: Schema.String,
    after: Schema.String,
    filter: Schema.String,
  },
  success: QuestionsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ threadId, group, direction, search, project, after, filter }) =>
        pageRead(client, threadId, { group, direction, ...(search === '' ? {} : { search }), project, after }).pipe(
          Effect.map(read => QuestionsMessage.PageAdded({ ...read, after, filter })),
          Effect.orElseSucceed(() => QuestionsMessage.PageFailed({ message: 'The next questions could not be read.', after, filter })),
        )
    }),
  )
}

/** The page size a re-read of the loaded rows takes: `questions.board`'s largest. */
const reloadPageSize = 200

/**
 * The rows a live change finds loaded, read again from the start in pages of `reloadPageSize` until `count` distinct rows
 * are read or the list has no next page; the loaded pages stay on screen until these land (`PagesReloaded`).
 */
export class ReloadPages extends Command.Service<ReloadPages>()('questions-island/ReloadPages', {
  args: {
    threadId: Schema.String,
    group: Group,
    direction: DirectionSchema,
    search: Schema.String,
    project: Schema.String,
    count: Schema.Number,
    filter: Schema.String,
  },
  success: QuestionsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ threadId, group, direction, search, project, count, filter }) => {
        const chain = (after: string | undefined, pages: ReadonlyArray<PageRead>): Effect.Effect<ReadonlyArray<PageRead>, unknown> =>
          pageRead(client, threadId, {
            group,
            direction,
            ...(search === '' ? {} : { search }),
            project,
            limit: reloadPageSize,
            ...(after === undefined ? {} : { after }),
          }).pipe(
            Effect.flatMap(read => {
              const next = [...pages, read]
              const distinct = new Set(next.flatMap(page => page.board.rows.map(row => row.id))).size
              return read.board.next === null || distinct >= count ? Effect.succeed(next) : chain(read.board.next, next)
            }),
          )

        return chain(undefined, []).pipe(
          Effect.map(reads =>
            QuestionsMessage.PagesReloaded({
              pages: reads.map(({ key, board, drawn }) => ({ key, board, drawn })),
              threads: reads.flatMap(read => read.threads),
              now: WallClock.currentTimeMillis(),
              filter,
            }),
          ),
          Effect.orElseSucceed(() => QuestionsMessage.Failed({ message: 'The questions could not be read again.' })),
        )
      }
    }),
  )
}

/** The sentinel after the last row: nearing it (`ReachEdge`'s shared read-ahead) reads the page after the last `next`. */
export const QuestionsReachEnd = ReachEdge({ edge: 'end' }).pipe(Mount.map(() => QuestionsMessage.ReachedEnd()))

/**
 * Where the viewer last read each thread the list names, in one read: every row is new against its own thread's last
 * read, the baseline that thread's card counts from, so the card and the panel dot the same rows.
 */
export class ReadThreadsSeen extends Command.Service<ReadThreadsSeen>()('questions-island/ReadThreadsSeen', {
  args: { threads: Schema.Array(Schema.String) },
  success: QuestionsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ threads }) =>
        client.invoke(threadsSeenMany, { threads }).pipe(
          Effect.map(answer => QuestionsMessage.SawThreads({ seen: answer.seen.map(each => ({ thread: each.thread, at: each.at })) })),
          Effect.orElseSucceed(() => QuestionsMessage.SawThreads({ seen: threads.map(thread => ({ thread, at: null })) })),
        )
    }),
  )
}

/** The projects the menu offers (`projects.list`, without pictures), read once: none when the threads plugin does not answer. */
const readProjects = () =>
  Stream.fromEffect(
    KernelClient.use(client => client.invoke(projectsList, { images: false })).pipe(
      Effect.map(listed => QuestionsMessage.ProjectsRead({ projects: listed.projects.map(project => ({ path: project.path, name: project.name })) })),
      Effect.orElseSucceed(() => QuestionsMessage.ProjectsRead({ projects: [] })),
    ),
  )

const styles = {
  panel: css.class({ display: 'flex', flexDirection: 'column', boxSizing: 'border-box', minHeight: 0, height: '100%', padding: 2 }),
  /**
   * One left edge: the title, the filters and the list share one column that fills the pane, so widening the pane with its
   * drag handle widens the list (owner 2026-12-12: the 720 px column stayed put in a wide pane). A grid,
   * so the scope chip sits beside the title on a desk and takes its own row under the tabs on a phone, where beside the
   * title it cut both the title and itself and squeezed Search.
   */
  column: css.class({
    display: 'grid',
    gridTemplateColumns: 'auto auto minmax(0, 1fr)',
    gridTemplateRows: 'auto auto auto minmax(0, 1fr)',
    gridTemplateAreas: '"title chip search" "filters filters filters" "error error error" "body body body"',
    alignItems: 'center',
    columnGap: 2,
    width: '100%',
    minWidth: 0,
    minHeight: 0,
    flex: '1 1 auto',
    phone: {
      gridTemplateColumns: 'auto minmax(0, 1fr)',
      gridTemplateRows: 'auto auto auto auto minmax(0, 1fr)',
      gridTemplateAreas: '"title search" "filters filters" "chip chip" "error error" "body body"',
    },
  }),
  header: css.class({ display: 'contents' }),
  title: css.class({ gridArea: 'title', margin: 0, fontSize: 'lg', fontWeight: 'semibold', flex: 'none' }),
  /** The thread a panel is scoped to, beside its title (GitHub's filter token): its name and an × that lists every thread. */
  // The same 24 px token on a phone as on a desk: its × reaches 44 px past the chip's edge instead of growing it.
  scope: css.class({
    gridArea: 'chip',
    justifySelf: 'start',
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.25,
    minWidth: 0,
    maxWidth: '100%',
    height: '24px',
    paddingInlineStart: '8px',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'sm',
    backgroundColor: 'bg-muted',
    color: 'fg',
    fontSize: 'xs',
    phone: { marginTop: 1.5 },
  }),
  scopeName: css.class({ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: '200px', phone: { maxWidth: 'none' } }),
  scopeClear: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    flex: 'none',
    width: '22px',
    height: '22px',
    padding: 0,
    border: 'none',
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-subtle',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'accent', outlineOffset: '-2px' },
    // A 22 px glyph box whose press area reaches 44 px on every side of it: the chip keeps its 24 px token height.
    position: 'relative',
    phone: { '&::after': { content: '""', position: 'absolute', inset: '-11px' } },
  }),
  scopeClearIcon: css.class({ width: '12px', height: '12px' }),
  // The search sits beside the title, so the filter bar stays one row on a phone. On a phone the field is the title's
  // 36 px and its label's 4 px above and below make the 44 px press, so the row reads as one line, not a tall field.
  searchBox: css.class({
    gridArea: 'search',
    justifySelf: 'end',
    display: 'flex',
    width: '100%',
    minWidth: 0,
    maxWidth: '260px',
    phone: { maxWidth: 'none', paddingBlock: 0.5 },
  }),
  search: css.class({
    boxSizing: 'border-box',
    width: '100%',
    minWidth: 0,
    maxWidth: '260px',
    height: '28px',
    paddingInline: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'sm',
    backgroundColor: 'bg',
    color: 'fg',
    font: 'inherit',
    fontSize: 'sm',
    _placeholder: { color: 'fg-subtle' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'accent', outlineOffset: '-1px' },
    phone: { height: '36px', fontSize: 'field' },
  }),
  /** The direction select led by a people glyph: it filters by who asked, not a second set of tabs. */
  direction: css.class({ display: 'inline-flex', alignItems: 'center', gap: 0.5, flex: 'none', minWidth: 0 }),
  directionIcon: css.class({ flex: 'none', width: '14px', height: '14px', color: 'fg-subtle' }),
  filters: css.class({
    gridArea: 'filters',
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    flexWrap: 'nowrap',
    minWidth: 0,
    marginTop: 2,
    paneNarrow: { flexWrap: 'wrap' },
  }),
  errorArea: css.class({ gridArea: 'error', marginTop: 2 }),
  bodyArea: css.class({ gridArea: 'body', alignSelf: 'stretch', display: 'flex', flexDirection: 'column', minHeight: 0, marginTop: 2 }),
  /** On a phone the tabs take the row's width and the direction select keeps its own size beside them. */
  tabs: css.class({
    flex: 'none',
    minWidth: 0,
    maxWidth: '100%',
    phone: {
      flex: '1 1 auto',
      '& > [role="group"]': { width: '100%', flexWrap: 'nowrap' },
      '& > [role="group"] > button': { flex: '1 1 auto', paddingInline: 0.5 },
    },
  }),
  // GitHub's list rhythm: one 720 px lane, a 44-48 px row, the state in one fixed column, sections that fold.
  frame: css.class({ display: 'flex', flexDirection: 'column', minWidth: 0, overflowY: 'auto' }),
  list: css.class({ display: 'flex', flexDirection: 'column', margin: 0, padding: 0, listStyle: 'none' }),
  /** A group's header ("Needs you 3"): the state said once, not on every row under it. */
  // "○ Needs you 3 · 1 new since Mon 12:44": the glyph sits in the rows' mark column and the words start on the questions'
  // text edge.
  group: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 0,
    margin: 0,
    paddingTop: 2,
    paddingBottom: 0.5,
    fontSize: 'xs',
    fontWeight: 'semibold',
    color: 'fg',
    '&:first-child': { paddingTop: 0 },
  }),
  // "Earlier" inside "Needs you": a quiet divider label on the questions' text edge, no glyph of its own, so it reads as a
  // part of the group above and the group's count holds every row under it.
  subgroup: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    margin: 0,
    paddingTop: 1.5,
    paddingBottom: 0.5,
    paddingInlineStart: '16px',
    fontSize: '2xs',
    fontWeight: 'normal',
    color: 'fg-subtle',
  }),
  /** A group header's whole line is its fold button: the header's own type and colour, no button chrome. */
  foldButton: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 'inherit',
    flex: '1 1 auto',
    minWidth: 0,
    margin: 0,
    padding: 0,
    border: 'none',
    background: 'none',
    font: 'inherit',
    color: 'inherit',
    textAlign: 'start',
    cursor: 'pointer',
  }),
  chevronOpen: css.class({ transform: 'rotate(90deg)' }),
  subgroupRule: css.class({ flex: '1 1 auto', height: '1px', backgroundColor: 'border' }),
  subgroupList: css.class({ listStyle: 'none', margin: 0, padding: 0 }),
  groupCount: css.class({ marginInlineStart: '4px', color: 'fg-muted', fontWeight: 'medium', fontVariantNumeric: 'tabular-nums' }),
  groupNew: css.class({ display: 'inline-flex', alignItems: 'baseline', color: 'fg-subtle', fontWeight: 'normal' }),
  /** The rows' mark column: 16 px, the group's state glyph or a row's new dot centred in it. */
  markCell: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    flex: 'none',
    width: '16px',
    alignSelf: 'stretch',
  }),
  // DESIGN's state marks, one per group: a check is done, a ring is everything else; the new dot is the header's only colour.
  groupMark: css.class({
    flex: 'none',
    width: '8px',
    height: '8px',
    borderRadius: 'full',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border-strong',
  }),
  // The card's own check for done, not a filled dot: a dot only ever means new.
  groupMarkDone: css.class({ flex: 'none', width: '12px', height: '12px', color: 'success' }),
  row: css.class({
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
  }),
  // Two lines, 44-48 px: the question, then who asked, where, when and the state, one short text block.
  rowHead: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 0,
    width: '100%',
    minHeight: '48px',
    paddingBlock: 0.5,
    paddingInline: 0,
    border: 'none',
    backgroundColor: 'transparent',
    color: 'inherit',
    textAlign: 'left',
    font: 'inherit',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'accent', outlineOffset: '-2px' },
    '[data-open="true"] > &': { _hover: { backgroundColor: 'transparent' } },
  }),
  author: css.class({ color: 'fg', fontWeight: 'semibold' }),
  /** A 6 px dot hanging in the gutter left of a new row: the row's words keep the header's text edge. */
  newDot: css.class({
    flex: 'none',
    width: '6px',
    height: '6px',
    borderRadius: 'full',
    backgroundColor: 'accent',
    visibility: 'hidden',
    '&[data-question-new="true"]': { visibility: 'visible' },
  }),
  rowText: css.class({ flex: '1 1 0px', minWidth: 0, display: 'flex', flexDirection: 'column' }),
  question: css.class({
    fontSize: 'sm',
    color: 'fg',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    // The head trims a long question to one line; the open row's body shows it whole.
    // A phone has no state column to spare: the title wraps instead of losing its end.
    phone: { whiteSpace: 'normal', overflow: 'visible', textOverflow: 'clip', overflowWrap: 'anywhere' },
  }),
  /** When, on the meta line between where and the state: who · where · when · state, one order on every row. */
  age: css.class({ flex: 'none', color: 'fg-muted', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }),
  /** What a vague question is about, under its words: smaller and muted, because the person did not write it. */
  about: css.class({ fontSize: 'xs', color: 'fg-muted', overflowWrap: 'anywhere' }),
  /**
   * A settled row's answer, folded to one muted line under its question: the same quote rule the open row and the
   * thread card draw, never an arrow, so one answer has one treatment.
   */
  preview: css.class({
    display: 'block',
    minWidth: 0,
    paddingInlineStart: '8px',
    borderInlineStartWidth: '2px',
    borderInlineStartStyle: 'solid',
    borderInlineStartColor: 'border-strong',
    fontSize: 'xs',
    color: 'fg-muted',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  }),
  metaLine: css.class({ display: 'flex', alignItems: 'baseline', flexWrap: 'nowrap', fontSize: '2xs', minWidth: 0, color: 'fg-muted' }),
  meta: css.class({ color: 'fg-muted', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 }),
  /** The state rides the meta line, next to the title, never a column at the lane's far edge. */
  status: css.class({
    flex: 'none',
    color: 'fg-muted',
    whiteSpace: 'nowrap',
    fontVariantNumeric: 'tabular-nums',
    '&[data-tone="waiting"]': { color: 'warning' },
    '&[data-tone="history"]': { color: 'fg-subtle' },
  }),
  // The open row's body starts on the question's text edge, past the 16 px mark column.
  body: css.class({ display: 'flex', flexDirection: 'column', gap: 0.5, paddingInlineStart: '16px', paddingBottom: 1.5 }),
  answeredBy: css.class({ display: 'flex', flexWrap: 'wrap', alignItems: 'baseline', margin: 0, fontSize: '2xs', color: 'fg-muted' }),
  /** The answer, set off by a quote rule (GitHub's blockquote), not an arrow: the strongest line of a settled row. */
  quote: css.class({
    margin: 0,
    paddingInlineStart: '8px',
    borderInlineStartWidth: '2px',
    borderInlineStartStyle: 'solid',
    borderInlineStartColor: 'border-strong',
    fontSize: 'sm',
    color: 'fg',
    overflowWrap: 'anywhere',
  }),
  detail: css.class({ margin: 0, fontSize: 'xs', color: 'fg-muted', overflowWrap: 'anywhere' }),
  /** A visual review's one action, with how far it is. */
  review: css.class({ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 1, fontSize: 'sm', color: 'fg-muted' }),
  links: css.class({ display: 'flex', flexWrap: 'wrap', alignItems: 'baseline', margin: 0, padding: 0, listStyle: 'none' }),
  // A linked revision is a link, as on the card: the link colour, underlined on hover.
  link: css.class({
    padding: 0,
    border: 'none',
    backgroundColor: 'transparent',
    color: 'accent',
    font: 'inherit',
    fontSize: 'xs',
    fontVariantNumeric: 'tabular-nums',
    textDecorationLine: 'none',
    textUnderlineOffset: '2px',
    cursor: 'pointer',
    _hover: { textDecorationLine: 'underline' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'accent', outlineOffset: '2px' },
  }),
  notice: css.class({ fontSize: '2xs', color: 'fg-muted' }),
  /** The list's last line: how many rows it showed and what the other tabs hold, so a short tab ends instead of trailing off. */
  tally: css.class({
    margin: 0,
    paddingTop: 1.5,
    paddingInlineStart: '16px',
    fontSize: '2xs',
    color: 'fg-subtle',
    fontVariantNumeric: 'tabular-nums',
    // The phone's New button floats over the last 64 px: the list ends with that room and some air, as the inbox's mail
    // settings do, so its last picture and answers scroll clear of it.
    phone: { $raw: { paddingBottom: '88px' } },
  }),
  /** Another tab's count in the tally: a quiet link to that tab, underlined on hover. */
  tallyLink: css.class({
    padding: 0,
    border: 'none',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    font: 'inherit',
    cursor: 'pointer',
    textUnderlineOffset: '2px',
    _hover: { color: 'fg', textDecorationLine: 'underline' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'accent', outlineOffset: '2px' },
    position: 'relative',
    // The 44 px press area reaches over the line without spacing it.
    phone: { '&::after': { content: '""', position: 'absolute', insetInline: '-4px', insetBlock: '-14px' } },
  }),
  error: css.class({ fontSize: 'xs', color: 'danger' }),
  empty: css.class({ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 1, padding: 2, fontSize: 'sm', color: 'fg-muted' }),
}

/**
 * The list's closing line, in the tabs' own order on every tab ("4 open · 1 answered · 1 in History"): this tab's count,
 * then each other tab that holds rows, whose words switch to it.
 */
const tallyOf = (status: Group, countOf: (group: Group) => number): ReadonlyArray<{ readonly group: Group; readonly text: string }> => {
  const words = { open: 'open', answered: 'answered', history: 'in History' } satisfies Record.ReadonlyRecord<Group, string>
  return groups
    .filter(group => group.id === status || countOf(group.id) > 0)
    .map(group => ({ group: group.id, text: `${String(countOf(group.id))} ${words[group.id]}` }))
}

const groupOfPick = (value: string): Group => (value === 'answered' || value === 'history' ? value : 'open')

const QuestionsModel = Schema.Struct({
  url: QuestionsUrlValues,
  threads: Schema.Array(ThreadRef),
  drafts: Schema.Record(Schema.String, Draft),
  open: Schema.Array(Schema.String),
  folded: Schema.Array(Schema.String),
  loaded: Schema.Boolean,
  /** Why the last answer was refused: it stays until the next press, whatever is read meanwhile. */
  error: Schema.String,
  /** Why the board could not be read, until it is. */
  readError: Schema.String,
  /** How often an answer or a visual review here asked for the board at once. */
  asked: Schema.Int,
  /** When the list was read: the clock the rows' relative times count from. */
  now: Schema.Number,
  /** The thread the panel was opened on (its `thread` param): it wins over a thread a stale URL still names. */
  opening: Schema.String,
  /** The viewer's last read of each thread read so far (`threads.seen`, null when never read), by thread id. */
  seen: Schema.Record(Schema.String, Schema.NullOr(Schema.Number)),
  /** The tab title last handed to the page: a read that keeps it sends nothing. */
  tabTitle: Schema.String,
  /** The pages read for the loaded filter, first page first: each is watched under its key, so a pressed answer settles here. */
  pages: Schema.Array(PageSchema),
  /** The `filterKeyOf` key the loaded pages were read for: the list is on that tab while the key is the shown one. */
  loadedKey: Schema.String,
  /** The tab the loaded pages are of: their rows keep their groups while a new tab's first page is on its way. */
  loadedStatus: Group,
  loadingPage: Schema.Boolean,
  pageError: Schema.String,
  /** A row a URL names that no loaded page holds, read on its own (`RowRead`), and the key it is watched under. */
  opened: Schema.NullOr(QuestionRowSchema),
  openedKey: Schema.String,
  /** The search the list reads: the URL's `q` once it has been still for 200 ms. */
  query: Schema.String,
  /** The projects the project menu offers, read once. */
  projects: Schema.Array(Schema.Struct({ path: Schema.String, name: Schema.String })),
})
type QuestionsModel = typeof QuestionsModel.Type

const QuestionsDef = Html.component({ name: 'Questions', model: QuestionsModel, message: QuestionsMessage, events: IslandEvents })

const draftOf = (model: QuestionsModel, id: string): Draft => model.drafts[id] ?? { selected: [], custom: '' }

const toggled = (row: QuestionRow, draft: Draft, label: string): Draft => ({
  ...draft,
  selected: QuestionAnswer.toggled({ selected: draft.selected, multiSelect: row.multiSelect, label }),
})

/**
 * The words that end a row's meta line, and the one tone they read in: who answered an answered row ("You answered"), the
 * settled word of a past one ("skipped", "withdrawn"), else the row's state.
 */
const stateOf = (row: QuestionRow, viewer: string) => {
  const tone = QuestionState.tone(row)
  if (row.answer !== null && tone === 'answered') return { text: `${QuestionNames.of(row.answer.by, viewer)} answered`, tone }
  return { text: tone === 'history' ? QuestionState.text(row).toLowerCase() : QuestionState.text(row), tone }
}

/** Where a row was asked, only when the list spans threads: a panel pinned to one thread never repeats its title. */
const titleOf = (model: QuestionsModel, threadId: string | null): string =>
  threadId === null || model.url.thread !== '' ? '' : (model.threads.find(thread => thread.id === threadId)?.title ?? '')

/**
 * A row's age, the right-hand column ("40m"), and what it counts in its tip: how long an open question has waited, when
 * an answered one was answered, as the card's column does. Every row shows one: a backend that kept no time says so.
 */
const ageOf = (row: QuestionRow, expanded: boolean): { readonly text: string; readonly tip: string; readonly waiting: boolean } | null => {
  // An open answered row says when on its own answer line ("You answered · now"), never twice.
  if (expanded && row.answer !== null) return null
  const age = row.age === '' ? 'no date' : row.age
  if (row.answer !== null) return { text: age, tip: row.age === '' ? 'no date kept for this row' : `answered ${row.age}`, waiting: false }
  const waiting = row.source === 'question' && row.status === 'open'
  if (row.age === '') return { text: age, tip: 'no date kept for this row', waiting }
  return { text: age, tip: waiting ? `waiting ${row.age}` : row.age, waiting }
}

/** The answer's own words, as the quote under the question reads them: the choices, then what was typed. */
const answerWordsOf = (answer: NonNullable<QuestionRow['answer']>): string =>
  [...answer.selected, ...(answer.attachments ?? []).map(file => file.name ?? file.uri), ...(answer.custom === null ? [] : [`“${answer.custom}”`])].join(', ')

/** The tab title a panel scoped to one thread wears: its name alone ("Release notes"), so a phone tab never cuts it; '' gives the kind's own back. */
const tabTitleOf = (model: { readonly url: { readonly thread: string }; readonly threads: ReadonlyArray<ThreadRef> }): string => {
  if (model.url.thread === '') return ''
  const title = model.threads.find(thread => thread.id === model.url.thread)?.title ?? ''
  return title
}

/** Who settled an answered row, and when: "You answered", "12m" (a date past a day), joined by the line's one separator. */
const answeredByOf = (model: QuestionsModel, answer: NonNullable<QuestionRow['answer']>): ReadonlyArray<string> => [
  `${QuestionNames.of(answer.by, viewerOf(model))} answered`,
  TextKit.recent({ now: model.now, at: answer.at }),
]

/**
 * The open tab's groups: what waits on the person, what they asked for, and the rest, each said once in its header
 * ("Needs you (3)") instead of on every row. The other tabs are one group the tab already names.
 */
const sectionOf = (row: QuestionRow): { readonly id: string; readonly title: string } =>
  row.needsPerson
    ? { id: 'needs', title: 'Needs you' }
    : row.direction === 'me-asked'
      ? { id: 'asked', title: 'You asked' }
      : { id: 'waiting', title: 'Waiting' }

const answeredAtOf = (row: QuestionRow) => row.answeredAt ?? row.updatedAt ?? row.askedAt

/** The Answered tab reads as a log: newest answer first, under Today, Yesterday, Previous 7 days, then each date. */
const answeredDaysOf = (rows: ReadonlyArray<QuestionRow>, now: number) => {
  const days = new Map<string, ReadonlyArray<QuestionRow>>()
  const sortTime = (row: QuestionRow) => answeredAtOf(row) ?? Number.NEGATIVE_INFINITY
  for (const row of rows.toSorted((left, right) => sortTime(right) - sortTime(left))) {
    const at = answeredAtOf(row)
    const title = at === null ? 'No date' : TextKit.dayGroup({ at, now })
    days.set(title, [...(days.get(title) ?? []), row])
  }
  return [...days].map(([title, members]) => ({ id: `answered:${title}`, title, rows: members }))
}

/**
 * A tab's groups, each with its count: the server's count for a group the tab names whole ("Needs you", History), the rows
 * held for the rest, and null for a day of the Answered log the loaded rows do not cover completely.
 */
const sectionsOf = (
  rows: ReadonlyArray<QuestionRow>,
  status: Group,
  now: number,
  counts: Counts,
  complete: boolean,
): ReadonlyArray<{ readonly id: string; readonly title: string; readonly rows: ReadonlyArray<QuestionRow>; readonly count: number | null }> => {
  if (status === 'answered') {
    // A day is whole once a later day follows it in the log (newest first), or once the last page has no next one.
    const days = answeredDaysOf(rows, now)
    return days.map((day, index) => ({ ...day, count: complete || index < days.length - 1 ? day.rows.length : null }))
  }
  if (status !== 'open') return [{ id: status, title: 'History', rows, count: counts.history }]
  const order = ['needs', 'asked', 'waiting']
  return order.flatMap(id => {
    const members = rows.filter(row => sectionOf(row).id === id)
    const first = members[0]
    return first === undefined
      ? []
      : [{ id, title: sectionOf(first).title, rows: members, count: id === 'needs' ? counts.needs : complete ? members.length : null }]
  })
}

/** A row's state word, unless its group or tab already says it: "Needs you" under its header, "Answered" on its tab. */
const statedBy = (section: string, text: string): boolean => (section === 'needs' && text === 'Needs you') || (section === 'answered' && text === 'Answered')

/** The link a row presses: a revision the graph opens on, never a plan or a change request. */
const revisionLink = (row: QuestionRow): boolean => row.link !== null && ['change', 'commit', 'revset'].includes(row.link.kind)

/** The threads a board names: its rows' and its answered-by-others rows'. */
const threadIdsOf = (board: typeof QuestionBoardSchema.Type): ReadonlyArray<string | null> => [
  ...board.rows.map(row => row.threadId),
  ...board.othersAnswered.map(each => each.threadId),
]

/**
 * Read each thread's last read once: the threads the board names that were not read yet, so a later read never moves the
 * baseline under the person while the panel stays open.
 */
const seenRead = (model: QuestionsModel, threadIds: ReadonlyArray<string | null>) => {
  const threads = [...new Set(threadIds.flatMap(id => (id === null || Object.hasOwn(model.seen, id) ? [] : [id])))].toSorted()
  return threads.length === 0 ? [] : [ReadThreadsSeen.make({ threads: threads.slice(0, 200) })]
}

/** The filter key the list shows now: the thread, the tab, the direction and the settled search. */
const keyOfModel = (model: QuestionsModel): string =>
  filterKeyOf({ thread: model.url.thread, status: model.url.status, direction: model.url.direction, search: model.query, project: model.url.project })

/** The project the list is narrowed to: none on a panel pinned to a thread. */
const projectOf = (model: QuestionsModel): string => (model.url.thread === '' ? model.url.project : '')

/** Who the viewer is, as the loaded board names them (the first page is read for the same person as the rest). */
const viewerOf = (model: QuestionsModel): string => model.pages[0]?.board.viewer ?? ''

/**
 * Every loaded row once, as the pages draw it (`drawn`): `counted` is the copy the server counted (`board`), `row` the copy
 * on screen with the pressed answers on top. The first occurrence wins.
 */
const loadedRowsOf = (model: QuestionsModel): ReadonlyArray<{ readonly counted: QuestionRow; readonly row: QuestionRow }> => {
  const seen = new Set<string>()
  return model.pages.flatMap(page =>
    page.drawn.rows.flatMap(row => {
      if (seen.has(row.id)) return []
      seen.add(row.id)
      return [{ counted: page.board.rows.find(each => each.id === row.id) ?? row, row }]
    }),
  )
}

/** The rows the review window can name: every loaded row, and the row a URL named that no page holds. */
/** The opened row while the URL still names it (`review`, else `item`): a closed row is neither counted nor listed any more. */
const openedOf = (model: QuestionsModel): QuestionRow | null => {
  const named = model.url.review === '' ? model.url.item : model.url.review
  return model.opened !== null && model.opened.id === named ? model.opened : null
}

const rowsOf = (model: QuestionsModel): ReadonlyArray<QuestionRow> => {
  const loaded = loadedRowsOf(model).map(each => each.row)
  const opened = openedOf(model)
  return opened !== null && !loaded.some(row => row.id === opened.id) ? [...loaded, opened] : loaded
}

/**
 * The rows the list shows: the loaded ones, and the opened row in its place in the list's order when it is on this tab and
 * no search or direction narrows the list (an opened row the filters do not match is only in the review window).
 */
const listRowsOf = (model: QuestionsModel): ReadonlyArray<QuestionRow> => {
  const loaded = loadedRowsOf(model).map(each => each.row)
  const opened = openedOf(model)
  if (opened === null || loaded.some(row => row.id === opened.id)) return loaded
  if (model.query !== '' || model.url.direction !== 'all' || projectOf(model) !== '' || QuestionBoardRows.groupOf(opened) !== model.loadedStatus) return loaded
  const at = loaded.findIndex(row => QuestionBoardRows.compareKeys(QuestionBoardRows.keyOf(opened), QuestionBoardRows.keyOf(row)) < 0)
  return at === -1 ? [...loaded, opened] : [...loaded.slice(0, at), opened, ...loaded.slice(at)]
}

const rowOf = (model: QuestionsModel, id: string): QuestionRow | undefined => rowsOf(model).find(row => row.id === id)

/**
 * The numbers the tabs and the groups show: the first page's counts over the whole filter, moved by each loaded row whose
 * group changed since the server counted it (a pressed answer leaves Open for Answered and out of Needs you).
 */
type Counts = { readonly open: number; readonly answered: number; readonly history: number; readonly needs: number }
const countsOf = (model: QuestionsModel): Counts => {
  const first = model.pages[0]
  if (first === undefined) return { open: 0, answered: 0, history: 0, needs: 0 }
  return loadedRowsOf(model).reduce<Counts>((counts, { counted, row }) => {
    const from = QuestionBoardRows.groupOf(counted)
    const to = QuestionBoardRows.groupOf(row)
    const moved = from === to ? counts : { ...counts, [from]: counts[from] - 1, [to]: counts[to] + 1 }
    return counted.needsPerson === row.needsPerson ? moved : { ...moved, needs: moved.needs + (row.needsPerson ? 1 : 0) - (counted.needsPerson ? 1 : 0) }
  }, first.board.groups)
}

/** The row a URL names and no loaded page holds: read on its own, '' when it reads nothing. */
const wantedRowOf = (model: QuestionsModel): string => {
  const id = model.url.review === '' ? model.url.item : model.url.review
  return id === '' || loadedRowsOf(model).some(each => each.row.id === id) ? '' : id
}

/** The thread names a read brings, added to the ones the list holds: the incoming name of a thread wins. */
const knownThreads = (existing: ReadonlyArray<ThreadRef>, incoming: ReadonlyArray<ThreadRef>): ReadonlyArray<ThreadRef> => {
  const named = new Set(incoming.map(thread => thread.id))
  return [...existing.filter(thread => !named.has(thread.id)), ...incoming]
}

/** The rows a panel pinned to a thread shows: that thread's own, whatever an older read still holds. */
const scoped = (rows: ReadonlyArray<QuestionRow>, thread: string): ReadonlyArray<QuestionRow> =>
  thread === '' ? rows : rows.filter(row => row.threadId === null || row.threadId === thread)

/**
 * The project menu's rows: each project by its folder's name, with its folder where two share a name; a project the URL
 * names that the list does not hold (a link from another machine) stays pickable under its folder.
 */
const projectOptions = (projects: ReadonlyArray<{ readonly path: string; readonly name: string }>, picked: string) => {
  const shared = (name: string) => projects.filter(each => each.name === name).length > 1
  const listed = projects.map(each => ({ value: each.path, label: shared(each.name) ? `${each.name} (${each.path})` : each.name, title: each.path }))
  return picked === '' || projects.some(each => each.path === picked) ? listed : [...listed, { value: picked, label: picked }]
}

export const QuestionsNoDeps = QuestionsDef.make({
  init: $ =>
    $.set({
      url: { ...questionsUrl.defaults },
      threads: [],
      drafts: {},
      open: [],
      folded: foldsStore.read(),
      loaded: false,
      error: '',
      readError: '',
      asked: 0,
      now: 0,
      opening: '',
      seen: {},
      tabTitle: '',
      pages: [],
      loadedKey: '',
      loadedStatus: 'open',
      loadingPage: false,
      pageError: '',
      opened: null,
      openedKey: '',
      query: '',
      projects: [],
    }).run(
      questionsUrl.load(values => QuestionsMessage.ReadUrl(values)),
      ReadOpening.make(),
    ),
  update: {
    // A tab, a direction or a search reads its own first page (a typed search once it settles); the rows loaded so far stay
    // until that page arrives.
    ReadUrl: ($, values) => {
      // The thread the panel was opened on wins; else the URL's, and a read naming none never drops the one shown.
      const thread = $.model.opening !== '' ? $.model.opening : values.thread === '' ? $.model.url.thread : values.thread
      const url = { ...values, thread, item: values.item === '' ? $.model.url.item : values.item }
      // A search the URL changed (Back, Forward, a link) is the one read; the search a typist settles arrives as the same `q`
      // and keeps the query it already holds. Typing settles 200 ms after the last key (`SearchSettled`).
      const query = !$.model.loaded || values.q !== $.model.url.q ? values.q : $.model.query
      return $.evolve({ url, query })
    },
    // "Open in Questions" on a thread's card re-scopes a panel already open across threads: its thread replaces the
    // panel's, so the rows, the dots and the baseline are that thread's and "where" goes.
    Opened: ($, { thread, item, review }) => {
      const opened = thread === '' ? $.model.url.thread : thread
      const url = { ...$.model.url, thread: opened, item: item === '' ? $.model.url.item : item, review: review === '' ? $.model.url.review : review }
      return $.evolve({
        url,
        opening: thread,
        open: item === '' ? $.model.open : [...$.model.open.filter(each => each !== item), item],
      }).run(questionsUrl.save(url))
    },
    // A panel scoped to one thread names it on its tab ("Release notes"), as the header chip does.
    Loaded: ($, { key, board, drawn, threads, now, filter }) => {
      const current = keyOfModel($.model)
      // A page read for a tab, direction or search the person has left is dropped: the one they are on is still coming.
      if (filter !== undefined && filter !== current) return $
      // A live change to the loaded tab whose loaded rows reach past its first page is read again from the start, and they stay
      // on screen until that read lands (`PagesReloaded`). A re-read may come back as one page of all the rows, so the test is
      // the rows, not the pages. A first page with no next one is the whole list: it replaces the pages. A new tab's first page
      // is never a re-read.
      if (filter !== undefined && $.model.loadedKey === current && board.next !== null && loadedRowsOf($.model).length > board.rows.length) {
        return $.evolve({ threads: knownThreads($.model.threads, threads ?? []) }).run(
          ReloadPages.make({
            threadId: $.model.url.thread,
            group: $.model.url.status,
            direction: $.model.url.direction,
            search: $.model.query,
            project: $.model.url.project,
            count: loadedRowsOf($.model).length,
            filter: current,
          }),
        )
      }
      // Thread titles are read per page and kept: a later page's titles add to the ones the list already names.
      const known = knownThreads($.model.threads, threads ?? [])
      const tabTitle = tabTitleOf({ url: $.model.url, threads: known })
      // Opened on a thread without a row (a waiting run's Answer): the question that waits on the person opens expanded.
      const first = $.model.loaded || $.model.url.thread === '' || $.model.open.length > 0 ? undefined : drawn.rows.find(row => row.needsPerson)
      const open = first === undefined ? $.model.open : [first.id]
      const read = {
        pages: [{ key, board, drawn }],
        loadedKey: current,
        loadedStatus: $.model.url.status,
        loadingPage: false,
        pageError: '',
        threads: known,
        now: now ?? 0,
        loaded: true,
        readError: '',
        tabTitle,
        open,
      }
      const next = $.evolve(read).run(...seenRead($.model, threadIdsOf(board)))
      return tabTitle === $.model.tabTitle ? next : next.emit(IslandEvents.TitleChanged({ title: tabTitle }))
    },
    SearchSettled: ($, { value }) => (value === $.model.url.q ? $.evolve({ query: value }) : $.evolve({})),
    // A row read for a URL that names another row (the person moved on while it was read) is dropped.
    RowRead: ($, { id, row }) => {
      const wanted = $.model.url.review === '' ? $.model.url.item : $.model.url.review
      if (id !== wanted) return $
      const openedKey = AnswerOverlay.keyOf(questionsBoard, { ...boardInput($.model.url.thread), row: id })
      return $.evolve({ opened: row, openedKey }).run(...seenRead($.model, [row?.threadId ?? null]))
    },
    Unscoped: $ => {
      const url = { ...$.model.url, thread: '', item: '' }
      const next = $.evolve({ url, opening: '', tabTitle: '' }).run(questionsUrl.save(url))
      return $.model.tabTitle === '' ? next : next.emit(IslandEvents.TitleChanged({ title: '' }))
    },
    // A watch's drawn board replaces its page's (or the opened row's) at once; a key no loaded page or row holds is dropped.
    Watched: ($, { key, board }) => {
      if ($.model.pages.some(page => page.key === key)) {
        return $.evolve({ pages: $.model.pages.map(page => (page.key === key ? { ...page, drawn: board } : page)) })
      }
      return key === $.model.openedKey ? $.evolve({ opened: board.opened }) : $
    },
    Failed: ($, { message }) => $.evolve({ readError: message, loaded: true }),
    // The end of the list reads the page after the last `next`, one read at a time; Try again is the same message. Nothing is
    // read while a new tab's first page is on its way: its cursor is the old tab's.
    ReachedEnd: $ => {
      const next = $.model.pages.at(-1)?.board.next ?? null
      if (next === null || $.model.loadingPage || $.model.loadedKey !== keyOfModel($.model)) return $.evolve({})
      return $.evolve({ loadingPage: true, pageError: '' }).run(
        ReadPage.make({
          threadId: $.model.url.thread,
          group: $.model.url.status,
          direction: $.model.url.direction,
          search: $.model.query,
          project: $.model.url.project,
          after: next,
          filter: keyOfModel($.model),
        }),
      )
    },
    // A page whose cursor is no longer the last page's `next` (a re-read replaced the pages under it) is dropped: it would leave a gap.
    PageAdded: ($, { key, board, drawn, threads, after, filter }) => {
      if (filter !== keyOfModel($.model)) return $.evolve({})
      if ($.model.pages.at(-1)?.board.next !== after) return $.evolve({ loadingPage: false })
      return $.evolve({
        pages: [...$.model.pages, { key, board, drawn }],
        threads: knownThreads($.model.threads, threads ?? []),
        loadingPage: false,
        pageError: '',
      }).run(...seenRead($.model, threadIdsOf(board)))
    },
    PageFailed: ($, { message, after, filter }) => {
      if (filter !== keyOfModel($.model)) return $.evolve({})
      if ($.model.pages.at(-1)?.board.next !== after) return $.evolve({ loadingPage: false })
      return $.evolve({ loadingPage: false, pageError: message })
    },
    // The loaded rows read again from the start: their pages replace the loaded ones and this tab is the loaded one now.
    PagesReloaded: ($, { pages, threads, now, filter }) => {
      if (filter !== keyOfModel($.model)) return $.evolve({})
      return $.evolve({
        pages,
        loadedKey: filter,
        loadedStatus: $.model.url.status,
        now: now ?? $.model.now,
        threads: knownThreads($.model.threads, threads ?? []),
        loadingPage: false,
        pageError: '',
        readError: '',
      }).run(
        ...seenRead(
          $.model,
          pages.flatMap(page => threadIdsOf(page.board)),
        ),
      )
    },
    Searched: ($, { value }) =>
      $.evolve({ url: { ...$.model.url, q: value } }).run(questionsUrl.save({ ...$.model.url, q: value }), SettleSearch.make({ value })),
    Filtered: ($, { status }) => $.evolve({ url: { ...$.model.url, status } }).run(questionsUrl.save({ ...$.model.url, status })),
    Directed: ($, { direction }) => $.evolve({ url: { ...$.model.url, direction } }).run(questionsUrl.save({ ...$.model.url, direction })),
    Projected: ($, { project }) => $.evolve({ url: { ...$.model.url, project } }).run(questionsUrl.save({ ...$.model.url, project })),
    ProjectsRead: ($, { projects }) => $.evolve({ projects }),
    Cleared: ($, _) => {
      const url = { ...$.model.url, q: '', direction: 'all' as const, project: '' }
      return $.evolve({ url, query: '' }).run(questionsUrl.save(url))
    },
    ToggledRow: ($, { id }) => {
      const open = $.model.open.includes(id) ? $.model.open.filter(each => each !== id) : [...$.model.open, id]
      return $.evolve({ error: '', open }).run(questionsUrl.save({ ...$.model.url, item: open.includes(id) ? id : '' }))
    },
    Reviewing: ($, { id }) => {
      const url = { ...$.model.url, review: id }
      // The panel's kept params follow: a reload shows this one, and a closed one stays closed until "Look" is pressed again.
      return $.evolve({ url })
        .run(questionsUrl.save(url))
        .emit(IslandEvents.PanelMoved({ params: { review: id } }))
    },
    ReviewChanged: $ => $.evolve({ asked: $.model.asked + 1 }),
    Choice: ($, { id, label }) => {
      const row = rowOf($.model, id)
      if (row === undefined) return $
      return $.evolve({ drafts: { ...$.model.drafts, [id]: toggled(row, draftOf($.model, id), label) } })
    },
    Files: ($, event) => {
      const { id } = event
      const { draft, command } = DraftFiles.change(draftOf($.model, id), event, QuestionsMessage.Files)
      const changed = $.evolve({ drafts: { ...$.model.drafts, [id]: draft } })
      return command === undefined ? changed : changed.run(command)
    },
    Typed: ($, { id, text }) => $.evolve({ drafts: { ...$.model.drafts, [id]: { ...draftOf($.model, id), custom: text } } }),
    Answer: ($, { id }) => {
      const draft = draftOf($.model, id)
      // A disabled Answer says why and does nothing: nothing chosen, nothing typed.
      if (!QuestionAnswer.ready(draft, rowOf($.model, id)?.allowCustom)) return $
      const where = askedWhere(rowOf($.model, id))
      return $.evolve({ error: '' }).run(AnswerQuestion.make({ ...QuestionAnswer.inputOf({ id, draft }), custom: draft.custom, ...where }))
    },
    Skip: ($, { id }) => $.evolve({ error: '' }).run(AnswerQuestion.make({ id, selected: [], custom: '', ...askedWhere(rowOf($.model, id)) })),
    UseReply: ($, { id, messageId }) => {
      const row = rowOf($.model, id)
      const pressed = { selected: row?.proposal?.selected ?? [], custom: row?.proposal?.custom ?? '' }
      return $.evolve({ error: '' }).run(UseReplyCommand.make({ id, messageId, ...pressed, ...askedWhere(row) }))
    },
    OpenedLink: ($, { threadId, revision }) =>
      $.emit(IslandEvents.OpenPanel({ kind: 'vcs-history', params: threadId === '' ? { revision } : { threadId, revision } })),
    Answered: ($, { id }) => $.evolve({ drafts: { ...$.model.drafts, [id]: { selected: [], custom: '' } }, asked: $.model.asked + 1 }),
    Folded: ($, { key }) => {
      const folded = $.model.folded.includes(key) ? $.model.folded.filter(each => each !== key) : [...$.model.folded, key]
      return $.evolve({ folded }).run(RememberQuestionFolds.make({ folded }))
    },
    AnswerFailed: ($, { message }) => $.evolve({ error: message }),
    SawThreads: ($, { seen }) => $.evolve({ seen: { ...$.model.seen, ...Object.fromEntries(seen.map(each => [each.thread, each.at])) } }),
  },
  subscriptions: $ => [
    Subscription.make('questionsUrl', questionsUrl.changes.pipe(Stream.map(values => QuestionsMessage.ReadUrl(values)))),
    // A new tab, direction or search (settled 200 ms after the last key, `SettleSearch`) reads its first page; a change
    // the person made reads it again (`asked`).
    Subscription.make(
      'boardRead',
      [$.model.url.thread, $.model.asked, $.model.url.status, $.model.url.direction, $.model.query, projectOf($.model)] as const,
      followBoard,
    ),
    // Every loaded page is watched under its own input, so a pressed answer settles its row on that page at once.
    ...$.model.pages.map(page => Subscription.make('boardWatch', [page.key] as const, watchPage)),
    ...($.model.openedKey === '' || wantedRowOf($.model) === '' ? [] : [Subscription.make('openedWatch', [$.model.openedKey] as const, watchPage)]),
    Subscription.make('openedRead', [$.model.url.thread, wantedRowOf($.model), $.model.asked] as const, openedRead),
    // Only a panel across threads offers the project menu.
    ...($.model.url.thread === '' ? [Subscription.make('projectsRead', readProjects())] : []),
  ],
  view: (h, model) => {
    const error = model.error === '' ? model.readError : model.error
    const rows = scoped(listRowsOf(model), model.url.thread)
    const scopeTitle = model.url.thread === '' ? '' : (model.threads.find(thread => thread.id === model.url.thread)?.title ?? 'This thread')
    // The loaded rows keep the tab they were read for, under their own headers, until a new tab's first page arrives.
    const onTab = model.loadedKey === keyOfModel(model)
    const shown = rows.filter(row => QuestionBoardRows.groupOf(row) === model.loadedStatus)
    const counts = countsOf(model)
    const countOf = (group: Group) => counts[group]
    // The loaded pages hold every row of the tab once the last page has no next one: only then a group's count is whole.
    const complete = (model.pages.at(-1)?.board.next ?? null) === null
    const sections = sectionsOf(shown, model.loadedStatus, model.now, counts, complete)
    // The list end is read only while the loaded tab shows, nothing failed, and the last group is open: a folded group ends the list.
    const lastFolded = sections.at(-1) !== undefined && model.folded.includes(sections.at(-1)?.id ?? '')
    const active = groups.find(group => group.id === model.url.status) ?? { id: 'open', title: 'Open', empty: 'No open questions.' }
    // New means unread in the row's own thread: each row against the viewer's last read of its thread, with the card's own
    // rule (ContextCards.isNew), so a thread's card and this list, pinned or across threads, dot the same rows.
    const baselineOf = (threadId: string | null): number | null => (threadId === null ? null : (model.seen[threadId] ?? null))
    // An answer the viewer gave is never new to them: they just read it, whatever their last read of its thread says.
    const ownAnswer = (row: QuestionRow): boolean => row.answer !== null && row.answer.by === viewerOf(model)
    const isNew = (row: QuestionRow): boolean => !ownAnswer(row) && ContextCards.isNew({ at: row.updatedAt, since: baselineOf(row.threadId) })
    const sep = () => h.span.class(Meta.sep).attr('aria-hidden', 'true').children('·')
    // One baseline to name only when the list is one thread's: across threads each row has its own.
    // Across threads, the earliest last read among the new rows' threads: every row it counts is new since that moment.
    // Answers someone else gave since the viewer last read the row's thread: the "1 answered" a person coming back reads.
    const answeredSince = (model.pages[0]?.board.othersAnswered ?? []).filter(each => ContextCards.isNew({ at: each.at, since: baselineOf(each.threadId) }))
    const sinceOf = (threadIds: ReadonlyArray<string | null>): string => {
      const reads = (model.url.thread === '' ? threadIds.map(baselineOf) : [baselineOf(model.url.thread)]).filter(at => at !== null)
      return reads.length === 0 ? '' : ` since ${TextKit.moment({ at: Math.min(...reads), now: model.now })}`
    }
    // A group's glyph, in the rows' mark column, where a row's new dot sits.
    const glyphView = (mark: 'check' | 'ring', className: string) => [
      h.span.class(styles.markCell).attr('aria-hidden', 'true').children(h.span.class(className).attr('data-questions-mark', mark)),
    ]
    // "Earlier" is a subgroup of its group: a quiet label and its count over the rows it holds, nested in the list.
    // A header's press folds what it holds, as the thread list's sections fold: a chevron that turns, the rows gone.
    const foldButton = (key: string, ...children: View.Children<typeof QuestionsMessage.Type>) => {
      const folded = model.folded.includes(key)
      return h.button
        .attr('type', 'button')
        .class(styles.foldButton)
        .attr('data-questions-fold', key)
        .attr('aria-expanded', folded ? 'false' : 'true')
        .attr('aria-controls', `questions-rows-${key}`)
        .on('click', QuestionsMessage.Folded({ key }))
        .children(...children, h.span.class(`${iconMasks.chevron} ${folded ? '' : styles.chevronOpen}`).attr('aria-hidden', 'true'))
    }
    const earlierView = (sectionId: string, rows: ReadonlyArray<QuestionRow>) => {
      const key = `${sectionId}-earlier`
      return h.li
        .key(`divider:${key}`)
        .attr('data-questions-subgroup', key)
        .children(
          h.h4
            .class(styles.subgroup)
            .attr('data-questions-divider', key)
            .children(foldButton(key, `Earlier${complete ? ` · ${String(rows.length)}` : ''}`, h.span.class(styles.subgroupRule).attr('aria-hidden', 'true'))),
          ...(model.folded.includes(key)
            ? []
            : [
                h.ul
                  .attr('id', `questions-rows-${key}`)
                  .class(styles.subgroupList)
                  .children(...rows.map(row => rowView(row, sectionId))),
              ]),
        )
    }
    const reviewView = (row: QuestionRow, changes: NonNullable<QuestionRow['review']>['changes'], answerable: boolean) => {
      const answered = changes.filter(change => change.mark !== null).length
      const counted = `${String(changes.length)} ${changes.length === 1 ? 'change' : 'changes'}`
      return h.div
        .key(`review:${row.id}`)
        .class(styles.review)
        .attr('data-review', row.id)
        .children(
          h.button
            .attr('type', 'button')
            .class(answerable ? buttonClasses.primarySm : buttonClasses.secondarySm)
            .attr('data-review-open', row.id)
            .on('click', QuestionsMessage.Reviewing({ id: row.id }))
            .children(answerable ? (answered === 0 ? 'Start review' : 'Continue review') : 'See the pictures'),
          h.span.attr('data-review-progress', '').children(answerable && answered > 0 ? `${String(answered)} of ${counted} answered` : counted),
        )
    }
    const mockupView = (row: QuestionRow, progress: string, answerable: boolean) =>
      h.div
        .key(`mockup:${row.id}`)
        .class(styles.review)
        .attr('data-mockup', row.id)
        .children(
          h.button
            .attr('type', 'button')
            .class(answerable ? buttonClasses.primarySm : buttonClasses.secondarySm)
            .attr('data-mockup-open', row.id)
            .on('click', QuestionsMessage.Reviewing({ id: row.id }))
            .children(answerable ? 'Open the mockup' : 'See the mockup'),
          h.span.children(progress),
        )
    /** The open visual review over the window, and the next one waiting after it. */
    const overlayView = () => {
      const row = rowOf(model, model.url.review)
      if (row?.mockup !== undefined)
        return MockupWindow(h, {
          key: `mockup:${row.id}`,
          props: { id: questionIdOf(row.id), ...askedWhere(row) },
          onEmit: { Closed: () => QuestionsMessage.Reviewing({ id: '' }), Changed: () => QuestionsMessage.ReviewChanged() },
        })
      if (row?.review === undefined) return null
      const next = rows.find(each => each.review !== undefined && each.id !== row.id && each.source === 'question' && each.status === 'open')
      return VisualReview(h, {
        key: `visual-review:${row.id}`,
        props: reviewProps({
          id: questionIdOf(row.id),
          title: QuestionLine.of(row.text),
          ...askedWhere(row),
          review: row.review,
          open: row.status === 'open',
          next: next?.id ?? '',
        }),
        onEmit: {
          Closed: () => QuestionsMessage.Reviewing({ id: '' }),
          Changed: () => QuestionsMessage.ReviewChanged(),
          Next: ({ id }) => QuestionsMessage.Reviewing({ id }),
          // Only a tab lists the thread's reviews.
          Listed: () => undefined,
        },
      })
    }
    const rowView = (row: QuestionRow, section: string) => {
      const expanded = model.open.includes(row.id)
      const draft = draftOf(model, row.id)
      const state = stateOf(row, viewerOf(model))
      const answerable = row.source === 'question' && row.status === 'open'
      const stated = statedBy(section, state.text)
      const fresh = isNew(row)
      const age = ageOf(row, expanded)
      const asker = QuestionNames.asker(row, viewerOf(model))
      return h.li
        .key(row.id)
        .class(styles.row)
        .attr('data-question-item', row.id)
        .attr('data-open', expanded ? 'true' : 'false')
        .children(
          h.button
            .attr('type', 'button')
            .attr('data-question-row', row.id)
            .attr('data-question-group', QuestionBoardRows.groupOf(row))
            .attr('data-question-source', row.source)
            .class(styles.rowHead)
            .attr('aria-expanded', expanded ? 'true' : 'false')
            .on('click', () => QuestionsMessage.ToggledRow({ id: row.id }))
            .children(
              h.span
                .class(styles.markCell)
                .attr('aria-hidden', 'true')
                .children(h.span.class(styles.newDot).attr('data-question-new', fresh ? 'true' : 'false')),
              fresh && h.span.class(srOnly).children('New'),
              h.span.class(styles.rowText).children(
                // Open, the body shows the question whole; folded, one line of its words with their inline Markdown.
                !expanded && h.span.class(styles.question).children(...InlineMarkdown(h, QuestionLine.of(row.text))),
                row.about !== undefined &&
                  h.span
                    .class(styles.about)
                    .attr('data-question-about', '')
                    .attr('data-tip', 'Added to say what it is about; not your words')
                    .children(`about: ${row.about}`),
                // Folded, an answered row still says what was decided; open, its quote below says it whole.
                !(row.answer === null || expanded) && h.span.class(styles.preview).attr('data-question-preview', '').children(answerWordsOf(row.answer)),
                h.span
                  .class(styles.metaLine)
                  .attr('data-question-meta', '')
                  .children(
                    ...Meta.join(
                      [
                        h.span.class(styles.author).children(asker),
                        row.mockup === undefined ? null : h.span.class(styles.meta).attr('data-question-kind', 'mockup').children('Mockup'),
                        row.review === undefined ? null : h.span.class(styles.meta).attr('data-question-kind', 'review').children('Visual review'),
                        titleOf(model, row.threadId) === '' ? null : h.span.class(styles.meta).children(titleOf(model, row.threadId)),
                        age === null
                          ? null
                          : h.span
                              .class(styles.age)
                              .attr('data-question-age', '')
                              .attr('data-tip', age.tip)
                              .children(h.span.class(srOnly).children(age.waiting ? 'waiting ' : row.answer === null ? '' : 'answered '), age.text),
                        // Open, an answered row says who answered once, on its line under the quote.
                        stated || (expanded && row.answer !== null)
                          ? null
                          : h.span.class(styles.status).attr('data-tone', state.tone).attr('data-question-state', '').children(state.text),
                      ],
                      sep,
                    ),
                  ),
              ),
            ),
          expanded
            ? h.div.class(styles.body).children(
                h.div.attr('data-question-text', '').children(...QuestionAnswer.rich(h, { text: row.text, label: 'Question preview' })),
                row.answer === null
                  ? row.detail === ''
                    ? null
                    : h.p.class(styles.detail).children(...InlineMarkdown(h, row.detail))
                  : h.p.class(styles.quote).attr('data-question-quote', '').children(answerWordsOf(row.answer)),
                ...answerPictures(h, { files: row.answer?.attachments, threadId: row.threadId ?? '' }),
                // One line under an answer: who answered, when, and the work it points at ("You answered · now · commit 373bd54b").
                !(row.answer === null && row.links.length === 0) &&
                  h.p
                    .class(row.answer === null ? styles.links : styles.answeredBy)
                    .attr('data-question-answered-by', row.answer === null ? undefined : '')
                    .attr('aria-label', row.links.length === 0 ? undefined : 'Linked work')
                    .children(
                      ...Meta.join(
                        [
                          ...(row.answer === null ? [] : answeredByOf(model, row.answer).map(piece => h.span.children(piece))),
                          ...row.links.map(link =>
                            row.link !== null && revisionLink(row) && link.kind === row.link.kind && link.value === row.link.value
                              ? h.button
                                  .attr('type', 'button')
                                  .attr('data-question-link', link.value)
                                  .class(styles.link)
                                  .on('click', () => QuestionsMessage.OpenedLink({ threadId: row.threadId ?? model.url.thread, revision: link.value }))
                                  .children(`${link.kind} ${row.link.label ?? link.value}`)
                              : h.span.class(styles.link).children(`${link.kind} ${link.value}${link.label === undefined ? '' : ` · ${link.label}`}`),
                          ),
                        ],
                        sep,
                      ),
                    ),
                row.mockup !== undefined && mockupView(row, row.mockup.progress, answerable),
                row.review !== undefined && reviewView(row, row.review.changes, answerable),
                answerable &&
                  row.review === undefined &&
                  row.mockup === undefined &&
                  QuestionAnswer.form(h, {
                    id: row.id,
                    threadId: row.threadId ?? '',
                    options: row.options.map(option => ({
                      label: option.label,
                      description: option.description,
                      recommended: option.recommended === true,
                      preview: null,
                    })),
                    multiSelect: row.multiSelect,
                    allowCustom: row.allowCustom,
                    draft,
                    proposal: row.proposal === null ? null : { messageId: row.proposal.messageId, text: QuestionAnswer.wordsOf(row.proposal) },
                    busy: false,
                    onChoice: label => QuestionsMessage.Choice({ id: row.id, label }),
                    onTyped: text => QuestionsMessage.Typed({ id: row.id, text }),
                    onFile: action => QuestionsMessage.Files({ id: row.id, threadId: row.threadId ?? '', action }),
                    onUseReply: messageId => QuestionsMessage.UseReply({ id: row.id, messageId }),
                    answer: QuestionsMessage.Answer({ id: row.id }),
                    skip: QuestionsMessage.Skip({ id: row.id }),
                  }),
              )
            : [],
        )
    }
    const body = () => {
      // The tally is the scrolling list's last line, under every body state: an empty or loading state scrolls too, so it
      // is drawn in the frame after its notice.
      if (!model.loaded) return h.div.class(styles.frame).children(h.p.class(styles.notice).children('Reading the questions…'), tally)
      const filtered = model.url.q !== '' || model.url.direction !== 'all' || projectOf(model) !== ''
      // "Nothing asked yet" only when the server counts nothing at all and no filter is set.
      if (rows.length === 0 && !filtered && counts.open + counts.answered + counts.history === 0)
        return h.div
          .class(styles.frame)
          .children(
            h.div
              .class(styles.empty)
              .attr('data-questions-empty', '')
              .children('Nothing asked yet. An agent asks with `questions.ask`, and its question waits for your answer here.'),
            tally,
          )
      if (shown.length === 0)
        return h.div.class(styles.frame).children(
          h.div
            .class(styles.empty)
            .attr('data-questions-empty', '')
            .children(
              filtered ? 'No question matches these filters.' : active.empty,
              filtered &&
                h.button
                  .attr('type', 'button')
                  .class(QuestionAnswer.actionClass)
                  .attr('data-questions-clear', '')
                  .on('click', () => QuestionsMessage.Cleared())
                  .children('Clear filters'),
            ),
          tally,
        )
      // Keyed by the tab's key: a new tab, direction or search starts at the top, a live change to the same tab keeps its place.
      return h.div
        .key(model.loadedKey)
        .class(styles.frame)
        .attr('data-questions-list', '')
        .onMount(NavigateListRows({ row: '[data-question-row]' }))
        .children(
          ...sections.map((section, index) => {
            const fresh = section.rows.filter(isNew)
            const earlier = section.rows.filter(row => !isNew(row))
            // The Open tab's first header also says what others answered while the viewer was away ("1 new · 1 answered").
            const answered = model.url.status === 'open' && index === 0 ? answeredSince : []
            const delta = [fresh.length === 0 ? '' : `${String(fresh.length)} new`, answered.length === 0 ? '' : `${String(answered.length)} answered`]
              .filter(each => each !== '')
              .join(' · ')
            return h.section
              .key(section.id)
              .attr('data-questions-group', section.id)
              .attr('aria-label', section.title)
              .children(
                // Every group, on every tab, says its state, its count and what is new once, in its own header
                // ("○ Needs you 3 · 1 new since Mon 12:44"); its count is every row under it, "Earlier" a subgroup inside.
                h.h3
                  .class(styles.group)
                  .attr('data-questions-group-head', section.id)
                  .children(
                    foldButton(
                      section.id,
                      ...glyphView(
                        model.url.status === 'answered' ? 'check' : 'ring',
                        model.url.status === 'answered' ? `${styles.groupMarkDone} ${iconMasks.check}` : styles.groupMark,
                      ),
                      section.title,
                      ...(section.count === null ? [] : [h.span.class(styles.groupCount).children(String(section.count))]),
                      ...(delta === ''
                        ? []
                        : [
                            h.span
                              .class(styles.groupNew)
                              .attr('data-questions-new', section.id)
                              .children(sep(), `${delta}${sinceOf([...fresh.map(row => row.threadId), ...answered.map(each => each.threadId)])}`),
                          ]),
                    ),
                  ),
                ...(model.folded.includes(section.id)
                  ? []
                  : [
                      h.ul
                        .attr('id', `questions-rows-${section.id}`)
                        .class(styles.list)
                        .children(
                          ...(fresh.length === 0 ? earlier : fresh).map(row => rowView(row, section.id)),
                          ...(fresh.length === 0 || earlier.length === 0 ? [] : [earlierView(section.id, earlier)]),
                        ),
                    ]),
              )
          }),
          ...(complete || !onTab || model.pageError !== '' || lastFolded
            ? []
            : [
                h.div
                  // The key holds the cursor too: a re-read with the same row count but another next page still reads on.
                  .key(`end:${String(loadedRowsOf(model).length)}:${model.pages.at(-1)?.board.next ?? ''}`)
                  .attr('data-questions-end', '')
                  .onMount(QuestionsReachEnd),
              ]),
          ...(model.pageError === ''
            ? []
            : [
                h.div.class(styles.empty).children(
                  h.p.attr('role', 'alert').attr('data-questions-page-error', '').class(`${styles.error} ${styles.errorArea}`).children(model.pageError),
                  h.button
                    .attr('type', 'button')
                    .class(QuestionAnswer.actionClass)
                    .attr('data-questions-retry', '')
                    .on('click', () => QuestionsMessage.ReachedEnd())
                    .children('Retry'),
                ),
              ]),
          tally,
        )
    }
    // The tally: its counts are the server's, not the rows on screen. It is drawn inside the scrolling list, last.
    const tally = h.p
      .class(styles.tally)
      .attr('data-questions-tally', '')
      .children(
        ...Meta.join(
          tallyOf(model.url.status, countOf).map(term =>
            term.group === model.url.status
              ? h.span.attr('data-questions-tally-term', term.group).children(term.text)
              : h.button
                  .attr('type', 'button')
                  .class(styles.tallyLink)
                  .attr('data-questions-tally-term', term.group)
                  .on('click', () => QuestionsMessage.Filtered({ status: term.group }))
                  .children(term.text),
          ),
          sep,
        ),
      )
    return h.section
      .attr('data-questions-panel', '')
      .attr('aria-label', 'Questions')
      .class(styles.panel)
      .children(
        h.div.class(styles.column).children(
          h.div.class(styles.header).children(
            h.h2.class(styles.title).children('Questions'),
            scopeTitle !== '' &&
              h.span
                .class(styles.scope)
                .attr('data-questions-scope', model.url.thread)
                .children(
                  h.span.class(styles.scopeName).children(scopeTitle),
                  h.button
                    .attr('type', 'button')
                    .class(styles.scopeClear)
                    .attr('data-questions-unscope', '')
                    .attr('aria-label', `Show every thread's questions, not only ${scopeTitle}`)
                    .attr('data-tip', 'Every thread')
                    .on('click', () => QuestionsMessage.Unscoped())
                    .children(h.span.class(`${styles.scopeClearIcon} ${iconMasks.close}`).attr('aria-hidden', 'true')),
                ),
            h.label.class(styles.searchBox).children(
              h.input
                .attr('type', 'search')
                .attr('aria-label', 'Search questions')
                .attr('placeholder', 'Search')
                .class(styles.search)
                .value(model.url.q)
                .on('input', ({ value }) => QuestionsMessage.Searched({ value })),
            ),
          ),
          h.div.class(styles.filters).children(
            h.div.class(styles.tabs).children(
              PanelParts.segmented(h, {
                label: 'Status',
                value: model.url.status,
                options: groups.map(group => ({ value: group.id, label: `${group.title} (${countOf(group.id)})` })),
                onPick: status => QuestionsMessage.Filtered({ status: groupOfPick(status) }),
                marker: 'data-questions-status',
              }),
            ),
            // Direction is one small dropdown (Everyone / Asked you / You asked / Visual reviews), the page's own select, never a native one.
            h.span
              .class(styles.direction)
              .attr('data-questions-direction', model.url.direction)
              .children(
                h.span.class(`${styles.directionIcon} ${iconMasks.users}`).attr('aria-hidden', 'true'),
                SelectField(h, {
                  key: 'direction',
                  props: {
                    id: 'questions-direction',
                    label: 'Direction',
                    value: model.url.direction,
                    options: [
                      { value: 'all', label: 'Everyone' },
                      { value: 'asked-me', label: 'Asked you' },
                      { value: 'me-asked', label: 'You asked' },
                      { value: 'reviews', label: 'Visual reviews' },
                    ],
                  },
                  onEmit: ({ value }) => QuestionsMessage.Directed({ direction: directionOf(value) }),
                }),
              ),
            // Across threads, one project's rows (owner, 29 December: "there should be a way to only show a project question"),
            // the thread list's project choice as the same small dropdown; a panel pinned to a thread has no use for it.
            model.url.thread === '' &&
              model.projects.length > 0 &&
              h.span
                .class(styles.direction)
                .attr('data-questions-project', model.url.project)
                .children(
                  h.span.class(`${styles.directionIcon} ${iconMasks.folder}`).attr('aria-hidden', 'true'),
                  SelectField(h, {
                    key: 'project',
                    props: {
                      id: 'questions-project',
                      label: 'Project',
                      value: model.url.project,
                      options: [{ value: '', label: 'Every project' }, ...projectOptions(model.projects, model.url.project)],
                    },
                    onEmit: ({ value }) => QuestionsMessage.Projected({ project: value }),
                  }),
                ),
          ),
          error === '' ? [] : h.p.attr('role', 'alert').attr('data-questions-error', '').class(`${styles.error} ${styles.errorArea}`).children(error),
          h.div.class(styles.bodyArea).children(body()),
        ),
        overlayView(),
      )
  },
})

/**
 * The panel on Effect UI: the read and the answer go through the page's own connection. Built per instance: a shared
 * build would hand a second panel the first one's params (`ReadOpening`), so "Open in Questions" beside an open
 * unscoped panel would open unscoped too.
 */
export const Questions = QuestionsNoDeps.pipe(
  Component.provide(
    [
      ReadOpening.layer,
      UploadAnswer.layer,
      AnswerQuestion.layer,
      UseReplyCommand.layer,
      ReadThreadsSeen.layer,
      SettleSearch.layer,
      ReadPage.layer,
      ReloadPages.layer,
    ],
    { local: true },
  ),
)

export default { component: Questions, events: IslandEvents } satisfies IslandModule
