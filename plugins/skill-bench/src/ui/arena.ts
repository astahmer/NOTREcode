import { Command, Component, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { describeError } from '@notrecode/web-plugin/errors'
import { panelClasses, panelIcons, PanelParts } from '@notrecode/web-plugin/panel'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { Effect, Schema } from 'effect'
import { Match, skillbenchLeaderboard, skillbenchMatch, skillbenchMatches } from '../contracts.ts'

/**
 * The Skill arena: the newest match as a versus card (the two players, the verdict, the score difference with its
 * interval drawn on a −1…+1 track, the win rate on a 0…1 track), each task's pair as two bars, the leaderboard, and the
 * earlier matches to open. Reading only: a match spends tokens, so it starts on the CLI and agent channels, where its
 * estimate is shown and accepted first.
 */

const Rows = skillbenchMatches.output
const Standings = skillbenchLeaderboard.output

export const ArenaMessage = UiSchema.TaggedEnum({
  Loaded: { matches: Rows, match: Schema.NullOr(Match), standings: Standings },
  Failed: { message: Schema.String },
  ClickedMatch: { id: Schema.String },
  ToggledPairs: {},
  Opened: { match: Schema.NullOr(Match) },
})

export class LoadArena extends Command.Service<LoadArena>()('skill-bench-island/LoadArena', {
  args: {},
  success: ArenaMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        Effect.all(
          [client.invoke(skillbenchMatches, { limit: 50 }), client.invoke(skillbenchMatch, {}), client.invoke(skillbenchLeaderboard, { includeDry: true })],
          { concurrency: 'unbounded' },
        ).pipe(
          Effect.match({
            onSuccess: ([matches, match, standings]) => ArenaMessage.Loaded({ matches, match, standings }),
            onFailure: error => ArenaMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

export class OpenMatch extends Command.Service<OpenMatch>()('skill-bench-island/OpenMatch', {
  args: { id: Schema.String },
  success: ArenaMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ id }) =>
        client.invoke(skillbenchMatch, { id }).pipe(
          Effect.match({
            onSuccess: match => ArenaMessage.Opened({ match }),
            onFailure: error => ArenaMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

const sideA = 'var(--notre-color-accent-ink)'
const sideB = 'var(--notre-color-fg-muted)'

const styles = {
  section: css.class({ display: 'flex', flexDirection: 'column', gap: 1 }),
  heading: css.class({ margin: 0, fontSize: 'sm', fontWeight: 'semibold', color: 'fg' }),
  card: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 2.5,
    padding: 2.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    backgroundColor: 'bg-raised',
    phone: { padding: 1.75, gap: 2 },
  }),
  hero: css.class({ display: 'flex', flexDirection: 'column', gap: 0.75 }),
  headline: css.class({ fontSize: 'xl', fontWeight: 'semibold', lineHeight: 'snug', fontVariantNumeric: 'tabular-nums' }),
  caption: css.class({ fontSize: 'sm', color: 'fg-muted' }),
  label: css.class({ fontSize: 'xs', fontWeight: 'medium', letterSpacing: 'open', textTransform: 'uppercase', color: 'fg-subtle' }),
  player: css.class({ display: 'inline-flex', minWidth: 0, maxWidth: '100%', fontFamily: 'mono', fontSize: 'md', fontWeight: 'semibold' }),
  playerName: css.class({ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  playerHash: css.class({ flexShrink: 0, whiteSpace: 'nowrap' }),
  nowrap: css.class({ whiteSpace: 'nowrap' }),
  facts: css.class({ color: 'fg-muted', fontSize: 'sm', fontVariantNumeric: 'tabular-nums' }),
  winsA: css.class({ color: 'accent-ink' }),
  winsB: css.class({ color: 'fg' }),
  unclear: css.class({ color: 'warning-ink' }),
  sub: css.class({ color: 'fg-muted', fontSize: 'sm', fontVariantNumeric: 'tabular-nums' }),
  checks: css.class({ display: 'flex', flexWrap: 'wrap', gap: 0.75, margin: 0 }),
  check: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.5,
    paddingBlock: 0.25,
    paddingInline: 1,
    borderRadius: 'full',
    fontSize: 'sm',
    fontWeight: 'medium',
    backgroundColor: 'bg-muted',
    color: 'fg',
  }),
  checkOk: css.class({ color: 'success', fontWeight: 'bold' }),
  checkOpen: css.class({ color: 'warning', fontWeight: 'bold' }),
  checkOpenBody: css.class({ backgroundColor: 'warning-subtle', color: 'warning-ink' }),
  table: css.class({ width: '100%', tableLayout: 'fixed', borderCollapse: 'collapse', fontSize: 'sm', fontVariantNumeric: 'tabular-nums' }),
  labelCol: css.class({ width: '34%', phone: { width: '28%' } }),
  deltaCol: css.class({ width: '18%', phone: { width: '20%' } }),
  deltaScore: css.class({ fontSize: 'lg', fontWeight: 'semibold', lineHeight: 'snug' }),
  favours: css.class({ fontSize: 'xs', fontWeight: 'semibold', letterSpacing: 'open' }),
  deltaA: css.class({ color: 'accent-ink', fontWeight: 'semibold' }),
  deltaB: css.class({ color: 'fg', fontWeight: 'semibold' }),
  sectionHeading: css.class({ margin: 0, paddingBlockStart: '12px', fontSize: 'lg', fontWeight: 'semibold', color: 'fg' }),
  tally: css.class({ color: 'fg-muted', fontSize: 'sm', fontVariantNumeric: 'tabular-nums' }),
  more: css.class({
    alignSelf: 'flex-start',
    minHeight: '36px',
    paddingInline: 1.25,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'transparent',
    color: 'accent-ink',
    font: 'inherit',
    fontSize: 'sm',
    cursor: 'pointer',
    touch: { minHeight: '44px' },
    '&:hover': { backgroundColor: 'bg-hover' },
  }),
  th: css.class({
    paddingBlock: 0.75,
    paddingInline: 1,
    textAlign: 'end',
    verticalAlign: 'bottom',
    fontWeight: 'normal',
    overflow: 'hidden',
    phone: { paddingInline: 0.5 },
  }),
  rowHead: css.class({ paddingBlock: 0.75, paddingInlineEnd: '8px', textAlign: 'start', fontWeight: 'normal', color: 'fg-muted' }),
  cell: css.class({
    paddingBlock: 0.75,
    paddingInline: 1,
    textAlign: 'end',
    whiteSpace: 'nowrap',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    phone: { paddingInline: 0.5 },
  }),
  row: css.class({ '& + &': { borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' } }),
  worse: css.class({ color: 'fg-muted' }),
  better: css.class({ color: 'fg', fontWeight: 'semibold' }),
  tableCaption: css.class({ captionSide: 'top', textAlign: 'start', paddingBlockEnd: '4px', fontSize: 'sm', color: 'fg-muted' }),
  provisional: css.class({ display: 'block', textAlign: 'end', fontSize: 'xs', fontWeight: 'normal', color: 'fg-subtle' }),
  score: css.class({ fontSize: 'xl', fontWeight: 'semibold', lineHeight: 'snug' }),
  sideHead: css.class({ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 0.25, minWidth: 0 }),
  gauges: css.class({ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 3, phone: { gridTemplateColumns: 'minmax(0, 1fr)', gap: 2 } }),
  gauge: css.class({ display: 'flex', flexDirection: 'column', gap: 1, minWidth: 0 }),
  gaugeTitle: css.class({ display: 'flex', flexDirection: 'column', gap: 0.25, fontSize: 'sm', color: 'fg-muted' }),
  gaugeValue: css.class({ color: 'fg', fontWeight: 'semibold', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }),
  track: css.class({ position: 'relative', height: '12px', borderRadius: 'full', backgroundColor: 'bg-muted' }),
  middle: css.class({ position: 'absolute', top: '-7px', bottom: '-7px', width: '2px', marginInlineStart: '-1px', backgroundColor: 'fg' }),
  band: css.class({ position: 'absolute', top: 0, bottom: 0, borderRadius: 'full', backgroundColor: 'accent', opacity: 0.45 }),
  whisker: css.class({ position: 'absolute', top: '-2px', bottom: '-2px', width: '2px', marginInlineStart: '-1px', backgroundColor: 'accent-ink' }),
  point: css.class({
    position: 'absolute',
    top: '-3px',
    width: '18px',
    height: '18px',
    marginInlineStart: '-9px',
    borderRadius: 'full',
    borderWidth: '3px',
    borderStyle: 'solid',
    borderColor: 'bg-raised',
    backgroundColor: 'accent-ink',
  }),
  ends: css.class({ display: 'flex', justifyContent: 'space-between', color: 'fg-subtle', fontSize: 'xs', fontVariantNumeric: 'tabular-nums' }),
  pairs: css.class({ display: 'flex', flexDirection: 'column', gap: 0, margin: 0, padding: 0, listStyle: 'none' }),
  pair: css.class({
    display: 'grid',
    gridTemplateColumns: 'minmax(8rem, 13rem) minmax(0, 1fr)',
    alignItems: 'center',
    columnGap: 2,
    rowGap: 0.5,
    paddingBlock: 1.25,
    '& + &': { borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' },
    phone: { gridTemplateColumns: 'minmax(0, 1fr) auto' },
  }),
  task: css.class({ fontFamily: 'mono', fontSize: 'sm', overflowWrap: 'anywhere', phone: { gridRow: 1 } }),
  reason: css.class({ gridColumn: 2, fontSize: 'sm', color: 'fg-muted', lineHeight: 'tight', phone: { gridColumn: '1 / -1' } }),
  bars: css.class({ display: 'flex', flexDirection: 'column', gap: 0.5, minWidth: 0, phone: { gridColumn: '1 / -1' } }),
  bar: css.class({ display: 'grid', gridTemplateColumns: '1rem minmax(0, 1fr) 2.5rem', alignItems: 'center', gap: 0.75, fontSize: 'xs' }),
  barTrack: css.class({ height: '6px', borderRadius: 'full', backgroundColor: 'bg-muted', overflow: 'hidden' }),
  barFill: css.class({ height: '100%', borderRadius: 'full' }),
  barValue: css.class({ textAlign: 'end', color: 'fg-muted', fontVariantNumeric: 'tabular-nums' }),
  chip: css.class({
    gridColumn: 1,
    gridRow: 2,
    justifySelf: 'start',
    paddingBlock: 0.25,
    paddingInline: 1,
    borderRadius: 'full',
    fontSize: 'xs',
    fontWeight: 'semibold',
    whiteSpace: 'nowrap',
    phone: { gridRow: 1, gridColumn: 2, justifySelf: 'end' },
  }),
  chipA: css.class({ backgroundColor: 'accent-subtle', color: 'accent-ink' }),
  chipB: css.class({ backgroundColor: 'bg-muted', color: 'fg' }),
  chipTie: css.class({ backgroundColor: 'transparent', color: 'fg-muted', borderWidth: '1px', borderStyle: 'dashed', borderColor: 'border-strong' }),
  board: css.class({ display: 'flex', flexDirection: 'column', margin: 0, padding: 0, listStyle: 'none' }),
  standing: css.class({
    display: 'grid',
    gridTemplateColumns: '2rem minmax(0, 1fr) auto',
    alignItems: 'baseline',
    gap: 1.5,
    paddingBlock: 1,
    paddingInline: 0.5,
    '& + &': { borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' },
  }),
  standingBody: css.class({ display: 'flex', flexDirection: 'column', gap: 0.25, minWidth: 0 }),
  rank: css.class({ color: 'fg-subtle', fontSize: 'sm', fontVariantNumeric: 'tabular-nums' }),
  rating: css.class({ fontWeight: 'semibold', fontVariantNumeric: 'tabular-nums' }),
  matchRow: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 0.25,
    width: '100%',
    paddingBlock: 1,
    paddingInline: 1.25,
    borderWidth: '0',
    borderInlineStartWidth: '3px',
    borderStyle: 'solid',
    borderColor: 'transparent',
    borderRadius: 'md',
    backgroundColor: 'transparent',
    color: 'fg',
    font: 'inherit',
    textAlign: 'start',
    cursor: 'pointer',
    minHeight: '36px',
    touch: { minHeight: '44px' },
    '&:hover': { backgroundColor: 'bg-hover' },
    '&[aria-current="true"]': { backgroundColor: 'bg-active', borderColor: 'accent' },
  }),
  matchPlayers: css.class({ display: 'flex', flexWrap: 'wrap', alignItems: 'baseline', columnGap: 0.75, minWidth: 0 }),
}

const ArenaModel = Schema.Struct({
  matches: Rows,
  match: Schema.NullOr(Match),
  standings: Standings,
  loaded: Schema.Boolean,
  /** Every task pair shown, not only the first few. */
  allPairs: Schema.Boolean,
  error: Schema.String,
})
type ArenaModel = typeof ArenaModel.Type

const ArenaDef = Html.component({ name: 'SkillArena', model: ArenaModel, message: ArenaMessage, events: IslandEvents })

const dollars = (micros: number) => `$${(micros / 1_000_000).toFixed(micros < 10_000 ? 4 : 2)}`
const signed = (value: number) => `${value >= 0 ? '+' : '−'}${Math.abs(value).toFixed(2)}`
const percent = (value: number) => `${Math.round(value * 100)} %`
/** A position on a track as a percentage of its width, clamped to it. */
const at = (value: number, low: number, high: number) => `${Math.min(100, Math.max(0, ((value - low) / (high - low)) * 100)).toFixed(2)}%`

type MatchValue = typeof Match.Type
type SideValue = MatchValue['a']

/** A player as its name and `@hash8`: the name gives way first, so two versions of one skill stay told apart. */
const playerView = ArenaDef.fragment((h, _model: ArenaModel, player: string, hashOnly = false) => {
  if (player === 'none') return h.span.class(styles.player).children(h.span.class(styles.playerName).children('no skill'))
  const at_ = player.lastIndexOf('@')
  return h.span
    .class(styles.player)
    .attr('title', player)
    .children(
      at_ < 0 || !hashOnly ? h.span.class(styles.playerName).children(at_ < 0 ? player : player.slice(0, at_)) : [],
      at_ < 0 ? [] : h.span.class(styles.playerHash).children(player.slice(at_)),
    )
})

/** Two versions of one skill: the name once, then only the hashes tell the sides apart. */
const sharedSkill = (match: MatchValue) => (match.a.skill !== null && match.a.skill === match.b.skill ? match.a.skill : null)
const shortName = (match: MatchValue, side: SideValue) =>
  side.player === 'none' ? 'no skill' : sharedSkill(match) === null ? side.player : side.player.slice(side.player.lastIndexOf('@'))

/** The judge's win rate still crosses 50 %: the score lead is real, but the judge has not settled it yet. */
const judgeOpen = (match: MatchValue) => match.winRate !== null && (match.winRateLow ?? 0) <= 0.5 && (match.winRateHigh ?? 1) >= 0.5

/** The verdict word: `wins` only when both the score and the judge agree, `leads` while the judge is still open. */
const verdictWord = (match: MatchValue) => (match.verdict === 'unclear' ? 'Unclear' : `${match.verdict.toUpperCase()} ${judgeOpen(match) ? 'leads' : 'wins'}`)

/** The two tests behind the verdict, each settled or not: the score difference, then the blind judge. */
const checksOf = (match: MatchValue) => [
  match.verdict === 'unclear' ? { id: 'score', settled: false, text: 'Score: within chance' } : { id: 'score', settled: true, text: 'Score: significant' },
  match.winRate === null
    ? { id: 'judge', settled: true, text: 'Judge: not run' }
    : judgeOpen(match)
      ? { id: 'judge', settled: false, text: 'Judge: not settled yet (crosses 50 %)' }
      : { id: 'judge', settled: true, text: 'Judge: agrees' },
]

const sideHead = ArenaDef.fragment(
  (h, model: ArenaModel, input: { readonly label: string; readonly side: SideValue; readonly color: string; readonly hashOnly: boolean }) =>
    h.th
      .attr('scope', 'col')
      .attr('data-arena-side', input.label)
      .class(styles.th)
      .children(
        h.div
          .class(styles.sideHead)
          .children(
            h.span.class(styles.label).style({ color: input.color }).children(`Side ${input.label}`),
            playerView(h, model, input.side.player, input.hashOnly),
            h.span.class(styles.score).children(input.side.score.toFixed(2)),
          ),
      ),
)

type Metric = {
  readonly id: string
  readonly label: string
  readonly a: string
  readonly b: string
  /** A − B in the row's own unit, or `—` when one side has no value. */
  readonly delta: string
  readonly better: 'a' | 'b' | null
}

/** A difference with its sign first, the magnitude in the row's unit: `+3`, `−22K tok`, `+41s`. */
const difference = (value: number, unit: (magnitude: number) => string) => (value === 0 ? '0' : `${value > 0 ? '+' : '−'}${unit(Math.abs(value))}`)

const metricsOf = (match: MatchValue): ReadonlyArray<Metric> => {
  const { a, b } = match
  const higher = (x: number, y: number): Metric['better'] => (x === y ? null : x > y ? 'a' : 'b')
  const lower = (x: number, y: number): Metric['better'] => (x === y ? null : x < y ? 'a' : 'b')
  const rate = (value: number | null) => (value === null ? '—' : percent(value))
  const ratePoints = (x: number | null, y: number | null) => (x === null || y === null ? '—' : difference(Math.round((x - y) * 100), n => `${n} pts`))
  const loads = (side: SideValue) => (side.skill === null ? '—' : `${side.loaded}/${side.runs}`)
  const tokens = (side: SideValue) => side.inputTokens + side.outputTokens
  const count = (n: number) => `${n}`
  return [
    {
      id: 'passed',
      label: 'Runs passed',
      a: `${a.passed}/${a.runs}`,
      b: `${b.passed}/${b.runs}`,
      delta: difference(a.passed - b.passed, count),
      better: higher(a.passed / a.runs, b.passed / b.runs),
    },
    {
      id: 'loaded',
      label: 'Skill loaded',
      a: loads(a),
      b: loads(b),
      delta: a.skill === null || b.skill === null ? '—' : difference(a.loaded - b.loaded, count),
      better: null,
    },
    {
      id: 'recall',
      label: 'Trigger recall',
      a: rate(match.triggers.a.recall),
      b: rate(match.triggers.b.recall),
      delta: ratePoints(match.triggers.a.recall, match.triggers.b.recall),
      better: null,
    },
    {
      id: 'specificity',
      label: 'Trigger specificity',
      a: rate(match.triggers.a.specificity),
      b: rate(match.triggers.b.specificity),
      delta: ratePoints(match.triggers.a.specificity, match.triggers.b.specificity),
      better: null,
    },
    {
      id: 'cost',
      label: 'Cost',
      a: dollars(a.costMicros),
      b: dollars(b.costMicros),
      delta: difference(a.costMicros - b.costMicros, dollars),
      better: lower(a.costMicros, b.costMicros),
    },
    {
      id: 'tokens',
      label: 'Tokens',
      a: TextKit.tokens(tokens(a)),
      b: TextKit.tokens(tokens(b)),
      // The row says Tokens; the Δ drops the unit so `+22K B` fits a phone column.
      delta: difference(tokens(a) - tokens(b), n => TextKit.tokens(n).replace(/ tok$/, '')),
      better: lower(tokens(a), tokens(b)),
    },
    {
      id: 'time',
      label: 'Time',
      a: TextKit.duration({ millis: a.millis }),
      b: TextKit.duration({ millis: b.millis }),
      delta: difference(a.millis - b.millis, millis => TextKit.duration({ millis })),
      better: lower(a.millis, b.millis),
    },
  ].filter(metric => metric.a !== '—' || metric.b !== '—')
}

const metricsTable = ArenaDef.fragment((h, model: ArenaModel, match: MatchValue) =>
  h.table.class(styles.table).children(
    sharedSkill(match) === null ? [] : h.caption.class(styles.tableCaption).children(`Two versions of ${sharedSkill(match)}`),
    h.thead.children(
      h.tr.children(
        h.td.class(`${styles.labelCol} ${styles.rowHead}`).style({ verticalAlign: 'bottom' }).children('Score (0–1)'),
        sideHead(h, model, { label: 'A', side: match.a, color: sideA, hashOnly: sharedSkill(match) !== null }),
        sideHead(h, model, { label: 'B', side: match.b, color: sideB, hashOnly: sharedSkill(match) !== null }),
        h.th
          .attr('scope', 'col')
          .attr('data-arena-side', 'delta')
          .class(`${styles.th} ${styles.deltaCol}`)
          .children(
            h.div
              .class(styles.sideHead)
              .children(
                h.span.class(styles.label).children('Δ A − B'),
                h.span
                  .class(`${styles.deltaScore} ${match.scoreDelta > 0 ? styles.deltaA : match.scoreDelta < 0 ? styles.deltaB : ''}`)
                  .children(signed(match.scoreDelta)),
              ),
          ),
      ),
    ),
    h.tbody.children(
      ...metricsOf(match)
        .filter(metric => metric.a !== metric.b)
        .map(metric => {
          const tone = (side: 'a' | 'b') => (metric.better === null ? '' : metric.better === side ? styles.better : styles.worse)
          return h.tr
            .key(metric.id)
            .attr('data-arena-metric', metric.id)
            .class(styles.row)
            .children(
              h.th.attr('scope', 'row').class(styles.rowHead).children(metric.label),
              h.td.class(`${styles.cell} ${tone('a')}`).children(metric.a),
              h.td.class(`${styles.cell} ${tone('b')}`).children(metric.b),
              h.td
                .class(`${styles.cell} ${metric.better === 'a' ? styles.deltaA : metric.better === 'b' ? styles.deltaB : styles.worse}`)
                .attr('title', metric.better === null ? 'Neither side is better here' : `Favours ${metric.better.toUpperCase()}`)
                .children(metric.delta, metric.better === null ? [] : h.span.class(styles.favours).children(` ${metric.better.toUpperCase()}`)),
            )
        }),
    ),
  ),
)

/** Rows both sides share, said once under the table instead of as dimmed duplicates. */
const sameLine = ArenaDef.fragment((h, _model: ArenaModel, match: MatchValue) => {
  const same = metricsOf(match).filter(metric => metric.a === metric.b)
  return same.length === 0
    ? []
    : h.p
        .attr('data-arena-same', '')
        .class(styles.caption)
        .style({ margin: '0' })
        .children(`Same on both sides: ${same.map(metric => `${metric.label.toLowerCase()} ${metric.a}`).join(', ')}`)
})

const gauge = ArenaDef.fragment(
  (
    h,
    _model: ArenaModel,
    input: {
      readonly id: string
      readonly title: string
      readonly value: string
      readonly low: number
      readonly high: number
      readonly mean: number
      readonly range: readonly [number, number]
      readonly ends: readonly [string, string, string]
    },
  ) =>
    h.div
      .attr('data-arena-gauge', input.id)
      .class(styles.gauge)
      .children(
        h.div.class(styles.gaugeTitle).children(h.span.children(input.title), h.span.class(styles.gaugeValue).children(input.value)),
        h.div
          .class(styles.track)
          .attr('role', 'img')
          .attr('aria-label', `${input.title} ${input.value}`)
          .children(
            h.span
              .class(styles.band)
              .style({ insetInlineStart: at(input.low, ...input.range), insetInlineEnd: `calc(100% - ${at(input.high, ...input.range)})` }),
            h.span.class(styles.middle).style({ insetInlineStart: '50%' }),
            h.span.class(styles.whisker).style({ insetInlineStart: at(input.low, ...input.range) }),
            h.span.class(styles.whisker).style({ insetInlineStart: at(input.high, ...input.range) }),
            h.span.class(styles.point).style({ insetInlineStart: at(input.mean, ...input.range) }),
          ),
        h.div.class(styles.ends).children(...input.ends.map(end => h.span.children(end))),
      ),
)

const bar = ArenaDef.fragment((h, _model: ArenaModel, input: { readonly label: string; readonly score: number; readonly color: string }) =>
  h.div
    .class(styles.bar)
    .children(
      h.span.style({ color: input.color, fontWeight: '600' }).children(input.label),
      h.div.class(styles.barTrack).children(h.div.class(styles.barFill).style({ width: at(input.score, 0, 1), backgroundColor: input.color })),
      h.span.class(styles.barValue).children(input.score.toFixed(2)),
    ),
)

const winnerText = (winner: 'a' | 'b' | 'tie' | null) => (winner === null ? 'not judged' : `Judge: ${winner === 'tie' ? 'tie' : winner.toUpperCase()}`)
const winnerChip = (winner: 'a' | 'b' | 'tie' | null) => (winner === 'a' ? styles.chipA : winner === 'b' ? styles.chipB : styles.chipTie)

/** Task pairs shown before `Show all`; one more than this shows them all, since a button for one row costs as much as the row. */
const pairsShown = 3

const versusCard = ArenaDef.fragment((h, model: ArenaModel, match: MatchValue) => {
  const checks = checksOf(match)
  const lead = match.verdict === 'b' ? -match.scoreDelta : match.scoreDelta
  const winner = match.verdict === 'b' ? match.b : match.a
  const loser = match.verdict === 'b' ? match.a : match.b
  /** The score gauge spans ±0.5 unless the interval reaches past it, so a small difference is not a speck on a wide track. */
  const reach = Math.max(0.5, Math.ceil(Math.max(Math.abs(match.scoreDeltaLow), Math.abs(match.scoreDeltaHigh)) * 2) / 2)
  return h.article
    .attr('data-arena-match', match.id)
    .class(styles.card)
    .children(
      h.div.class(styles.hero).children(
        h.span.class(styles.headline).children(
          h.span
            .attr('data-arena-verdict', match.verdict)
            .class(match.verdict === 'unclear' || judgeOpen(match) ? styles.unclear : match.verdict === 'a' ? styles.winsA : styles.winsB)
            .children(verdictWord(match)),
          match.verdict === 'unclear' ? `: ${signed(match.scoreDelta)} points, within chance` : ` by ${lead.toFixed(2)} points`,
        ),
        match.verdict === 'unclear' ? [] : h.span.class(styles.sub).children(`${shortName(match, winner)} over ${shortName(match, loser)}`),
        h.span
          .class(styles.sub)
          .children(
            h.span.class(styles.nowrap).children(`on a 0–1 scale · 95 % [${signed(match.scoreDeltaLow)}, ${signed(match.scoreDeltaHigh)}]`),
            ' · ',
            h.span.class(styles.nowrap).children(TextKit.plural({ count: match.pairs.length || match.a.runs, one: match.pairs.length === 0 ? 'run' : 'pair' })),
          ),
        h.p
          .attr('data-arena-note', checks.every(check => check.settled) ? 'clear' : 'caution')
          .class(styles.checks)
          .children(
            ...checks.map(check =>
              h.span
                .attr('data-arena-check', check.id)
                .class(check.settled ? styles.check : `${styles.check} ${styles.checkOpenBody}`)
                .children(
                  h.span
                    .class(check.settled ? styles.checkOk : styles.checkOpen)
                    .attr('aria-hidden', 'true')
                    .children(check.settled ? '✓' : '?'),
                  check.text,
                ),
            ),
          ),
      ),
      metricsTable(h, model, match),
      sameLine(h, model, match),
      h.div.class(styles.gauges).children(
        gauge(h, model, {
          id: 'delta',
          title: 'Score difference, A − B (95 % bootstrap)',
          value: `${signed(match.scoreDelta)} [${signed(match.scoreDeltaLow)}, ${signed(match.scoreDeltaHigh)}]`,
          low: match.scoreDeltaLow,
          high: match.scoreDeltaHigh,
          mean: match.scoreDelta,
          range: [-reach, reach],
          ends: [`${signed(-reach)} B better`, '0', `A better ${signed(reach)}`],
        }),
        match.winRate === null
          ? h.span.class(styles.facts).children('Win rate: no pair was judged (a match without a judge scores only).')
          : gauge(h, model, {
              id: 'win',
              title: 'A’s win rate by the judge, a tie counts half (95 % Wilson)',
              value: `${percent(match.winRate)} [${percent(match.winRateLow ?? 0)}, ${percent(match.winRateHigh ?? 1)}]`,
              low: match.winRateLow ?? 0,
              high: match.winRateHigh ?? 1,
              mean: match.winRate,
              range: [0, 1],
              ends: ['0 %', '50 % chance', '100 %'],
            }),
      ),
      match.pairs.length === 0
        ? []
        : h.div.class(styles.section).children(
            h.h3.class(styles.heading).children('Each task: rubric score per side, then the blind judge’s pick'),
            h.span
              .attr('data-arena-tally', '')
              .class(styles.tally)
              .children(
                `Judge picked A ${match.pairs.filter(pair => pair.winner === 'a').length} · B ${match.pairs.filter(pair => pair.winner === 'b').length} · tie ${match.pairs.filter(pair => pair.winner === 'tie').length}`,
              ),
            h.ul
              .attr('data-arena-pairs', '')
              .class(styles.pairs)
              .children(
                ...(model.allPairs || match.pairs.length <= pairsShown + 1 ? match.pairs : match.pairs.slice(0, pairsShown)).map(pair =>
                  h.li
                    .key(`${pair.task}#${pair.attempt}`)
                    .attr('data-arena-pair', `${pair.task}#${pair.attempt}`)
                    .attr('data-winner', pair.winner ?? 'none')
                    .class(styles.pair)
                    .children(
                      h.span.class(styles.task).children(`${pair.task} #${pair.attempt}`),
                      h.div
                        .class(styles.bars)
                        .children(
                          bar(h, model, { label: 'A', score: pair.aScore, color: sideA }),
                          bar(h, model, { label: 'B', score: pair.bScore, color: sideB }),
                        ),
                      h.span.class(`${styles.chip} ${winnerChip(pair.winner)}`).children(winnerText(pair.winner)),
                      pair.reason === '' ? [] : h.span.class(styles.reason).children(pair.reason),
                    ),
                ),
              ),
            match.pairs.length <= pairsShown + 1
              ? []
              : h.button
                  .attr('type', 'button')
                  .attr('data-arena-more', '')
                  .attr('aria-expanded', model.allPairs ? 'true' : 'false')
                  .class(styles.more)
                  .on('click', ArenaMessage.ToggledPairs())
                  .children(model.allPairs ? 'Show fewer tasks' : `Show all ${match.pairs.length} tasks`),
          ),
      h.span
        .attr('data-arena-setup', '')
        .class(styles.facts)
        .children(
          [
            match.mode === 'installed' ? 'Setup: skill installed, found by its description' : 'Setup: skill inlined in the prompt',
            `Agent: ${match.model ?? 'default model'}`,
            ...(match.judgeModel === null ? [] : [`Judge: ${match.judgeModel}`, `Judge cost: ${dollars(match.judgeCostMicros)}`]),
            ...(match.dry ? ['dry'] : []),
          ].join(' · '),
        ),
    )
})

/** Under 3 matches a rating can still move a lot; said once when every row is that young, else per row. */
const provisionalUnder = 3

const leaderboard = ArenaDef.fragment((h, model: ArenaModel) => {
  const allProvisional = model.standings.every(row => row.matches < provisionalUnder)
  return h.div.class(styles.section).children(
    h.h2.class(styles.sectionHeading).children('Leaderboard (Elo, from 1000)'),
    allProvisional
      ? h.span.attr('data-arena-provisional', '').class(styles.facts).children(`Provisional: every player has fewer than ${provisionalUnder} matches.`)
      : [],
    h.ol
      .attr('data-arena-leaderboard', '')
      .class(styles.board)
      .children(
        ...model.standings.map((row, index) =>
          h.li
            .key(row.player)
            .attr('data-arena-standing', row.player)
            .class(styles.standing)
            .children(
              h.span.class(styles.rank).children(`${index + 1}`),
              h.span
                .class(styles.standingBody)
                .children(
                  playerView(h, model, row.player),
                  h.span
                    .class(styles.facts)
                    .children(`${row.wins} W · ${row.losses} L · ${row.ties} T · ${TextKit.plural({ count: row.matches, one: 'match', many: 'matches' })}`),
                ),
              h.span
                .class(styles.rating)
                .children(
                  row.rating.toFixed(0),
                  !allProvisional && row.matches < provisionalUnder
                    ? h.span
                        .class(styles.provisional)
                        .attr('title', `Fewer than ${provisionalUnder} matches: the rating can still move a lot`)
                        .children('provisional')
                    : [],
                ),
            ),
        ),
      ),
  )
})

const matchList = ArenaDef.fragment((h, model: ArenaModel) =>
  h.div.class(styles.section).children(
    h.h2.class(styles.sectionHeading).children('Matches'),
    h.ul
      .attr('data-arena-matches', '')
      .class(panelClasses.list)
      .children(
        ...model.matches.map(row =>
          h.li.key(row.id).children(
            h.button
              .attr('type', 'button')
              .attr('data-arena-open', row.id)
              .attr('aria-current', model.match?.id === row.id ? 'true' : 'false')
              .class(styles.matchRow)
              .on('click', () => ArenaMessage.ClickedMatch({ id: row.id }))
              .children(
                h.span.class(styles.matchPlayers).children(playerView(h, model, row.a), h.span.class(styles.facts).children('vs'), playerView(h, model, row.b)),
                h.span
                  .class(styles.facts)
                  .children(
                    [
                      row.verdict === 'unclear'
                        ? 'unclear'
                        : `${(row.verdict === 'a' ? row.a : row.b).replace(/^.*@/, '@')} ${row.judgeOpen ? 'leads' : 'wins'}`,
                      `Δ ${signed(row.scoreDelta)}`,
                      ...(row.winRate === null ? [] : [`win ${percent(row.winRate)}`]),
                      `${TextKit.plural({ count: Math.round(row.runs / 2), one: 'run' })} a side`,
                      ...(row.dry ? ['dry'] : []),
                    ].join(' · '),
                  ),
              ),
          ),
        ),
      ),
  ),
)

export const ArenaNoDeps = ArenaDef.make({
  init: $ => $.set({ matches: [], match: null, standings: [], loaded: false, error: '', allPairs: false }).run(LoadArena.make()),
  update: {
    Loaded: ($, { matches, match, standings }) => $.evolve({ matches, match, standings, loaded: true, error: '' }),
    Failed: ($, { message }) => $.evolve({ error: message, loaded: true }),
    ClickedMatch: ($, { id }) => $.run(OpenMatch.make({ id })),
    Opened: ($, { match }) => $.evolve({ match, allPairs: false }),
    ToggledPairs: $ => $.evolve({ allPairs: !$.model.allPairs }),
  },
  view: (h, model) =>
    h.section
      .attr('id', 'skill-arena')
      .attr('data-panel-page', '')
      .class(panelClasses.pageLane)
      .children(
        PanelParts.header(h, {
          title: 'Skill arena',
          count: model.loaded && model.error === '' ? model.matches.length : undefined,
          subtitle: 'Skills played against each other or against no skill, judged blind in both orders.',
        }),
        model.error === '' ? [] : PanelParts.error(h, { message: model.error, id: 'arena-error' }),
        !model.loaded
          ? PanelParts.loading(h, { label: 'Loading matches', rows: 3 })
          : model.match === null
            ? h.div.attr('data-arena-empty', '').children(
                PanelParts.empty(h, {
                  icon: panelIcons.check,
                  title: 'No match yet.',
                  text: 'Lint a skill with notre skill-bench lint, then play it with notre skill-bench estimate and notre skill-bench run.',
                }),
              )
            : h.div
                .class(styles.section)
                .children(versusCard(h, model, model.match), model.standings.length === 0 ? [] : leaderboard(h, model), matchList(h, model)),
      ),
})

/** Skill arena on Effect UI: its reads go through the page's connection. */
export const Arena = ArenaNoDeps.pipe(Component.provide([LoadArena.layer, OpenMatch.layer]))

export default { component: Arena, events: IslandEvents } satisfies IslandModule
