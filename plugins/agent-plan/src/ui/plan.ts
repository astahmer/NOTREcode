import { Command, Component, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Button } from '@effect/ui-kit'
import { css } from '@notrecode/design/css'
import { IslandEvents, IslandParams, type IslandModule } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { describeError } from '@notrecode/web-plugin/errors'
import { stackDivided } from '@notrecode/web-plugin/stack-card'
import { Effect, Schema } from 'effect'
import { PlanView, todosGet } from '../contracts.ts'
import { TextKit } from '@notrecode/runtime-contracts/text'

/**
 * The plan's pinned step in the composer's dock (`thread.composer.dock`): "Step 2 of 5 · Fix the rounding bug · 12s",
 * opening the whole plan with a glyph and how long each step took. It replaces `ui/pinned-step.js`, a v1 module loaded
 * from the plugin's `ui/` folder on the deprecation host (plans/17 DC5): the chip is an Effect UI island now, so it is
 * part of the page's own tree, styled by YumCSS and drawn from the plugin's `./ui/plan` export.
 *
 * It reads the thread it was given (`todos.get`), once when it starts and again each time it opens, and never polls: a
 * plan is written by the turn, and reopening is what a person does to see it move. Two instances are two threads (the
 * shell keys a slot item by panel and thread), so one never shows the other's plan.
 */

export const PlanStepMessage = UiSchema.TaggedEnum({
  Loaded: { plan: PlanView },
  /** A read this page may not make, or a server that does not serve the plugin: the chip becomes its retry. */
  Failed: { message: Schema.String },
  /** A press on the retry: it reads the plan again, and never toggles a list it did not open. */
  Retried: {},
  Clicked: {},
})

/** `todos.get` for the thread this slot item was mounted on: once at mount, again on each open. */
export class LoadPlan extends Command.Service<LoadPlan>()('plan-step/LoadPlan', {
  args: {},
  success: PlanStepMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const params = yield* IslandParams

      const threadId = params['threadId'] ?? ''
      return () =>
        threadId === ''
          ? // The new-thread page has no thread yet, so it has no plan: nothing to pin, never a failed read.
            Effect.succeed(
              PlanStepMessage.Loaded({
                plan: { threadId: '', writes: 0, updatedAt: null, label: 'No plan', total: 0, completed: 0, current: null, done: false, steps: [] },
              }),
            )
          : client.invoke(todosGet, { threadId }).pipe(
              Effect.match({
                onSuccess: plan => PlanStepMessage.Loaded({ plan }),
                onFailure: error => PlanStepMessage.Failed({ message: `The plan could not be read (${describeError(error)}). Click to retry.` }),
              }),
            )
    }),
  )
}

const glyph = { completed: '✓', in_progress: '●', pending: '○' } as const
const statusLabel = { completed: 'done', in_progress: 'in progress', pending: 'pending' } as const

const styles = {
  // A row of the composer's dock (DSH's todo panel), not a floating pill: the list opens in place and pushes the card down.
  wrap: css.class({ display: 'flex', flexDirection: 'column', minWidth: 0 }),
  chip: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    boxSizing: 'border-box',
    width: '100%',
    minHeight: '32px',
    paddingInline: 1.5,
    border: 0,
    borderRadius: 'md',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    fontFamily: 'sans',
    fontSize: 'sm',
    lineHeight: 'snug',
    textAlign: 'left',
    whiteSpace: 'nowrap',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    phone: { minHeight: '44px' },
    // The disclosure mark, drawn rather than written: the button's text stays the plan's words.
    '&::after': { content: '"▸"', marginLeft: 'auto', paddingLeft: 1, fontSize: 'xs', color: 'fg-subtle' },
    '&[aria-expanded="true"]::after': { content: '"▾"' },
  }),
  label: css.class({ flex: 'none', color: 'fg' }),
  detail: css.class({ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' }),
  list: css.class({
    boxSizing: 'border-box',
    margin: 0,
    paddingBlock: 0.5,
    paddingLeft: 4,
    paddingRight: 1.5,
    maxHeight: '40vh',
    overflowY: 'auto',
    display: 'flex',
    flexDirection: 'column',
    listStyle: 'none',
    color: 'fg',
  }),
  // A seat, not a control: a step is read, never clicked, and a phone still reads it at 44 px.
  row: css.class({
    display: 'flex',
    alignItems: 'baseline',
    gap: 1,
    minHeight: '24px',
    fontSize: 'sm',
    phone: { minHeight: '44px', alignItems: 'center' },
  }),
  status: css.class({ flex: '0 0 auto', width: '12px', color: 'fg-muted' }),
  content: css.class({ flex: '1 1 0px', minWidth: 0, overflowWrap: 'anywhere' }),
  contentDone: css.class({ flex: '1 1 0px', minWidth: 0, color: 'fg-muted', textDecoration: 'line-through', overflowWrap: 'anywhere' }),
  elapsed: css.class({ flex: '0 0 auto', fontFamily: 'mono', fontSize: '2xs', color: 'fg-muted' }),
  retry: css.class({ fontSize: 'sm', color: 'fg-muted' }),
}

const PlanStepModel = Schema.Struct({
  /** What the last read answered; `null` before the first one and after a thread this header was not given. */
  plan: Schema.NullOr(PlanView),
  open: Schema.Boolean,
  /** Why the last read failed, shown in the chip's title and, when there is no plan, as its label. */
  error: Schema.String,
})

/** The step in flight, or nothing once every step is done. */
const activeStep = (plan: PlanView) => (plan.current === null ? undefined : plan.steps[plan.current - 1])

const chipText = (model: typeof PlanStepModel.Type): string => {
  if (model.plan === null) return model.error === '' ? 'Plan' : 'Plan unavailable — retry'
  const step = activeStep(model.plan)
  return [model.plan.label, step?.content, step === undefined || step.elapsedMs === null ? '' : TextKit.duration({ millis: step.elapsedMs })]
    .filter(part => part !== '' && part !== undefined)
    .join(' · ')
}

const PlanStepDef = Html.component({ name: 'PlanStep', model: PlanStepModel, message: PlanStepMessage, events: IslandEvents })

export const PlanStepNoDeps = PlanStepDef.make({
  // One read at mount: from then on a person's open is the only thing that asks again, so the chip costs no timer.
  init: $ => $.set({ plan: null, open: false, error: '' }).run(LoadPlan.make()),
  update: {
    Loaded: ($, { plan }) => $.evolve({ plan, error: '' }),
    Failed: ($, { message }) => $.evolve({ error: message }),
    // A retry reads the plan whatever it is showing: a failure that kept the plan is not a list to close.
    Retried: $ => $.run(LoadPlan.make()),
    // Opening re-reads the plan, because the turn moves it; closing reloads nothing, so the chip is quiet on a close.
    Clicked: $ => ($.model.open ? $.evolve({ open: false }) : $.evolve({ open: true }).run(LoadPlan.make())),
  },
  view: (h, model) => {
    // Nothing to pin: no plan yet for this thread, or every step done and the list closed. A failed read is never
    // silent — it is the retry below — so a person can tell "no plan" from "could not read it".
    if (model.plan !== null && (model.plan.total === 0 || (model.plan.done && !model.open))) return h.span.attr('data-agent-plan', 'empty').attr('hidden', '')
    if (model.plan === null && model.error === '') return h.span.attr('data-agent-plan', 'loading').attr('hidden', '')
    if (model.plan === null)
      return h.div
        .attr('data-agent-plan', 'pinned')
        .class(styles.wrap, stackDivided)
        .children(
          Button(h, { onPress: PlanStepMessage.Retried() })
            .attr('data-agent-plan-action', 'retry')
            .attr('data-tip', model.error)
            .class(styles.chip, styles.retry)
            .children('Plan unavailable — retry'),
        )
    const plan = model.plan
    const step = activeStep(plan)
    return h.div
      .attr('data-agent-plan', 'pinned')
      .class(styles.wrap, stackDivided)
      .children(
        Button(h, { onPress: PlanStepMessage.Clicked() })
          .attr('aria-expanded', model.open ? 'true' : 'false')
          .attr('aria-label', `Plan: ${chipText(model)}`)
          .attr('data-tip', chipText(model))
          .class(styles.chip)
          .children(
            h.span.class(styles.label).children(model.plan.label),
            step === undefined
              ? []
              : h.span
                  .class(styles.detail)
                  .children(` · ${step.content}${step.elapsedMs === null ? '' : ` · ${TextKit.duration({ millis: step.elapsedMs })}`}`),
          ),
        // The plan read once survives a failed refresh, and the retry beside it says why it may be out of date.
        model.error === ''
          ? []
          : Button(h, { onPress: PlanStepMessage.Retried() })
              .attr('data-agent-plan-action', 'retry')
              .attr('data-tip', model.error)
              .class(styles.chip, styles.retry)
              .children('Plan may be out of date — retry'),
        model.open
          ? h.ol
              .class(styles.list)
              .attr('aria-label', 'Plan steps')
              .children(
                ...plan.steps.map((each, index) =>
                  h.li
                    .key(String(index))
                    .attr('data-status', each.status)
                    .attr('data-current', each === step ? '' : undefined)
                    .class(styles.row)
                    .children(
                      h.span.class(styles.status).attr('aria-label', statusLabel[each.status]).children(glyph[each.status]),
                      h.span.class(each.status === 'completed' ? styles.contentDone : styles.content).children(each.content),
                      // A step that never started has no time to show: an empty seat says nothing rather than "0s".
                      each.elapsedMs === null
                        ? []
                        : h.span
                            .class(styles.elapsed)
                            .attr('data-elapsed', '')
                            .children(TextKit.duration({ millis: each.elapsedMs })),
                    ),
                ),
              )
          : [],
      )
  },
})

/** The chip on Effect UI: every read goes through the page's own connection, as the kernel checks it. */
export const PlanStep = PlanStepNoDeps.pipe(Component.provide([LoadPlan.layer], { local: true }))

/** What the chip tells the shell: the one upward event an island has (`effect-ui/island.ts`). */
export const PlanStepEvents = IslandEvents

export default { component: PlanStep, events: PlanStepEvents } satisfies IslandModule
