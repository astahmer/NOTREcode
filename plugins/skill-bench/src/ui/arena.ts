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
  headline: css.class({ fontSize: 'xl', fontWeight: 'semibold', lineHeight: 'snug', fontVariantNumeric: 'tabular-nums' }),
  caption: css.class({ fontSize: 'sm', color: 'fg-muted' }),
  label: css.class({ fontSize: 'xs', fontWeight: 'medium', letterSpacing: 'open', textTransform: 'uppercase', color: 'fg-subtle' }),
  player: css.class({ display: 'inline-flex', minWidth: 0, maxWidth: '100%', fontFamily: 'mono', fontSize: 'md', fontWeight: 'semibold' }),
  playerName: css.class({ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  playerHash: css.class({ flexShrink: 0, whiteSpace: 'nowrap' }),
  nowrap: css.class({ whiteSpace: 'nowrap' }),
  facts: css.class({ color: 'fg-muted', fontSize: 'sm', fontVariantNumeric: 'tabular-nums' }),
  unclear: css.class({ color: 'warning-ink' }),
  sub: css.class({ color: 'fg-muted', fontSize: 'sm', fontVariantNumeric: 'tabular-nums' }),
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
  worse: css.class({ color: 'fg-muted' }),
  better: css.class({ color: 'fg', fontWeight: 'semibold' }),
  provisional: css.class({ display: 'block', textAlign: 'end', fontSize: 'xs', fontWeight: 'normal', color: 'fg-subtle' }),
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
  hero: css.class({ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 0.75, textAlign: 'center' }),
  checks: css.class({ display: 'flex', flexWrap: 'wrap', justifyContent: 'center', gap: 0.75, margin: 0 }),
  winsA: css.class({ color: 'info-ink' }),
  winsB: css.class({ color: 'danger-ink' }),
  centred: css.class({ textAlign: 'center' }),
  bout: css.class({ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) auto minmax(0, 1fr)', alignItems: 'center', gap: 2, phone: { gap: 1 } }),
  corner: css.class({
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'flex-start',
    gap: 0.5,
    minWidth: 0,
    padding: 2,
    borderWidth: '0',
    borderInlineStartWidth: '4px',
    borderStyle: 'solid',
    borderRadius: 'md',
    phone: { padding: 1.25 },
  }),
  cornerB: css.class({ alignItems: 'flex-end', textAlign: 'end', borderInlineStartWidth: '0', borderInlineEndWidth: '4px' }),
  cornerScore: css.class({ fontWeight: 'bold', lineHeight: 'none', fontVariantNumeric: 'tabular-nums' }),
  vs: css.class({
    display: 'grid',
    placeItems: 'center',
    width: '52px',
    height: '52px',
    borderRadius: 'full',
    backgroundColor: 'bg-inverse',
    color: 'fg-inverse',
    fontSize: 'md',
    fontWeight: 'bold',
    letterSpacing: 'open',
    phone: { width: '40px', height: '40px', fontSize: 'sm' },
  }),
  ribbon: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1.5,
    margin: 0,
    fontSize: 'xs',
    fontWeight: 'semibold',
    letterSpacing: 'open',
    textTransform: 'uppercase',
    color: 'fg-subtle',
    '&::before, &::after': { content: '""', flex: '1', height: '1px', backgroundColor: 'border' },
  }),
  rows: css.class({ display: 'flex', flexDirection: 'column', gap: 0, margin: 0, padding: 0, listStyle: 'none' }),
  mirror: css.class({
    display: 'grid',
    gridTemplateColumns: '4.5rem minmax(0, 1fr) 9rem minmax(0, 1fr) 4.5rem',
    alignItems: 'center',
    columnGap: 1,
    rowGap: 0.5,
    paddingBlock: 0.75,
    fontSize: 'sm',
    fontVariantNumeric: 'tabular-nums',
    phone: { gridTemplateColumns: '3.75rem minmax(0, 1fr) minmax(0, 1fr) 3.75rem', columnGap: 0.5 },
  }),
  middleLabel: css.class({ display: 'flex', justifyContent: 'center', color: 'fg-muted', textAlign: 'center', phone: { gridRow: 1, gridColumn: '1 / -1' } }),
  half: css.class({ display: 'flex', justifyContent: 'flex-end', height: '10px', borderRadius: 'full', backgroundColor: 'bg-muted', overflow: 'hidden' }),
  halfB: css.class({ justifyContent: 'flex-start' }),
  halfFill: css.class({ height: '100%', borderRadius: 'full' }),
  tapeValue: css.class({ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }),
  tapeValueB: css.class({ textAlign: 'end' }),
  round: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 0.25,
    paddingBlock: 1,
    '& + &': { borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' },
  }),
  roundName: css.class({ fontFamily: 'mono', fontSize: 'sm', overflowWrap: 'anywhere', textAlign: 'center' }),
  roundNumber: css.class({ fontFamily: 'sans', fontWeight: 'bold', color: 'fg-subtle' }),
  reason: css.class({ fontSize: 'sm', color: 'fg-muted', lineHeight: 'tight', textAlign: 'center' }),
  chip: css.class({ paddingBlock: 0.25, paddingInline: 1, borderRadius: 'full', fontSize: 'xs', fontWeight: 'semibold', whiteSpace: 'nowrap' }),
  chipA: css.class({ backgroundColor: 'info-subtle', color: 'info-ink' }),
  chipB: css.class({ backgroundColor: 'danger-subtle', color: 'danger-ink' }),
  belt: css.class({
    paddingBlock: 0.25,
    paddingInline: 1,
    borderRadius: 'full',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'warning',
    backgroundColor: 'warning-subtle',
    color: 'warning-ink',
    fontSize: 'xs',
    fontWeight: 'bold',
    letterSpacing: 'open',
    textTransform: 'uppercase',
    whiteSpace: 'nowrap',
  }),
  settle: css.class({ fontSize: 'sm', color: 'warning-ink', fontWeight: 'medium' }),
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

/** Both checks hold: the only state that earns the winner the belt. */
const beltOf = (match: MatchValue) => (match.verdict !== 'unclear' && !judgeOpen(match) && !match.dry ? match.verdict : null)

/**
 * About how many more rounds would settle an open result if the effect seen so far holds: an interval narrows as one over
 * the square root of the rounds, so it clears the line at n × (half-width ÷ distance)². `null` when no effect shows at all.
 */
const roundsToSettle = (match: MatchValue) => {
  const rounds = Math.max(1, match.pairs.length || match.a.runs)
  const [distance, halfWidth] =
    match.verdict === 'unclear'
      ? [Math.abs(match.scoreDelta), (match.scoreDeltaHigh - match.scoreDeltaLow) / 2]
      : [Math.abs((match.winRate ?? 0.5) - 0.5), ((match.winRateHigh ?? 1) - (match.winRateLow ?? 0)) / 2]
  if (distance < 0.005 || halfWidth <= 0) return null

  return Math.max(1, Math.ceil(rounds * (halfWidth / distance) ** 2 - rounds))
}

const settleText = (match: MatchValue) => {
  const more = roundsToSettle(match)
  if (more === null || more > 99) return 'No belt yet: too close to call, the sides may well be even'
  return `No belt yet: about ${TextKit.plural({ count: more, one: 'more round', many: 'more rounds' })} would settle it, if the gap holds`
}

/** The judge picked differently once the order was swapped: it preferred a position, not a side, and the pair counts as a tie. */
const splitDecision = (pair: MatchValue['pairs'][number]) => pair.firstOrder !== null && pair.secondOrder !== null && pair.firstOrder !== pair.secondOrder

/** The two corners: A in blue, B in red, as a fight card is printed. The colors only mark the side, never good or bad. */
const corners = {
  a: { name: 'Blue corner', ink: 'var(--notre-color-info-ink)', fill: 'var(--notre-color-info-ink)', tint: 'var(--notre-color-info-subtle)' },
  b: { name: 'Red corner', ink: 'var(--notre-color-danger-ink)', fill: 'var(--notre-color-danger-ink)', tint: 'var(--notre-color-danger-subtle)' },
} as const

const corner = ArenaDef.fragment(
  (
    h,
    model: ArenaModel,
    input: { readonly id: 'a' | 'b'; readonly side: SideValue; readonly hashOnly: boolean; readonly ahead: boolean; readonly belt: boolean },
  ) => {
    const paint = corners[input.id]
    return h.div
      .attr('data-arena-side', input.id.toUpperCase())
      .attr('data-ahead', input.ahead ? 'true' : 'false')
      .class(input.id === 'a' ? styles.corner : `${styles.corner} ${styles.cornerB}`)
      .style({ borderColor: paint.fill, backgroundColor: input.ahead ? paint.tint : 'transparent' })
      .children(
        input.belt ? h.span.attr('data-arena-belt', input.id.toUpperCase()).class(styles.belt).children('Title belt') : [],
        h.span.class(styles.label).style({ color: paint.ink }).children(`${paint.name} · ${input.id.toUpperCase()}`),
        playerView(h, model, input.side.player, input.hashOnly),
        h.span
          .class(styles.cornerScore)
          // The token scale stops at 22 px; a corner's score is the card's one display number, sized to the viewport.
          .style({ fontSize: 'clamp(28px, 8vw, 40px)', color: input.ahead ? paint.ink : '' })
          .children(input.side.score.toFixed(2)),
        h.span.class(styles.label).children('score, 0–1'),
      )
  },
)

type Metric = {
  readonly id: string
  readonly label: string
  readonly a: string
  readonly b: string
  /** Each side's bar as a share of the row's scale, 0…1; a rate or score on its own scale, a count against the larger side. */
  readonly bars: readonly [number, number]
  readonly better: 'a' | 'b' | null
}

const metricsOf = (match: MatchValue): ReadonlyArray<Metric> => {
  const { a, b } = match
  const higher = (x: number, y: number): Metric['better'] => (x === y ? null : x > y ? 'a' : 'b')
  const lower = (x: number, y: number): Metric['better'] => (x === y ? null : x < y ? 'a' : 'b')
  const rate = (value: number | null) => (value === null ? '—' : percent(value))
  const against = (x: number, y: number): readonly [number, number] => (Math.max(x, y) === 0 ? [0, 0] : [x / Math.max(x, y), y / Math.max(x, y)])
  const tokens = (side: SideValue) => side.inputTokens + side.outputTokens
  const rows: ReadonlyArray<Metric> = [
    { id: 'score', label: 'Score', a: a.score.toFixed(2), b: b.score.toFixed(2), bars: [a.score, b.score], better: higher(a.score, b.score) },
    {
      id: 'passed',
      label: 'Runs passed',
      a: `${a.passed}/${a.runs}`,
      b: `${b.passed}/${b.runs}`,
      bars: [a.passed / Math.max(1, a.runs), b.passed / Math.max(1, b.runs)],
      better: higher(a.passed / a.runs, b.passed / b.runs),
    },
    // Inlined, the skill is in every prompt: no run has to find and load it, so the count says nothing.
    ...(match.mode === 'inline'
      ? []
      : [
          {
            id: 'loaded',
            label: 'Skill loaded',
            a: a.skill === null ? '—' : `${a.loaded}/${a.runs}`,
            b: b.skill === null ? '—' : `${b.loaded}/${b.runs}`,
            bars: [a.loaded / Math.max(1, a.runs), b.loaded / Math.max(1, b.runs)] as const,
            better: null,
          },
        ]),
    {
      id: 'recall',
      label: 'Trigger recall',
      a: rate(match.triggers.a.recall),
      b: rate(match.triggers.b.recall),
      bars: [match.triggers.a.recall ?? 0, match.triggers.b.recall ?? 0],
      better: null,
    },
    {
      id: 'specificity',
      label: 'Trigger specificity',
      a: rate(match.triggers.a.specificity),
      b: rate(match.triggers.b.specificity),
      bars: [match.triggers.a.specificity ?? 0, match.triggers.b.specificity ?? 0],
      better: null,
    },
    // On a subscription the turns spend quota, not dollars: a $0.0000 per side would read as free.
    match.account === undefined
      ? {
          id: 'cost',
          label: 'Cost',
          a: dollars(a.costMicros),
          b: dollars(b.costMicros),
          bars: against(a.costMicros, b.costMicros),
          better: lower(a.costMicros, b.costMicros),
        }
      : { id: 'cost', label: 'Cost', a: 'subscription quota', b: 'subscription quota', bars: [0, 0], better: null },
    {
      id: 'tokens',
      label: 'Tokens',
      a: TextKit.tokens(tokens(a)),
      b: TextKit.tokens(tokens(b)),
      bars: against(tokens(a), tokens(b)),
      better: lower(tokens(a), tokens(b)),
    },
    {
      id: 'time',
      label: 'Time',
      a: TextKit.duration({ millis: a.millis }),
      b: TextKit.duration({ millis: b.millis }),
      bars: against(a.millis, b.millis),
      better: lower(a.millis, b.millis),
    },
  ]
  return rows.filter(metric => metric.a !== '—' || metric.b !== '—')
}

/** One half of a mirrored bar: A grows left from the centre line, B grows right; the side a row favours is drawn solid. */
const half = ArenaDef.fragment((h, _model: ArenaModel, input: { readonly id: 'a' | 'b'; readonly share: number; readonly strong: boolean }) =>
  h.div
    .class(input.id === 'a' ? styles.half : `${styles.half} ${styles.halfB}`)
    .attr('aria-hidden', 'true')
    .children(
      h.span.class(styles.halfFill).style({ width: at(input.share, 0, 1), backgroundColor: corners[input.id].fill, opacity: input.strong ? '1' : '0.4' }),
    ),
)

/** One side of a mirrored row: A's value then its bar, B's bar then its value, so both bars meet at the middle. */
const sideCells = ArenaDef.fragment(
  (h, model: ArenaModel, input: { readonly id: 'a' | 'b'; readonly text: string; readonly share: number; readonly better: 'a' | 'b' | null }) => {
    const other = input.id === 'a' ? 'b' : 'a'
    const value = h.span
      .class(
        `${input.id === 'a' ? styles.tapeValue : `${styles.tapeValue} ${styles.tapeValueB}`} ${input.better === null ? '' : input.better === input.id ? styles.better : styles.worse}`,
      )
      .children(input.text)
    const fill = half(h, model, { id: input.id, share: input.share, strong: input.better !== other })
    return input.id === 'a' ? [value, fill] : [fill, value]
  },
)

const tape = ArenaDef.fragment((h, model: ArenaModel, match: MatchValue) =>
  h.div.class(styles.section).children(
    h.h3.class(styles.ribbon).children('Tale of the tape'),
    h.ul
      .attr('data-arena-tape', '')
      .class(styles.rows)
      .children(
        ...metricsOf(match)
          .filter(metric => metric.a !== metric.b)
          .map(metric =>
            h.li
              .key(metric.id)
              .attr('data-arena-metric', metric.id)
              .class(styles.mirror)
              .children(
                ...sideCells(h, model, { id: 'a', text: metric.a, share: metric.bars[0], better: metric.better }),
                h.span.class(styles.middleLabel).children(metric.label),
                ...sideCells(h, model, { id: 'b', text: metric.b, share: metric.bars[1], better: metric.better }),
              ),
          ),
      ),
    sameLine(h, model, match),
  ),
)

/** Rows both sides share, said once under the tape instead of as two equal bars. */
const sameLine = ArenaDef.fragment((h, _model: ArenaModel, match: MatchValue) => {
  const same = metricsOf(match).filter(metric => metric.a === metric.b)
  return same.length === 0
    ? []
    : h.p
        .attr('data-arena-same', '')
        .class(styles.caption)
        .style({ margin: '0', textAlign: 'center' })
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
            // The point's own radius stays on the track: at 0 % or 100 % it would hang past the end and be cut off.
            h.span.class(styles.point).style({ insetInlineStart: `clamp(9px, ${at(input.mean, ...input.range)}, calc(100% - 9px))` }),
          ),
        h.div.class(styles.ends).children(...input.ends.map(end => h.span.children(end))),
      ),
)

const winnerText = (winner: 'a' | 'b' | 'tie' | null) => (winner === null ? 'not judged' : `Judge: ${winner === 'tie' ? 'tie' : winner.toUpperCase()}`)
const winnerChip = (winner: 'a' | 'b' | 'tie' | null) => (winner === 'a' ? styles.chipA : winner === 'b' ? styles.chipB : styles.chipTie)

/** Rounds shown before `Show all`; one more than this shows them all, since a button for one row costs as much as the row. */
const pairsShown = 3

const scorecard = ArenaDef.fragment((h, model: ArenaModel, match: MatchValue) => {
  const tally = (winner: 'a' | 'b' | 'tie') => match.pairs.filter(pair => pair.winner === winner).length
  const splits = match.pairs.filter(splitDecision).length
  return h.div.class(styles.section).children(
    h.h3.class(styles.ribbon).children('Round by round'),
    h.span
      .attr('data-arena-tally', '')
      .class(`${styles.tally} ${styles.centred}`)
      .children(`Judge picked A ${tally('a')} · B ${tally('b')} · tie ${tally('tie')}${splits === 0 ? '' : ` (${splits} split)`}`),
    h.ol
      .attr('data-arena-pairs', '')
      .class(styles.rows)
      .children(
        ...(model.allPairs || match.pairs.length <= pairsShown + 1 ? match.pairs : match.pairs.slice(0, pairsShown)).map((pair, index) =>
          h.li
            .key(`${pair.task}#${pair.attempt}`)
            .attr('data-arena-pair', `${pair.task}#${pair.attempt}`)
            .attr('data-winner', pair.winner ?? 'none')
            .attr('data-split', splitDecision(pair) ? 'true' : 'false')
            .class(styles.round)
            .children(
              h.span.class(styles.roundName).children(h.span.class(styles.roundNumber).children(`R${index + 1}`), ` ${pair.task} #${pair.attempt}`),
              h.div.class(styles.mirror).children(
                ...sideCells(h, model, {
                  id: 'a',
                  text: pair.aScore.toFixed(2),
                  share: pair.aScore,
                  better: pair.aScore === pair.bScore ? null : pair.aScore > pair.bScore ? 'a' : 'b',
                }),
                h.span.class(styles.middleLabel).children(
                  h.span
                    .class(`${styles.chip} ${winnerChip(pair.winner)}`)
                    .attr('title', splitDecision(pair) ? 'The judge picked a different side once the order was swapped: a tie' : '')
                    .children(splitDecision(pair) ? 'Split decision' : winnerText(pair.winner)),
                ),
                ...sideCells(h, model, {
                  id: 'b',
                  text: pair.bScore.toFixed(2),
                  share: pair.bScore,
                  better: pair.aScore === pair.bScore ? null : pair.aScore > pair.bScore ? 'a' : 'b',
                }),
              ),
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
          .children(model.allPairs ? 'Show fewer rounds' : `Show all ${match.pairs.length} rounds`),
  )
})

const versusCard = ArenaDef.fragment((h, model: ArenaModel, match: MatchValue) => {
  const checks = checksOf(match)
  const lead = match.verdict === 'b' ? -match.scoreDelta : match.scoreDelta
  const winner = match.verdict === 'b' ? match.b : match.a
  const loser = match.verdict === 'b' ? match.a : match.b
  const hashOnly = sharedSkill(match) !== null
  /** The score gauge spans ±0.5 unless the interval reaches past it, so a small difference is not a speck on a wide track. */
  const reach = Math.max(0.5, Math.ceil(Math.max(Math.abs(match.scoreDeltaLow), Math.abs(match.scoreDeltaHigh)) * 2) / 2)
  return h.article
    .attr('data-arena-match', match.id)
    .class(styles.card)
    .children(
      hashOnly ? h.span.class(`${styles.label} ${styles.centred}`).children(`Two versions of ${sharedSkill(match)}`) : [],
      h.div
        .attr('data-arena-bout', '')
        .class(styles.bout)
        .children(
          corner(h, model, { id: 'a', side: match.a, hashOnly, ahead: match.verdict === 'a', belt: beltOf(match) === 'a' }),
          h.span.class(styles.vs).attr('aria-label', 'versus').children('VS'),
          corner(h, model, { id: 'b', side: match.b, hashOnly, ahead: match.verdict === 'b', belt: beltOf(match) === 'b' }),
        ),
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
            h.span.class(styles.nowrap).children(`95 % [${signed(match.scoreDeltaLow)}, ${signed(match.scoreDeltaHigh)}]`),
            ' · ',
            h.span
              .class(styles.nowrap)
              .children(TextKit.plural({ count: match.pairs.length || match.a.runs, one: match.pairs.length === 0 ? 'run' : 'round' })),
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
        beltOf(match) !== null || match.dry ? [] : h.span.attr('data-arena-settle', '').class(styles.settle).children(settleText(match)),
      ),
      tape(h, model, match),
      h.div.class(styles.section).children(
        h.h3.class(styles.ribbon).children('The evidence'),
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
      ),
      match.pairs.length === 0 ? [] : scorecard(h, model, match),
      h.span
        .attr('data-arena-setup', '')
        .class(styles.facts)
        .children(
          [
            match.mode === 'installed' ? 'Setup: skill installed, found by its description' : 'Setup: skill inlined in the prompt',
            `Agent: ${match.model ?? 'default model'}${match.account === undefined ? '' : ` on ${match.account} (subscription)`}`,
            ...(match.judgeModel === null
              ? []
              : match.judgeAccount === undefined
                ? [`Judge: ${match.judgeModel}`, `Judge cost: ${dollars(match.judgeCostMicros)}`]
                : [`Judge: ${match.judgeModel} (subscription)`]),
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
