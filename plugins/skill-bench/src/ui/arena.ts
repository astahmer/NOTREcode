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
  heroLine: css.class({ display: 'flex', flexWrap: 'wrap', alignItems: 'center', columnGap: 1.25, rowGap: 0.5 }),
  headline: css.class({ fontSize: 'xl', fontWeight: 'semibold', lineHeight: 'snug', fontVariantNumeric: 'tabular-nums' }),
  note: css.class({ display: 'flex', alignItems: 'baseline', gap: 0.75, margin: 0, fontSize: 'sm', color: 'fg-muted', lineHeight: 'tight', maxWidth: '80ch' }),
  noteMark: css.class({ flexShrink: 0, width: '8px', height: '8px', borderRadius: 'full', backgroundColor: 'success' }),
  cautionMark: css.class({ backgroundColor: 'warning' }),
  caption: css.class({ fontSize: 'sm', color: 'fg-muted' }),
  label: css.class({ fontSize: 'xs', fontWeight: 'medium', letterSpacing: 'open', textTransform: 'uppercase', color: 'fg-subtle' }),
  player: css.class({ display: 'inline-flex', minWidth: 0, maxWidth: '100%', fontFamily: 'mono', fontSize: 'md', fontWeight: 'semibold' }),
  playerName: css.class({ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  playerHash: css.class({ flexShrink: 0, whiteSpace: 'nowrap' }),
  nowrap: css.class({ whiteSpace: 'nowrap' }),
  facts: css.class({ color: 'fg-muted', fontSize: 'sm', fontVariantNumeric: 'tabular-nums' }),
  verdict: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    paddingBlock: 0.5,
    paddingInline: 1.5,
    borderRadius: 'full',
    fontSize: 'base',
    fontWeight: 'semibold',
    whiteSpace: 'nowrap',
  }),
  winsA: css.class({ backgroundColor: 'accent-subtle', color: 'accent-ink' }),
  winsB: css.class({ backgroundColor: 'bg-muted', color: 'fg' }),
  unclear: css.class({ backgroundColor: 'warning-subtle', color: 'warning-ink' }),
  table: css.class({ width: '100%', tableLayout: 'fixed', borderCollapse: 'collapse', fontSize: 'sm', fontVariantNumeric: 'tabular-nums' }),
  labelCol: css.class({ width: '40%', phone: { width: '36%' } }),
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
  same: css.class({ color: 'fg-subtle' }),
  better: css.class({ fontWeight: 'semibold' }),
  score: css.class({ fontSize: 'xl', fontWeight: 'semibold', lineHeight: 'snug' }),
  sideHead: css.class({ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 0.25, minWidth: 0 }),
  gauges: css.class({ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 3, phone: { gridTemplateColumns: 'minmax(0, 1fr)', gap: 2 } }),
  gauge: css.class({ display: 'flex', flexDirection: 'column', gap: 1, minWidth: 0 }),
  gaugeTitle: css.class({ display: 'flex', flexDirection: 'column', gap: 0.25, fontSize: 'sm', color: 'fg-muted' }),
  gaugeValue: css.class({ color: 'fg', fontWeight: 'semibold', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }),
  track: css.class({ position: 'relative', height: '12px', borderRadius: 'full', backgroundColor: 'bg-muted' }),
  middle: css.class({ position: 'absolute', top: '-4px', bottom: '-4px', width: '2px', marginInlineStart: '-1px', backgroundColor: 'fg-subtle' }),
  band: css.class({ position: 'absolute', top: 0, bottom: 0, borderRadius: 'full', backgroundColor: 'accent', opacity: 0.45 }),
  whisker: css.class({ position: 'absolute', top: '-3px', bottom: '-3px', width: '2px', marginInlineStart: '-1px', backgroundColor: 'accent-ink' }),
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
    gridTemplateColumns: 'minmax(8rem, 13rem) minmax(0, 1fr) 5.5rem',
    alignItems: 'center',
    columnGap: 2,
    rowGap: 0.5,
    paddingBlock: 1.25,
    '& + &': { borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' },
    phone: { gridTemplateColumns: 'minmax(0, 1fr) auto' },
  }),
  task: css.class({ fontFamily: 'mono', fontSize: 'sm', overflowWrap: 'anywhere', phone: { gridRow: 1 } }),
  reason: css.class({ gridColumn: '2 / -1', fontSize: 'sm', color: 'fg-muted', lineHeight: 'tight', phone: { gridColumn: '1 / -1' } }),
  bars: css.class({ display: 'flex', flexDirection: 'column', gap: 0.5, minWidth: 0, phone: { gridColumn: '1 / -1' } }),
  bar: css.class({ display: 'grid', gridTemplateColumns: '1rem minmax(0, 1fr) 2.5rem', alignItems: 'center', gap: 0.75, fontSize: 'xs' }),
  barTrack: css.class({ height: '6px', borderRadius: 'full', backgroundColor: 'bg-muted', overflow: 'hidden' }),
  barFill: css.class({ height: '100%', borderRadius: 'full' }),
  barValue: css.class({ textAlign: 'end', color: 'fg-muted', fontVariantNumeric: 'tabular-nums' }),
  chip: css.class({
    justifySelf: 'end',
    paddingBlock: 0.25,
    paddingInline: 1,
    borderRadius: 'full',
    fontSize: 'xs',
    fontWeight: 'semibold',
    whiteSpace: 'nowrap',
    phone: { gridRow: 1, gridColumn: 2 },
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

/** The lead line: who won and by how much, the interval and the pairs behind it, and whether the judge agrees. */
const heroNote = (match: MatchValue) => {
  if (match.verdict === 'unclear') return { text: match.summary, caution: true }
  const judgeOpen = match.winRate !== null && (match.winRateLow ?? 0) <= 0.5 && (match.winRateHigh ?? 1) >= 0.5
  if (judgeOpen)
    return { text: 'Score difference significant · judge preference not yet (its interval crosses 50 %): more pairs would settle it.', caution: true }
  return {
    text:
      match.winRate === null
        ? 'Score difference significant · scored only, no judge compared the pairs.'
        : 'Score difference significant · the judge’s picks agree.',
    caution: false,
  }
}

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

type Metric = { readonly id: string; readonly label: string; readonly a: string; readonly b: string; readonly better: 'a' | 'b' | null }

const metricsOf = (match: MatchValue): ReadonlyArray<Metric> => {
  const { a, b } = match
  const higher = (x: number, y: number): Metric['better'] => (x === y ? null : x > y ? 'a' : 'b')
  const lower = (x: number, y: number): Metric['better'] => (x === y ? null : x < y ? 'a' : 'b')
  const rate = (value: number | null) => (value === null ? '—' : percent(value))
  const loads = (side: SideValue) => (side.skill === null ? '—' : `${side.loaded}/${side.runs}`)
  return [
    { id: 'passed', label: 'Runs passed', a: `${a.passed}/${a.runs}`, b: `${b.passed}/${b.runs}`, better: higher(a.passed / a.runs, b.passed / b.runs) },
    { id: 'loaded', label: 'Skill loaded', a: loads(a), b: loads(b), better: null },
    { id: 'recall', label: 'Trigger recall', a: rate(match.triggers.a.recall), b: rate(match.triggers.b.recall), better: null },
    { id: 'specificity', label: 'Trigger specificity', a: rate(match.triggers.a.specificity), b: rate(match.triggers.b.specificity), better: null },
    { id: 'cost', label: 'Cost', a: dollars(a.costMicros), b: dollars(b.costMicros), better: lower(a.costMicros, b.costMicros) },
    {
      id: 'tokens',
      label: 'Tokens',
      a: TextKit.tokens(a.inputTokens + a.outputTokens),
      b: TextKit.tokens(b.inputTokens + b.outputTokens),
      better: lower(a.inputTokens + a.outputTokens, b.inputTokens + b.outputTokens),
    },
    { id: 'time', label: 'Time', a: TextKit.duration({ millis: a.millis }), b: TextKit.duration({ millis: b.millis }), better: lower(a.millis, b.millis) },
  ].filter(metric => metric.a !== '—' || metric.b !== '—')
}

const metricsTable = ArenaDef.fragment((h, model: ArenaModel, match: MatchValue) =>
  h.table.class(styles.table).children(
    h.thead.children(
      h.tr.children(
        h.td
          .class(`${styles.labelCol} ${styles.rowHead}`)
          .style({ verticalAlign: 'bottom' })
          .children(
            sharedSkill(match) === null ? 'Score (0–1)' : [h.div.class(styles.caption).children(`Two versions of ${sharedSkill(match)}`), 'Score (0–1)'],
          ),
        sideHead(h, model, { label: 'A', side: match.a, color: sideA, hashOnly: sharedSkill(match) !== null }),
        sideHead(h, model, { label: 'B', side: match.b, color: sideB, hashOnly: sharedSkill(match) !== null }),
      ),
    ),
    h.tbody.children(
      ...metricsOf(match).map(metric => {
        const tone = (side: 'a' | 'b') => (metric.a === metric.b ? styles.same : metric.better === side ? styles.better : '')
        return h.tr
          .key(metric.id)
          .attr('data-arena-metric', metric.id)
          .class(styles.row)
          .children(
            h.th.attr('scope', 'row').class(styles.rowHead).children(metric.label),
            h.td.class(`${styles.cell} ${tone('a')}`).children(metric.a),
            h.td.class(`${styles.cell} ${tone('b')}`).children(metric.b),
          )
      }),
    ),
  ),
)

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

const winnerText = (winner: 'a' | 'b' | 'tie' | null) => (winner === null ? 'not judged' : winner === 'tie' ? 'tie' : `${winner.toUpperCase()} wins`)
const winnerChip = (winner: 'a' | 'b' | 'tie' | null) => (winner === 'a' ? styles.chipA : winner === 'b' ? styles.chipB : styles.chipTie)

const versusCard = ArenaDef.fragment((h, model: ArenaModel, match: MatchValue) => {
  const note = heroNote(match)
  const lead = match.verdict === 'b' ? -match.scoreDelta : match.scoreDelta
  const winner = match.verdict === 'b' ? match.b : match.a
  return h.article
    .attr('data-arena-match', match.id)
    .class(styles.card)
    .children(
      h.div.class(styles.hero).children(
        h.div.class(styles.heroLine).children(
          h.span
            .attr('data-arena-verdict', match.verdict)
            .class(`${styles.verdict} ${match.verdict === 'unclear' ? styles.unclear : match.verdict === 'a' ? styles.winsA : styles.winsB}`)
            .children(match.verdict === 'unclear' ? 'Unclear' : `${match.verdict.toUpperCase()} wins`),
          h.span
            .class(styles.headline)
            .children(
              match.verdict === 'unclear' ? `${signed(match.scoreDelta)} points, not beyond chance` : `${shortName(match, winner)} by ${signed(lead)} points`,
            ),
          h.span
            .class(styles.facts)
            .children(
              h.span.class(styles.nowrap).children(`of 1 · 95 % [${signed(match.scoreDeltaLow)}, ${signed(match.scoreDeltaHigh)}]`),
              ' · ',
              h.span
                .class(styles.nowrap)
                .children(TextKit.plural({ count: match.pairs.length || match.a.runs, one: match.pairs.length === 0 ? 'run' : 'pair' })),
            ),
        ),
        h.p
          .attr('data-arena-note', note.caution ? 'caution' : 'clear')
          .class(styles.note)
          .children(
            h.span.class(note.caution ? `${styles.noteMark} ${styles.cautionMark}` : styles.noteMark).attr('aria-hidden', 'true'),
            h.span.children(note.text),
          ),
      ),
      metricsTable(h, model, match),
      h.div.class(styles.gauges).children(
        gauge(h, model, {
          id: 'delta',
          title: 'Score difference, A − B (95 % bootstrap)',
          value: `${signed(match.scoreDelta)} [${signed(match.scoreDeltaLow)}, ${signed(match.scoreDeltaHigh)}]`,
          low: match.scoreDeltaLow,
          high: match.scoreDeltaHigh,
          mean: match.scoreDelta,
          range: [-1, 1],
          ends: ['B better', '0', 'A better'],
        }),
        match.winRate === null
          ? h.span.class(styles.facts).children('Win rate: no pair was judged (a match without a judge scores only).')
          : gauge(h, model, {
              id: 'win',
              title: 'A’s win rate by the judge (95 % Wilson)',
              value: `${percent(match.winRate)} [${percent(match.winRateLow ?? 0)}, ${percent(match.winRateHigh ?? 1)}]`,
              low: match.winRateLow ?? 0,
              high: match.winRateHigh ?? 1,
              mean: match.winRate,
              range: [0, 1],
              ends: ['0 %', '50 % chance', '100 %'],
            }),
      ),
      h.span
        .class(styles.facts)
        .children(
          [
            match.mode === 'installed' ? 'Skill installed, found by its description' : 'Skill inlined in the prompt',
            `agent ${match.model ?? 'default model'}`,
            ...(match.judgeModel === null ? [] : [`judge ${match.judgeModel} ${dollars(match.judgeCostMicros)}`]),
            ...(match.dry ? ['dry'] : []),
          ].join(' · '),
        ),
      match.pairs.length === 0
        ? []
        : h.div.class(styles.section).children(
            h.h3.class(styles.heading).children('Each task: rubric score per side, then the blind judge’s pick'),
            h.ul
              .attr('data-arena-pairs', '')
              .class(styles.pairs)
              .children(
                ...match.pairs.map(pair =>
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
          ),
    )
})

const leaderboard = ArenaDef.fragment((h, model: ArenaModel) =>
  h.div.class(styles.section).children(
    h.h2.class(styles.heading).children('Leaderboard (Elo, from 1000)'),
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
              h.span.class(styles.rating).children(row.rating.toFixed(0)),
            ),
        ),
      ),
  ),
)

const matchList = ArenaDef.fragment((h, model: ArenaModel) =>
  h.div.class(styles.section).children(
    h.h2.class(styles.heading).children('Matches'),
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
                      row.verdict === 'unclear' ? 'unclear' : `${(row.verdict === 'a' ? row.a : row.b).replace(/^.*@/, '@')} wins`,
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
  init: $ => $.set({ matches: [], match: null, standings: [], loaded: false, error: '' }).run(LoadArena.make()),
  update: {
    Loaded: ($, { matches, match, standings }) => $.evolve({ matches, match, standings, loaded: true, error: '' }),
    Failed: ($, { message }) => $.evolve({ error: message, loaded: true }),
    ClickedMatch: ($, { id }) => $.run(OpenMatch.make({ id })),
    Opened: ($, { match }) => $.evolve({ match }),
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
