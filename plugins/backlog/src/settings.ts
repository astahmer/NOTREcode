import { ModelId } from '@notrecode/models/contracts'
import { AccountChoice } from '@notrecode/runtime-contracts/account-choice'
import { settingKindKey } from '@notrecode/runtime-contracts/settings'
import { Schema } from 'effect'
import { TrackerSource } from '@notrecode/outside-sync/sources'
import { Column, type ColumnCategory, HistoryLayout } from './contracts.ts'
import { DispatchLane } from './executor-dispatch.ts'

export const defaultColumns: ReadonlyArray<Column> = [
  { id: 'inbox', name: 'Inbox', category: 'backlog' },
  { id: 'todo', name: 'Todo', category: 'todo' },
  { id: 'doing', name: 'Doing', category: 'doing' },
  { id: 'review', name: 'Review', category: 'review' },
  { id: 'done', name: 'Done', category: 'done' },
  { id: 'dropped', name: 'Dropped', category: 'dropped' },
]

/** The lifecycle moves items into these categories, so a board must have one column of each. */
const requiredCategories: ReadonlyArray<ColumnCategory> = ['todo', 'doing', 'review', 'done']

const columnsCoherent = (columns: ReadonlyArray<Column>): true | string => {
  const ids = new Set(columns.map(column => column.id))
  if (ids.size !== columns.length) return 'column ids must be unique'
  const missing = requiredCategories.filter(category => !columns.some(column => column.category === category))
  return missing.length === 0 ? true : `add a column for each of these categories: ${missing.join(', ')}`
}

/**
 * One route a generated title is asked of, as an agent's fallback routes are written: a model, and who pays for it (an
 * account id, or several in an order); without `account`, any usable account. The settings form draws the model and
 * account pickers for it.
 */
export const TitleRoute = Schema.Struct({
  model: ModelId.annotate({ [settingKindKey]: 'model' }),
  account: Schema.optionalKey(AccountChoice.annotate({ [settingKindKey]: 'account' })),
})
export type TitleRoute = typeof TitleRoute.Type

/** `plugins.builtin.backlog.config`. Every field has a default; nothing needs configuring before the first item. */
export const BacklogSettings = Schema.Struct({
  openThreadOnStart: Schema.optionalKey(Schema.Boolean).annotate({
    description: 'Open the new thread after Start agent on the web backlog board. Off by default. Palette tool results and terminal starts stay in place.',
  }),
  /** Board columns, left to right. Default inbox, todo, doing, review, done, dropped. */
  columns: Schema.optionalKey(
    Schema.Array(Column)
      .annotate({ description: 'Board columns, left to right. Default inbox, todo, doing, review, done, dropped.' })
      .check(Schema.makeFilter(columnsCoherent)),
  ),
  /** How long a claim lasts without renewal. Default 120. */
  leaseMinutes: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10_080 }))).annotate({
    description: 'How long a claim lasts without renewal. Default 120.',
  }),
  /** The review an item run gets when no other rule asks for one. Default `human`; `off` lets item runs complete without a review. */
  reviewMode: Schema.optionalKey(Schema.Literals(['off', 'human', 'agent', 'agent-then-human'])).annotate({
    description: 'The review an item run gets when no other rule asks for one. Default `human`; `off` lets item runs complete without a review.',
  }),
  /**
   * When accepting an item's review makes it done. `accepted` (default): the accept moves it. `integrated`: the accept
   * moves it only once the attempt's JJ workspace lands through the landing queue (or the landing `reviews.accept`
   * already queued); otherwise the item stays in review, flagged, with what to fix.
   */
  doneWhen: Schema.optionalKey(Schema.Literals(['accepted', 'integrated'])).annotate({
    description:
      "When accepting an item's review makes it done. `accepted` (default): the accept moves it. `integrated`: the accept moves it only once the attempt's JJ workspace lands through the landing queue (or the landing `reviews.accept` already queued); otherwise the item stays in review, flagged, with what to fix.",
  }),
  /** Prompt for a started item when the project has no WORKFLOW.md; `{{ref}}`, `{{title}}`, `{{body}}`, `{{tags}}`, `{{comments}}`. */
  promptTemplate: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(20_000))).annotate({
    description: 'Prompt for a started item when the project has no WORKFLOW.md; `{{ref}}`, `{{title}}`, `{{body}}`, `{{tags}}`, `{{comments}}`.',
  }),
  /** `b:<id>` in a thread message links the item to the thread; `moveToDoing` also moves a todo item to doing. Default both on. */
  refs: Schema.optionalKey(Schema.Struct({ link: Schema.optionalKey(Schema.Boolean), moveToDoing: Schema.optionalKey(Schema.Boolean) })).annotate({
    description: '`b:<id>` in a thread message links the item to the thread; `moveToDoing` also moves a todo item to doing. Default both on.',
  }),
  /** Issue trackers synced with the board (`backlog.sync`). */
  sources: Schema.optionalKey(
    Schema.Array(Schema.Struct({ ...TrackerSource.fields, id: Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{0,31}$/u)) })),
  ).annotate({ description: 'Issue trackers synced with the board (`backlog.sync`).' }),
  /** Reconcile (runs, claims and trackers) every N minutes. Off by default: polling a tracker spends API quota. */
  pollMinutes: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1440 }))).annotate({
    description: 'Reconcile (runs, claims and trackers) every N minutes. Off by default: polling a tracker spends API quota.',
  }),
  /** What happens to a parent once every child is closed and one is done: `review` (default, a person moves it to done), `done`, or `off`. */
  parentWhenChildrenDone: Schema.optionalKey(Schema.Literals(['review', 'done', 'off'])).annotate({
    description: 'What happens to a parent once every child is closed and one is done: `review` (default, a person moves it to done), `done`, or `off`.',
  }),
  slots: Schema.optionalKey(Schema.Record(Schema.String, Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)))).annotate({
    description:
      'Attempts that may run at once per machine, e.g. { local: 6, ci: 8 }; a machine not listed has no cap. The machine is backlog.start’s `host`, local by default.',
  }),
  historyLayout: Schema.optionalKey(HistoryLayout).annotate({
    description:
      'How an item’s page shows its earlier versions: `reader` (default) lists them on the left with the picked one on the right, `inline` opens each one under its row. The icon beside History switches one panel, and this browser keeps that choice.',
  }),
  /**
   * Ask a judge (`decide.ask`) whether an item the rules already call ready is specified enough to start: `decide` adds
   * an `advisor:` line to the attempt's prompt when the judge reads it as underspecified, `off` never asks. The item
   * stays startable whatever the verdict: no blocker, child, claim or lease is waived. Default `off`, because it spends
   * model tokens on every item revision inspected.
   */
  /**
   * Reviewed executor lanes (`backlog.dispatchOrder`): each one is a `plans.previewOrders` request, the digest and base
   * the owner approved, the project its attempts live in, and one exact execution binding per order. Off by default:
   * nothing is dispatched until a lane is configured. `tickMinutes` adds a timer that invokes the dispatch; without it a
   * person or a granted route calls the operation.
   */
  dispatch: Schema.optionalKey(Schema.Array(DispatchLane).check(Schema.isMaxLength(4))).annotate({
    description:
      'Reviewed executor lanes (`backlog.dispatchOrder`): each one is a `plans.previewOrders` request, the digest and base the owner approved, the project its attempts live in, and one exact execution binding per order. Off by default; `tickMinutes` adds a timer that invokes the dispatch.',
  }),
  triage: Schema.optionalKey(Schema.Literals(['off', 'rules', 'decide'])).annotate({
    description:
      'Triage a capture as soon as it lands (`backlog.capture`): `rules` flags suspected duplicates and moves a prioritised bug or task to todo, for free; `decide` also asks a judge (`decide.ask`) whether a kept item is actionable work. `off` (default) leaves captures in the inbox until `backlog.triage` runs, since `decide` spends model tokens on every capture.',
  }),
  titleRoutes: Schema.optionalKey(Schema.Array(TitleRoute).check(Schema.isMaxLength(8))).annotate({
    description:
      'Generated titles for captured items: the routes (a model, and the account that pays for it or any) a short title is asked of, the next one when a route fails. A capture with a description, or a first line over 60 characters, gets a title from them, and its first line moves to the top of the description. Off while empty: no model is picked for you.',
  }),
  readinessAdvice: Schema.optionalKey(Schema.Literals(['off', 'decide'])).annotate({
    description:
      'Ask a judge (`decide.ask`) whether an item the rules already call ready is specified enough to start: `decide` adds an `advisor:` line to the attempt’s prompt when the judge reads it as underspecified, `off` never asks. The item stays startable whatever the verdict: no blocker, child, claim or lease is waived. Default `off`, because it spends model tokens on every item revision inspected.',
  }),
})
export type BacklogSettings = typeof BacklogSettings.Type

export const defaultPrompt = [
  'Work on backlog item b:{{ref}}: {{title}}',
  '',
  '{{body}}',
  '',
  '{{comments}}',
  'When you are done, summarize what changed; the work goes to review before the item is done.',
].join('\n')
