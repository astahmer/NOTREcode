import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html, HtmlCommand } from '@effect/ui/html'
import { Button } from '@effect/ui-kit'
import {
  BudgetEntry,
  budgetsList,
  BudgetMetric,
  BudgetScope,
  BudgetStatus,
  budgetsStatus,
  BudgetWindow,
  budgetsRemove,
  budgetsResume,
  budgetsSet,
  HeldRun,
} from '../contracts.ts'
import { runsResume, runsRetry, runsWatch } from '@notrecode/runs/contracts'
import { Context, Effect, Layer, Schema, Stream } from 'effect'
import { askPerson } from '@notrecode/web-plugin/ask-person'
import { PageDialog } from '@notrecode/web-plugin/dialog'
import { BudgetForm, formMetrics, formScopes, formWindows, type FormDraft } from './budget-form.ts'
import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { classes, settingsPanel, truncate } from '@notrecode/web-plugin/design'
import { PanelParts, panelClasses, panelIcons } from '@notrecode/web-plugin/panel'
import { css } from '@notrecode/design/css'
import { describeError } from '@notrecode/web-plugin/errors'
import { KernelClient } from '@notrecode/web-plugin/client'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { amount } from '../amount.ts'
import { resumedNote, resumedRunNote } from './budget-notes.ts'
import { SpendChanges } from './spend-changes.ts'
import { TextKit } from '@notrecode/runtime-contracts/text'

/** The form's draft, and the field a `Drafted` message moves; the shell has no copy of it. */
const Draft = Schema.Struct({ id: Schema.String, scope: BudgetScope, metric: BudgetMetric, window: BudgetWindow, limit: Schema.String })
type Draft = typeof Draft.Type
const DraftField = Schema.Literals(['id', 'scope', 'metric', 'window', 'limit'])
type DraftField = typeof DraftField.Type

/**
 * Settings › Budgets, the budgets plugin's `SettingsSection` (listed while the plugin is on): every budget's spend in its
 * window, held runs, and the form that creates one, over `budgets.list`, `budgets.status`, `budgets.set`, `budgets.remove`
 * and `budgets.resume`. It reads and writes through the page's connection, and tells the header chip when a write moved
 * what it shows (`SpendChanges`, page-local).
 *
 * It replicates GitHub's Budgets and alerts page and Vercel's spend management (research/panels-b14-2026-12-06.md):
 * one row per budget named by what it counts and over what window, the id in mono under it, the spend as a bar with
 * "$5.20 of $5.00 this month" and the percent as a chip; "New budget" is the page's one primary and opens the form, which
 * asks for the limit in the metric's own unit (dollars, not micro-dollars) and names the budget itself unless told.
 */
export const BudgetsMessage = UiSchema.TaggedEnum({
  Loaded: { entries: Schema.Array(BudgetEntry), statuses: Schema.Array(BudgetStatus), note: Schema.optionalKey(Schema.String) },
  Failed: { message: Schema.String },
  Drafted: { field: DraftField, value: Schema.String },
  Saved: {},
  Removed: { id: Schema.String },
  ResumeAsked: { id: Schema.String, runId: Schema.NullOr(Schema.String), mode: Schema.NullOr(HeldRun.fields.mode) },
  ResumeCancelled: {},
  ResumeConfirmed: { id: Schema.String, runId: Schema.NullOr(Schema.String), mode: Schema.NullOr(HeldRun.fields.mode) },
  /** New budget: the form opens, and the caret goes to its first field. */
  AddAsked: {},
  /** The folded name field opens. */
  NameAsked: {},
  AddCancelled: {},
  FormFocused: {},
  Refresh: {},
})

/** What the island tells the page: the generic island events (a write tells the chip through `SpendChanges`). */
export const BudgetsEvents = IslandEvents

export class LoadBudget extends Command.Service<LoadBudget>()('budgets-island/LoadBudget', {
  args: {},
  success: BudgetsMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        Effect.all([client.invoke(budgetsList, {}), client.invoke(budgetsStatus, {})]).pipe(
          Effect.match({
            onSuccess: ([entries, statuses]) => BudgetsMessage.Loaded({ entries, statuses }),
            onFailure: error => BudgetsMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/** One write, then the same read the init does; a failure names its reason. */
const writeThenLoad = <A, E>(client: Context.Service.Shape<typeof KernelClient>, write: Effect.Effect<A, E>) =>
  write.pipe(
    Effect.tap(() => SpendChanges.announce),
    Effect.andThen(Effect.all([client.invoke(budgetsList, {}), client.invoke(budgetsStatus, {})])),
    Effect.match({
      onSuccess: ([entries, statuses]) => BudgetsMessage.Loaded({ entries, statuses }),
      onFailure: error => BudgetsMessage.Failed({ message: describeError(error) }),
    }),
  )

export class SaveBudget extends Command.Service<SaveBudget>()('budgets-island/SaveBudget', {
  args: { draft: Draft },
  success: BudgetsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ draft }: { readonly draft: Draft }) =>
        writeThenLoad(
          client,
          client.invoke(budgetsSet, {
            budget: { id: draftId(draft), scope: draft.scope, metric: draft.metric, window: draft.window, limit: storedLimit(draft) },
          }),
        )
    }),
  )
}

export class RemoveBudget extends Command.Service<RemoveBudget>()('budgets-island/RemoveBudget', {
  args: { id: Schema.String },
  success: BudgetsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ id }: { readonly id: string }) => writeThenLoad(client, client.invoke(budgetsRemove, { id, confirm: true }))
    }),
  )
}

/** One resume, then the same read the init does: what it did is the note the panel says inline, a failure names its reason. */
const resumeThenLoad = <A, E>(client: Context.Service.Shape<typeof KernelClient>, write: Effect.Effect<A, E>, note: (value: A) => string) =>
  write.pipe(
    Effect.tap(() => SpendChanges.announce),
    Effect.map(note),
    Effect.andThen(note =>
      Effect.all([client.invoke(budgetsList, {}), client.invoke(budgetsStatus, {})]).pipe(
        Effect.match({
          onSuccess: ([entries, statuses]) => BudgetsMessage.Loaded({ entries, statuses, note }),
          onFailure: error => BudgetsMessage.Failed({ message: describeError(error) }),
        }),
      ),
    ),
    Effect.catch(error => Effect.succeed(BudgetsMessage.Failed({ message: describeError(error) }))),
  )

/**
 * Resuming spends again, so a person is always asked first, in the page dialog: the question names what it continues and
 * the spend it is at; a yes is `ResumeConfirmed`, anything else leaves it held.
 */
export class AskResume extends Command.Service<AskResume>()('budgets/AskResume', {
  args: { id: Schema.String, runId: Schema.NullOr(Schema.String), mode: Schema.NullOr(HeldRun.fields.mode), question: Schema.String },
  success: BudgetsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const dialogs = yield* PageDialog

      return ({
        id,
        runId,
        mode,
        question,
      }: {
        readonly id: string
        readonly runId: string | null
        readonly mode: HeldRun['mode'] | null
        readonly question: string
      }) => {
        const [title = question, ...rest] = question.split('? ')
        return askPerson<typeof BudgetsMessage.Type>(dialogs, {
          plugin: 'budgets',
          title: `${title}?`,
          body: rest.join('? '),
          confirmLabel: 'Resume',
          tone: 'primary',
          yes: BudgetsMessage.ResumeConfirmed({ id, runId, mode }),
          no: BudgetsMessage.ResumeCancelled(),
          busy: message => BudgetsMessage.Failed({ message }),
        })
      }
    }),
  )
}

export class ResumeBudget extends Command.Service<ResumeBudget>()('budgets-island/ResumeBudget', {
  args: { id: Schema.String },
  success: BudgetsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ id }: { readonly id: string }) => resumeThenLoad(client, client.invoke(budgetsResume, { id }), resumedNote)
    }),
  )
}

/**
 * One held run continued on its own: a paused run resumes with `runs.resume`, a refused one retries the call that was
 * refused with `runs.retry` — the two commands `notre budgets status` names for it. The next call is checked against the
 * budget again, so this spends whatever it allows.
 */
export class ResumeHeldRun extends Command.Service<ResumeHeldRun>()('budgets-island/ResumeHeldRun', {
  args: { id: Schema.String, runId: Schema.String, mode: HeldRun.fields.mode },
  success: BudgetsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ id, runId, mode }: { readonly id: string; readonly runId: string; readonly mode: HeldRun['mode'] }) =>
        resumeThenLoad(client, mode === 'paused' ? client.invoke(runsResume, { runId }) : client.invoke(runsRetry, { runId }), () =>
          resumedRunNote({ budgetId: id, runId, mode }),
        )
    }),
  )
}

/** New budget's target: the caret goes to the form's first field, so typing sets the budget up. */
const BudgetLimitField = Html.ref('BudgetLimitField', 'input')

const draftInitial: Draft = { id: '', scope: 'installation', metric: 'costMicros', window: 'month', limit: '' }

/** What a budget counts, in words: the row's title and the form's choices. */
const metricWords = {
  costMicros: { title: 'Spend', field: 'Spend (USD)' },
  tokens: { title: 'Tokens', field: 'Tokens' },
  calls: { title: 'Model calls', field: 'Model calls' },
  wallMillis: { title: 'Run time', field: 'Run time (seconds)' },
  quotaPercent: { title: 'Quota used', field: 'Quota used (%)' },
  quotaShare: { title: 'Quota share', field: 'Quota share (%)' },
} satisfies Record<BudgetMetric, { readonly title: string; readonly field: string }>

/** Over what window, in words: `per month` in a title, `this month` beside a spend. */
const windowWords = {
  run: { title: 'per run', spend: 'this run' },
  day: { title: 'per day', spend: 'today' },
  week: { title: 'per week', spend: 'this week' },
  month: { title: 'per month', spend: 'this month' },
  rolling: { title: 'in a rolling window', spend: 'in the window' },
  total: { title: 'in total', spend: 'in total' },
} satisfies Record<BudgetWindow, { readonly title: string; readonly spend: string }>

/** The window as a choice on the segmented control: short, in the same register as the other two rows. */
const windowChoiceWords = {
  day: 'Each day',
  week: 'Each week',
  month: 'Each month',
  total: 'In total',
} as const satisfies Record<(typeof formWindows)[number], string>

/** Who a budget covers: everyone on the installation, or each project, thread… with its own limit, or the one it names. */
const scopeWords = {
  installation: { each: 'Installation', one: 'Installation' },
  project: { each: 'Each project', one: 'Project' },
  thread: { each: 'Each thread', one: 'Thread' },
  agent: { each: 'Each agent', one: 'Agent' },
  participant: { each: 'Each person', one: 'Person' },
  trigger: { each: 'Each trigger', one: 'Trigger' },
  run: { each: 'Each run', one: 'Run' },
} satisfies Record<BudgetScope, { readonly each: string; readonly one: string }>

/**
 * What the form offers: the budgets it can state in four fields. A quota budget needs an account and a start, a run-time
 * one a run window: those keep the CLI (`notre budgets set`), so the form never offers a choice it cannot save.
 */

/** `Spend per month`: a budget named by what it counts and over what window. */
const budgetTitle = (budget: { readonly metric: BudgetMetric; readonly window: BudgetWindow }) =>
  `${metricWords[budget.metric].title} ${windowWords[budget.window].title}`

/** `Installation`, `Each thread`, `Agent explorer`: who the limit is for. */
const coverage = (scope: BudgetScope, subject: string | null | undefined) =>
  subject === null || subject === undefined ? scopeWords[scope].each : `${scopeWords[scope].one} ${subject}`

/** The draft as the form's own three questions: the folded fields the form never changes stay out of its sentence. */
const formDraftOf = (draft: Draft): FormDraft => ({
  id: draft.id,
  scope: draft.scope,
  metric: draft.metric,
  window: draft.window,
  limit: draft.limit,
})

/** The id the form saves: the one typed, else `spend-month` from what it counts, so nobody invents a slug to start. */
const draftId = (draft: Draft) =>
  draft.id.trim() === ''
    ? `${draft.scope === 'installation' ? '' : `${draft.scope}-`}${draft.metric === 'costMicros' ? 'spend' : draft.metric}-${draft.window}`
    : draft.id.trim()

/** The limit as typed, in the metric's own unit, as the budget stores it: dollars become micro-dollars. */
const storedLimit = (draft: Draft) => {
  const typed = Number(draft.limit)
  return draft.metric === 'costMicros' ? Math.round(typed * 1_000_000) : draft.metric === 'wallMillis' ? Math.round(typed * 1000) : Math.round(typed)
}

const styles = {
  bar: css.class({ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 1.5, flexWrap: 'wrap', minWidth: 0 }),
  end: css.class({ marginLeft: 'auto' }),
  head: css.class({ display: 'flex', alignItems: 'flex-start', gap: 1.5, minWidth: 0 }),
  meter: css.class({ height: '6px', borderRadius: 'xs', backgroundColor: 'bg-muted', overflow: 'hidden' }),
  fill: css.class({
    height: '100%',
    backgroundColor: 'accent',
    '&[data-state="unknown"]': { backgroundColor: 'fg-subtle' },
    '&[data-state="alert"]': { backgroundColor: 'warning' },
    '&[data-state="exhausted"]': { backgroundColor: 'danger' },
  }),
  actions: css.class({ display: 'flex', gap: 1, flexWrap: 'wrap', alignItems: 'center' }),
  /** The runs one budget holds: one card each, so a phone scrolls them rather than reading a comma list. */
  held: css.class({ display: 'grid', gap: 1, margin: 0, padding: 0, listStyle: 'none' }),
  heldCard: css.class({
    display: 'grid',
    gridTemplateColumns: 'minmax(0, 1fr) auto',
    alignItems: 'center',
    columnGap: 2,
    rowGap: 0.75,
    paddingBlock: 0.75,
    paddingInline: 1.25,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg',
    phone: { gridTemplateColumns: 'minmax(0, 1fr)', paddingInline: 1 },
  }),
  heldText: css.class({ display: 'flex', flexDirection: 'column', gap: 0.25, minWidth: 0 }),
  /** The confirm a resume asks for: what it costs, then the two answers. */
  heldItem: css.class({ display: 'flex', flexDirection: 'column', gap: 1 }),
  /** The New budget card: three question rows, the amount, the sentence, then one footer with Cancel and Add budget. */
  form: css.class({ display: 'flex', flexDirection: 'column', gap: 1.25 }),
  choiceRow: css.class({ display: 'flex', alignItems: 'center', gap: 2, flexWrap: 'wrap', phone: { gap: 1 } }),
  choiceLabel: css.class({ flex: 'none', width: '4.5rem', fontSize: 'sm', fontWeight: 'medium', color: 'fg', phone: { width: '100%' } }),
  amountRow: css.class({ display: 'flex', alignItems: 'flex-start', gap: 1.5, flexWrap: 'wrap', phone: { alignItems: 'stretch' } }),
  saveSlot: css.class({ display: 'flex', alignSelf: 'flex-end', phone: { alignSelf: 'stretch' } }),
  /** A primary that waits for the sentence: it keeps its shape and reads as unavailable, never as a smaller button. */
  saveWaiting: css.class({ '&[data-disabled]': { backgroundColor: 'bg-muted', color: 'fg-muted' } }),
  /** The $ sits in the box, so the typed amount reads as money and nobody is asked for micro-dollars. */
  amountBox: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 0.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg-raised',
    paddingInline: 1,
    width: '10rem',
    _focusWithin: { borderColor: 'accent' },
    phone: { width: '100%' },
  }),
  unit: css.class({ flex: 'none', color: 'fg-muted', fontSize: 'md' }),
  /** The amount and its sign are one field: the box draws the border and the focus ring, the input none. */
  amountInput: css.class({
    flex: 1,
    minWidth: 0,
    borderWidth: 0,
    paddingInline: 0,
    backgroundColor: 'transparent',
    _focusVisible: { outlineWidth: '0' },
  }),
  problem: css.class({ color: 'danger-ink', fontSize: 'sm' }),
  sentence: css.class({ margin: 0, fontSize: 'sm', color: 'fg' }),
  note: css.class({ margin: 0, fontSize: 'sm', color: 'fg-muted' }),
  nameToggle: css.class({
    alignSelf: 'flex-start',
    border: 0,
    padding: 0,
    backgroundColor: 'transparent',
    color: 'accent-ink',
    font: 'inherit',
    fontSize: 'sm',
    cursor: 'pointer',
    _hover: { textDecoration: 'underline' },
    phone: { minHeight: '44px' },
  }),
  formFoot: css.class({ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 1, flexWrap: 'wrap' }),
  field: css.class({ display: 'flex', flexDirection: 'column', gap: 0.5, minWidth: 0, fontSize: 'sm', color: 'fg-muted' }),
  input: css.class(
    {
      boxSizing: 'border-box',
      minHeight: '32px',
      paddingBlock: 0.5,
      paddingInline: 1,
      borderWidth: '1px',
      borderStyle: 'solid',
      borderColor: 'border',
      borderRadius: 'md',
      backgroundColor: 'bg-raised',
      color: 'fg',
      font: 'inherit',
      fontSize: 'md',
      _focus: { borderColor: 'border-strong' },
      phone: { minHeight: '44px' },
    },
    { width: '100%' },
  ),
  heading: css.class({ margin: 0, fontSize: 'md', fontWeight: 'semibold' }),
  tap: css.class({ flex: 'none', phone: { minWidth: '44px', minHeight: '44px' } }),
}

const BudgetsModel = Schema.Struct({
  entries: Schema.Array(BudgetEntry),
  statuses: Schema.Array(BudgetStatus),
  draft: Draft,
  /** Whether the New budget form is open: closed until New budget is pressed, closed again by a save that landed. */
  adding: Schema.Boolean,
  /** The first read has not answered: nothing claims there is no budget yet. */
  loading: Schema.Boolean,
  busy: Schema.Boolean,
  error: Schema.String,
  /** What the last resume did, said inline; '' until one runs. */
  note: Schema.String,
  /** Whether the folded name field is open: off, because the form names a budget for whoever never does. */
  formName: Schema.Boolean,
})
type BudgetsModel = typeof BudgetsModel.Type

const BudgetsDef = Html.component({
  name: 'Budgets',
  model: BudgetsModel,
  message: BudgetsMessage,
  events: BudgetsEvents,
})

/** The id of the control that asks for a resume, and of the confirm it opens: one run, or everything a budget holds. */
const resumeId = (statusId: string, runId: string | null) => (runId === null ? `resume-${statusId}` : `resume-run-${runId}`)

/** What a resume would do, in the person's words: the budget, the spend it is at, and that the next call is checked again. */
const resumeAsk = (status: BudgetStatus, runId: string | null) =>
  `${runId === null ? `Resume ${TextKit.plural({ count: status.held.length, one: 'held run' })}` : `Resume run ${runId}`}? ${budgetTitle(status)} (${status.id}) is ${status.state}: ${amount(status.metric, status.spent)} of ${amount(status.metric, status.limit)} ${windowWords[status.window].spend}. ${runId === null ? 'Their' : 'Its'} next call is checked again.`

/** One run a budget holds: what paused or refused it, and the two-resume question that continues it. */
const heldRun = BudgetsDef.fragment((h, model: BudgetsModel, status: BudgetStatus, run: HeldRun) => {
  return h.li
    .key(`${status.id}:${run.runId}`)
    .attr('data-run', run.runId)
    .attr('data-mode', run.mode)
    .class(styles.heldItem)
    .children(
      h.div.class(styles.heldCard).children(
        h.div.class(styles.heldText).children(
          h.span.class(classes(panelClasses.mono, truncate)).children(`${run.runId} · ${run.mode}`),
          // The engine's reason is a whole sentence: one line in the card, all of it on hover and to a reader.
          h.span.class(classes(panelClasses.rowMeta, truncate)).attr('data-tip', run.reason).attr('data-tip-when', 'cut').children(run.reason),
        ),
        Button(h, {
          props: { type: 'button', disabled: model.busy },
          onPress: BudgetsMessage.ResumeAsked({ id: status.id, runId: run.runId, mode: run.mode }),
        })
          .attr('id', resumeId(status.id, run.runId))
          .attr('aria-label', `Resume run ${run.runId}, held by ${status.id}`)
          .class(buttonClasses.secondarySm)
          .children(run.mode === 'paused' ? 'Resume' : 'Retry'),
      ),
    )
})

const percentTone = { ok: panelClasses.chip, unknown: panelClasses.chip, alert: panelClasses.chipWarning, exhausted: panelClasses.chipDanger } satisfies Record<
  BudgetStatus['state'],
  string
>

/** `$5.20 of $5.00 this month · forecast $6.10 · 1 run held`: GitHub's spend line, in the budget's own unit. */
const spendLine = (status: BudgetStatus) =>
  [
    `${amount(status.metric, status.spent)} of ${amount(status.metric, status.limit)} ${windowWords[status.window].spend}`,
    status.forecast === null ? '' : `forecast ${amount(status.metric, status.forecast)}`,
    status.held.length === 0 ? '' : `${TextKit.plural({ count: status.held.length, one: 'run' })} held`,
  ]
    .filter(each => each !== '')
    .join(' · ')

/** Remove, for a budget this page stored: one quiet button at the row's end, never on a budget the config file holds. */
const removeButton = BudgetsDef.fragment(
  (h, model: BudgetsModel, id: string, entry: BudgetEntry | undefined) =>
    entry?.source === 'stored' &&
    Button(h, { props: { type: 'button', disabled: model.busy }, onPress: BudgetsMessage.Removed({ id }) })
      .attr('id', `remove-${id}`)
      .attr('aria-label', `Remove budget ${id}`)
      .class(classes(buttonClasses.ghostSm, styles.tap))
      .children('Remove'),
)

/** One budget, GitHub's row: what it counts over what window and for whom, its id, the spend bar, the line under it. */
const statusRow = BudgetsDef.fragment((h, model: BudgetsModel, status: BudgetStatus, entry: BudgetEntry | undefined) => {
  return h.li
    .key(`${status.id}:${status.subject ?? '*'}`)
    .class(classes(panelClasses.row, panelClasses.rowStack))
    .attr('data-budget', status.id)
    .attr('data-state', status.state)
    .children(
      h.div
        .class(styles.head)
        .children(
          h.div
            .class(panelClasses.rowMain)
            .children(
              h.span.attr('data-budget-title', '').class(panelClasses.rowTitle).children(budgetTitle(status)),
              h.span.class(panelClasses.rowMeta).children(`${coverage(status.scope, status.subject)} · `, h.span.class(panelClasses.mono).children(status.id)),
            ),
          h.span.attr('data-budget-percent', String(status.percent)).class(percentTone[status.state]).children(`${status.percent}%`),
          removeButton(h, model, status.id, entry),
        ),
      h.div
        .class(styles.meter)
        .attr('role', 'meter')
        .attr('aria-label', `${budgetTitle(status)} ${status.percent}% spent`)
        .children(
          h.div
            .class(styles.fill)
            .attr('data-state', status.state)
            .style({ width: `${Math.min(100, status.percent)}%` })
            .children(),
        ),
      h.span.attr('data-budget-spend', '').class(panelClasses.rowMeta).children(spendLine(status)),
      ...(status.held.length === 0
        ? []
        : [
            // One held run resumes from its own card; two or more get one press for all of them too.
            status.held.length === 1
              ? null
              : h.div.class(styles.actions).children(
                  Button(h, {
                    props: { type: 'button', disabled: model.busy },
                    onPress: BudgetsMessage.ResumeAsked({ id: status.id, runId: null, mode: null }),
                  })
                    .attr('id', resumeId(status.id, null))
                    .attr('aria-label', `Resume all ${status.held.length} runs ${status.id} holds`)
                    .class(classes(buttonClasses.secondarySm, styles.tap))
                    .children(`Resume ${status.held.length} held runs`),
                ),
            h.ul
              .attr('id', `held-${status.id}`)
              .class(styles.held)
              .children(...status.held.map(run => heldRun(h, model, status, run))),
          ]),
    )
})

/** A budget nothing has spent against yet in its window: the same row, an empty bar, its limit. */
const unspentRow = BudgetsDef.fragment((h, model: BudgetsModel, entry: BudgetEntry) =>
  h.li
    .key(`${entry.budget.id}:unspent`)
    .class(classes(panelClasses.row, panelClasses.rowStack))
    .attr('data-budget', entry.budget.id)
    .attr('data-state', 'unspent')
    .children(
      h.div
        .class(styles.head)
        .children(
          h.div
            .class(panelClasses.rowMain)
            .children(
              h.span.attr('data-budget-title', '').class(panelClasses.rowTitle).children(budgetTitle(entry.budget)),
              h.span
                .class(panelClasses.rowMeta)
                .children(`${coverage(entry.budget.scope, entry.budget.subject)} · `, h.span.class(panelClasses.mono).children(entry.budget.id)),
            ),
          h.span.class(panelClasses.chip).children('0%'),
          removeButton(h, model, entry.budget.id, entry),
        ),
      h.div
        .class(styles.meter)
        .attr('role', 'meter')
        .attr('aria-label', `${budgetTitle(entry.budget)} nothing spent`)
        .children(),
      h.span
        .attr('data-budget-spend', '')
        .class(panelClasses.rowMeta)
        .children(`Nothing spent ${windowWords[entry.budget.window].spend} · limit ${amount(entry.budget.metric, entry.budget.limit)}`),
    ),
)

/** `3 budgets · 1 exhausted · 1 near its limit`: what the list holds, worst last so the count leads. */
const listSummary = (model: BudgetsModel) => {
  const exhausted = model.statuses.filter(status => status.state === 'exhausted').length
  const alert = model.statuses.filter(status => status.state === 'alert').length
  return [
    TextKit.plural({ count: Math.max(model.entries.length, model.statuses.length), one: 'budget' }),
    exhausted === 0 ? '' : `${exhausted} exhausted`,
    alert === 0 ? '' : `${alert} near ${alert === 1 ? 'its' : 'their'} limit`,
  ]
    .filter(each => each !== '')
    .join(' · ')
}

/**
 * New budget: three questions, the amount with its unit, and the sentence the answers make (r85 forms round, owner:
 * "HORRIBLE": four labelled selects, red borders before anything was typed, a validation sentence floating above).
 * The sentence is the form: Save is off until it is true, a wrong amount is one line under it, and the name is a
 * folded option for the few budgets a person needs to tell apart.
 */
const budgetForm = BudgetsDef.fragment((h, model: BudgetsModel) => {
  const segment = (options: {
    readonly id: string
    readonly label: string
    readonly field: DraftField
    readonly value: string
    readonly values: ReadonlyArray<{ readonly value: string; readonly label: string }>
  }) =>
    h.div.class(styles.choiceRow).children(
      h.span.class(styles.choiceLabel).children(options.label),
      h.div.attr('id', options.id).children(
        PanelParts.segmented(h, {
          label: options.label,
          value: options.value,
          options: options.values,
          marker: `data-choice-${options.field}`,
          choice: true,
          onPick: value => BudgetsMessage.Drafted({ field: options.field, value }),
        }),
      ),
    )
  const formDraft = formDraftOf(model.draft)
  const problem = BudgetForm.problemOf(formDraft)
  const thresholds = BudgetForm.thresholdsOf(formDraft)
  return h.div
    .attr('id', 'budget-form-card')
    .class(panelClasses.card)
    .children(
      h.h3.class(styles.heading).children('New budget'),
      h.div
        .attr('id', 'budget-form')
        .class(styles.form)
        .children(
          segment({
            id: 'budget-metric',
            label: 'Limit',
            field: 'metric',
            value: model.draft.metric,
            values: formMetrics.map(value => ({ value, label: metricWords[value].title })),
          }),
          segment({
            id: 'budget-window',
            label: 'Over',
            field: 'window',
            value: model.draft.window,
            values: formWindows.map(value => ({ value, label: windowChoiceWords[value] })),
          }),
          segment({
            id: 'budget-scope',
            label: 'For',
            field: 'scope',
            value: model.draft.scope,
            values: formScopes.map(value => ({ value, label: scopeWords[value].each })),
          }),
          h.div.class(styles.amountRow).children(
            h.label
              .class(styles.field)
              .attr('for', 'budget-limit')
              .children(
                'How much',
                h.div.class(styles.amountBox).children(
                  // The dollars sign lives in the field; tokens and calls are named by the sentence below it.
                  model.draft.metric === 'costMicros' ? h.span.attr('id', 'budget-unit').class(styles.unit).children('$') : [],
                  h.input
                    .attr('id', 'budget-limit')
                    .class(classes(styles.input, styles.amountInput))
                    .attr('type', 'text')
                    .attr('inputmode', model.draft.metric === 'costMicros' ? 'decimal' : 'numeric')
                    .attr('autocomplete', 'off')
                    .attr('aria-invalid', String(problem !== null))
                    .attr('aria-describedby', problem === null ? '' : 'budget-problem')
                    .attr('placeholder', model.draft.metric === 'costMicros' ? '25.00' : '100000')
                    .value(model.draft.limit)
                    .ref(BudgetLimitField)
                    .on('input', ({ value }) => BudgetsMessage.Drafted({ field: 'limit', value })),
                ),
                problem === null
                  ? []
                  : h.span
                      .attr('id', 'budget-problem')
                      .attr('data-budget-problem', 'true')
                      .attr('data-budget-problem-field', problem.field)
                      .attr('data-problem', 'true')
                      .attr('role', 'alert')
                      .class(styles.problem)
                      .children(problem.text),
              ),
          ),
        ),
      // The sentence: what the answers build, and why the form needs no helper text.
      h.p.attr('id', 'budget-sentence').attr('data-budget-sentence', '').class(styles.sentence).children(BudgetForm.sentenceOf(formDraft)),
      thresholds === '' ? [] : h.p.attr('id', 'budget-thresholds').attr('data-budget-thresholds', '').class(styles.note).children(thresholds),
      model.formName
        ? h.label
            .class(styles.field)
            .attr('for', 'budget-name')
            .children(
              'Name',
              h.input
                .attr('id', 'budget-name')
                .class(styles.input)
                .attr('type', 'text')
                .attr('autocomplete', 'off')
                .attr('placeholder', draftId({ ...model.draft, id: '' }))
                .value(model.draft.id)
                .on('input', ({ value }) => BudgetsMessage.Drafted({ field: 'id', value })),
            )
        : h.button
            .attr('type', 'button')
            .attr('id', 'budget-name-toggle')
            .attr('data-budget-name-toggle', '')
            .class(styles.nameToggle)
            .on('click', () => BudgetsMessage.NameAsked())
            .children(model.draft.id === '' ? 'Name this budget…' : `Named “${model.draft.id}”`),
      // One footer, like the references: the primary names what it makes, Cancel beside it, and both wait together
      // (council round 1: a Pin split off beside the amount left the form without an endpoint).
      h.div.class(styles.formFoot).children(
        Button(h, { props: { type: 'button' }, onPress: BudgetsMessage.AddCancelled() })
          .attr('id', 'budget-cancel')
          .class(classes(buttonClasses.ghostSm, styles.tap))
          .children('Cancel'),
        Button(h, { props: { type: 'button', disabled: model.busy || !BudgetForm.savable(formDraft) }, onPress: BudgetsMessage.Saved() })
          .attr('id', 'budget-save')
          .class(classes(buttonClasses.primarySm, styles.tap, styles.saveWaiting))
          .children('Add budget'),
      ),
    )
})

export const BudgetsNoDeps = BudgetsDef.make({
  init: $ =>
    $.set({ entries: [], statuses: [], draft: draftInitial, adding: false, formName: false, loading: true, busy: false, error: '', note: '' }).run(
      LoadBudget.make(),
    ),
  update: {
    Refresh: $ => $.run(LoadBudget.make()),
    // A save that landed closes the form; a resume or a refresh leaves it as the person left it.
    Loaded: ($, { entries, statuses, note }) =>
      $.evolve({
        entries,
        statuses,
        loading: false,
        busy: false,
        error: '',
        note: note ?? '',
        adding: $.model.busy && $.model.adding ? false : $.model.adding,
      }),
    Failed: ($, { message }) => $.evolve({ loading: false, busy: false, error: message }),
    Drafted: ($, { field, value }) => $.evolve({ draft: draft => Schema.decodeUnknownSync(Draft)({ ...draft, [field]: value }) }),
    // Save is off until the sentence is true, so a press that changes nothing is the only wrong path left.
    Saved: $ =>
      $.model.busy || !BudgetForm.savable(formDraftOf($.model.draft)) ? $ : $.evolve({ busy: true, error: '' }).run(SaveBudget.make({ draft: $.model.draft })),
    Removed: ($, { id }) => ($.model.busy ? $ : $.evolve({ busy: true }).run(RemoveBudget.make({ id }))),
    ResumeAsked: ($, { id, runId, mode }) => {
      const status = $.model.statuses.find(each => each.id === id)
      return $.model.busy || status === undefined ? $ : $.run(AskResume.make({ id, runId, mode, question: resumeAsk(status, runId) }))
    },
    ResumeCancelled: $ => $,
    // A resume spends against a budget that is probably still exhausted: the confirm said so, and this is the press it asked for.
    ResumeConfirmed: ($, { id, runId, mode }) =>
      $.model.busy
        ? $
        : (runId === null || mode === null ? $.run(ResumeBudget.make({ id })) : $.run(ResumeHeldRun.make({ id, runId, mode }))).evolve({
            busy: true,
            note: '',
          }),
    AddAsked: $ => $.evolve({ adding: true, formName: false, error: '' }).run(HtmlCommand.focus(BudgetLimitField, () => BudgetsMessage.FormFocused())),
    NameAsked: $ => $.evolve({ formName: true }),
    AddCancelled: $ => $.evolve({ adding: false, formName: false, draft: draftInitial, error: '' }),
    FormFocused: $ => $,
  },
  subscriptions: () => [
    // Spend lands with each model step a run commits; that, and every state a run reaches (a pause), is the signal
    // to read the statuses again.
    Subscription.make(
      'budgetRefresh',
      Stream.unwrap(KernelClient.use(client => Effect.succeed(client.stream(runsWatch, { fromNow: true })))).pipe(
        Stream.filter(
          watched =>
            watched.event._tag === 'Lifecycle' ||
            (watched.event._tag === 'Activity' && watched.event.status === 'committed' && watched.event.name.endsWith(':model')),
        ),
        Stream.map(() => BudgetsMessage.Refresh()),
        Stream.catch(() => Stream.empty),
      ),
    ),
  ],
  view: (h, model) => {
    const byId = new Map(model.entries.map(entry => [entry.budget.id, entry] as const))
    const shown = new Set(model.statuses.map(status => status.id))
    const unspent = model.entries.filter(entry => !shown.has(entry.budget.id))
    const nothing = model.entries.length === 0 && model.statuses.length === 0
    return h.section
      .attr('id', 'budgets')
      .class(settingsPanel)
      .children(
        // The page's one primary, GitHub's "New budget" at the end of the bar over the list.
        h.div.class(styles.bar).children(
          h.p
            .attr('id', 'budgets-summary')
            .class(panelClasses.note)
            .children(nothing ? '' : listSummary(model)),
          !(model.adding || model.loading || (nothing && model.error === '')) &&
            Button(h, { props: { type: 'button' }, onPress: BudgetsMessage.AddAsked() })
              .attr('id', 'budgets-add')
              .class(classes(buttonClasses.primarySm, styles.tap, styles.end))
              .children('New budget'),
        ),
        model.adding && budgetForm(h, model),
        model.error === '' ? h.p.attr('id', 'budgets-error') : PanelParts.error(h, { id: 'budgets-error', message: model.error }),
        model.loading
          ? PanelParts.loading(h, { label: 'Reading the budgets', rows: 2, marker: 'data-budgets-loading' })
          : nothing
            ? model.adding || model.error !== ''
              ? null
              : PanelParts.empty(h, {
                  icon: panelIcons.box,
                  title: 'No budgets',
                  action: { label: 'New budget', onPress: BudgetsMessage.AddAsked() },
                  marker: 'data-budgets-empty',
                })
            : h.ul
                .attr('id', 'budgets-list')
                .class(panelClasses.list)
                .children(
                  ...model.statuses.map(status => statusRow(h, model, status, byId.get(status.id))),
                  ...unspent.map(entry => unspentRow(h, model, entry)),
                ),
        // What the last resume did, where the row that asked for it is: a resumed run leaves the held list, and this says why.
        model.note === '' ? [] : h.p.attr('id', 'budgets-note').attr('role', 'status').class(panelClasses.notice).children(model.note),
      )
  },
})

/** Budgets on Effect UI: its Commands read and write through the page's connection, provided by the island at mount. */
export const Budgets = BudgetsNoDeps.pipe(
  Component.provide([
    LoadBudget.layer,
    SaveBudget.layer,
    RemoveBudget.layer,
    ResumeBudget.layer,
    ResumeHeldRun.layer,
    AskResume.layer.pipe(Layer.provide(PageDialog.layer)),
  ]),
)

export default { component: Budgets, events: BudgetsEvents } satisfies IslandModule
