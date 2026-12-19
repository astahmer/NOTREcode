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
  heading: css.class({ margin: 0, fontSize: 'sm', fontWeight: 'medium', color: 'fg-muted' }),
  card: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 2,
    padding: 2,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    backgroundColor: 'bg-raised',
  }),
  versus: css.class({
    display: 'grid',
    gridTemplateColumns: 'minmax(0, 1fr) auto minmax(0, 1fr)',
    alignItems: 'start',
    gap: 2,
    phone: { gridTemplateColumns: 'minmax(0, 1fr)', gap: 1.5 },
  }),
  side: css.class({ display: 'flex', flexDirection: 'column', gap: 0.5, minWidth: 0 }),
  sideEnd: css.class({ textAlign: 'end', alignItems: 'flex-end', phone: { textAlign: 'start', alignItems: 'flex-start' } }),
  label: css.class({ fontSize: 'xs', fontWeight: 'medium', letterSpacing: 'open', textTransform: 'uppercase', color: 'fg-subtle' }),
  player: css.class({ fontFamily: 'mono', fontSize: 'md', fontWeight: 'semibold', overflowWrap: 'anywhere' }),
  big: css.class({ fontSize: 'xl', fontWeight: 'semibold', fontVariantNumeric: 'tabular-nums', lineHeight: 'tight' }),
  facts: css.class({ color: 'fg-muted', fontSize: 'sm', fontVariantNumeric: 'tabular-nums', overflowWrap: 'anywhere' }),
  vs: css.class({ alignSelf: 'center', color: 'fg-subtle', fontSize: 'sm', fontWeight: 'medium', phone: { display: 'none' } }),
  verdict: css.class({
    display: 'inline-flex',
    alignSelf: 'flex-start',
    alignItems: 'center',
    gap: 0.75,
    paddingBlock: 0.5,
    paddingInline: 1.25,
    borderRadius: 'full',
    fontSize: 'sm',
    fontWeight: 'medium',
  }),
  wins: css.class({ backgroundColor: 'success-subtle', color: 'success-ink' }),
  unclear: css.class({ backgroundColor: 'bg-muted', color: 'fg-muted' }),
  summary: css.class({ margin: 0, fontSize: 'sm', color: 'fg', lineHeight: 'normal', maxWidth: '72ch' }),
  gauges: css.class({ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 2, phone: { gridTemplateColumns: 'minmax(0, 1fr)' } }),
  gauge: css.class({ display: 'flex', flexDirection: 'column', gap: 0.75, minWidth: 0 }),
  track: css.class({ position: 'relative', height: '10px', borderRadius: 'full', backgroundColor: 'bg-muted' }),
  middle: css.class({ position: 'absolute', top: '-3px', bottom: '-3px', width: '1px', backgroundColor: 'border-strong' }),
  interval: css.class({ position: 'absolute', top: 0, bottom: 0, borderRadius: 'full', backgroundColor: 'accent-subtle' }),
  point: css.class({
    position: 'absolute',
    top: '-2px',
    width: '14px',
    height: '14px',
    marginInlineStart: '-7px',
    borderRadius: 'full',
    borderWidth: '2px',
    borderStyle: 'solid',
    borderColor: 'bg-raised',
    backgroundColor: 'accent-ink',
  }),
  ends: css.class({ display: 'flex', justifyContent: 'space-between', color: 'fg-subtle', fontSize: 'xs', fontVariantNumeric: 'tabular-nums' }),
  pairs: css.class({ display: 'flex', flexDirection: 'column', gap: 0, margin: 0, padding: 0, listStyle: 'none' }),
  pair: css.class({
    display: 'grid',
    gridTemplateColumns: 'minmax(8rem, 14rem) minmax(0, 1fr) 4.5rem',
    alignItems: 'center',
    gap: 1.5,
    paddingBlock: 1,
    '& + &': { borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' },
    phone: { gridTemplateColumns: 'minmax(0, 1fr) 4.5rem', rowGap: 0.75 },
  }),
  task: css.class({ fontFamily: 'mono', fontSize: 'sm', overflowWrap: 'anywhere', phone: { gridColumn: '1 / -1' } }),
  bars: css.class({ display: 'flex', flexDirection: 'column', gap: 0.5, minWidth: 0 }),
  bar: css.class({ display: 'grid', gridTemplateColumns: '1rem minmax(0, 1fr) 2.5rem', alignItems: 'center', gap: 0.75, fontSize: 'xs' }),
  barTrack: css.class({ height: '6px', borderRadius: 'full', backgroundColor: 'bg-muted', overflow: 'hidden' }),
  barFill: css.class({ height: '100%', borderRadius: 'full' }),
  barValue: css.class({ textAlign: 'end', color: 'fg-muted', fontVariantNumeric: 'tabular-nums' }),
  chip: css.class({ justifySelf: 'end', fontSize: 'xs', fontWeight: 'medium', color: 'fg-muted', fontVariantNumeric: 'tabular-nums' }),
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
  rank: css.class({ color: 'fg-subtle', fontSize: 'sm', fontVariantNumeric: 'tabular-nums' }),
  rating: css.class({ fontWeight: 'semibold', fontVariantNumeric: 'tabular-nums' }),
  matchRow: css.class({
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'baseline',
    gap: 1,
    width: '100%',
    paddingBlock: 1,
    paddingInline: 1,
    border: 'none',
    borderRadius: 'md',
    backgroundColor: 'transparent',
    color: 'fg',
    font: 'inherit',
    textAlign: 'start',
    cursor: 'pointer',
    minHeight: '36px',
    touch: { minHeight: '44px' },
    '&:hover': { backgroundColor: 'bg-hover' },
    '&[aria-current="true"]': { backgroundColor: 'bg-active' },
  }),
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
const percent = (value: number) => `${Math.round(value * 100)} %`
/** A position on a track as a percentage of its width, clamped to it. */
const at = (value: number, low: number, high: number) => `${Math.min(100, Math.max(0, ((value - low) / (high - low)) * 100)).toFixed(2)}%`

type MatchValue = typeof Match.Type
type SideValue = MatchValue['a']

const sideFacts = (side: SideValue, trigger: MatchValue['triggers']['a']) =>
  [
    `${side.passed}/${side.runs} passed`,
    dollars(side.costMicros),
    TextKit.tokens(side.inputTokens + side.outputTokens),
    TextKit.duration({ millis: side.millis }),
    ...(side.skill === null ? [] : [`loaded ${side.loaded}/${side.runs}`]),
    ...(trigger.recall === null ? [] : [`trigger recall ${percent(trigger.recall)}`]),
    ...(trigger.specificity === null ? [] : [`stays out ${percent(trigger.specificity)}`]),
  ].join(' · ')

const sideView = ArenaDef.fragment(
  (
    h,
    _model: ArenaModel,
    input: { readonly label: string; readonly side: SideValue; readonly trigger: MatchValue['triggers']['a']; readonly end: boolean; readonly color: string },
  ) =>
    h.div
      .attr('data-arena-side', input.label)
      .class(input.end ? `${styles.side} ${styles.sideEnd}` : styles.side)
      .children(
        h.span.class(styles.label).style({ color: input.color }).children(`Side ${input.label}`),
        h.span.class(styles.player).children(input.side.player === 'none' ? 'no skill' : input.side.player),
        h.span.class(styles.big).children(input.side.score.toFixed(2)),
        h.span.class(styles.facts).children(sideFacts(input.side, input.trigger)),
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
        h.span.class(styles.facts).children(`${input.title} `, h.strong.children(input.value)),
        h.div
          .class(styles.track)
          .attr('role', 'img')
          .attr('aria-label', `${input.title} ${input.value}`)
          .children(
            h.span
              .class(styles.interval)
              .style({ insetInlineStart: at(input.low, ...input.range), insetInlineEnd: `calc(100% - ${at(input.high, ...input.range)})` }),
            h.span.class(styles.middle).style({ insetInlineStart: '50%' }),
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

const versusCard = ArenaDef.fragment((h, model: ArenaModel, match: MatchValue) =>
  h.article
    .attr('data-arena-match', match.id)
    .class(styles.card)
    .children(
      h.div
        .class(styles.versus)
        .children(
          sideView(h, model, { label: 'A', side: match.a, trigger: match.triggers.a, end: false, color: sideA }),
          h.span.class(styles.vs).attr('aria-hidden', 'true').children('vs'),
          sideView(h, model, { label: 'B', side: match.b, trigger: match.triggers.b, end: true, color: sideB }),
        ),
      h.span
        .attr('data-arena-verdict', match.verdict)
        .class(`${styles.verdict} ${match.verdict === 'unclear' ? styles.unclear : styles.wins}`)
        .children(match.verdict === 'unclear' ? 'Unclear' : `${match.verdict.toUpperCase()} wins`),
      h.p.class(styles.summary).children(match.summary),
      h.div.class(styles.gauges).children(
        gauge(h, model, {
          id: 'delta',
          title: 'Score, A − B',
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
              title: 'A’s win rate',
              value: `${percent(match.winRate)} [${percent(match.winRateLow ?? 0)}, ${percent(match.winRateHigh ?? 1)}]`,
              low: match.winRateLow ?? 0,
              high: match.winRateHigh ?? 1,
              mean: match.winRate,
              range: [0, 1],
              ends: ['0 %', '50 %', '100 %'],
            }),
      ),
      h.span
        .class(styles.facts)
        .children(
          [
            match.mode === 'installed' ? 'installed: found by description' : 'inline: in the prompt',
            match.model ?? 'default model',
            ...(match.judgeModel === null ? [] : [`judge ${match.judgeModel} ${dollars(match.judgeCostMicros)}`]),
            ...(match.dry ? ['dry'] : []),
          ].join(' · '),
        ),
      match.pairs.length === 0
        ? []
        : h.div.class(styles.section).children(
            h.h3.class(styles.heading).children('Each task'),
            h.ul
              .attr('data-arena-pairs', '')
              .class(styles.pairs)
              .children(
                ...match.pairs.map(pair =>
                  h.li
                    .key(`${pair.task}#${pair.attempt}`)
                    .attr('data-arena-pair', `${pair.task}#${pair.attempt}`)
                    .attr('title', pair.reason)
                    .class(styles.pair)
                    .children(
                      h.span.class(styles.task).children(`${pair.task} #${pair.attempt}`),
                      h.div
                        .class(styles.bars)
                        .children(
                          bar(h, model, { label: 'A', score: pair.aScore, color: sideA }),
                          bar(h, model, { label: 'B', score: pair.bScore, color: sideB }),
                        ),
                      h.span.class(styles.chip).children(winnerText(pair.winner)),
                    ),
                ),
              ),
          ),
    ),
)

const leaderboard = ArenaDef.fragment((h, model: ArenaModel) =>
  h.div.class(styles.section).children(
    h.h2.class(styles.heading).children('Leaderboard'),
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
                .class(styles.side)
                .children(
                  h.span.class(styles.player).children(row.player === 'none' ? 'no skill' : row.player),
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
                h.span.class(styles.player).children(`${row.a} vs ${row.b}`),
                h.span
                  .class(styles.facts)
                  .children(
                    [
                      row.verdict === 'unclear' ? 'unclear' : `${row.verdict.toUpperCase()} wins`,
                      `Δ ${signed(row.scoreDelta)}`,
                      ...(row.winRate === null ? [] : [`win ${percent(row.winRate)}`]),
                      TextKit.plural({ count: row.runs, one: 'run' }),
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
