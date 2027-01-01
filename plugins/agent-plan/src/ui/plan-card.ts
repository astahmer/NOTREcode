import { Command, Component, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Button } from '@effect/ui-kit'
import { css } from '@notrecode/design/css'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { describeError } from '@notrecode/web-plugin/errors'
import { stepTrail } from '@notrecode/web-plugin/step-trail'
import { Effect, Option, Schema } from 'effect'
import { type PlanStatus, PlanView, todosGet } from '../contracts.ts'

/**
 * DSH's plan card, in the transcript under the plan's own tool row (`timeline.card:todos.write`): the steps of the
 * thread's plan as flat rows — a status glyph, the step's title, and how long it took on the right — with the step in
 * flight in the foreground and the done ones muted. dshfiles drew it as a `ToolCard` with a `StepTrail` inside
 * (`@dshfiles/agent-plan` 0.1.0 `src/plan-card.tsx` + `src/plan-steps.tsx`, MIT); the port keeps DSH's one header row
 * ("Plan · Step 4 of 4 · the step in flight", the count right) but draws it itself, so the timeline's generic tool row is
 * hidden for this tool (`ToolView.row = 'hidden'`): one line, no band, no second "Plan".
 *
 * Three improvements over the reference, each on purpose:
 *
 * 1. the row's current step is the only highlighted one (DSH highlights nothing; its trail relies on the glyph alone),
 *    and a finished plan highlights nothing;
 * 2. a plan longer than six steps folds to a six-row window around the step in flight with one "Show all N steps" button
 *    (44 px on a phone), where DSH draws every row of a plan that may hold 50;
 * 3. the glyph is a masked outline (`StepGlyph`'s three states, 14 px), not a text character, so the three states keep
 *    their box and their meaning in both schemes.
 *
 * The card draws the plan **this call wrote**, decoded from the call's own result (`timeline.card` passes the call like the
 * row body: `input`, `output`, `isError`), so a thread that rewrote its plan shows each write's plan where it happened
 * instead of the latest one repeated under every row. A call with no result yet (one still running) or a result the
 * contract does not read falls back to `todos.get` for the thread, read once at mount and again when a person expands the
 * fold. It never polls. A thread without a plan draws nothing; a failed read keeps its seat as a quiet retry that says why.
 */

/** The rendering model, pure and testable (`test/plan-card-rows.test.ts`): the plan a read answered → the rows it draws. */
export interface PlanRow {
  /** 0-based seat in the plan: the row's key and its "Step N". */
  readonly index: number
  readonly label: string
  readonly status: PlanStatus
  /** The step in flight: the only row in the foreground, the only one with `aria-current`. */
  readonly current: boolean
  /** How long it took, or has been running at read time; null for a step that never started (an empty seat, never "0ms"). */
  readonly durationMs: number | null
}

/** The rows a long plan folds to, and how many it kept back behind the expand. */
export interface PlanFold {
  readonly rows: ReadonlyArray<PlanRow>
  readonly hidden: number
}

/** The card's pure model: the plan (from `todos.get`, or from a call's own result) → the rows the island draws. */
export class PlanCardModel {
  static readonly rows = (input: { readonly plan: PlanView }): ReadonlyArray<PlanRow> =>
    input.plan.steps.map((step, index) => ({
      index,
      label: step.content,
      status: step.status,
      // A pending step can be the plan's "current" (the next one to do): it is highlighted only once it is in progress,
      // so a plan written before the work starts highlights nothing rather than promising a step.
      current: step.status === 'in_progress',
      durationMs: step.elapsedMs,
    }))

  /**
   * A long plan folds to `limit` rows around the step in flight: the reader sees where the work is, not a wall of
   * finished steps. `all` is the person's expand, and hides nothing else. A plan with no step in flight shows its first
   * rows.
   */
  static readonly window = (input: { readonly rows: ReadonlyArray<PlanRow>; readonly limit: number; readonly all: boolean }): PlanFold => {
    const { rows, limit, all } = input
    if (all || rows.length <= limit) return { rows, hidden: 0 }
    const active = rows.findIndex(row => row.current)
    const anchor = active < 0 ? 0 : active
    const start = Math.min(Math.max(0, anchor - Math.floor(limit / 2)), rows.length - limit)
    const shown = rows.slice(start, start + limit)
    return { rows: shown, hidden: rows.length - shown.length }
  }

  /** The plan a call's own result recorded, decoded with the operation's contract; no result, or unreadable text, is none. */
  static readonly snapshot = (input: { readonly output: string; readonly isError: boolean }): PlanView | undefined =>
    input.isError || input.output === '' ? undefined : Option.getOrUndefined(Schema.decodeUnknownOption(Schema.fromJsonString(PlanView))(input.output))
}

export const PlanCardMessage = UiSchema.TaggedEnum({
  Loaded: { plan: PlanView, snapshot: Schema.Boolean },
  /** A read this page may not make, or a server that does not serve the plugin: the card becomes its retry. */
  Failed: { message: Schema.String },
  Retried: {},
  /** The person's expand of a folded plan: it reads the plan again, because the turn moves it. */
  Toggled: {},
})

/** `todos.get` for the thread this slot item was mounted on: once at mount, again on an expand. */
export class LoadCard extends Command.Service<LoadCard>()('plan-card/Load', {
  args: {},
  success: PlanCardMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const params = yield* IslandParams
      const threadId = params['threadId'] ?? ''
      // The call this card sits under already holds the plan it wrote: no read, and no later state under an older row.
      const snapshot = PlanCardModel.snapshot({ output: params['output'] ?? '', isError: params['isError'] === 'true' })

      return () =>
        snapshot === undefined
          ? threadId === ''
            ? // The new-thread page has no thread yet, so it has no plan: nothing to draw, never a failed read.
              Effect.succeed(
                PlanCardMessage.Loaded({
                  plan: { threadId: '', writes: 0, updatedAt: null, label: 'No plan', total: 0, completed: 0, current: null, done: false, steps: [] },
                  snapshot: false,
                }),
              )
            : client.invoke(todosGet, { threadId }).pipe(
                Effect.match({
                  onSuccess: plan => PlanCardMessage.Loaded({ plan, snapshot: false }),
                  onFailure: error => PlanCardMessage.Failed({ message: `The plan could not be read (${describeError(error)}). Press to retry.` }),
                }),
              )
          : Effect.succeed(PlanCardMessage.Loaded({ plan: snapshot, snapshot: true }))
    }),
  )
}

/** How many steps the card shows at rest: DSH's trail keeps a card to its own height, a plan here may hold 50 steps. */
const foldAt = 6

const statusWords = { completed: 'done', in_progress: 'in progress', pending: 'pending' } as const

/**
 * The card's own seat and header. The row is a three-column grid (glyph, title, time) rather than a flex line, so a title
 * that wraps at 390 px keeps its glyph on the first line and the time on that same line in a fixed right column (52 px,
 * never a line break); the hairline between two glyphs (border-strong) is the sequence DSH's trail reads as, and it runs
 * glyph-bottom to next glyph-top so it follows any row height.
 */
const styles = {
  card: stepTrail.card,
  list: stepTrail.list,
  control: stepTrail.control,
  glyph: stepTrail.glyph,
  pending: stepTrail.pending,
  current: stepTrail.current,
  row: css.class({
    position: 'relative',
    display: 'grid',
    gridTemplateColumns: '14px minmax(0, 1fr) auto',
    columnGap: 1,
    alignItems: 'start',
    minHeight: '24px',
    fontSize: 'sm',
    lineHeight: 'snug',
    color: 'fg-muted',
    // A phone aligns the time to the first line's baseline, so a wrapped title leaves it at the top, not centred.
    phone: { alignItems: 'baseline', minHeight: '32px', gridTemplateColumns: '14px minmax(0, 1fr) 52px' },
    // The sequence: a hairline from this glyph to the next one, at the glyph's centre.
    '&:not(:last-child)::after': {
      content: '""',
      position: 'absolute',
      left: '6.5px',
      top: '16px',
      bottom: '-2px',
      width: '1px',
      backgroundColor: 'border-strong',
    },
  }),
  // The glyph and the time sit on the row's first text line: 2 px of a 14 px glyph centres it in an 18 px line box.
  glyphSeat: css.class({ alignSelf: 'start', marginBlockStart: '2px' }),
  // The mask art leaves a 24-viewBox disc at 75 % of the 14 px seat; scale it up so the glyph itself reads 14 px, like
  // DSH's discs (a transform, so the row's layout stays put).
  glyphScale: css.class({ transform: 'scale(1.3)' }),
  glyphCurrent: css.class({ color: 'fg' }),
  label: css.class({ minWidth: 0, overflowWrap: 'anywhere' }),
  duration: css.class({
    marginBlockStart: '2px',
    fontFamily: 'mono',
    fontSize: '2xs',
    fontVariantNumeric: 'tabular-nums',
    color: 'fg-subtle',
    textAlign: 'end',
    whiteSpace: 'nowrap',
    phone: { marginBlockStart: 0 },
  }),
  /** DSH's one header row on the tool's own line (the generic tool row is hidden for this tool): no band, no frame. */
  header: css.class({ display: 'flex', alignItems: 'baseline', gap: 0.5, minHeight: '24px', fontSize: 'sm', lineHeight: 'snug', fontFamily: 'sans' }),
  headerLine: css.class({ flex: '1 1 0', minWidth: 0, overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis', color: 'fg' }),
  headerName: css.class({ color: 'fg' }),
  headerMeta: css.class({ color: 'fg-muted' }),
  headerCurrent: css.class({ color: 'fg', fontWeight: 'medium' }),
  headerCount: css.class({ flex: 'none', marginInlineStart: 'auto', color: 'fg-muted', fontSize: 'xs', fontVariantNumeric: 'tabular-nums' }),
}

const PlanCardState = Schema.Struct({
  /** What the call's own result answered, else what the last read answered; `null` before the first one and on a failure. */
  plan: Schema.NullOr(PlanView),
  open: Schema.Boolean,
  error: Schema.String,
  /** The plan came from this call's result, so it is fixed: an expand only opens rows and never reads again. */
  snapshot: Schema.Boolean,
})

const PlanCardDef = Html.component({ name: 'PlanCard', model: PlanCardState, message: PlanCardMessage, events: IslandEvents })

export const PlanCardNoDeps = PlanCardDef.make({
  init: $ => $.set({ plan: null, open: false, error: '', snapshot: false }).run(LoadCard.make()),
  update: {
    Loaded: ($, { plan, snapshot }) => $.evolve({ plan, error: '', snapshot }),
    Failed: ($, { message }) => $.evolve({ error: message }),
    Retried: $ => $.run(LoadCard.make()),
    // A live plan is read again on an expand (the turn moves it); a call's own plan is fixed, so folding only opens rows.
    Toggled: $ => ($.model.open ? $.evolve({ open: false }) : $.model.snapshot ? $.evolve({ open: true }) : $.evolve({ open: true }).run(LoadCard.make())),
  },
  view: (h, model) => {
    // Nothing to draw: the thread has no plan yet, or was never written one. A failed read stays below as its retry.
    if (model.plan === null && model.error === '') return h.span.attr('data-agent-plan', 'loading').attr('hidden', '')
    if (model.plan !== null && model.plan.total === 0) return h.span.attr('data-agent-plan', 'empty').attr('hidden', '')
    if (model.plan === null)
      return h.div
        .attr('data-agent-plan', 'failed')
        .class(styles.card)
        .children(
          Button(h, { onPress: PlanCardMessage.Retried() })
            .attr('data-agent-plan-action', 'retry')
            .attr('data-tip', model.error)
            .class(styles.control)
            .children('Plan unavailable — retry'),
        )
    const plan = model.plan
    const folded = PlanCardModel.window({ rows: PlanCardModel.rows({ plan }), limit: foldAt, all: model.open })
    // DSH's header names the step in flight; a finished plan has none, so its label ("4 of 4 done") stands alone.
    const currentTitle = plan.current === null ? '' : (plan.steps[plan.current - 1]?.content ?? '')
    const glyphClass = (row: PlanRow): string =>
      [
        row.status === 'completed' ? stepTrail.glyph.checked : styles.glyph[row.status],
        row.status === 'pending' ? styles.pending : '',
        row.current ? styles.glyphCurrent : '',
        styles.glyphSeat,
        styles.glyphScale,
      ]
        .filter(part => part !== '')
        .join(' ')
    return h.div
      .attr('data-agent-plan', 'card')
      .attr('data-plan-done', plan.done ? '' : undefined)
      .class(styles.card)
      .children(
        h.div
          .class(styles.header)
          .attr('data-plan-header', '')
          .children(
            h.span
              .class(styles.headerLine)
              .children(
                h.span.class(styles.headerName).children('Plan'),
                h.span.class(styles.headerMeta).children(` · ${plan.label}${currentTitle === '' ? '' : ' · '}`),
                ...(currentTitle === '' ? [] : [h.span.class(styles.headerCurrent).children(currentTitle)]),
              ),
            h.span
              .class(styles.headerCount)
              .attr('data-plan-count', '')
              .children(`${String(plan.completed)}/${String(plan.total)}`),
          ),
        h.ol
          .class(styles.list)
          .attr('aria-label', 'Plan steps')
          .children(
            ...folded.rows.map(row =>
              h.li
                .key(String(row.index))
                .attr('data-status', row.status)
                .attr('data-current', row.current ? '' : undefined)
                .attr('aria-current', row.current ? 'step' : undefined)
                // Its own name, so a screen reader hears "Step 2: Fix it, in progress" and not three bare glyphs.
                .attr('aria-label', `Step ${String(row.index + 1)}: ${row.label}, ${statusWords[row.status]}`)
                .class(styles.row)
                .children(
                  h.span().class(glyphClass(row)).attr('aria-hidden', 'true'),
                  h.span
                    .class(row.current ? `${styles.label} ${styles.current}` : styles.label)
                    .attr('data-step', String(row.index))
                    .children(row.label),
                  // A step that never started has no time to show: the empty seat says nothing rather than "0ms".
                  row.durationMs === null
                    ? []
                    : h.span
                        .class(styles.duration)
                        .attr('data-duration', '')
                        .children(TextKit.duration({ millis: row.durationMs })),
                ),
            ),
          ),
        // A folded plan says how many rows it kept back; opening reads the plan again, folding back reads nothing.
        plan.total <= foldAt
          ? []
          : Button(h, { onPress: PlanCardMessage.Toggled() })
              .attr('data-agent-plan-action', 'fold')
              .attr('aria-expanded', model.open ? 'true' : 'false')
              .class(styles.control)
              .children(model.open ? 'Show fewer steps' : `Show all ${String(plan.total)} steps`),
        // A read that failed after a plan was drawn keeps the rows and says why they may be out of date.
        model.error === ''
          ? []
          : Button(h, { onPress: PlanCardMessage.Retried() })
              .attr('data-agent-plan-action', 'retry')
              .attr('data-tip', model.error)
              .class(styles.control)
              .children('Plan may be out of date — retry'),
      )
  },
})

/** The card on Effect UI: its read takes this instance's thread (`local`), never a sibling island's. */
export const PlanCard = PlanCardNoDeps.pipe(Component.provide([LoadCard.layer], { local: true }))

/** What the card tells the shell: the one upward event an island has (`effect-ui/island.ts`). */
export const PlanCardEvents = IslandEvents

export default { component: PlanCard, events: PlanCardEvents } satisfies IslandModule
