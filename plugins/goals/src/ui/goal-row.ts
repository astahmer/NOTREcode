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
import { stackCard, stackIcons, stackReadable, stackRow, stackText } from '@notrecode/web-plugin/stack-card'
import { Clock, Effect, Layer, Schema, Stream } from 'effect'
import { type Goal, GoalPhase, goalsBlock, goalsGet, goalsPause, goalsResume, goalsUpdate, goalsWatch } from '../contracts.ts'

/**
 * DSH's Ongoing Goal row in the stack above the composer (owner rounds 6 and 10, r10-img6): the goals plugin's slot item
 * of `thread.composer.dock`, between the subagents (120) and the reminders (300). Folded like every row of the stack
 * (owner 2026-12-19): the fold, what the goal is doing (Ongoing Goal, paused, blocked, done), the objective on one line,
 * its rounds, and on the right edit, stop and pause / resume. Unfolded, the whole objective, the round it is on, its
 * last progress (`goals.get`'s newest event) and, when the goal stopped for another reason, why it stopped or what
 * proved it done.
 *
 * Every value is an operation's answer: the row follows `goals.watch` for the slot's thread (no polling), the pencil
 * edits the objective in place (`goals.update`, which only a person may do), the trash stops the goal once a person said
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
})

export const GoalRowMessage = UiSchema.TaggedEnum({
  /** The slot's thread, read from the island's params once it mounts. */
  Started: { threadId: Schema.String },
  Watched: { goal: Schema.NullOr(GoalRowFields) },
  /** The fold: open reads the goal's history for its last progress. */
  Folded: {},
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
      const threadId = (yield* IslandParams).threadId ?? ''

      return () => Effect.succeed(GoalRowMessage.Started({ threadId }))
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
        (pause ? client.invoke(goalsPause, { id, reason: 'paused from the thread' }) : client.invoke(goalsResume, { id })).pipe(
          Effect.map(answered),
          Effect.catch(error => Effect.succeed(GoalRowMessage.Failed({ message: describeError(error) }))),
        )
    }),
  )
}

/** Saves an edited objective (`goals.update`: only a person may edit), and answers with the goal it became. */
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

/** A paused or blocked goal resumes (only a person may); an active one pauses; a complete goal has no button. */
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
  row: css.class({
    fontVariantNumeric: 'tabular-nums',
    '&[data-phase="paused"]': { borderColor: 'warning' },
    '&[data-phase="blocked"]': { borderColor: 'danger' },
  }),
  word: css.class({ '[data-phase="blocked"] &': { color: 'danger-ink' } }),
  whole: css.class({ margin: 0, color: 'fg', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }),
  objective: css.class({ flex: 1, color: 'fg-muted' }),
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
    // A phone's three 44 px targets leave the objective nothing to say: it keeps the one action a person reaches for
    // on the go, and edit and stop stay on a wide screen (owner 2026-12-19: the objective was cut to one letter).
    phone: { '& [data-goal-action="edit"], & [data-goal-action="stop"]': { display: 'none' } },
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

const words = { active: 'Ongoing Goal', paused: 'Goal paused', blocked: 'Goal blocked', complete: 'Goal done' } satisfies Record<GoalPhase, string>

const Model = Schema.Struct({
  threadId: Schema.String,
  goal: Schema.NullOr(GoalRowFields),
  busy: Schema.Boolean,
  error: Schema.String,
  /** The objective being edited, or null while the row reads. */
  draft: Schema.NullOr(Schema.String),
  open: Schema.Boolean,
  /** The goal's newest event, read when the row opens and again on each change while it stays open. */
  last: Schema.NullOr(LastProgress),
  evidence: Schema.NullOr(Schema.String),
})

const Def = Html.component({ name: 'GoalRow', model: Model, message: GoalRowMessage, events: IslandEvents })

export const GoalRowNoDeps = Def.make({
  init: $ => $.set({ threadId: '', goal: null, busy: false, error: '', draft: null, open: false, last: null, evidence: null }).run(StartGoalRow.make()),
  subscriptions: ({ model }) => [model.threadId === '' ? false : Subscription.make('goal', model.threadId, watchGoal)],
  update: {
    Started: ($, { threadId }) => $.evolve({ threadId }),
    Watched: ($, { goal }) => {
      const next = $.evolve({ goal, busy: false })
      return goal === null || !$.model.open ? next : next.run(ReadGoalHistory.make({ id: goal.id }))
    },
    Folded: $ => {
      const goal = $.model.goal
      if ($.model.open || goal === null) return $.evolve({ open: false })
      return $.evolve({ open: true }).run(ReadGoalHistory.make({ id: goal.id }))
    },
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
    const stopped = goal.reason === null ? null : `${goal.reason.code}: ${spoken(goal.reason.message)}`
    const last = model.last === null ? null : `${spoken(model.last.detail === '' ? model.last.kind : model.last.detail)} · ${model.last.age}`
    // The event that stopped a goal is its last progress: the row says it once, there, with its age.
    const lastRepeatsStop = last !== null && goal.reason !== null && last.includes(spoken(goal.reason.message))
    return h.div
      .class(classes(stackCard, stackRow.card, styles.row))
      .attr('data-goal-row', goal.id)
      .attr('data-phase', goal.phase)
      .children(
        h.div.class(stackRow.line).children(
          h.button
            .attr('type', 'button')
            .class(stackRow.toggle)
            .attr('data-goal-action', 'fold')
            .attr('aria-expanded', model.open ? 'true' : 'false')
            .attr('aria-controls', bodyId)
            .attr('aria-label', model.open ? 'Fold the goal' : 'Unfold the goal')
            .on('click', GoalRowMessage.Folded())
            .children(h.span.class(stackIcons.chevron).attr('aria-hidden', 'true')),
          h.span.class(classes(stackRow.word, styles.word)).children(words[goal.phase]),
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
          h.span.class(styles.rounds).attr('data-goal-part', 'rounds').children(`${goal.rounds}/${goal.maxRounds}`),
          h.span.class(classes(styles.actions, phoneTargets)).children(
            editable &&
              (model.draft === null
                ? button({ part: 'edit', label: 'Edit the objective', icon: stackIcons.pencil, message: GoalRowMessage.StartedEdit() })
                : button({ part: 'save', label: 'Save the objective', icon: stackIcons.check, message: GoalRowMessage.Saved() })),
            editable &&
              goal.phase !== 'blocked' &&
              button({ part: 'stop', label: 'Stop the goal', icon: stackIcons.trash, message: GoalRowMessage.PressedStop() }),
            action !== null &&
              h.button
                .attr('type', 'button')
                .class(styles.action)
                .attr('data-goal-action', action)
                .attr('data-tip', `${action === 'pause' ? 'Pause' : 'Resume'} the goal`)
                .attr('disabled', model.busy ? '' : undefined)
                .on('click', GoalRowMessage.Toggled())
                .children(
                  h.span.class(action === 'pause' ? stackIcons.pause : stackIcons.play).attr('aria-hidden', 'true'),
                  h.span.class(srOnly).children(action === 'pause' ? 'Pause goal' : 'Resume goal'),
                ),
          ),
        ),
        model.open &&
          h.div
            .class(stackRow.body)
            .attr('id', bodyId)
            .attr('data-goal-part', 'body')
            .children(
              h.p.class(styles.whole).attr('data-goal-part', 'whole').children(goal.objective),
              h.p.class(stackRow.note).attr('data-goal-part', 'round').children(`Round ${goal.rounds} of ${goal.maxRounds}`),
              last !== null && h.p.class(stackRow.note).attr('data-goal-part', 'last').children(last),
              stopped !== null && !lastRepeatsStop && h.p.class(styles.whole).attr('data-goal-part', 'stopped').children(stopped),
              model.evidence !== null && h.p.class(styles.whole).attr('data-goal-part', 'evidence').children(model.evidence),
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
