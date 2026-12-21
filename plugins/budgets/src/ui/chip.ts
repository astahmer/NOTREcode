import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { runsWatch } from '@notrecode/runs/contracts'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { Effect, Schema, Stream } from 'effect'
import { amount } from '../amount.ts'
import { BudgetStatus, budgetsStatus } from '../contracts.ts'
import { SpendChanges } from './spend-changes.ts'

/**
 * The thread header's budget chip (a `thread.header` item at the place the shell's own chip held): the fullest budget a
 * call on this thread counts against, as a percent, from `budgets.status { thread }` (fullest first, the installation's,
 * the project's and the thread's own). Nothing draws while no budget covers the thread. A press opens Settings ›
 * Budgets, where the spend and the held runs are, as a usage meter in Linear or Vercel opens its billing page.
 *
 * It reads again on every committed model step and run state (`runs.watch`), and on every write Settings › Budgets makes
 * (`SpendChanges`).
 */

export const ChipMessage = UiSchema.TaggedEnum({
  Loaded: { fullest: Schema.NullOr(BudgetStatus) },
  Refresh: {},
  Pressed: {},
})

/** The fullest covering budget; none when the plugin cannot answer, so a chip never claims a spend it did not read. */
export class LoadChip extends Command.Service<LoadChip>()('budgets-chip/Load', { args: {}, success: ChipMessage, mode: 'switch' }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const thread = (yield* IslandParams).threadId ?? ''

      return () =>
        thread === ''
          ? Effect.succeed(ChipMessage.Loaded({ fullest: null }))
          : client.invoke(budgetsStatus, { thread }).pipe(
              Effect.map(statuses => ChipMessage.Loaded({ fullest: statuses[0] ?? null })),
              Effect.orElseSucceed(() => ChipMessage.Loaded({ fullest: null })),
            )
    }),
  )
}

/**
 * The press target: no box of its own, so the page's 44 px phone target (the header's rule for its buttons) grows it
 * without growing the chip drawn inside.
 */
const press = css.class({
  display: 'inline-flex',
  flex: 'none',
  alignItems: 'center',
  padding: 0,
  border: 0,
  backgroundColor: 'transparent',
  color: 'fg-muted',
  font: 'inherit',
  cursor: 'pointer',
  _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', borderRadius: 'md' },
})

/** The chip as the bar draws it: 28 px, a hairline, the percent; the state colours its line. */
const face = css.class({
  display: 'inline-flex',
  alignItems: 'center',
  boxSizing: 'border-box',
  height: '28px',
  paddingInline: 1,
  borderRadius: 'md',
  borderWidth: '1px',
  borderStyle: 'solid',
  borderColor: 'border',
  fontFamily: 'sans',
  fontSize: 'xs',
  fontVariantNumeric: 'tabular-nums',
  phone: { paddingInline: 0.75 },
  _hover: { backgroundColor: 'bg-hover', color: 'fg' },
  '&[data-state="unknown"]': { borderColor: 'border', color: 'fg-muted' },
  '&[data-state="alert"]': { borderColor: 'warning', color: 'fg' },
  '&[data-state="exhausted"]': { borderColor: 'danger', color: 'danger-ink' },
})

/** Spend lands with each model step a run commits; that, and every state a run reaches (a pause), reads again. */
const runSteps = Stream.unwrap(KernelClient.use(client => Effect.succeed(client.stream(runsWatch, { fromNow: true })))).pipe(
  Stream.filter(
    watched =>
      watched.event._tag === 'Lifecycle' ||
      (watched.event._tag === 'Activity' && watched.event.status === 'committed' && watched.event.name.endsWith(':model')),
  ),
  Stream.map(() => ChipMessage.Refresh()),
  Stream.catchCause(() => Stream.empty),
)

const Model = Schema.Struct({ fullest: Schema.NullOr(BudgetStatus) })

const Def = Html.component({ name: 'BudgetChip', model: Model, message: ChipMessage, events: IslandEvents })

export const BudgetChipNoDeps = Def.make({
  init: $ => $.set({ fullest: null }).run(LoadChip.make()),
  subscriptions: () => [
    Subscription.make('run-steps', runSteps),
    Subscription.make('spend-changes', SpendChanges.changes.pipe(Stream.map(() => ChipMessage.Refresh()))),
  ],
  update: {
    Loaded: ($, { fullest }) => $.set({ fullest }),
    Refresh: $ => $.run(LoadChip.make()),
    Pressed: $ => $.emit(IslandEvents.RunCommand({ command: 'panel.open', input: { kind: 'budgets' } })),
  },
  view: (h, model) => {
    const fullest = model.fullest
    if (fullest === null) return h.span.attr('data-budget-indicator', '').attr('hidden', '')
    const spend = `${amount(fullest.metric, fullest.spent)} of ${amount(fullest.metric, fullest.limit)} this ${fullest.window}`
    return h.button
      .attr('type', 'button')
      .attr('data-budget-indicator', fullest.id)
      .attr('data-state', fullest.state)
      .attr('aria-label', `Budget ${fullest.id}: ${fullest.percent}% used, ${spend}. Open Budgets`)
      .attr('data-tip', `Budget ${fullest.id}: ${spend}`)
      .attr('data-tip-side', 'bottom')
      .class(press)
      .on('click', ChipMessage.Pressed())
      .children(h.span.class(face).attr('data-state', fullest.state).children(`${fullest.percent}%`))
  },
})

/** The chip on Effect UI: its read takes this instance's thread (`local`), never a sibling tab's. */
export const BudgetChip = BudgetChipNoDeps.pipe(Component.provide([LoadChip.layer], { local: true }))

export default { component: BudgetChip, events: IslandEvents } satisfies IslandModule
