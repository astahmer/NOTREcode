import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { PreviewCard } from '@effect/ui-kit'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { cardTabs } from '@notrecode/web-plugin/card-tabs'
import { isNotExposed, KernelClient } from '@notrecode/web-plugin/client'
import { classes, inlineError, phoneTargets, truncate } from '@notrecode/web-plugin/design'
import { describeError } from '@notrecode/web-plugin/errors'
import { hoverCard } from '@notrecode/web-plugin/hover-card'
import { HoverIntent, hoverIntent, LeftAt } from '@notrecode/web-plugin/hover-intent'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { PageVisibility } from '@notrecode/web-plugin/visibility'
import { Clock, Effect, Queue, Schema, Stream } from 'effect'
import { Fire, ListedTrigger, triggersDisable, triggersRunNow, triggersHistory, triggersList } from '../contracts.ts'
import { AutomationLines } from './automation-lines.ts'

/**
 * The Automations card's body in the thread's context column (`context.card:triggers.automations`, owner 2026-12-18,
 * research/context-card-tabs-2026-12-18.md): three quiet tabs over the triggers that wake this thread (`triggers.list`)
 * and their fires (`triggers.history` by thread). Active, the default, lists the armed ones soonest first with Run now
 * and Cancel; All adds the disabled ones, muted and without buttons; Past runs is the thread's fires newest first, one
 * line each, and More opens the Triggers panel. Pressing a row opens that trigger in the Triggers panel. Resting the
 * pointer on an automation, or focusing it from the keyboard, opens a hover card beside it (`automation-lines.ts`): when
 * it fires next, what it watches, how often it fired, its last fires and who made it. A phone has no hover: its press
 * opens the panel. The tab picked sticks per thread for the page's life.
 */

const View = Schema.Literals(['active', 'all', 'past'])
type View = typeof View.Type

export const AutomationsCardMessage = UiSchema.TaggedEnum({
  Started: { threadId: Schema.String },
  Loaded: { triggers: Schema.Array(ListedTrigger), fires: Schema.Array(Fire), now: Schema.Number },
  Failed: { message: Schema.String },
  Refresh: {},
  SelectedView: { view: View },
  Opened: { triggerId: Schema.String },
  OpenedAll: {},
  RanNow: { id: Schema.String },
  Cancelled: { id: Schema.String },
  HoverCapable: { yes: Schema.Boolean },
  Pointed: { id: Schema.String },
  Focused: { id: Schema.String },
  Left: { id: Schema.String, at: LeftAt },
  Rested: { id: Schema.String },
  ClosedCard: {},
})
type AutomationsCardMessage = typeof AutomationsCardMessage.Type

/** The fires the thread's Past runs tab shows before More, and how many the read takes for the hover cards too. */
const pastShown = 8
const firesRead = 50

const viewByThread = new Map<string, View>()
/** The last read of each thread's automations: a card drawn again (expanded, the thread reopened) shows them before it reads. */
const readByThread = new Map<string, Pick<typeof Model.Type, 'triggers' | 'fires' | 'now'>>()

const load = (client: KernelClient['Service'], threadId: string) =>
  Effect.gen(function* () {
    const [triggers, fires] = yield* Effect.all([client.invoke(triggersList, { threadId }), client.invoke(triggersHistory, { threadId, limit: firesRead })], {
      concurrency: 'unbounded',
    })
    const now = yield* Clock.currentTimeMillis

    return AutomationsCardMessage.Loaded({ triggers: [...triggers], fires: [...fires], now })
  }).pipe(
    Effect.catch(error =>
      Effect.succeed(
        isNotExposed(error)
          ? AutomationsCardMessage.Loaded({ triggers: [], fires: [], now: 0 })
          : AutomationsCardMessage.Failed({ message: `Could not read the triggers: ${describeError(error)}` }),
      ),
    ),
  )

export class StartAutomations extends Command.Service<StartAutomations>()('automations-card/Start', { args: {}, success: AutomationsCardMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const threadId = (yield* IslandParams).threadId ?? ''

      return () => Effect.succeed(AutomationsCardMessage.Started({ threadId }))
    }),
  )
}

export class LoadAutomations extends Command.Service<LoadAutomations>()('automations-card/Load', {
  args: { threadId: Schema.String },
  success: AutomationsCardMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ threadId }) => load(client, threadId)
    }),
  )
}

/** Run now fires it once and keeps it armed (`triggers.runNow`); Cancel disarms it (`triggers.disable`). Then reads again. */
export class ActOnAutomation extends Command.Service<ActOnAutomation>()('automations-card/Act', {
  args: { threadId: Schema.String, id: Schema.String, act: Schema.Literals(['run', 'cancel']) },
  success: AutomationsCardMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ threadId, id, act }) =>
        (act === 'run'
          ? Effect.asVoid(client.invoke(triggersRunNow, { id, summary: 'run now from the thread' }))
          : Effect.asVoid(client.invoke(triggersDisable, { id }))
        ).pipe(
          Effect.andThen(load(client, threadId)),
          Effect.catch(error =>
            Effect.succeed(AutomationsCardMessage.Failed({ message: `Could not ${act === 'run' ? 'run' : 'disable'} it: ${describeError(error)}` })),
          ),
        )
    }),
  )
}

const polls = PageVisibility.poll('30 seconds').pipe(Stream.map(() => AutomationsCardMessage.Refresh()))

/** Whether this device has a pointer that hovers, emitted at once and on change: a phone's press opens the panel instead. */
const hoverCapable = Stream.callback<AutomationsCardMessage>(queue =>
  Effect.gen(function* () {
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        const media = globalThis.matchMedia?.('(hover: hover) and (pointer: fine)')
        if (media === undefined) return () => {}
        const emit = () => Queue.offerUnsafe(queue, AutomationsCardMessage.HoverCapable({ yes: media.matches }))
        emit()
        media.addEventListener('change', emit)
        return () => media.removeEventListener('change', emit)
      }),
      unsubscribe => Effect.sync(unsubscribe),
    )
    return yield* Effect.never
  }),
)

/** The prompt in two lines at most, the rest behind the panel. */
const clampTwo = { display: '-webkit-box', WebkitBoxOrient: 'vertical', WebkitLineClamp: '2', overflow: 'hidden', fontSize: 'sm' } as const

const styles = {
  card: css.class({ display: 'flex', flexDirection: 'column', gap: 0.5, minWidth: 0 }),
  rows: css.class({ display: 'flex', flexDirection: 'column', minWidth: 0 }),
  row: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 0.5,
    minWidth: 0,
    minHeight: '28px',
    paddingInlineEnd: '4px',
    borderRadius: 'sm',
    _hover: { backgroundColor: 'bg-hover' },
    '&[data-enabled="false"]': { color: 'fg-muted' },
  }),
  open: css.class({
    display: 'flex',
    flex: 1,
    alignItems: 'center',
    gap: 1,
    minWidth: 0,
    minHeight: '28px',
    paddingInline: 1,
    border: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'inherit',
    font: 'inherit',
    fontSize: 'sm',
    textAlign: 'start',
    cursor: 'pointer',
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '-2px' },
  }),
  glyph: css.class({ flex: 'none', color: 'fg-subtle' }),
  title: css.class({ flex: 1, minWidth: 0 }),
  /** A watcher's line ("landing verdict for l-…") can outgrow the row: it shortens before the title does (owner 2026-12-19). */
  when: css.class({ flex: '0 1 auto', minWidth: 0, maxWidth: '50%', color: 'fg-subtle', fontSize: 'xs', fontVariantNumeric: 'tabular-nums' }),
  outcome: css.class({
    flex: 'none',
    width: '12px',
    color: 'fg-subtle',
    textAlign: 'center',
    '&[data-outcome-glyph="✓"]': { color: 'success-ink' },
    '&[data-outcome-glyph="✗"]': { color: 'danger-ink' },
  }),
  action: css.class({
    flex: 'none',
    minHeight: '24px',
    paddingInline: 0.75,
    border: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-subtle',
    font: 'inherit',
    fontSize: 'xs',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus' },
  }),
  more: css.class({
    alignSelf: 'flex-start',
    marginLeft: 1,
    paddingBlock: 0.25,
    paddingInline: 1,
    border: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    font: 'inherit',
    fontSize: 'xs',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus' },
  }),
  empty: css.class({ marginInline: 1, color: 'fg-muted', fontSize: 'xs' }),
  cardTitle: css.class(clampTwo),
}

const Model = Schema.Struct({
  threadId: Schema.String,
  triggers: Schema.Array(ListedTrigger),
  fires: Schema.Array(Fire),
  now: Schema.Number,
  error: Schema.String,
  view: View,
  hover: HoverIntent,
  canHover: Schema.Boolean,
})

/** The armed ones first, soonest fire first, those with no upcoming fire after them. */
const bySoonest = (triggers: ReadonlyArray<ListedTrigger>) =>
  triggers.toSorted(
    (left, right) => Number(!left.enabled) - Number(!right.enabled) || (left.nextAt ?? Number.MAX_SAFE_INTEGER) - (right.nextAt ?? Number.MAX_SAFE_INTEGER),
  )

/** Read at the card's own `now`, never the stored summary's raw instant: a one-shot that fired says when it did. */
const whenOf = ({ trigger, now }: { readonly trigger: ListedTrigger; readonly now: number }) => {
  if (!trigger.enabled) return { text: 'Disabled', at: null }
  if (trigger.nextAt !== null) return { text: TextKit.until({ now, at: trigger.nextAt }), at: trigger.nextAt }
  if (trigger.once && trigger.lastFiredAt !== null)
    return { text: `ran ${TextKit.age({ now, at: trigger.lastFiredAt, style: 'detail' })}`, at: trigger.lastFiredAt }
  return { text: trigger.summary, at: null }
}

const Def = Html.component({ name: 'AutomationsCard', model: Model, message: AutomationsCardMessage, events: IslandEvents })

export const AutomationsCardNoDeps = Def.make({
  init: $ =>
    $.set({ threadId: '', triggers: [], fires: [], now: 0, error: '', view: 'active', hover: hoverIntent.idle, canHover: false }).run(StartAutomations.make()),
  update: {
    Started: ($, { threadId }) => {
      const read = readByThread.get(threadId)
      const next = $.evolve({
        threadId,
        view: viewByThread.get(threadId) ?? 'active',
        ...(read === undefined ? {} : { triggers: read.triggers, fires: read.fires, now: read.now }),
      })
      return threadId === '' ? next : next.run(LoadAutomations.make({ threadId }))
    },
    Loaded: ($, { triggers, fires, now }) => {
      if ($.model.threadId !== '') readByThread.set($.model.threadId, { triggers, fires, now })
      return $.evolve({ triggers, fires, now, error: '' })
    },
    Failed: ($, { message }) => $.evolve({ error: message }),
    Refresh: $ => ($.model.threadId === '' ? $ : $.run(LoadAutomations.make({ threadId: $.model.threadId }))),
    SelectedView: ($, { view }) => {
      viewByThread.set($.model.threadId, view)
      return $.evolve({ view, hover: hoverIntent.closed() })
    },
    Opened: ($, { triggerId }) => $.evolve({ hover: hoverIntent.closed() }).emit(IslandEvents.OpenPanel({ kind: 'triggers', params: { triggerId } })),
    OpenedAll: $ => $.emit(IslandEvents.OpenPanel({ kind: 'triggers', params: {} })),
    RanNow: ($, { id }) => $.run(ActOnAutomation.make({ threadId: $.model.threadId, id, act: 'run' })),
    Cancelled: ($, { id }) => $.run(ActOnAutomation.make({ threadId: $.model.threadId, id, act: 'cancel' })),
    HoverCapable: ($, { yes }) => $.evolve({ canHover: yes }),
    Pointed: ($, { id }) => ($.model.canHover ? $.evolve({ hover: hoverIntent.pointed($.model.hover, id) }) : $),
    Focused: ($, { id }) => $.evolve({ hover: hoverIntent.focused(id) }),
    Left: ($, { id, at }) => $.evolve({ hover: hoverIntent.left($.model.hover, id, at) }),
    Rested: ($, { id }) => $.evolve({ hover: hoverIntent.rested($.model.hover, id) }),
    ClosedCard: $ => $.evolve({ hover: hoverIntent.closed() }),
  },
  subscriptions: ({ model }) => [
    Subscription.make('poll', polls),
    Subscription.make('hover-capable', hoverCapable),
    ...hoverIntent.subscriptions({
      key: 'automation',
      state: model.hover,
      card: '[data-automation-card]',
      rested: id => AutomationsCardMessage.Rested({ id }),
      closed: () => AutomationsCardMessage.ClosedCard(),
      off: { item: id => `[data-automation="${CSS.escape(id)}"]`, left: id => AutomationsCardMessage.Left({ id, at: null }) },
    }),
  ],
  view: (h, model) => {
    const active = bySoonest(model.triggers.filter(trigger => trigger.enabled))
    const failed = model.fires.filter(fire => AutomationLines.outcomeGlyph(fire.outcome) === '✗').length

    const action = (options: { readonly label: string; readonly act: string; readonly message: AutomationsCardMessage; readonly title: string }) =>
      h.button
        .attr('type', 'button')
        .class(classes(styles.action, phoneTargets))
        .attr('data-automation-action', options.act)
        .attr('aria-label', `${options.label}: ${options.title}`)
        .on('click', options.message)
        .children(options.label)

    const automationRow = (trigger: ListedTrigger) => {
      const when = whenOf({ trigger, now: model.now })
      return h.div
        .key(trigger.id)
        .attr('id', `automation-${trigger.id}`)
        .class(styles.row)
        .attr('data-automation', trigger.id)
        .attr('data-enabled', String(trigger.enabled))
        .on('mouseenter', AutomationsCardMessage.Pointed({ id: trigger.id }))
        .on('mouseleave', payload => AutomationsCardMessage.Left({ id: trigger.id, at: hoverIntent.at(payload) }))
        .children(
          h.button
            .attr('type', 'button')
            .attr('id', `automation-open-${trigger.id}`)
            .class(classes(styles.open, phoneTargets))
            .attr('data-automation-open', trigger.id)
            .on('click', AutomationsCardMessage.Opened({ triggerId: trigger.id }))
            .on('focus', ({ focusVisible }) => (focusVisible ? AutomationsCardMessage.Focused({ id: trigger.id }) : undefined))
            .on('blur', () => AutomationsCardMessage.Left({ id: trigger.id, at: null }))
            .on('keydown', ({ key }) => (key === 'Escape' ? AutomationsCardMessage.ClosedCard() : undefined))
            .children(
              h.span.class(classes(iconMasks.clock, styles.glyph)).attr('aria-hidden', 'true'),
              h.span.class(classes(styles.title, truncate)).children(trigger.title),
              h.span
                .class(classes(styles.when, truncate))
                .attr('data-automation-when', trigger.id)
                .attr('data-tip', when.at === null ? undefined : TextKit.fullDate({ at: when.at }))
                .children(when.text),
            ),
          trigger.enabled && action({ label: 'Run now', act: 'run', message: AutomationsCardMessage.RanNow({ id: trigger.id }), title: trigger.title }),
          trigger.enabled && action({ label: 'Disable', act: 'cancel', message: AutomationsCardMessage.Cancelled({ id: trigger.id }), title: trigger.title }),
        )
    }

    const titleOf = (fire: Fire) => model.triggers.find(trigger => trigger.id === fire.triggerId)?.title ?? fire.triggerName

    const fireRow = (fire: Fire) =>
      h.button
        .key(fire.id)
        .attr('type', 'button')
        .class(classes(styles.open, phoneTargets))
        .attr('data-fire', fire.id)
        .attr('data-outcome', fire.outcome)
        .on('click', AutomationsCardMessage.Opened({ triggerId: fire.triggerId }))
        .children(
          h.span
            .class(styles.outcome)
            .attr('data-outcome-glyph', AutomationLines.outcomeGlyph(fire.outcome))
            .attr('aria-label', fire.outcome)
            .children(AutomationLines.outcomeGlyph(fire.outcome)),
          h.span.class(classes(styles.title, truncate)).children(titleOf(fire)),
          h.span.class(classes(styles.when, truncate)).children(AutomationLines.fireText(fire, model.now)),
        )

    const body = () => {
      if (model.view === 'past')
        return [
          model.fires.length === 0
            ? h.p.class(styles.empty).attr('data-part', 'automations-none').children('No runs yet')
            : h.div
                .class(styles.rows)
                .attr('data-part', 'automation-fires')
                .children(...model.fires.slice(0, pastShown).map(fireRow)),
          model.fires.length > pastShown &&
            h.button
              .attr('type', 'button')
              .class(classes(styles.more, phoneTargets))
              .attr('data-part', 'automations-more')
              .on('click', AutomationsCardMessage.OpenedAll())
              .children('More'),
        ]
      const listed = model.view === 'active' ? active : bySoonest(model.triggers)
      return [
        listed.length === 0
          ? h.p.class(styles.empty).attr('data-part', 'automations-none').children('None active')
          : h.div
              .class(styles.rows)
              .attr('data-part', 'automation-rows')
              .children(...listed.map(automationRow)),
      ]
    }

    const hovered = model.triggers.find(trigger => trigger.id === model.hover.open)
    const preview =
      hovered !== undefined &&
      model.view !== 'past' &&
      PreviewCard(h, {
        key: 'automation-card',
        props: {
          open: true,
          triggerId: `automation-open-${hovered.id}`,
          anchor: `automation-${hovered.id}`,
          side: 'inline-end',
          align: 'start',
          sideOffset: 16,
          collisionPadding: 8,
          positionMethod: 'fixed',
        },
        onEmit: {
          RequestedOpen: () => undefined,
          RequestedClose: ({ reason }) => (hoverIntent.owns(reason) ? undefined : AutomationsCardMessage.ClosedCard()),
          Settled: () => undefined,
        },
        view: card =>
          h.div.attr('data-part', 'automation-card-host').children(
            card.portal(h.div)?.children(
              card.positioner(h.div.class(hoverCard.positioner)).children(
                card
                  .popup(h.div.class(hoverCard.popup))
                  .attr('data-automation-card', hovered.id)
                  .on('mouseenter', AutomationsCardMessage.Pointed({ id: hovered.id }))
                  .on('mouseleave', payload => AutomationsCardMessage.Left({ id: hovered.id, at: hoverIntent.at(payload) }))
                  .children(
                    h.div.class(hoverCard.head).children(h.span.class(classes(hoverCard.title, styles.cardTitle)).children(hovered.title)),
                    ...AutomationLines.of({ trigger: hovered, fires: model.fires, now: model.now }).map(line =>
                      h.div
                        .class(classes(hoverCard.line, line.part === 'origin' && hoverCard.foot))
                        .attr('data-automation-line', line.part)
                        .attr('data-tone', line.tone)
                        .children(
                          h.span.class(classes(iconMasks[line.glyph], hoverCard.lineGlyph)).attr('data-line-glyph', '').attr('aria-hidden', 'true'),
                          h.span.class(truncate).children(line.value),
                        ),
                    ),
                  ),
              ),
            ),
          ),
      })

    return h.div
      .class(styles.card)
      .attr('data-part', 'automations-card')
      .children(
        model.error !== '' && h.p.class(inlineError).attr('role', 'alert').children(model.error),
        model.triggers.length > 0 &&
          cardTabs(h, {
            key: 'automations-tabs',
            label: 'Triggers',
            value: model.view,
            tabs: [
              { value: 'active', label: 'Active', count: active.length },
              { value: 'all', label: 'All', count: model.triggers.length },
              { value: 'past', label: 'Past runs', failed },
            ],
            onSelect: value => AutomationsCardMessage.SelectedView({ view: value === 'all' || value === 'past' ? value : 'active' }),
            body: body(),
          }),
        preview,
      )
  },
})

/** Automations card on Effect UI: its reads take this instance's thread (`local`). */
export const AutomationsCard = AutomationsCardNoDeps.pipe(
  Component.provide([StartAutomations.layer, LoadAutomations.layer, ActOnAutomation.layer], { local: true }),
)

export default { component: AutomationsCard, events: IslandEvents } satisfies IslandModule
