import type { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { meterBar } from '@notrecode/web-plugin/meter-bar'
import { panelClasses, PanelParts } from '@notrecode/web-plugin/panel'
import { BrandMarks } from '@notrecode/web-plugin/provider-icon'
import type { AccountForecast, QuotaForecast, ServicePlan, WindowForecast } from '../usage-forecast-contracts.ts'
import { UsageMessage, type UsageMsg } from './usage-model.ts'
import { UsageParts } from './usage-parts.ts'

/**
 * Quota's Forecast view: per service one sentence that answers "will I run out?", which account to use now and next,
 * its accounts as one pool (two are 200%) on one curve, and a quiet row per account. Amber marks the one thing that
 * stops work, a stretch with nothing left; one account running out while another stands in is no alarm.
 */

const hourMs = 3_600_000
const dayMs = 24 * hourMs
/** A younger reading is the present one to a reader. */
const staleMs = hourMs / 2

const styles = {
  root: css.class({ display: 'flex', flexDirection: 'column', gap: 5, width: '100%', maxWidth: '880px', minWidth: 0 }),
  service: css.class({ display: 'flex', flexDirection: 'column', gap: 1.5, minWidth: 0 }),
  lead: css.class({ display: 'flex', flexDirection: 'column', gap: 0.5, minWidth: 0 }),
  headline: css.class({ display: 'flex', alignItems: 'flex-start', gap: 1, margin: 0, fontSize: 'lg', fontWeight: 'medium', textWrap: 'balance' }),
  /** The mark's box is one line high, so it stays beside the first line when the sentence wraps. */
  mark: css.class({ display: 'inline-flex', alignItems: 'center', flex: 'none', height: '1lh' }),
  out: css.class({ color: 'warning-ink' }),
  advice: css.class({ margin: 0, textWrap: 'pretty' }),
  note: css.class({ margin: 0, color: 'fg-muted', fontSize: 'sm', textWrap: 'pretty' }),
  strong: css.class({ color: 'fg', fontWeight: 'medium' }),
  list: css.class({ margin: 0, padding: 0, listStyle: 'none' }),
  item: css.class({ borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' }),
  row: css.class({
    display: 'grid',
    gridTemplateColumns: '8px minmax(0, 224px) minmax(0, 1fr) 72px 136px',
    alignItems: 'center',
    columnGap: 2,
    rowGap: 0.75,
    minHeight: '44px',
    // The hover band stands out from the text it lights.
    marginInline: -1,
    paddingInline: 1,
    borderRadius: 'sm',
    fontSize: 'sm',
    fontVariantNumeric: 'tabular-nums',
    cursor: 'pointer',
    listStyle: 'none',
    _hover: { backgroundColor: 'bg-hover' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '1px' },
    paneTable: { gridTemplateColumns: '12px minmax(0, 1fr) auto', columnGap: 1, paddingBlock: 1.25 },
  }),
  /** Says that a row opens. */
  chevron: css.class({
    justifySelf: 'start',
    lineHeight: 1,
    color: 'fg-subtle',
    fontSize: 'xs',
    '&::before': { content: '"▸"' },
    transitionProperty: 'transform',
    transitionDuration: 'fast',
    '[open] > summary &': { transform: 'rotate(90deg)' },
  }),
  name: css.class({ display: 'flex', flexWrap: 'wrap', alignItems: 'baseline', columnGap: 1, minWidth: 0 }),
  tag: css.class({ flex: 'none', paddingInline: 0.5, borderRadius: 'sm', backgroundColor: 'bg-active', color: 'fg', fontSize: 'xs', fontWeight: 'medium' }),
  bar: css.class({ minWidth: 0, paneTable: { gridColumn: '2 / -1', gridRow: '2' } }),
  used: css.class({ textAlign: 'right' }),
  stopped: css.class({ color: 'warning-ink', fontSize: 'xs' }),
  resets: css.class({ color: 'fg-muted', textAlign: 'right', paneTable: { gridColumn: '2 / -1', gridRow: '3', textAlign: 'left' } }),
  detail: css.class({ display: 'flex', flexDirection: 'column', gap: 2, paddingTop: 1, paddingBottom: 2.5, paddingLeft: 3, paneTable: { paddingLeft: 2.5 } }),
  facts: css.class({ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 1.5, margin: 0 }),
  factLabel: css.class({ color: 'fg-subtle', fontSize: 'xs' }),
  factValue: css.class({ margin: 0, fontSize: 'sm', fontVariantNumeric: 'tabular-nums' }),
  figure: css.class({ margin: 0, minWidth: 0 }),
  /** The gap under it holds the label of the run-out. */
  caption: css.class({ marginBottom: 3, color: 'fg-subtle', fontSize: 'xs' }),
  plot: css.class({
    position: 'relative',
    borderBlockWidth: '1px',
    borderBlockStyle: 'solid',
    borderTopColor: 'border',
    borderBottomColor: 'border-strong',
  }),
  svg: css.class({ position: 'absolute', inset: 0, width: '100%', height: '100%', overflow: 'visible' }),
  nowLine: css.class({ position: 'absolute', insetBlock: 0, width: 0, borderLeftWidth: '1px', borderLeftStyle: 'solid', borderLeftColor: 'border-strong' }),
  plotLabel: css.class({ position: 'absolute', whiteSpace: 'nowrap', color: 'fg-muted', fontSize: 'xs', lineHeight: 1, paddingInline: 0.5 }),
  lineUsed: css.class({ color: 'fg' }),
  /** A whole account's worth, inside the pool. */
  level: css.class({ position: 'absolute', insetInline: 0, height: 0, borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' }),
  /** Nothing left. */
  dry: css.class({ position: 'absolute', insetBlock: 0, backgroundColor: 'warning-subtle' }),
  dryLabel: css.class({ color: 'warning-ink', fontWeight: 'medium' }),
  short: css.class({ height: '96px' }),
  tall: css.class({ height: '160px', paneNarrow: { height: '128px' } }),
  days: css.class({ position: 'relative', height: '20px', color: 'fg-subtle', fontSize: 'xs' }),
  dayLabel: css.class({ position: 'absolute', top: '4px', whiteSpace: 'nowrap', textAlign: 'center' }),
  lineEven: css.class({ color: 'fg-subtle' }),
  ends: css.class({ display: 'flex', justifyContent: 'space-between', gap: 1, marginTop: 0.5, color: 'fg-subtle', fontSize: 'xs' }),
  closing: css.class({ display: 'flex', flexDirection: 'column', gap: 0.5 }),
}

/** An estimate names the hour and no more; a reset is a fact and keeps its minutes, if it has any. */
const hourly = new Intl.DateTimeFormat(undefined, { weekday: 'short', hour: 'numeric' })
const datedHourly = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', hour: 'numeric' })
const exact = new Intl.DateTimeFormat(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' })
const datedExact = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' })
const weekday = new Intl.DateTimeFormat(undefined, { weekday: 'short' })

/** A weekday alone names a moment within six days; past them the date does. */
const isNear = (at: number, now: number) => Math.abs(at - now) < 6 * dayMs
/** A line never breaks inside a time. */
const unbroken = (time: string) => time.replaceAll(/\s/g, '\u00A0')
const around = (at: number, now: number) => unbroken((isNear(at, now) ? hourly : datedHourly).format(at))
const moment = (at: number, now: number) => (new Date(at).getMinutes() === 0 ? around(at, now) : unbroken((isNear(at, now) ? exact : datedExact).format(at)))

/** A window can start and end on the same weekday, so its ends carry the date. */
const dated = (at: number) => unbroken(datedHourly.format(at))

/** `40m`, `5h`, `2d 8h`. */
const lasting = (ms: number) => {
  const minutes = Math.max(0, Math.round(ms / 60_000))
  if (minutes < 60) return `${minutes}m`
  const hours = Math.round(minutes / 60)
  if (hours < 48) return `${hours}h`
  return hours % 24 === 0 ? `${hours / 24}d` : `${Math.floor(hours / 24)}d ${hours % 24}h`
}

const percent = (value: number) => `${Math.round(value)}%`

type UsedPoint = ServicePlan['past'][number]

interface Named {
  readonly id: string
  readonly name: string
}
const nameIn = (accounts: ReadonlyArray<Named>, id: string) => accounts.find(account => account.id === id)?.name ?? id

/** The answer in one sentence: how long the service lasts, and the first stretch with nothing left. */
const verdictOf = (plan: ServicePlan, now: number) => {
  const service = BrandMarks.kindNameOf(plan.kind)
  const gap = plan.segments.find(segment => segment.account === null)
  if (gap === undefined && plan.pacePerHour === null) return { lasts: `${service} has no known pace yet`, out: '' }
  if (gap === undefined) return { lasts: `${service} lasts the next 7 days`, out: '' }
  const restOfWeek = gap.end >= plan.end
  if (gap.start <= now) return { lasts: `${service} `, out: restOfWeek ? 'is out for the next 7 days' : `is out until ${around(gap.end, now)}` }
  const more = plan.noneFreeHours * hourMs - (gap.end - gap.start)
  const again = more > 0 ? ` and ${lasting(more)} later on` : ''
  return {
    lasts: `${service} lasts until ${around(gap.start, now)}, `,
    out: restOfWeek ? 'then is out for the rest of the 7 days' : `then is out for ${lasting(gap.end - gap.start)}${again}`,
  }
}

/** What to do about it: the account to use now and the next one. Nothing to say where there is no choice. */
const advice = (h: Html.H<UsageMsg>, plan: ServicePlan, accounts: ReadonlyArray<Named>, now: number) => {
  const [first, next] = plan.segments.flatMap(({ account, start }) => (account === null ? [] : [{ name: nameIn(accounts, account), start }]))
  if (first === undefined || (plan.accounts.length === 1 && first.start <= now)) return null
  const line = h.p.class(styles.advice)
  const strong = (name: string) => h.span.class(styles.strong).children(name)
  if (first.start > now) return line.children(strong(first.name), ` is the first to come back, ${around(first.start, now)}.`)
  if (next === undefined) return line.children('Use ', strong(first.name), ' all week.')
  return line.children('Use ', strong(first.name), ' now, then ', strong(next.name), ` from ${around(next.start, now)}.`)
}

/** How full all accounts are together, and how fast they fill. */
const poolLine = (plan: ServicePlan) => {
  const pace = plan.pacePerHour === null ? '' : `, at about ${percent(plan.pacePerHour * 24)} a day`
  const count = plan.accounts.length
  return count === 1 ? `${percent(plan.used)} used${pace}.` : `${count} accounts together: ${percent(plan.used)} of ${percent(plan.capacity)} used${pace}.`
}

/** What a window comes to at the present pace. */
const outcomeOf = (window: WindowForecast, now: number) => {
  if (window.runsOutAt !== null) return window.runsOutAt <= now ? 'Out now' : `Runs out around ${around(window.runsOutAt, now)}`
  if (window.usedAtReset !== null) return `${percent(window.usedAtReset)} by its reset`
  return 'Pace unknown yet'
}

const paceOf = (window: WindowForecast) => {
  if (window.pacePerHour === null) return 'Unknown until more readings'
  const rate = `${percent(window.pacePerHour * 24)} a day`
  // An account that lasts anyway has no pace to come down to.
  return window.runsOutAt === null || window.lastingPerHour === null ? rate : `${rate}; ${percent(window.lastingPerHour * 24)} would last to the reset`
}

const fact = (h: Html.H<UsageMsg>, label: string, value: string) =>
  h.div.key(label).children(h.dt.class(styles.factLabel).children(label), h.dd.class(styles.factValue).children(value))

interface Curve {
  readonly from: number
  readonly to: number
  readonly now: number
  /** The most that can be used: 100 for an account, 100 each for a pool. */
  readonly top: number
}
const acrossOf = (curve: Curve, at: number) => ((Math.min(curve.to, Math.max(curve.from, at)) - curve.from) / (curve.to - curve.from)) * 100
/** A label stands on the side of its moment that has the room. */
const beside = (left: number) => (left > 60 ? { right: `${100 - left}%` } : { left: `${left}%` })

/** What was used, and what will be (dashed); `even` is a pace to compare with (dotted). */
const curveLines = (
  h: Html.H<UsageMsg>,
  curve: Curve,
  lines: { readonly past: ReadonlyArray<UsedPoint>; readonly ahead: ReadonlyArray<UsedPoint>; readonly even?: ReadonlyArray<UsedPoint> },
) => {
  const line = (points: ReadonlyArray<UsedPoint>, dashes: string) =>
    points.length > 1 &&
    h.el('polyline').attrs({
      points: points.map(({ at, used }) => `${acrossOf(curve, at)},${100 - (used / curve.top) * 100}`).join(' '),
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': '1.5',
      'stroke-dasharray': dashes,
      'vector-effect': 'non-scaling-stroke',
    })
  return h
    .el('svg')
    .attr('viewBox', '0 0 100 100')
    .attr('preserveAspectRatio', 'none')
    .attr('aria-hidden', 'true')
    .attr('class', styles.svg)
    .children(
      h
        .el('g')
        .attr('class', styles.lineEven)
        .children(line(lines.even ?? [], '1 4')),
      h.el('g').attr('class', styles.lineUsed).children(line(lines.past, 'none'), line(lines.ahead, '5 4')),
    )
}

const nowMark = (h: Html.H<UsageMsg>, curve: Curve) => [
  h.div
    .key('now-line')
    .class(styles.nowLine)
    .style({ left: `${acrossOf(curve, curve.now)}%` }),
  h.div
    .key('now')
    .class(styles.plotLabel)
    .style({ ...beside(acrossOf(curve, curve.now)), bottom: '4px' })
    .children('Now'),
]

const above = 'calc(100% + 4px)'

/** One account's window so far, its forecast and, when it runs out, the pace that would last to the reset. */
const paceChart = (h: Html.H<UsageMsg>, window: WindowForecast, now: number) => {
  const from = window.startsAt ?? window.series[0]?.at ?? now
  const to = window.resetsAt
  if (to === null || to <= from) return null
  const curve: Curve = { from, to, now, top: 100 }
  const runsOut = window.runsOutAt !== null && window.runsOutAt > now
  const present = { at: now, used: window.used }
  return h.figure.class(styles.figure).children(
    h.figcaption.class(styles.caption).children('Dashed: the forecast.', runsOut && ' Dotted: the pace that would last to the reset.'),
    h.div.class(styles.plot, styles.short).children(
      curveLines(h, curve, {
        past: window.series,
        ahead: window.pacePerHour === null ? [] : [present, { at: window.runsOutAt ?? to, used: window.usedAtReset ?? 100 }],
        ...(runsOut ? { even: [present, { at: to, used: 100 }] } : {}),
      }),
      h.div.class(styles.plotLabel).style({ left: '0', bottom: above, paddingInline: '0' }).children('100%'),
      nowMark(h, curve),
      runsOut &&
        h.div
          .class(styles.plotLabel)
          .style({ ...beside(acrossOf(curve, window.runsOutAt)), bottom: above })
          .children(`Out ${around(window.runsOutAt, now)}`),
    ),
    h.div.class(styles.ends).children(h.span.children(`Started ${dated(from)}`), h.span.children(`Resets ${dated(to)}`)),
  )
}

/** All accounts of a service on one curve: it climbs with their work, falls by one account at a reset, and stops at the top. */
const poolChart = (h: Html.H<UsageMsg>, plan: ServicePlan, accounts: ReadonlyArray<Named>, now: number) => {
  const curve: Curve = { from: Math.min(plan.past[0]?.at ?? now, now - dayMs), to: plan.end, now, top: plan.capacity }
  const across = (at: number) => acrossOf(curve, at)
  const dry = plan.segments.filter(segment => segment.account === null)
  const first = new Date(curve.from)
  const midnights = Array.from({ length: 12 }, (_, index) => new Date(first.getFullYear(), first.getMonth(), first.getDate() + index).getTime())
  const days = midnights.flatMap((at, index) => {
    const next = midnights[index + 1]
    // Only a whole day has the room for its name.
    return next === undefined || at < curve.from || next > curve.to ? [] : [{ at, next }]
  })
  const words = [
    `${percent(plan.used)} of ${percent(plan.capacity)} used now`,
    ...plan.resets.map(reset => `${nameIn(accounts, reset.account)} resets ${around(reset.at, now)}`),
    ...dry.map(({ end, start }) => `nothing left ${start <= now ? 'now' : `from ${around(start, now)}`} for ${lasting(end - start)}`),
  ]
  return h.figure.class(styles.figure).children(
    h.figcaption
      .class(styles.caption)
      .children(
        plan.accounts.length === 1
          ? 'Dashed: the forecast; it falls at the reset.'
          : 'Used by all accounts together. Dashed: the forecast; it falls when an account resets.',
      ),
    h.div
      .attr('role', 'img')
      .attr('aria-label', words.join('; '))
      .class(styles.plot, styles.tall)
      .children(
        dry.map(({ end, start }) =>
          h.div
            .key(`dry-${start}`)
            .attr('data-forecast-dry', String(start))
            .class(styles.dry)
            .style({ left: `${across(Math.max(start, now))}%`, width: `${across(end) - across(Math.max(start, now))}%` }),
        ),
        Array.from({ length: plan.accounts.length - 1 }, (_, index) =>
          h.div
            .key(`level-${index}`)
            .class(styles.level)
            .style({ bottom: `${((index + 1) * 10_000) / plan.capacity}%` }),
        ),
        curveLines(h, curve, { past: plan.past, ahead: plan.pacePerHour === null ? [] : plan.ahead }),
        h.div.class(styles.plotLabel).style({ left: '0', bottom: above, paddingInline: '0' }).children(percent(plan.capacity)),
        nowMark(h, curve),
        dry[0] !== undefined &&
          h.div
            .class(styles.plotLabel, styles.dryLabel)
            .style({ ...beside(across(dry[0].start)), bottom: above })
            .children('Nothing left'),
      ),
    h.div
      .attr('aria-hidden', 'true')
      .class(styles.days)
      .children(
        days.map(({ at, next }) =>
          h.span
            .key(String(at))
            .class(styles.dayLabel)
            .style({ left: `${across(at)}%`, width: `${across(next) - across(at)}%` })
            .children(weekday.format(at)),
        ),
      ),
  )
}

const accountRow = (h: Html.H<UsageMsg>, account: AccountForecast, window: WindowForecast, now: number, inUse: boolean) => {
  const { spent } = account
  // A shorter window with nothing left stops the account now, whatever its week comes to.
  const stopped = spent !== null && spent.label !== window.label
  return h.li
    .key(account.id)
    .attr('data-forecast-account', account.id)
    .class(styles.item)
    .children(
      h.details.children(
        h.summary.class(styles.row).children(
          h.span.attr('aria-hidden', 'true').class(styles.chevron),
          h.span
            .class(styles.name)
            .children(
              h.span.class(UsageParts.partStyles.nameText).children(account.name),
              inUse && h.span.class(styles.tag).children('Use now'),
              stopped && h.span.class(styles.stopped).children(`${spent.label} is out${spent.until === null ? '' : ` until ${moment(spent.until, now)}`}`),
            ),
          h.div.class(styles.bar).children(
            meterBar(h, {
              key: account.id,
              value: window.used,
              label: `${account.name}, ${window.label} used`,
              size: 'md',
            }),
          ),
          h.span.class(styles.used).children(`${percent(window.used)} used`),
          h.span.class(styles.resets).children(window.resetsAt === null ? 'Reset unknown' : `Resets ${moment(window.resetsAt, now)}`),
        ),
        h.div.class(styles.detail).children(
          h.dl.class(styles.facts).children(
            fact(h, 'On its own', outcomeOf(window, now)),
            fact(h, `${window.label} pace`, paceOf(window)),
            account.others.map(other => fact(h, other.label, `${percent(other.used)} used`)),
            account.readAt !== null && now - account.readAt >= staleMs && fact(h, 'Last read', `${lasting(now - account.readAt)} ago`),
          ),
          paceChart(h, window, now),
        ),
      ),
    )
}

const serviceSection = (h: Html.H<UsageMsg>, plan: ServicePlan, accounts: ReadonlyArray<AccountForecast>, now: number) => {
  const { lasts, out } = verdictOf(plan, now)
  const brand = BrandMarks.of({ kind: plan.kind, provider: null })
  // With one account there is no choice to point at.
  const current = plan.accounts.length > 1 ? plan.segments[0]?.account : undefined
  const unread = plan.unread.map(id => nameIn(accounts, id)).join(', ')
  return h.section
    .key(plan.kind)
    .attr('data-forecast-service', plan.kind)
    .class(styles.service)
    .children(
      h.div
        .class(styles.lead)
        .children(
          h.h2
            .class(styles.headline)
            .children(
              brand !== null && h.span.class(styles.mark).children(BrandMarks.mark(h, { brand, size: 'md' })),
              h.span.children(lasts, out !== '' && h.span.class(styles.out).children(out)),
            ),
          h.p.class(styles.advice).children(poolLine(plan)),
          advice(h, plan, accounts, now),
          unread !== '' && h.p.class(styles.note).children(`No quota reading, so not counted: ${unread}.`),
        ),
      poolChart(h, plan, accounts, now),
      h.ul.class(styles.list).children(
        plan.accounts.map(id => {
          const account = accounts.find(each => each.id === id)
          return account !== undefined && account.window !== null && accountRow(h, account, account.window, now, id === current)
        }),
      ),
    )
}

/** Per service when it runs out and what to use, then the accounts nothing can be said about. */
export const quotaForecastView = (h: Html.H<UsageMsg>, forecast: QuotaForecast) => {
  const { accounts, now, services } = forecast
  if (accounts === null)
    return h.p.class(panelClasses.note).children('The AI accounts plugin does not answer; enable it in Settings › Plugins to see a forecast.')
  const action = { label: 'Open AI accounts', onPress: UsageMessage.ClickedOpenAccounts() }
  if (accounts.length === 0)
    return PanelParts.empty(h, {
      title: 'No AI account to forecast',
      text: 'Add a subscription in AI accounts, or enable one; its forecast shows here.',
      action,
    })
  const read = services.filter(plan => plan.accounts.length > 0)
  if (read.length === 0)
    return PanelParts.empty(h, {
      title: 'No quota reading yet',
      text: 'A forecast needs one reading of an account. Check its sign-in in Settings › Accounts; some CLIs report no quota.',
      action,
    })
  const silent = services.filter(plan => plan.accounts.length === 0).flatMap(plan => accounts.filter(account => account.kind === plan.kind))
  const namesOf = (state: AccountForecast['state']) => silent.flatMap(account => (account.state === state ? [account.name] : [])).join(', ')
  const [unread, unreported] = [namesOf('unread'), namesOf('unreported')]
  return h.div
    .attr('id', 'usage-quota-forecast')
    .class(styles.root)
    .children(
      read.map(plan => serviceSection(h, plan, accounts, now)),
      h.div
        .class(styles.closing)
        .children(
          unread !== '' && h.p.class(styles.note).children(`No quota reading, so no forecast: ${unread}. Check the sign-in in Settings › Accounts.`),
          unreported !== '' && h.p.class(styles.note).children(`No quota reported by its CLI, so no forecast: ${unreported}.`),
          h.p
            .class(styles.note)
            .children(
              'An estimate at the pace of the last day. Each account counts as 100%, whatever its plan, and work moves to the next one when one is out.',
              read.some(plan => plan.accounts.length > 1) && ' First comes the free account that resets soonest, since quota left at a reset is lost.',
            ),
        ),
    )
}
