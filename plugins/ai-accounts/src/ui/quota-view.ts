import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { changeEvents } from '@notrecode/web-plugin/change-signals'
import { KernelClient } from '@notrecode/web-plugin/client'
import { describeError } from '@notrecode/web-plugin/errors'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { LiveRead } from '@notrecode/web-plugin/live-read'
import { PanelParts } from '@notrecode/web-plugin/panel'
import { Clock, Effect, Schema } from 'effect'
import { AccountView, accountsList, accountsNext, accountsRefresh, type QuotaWindow } from '../contracts.ts'
import { QuotaSummary } from '../quota-summary.ts'
import { accountWatch } from './account-changes.ts'
import { AccountParts } from './parts.ts'
import { QuotaAnswer, quotaRingMark } from './quota-mark.ts'
import { QuotaWindowView } from './quota-window.ts'

/**
 * Quota (`ai-accounts-quota`), opened from Search: "Next turn uses <name>" with the ring, the percent
 * used and when it resets (accounts.next, recorded readings only), then one card per account with its windows and reset
 * times, built from the account card and the same quota meter the status bar and AI accounts draw. Phone first. Every
 * action is a typed command: Refresh (`Reload`), an account card and the empty state's Open AI accounts open the AI
 * accounts panel. It reads again when accounts or their quota change, never on a timer.
 */

export const QuotaViewMessage = UiSchema.TaggedEnum({
  Loaded: { answer: QuotaAnswer, accounts: Schema.Array(AccountView), now: Schema.Number },
  Failed: { message: Schema.String },
  Refreshed: {},
  PressedRefresh: {},
  OpenedAccount: { account: Schema.String },
  PressedOpenAccounts: {},
})
export type QuotaViewMessage = typeof QuotaViewMessage.Type

/**
 * Asks each provider's CLI again for the readings that are stale (`accounts.refresh`, no tokens spent), then the panel
 * reads what was recorded.
 */
export class Reload extends Command.Service<Reload>()('ai-accounts-quota/Reload', { args: {}, success: QuotaViewMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        client.invoke(accountsRefresh, {}).pipe(
          Effect.match({
            onFailure: error => QuotaViewMessage.Failed({ message: describeError(error) }),
            onSuccess: () => QuotaViewMessage.Refreshed(),
          }),
        )
    }),
  )
}

const readQuotaView = Effect.gen(function* () {
  const client = yield* KernelClient
  const [answer, accounts, now] = yield* Effect.all([client.invoke(accountsNext, {}), client.invoke(accountsList, {}), Clock.currentTimeMillis])

  return QuotaViewMessage.Loaded({ answer, accounts, now })
})

export const liveQuotaView = LiveRead.follow({
  changes: changeEvents({ watch: [accountWatch(change => change !== 'working')], reloads: true }),
  read: readQuotaView,
  failed: error => QuotaViewMessage.Failed({ message: describeError(error) }),
})

const styles = {
  root: css.class({
    display: 'flex',
    flexDirection: 'column',
    minHeight: 0,
    height: '100%',
    overflowY: 'auto',
    color: 'fg',
    backgroundColor: 'bg',
  }),
  header: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1.5,
    minHeight: '52px',
    paddingBlock: 1,
    paddingInline: 3,
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
    backgroundColor: 'bg',
    phone: { paddingInline: 2 },
  }),
  title: css.class({ flex: '1 1 auto', margin: 0, fontSize: 'md', fontWeight: 'semibold' }),
  refresh: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '32px',
    height: '32px',
    padding: 0,
    border: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '-2px' },
    phone: { width: 'tap', height: 'tap' },
    touch: { width: 'tap', height: 'tap' },
  }),
  body: css.class({ display: 'flex', flexDirection: 'column', minHeight: 0, gap: 2 }),
  summary: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 4,
    paddingInline: 4,
    paddingBlock: 3,
    flexWrap: 'wrap',
    phone: { paddingInline: 2, gap: 3 },
  }),
  ringWrap: css.class({
    position: 'relative',
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    flex: 'none',
    width: '96px',
    height: '96px',
  }),
  ringCenter: css.class({
    position: 'absolute',
    inset: 0,
    display: 'grid',
    placeItems: 'center',
    fontFamily: 'mono',
    fontSize: 'lg',
    fontWeight: 'medium',
    color: 'fg',
    fontVariantNumeric: 'tabular-nums',
  }),
  summaryText: css.class({ display: 'flex', flexDirection: 'column', gap: 1, flex: '1 1 12rem', minWidth: 0 }),
  nextTitle: css.class({ margin: 0, fontSize: 'md', fontWeight: 'semibold', lineHeight: 'tight' }),
  summaryLine: css.class({ margin: 0, color: 'fg-muted', fontSize: 'xs' }),
  cards: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 1.5,
    margin: 0,
    padding: 0,
    paddingInline: 4,
    paddingBottom: 4,
    listStyle: 'none',
    phone: { paddingInline: 2 },
  }),
  cardQuota: css.class({ display: 'flex', flexDirection: 'column', gap: 1.5, width: '100%', paddingBlock: 0.5 }),
  window: css.class({ display: 'flex', flexDirection: 'column', gap: 0.5, width: '100%', fontVariantNumeric: 'tabular-nums' }),
  windowHead: css.class({ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 1, fontSize: 'xs' }),
  windowLabel: css.class({ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontWeight: 'medium' }),
  windowUsed: css.class({ color: 'fg-muted', fontFamily: 'mono', fontSize: '2xs' }),
  windowReset: css.class({ color: 'fg-muted', fontSize: '2xs' }),
  nextTag: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    height: '20px',
    paddingInline: 0.75,
    borderRadius: 'sm',
    backgroundColor: 'accent-subtle',
    color: 'accent-ink',
    fontSize: '2xs',
    fontWeight: 'medium',
  }),
  empty: css.class({
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'flex-start',
    gap: 1.5,
    paddingInline: 4,
    paddingBlock: 3,
    phone: { paddingInline: 2 },
  }),
  emptyTitle: css.class({ margin: 0, fontSize: 'md', fontWeight: 'semibold' }),
  emptyText: css.class({ margin: 0, color: 'fg-muted', fontSize: 'sm' }),
}

const resetWords = (window: QuotaWindow, now: number) => {
  if (window.resetsAt === null) return 'Reset time unknown'
  if (QuotaSummary.isOver(window, now)) return `Reset ${QuotaSummary.resetClock(window.resetsAt)}`
  return `Resets in ${QuotaSummary.formatResetShort(window.resetsAt, now)}`
}

/** `64% used`, or `1,750 of 7,000 used` for a window counted in units; a window that is over has no reading yet. */
const usedWords = (window: QuotaWindow, now: number) => {
  if (QuotaSummary.isOver(window, now)) return 'Not read since its reset'
  const units = QuotaWindowView.unitsOf(window)
  if (units === undefined) return `${Math.round(window.usedPercent)}% used`
  return `${Math.ceil(units.used).toLocaleString('en-US')} of ${units.limit.toLocaleString('en-US')} used`
}

/** The spent account that takes a turn first: the soonest known reset. */
const firstBack = (spent: QuotaAnswer['spent']) =>
  spent.filter(entry => entry.resetsAt !== null).toSorted((left, right) => (left.resetsAt ?? 0) - (right.resetsAt ?? 0))[0]

const windowRow = <M>(h: Html.H<M>, window: QuotaWindow, now: number) => {
  const over = QuotaSummary.isOver(window, now)
  const tone = QuotaWindowView.tone(window, now)
  return h.div
    .key(window.id)
    .class(styles.window)
    .attr('data-account-window', window.id)
    .attr('data-over', over ? '' : undefined)
    .children(
      h.div
        .class(styles.windowHead)
        .children(h.span.class(styles.windowLabel).children(QuotaWindowView.labelOf(window)), h.span.class(styles.windowUsed).children(usedWords(window, now))),
      // The bar fills with what is used, as the ring above it and the words beside it.
      QuotaWindowView.meter(h, { left: over ? 0 : Math.min(100, window.usedPercent), tone, pane: true }),
      h.span.class(styles.windowReset).children(resetWords(window, now)),
    )
}

const orderedViews = (accounts: ReadonlyArray<AccountView>, answer: QuotaAnswer | null) => {
  if (answer === null) return accounts
  const ids = [answer.next?.account, ...answer.others.map(pick => pick.account), ...answer.spent.map(spent => spent.account)].filter(
    (id): id is string => id !== undefined,
  )
  const rank = (id: string) => {
    const at = ids.indexOf(id)
    return at === -1 ? ids.length : at
  }
  return accounts.toSorted((left, right) => rank(left.account.id) - rank(right.account.id))
}

const Model = Schema.Struct({
  answer: Schema.NullOr(QuotaAnswer),
  accounts: Schema.Array(AccountView),
  now: Schema.Number,
  refreshing: Schema.Boolean,
  asked: Schema.Number,
  error: Schema.String,
})

const Def = Html.component({ name: 'QuotaView', model: Model, message: QuotaViewMessage, events: IslandEvents })

export const QuotaViewNoDeps = Def.make({
  init: $ => $.set({ answer: null, accounts: [], now: 0, refreshing: false, asked: 0, error: '' }),
  update: {
    Loaded: ($, { answer, accounts, now }) => $.evolve({ answer, accounts, now, error: '' }),
    Failed: ($, { message }) => $.evolve({ error: message, refreshing: false }),
    Refreshed: $ => $.evolve({ asked: $.model.asked + 1, refreshing: false }),
    PressedRefresh: $ => ($.model.refreshing ? $ : $.evolve({ refreshing: true }).run(Reload.make())),
    OpenedAccount: ($, { account }) => $.emit(IslandEvents.OpenPanel({ kind: 'ai-accounts', params: { account } })),
    PressedOpenAccounts: $ => $.emit(IslandEvents.OpenPanel({ kind: 'ai-accounts', params: {} })),
  },
  subscriptions: ({ model }) => [Subscription.make('quota', [model.asked] as const, () => liveQuotaView)],
  view: (h, model) => {
    const header = h.header.class(styles.header).children(
      h.h1.class(styles.title).children('Quota'),
      h.button
        .attr('type', 'button')
        .attr('aria-label', model.refreshing ? 'Refreshing' : 'Refresh')
        .attr('aria-busy', model.refreshing ? 'true' : undefined)
        .attr('data-quota-refresh', '')
        .class(styles.refresh)
        .on('click', QuotaViewMessage.PressedRefresh())
        .children(h.span.class(iconMasks.refresh).attr('aria-hidden', 'true')),
    )
    const body = () => {
      if (model.answer === null && model.error === '') return [PanelParts.loading(h, { label: 'Reading quota', rows: 3 })]
      if (model.answer === null)
        return [
          PanelParts.failedRead(h, {
            title: 'Quota could not be read',
            reason: model.error,
            retry: QuotaViewMessage.PressedRefresh(),
          }),
        ]
      const answer = model.answer
      const next = answer.next
      const back = firstBack(answer.spent)
      const nextBlock =
        next === null
          ? h.div
              .class(styles.empty)
              .attr('data-quota-empty', '')
              .children(
                h.p.class(styles.emptyTitle).children(answer.spent.length === 0 ? 'No account available' : 'No account has quota left'),
                h.p
                  .class(styles.emptyText)
                  .children(
                    answer.spent.length === 0
                      ? 'Add or sign in to an account in AI accounts.'
                      : back === undefined
                        ? 'Their reset times are unknown. You can add another account in AI accounts.'
                        : `${back.name} is back first. ${QuotaSummary.nextReset(back.resetsAt, model.now)}`,
                  ),
                h.button
                  .attr('type', 'button')
                  .attr('data-quota-open-accounts', '')
                  .class(buttonClasses.secondarySm)
                  .on('click', QuotaViewMessage.PressedOpenAccounts())
                  .children('Open AI accounts'),
              )
          : (() => {
              const percent = next.usedPercent
              const where =
                next.window === null ? '' : next.window.toLowerCase() === 'session' ? ' of this session' : ` of the ${next.window.toLowerCase()} window`
              const used = percent === null ? 'Usage is unknown for this account.' : `${Math.round(percent)}%${where} is used.`
              const ring = h.span
                .class(styles.ringWrap)
                .attr('aria-hidden', 'true')
                .children(
                  quotaRingMark(h, { usedPercent: percent, size: 96, accent: true }),
                  h.span.class(styles.ringCenter).children(percent === null ? '?' : `${Math.round(percent)}%`),
                )
              return h.div.class(styles.summary).children(
                ring,
                h.div
                  .class(styles.summaryText)
                  .attr('data-quota-summary', '')
                  .children(
                    h.p.class(styles.nextTitle).attr('data-quota-next', next.account).children(`Next turn uses ${next.name}`),
                    h.p.class(styles.summaryLine).children(used),
                    h.p.class(styles.summaryLine).children(QuotaSummary.nextReset(next.resetsAt, model.now)),
                  ),
              )
            })()
      const views = orderedViews(model.accounts, answer)
      const cards =
        views.length === 0
          ? []
          : [
              h.ul.class(styles.cards).children(
                ...views.map(view => {
                  const windows = view.quota?.windows ?? []
                  return AccountParts.accountCard(h, {
                    view,
                    selected: false,
                    onSelect: QuotaViewMessage.OpenedAccount({ account: view.account.id }),
                    detail: 'plan',
                    now: model.now,
                    actions: answer.next?.account === view.account.id ? [h.span.class(styles.nextTag).attr('data-quota-next-tag', '').children('Next')] : [],
                    quota: windows.length === 0 ? [] : [h.div.class(styles.cardQuota).children(...windows.map(window => windowRow(h, window, model.now)))],
                  })
                }),
              ),
            ]
      return [
        model.error !== '' &&
          PanelParts.failedRead(h, {
            title: 'Quota could not be read again',
            reason: model.error,
            retry: QuotaViewMessage.PressedRefresh(),
          }),
        nextBlock,
        ...cards,
      ]
    }
    return h.div
      .class(styles.root)
      .attr('data-ai-accounts-quota', '')
      .children(header, h.div.class(styles.body).children(...body()))
  },
})

export const QuotaView = QuotaViewNoDeps.pipe(Component.provide([Reload.layer], { local: true }))

export default { component: QuotaView, events: IslandEvents } satisfies IslandModule
