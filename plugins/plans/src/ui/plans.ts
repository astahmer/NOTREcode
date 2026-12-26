import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Button } from '@effect/ui-kit'
import { css } from '@notrecode/design/css'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { RunState } from '@notrecode/runs/contracts'
import { threadsList } from '@notrecode/threads/contracts'
import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { KernelClient } from '@notrecode/web-plugin/client'
import { changeEvents } from '@notrecode/web-plugin/change-signals'
import { classes, inlineError, phoneTargets } from '@notrecode/web-plugin/design'
import { describeError } from '@notrecode/web-plugin/errors'
import { watchOf } from '@notrecode/web-plugin/followed-watch'
import { LiveRead } from '@notrecode/web-plugin/live-read'
import { panelClasses, panelIcons, PanelParts } from '@notrecode/web-plugin/panel'
import { SelectField } from '@notrecode/web-plugin/select-field'
import { Clock, Effect, Match, Predicate, Schema } from 'effect'
import {
  type ApprovalReason,
  type Condition,
  PlanDefinition,
  PlanDetail,
  planExtendEvent,
  type PlanStepState,
  type PlanStepView,
  PlanSummary,
  plansApprove,
  plansCancel,
  plansExtend,
  plansFromTodos,
  plansGet,
  plansList,
  plansPause,
  plansReject,
  plansResume,
  plansStart,
  plansWatch,
} from '../contracts.ts'

/**
 * The Plans panel: every plan this installation runs, newest first, and the open one as its ordered steps. It copies
 * the run view of GitHub Actions (one line per step, a status glyph first, the step in flight marked, its rounds at the
 * end) and the review of a deployment there (the step that waits for a person carries Approve and Reject, a rejection
 * takes a comment).
 *
 * A step parked on its round cap, a stall or a rejected gate offers Give more rounds (`plans.extend`, a justification
 * required, as on the CLI); the plan itself can be paused, resumed or cancelled, a cancel asking once more. An empty
 * panel starts a plan from a thread's todo list (`plans.fromTodos`, then `plans.start`), showing the steps first. The
 * open plan follows `plans.watch`: it is read again as its run moves, and a read that fails leaves the last one on screen.
 */

const listLimit = 50
const threadWindow = 20
/** The rounds Give more rounds offers, within the 1–32 `plans.extend` takes. */
const roundChoices = [1, 3, 5, 10, 20, 32] as const

const ThreadChoice = Schema.Struct({ id: Schema.String, title: Schema.String })

/** What a plan action does; one command runs each through its own operation. */
const PlanAction = Schema.Literals(['approve', 'reject', 'extend', 'pause', 'resume', 'cancel'])
type PlanAction = typeof PlanAction.Type

/** The inline form open under the plan: a rejection's comment, more rounds' justification, or the cancel's second ask. */
const PlanForm = Schema.Literals(['none', 'reject', 'extend', 'cancel'])

export const PlansMessage = UiSchema.TaggedEnum({
  Loaded: { rows: Schema.Array(PlanSummary) },
  Failed: { message: Schema.String },
  ClickedOpen: { id: Schema.String },
  Opened: { detail: PlanDetail },
  /** The open plan could not be read: what it showed stays, and the next change or a press on its row reads it again. */
  ReadFailed: { message: Schema.String },
  Closed: {},
  Ticked: { now: Schema.Number },
  ChoseForm: { form: PlanForm },
  TypedText: { value: Schema.String },
  PickedRounds: { value: Schema.String },
  ClickedAct: { action: PlanAction },
  Acted: { summary: PlanSummary },
  ActRefused: { message: Schema.String },
  ClickedNew: {},
  ThreadsLoaded: { threads: Schema.Array(ThreadChoice) },
  PickedThread: { id: Schema.String },
  Drafted: { draft: PlanDefinition },
  DraftRefused: { message: Schema.String },
  ClickedStart: {},
  Started: { summary: PlanSummary },
  Cancelled: {},
})
export type PlansMessage = typeof PlansMessage.Type

const answer =
  <A>(onSuccess: (value: A) => PlansMessage, onFailure: (message: string) => PlansMessage) =>
  <E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.match(effect, { onSuccess, onFailure: error => onFailure(describeError(error)) })

export class LoadPlans extends Command.Service<LoadPlans>()('plans-island/LoadPlans', { args: {}, success: PlansMessage, mode: 'switch' }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        client.invoke(plansList, { limit: listLimit }).pipe(
          answer(
            rows => PlansMessage.Loaded({ rows }),
            message => PlansMessage.Failed({ message }),
          ),
        )
    }),
  )
}

/** Each event of the run behind the thread's plan, or the connection is back after a drop. */
const planChanges = (threadId: string) => changeEvents({ watch: [watchOf(plansWatch, { input: { threadId }, retried: true })] })

/** The open plan, read again as its run moves. */
const planRead = (options: { readonly id: string; readonly threadId: string }) =>
  LiveRead.follow({
    changes: planChanges(options.threadId),
    read: KernelClient.use(client => client.invoke(plansGet, { id: options.id })).pipe(
      Effect.map(read =>
        read.plan === null ? PlansMessage.ReadFailed({ message: `no plan ${options.id} any more` }) : PlansMessage.Opened({ detail: read.plan }),
      ),
    ),
    failed: error => PlansMessage.ReadFailed({ message: describeError(error) }),
  })

/** The list's row of a plan that was read in full, so its state never lags behind the steps below it. */
const rowOf = (detail: PlanDetail): PlanSummary => ({
  ...detail.plan,
  state: detail.run.state,
  currentStep: detail.steps.find(step => step.state === 'running' || step.state === 'waiting')?.key ?? null,
  steps: detail.steps.length,
})

/** One plan action through its operation; the answer is the plan's new summary, and the panel reads the plan again. */
export class ActOnPlan extends Command.Service<ActOnPlan>()('plans-island/ActOnPlan', {
  args: { id: Schema.String, action: PlanAction, key: Schema.String, text: Schema.String, rounds: Schema.Number },
  success: PlansMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return (args: { readonly id: string; readonly action: PlanAction; readonly key: string; readonly text: string; readonly rounds: number }) => {
        const key = args.key === '' ? {} : { key: args.key }
        const reason = args.text === '' ? {} : { reason: args.text }
        const call = () => {
          switch (args.action) {
            case 'approve':
              return client.invoke(plansApprove, { id: args.id, ...key })
            case 'reject':
              return client.invoke(plansReject, { id: args.id, ...key, ...reason })
            case 'extend':
              return client.invoke(plansExtend, { id: args.id, rounds: args.rounds, justification: args.text })
            case 'pause':
              return client.invoke(plansPause, { id: args.id })
            case 'resume':
              return client.invoke(plansResume, { id: args.id })
            case 'cancel':
              return client.invoke(plansCancel, { id: args.id, ...reason })
          }
        }
        return call().pipe(
          answer(
            summary => PlansMessage.Acted({ summary }),
            message => PlansMessage.ActRefused({ message }),
          ),
        )
      }
    }),
  )
}

export class LoadThreads extends Command.Service<LoadThreads>()('plans-island/LoadThreads', { args: {}, success: PlansMessage, mode: 'switch' }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        client.invoke(threadsList, { limit: threadWindow }).pipe(
          answer(
            page => PlansMessage.ThreadsLoaded({ threads: page.threads.map(thread => ({ id: thread.id, title: thread.title })) }),
            message => PlansMessage.DraftRefused({ message: `Could not read the threads: ${message}` }),
          ),
        )
    }),
  )
}

/** The thread's todo list as the plan `plans.start` would run: read-only, so the person sees the steps before starting. */
export class DraftPlan extends Command.Service<DraftPlan>()('plans-island/DraftPlan', {
  args: { threadId: Schema.String },
  success: PlansMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ threadId }: { readonly threadId: string }) =>
        client.invoke(plansFromTodos, { threadId }).pipe(
          answer(
            draft => PlansMessage.Drafted({ draft }),
            message => PlansMessage.DraftRefused({ message }),
          ),
        )
    }),
  )
}

export class StartPlan extends Command.Service<StartPlan>()('plans-island/StartPlan', { args: { threadId: Schema.String }, success: PlansMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ threadId }: { readonly threadId: string }) =>
        client.invoke(plansStart, { threadId, stepsFrom: 'todos' }).pipe(
          answer(
            summary => PlansMessage.Started({ summary }),
            message => PlansMessage.DraftRefused({ message: `Could not start the plan: ${message}` }),
          ),
        )
    }),
  )
}

/** The clock the ages read, once at mount: a row says `4m ago`. */
export class ReadClock extends Command.Service<ReadClock>()('plans-island/ReadClock', { args: {}, success: PlansMessage, mode: 'switch' }) {
  static readonly layer = this.toLayer(Effect.succeed(() => Effect.map(Clock.currentTimeMillis, now => PlansMessage.Ticked({ now }))))
}

const glyph = { pending: '○', running: '●', waiting: '◐', done: '✓', rejected: '✕', failed: '✕' } satisfies Record<PlanStepState, string>
const stateWords = {
  pending: 'Pending',
  running: 'Running',
  waiting: 'Waiting',
  done: 'Done',
  rejected: 'Rejected',
  failed: 'Failed',
} satisfies Record<PlanStepState, string>

/** A run state in a person's words, with the chip tone it reads in. */
const runWords = {
  queued: { label: 'Queued', tone: panelClasses.chip },
  running: { label: 'Running', tone: panelClasses.chipAccent },
  waitingApproval: { label: 'Needs approval', tone: panelClasses.chipWarning },
  waiting: { label: 'Waiting', tone: panelClasses.chipWarning },
  paused: { label: 'Paused', tone: panelClasses.chip },
  completed: { label: 'Done', tone: panelClasses.chipSuccess },
  failed: { label: 'Failed', tone: panelClasses.chipDanger },
  cancelled: { label: 'Cancelled', tone: panelClasses.chip },
} satisfies Record<RunState, { readonly label: string; readonly tone: string }>
const isRunState = Schema.is(RunState)
const runChip = (state: string) => (isRunState(state) ? runWords[state] : { label: state, tone: panelClasses.chip })

const openRunStates = new Set(['queued', 'running', 'waitingApproval', 'waiting', 'paused'])

/** Why a person decides, in their words. */
const reasonWords = {
  destructive: 'destructive change',
  production: 'production',
  money: 'spends money',
  secrets: 'secrets',
  permissions: 'permissions',
  'requested-by-user': 'review asked for',
} satisfies Record<ApprovalReason, string>

/** What makes a step done, as a person reads it. */
const conditionWords = (condition: Condition): string =>
  Match.valueTags(condition, {
    Checks: checks => (checks.checks === undefined ? 'All project checks' : `Checks: ${checks.checks.join(', ')}`),
    Guard: guard => `Guard: ${guard.guardId}`,
    Judge: () => 'Judge model',
    Approval: approval => (approval.reason === undefined ? 'Your approval' : `Your approval · ${reasonWords[approval.reason]}`),
    Event: event => `Event: ${event.name}`,
  })

const stepTitle = (step: PlanStepView): string => step.title ?? step.key

/** What the open plan asks of a person now: a gate to answer, a parked step to give rounds to, or nothing. */
type Ask =
  | { readonly _tag: 'Gate'; readonly step: PlanStepView; readonly reason: string }
  | { readonly _tag: 'Parked'; readonly step: PlanStepView }
  | { readonly _tag: 'None' }

const askOf = (detail: PlanDetail): Ask => {
  const asked = detail.run.pendingApproval
  const gate = asked === null ? undefined : detail.steps.find(step => step.state === 'waiting' && step.condition._tag === 'Approval')
  if (asked !== null && gate !== undefined) return { _tag: 'Gate', step: gate, reason: asked.reason }
  const parked =
    detail.run.pendingWait?.event === planExtendEvent ? detail.steps.find(step => step.state === 'waiting' || step.state === 'rejected') : undefined
  return parked === undefined ? { _tag: 'None' } : { _tag: 'Parked', step: parked }
}

const styles = {
  item: css.class({ display: 'block' }),
  row: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1.5,
    width: '100%',
    minHeight: '52px',
    paddingBlock: 1.25,
    paddingInline: 2,
    borderWidth: 0,
    backgroundColor: 'transparent',
    color: 'fg',
    fontFamily: 'sans',
    fontSize: 'sm',
    textAlign: 'left',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover' },
    '&[data-open="true"]': { backgroundColor: 'bg-hover' },
    phone: { paddingInline: 1.5 },
  }),
  rowLine: css.class({ '& + &': { borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' } }),
  /** The open plan, under its own row: a hairline, then its steps and its actions — no box inside the list's box. */
  detail: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 1,
    minWidth: 0,
    paddingBottom: 1.5,
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: 'border',
  }),
  detailFoot: css.class({ display: 'flex', flexWrap: 'wrap', gap: 1, alignItems: 'center', paddingInline: 2, phone: { paddingInline: 1.5 } }),
  steps: css.class({ margin: 0, padding: 0, listStyle: 'none' }),
  step: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 1,
    minWidth: 0,
    paddingBlock: 1,
    paddingInline: 2,
    '& + &': { borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' },
    phone: { paddingInline: 1.5 },
  }),
  stepLine: css.class({ display: 'flex', alignItems: 'baseline', gap: 1.25, minWidth: 0 }),
  glyph: css.class({ flex: '0 0 auto', width: '14px', textAlign: 'center', color: 'fg-muted', fontSize: 'sm' }),
  glyphDone: css.class({ color: 'success-ink' }),
  glyphWaiting: css.class({ color: 'warning-ink' }),
  glyphFailed: css.class({ color: 'danger-ink' }),
  stepMain: css.class({ display: 'flex', flexDirection: 'column', gap: 0.25, minWidth: 0, flex: '1 1 0' }),
  stepTitle: css.class({ margin: 0, fontSize: 'sm', fontWeight: 'medium', color: 'fg', overflowWrap: 'anywhere' }),
  ask: css.class({ display: 'flex', flexDirection: 'column', gap: 1, minWidth: 0, paddingLeft: 3, phone: { paddingLeft: 0 } }),
  actions: css.class({ display: 'flex', flexWrap: 'wrap', gap: 1, alignItems: 'center' }),
  textarea: css.class({
    boxSizing: 'border-box',
    width: '100%',
    minWidth: 0,
    paddingBlock: 1,
    paddingInline: 1.25,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border-strong',
    borderRadius: 'md',
    backgroundColor: 'bg-raised',
    color: 'fg',
    font: 'inherit',
    fontSize: 'sm',
    resize: 'vertical',
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '0', borderColor: 'accent' },
    phone: { fontSize: 'base' },
  }),
  draft: css.class({ margin: 0, paddingLeft: 2.5, color: 'fg', fontSize: 'sm', textAlign: 'left' }),
  form: css.class({ display: 'flex', flexDirection: 'column', gap: 1.5, minWidth: 0, width: '100%', maxWidth: '520px', textAlign: 'left' }),
}

const PlansModel = Schema.Struct({
  rows: Schema.Array(PlanSummary),
  loaded: Schema.Boolean,
  now: Schema.Number,
  openId: Schema.String,
  /** How often the person's own press (a row, an action) asked for the open plan at once. */
  asked: Schema.Int,
  detail: Schema.NullOr(PlanDetail),
  error: Schema.String,
  form: PlanForm,
  text: Schema.String,
  rounds: Schema.Number,
  busy: Schema.Boolean,
  actError: Schema.String,
  composing: Schema.Boolean,
  threads: Schema.Array(ThreadChoice),
  threadsLoaded: Schema.Boolean,
  threadId: Schema.String,
  draft: Schema.NullOr(PlanDefinition),
  draftError: Schema.String,
})
type PlansModel = typeof PlansModel.Type

const PlansDef = Html.component({ name: 'Plans', model: PlansModel, message: PlansMessage, events: IslandEvents })

const age = (model: PlansModel, at: number) => (model.now === 0 ? '' : TextKit.age({ now: model.now, at, style: 'row' }))

const rowView = PlansDef.fragment((h, model: PlansModel, plan: PlanSummary) => {
  const chip = runChip(plan.state)
  const opened = model.openId === plan.id && model.detail !== null && model.detail.plan.id === plan.id ? model.detail : null
  const step =
    opened !== null
      ? `${opened.steps.filter(each => each.state === 'done').length} of ${opened.steps.length} steps done`
      : plan.currentStep === null
        ? `${plan.steps} steps`
        : `step ${plan.currentStep} · ${plan.steps} steps`
  return h.li
    .key(plan.id)
    .attr('data-plan', plan.id)
    .class(classes(styles.item, styles.rowLine))
    .children(
      Button(h, { props: { type: 'button' }, onPress: PlansMessage.ClickedOpen({ id: plan.id }) })
        .attr('data-plan-open', plan.id)
        .attr('data-open', String(model.openId === plan.id))
        .class(styles.row)
        .on('keydown', ({ key }) => (key === 'Enter' ? PlansMessage.ClickedOpen({ id: plan.id }) : undefined))
        .children(
          h.span
            .class(panelClasses.rowMain)
            .children(h.span.class(panelClasses.rowTitle).children(plan.title), h.span.class(panelClasses.rowMeta).children(step)),
          h.span
            .class(panelClasses.rowAside)
            .children(h.span.attr('data-plan-state', plan.state).class(chip.tone).children(chip.label), age(model, plan.updatedAt)),
        ),
      opened === null ? [] : detailView(h, model, opened),
    )
})

const glyphTone = {
  pending: '',
  running: '',
  waiting: styles.glyphWaiting,
  done: styles.glyphDone,
  rejected: styles.glyphFailed,
  failed: styles.glyphFailed,
} satisfies Record<PlanStepState, string>

/** The gate a person answers: what its approval says, as every other surface shows it, then Approve, or Reject with a comment. */
const gateView = PlansDef.fragment((h, model: PlansModel, step: PlanStepView, reason: string) =>
  h.div
    .attr('data-plan-gate', step.key)
    .class(styles.ask)
    .children(
      reason.split('\n').map(line => h.p.class(panelClasses.note).children(line)),
      model.form === 'reject'
        ? [
            h.textarea
              .attr('id', 'plan-reject-reason')
              .attr('aria-label', 'Why reject')
              .attr('rows', '2')
              .attr('maxlength', '2000')
              .class(styles.textarea)
              .value(model.text)
              .on('input', ({ value }) => PlansMessage.TypedText({ value })),
            h.div.class(styles.actions).children(
              h.button
                .attr('type', 'button')
                .attr('data-command', plansReject.id)
                .class(buttonClasses.danger)
                .disabled(model.busy)
                .on('click', () => PlansMessage.ClickedAct({ action: 'reject' }))
                .children('Reject'),
              h.button
                .attr('type', 'button')
                .class(buttonClasses.secondarySm)
                .disabled(model.busy)
                .on('click', () => PlansMessage.ChoseForm({ form: 'none' }))
                .children('Back'),
            ),
          ]
        : h.div.class(styles.actions).children(
            h.button
              .attr('type', 'button')
              .attr('data-command', plansApprove.id)
              .class(buttonClasses.primarySm)
              .disabled(model.busy)
              .on('click', () => PlansMessage.ClickedAct({ action: 'approve' }))
              .children('Approve'),
            h.button
              .attr('type', 'button')
              .attr('data-action', 'reject-plan-step')
              .class(buttonClasses.secondarySm)
              .disabled(model.busy)
              .on('click', () => PlansMessage.ChoseForm({ form: 'reject' }))
              .children('Reject…'),
          ),
    ),
)

/** Why the plan stands still, and the next step where the wait names one. */
const stoppedBecause = ({ run }: PlanDetail): ReadonlyArray<string> =>
  [run.pendingWait?.reason?.detail ?? run.reason, run.pendingWait?.reason?.hint].filter(Predicate.isNotNullish)

/** A parked step: why it stopped, and Give more rounds with the justification `plans.extend` asks for. */
const parkedView = PlansDef.fragment((h, model: PlansModel, detail: PlanDetail, step: PlanStepView) =>
  h.div
    .attr('data-plan-parked', step.key)
    .class(styles.ask)
    .children(
      stoppedBecause(detail).map(line => h.p.class(panelClasses.note).children(line)),
      model.form === 'extend'
        ? [
            h.label.class(panelClasses.field).children(
              'More rounds',
              SelectField(h, {
                key: 'rounds',
                props: {
                  id: 'plan-extend-rounds',
                  label: 'More rounds',
                  value: String(model.rounds),
                  options: roundChoices.map(count => ({ value: String(count), label: TextKit.plural({ count, one: 'round' }) })),
                },
                onEmit: ({ value }) => PlansMessage.PickedRounds({ value }),
              }),
            ),
            h.textarea
              .attr('id', 'plan-extend-justification')
              .attr('aria-label', 'Why more rounds')
              .attr('placeholder', 'Progress so far, what remains, why more rounds help')
              .attr('rows', '3')
              .attr('maxlength', '2000')
              .class(styles.textarea)
              .value(model.text)
              .on('input', ({ value }) => PlansMessage.TypedText({ value })),
            h.div.class(styles.actions).children(
              h.button
                .attr('type', 'button')
                .attr('data-command', plansExtend.id)
                .class(buttonClasses.primarySm)
                .disabled(model.busy || model.text.trim().length < 3)
                .on('click', () => PlansMessage.ClickedAct({ action: 'extend' }))
                .children('Give rounds'),
              h.button
                .attr('type', 'button')
                .class(buttonClasses.secondarySm)
                .disabled(model.busy)
                .on('click', () => PlansMessage.ChoseForm({ form: 'none' }))
                .children('Back'),
            ),
          ]
        : h.div.class(styles.actions).children(
            h.button
              .attr('type', 'button')
              .attr('data-action', 'extend-plan')
              .class(buttonClasses.primarySm)
              .disabled(model.busy)
              .on('click', () => PlansMessage.ChoseForm({ form: 'extend' }))
              .children('Give more rounds…'),
          ),
    ),
)

const stepView = PlansDef.fragment((h, model: PlansModel, detail: PlanDetail, ask: Ask, step: PlanStepView, index: number) => {
  const asked = ask._tag !== 'None' && ask.step.key === step.key
  return h.li
    .key(step.key)
    .attr('data-plan-step', step.key)
    .attr('data-step-state', step.state)
    .attr('data-current', String(step.state === 'running' || step.state === 'waiting'))
    .class(styles.step)
    .children(
      h.div
        .class(styles.stepLine)
        .children(
          h.span.attr('aria-label', stateWords[step.state]).class(classes(styles.glyph, glyphTone[step.state])).children(glyph[step.state]),
          h.span
            .class(styles.stepMain)
            .children(
              h.span.class(styles.stepTitle).children(`${index + 1}. ${stepTitle(step)}`),
              h.span.class(panelClasses.rowMeta).children(conditionWords(step.condition)),
            ),
          h.span
            .class(panelClasses.rowAside)
            .children(step.rounds === 0 ? stateWords[step.state] : `${stateWords[step.state]} · ${TextKit.plural({ count: step.rounds, one: 'round' })}`),
        ),
      !asked ? [] : ask._tag === 'Gate' ? gateView(h, model, step, ask.reason) : parkedView(h, model, detail, step),
    )
})

const detailView = PlansDef.fragment((h, model: PlansModel, detail: PlanDetail) => {
  const ask = askOf(detail)
  const open = openRunStates.has(detail.run.state)
  return h.section
    .attr('data-plan-detail', detail.plan.id)
    .attr('aria-label', `Steps of ${detail.plan.title}`)
    .class(styles.detail)
    .children(
      h.ol
        .attr('data-plan-steps', detail.plan.id)
        .class(styles.steps)
        .children(...detail.steps.map((step, index) => stepView(h, model, detail, ask, step, index))),
      model.actError === ''
        ? []
        : h.p.attr('role', 'alert').attr('id', 'plan-act-error').class(classes(inlineError, styles.detailFoot)).children(model.actError),
      model.form === 'cancel'
        ? h.div
            .attr('data-plan-cancel', detail.plan.id)
            .class(styles.detailFoot)
            .children(
              h.span.class(panelClasses.note).children('Cancel this plan? Its finished steps stay; the step in flight stops.'),
              h.button
                .attr('type', 'button')
                .attr('data-command', plansCancel.id)
                .class(buttonClasses.danger)
                .disabled(model.busy)
                .on('click', () => PlansMessage.ClickedAct({ action: 'cancel' }))
                .children('Cancel plan'),
              h.button
                .attr('type', 'button')
                .class(buttonClasses.secondarySm)
                .disabled(model.busy)
                .on('click', () => PlansMessage.ChoseForm({ form: 'none' }))
                .children('Keep it'),
            )
        : h.div.class(styles.detailFoot).children(
            !open
              ? []
              : detail.run.state === 'paused'
                ? h.button
                    .attr('type', 'button')
                    .attr('data-command', plansResume.id)
                    .class(buttonClasses.secondarySm)
                    .disabled(model.busy)
                    .on('click', () => PlansMessage.ClickedAct({ action: 'resume' }))
                    .children('Resume')
                : h.button
                    .attr('type', 'button')
                    .attr('data-command', plansPause.id)
                    .class(buttonClasses.secondarySm)
                    .disabled(model.busy)
                    .on('click', () => PlansMessage.ClickedAct({ action: 'pause' }))
                    .children('Pause'),
            !open
              ? []
              : h.button
                  .attr('type', 'button')
                  .attr('data-action', 'cancel-plan')
                  .class(buttonClasses.secondarySm)
                  .disabled(model.busy)
                  .on('click', () => PlansMessage.ChoseForm({ form: 'cancel' }))
                  .children('Cancel…'),
            h.button
              .attr('type', 'button')
              .attr('data-action', 'close-plan')
              .class(buttonClasses.ghostSm)
              .on('click', () => PlansMessage.Closed())
              .children('Close'),
          ),
    )
})

/** Start from todos: a thread, the steps its todo list makes, and Start. */
const startForm = PlansDef.fragment((h, model: PlansModel) =>
  h.div
    .attr('data-plan-form', '')
    .class(styles.form)
    .children(
      h.label.class(panelClasses.field).children(
        'Thread',
        SelectField(h, {
          key: 'thread',
          props: {
            id: 'plan-thread',
            label: 'Thread',
            value: model.threadId,
            disabled: !model.threadsLoaded || model.threads.length === 0,
            wide: true,
            options: model.threadsLoaded
              ? model.threads.map(thread => ({ value: thread.id, label: thread.title === '' ? thread.id : thread.title }))
              : [{ value: '', label: 'Loading threads…' }],
          },
          onEmit: ({ value }) => PlansMessage.PickedThread({ id: value }),
        }),
      ),
      model.draft === null
        ? []
        : h.ol
            .attr('data-plan-draft', model.threadId)
            .class(styles.draft)
            .children(...model.draft.steps.map(step => h.li.key(step.key).children(step.title ?? step.do ?? step.key))),
      model.draftError === '' ? [] : h.p.attr('id', 'plans-form-error').attr('role', 'alert').class(inlineError).children(model.draftError),
      h.div.class(styles.actions).children(
        h.button
          .attr('type', 'button')
          .attr('data-command', plansStart.id)
          .class(buttonClasses.primarySm)
          .disabled(model.busy || model.draft === null || model.threadId === '')
          .on('click', () => PlansMessage.ClickedStart())
          .children(model.busy ? 'Starting…' : 'Start plan'),
        h.button
          .attr('type', 'button')
          .attr('data-action', 'cancel-new-plan')
          .class(buttonClasses.secondarySm)
          .disabled(model.busy)
          .on('click', () => PlansMessage.Cancelled())
          .children('Cancel'),
      ),
    ),
)

const emptyView = PlansDef.fragment((h, model: PlansModel) =>
  h.div
    .attr('id', 'plans-empty')
    .class(panelClasses.empty)
    .children(
      h.span.attr('aria-hidden', 'true').class(panelClasses.emptyIcon).children(h.span.class(panelIcons.list)),
      h.p.class(panelClasses.emptyTitle).children('No plan yet.'),
      model.composing
        ? startForm(h, model)
        : h.div.class(styles.actions).children(
            h.button
              .attr('type', 'button')
              .attr('data-action', 'new-plan')
              .class(buttonClasses.primarySm)
              .on('click', () => PlansMessage.ClickedNew())
              .children('Start from todos'),
          ),
      h.p.class(panelClasses.emptyText).children(h.code.class(panelClasses.code).children('notre plans start --steps-from todos')),
    ),
)

const closedForm = { form: 'none' as const, text: '', actError: '' }

export const PlansNoDeps = PlansDef.make({
  init: $ =>
    $.set({
      rows: [],
      loaded: false,
      now: 0,
      openId: '',
      asked: 0,
      detail: null,
      error: '',
      ...closedForm,
      rounds: 5,
      busy: false,
      composing: false,
      threads: [],
      threadsLoaded: false,
      threadId: '',
      draft: null,
      draftError: '',
    })
      .run(LoadPlans.make())
      .run(ReadClock.make()),
  update: {
    Loaded: ($, { rows }) => $.evolve({ rows, loaded: true, error: '' }),
    Failed: ($, { message }) => $.evolve({ loaded: true, openId: '', detail: null, error: message }),
    Ticked: ($, { now }) => $.evolve({ now }),
    ClickedOpen: ($, { id }) => $.evolve({ openId: id, detail: $.model.openId === id ? $.model.detail : null, asked: $.model.asked + 1, ...closedForm }),
    Opened: ($, { detail }) =>
      detail.plan.id === $.model.openId ? $.evolve({ detail, rows: $.model.rows.map(row => (row.id === detail.plan.id ? rowOf(detail) : row)), error: '' }) : $,
    ReadFailed: ($, { message }) => $.evolve({ error: message }),
    Closed: $ => $.evolve({ openId: '', detail: null, ...closedForm }),
    ChoseForm: ($, { form }) => $.evolve({ form, text: '', actError: '' }),
    TypedText: ($, { value }) => $.evolve({ text: value }),
    PickedRounds: ($, { value }) => $.evolve({ rounds: Number(value) }),
    ClickedAct: ($, { action }) => {
      const detail = $.model.detail
      if (detail === null || $.model.busy) return $
      if (action === 'extend' && $.model.text.trim().length < 3) return $
      const ask = askOf(detail)
      const key = ask._tag === 'None' ? '' : ask.step.key
      return $.evolve({ busy: true, actError: '' }).run(ActOnPlan.make({ id: detail.plan.id, action, key, text: $.model.text.trim(), rounds: $.model.rounds }))
    },
    Acted: ($, { summary }) =>
      $.evolve({
        busy: false,
        ...closedForm,
        rows: $.model.rows.map(row => (row.id === summary.id ? summary : row)),
        asked: $.model.asked + 1,
      }),
    ActRefused: ($, { message }) => $.evolve({ busy: false, actError: message }),
    ClickedNew: $ => $.evolve({ composing: true, threads: [], threadsLoaded: false, threadId: '', draft: null, draftError: '' }).run(LoadThreads.make()),
    ThreadsLoaded: ($, { threads }) => {
      const threadId = threads.some(thread => thread.id === $.model.threadId) ? $.model.threadId : (threads[0]?.id ?? '')
      const next = $.evolve({ threads, threadsLoaded: true, threadId })
      return threadId === ''
        ? next.evolve({ draftError: 'No thread yet. Start a thread with a todo list, then press Start from todos again.' })
        : next.run(DraftPlan.make({ threadId }))
    },
    PickedThread: ($, { id }) => $.evolve({ threadId: id, draft: null, draftError: '' }).run(DraftPlan.make({ threadId: id })),
    Drafted: ($, { draft }) => $.evolve({ draft, draftError: '' }),
    DraftRefused: ($, { message }) => $.evolve({ busy: false, draft: null, draftError: message }),
    ClickedStart: $ =>
      $.model.busy || $.model.draft === null || $.model.threadId === ''
        ? $
        : $.evolve({ busy: true, draftError: '' }).run(StartPlan.make({ threadId: $.model.threadId })),
    Started: ($, { summary }) => $.evolve({ rows: [summary, ...$.model.rows], composing: false, busy: false, draft: null, openId: summary.id, detail: null }),
    Cancelled: $ => $.evolve({ composing: false, busy: false, draft: null, draftError: '' }),
  },
  subscriptions: ({ model }) => {
    const open = model.rows.find(row => row.id === model.openId)
    return [open === undefined ? false : Subscription.make('plan', [open.id, open.threadId, model.asked], ([id, threadId]) => planRead({ id, threadId }))]
  },
  view: (h, model) =>
    h.section
      .attr('id', 'plans-panel')
      .attr('data-panel-page', '')
      .attr('aria-busy', String(model.busy))
      .class(classes(panelClasses.pageLane, phoneTargets))
      .children(
        PanelParts.header(h, {
          title: 'Plans',
          count: model.loaded && model.error === '' && model.rows.length > 0 ? model.rows.length : undefined,
          actions:
            model.rows.length === 0 || model.composing
              ? []
              : [
                  h.button
                    .attr('type', 'button')
                    .attr('data-action', 'new-plan')
                    .class(buttonClasses.secondarySm)
                    .on('click', () => PlansMessage.ClickedNew())
                    .children('Start from todos'),
                ],
        }),
        model.error === '' ? [] : PanelParts.error(h, { message: model.error, id: 'plans-error' }),
        model.composing && model.rows.length > 0 ? startForm(h, model) : [],
        !model.loaded
          ? h.div
              .attr('aria-label', 'Loading plans')
              .class(panelClasses.skeleton)
              .children(h.div.class(panelClasses.skeletonBar), h.div.class(panelClasses.skeletonBar))
          : model.rows.length === 0
            ? model.error === ''
              ? emptyView(h, model)
              : []
            : h.ul
                .attr('id', 'plans-list')
                .attr('aria-label', 'Plans')
                .class(panelClasses.list)
                .children(...model.rows.map(plan => rowView(h, model, plan))),
      ),
})

export const PlansEvents = IslandEvents

export const Plans = PlansNoDeps.pipe(
  Component.provide([LoadPlans.layer, ActOnPlan.layer, LoadThreads.layer, DraftPlan.layer, StartPlan.layer, ReadClock.layer]),
)

export default { component: Plans, events: PlansEvents } satisfies IslandModule
