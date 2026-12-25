import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { askPerson } from '@notrecode/web-plugin/ask-person'
import { KernelClient } from '@notrecode/web-plugin/client'
import { classes, phoneTargets, srOnly } from '@notrecode/web-plugin/design'
import { PageDialog } from '@notrecode/web-plugin/dialog'
import { describeError } from '@notrecode/web-plugin/errors'
import { compactAge } from '@notrecode/web-plugin/compact-age'
import { stackBanner, stackCard, stackIcons, stackReadable, stackRow, stackText } from '@notrecode/web-plugin/stack-card'
import { statusDot } from '@notrecode/web-plugin/status-dot'
import { StripFold } from '@notrecode/web-plugin/strip-fold'
import { Clock, Effect, Layer, Schema, Stream } from 'effect'
import { type Goal, GoalPhase, GoalVerdict, goalsBlock, goalsGet, goalsPause, goalsResume, goalsUpdate, goalsWatch } from '../contracts.ts'

/**
 * DSH's Ongoing Goal row in the stack above the composer (owner rounds 6 and 10, r10-img6): the goals plugin's slot item
 * of `thread.composer.dock`, between the subagents (120) and the reminders (300). Folded like every row of the stack
 * (owner 2026-12-19): the fold, what the goal is doing (Ongoing Goal, paused, blocked, done), the objective on one line,
 * its rounds, and on the right edit, stop and pause / resume. Unfolded, the whole objective, the round it is on, its
 * last progress (`goals.get`'s newest event) and, when the goal stopped for another reason, why it stopped or what
 * proved it done.
 *
 * Every value is an operation's answer: the row follows `goals.watch` for the slot's thread (no polling), the pencil
 * edits the objective in place (`goals.update`, which a person or the goal’s own agent may run), the trash stops the goal once a person said
 * yes in the page dialog (`goals.block`: a person reverses it with resume), and pause / resume are `goals.pause` /
 * `goals.resume`. A thread with no goal draws nothing.
 */

const GoalRowFields = Schema.Struct({
  id: Schema.String,
  objective: Schema.String,
  phase: GoalPhase,
  rounds: Schema.Int,
  maxRounds: Schema.Int,
  reason: Schema.NullOr(Schema.Struct({ code: Schema.String, message: Schema.String })),
  verdict: Schema.NullOr(GoalVerdict),
})
type GoalRowFields = typeof GoalRowFields.Type

/** The goal's newest event as the open row says it: what happened and how long ago. */
const LastProgress = Schema.Struct({ kind: Schema.String, detail: Schema.String, age: Schema.String })

/** A run id inside an event's words, cut to the eight characters a chip shows: "turn a23a92d1 was cancelled". */
const spoken = (text: string) => text.replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gu, id => id.slice(0, 8))

const rowOf = (goal: Goal): GoalRowFields => ({
  id: goal.id,
  objective: goal.objective,
  phase: goal.phase,
  rounds: goal.rounds,
  maxRounds: goal.maxRounds,
  reason: goal.reason === null ? null : { code: goal.reason.code, message: goal.reason.message },
  verdict: goal.verdict ?? null,
})

export const GoalRowMessage = UiSchema.TaggedEnum({
  /** The slot's thread and the tab that draws the row, read from the island's params once it mounts. */
  Started: { threadId: Schema.String, panel: Schema.String },
  Watched: { goal: Schema.NullOr(GoalRowFields) },
  /** The fold: open reads the goal's history for its last progress. */
  Folded: {},
  /** The objective row's `more` / `less`: the clamped objective opens whole in place. */
  ToggledWhole: {},
  ReadHistory: { last: Schema.NullOr(LastProgress), evidence: Schema.NullOr(Schema.String) },
  Toggled: {},
  /** The pencil: the objective becomes a field; Enter saves, Escape leaves it as it was. */
  StartedEdit: {},
  Typed: { value: Schema.String },
  Saved: {},
  CancelledEdit: {},
  /** The trash: stop the goal, once the page dialog says yes. */
  PressedStop: {},
  /** The page dialog's no: nothing changed. */
  KeptGoal: {},
  Answered: { goal: GoalRowFields },
  Failed: { message: Schema.String },
})
type GoalRowMessage = typeof GoalRowMessage.Type

const answered = (goal: Goal) => GoalRowMessage.Answered({ goal: rowOf(goal) })

/** The thread this slot item sits under: the shell passes it as the island's `threadId` param. */
export class StartGoalRow extends Command.Service<StartGoalRow>()('goal-row/Start', { args: {}, success: GoalRowMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const params = yield* IslandParams

      return () => Effect.succeed(GoalRowMessage.Started({ threadId: params.threadId ?? '', panel: params['panel'] ?? '' }))
    }),
  )
}

/** The goal's newest event and its evidence (`goals.get`), for the open row; an unreadable history reads as none. */
export class ReadGoalHistory extends Command.Service<ReadGoalHistory>()('goal-row/ReadHistory', {
  args: { id: Schema.String },
  success: GoalRowMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ id }) =>
        Effect.gen(function* () {
          const answer = yield* client.invoke(goalsGet, { id })
          const now = yield* Clock.currentTimeMillis
          const event = answer.events.at(-1)
          const last = event === undefined ? null : { kind: event.kind, detail: event.detail, age: compactAge(event.at, now) }

          return GoalRowMessage.ReadHistory({ last, evidence: answer.goal?.evidence ?? null })
        }).pipe(Effect.catch(() => Effect.succeed(GoalRowMessage.ReadHistory({ last: null, evidence: null }))))
    }),
  )
}

/** Pauses an active goal or resumes a paused or blocked one, and answers with the goal it became. */
export class ToggleGoal extends Command.Service<ToggleGoal>()('goal-row/Toggle', {
  args: { id: Schema.String, pause: Schema.Boolean },
  success: GoalRowMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ id, pause }) =>
        (pause ? client.invoke(goalsPause, { id, reason: pausedHere }) : client.invoke(goalsResume, { id })).pipe(
          Effect.map(answered),
          Effect.catch(error => Effect.succeed(GoalRowMessage.Failed({ message: describeError(error) }))),
        )
    }),
  )
}

/** Saves an edited objective (`goals.update`: a person or the goal’s own agent), and answers with the goal it became. */
export class EditGoal extends Command.Service<EditGoal>()('goal-row/Edit', {
  args: { id: Schema.String, objective: Schema.String },
  success: GoalRowMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ id, objective }) =>
        client.invoke(goalsUpdate, { id, objective }).pipe(
          Effect.map(answered),
          Effect.catch(error => Effect.succeed(GoalRowMessage.Failed({ message: describeError(error) }))),
        )
    }),
  )
}

/**
 * Stops the goal once a person said yes in the page dialog: a person's `goals.block` stops its rounds at once and keeps
 * it, so resume brings it back. A no changes nothing.
 */
export class StopGoal extends Command.Service<StopGoal>()('goal-row/Stop', {
  args: { id: Schema.String, objective: Schema.String },
  success: GoalRowMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const dialogs = yield* PageDialog

      return ({ id, objective }) =>
        askPerson<GoalRowMessage | 'yes'>(dialogs, {
          plugin: 'goals',
          title: 'Stop this goal?',
          body: `${objective}: no more rounds run. Resume it from this row to continue.`,
          confirmLabel: 'Stop goal',
          tone: 'danger',
          yes: 'yes',
          no: GoalRowMessage.KeptGoal(),
          busy: message => GoalRowMessage.Failed({ message }),
        }).pipe(
          Effect.flatMap(answer =>
            answer === 'yes'
              ? client.invoke(goalsBlock, { id, reason: 'Stopped by the person from the thread.' }).pipe(
                  Effect.map(outcome => answered(outcome.goal)),
                  Effect.catch(error => Effect.succeed(GoalRowMessage.Failed({ message: describeError(error) }))),
                )
              : Effect.succeed(answer),
          ),
        )
    }),
  )
}

/** A paused or blocked goal resumes; an active one pauses; a complete goal has no button. */
const actionOf = (goal: GoalRowFields | null): 'pause' | 'resume' | null => {
  if (goal === null) return null
  if (goal.phase === 'active') return 'pause'
  if (goal.phase === 'paused' || goal.phase === 'blocked') return 'resume'
  return null
}

/** The thread's goal as it changes; a kernel without the goals plugin shows nothing. */
const watchGoal = (threadId: string) =>
  Stream.unwrap(KernelClient.use(client => Effect.succeed(client.stream(goalsWatch, { threadId })))).pipe(
    Stream.map(event => GoalRowMessage.Watched({ goal: event.goal === null ? null : rowOf(event.goal) })),
    Stream.catchCause(() => Stream.empty),
  )

const styles = {
  row: css.class({ fontVariantNumeric: 'tabular-nums' }),
  /** What the goal is doing, beside its title: who paused it, why it stopped. */
  state: css.class({ flex: 'none', color: 'fg-muted' }),
  /** It stopped by itself: the row says so in the ink the thread's line says it in. */
  needs: css.class({ color: 'warning-ink' }),
  objective: css.class({ flex: 1, color: 'fg-muted' }),
  objectiveText: css.class({ minWidth: 0, flex: 1, color: 'fg', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }),
  clamped: css.class({ display: '-webkit-box', overflow: 'hidden', $raw: { WebkitLineClamp: '2', WebkitBoxOrient: 'vertical' } }),
  judgeLabel: css.class({ flex: 'none', color: 'fg' }),
  judgeDetail: css.class({ flex: 1, minWidth: 0, color: 'fg-muted' }),
  error: css.class({ flex: 'none', maxWidth: '40%', color: 'danger-ink', fontSize: 'xs' }),
  // `auto`: the rounds and actions keep the right edge when the objective unfolds onto a line of its own.
  rounds: css.class({ flex: 'none', marginLeft: 'auto', color: 'fg-subtle', fontSize: 'xs' }),
  field: css.class({
    minWidth: 0,
    flex: 1,
    minHeight: '28px',
    paddingInline: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border-strong',
    borderRadius: 'sm',
    backgroundColor: 'bg',
    color: 'fg',
    font: 'inherit',
    fontSize: 'sm',
  }),
  actions: css.class({
    display: 'flex',
    flex: 'none',
    alignSelf: 'center',
    alignItems: 'center',
    gap: 0.25,
    marginLeft: 'auto',
  }),
  action: css.class({
    display: 'inline-flex',
    flex: 'none',
    alignItems: 'center',
    justifyContent: 'center',
    width: '28px',
    height: '28px',
    padding: 0,
    border: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-subtle',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    _disabled: { opacity: 0.4, cursor: 'default' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus' },
  }),
}

/** The reason this row's own Pause gives. */
const pausedHere = 'paused from the thread'

const phaseWords = { active: 'ongoing', paused: 'paused', blocked: 'blocked', complete: 'done' } satisfies Record<GoalPhase, string>

/** Why a goal stopped, by its reason's code: the words before the objective. Any other reason reads as its phase. */
const stopWords = new Map([
  ['blocked:user', 'stopped by you'],
  ['budget', 'out of budget'],
  ['round-limit', 'at its round limit'],
])

const stateOf = (goal: GoalRowFields): string => {
  const code = goal.reason?.code ?? ''
  // The goal's own agent can pause it too, under the same code: only this row's Pause is known to be the person's.
  if (goal.phase === 'paused' && goal.reason?.message === pausedHere) return 'paused by you'
  return stopWords.get(`${goal.phase}:${code}`) ?? stopWords.get(code) ?? phaseWords[goal.phase]
}

const needsPerson = (goal: GoalRowFields): boolean => goal.phase === 'blocked' || goal.reason?.code === 'budget' || goal.reason?.code === 'round-limit'

const verdictDots = { met: statusDot.success, unmet: statusDot.warning, unknown: statusDot.unknown } satisfies Record<GoalVerdict['status'], string>

const Model = Schema.Struct({
  threadId: Schema.String,
  /** The tab that draws the row: two tabs on one thread fold apart. */
  panel: Schema.String,
  goal: Schema.NullOr(GoalRowFields),
  busy: Schema.Boolean,
  error: Schema.String,
  /** The objective being edited, or null while the row reads. */
  draft: Schema.NullOr(Schema.String),
  open: Schema.Boolean,
  /** The expanded objective is shown whole instead of clamped to two lines. */
  whole: Schema.Boolean,
  /** The goal's newest event, read when the row opens and again on each change while it stays open. */
  last: Schema.NullOr(LastProgress),
  evidence: Schema.NullOr(Schema.String),
})

const Def = Html.component({ name: 'GoalRow', model: Model, message: GoalRowMessage, events: IslandEvents })

export const GoalRowNoDeps = Def.make({
  init: $ =>
    $.set({ threadId: '', panel: '', goal: null, busy: false, error: '', draft: null, open: false, whole: false, last: null, evidence: null }).run(
      StartGoalRow.make(),
    ),
  subscriptions: ({ model }) => [model.threadId === '' ? false : Subscription.make('goal', model.threadId, watchGoal)],
  update: {
    Started: ($, { threadId, panel }) => $.evolve({ threadId, panel, open: StripFold.mount('goal', [{ panel, thread: threadId }]) }),
    Watched: ($, { goal }) => {
      const next = $.evolve({ goal, busy: false })
      return goal === null || !$.model.open ? next : next.run(ReadGoalHistory.make({ id: goal.id }))
    },
    Folded: $ => {
      const goal = $.model.goal
      if (goal === null) return $
      StripFold.press('goal', [{ panel: $.model.panel, thread: $.model.threadId }], !$.model.open)
      if ($.model.open) return $.evolve({ open: false })
      return $.evolve({ open: true }).run(ReadGoalHistory.make({ id: goal.id }))
    },
    ToggledWhole: $ => $.evolve({ whole: !$.model.whole }),
    ReadHistory: ($, { last, evidence }) => $.evolve({ last, evidence }),
    Toggled: $ => {
      const goal = $.model.goal
      const action = actionOf(goal)
      if (goal === null || action === null || $.model.busy) return $
      return $.evolve({ busy: true, error: '' }).run(ToggleGoal.make({ id: goal.id, pause: action === 'pause' }))
    },
    StartedEdit: $ => ($.model.goal === null || $.model.busy ? $ : $.evolve({ draft: $.model.goal.objective, error: '' })),
    Typed: ($, { value }) => ($.model.draft === null ? $ : $.evolve({ draft: value })),
    Saved: $ => {
      const goal = $.model.goal
      const objective = $.model.draft?.trim() ?? ''
      if (goal === null || $.model.busy) return $
      if (objective === '' || objective === goal.objective) return $.evolve({ draft: null })
      return $.evolve({ busy: true, error: '' }).run(EditGoal.make({ id: goal.id, objective }))
    },
    CancelledEdit: $ => $.evolve({ draft: null }),
    PressedStop: $ => {
      const goal = $.model.goal
      if (goal === null || $.model.busy) return $
      return $.evolve({ busy: true, error: '' }).run(StopGoal.make({ id: goal.id, objective: goal.objective }))
    },
    KeptGoal: $ => $.evolve({ busy: false }),
    Answered: ($, { goal }) => $.evolve({ goal, busy: false, draft: null }),
    Failed: ($, { message }) => $.evolve({ busy: false, error: message }),
  },
  view: (h, model) => {
    const goal = model.goal
    if (goal === null) return h.span.attr('data-goal-row', '').attr('hidden', '')
    const action = actionOf(goal)
    const reason = goal.reason === null ? '' : ` — ${goal.reason.code}: ${goal.reason.message}`
    const editable = goal.phase !== 'complete'
    const button = (options: { readonly part: string; readonly label: string; readonly icon: string; readonly message: GoalRowMessage }) =>
      h.button
        .attr('type', 'button')
        .class(styles.action)
        .attr('data-goal-action', options.part)
        .attr('aria-label', options.label)
        .attr('data-tip', options.label)
        .attr('disabled', model.busy ? '' : undefined)
        .on('click', options.message)
        .children(h.span.class(options.icon).attr('aria-hidden', 'true'))
    const bodyId = `goal-row-body-${goal.id}`
    const last = model.last === null ? null : `${spoken(model.last.detail === '' ? model.last.kind : model.last.detail)} · ${model.last.age}`
    const age = model.last?.age ?? ''
    // A stopped goal says once who stopped it (or why) and when; an active one shows its last progress.
    const progress = goal.reason === null ? last : `${spoken(goal.reason.message)}${age === '' ? '' : ` · ${age}`}`
    const judgeReason = goal.verdict === null ? '' : spoken(goal.verdict.residual.replace(/^judge:\s*/u, ''))
    return h.div
      .class(classes(stackCard, stackBanner.card, styles.row))
      .attr('data-goal-row', goal.id)
      .attr('data-phase', goal.phase)
      .children(
        h.div
          .class(stackRow.line)
          .attr('data-row-fold', '')
          .children(
            h.button
              .attr('type', 'button')
              .class(stackRow.toggle)
              .attr('data-goal-action', 'fold')
              .attr('aria-expanded', model.open ? 'true' : 'false')
              .attr('aria-controls', bodyId)
              .attr('aria-label', model.open ? 'Fold the goal' : 'Unfold the goal')
              .on('click', GoalRowMessage.Folded())
              .children(h.span.class(stackIcons.chevron).attr('aria-hidden', 'true')),
            needsPerson(goal) && h.span.class(classes(stackBanner.mark, statusDot.warning)).attr('data-goal-dot', '').attr('aria-hidden', 'true'),
            h.span.class(stackRow.word).attr('data-banner-title', '').children('Goal'),
            h.span
              .class(classes(styles.state, needsPerson(goal) && styles.needs))
              .attr('data-goal-part', 'state')
              .children(stateOf(goal)),
            model.draft === null
              ? h.span
                  .class(classes(stackText, styles.objective))
                  .attr('data-goal-part', 'objective')
                  .attrs(stackReadable(`${goal.objective}${reason}`))
                  .children(goal.objective)
              : h.input
                  .class(styles.field)
                  .attr('data-goal-part', 'field')
                  .attr('aria-label', 'Goal objective')
                  .attr('autofocus', '')
                  .value(model.draft)
                  .on('input', ({ value }) => GoalRowMessage.Typed({ value }))
                  .on(
                    'keydown',
                    ({ key, composing }) => {
                      if (composing) return undefined
                      if (key === 'Enter') return GoalRowMessage.Saved()
                      if (key === 'Escape') return GoalRowMessage.CancelledEdit()
                      return undefined
                    },
                    { preventDefault: true },
                  ),
            model.error !== '' &&
              h.span
                .class(classes(stackText, styles.error))
                .attr('role', 'alert')
                .attr('data-goal-part', 'error')
                .attrs(stackReadable(model.error))
                .children(model.error),
            h.span.class(styles.rounds).attr('data-goal-part', 'rounds').attr('data-tip', 'Rounds run').children(`${goal.rounds}/${goal.maxRounds}`),
            action !== null &&
              h.button
                .attr('type', 'button')
                .class(stackBanner.button)
                .attr('data-goal-action', action)
                .attr('disabled', model.busy ? '' : undefined)
                .on('click', GoalRowMessage.Toggled())
                .children(action === 'pause' ? 'Pause' : 'Resume', h.span.class(srOnly).children(' the goal')),
          ),
        model.open &&
          h.div
            .class(stackBanner.rows)
            .attr('id', bodyId)
            .attr('data-goal-part', 'body')
            .children(
              h.div
                .class(stackBanner.row)
                .attr('data-goal-part', 'objective-row')
                .children(
                  h.span
                    .class(classes(styles.objectiveText, !model.whole && styles.clamped))
                    .attr('data-goal-part', 'whole')
                    .attr('data-clamped', model.whole ? undefined : '')
                    .children(goal.objective),
                  (goal.objective.length > 60 || goal.objective.includes('\n')) &&
                    h.button
                      .attr('type', 'button')
                      .class(classes(stackBanner.action, phoneTargets))
                      .attr('data-goal-part', 'more')
                      .attr('aria-expanded', model.whole ? 'true' : 'false')
                      .on('click', GoalRowMessage.ToggledWhole())
                      .children(model.whole ? 'less' : 'more'),
                ),
              goal.verdict !== null &&
                h.div
                  .class(stackBanner.row)
                  .attr('data-goal-part', 'judge')
                  .children(
                    h.span.class(verdictDots[goal.verdict.status]).attr('aria-hidden', 'true'),
                    h.span.class(styles.judgeLabel).children('Judge'),
                    h.span.class(classes(styles.judgeDetail, stackText)).attr('data-tip', judgeReason).attr('data-tip-when', 'cut').children(judgeReason),
                    h.span.class(stackBanner.meta).attr('data-goal-part', 'judge-status').children(goal.verdict.status),
                  ),
              progress !== null &&
                h.div
                  .class(stackBanner.row)
                  .attr('data-goal-part', 'last')
                  .children(h.span.class(classes(stackBanner.title, stackText)).attr('data-tip', progress).attr('data-tip-when', 'cut').children(progress)),
              model.evidence !== null &&
                h.div
                  .class(stackBanner.row)
                  .attr('data-goal-part', 'evidence')
                  .children(
                    h.span.class(classes(stackBanner.title, stackText)).attr('data-tip', model.evidence).attr('data-tip-when', 'cut').children(model.evidence),
                  ),
              h.div
                .class(stackBanner.row)
                .attr('data-goal-part', 'actions')
                .children(
                  h.span
                    .class(classes(styles.actions, phoneTargets))
                    .children(
                      editable &&
                        (model.draft === null
                          ? button({ part: 'edit', label: 'Edit the objective', icon: stackIcons.pencil, message: GoalRowMessage.StartedEdit() })
                          : button({ part: 'save', label: 'Save the objective', icon: stackIcons.check, message: GoalRowMessage.Saved() })),
                      editable &&
                        goal.phase !== 'blocked' &&
                        button({ part: 'stop', label: 'Stop the goal', icon: stackIcons.trash, message: GoalRowMessage.PressedStop() }),
                    ),
                ),
            ),
      )
  },
})

/** The row on Effect UI: its reads take this instance's thread (`local`), and Stop asks through the page's dialog. */
export const GoalRow = GoalRowNoDeps.pipe(
  Component.provide([StartGoalRow.layer, ReadGoalHistory.layer, ToggleGoal.layer, EditGoal.layer, StopGoal.layer.pipe(Layer.provide(PageDialog.layer))], {
    local: true,
  }),
)

export default { component: GoalRow, events: IslandEvents } satisfies IslandModule
