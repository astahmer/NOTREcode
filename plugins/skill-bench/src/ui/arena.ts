import { Command, Component, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { describeError } from '@notrecode/web-plugin/errors'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { panelClasses, panelIcons, PanelParts } from '@notrecode/web-plugin/panel'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { EvalRoutes, evalsRoutes } from '@notrecode/evals/contracts'
import { Effect, Schema } from 'effect'
import { Match, MatchEstimate, skillbenchEstimate, skillbenchLeaderboard, skillbenchMatch, skillbenchMatches, skillbenchRun } from '../contracts.ts'
import { Stats } from '../stats.ts'
import { MatchForm, type MatchRoute, NewMatch } from './new-match.ts'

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
  AskedRematch: {},
  Opened: { match: Schema.NullOr(Match) },
  ToggledForm: {},
  RoutesRead: { routes: EvalRoutes },
  TypedSide: { side: Schema.Literals(['a', 'b']), value: Schema.String },
  ChoseVia: { role: Schema.Literals(['agent', 'judge']), via: Schema.Literals(['subscription', 'api']) },
  ChoseAccount: { role: Schema.Literals(['agent', 'judge']), account: Schema.String },
  ChoseModel: { role: Schema.Literals(['agent', 'judge']), model: Schema.String },
  ToggledJudge: {},
  ChoseRepeats: { repeats: Schema.Int },
  TypedCap: { value: Schema.String },
  AskedEstimate: {},
  Estimated: { estimate: MatchEstimate },
  ToggledAccept: {},
  AskedPlay: {},
  Played: { match: Match },
  FormFailed: { message: Schema.String },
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

export class ReadRoutes extends Command.Service<ReadRoutes>()('skill-bench-island/ReadRoutes', { args: {}, success: ArenaMessage, mode: 'switch' }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        client.invoke(evalsRoutes, {}).pipe(
          Effect.match({
            onSuccess: routes => ArenaMessage.RoutesRead({ routes }),
            onFailure: error => ArenaMessage.FormFailed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

export class EstimateMatch extends Command.Service<EstimateMatch>()('skill-bench-island/EstimateMatch', {
  args: { plan: skillbenchEstimate.input },
  success: ArenaMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ plan }) =>
        client.invoke(skillbenchEstimate, plan).pipe(
          Effect.match({
            onSuccess: estimate => ArenaMessage.Estimated({ estimate }),
            onFailure: error => ArenaMessage.FormFailed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/** Plays the accepted plan: minutes of turns, after which the new match opens on the card. */
export class PlayMatch extends Command.Service<PlayMatch>()('skill-bench-island/PlayMatch', {
  args: { plan: skillbenchRun.input },
  success: ArenaMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ plan }) =>
        client.invoke(skillbenchRun, plan).pipe(
          Effect.match({
            onSuccess: match => ArenaMessage.Played({ match }),
            onFailure: error => ArenaMessage.FormFailed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

const cornerBase = {
  display: 'flex',
  flexDirection: 'column',
  gap: 0.5,
  minWidth: 0,
  padding: 2,
  borderWidth: '0',
  borderStyle: 'solid',
  borderRadius: 'md',
  phone: { padding: 1.25 },
} as const

const playerBase = { display: 'inline-flex', alignItems: 'baseline', gap: 0.5, minWidth: 0, maxWidth: '100%', fontWeight: 'semibold' } as const
const rankLineBase = { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 0.75 } as const
/** A bar's fill grows from its start once, as the card opens. */
const fillBase = { display: 'block', height: '100%', transformOrigin: 'left center', animation: 'grow 300ms cubic-bezier(0.23, 1, 0.32, 1)' } as const
const formBase = {
  display: 'inline-grid',
  placeItems: 'center',
  width: '18px',
  height: '18px',
  borderRadius: 'sm',
  fontSize: 'xs',
  fontWeight: 'bold',
  fontVariantNumeric: 'tabular-nums',
} as const
const dotBase = {
  width: '12px',
  height: '12px',
  borderRadius: 'full',
  borderWidth: '2px',
  borderStyle: 'solid',
  flexShrink: 0,
  animation: 'fade 300ms ease-out',
} as const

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
  // Two exclusive sizes: a fighter's name in its corner, and the same name in a list.
  player: css.class({ ...playerBase, fontSize: 'md' }),
  playerLarge: css.class({ ...playerBase, fontSize: 'lg', phone: { fontSize: 'md' } }),
  playerName: css.class({ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  playerHash: css.class({ flexShrink: 0, whiteSpace: 'nowrap', fontFamily: 'mono', fontSize: 'xs', fontWeight: 'normal', color: 'fg-subtle' }),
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
  // Stretched, so both corners stand as tall as the taller; the VS disc centres itself.
  bout: css.class({ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) auto minmax(0, 1fr)', alignItems: 'stretch', gap: 2, phone: { gap: 1 } }),
  // Two exclusive classes, not a base plus an override: two atomic classes setting one property resolve by sheet order.
  cornerA: css.class({ ...cornerBase, alignItems: 'flex-start', borderInlineStartWidth: '4px' }),
  cornerB: css.class({ ...cornerBase, alignItems: 'flex-end', textAlign: 'end', borderInlineEndWidth: '4px' }),
  cornerScore: css.class({ fontWeight: 'bold', lineHeight: 'none', fontVariantNumeric: 'tabular-nums' }),
  vs: css.class({
    alignSelf: 'center',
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
  settleRow: css.class({ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'center', gap: 1 }),
  beltSlot: css.class({
    paddingBlock: 0.25,
    paddingInline: 1,
    borderRadius: 'full',
    borderWidth: '1px',
    borderStyle: 'dashed',
    borderColor: 'warning',
    color: 'warning-ink',
    fontSize: 'xs',
    fontWeight: 'bold',
    letterSpacing: 'open',
    textTransform: 'uppercase',
    whiteSpace: 'nowrap',
  }),
  dots: css.class({ display: 'flex', flexWrap: 'wrap', justifyContent: 'center', gap: 0.5 }),
  dotA: css.class({ ...dotBase, borderColor: 'info-ink', backgroundColor: 'info-ink' }),
  dotB: css.class({ ...dotBase, borderColor: 'danger-ink', backgroundColor: 'danger-ink' }),
  dotTie: css.class({ ...dotBase, borderColor: 'fg-subtle', backgroundColor: 'transparent' }),
  dotNone: css.class({ ...dotBase, borderColor: 'border', backgroundColor: 'bg-muted' }),
  tagSettled: css.class({ color: 'success', fontWeight: 'semibold' }),
  tagOpen: css.class({ color: 'warning-ink', fontWeight: 'semibold' }),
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
  ratingYoung: css.class({ fontWeight: 'semibold', fontVariantNumeric: 'tabular-nums', color: 'fg-subtle' }),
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
  formCard: css.class({ gap: 2 }),
  formSides: css.class({
    display: 'grid',
    gridTemplateColumns: 'repeat(2, minmax(0, 1fr))',
    gap: 2,
    phone: { gridTemplateColumns: 'minmax(0, 1fr)', gap: 1.5 },
  }),
  formGroup: css.class({ display: 'flex', flexDirection: 'column', gap: 1, minWidth: 0 }),
  formHead: css.class({
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    flexWrap: 'wrap',
    gap: 1,
    phone: { flexDirection: 'column', alignItems: 'flex-start' },
  }),
  formTitle: css.class({ margin: 0, fontSize: 'md', fontWeight: 'semibold', color: 'fg' }),
  formNote: css.class({ margin: 0, fontSize: 'sm', color: 'fg-muted' }),
  formRow: css.class({ display: 'flex', flexWrap: 'wrap', alignItems: 'flex-end', gap: 3 }),
  formField: css.class({ display: 'flex', flexDirection: 'column', gap: 0.75 }),
  capInput: css.class({ width: '7rem' }),
  judgeBlock: css.class({ borderTop: '1px solid var(--notre-color-border)', paddingTop: 2 }),
  formAction: css.class({ alignSelf: 'flex-start', phone: { alignSelf: 'stretch' } }),
  picks: css.class({ display: 'flex', flexWrap: 'wrap', gap: 0.75 }),
  pick: css.class({
    maxWidth: '100%',
    overflowWrap: 'anywhere',
    '&[aria-pressed="true"]': { backgroundColor: 'accent-subtle' },
  }),
  quote: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 1,
    padding: 1.5,
    borderRadius: 'md',
    backgroundColor: 'bg-muted',
  }),
  quoteLine: css.class({ fontSize: 'sm', fontWeight: 'medium', color: 'fg', fontVariantNumeric: 'tabular-nums' }),
  refusals: css.class({ margin: 0, paddingInlineStart: '1.25rem', color: 'danger-ink', fontSize: 'sm' }),
  matchPlayers: css.class({ display: 'flex', flexWrap: 'wrap', alignItems: 'baseline', columnGap: 0.75, minWidth: 0 }),
  // The ranked ladder: a tier badge, the bar to the next tier, and facts as badges. Motion is one short entrance each;
  // base.css cuts it to nothing for people who ask for reduced motion.
  banner: css.class({
    alignSelf: 'center',
    paddingBlock: 0.5,
    paddingInline: 2.5,
    borderRadius: 'md',
    borderWidth: '2px',
    borderStyle: 'solid',
    fontSize: 'xl',
    fontWeight: 'bold',
    letterSpacing: 'open',
    textTransform: 'uppercase',
    lineHeight: 'none',
    animation: 'enter 300ms cubic-bezier(0.23, 1, 0.32, 1)',
  }),
  rankBlock: css.class({ display: 'flex', flexDirection: 'column', gap: 0.5, width: '100%', maxWidth: '16rem', minWidth: 0 }),
  rankLine: css.class({ ...rankLineBase, justifyContent: 'flex-start' }),
  rankLineEnd: css.class({ ...rankLineBase, justifyContent: 'flex-end' }),
  rankRating: css.class({ fontSize: 'sm', fontWeight: 'semibold', fontVariantNumeric: 'tabular-nums', color: 'fg' }),
  tierBadge: css.class({
    paddingBlock: 0.25,
    paddingInline: 1,
    borderRadius: 'full',
    borderWidth: '1px',
    borderStyle: 'solid',
    fontSize: 'xs',
    fontWeight: 'bold',
    letterSpacing: 'open',
    textTransform: 'uppercase',
    whiteSpace: 'nowrap',
  }),
  xp: css.class({ display: 'block', width: '100%', height: '6px', borderRadius: 'full', backgroundColor: 'bg-muted', overflow: 'hidden' }),
  xpFill: css.class({ ...fillBase, borderRadius: 'full' }),
  xpText: css.class({ fontSize: 'xs', color: 'fg-subtle', fontVariantNumeric: 'tabular-nums', textAlign: 'start' }),
  xpTextEnd: css.class({ fontSize: 'xs', color: 'fg-subtle', fontVariantNumeric: 'tabular-nums', textAlign: 'end' }),
  badges: css.class({ display: 'flex', flexWrap: 'wrap', gap: 0.5 }),
  badge: css.class({
    paddingBlock: 0.25,
    paddingInline: 0.75,
    borderRadius: 'sm',
    backgroundColor: 'bg-muted',
    color: 'fg',
    fontSize: 'xs',
    fontWeight: 'semibold',
    whiteSpace: 'nowrap',
  }),
  record: css.class({ fontSize: 'xs', color: 'fg-muted', fontVariantNumeric: 'tabular-nums' }),
  confidence: css.class({ display: 'flex', flexDirection: 'column', gap: 0.5, width: '100%', maxWidth: '24rem' }),
  confidenceTrack: css.class({ display: 'block', height: '8px', borderRadius: 'full', backgroundColor: 'bg-muted', overflow: 'hidden' }),
  confidenceFill: css.class({ ...fillBase }),
  confidenceText: css.class({
    display: 'flex',
    justifyContent: 'space-between',
    gap: 1,
    fontSize: 'xs',
    color: 'fg-muted',
    fontVariantNumeric: 'tabular-nums',
  }),
  fold: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 1.5,
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: 'border',
    paddingTop: 1,
    '&[open] > summary::before': { transform: 'rotate(90deg)' },
  }),
  foldSummary: css.class({
    display: 'flex',
    alignItems: 'center',
    minHeight: '36px',
    fontSize: 'sm',
    fontWeight: 'semibold',
    color: 'fg-muted',
    gap: 0.75,
    cursor: 'pointer',
    touch: { minHeight: '44px' },
    '&:hover': { color: 'fg' },
    // A flex summary loses its marker: draw one, turned down while the section is open.
    '&::before': { content: '"▸"', transition: 'transform 160ms ease-out' },
  }),
  changeUp: css.class({ fontSize: 'sm', fontWeight: 'semibold', fontVariantNumeric: 'tabular-nums', color: 'success' }),
  changeDown: css.class({ fontSize: 'sm', fontWeight: 'semibold', fontVariantNumeric: 'tabular-nums', color: 'danger-ink' }),
  form: css.class({ display: 'flex', alignItems: 'center', gap: 0.5 }),
  formWin: css.class({ ...formBase, backgroundColor: 'success-subtle', color: 'success' }),
  formLoss: css.class({ ...formBase, backgroundColor: 'danger-subtle', color: 'danger-ink' }),
  formOpen: css.class({ ...formBase, backgroundColor: 'bg-muted', color: 'fg-muted' }),
  rankTop: css.class({ color: 'warning-ink', fontSize: 'md', fontWeight: 'bold', fontVariantNumeric: 'tabular-nums' }),
}

const ArenaModel = Schema.Struct({
  matches: Rows,
  match: Schema.NullOr(Match),
  standings: Standings,
  loaded: Schema.Boolean,
  /** Every task pair shown, not only the first few. */
  allPairs: Schema.Boolean,
  error: Schema.String,
  form: MatchForm,
  /** Where turns can run, read when the form first opens. */
  routes: Schema.NullOr(EvalRoutes),
  /** The estimate of the form as it stands; any edit clears it, and with it the acceptance. */
  estimate: Schema.NullOr(MatchEstimate),
  accepted: Schema.Boolean,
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

/** A player's skill name, without its `@hash8`. */
const baseOf = (player: string) => (player.lastIndexOf('@') < 0 ? player : player.slice(0, player.lastIndexOf('@')))

/**
 * A player as a person says it: the skill and its version number (`release-notes v2`), or only `v2` where the card has
 * already named the skill. Empty when a short name has no number to give: then the hash alone tells the sides apart.
 */
const labelOf = (model: ArenaModel, player: string, short = false) => {
  if (player === 'none') return 'no skill'
  const version = model.standings.find(row => row.player === player)?.version
  if (version === undefined) return short ? '' : baseOf(player)
  return short ? `v${version}` : `${baseOf(player)} v${version}`
}

/** A player as its readable name, then `@hash8` in small print: the name gives way first, so the hash always shows. */
const playerView = ArenaDef.fragment((h, model: ArenaModel, player: string, input: { readonly short?: boolean; readonly large?: boolean } = {}) => {
  const size = input.large === true ? styles.playerLarge : styles.player
  if (player === 'none') return h.span.class(size).children(h.span.class(styles.playerName).children('no skill'))
  const at_ = player.lastIndexOf('@')
  const label = labelOf(model, player, input.short === true)
  return h.span
    .class(size)
    .attr('title', player)
    .children(label === '' ? [] : h.span.class(styles.playerName).children(label), at_ < 0 ? [] : h.span.class(styles.playerHash).children(player.slice(at_)))
})

/** Under 3 matches a rating can still move a lot; said once when every row is that young, else per row. */
const provisionalUnder = 3

type StandingValue = ArenaModel['standings'][number]

/**
 * Rating bands 100 Elo wide around the 1000 every version starts at, named as a ranked ladder names them. Only a label
 * over the rating: the tier says where a version sits, never more than the rating and its margin already say.
 */
const tiers = [
  { name: 'Bronze', low: 850, ink: 'var(--notre-color-warning-ink)' },
  { name: 'Silver', low: 950, ink: 'var(--notre-color-fg-muted)' },
  { name: 'Gold', low: 1050, ink: 'var(--notre-color-warning)' },
  { name: 'Platinum', low: 1150, ink: 'var(--notre-color-success)' },
  { name: 'Diamond', low: 1250, ink: 'var(--notre-color-accent-ink)' },
] as const

/** A version's tier and how far it has climbed through it; under 3 matches it is still placing, and the bar counts matches. */
const tierOf = (row: StandingValue | undefined) => {
  const matches = row?.matches ?? 0
  if (row === undefined || matches < provisionalUnder) {
    return {
      name: `Placement ${matches}/${provisionalUnder}`,
      ink: 'var(--notre-color-fg-subtle)',
      progress: matches / provisionalUnder,
      next: `${TextKit.plural({ count: provisionalUnder - matches, one: 'match', many: 'matches' })} to a rank`,
    }
  }
  const index = Math.max(
    0,
    tiers.reduce((found, tier, at_) => (row.rating >= tier.low ? at_ : found), -1),
  )
  const tier = tiers[index] ?? tiers[0]
  const next = tiers[index + 1]
  return {
    name: tier.name,
    ink: tier.ink,
    progress: Math.min(1, Math.max(0, (row.rating - tier.low) / 100)),
    next: next === undefined ? 'Top tier' : `${Math.ceil(next.low - row.rating)} to ${next.name}`,
  }
}

/** Settled wins in a row up to the newest match; an open match ends a streak as a loss does. */
const streakOf = (row: StandingValue | undefined) => {
  const recent = row?.recent ?? []
  const broken = recent.findIndex(entry => entry.result !== 'win')
  return broken < 0 ? recent.length : broken
}

/** The rating one match moved a version by, when that match is among its latest ten. */
const changeIn = (row: StandingValue | undefined, match: string) => row?.recent?.find(entry => entry.match === match)?.change ?? null

const eloSigned = (change: number) => `${change >= 0 ? '+' : '−'}${Math.abs(Math.round(change))}`

/** Facts worth a badge, each one checkable on the card: nothing earned by a rating alone. */
const badgesOf = (row: StandingValue | undefined, match: MatchValue | null, id: 'a' | 'b' | null) => [
  ...(streakOf(row) >= 2 ? [{ id: 'streak', text: `${streakOf(row)} wins in a row`, title: `Won its last ${streakOf(row)} matches, each one settled` }] : []),
  ...(match !== null && id !== null && match.pairs.length >= 2 && match.pairs.every(pair => pair.winner === id)
    ? [{ id: 'flawless', text: 'Flawless', title: 'Won every judged pair of this match' }]
    : []),
  ...(row !== undefined && row.matches === 1 ? [{ id: 'debut', text: 'Debut', title: 'This version’s first match' }] : []),
  ...(row !== undefined && row.losses === 0 && row.wins >= 2
    ? [{ id: 'unbeaten', text: `Unbeaten ${row.wins}–0`, title: `Won ${row.wins} judged pairs across its matches and lost none` }]
    : []),
]

/** A version's rank: its tier badge, the rating with its margin, and the bar to the next tier. */
const rankView = ArenaDef.fragment(
  (h, _model: ArenaModel, input: { readonly row: StandingValue | undefined; readonly end?: boolean; readonly rating?: boolean }) => {
    const tier = tierOf(input.row)
    const margin = input.row === undefined ? null : Stats.eloMargin(input.row)
    const share = Math.round(tier.progress * 100)
    return h.span
      .attr('data-arena-rank', tier.name)
      .class(styles.rankBlock)
      .children(
        h.span.class(input.end === true ? styles.rankLineEnd : styles.rankLine).children(
          h.span.class(styles.tierBadge).style({ color: tier.ink, borderColor: tier.ink }).children(tier.name),
          input.row === undefined || input.rating === false
            ? []
            : h.span
                .class(styles.rankRating)
                .attr('title', `Elo rating; about 95 % sure it sits within ±${margin ?? 0}`)
                .children(`${input.row.rating.toFixed(0)}${margin === null ? '' : ` ±${margin}`}`),
        ),
        h.span
          .class(styles.xp)
          .attr('role', 'progressbar')
          .attr('aria-label', `${tier.name}: ${tier.next}`)
          .attr('aria-valuemin', '0')
          .attr('aria-valuemax', '100')
          .attr('aria-valuenow', String(share))
          .children(h.span.class(styles.xpFill).style({ width: `${share}%`, backgroundColor: tier.ink })),
        h.span.class(input.end === true ? styles.xpTextEnd : styles.xpText).children(tier.next),
      )
  },
)

const badgeRow = ArenaDef.fragment((h, _model: ArenaModel, badges: ReturnType<typeof badgesOf>) =>
  badges.length === 0
    ? []
    : h.span
        .class(styles.badges)
        .children(
          ...badges.map(badge => h.span.key(badge.id).attr('data-arena-badge', badge.id).attr('title', badge.title).class(styles.badge).children(badge.text)),
        ),
)

/** Two versions of one skill: the name once, then their version numbers (or hashes) tell the sides apart. */
const sharedSkill = (match: MatchValue) => (match.a.skill !== null && match.a.skill === match.b.skill ? match.a.skill : null)
const shortName = (model: ArenaModel, match: MatchValue, side: SideValue) => {
  const label = labelOf(model, side.player, sharedSkill(match) !== null)
  return label !== '' ? label : side.player.slice(side.player.lastIndexOf('@'))
}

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
  if (match.verdict !== 'unclear') {
    // The judge's Wilson interval is lopsided at small counts: try each count at the same win rate until it clears 50 %.
    const rate = match.winRate ?? 0.5
    if (Math.abs(rate - 0.5) < 0.005) return null
    for (let more = 1; more <= 99; more += 1) {
      const interval = Stats.wilson(rate * (rounds + more), rounds + more)
      if (interval !== null && (rate > 0.5 ? interval.low > 0.5 : interval.high < 0.5)) return more
    }
    return null
  }
  // The score interval's side nearer zero is the one that has to clear it; it narrows as one over the square root of n.
  const distance = Math.abs(match.scoreDelta)
  const near = match.scoreDelta >= 0 ? match.scoreDelta - match.scoreDeltaLow : match.scoreDeltaHigh - match.scoreDelta
  if (distance < 0.005 || near <= 0) return null

  return Math.max(1, Math.ceil(rounds * (near / distance) ** 2 - rounds))
}

/** How many judged pairs went to a side, or were a tie. */
const pairsWon = (match: MatchValue, winner: 'a' | 'b' | 'tie') => match.pairs.filter(pair => pair.winner === winner).length

const settleText = (match: MatchValue) => {
  const more = roundsToSettle(match)
  if (more === null || more > 99) return 'Too close to call: the sides may well be even'
  const unit = match.verdict === 'unclear' ? { one: 'more round', many: 'more rounds' } : { one: 'more judged pair', many: 'more judged pairs' }
  return `Recheck after about ${TextKit.plural({ count: more, ...unit })}; it may still be open`
}

/** The most repeats a match plays per task, as the form offers them. */
const maxRepeats = 5

/**
 * A rematch sized to settle: as many repeats per task as the judged pairs so far plus the ones the settle line asks for,
 * within the form's five. `null` when nothing was judged (the tasks are unknown) or no number of pairs would settle it.
 */
const rematchOf = (match: MatchValue) => {
  const tasks = new Set(match.pairs.map(pair => pair.task)).size
  const more = roundsToSettle(match)
  if (tasks === 0 || more === null || more > 99 || match.a.source === undefined) return null
  const wanted = Math.ceil((match.pairs.length + more) / tasks)
  const repeats = Math.min(maxRepeats, Math.max(1, wanted))

  return { repeats, pairs: tasks * repeats, short: wanted > maxRepeats }
}

/** The form set to play a stored match again: the same sides, routes and judge, and the repeats `rematchOf` asks for. */
const rematchForm = (form: ArenaModel['form'], match: MatchValue, repeats: number): ArenaModel['form'] => {
  const agent: MatchRoute =
    match.account !== undefined
      ? { via: 'subscription', account: match.account, model: match.model ?? '' }
      : match.model === null
        ? form.agent
        : { via: 'api', account: '', model: match.model }
  // A judge on a subscription is stored as `model on account`.
  const judgeModel = (match.judgeModel ?? '').replace(match.judgeAccount === undefined ? /$^/u : ` on ${match.judgeAccount}`, '')
  const judge: MatchRoute =
    match.judgeModel === null
      ? form.judge
      : match.judgeAccount !== undefined
        ? { via: 'subscription', account: match.judgeAccount, model: judgeModel }
        : { via: 'api', account: '', model: judgeModel }

  return {
    ...form,
    open: true,
    a: match.a.source ?? '',
    b: match.b.player === 'none' ? 'none' : (match.b.source ?? ''),
    repeats,
    agent,
    judged: match.judgeModel !== null,
    judge,
  }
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
    input: {
      readonly id: 'a' | 'b'
      readonly side: SideValue
      readonly match: MatchValue
      readonly hashOnly: boolean
      readonly ahead: boolean
      readonly belt: boolean
    },
  ) => {
    const paint = corners[input.id]
    const row = model.standings.find(standing => standing.player === input.side.player)
    return (
      h.div
        .attr('data-arena-side', input.id.toUpperCase())
        .attr('title', input.side.source ?? '')
        .attr('data-ahead', input.ahead ? 'true' : 'false')
        .class(input.id === 'a' ? styles.cornerA : styles.cornerB)
        // Only a settled win fills the corner: a lead the evidence has not settled must not look like a result.
        .style({ borderColor: paint.fill, backgroundColor: input.belt ? paint.tint : 'transparent' })
        .children(
          input.belt ? h.span.attr('data-arena-belt', input.id.toUpperCase()).class(styles.belt).children('Title belt') : [],
          h.span.class(styles.label).style({ color: paint.ink }).children(`${paint.name} · ${input.id.toUpperCase()}`),
          playerView(h, model, input.side.player, { short: input.hashOnly, large: true }),
          h.span
            .class(styles.cornerScore)
            // The token scale stops at 22 px; a corner's score is the card's one display number, sized to the viewport.
            .style({ fontSize: 'clamp(28px, 8vw, 40px)', color: paint.ink })
            .children(input.side.score.toFixed(2)),
          h.span.class(styles.label).children('score, 0–1'),
          rankView(h, model, { row, end: input.id === 'b' }),
          changeIn(row, input.match.id) === null
            ? []
            : h.span
                .attr('data-arena-change', input.id.toUpperCase())
                .attr('title', 'How far this match moved the rating')
                .class((changeIn(row, input.match.id) ?? 0) >= 0 ? styles.changeUp : styles.changeDown)
                .children(`${eloSigned(changeIn(row, input.match.id) ?? 0)} this match`),
          row === undefined
            ? []
            : h.span
                .class(styles.record)
                .attr('data-arena-record', input.id.toUpperCase())
                .children(`Pairs overall: ${row.wins} W · ${row.losses} L · ${row.ties} T`),
          badgeRow(h, model, badgesOf(row, input.match, input.id)),
        )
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
  /** A lower-wins row whose sides sit within a tenth: said as even, so the longer bar is not read as a loss. */
  readonly even?: boolean
}

const metricsOf = (match: MatchValue): ReadonlyArray<Metric> => {
  const { a, b } = match
  const higher = (x: number, y: number): Metric['better'] => (x === y ? null : x > y ? 'a' : 'b')
  // Tokens, time and cost wobble from run to run: a gap under a tenth is called even, not a win.
  const lower = (x: number, y: number): Metric['better'] => (Math.abs(x - y) <= 0.1 * Math.max(x, y) ? null : x < y ? 'a' : 'b')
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
          label: 'Cost, lower wins',
          a: dollars(a.costMicros),
          b: dollars(b.costMicros),
          bars: against(a.costMicros, b.costMicros),
          better: lower(a.costMicros, b.costMicros),
          even: lower(a.costMicros, b.costMicros) === null,
        }
      : { id: 'cost', label: 'Cost', a: 'subscription quota', b: 'subscription quota', bars: [0, 0], better: null },
    {
      id: 'tokens',
      label: 'Tokens, fewer wins',
      a: TextKit.tokens(tokens(a)),
      b: TextKit.tokens(tokens(b)),
      bars: against(tokens(a), tokens(b)),
      better: lower(tokens(a), tokens(b)),
      even: lower(tokens(a), tokens(b)) === null,
    },
    {
      id: 'time',
      label: 'Time, faster wins',
      a: TextKit.duration({ millis: a.millis }),
      b: TextKit.duration({ millis: b.millis }),
      bars: against(a.millis, b.millis),
      better: lower(a.millis, b.millis),
      even: lower(a.millis, b.millis) === null,
    },
  ]
  return rows.filter(metric => metric.a !== '—' || metric.b !== '—')
}

/** One half of a mirrored bar: A grows left from the centre line, B grows right; one rule on every row: the winner solid, the loser faint, an even row in between. */
const half = ArenaDef.fragment(
  (h, _model: ArenaModel, input: { readonly id: 'a' | 'b'; readonly share: number; readonly strength: string; readonly even?: boolean }) =>
    h.div
      .class(input.id === 'a' ? styles.half : `${styles.half} ${styles.halfB}`)
      .attr('aria-hidden', 'true')
      .children(
        h.span.class(styles.halfFill).style({
          width: at(input.share, 0, 1),
          backgroundColor: input.even === true ? 'var(--notre-color-fg-subtle)' : corners[input.id].fill,
          opacity: input.strength,
        }),
      ),
)

/** One side of a mirrored row: A's value then its bar, B's bar then its value, so both bars meet at the middle. */
const sideCells = ArenaDef.fragment(
  (
    h,
    model: ArenaModel,
    input: { readonly id: 'a' | 'b'; readonly text: string; readonly share: number; readonly better: 'a' | 'b' | null; readonly even?: boolean },
  ) => {
    const value = h.span
      .class(
        `${input.id === 'a' ? styles.tapeValue : `${styles.tapeValue} ${styles.tapeValueB}`} ${input.better === null ? '' : input.better === input.id ? styles.better : styles.worse}`,
      )
      .children(input.text)
    // An even row draws both bars in one neutral ink: neither side's colour should read as a win or a loss.
    const fill = half(h, model, {
      id: input.id,
      share: input.share,
      strength: input.better === null ? '0.65' : input.better === input.id ? '1' : '0.3',
      even: input.even === true,
    })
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
                ...sideCells(h, model, { id: 'a', text: metric.a, share: metric.bars[0], better: metric.better, even: metric.even === true }),
                h.span
                  .class(styles.middleLabel)
                  .attr('title', metric.even === true ? 'Within 10 % of each other: too close to call a win' : '')
                  .children(metric.even === true ? `${metric.label.split(',')[0]} · even` : metric.label),
                ...sideCells(h, model, { id: 'b', text: metric.b, share: metric.bars[1], better: metric.better, even: metric.even === true }),
              ),
          ),
      ),
    sameLine(h, model, match),
    metricsOf(match).some(metric => metric.even === true && metric.a !== metric.b)
      ? h.p
          .attr('data-arena-even-note', '')
          .class(styles.caption)
          .style({ margin: '0', textAlign: 'center' })
          .children('Even: the two sides sit within 10 % of each other, too close to call a win.')
      : [],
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
        .children(`Same on both sides: ${same.map(metric => `${metric.label.split(',')[0]?.toLowerCase()} ${metric.a}`).join(', ')}`)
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

/** A round's dot on the scorecard strip: the winner's corner colour, a hollow ring for a tie, grey when not judged. */
const dotOf = { a: styles.dotA, b: styles.dotB, tie: styles.dotTie, none: styles.dotNone } as const

/** A match in a version's form: the letter a ladder prints and its colour. */
const formLetter = { win: 'W', loss: 'L', open: '–' } as const
const formOf = { win: styles.formWin, loss: styles.formLoss, open: styles.formOpen } as const

/** Rounds shown before `Show all`; one more than this shows them all, since a button for one row costs as much as the row. */
const pairsShown = 3

const scorecard = ArenaDef.fragment((h, model: ArenaModel, match: MatchValue) => {
  const tally = (winner: 'a' | 'b' | 'tie') => pairsWon(match, winner)
  const splits = match.pairs.filter(splitDecision).length
  return h.div.class(styles.section).children(
    h.h3.class(styles.ribbon).children('Round by round'),
    h.div
      .attr('data-arena-dots', '')
      .attr('role', 'img')
      .attr('aria-label', `Judge picked A ${tally('a')}, B ${tally('b')}, tie ${tally('tie')}`)
      .class(styles.dots)
      .children(
        ...match.pairs.map((pair, index) =>
          h.span
            .key(`${pair.task}#${pair.attempt}`)
            .attr('data-dot', pair.winner ?? 'none')
            .attr('title', `R${index + 1}: ${splitDecision(pair) ? 'draw, judge flipped' : winnerText(pair.winner)}`)
            .class(dotOf[pair.winner ?? 'none']),
        ),
      ),
    h.span
      .attr('data-arena-tally', '')
      .class(`${styles.tally} ${styles.centred}`)
      .children(`Judge picked A ${tally('a')} · B ${tally('b')} · tie ${tally('tie')}${splits === 0 ? '' : ` (${splits} flipped with the order)`}`),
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
                    .children(splitDecision(pair) ? 'Draw: judge flipped' : winnerText(pair.winner)),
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

/** The result screen's one word: a settled win, a lead still open, a result within chance, or a dry run that spent nothing. */
const bannerOf = (match: MatchValue) => {
  const belt = beltOf(match)
  if (match.dry) return { id: 'practice', word: 'Practice', ink: 'var(--notre-color-fg-muted)' }
  if (belt !== null) return { id: 'victory', word: 'Victory', ink: corners[belt].ink }
  if (match.verdict !== 'unclear') return { id: 'leading', word: 'Leading', ink: corners[match.verdict].ink }
  return { id: 'no-contest', word: 'No contest', ink: 'var(--notre-color-warning-ink)' }
}

/**
 * How near the result is to settled, as a bar: the pairs judged so far against those plus the ones the settle line asks
 * for. Full once both checks hold; `null` when no number of pairs would settle it, so no bar promises an end.
 */
const confidenceOf = (match: MatchValue) => {
  const unit = match.verdict === 'unclear' ? { one: 'round' } : { one: 'judged pair' }
  const done = Math.max(1, match.pairs.length || match.a.runs)
  if (beltOf(match) !== null) return { share: 1, settled: true, left: 'Settled', right: TextKit.plural({ count: done, ...unit }) }
  const more = roundsToSettle(match)
  if (more === null || more > 99 || match.dry) return null
  return {
    share: done / (done + more),
    settled: false,
    left: `${done} of about ${TextKit.plural({ count: done + more, ...unit })}`,
    right: `needs ~${more} more`,
  }
}

const confidenceBar = ArenaDef.fragment((h, _model: ArenaModel, match: MatchValue) => {
  const confidence = confidenceOf(match)
  if (confidence === null) return []
  const share = Math.round(confidence.share * 100)
  const ink = confidence.settled ? 'var(--notre-color-success)' : 'var(--notre-color-warning)'
  return h.span
    .attr('data-arena-confidence', confidence.settled ? 'settled' : 'open')
    .class(styles.confidence)
    .children(
      h.span
        .class(styles.confidenceTrack)
        .attr('role', 'progressbar')
        .attr('aria-label', `Confidence: ${confidence.left}`)
        .attr('aria-valuemin', '0')
        .attr('aria-valuemax', '100')
        .attr('aria-valuenow', String(share))
        .children(h.span.class(styles.confidenceFill).style({ width: `${share}%`, backgroundColor: ink })),
      h.span.class(styles.confidenceText).children(h.span.children(confidence.left), h.span.children(confidence.right)),
    )
})

const versusCard = ArenaDef.fragment((h, model: ArenaModel, match: MatchValue) => {
  const checks = checksOf(match)
  const lead = match.verdict === 'b' ? -match.scoreDelta : match.scoreDelta
  const winner = match.verdict === 'b' ? match.b : match.a
  const loser = match.verdict === 'b' ? match.a : match.b
  const hashOnly = sharedSkill(match) !== null
  const rematch = rematchOf(match)
  /** The score gauge spans ±0.5 unless the interval reaches past it, so a small difference is not a speck on a wide track. */
  const reach = Math.max(0.5, Math.ceil(Math.max(Math.abs(match.scoreDeltaLow), Math.abs(match.scoreDeltaHigh)) * 2) / 2)
  return h.article
    .attr('data-arena-match', match.id)
    .class(styles.card)
    .children(
      h.span
        .attr('data-arena-banner', bannerOf(match).id)
        .class(styles.banner)
        .style({ color: bannerOf(match).ink, borderColor: bannerOf(match).ink })
        .children(bannerOf(match).word),
      hashOnly ? h.span.class(`${styles.label} ${styles.centred}`).children(`Two versions of ${sharedSkill(match)}`) : [],
      h.div
        .attr('data-arena-bout', '')
        .class(styles.bout)
        .children(
          corner(h, model, { id: 'a', side: match.a, match, hashOnly, ahead: match.verdict === 'a', belt: beltOf(match) === 'a' }),
          h.span.class(styles.vs).attr('aria-label', 'versus').children('VS'),
          corner(h, model, { id: 'b', side: match.b, match, hashOnly, ahead: match.verdict === 'b', belt: beltOf(match) === 'b' }),
        ),
      h.div.class(styles.hero).children(
        h.span.class(styles.headline).children(
          h.span
            .attr('data-arena-verdict', match.verdict)
            .class(match.verdict === 'unclear' ? styles.unclear : match.verdict === 'a' ? styles.winsA : styles.winsB)
            .children(verdictWord(match)),
          match.verdict === 'unclear' ? `: ${signed(match.scoreDelta)} points, within chance` : ` by ${lead.toFixed(2)} points`,
        ),
        match.verdict === 'unclear' ? [] : h.span.class(styles.sub).children(`${shortName(model, match, winner)} over ${shortName(model, match, loser)}`),
        h.span.class(styles.sub).children(
          h.span.class(styles.nowrap).children(`95 % [${signed(match.scoreDeltaLow)}, ${signed(match.scoreDeltaHigh)}]`),
          ' · ',
          h.span
            .class(styles.nowrap)
            // One unit per thing, as the match list says it: runs a side, and the pairs of runs the judge compared.
            .children(
              [
                `${TextKit.plural({ count: match.a.runs, one: 'run' })} a side`,
                ...(match.pairs.length === 0
                  ? []
                  : [
                      `${TextKit.plural({ count: match.pairs.length, one: 'judged pair' })}: A ${pairsWon(match, 'a')} · B ${pairsWon(match, 'b')} · tie ${pairsWon(match, 'tie')}`,
                    ]),
              ].join(' · '),
            ),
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
        confidenceBar(h, model, match),
        beltOf(match) !== null || match.dry
          ? []
          : h.div.class(styles.settleRow).children(
              // The belt's empty slot: what a settled win would fill, so its absence reads as a state, not a gap.
              h.span.attr('data-arena-belt-slot', '').class(styles.beltSlot).children('Title open'),
              h.span.attr('data-arena-settle', '').class(styles.settle).children(settleText(match)),
              rematch === null
                ? []
                : h.button
                    .attr('type', 'button')
                    .attr('data-arena-rematch', String(rematch.repeats))
                    .attr(
                      'title',
                      rematch.short
                        ? `A new match of the same sides, agent and judge at ${maxRepeats} repeats a task, the most the form plays: fewer pairs than the settle line asks for. Its pairs do not add to this match.`
                        : 'A new match of the same sides, agent and judge, sized to settle. Its pairs do not add to this match.',
                    )
                    .class(buttonClasses.secondarySm)
                    .on('click', ArenaMessage.AskedRematch())
                    .children(`Rematch: ${TextKit.plural({ count: rematch.pairs, one: 'judged pair' })}`),
            ),
      ),
      match.pairs.length === 0 ? [] : scorecard(h, model, match),
      h.details
        .attr('data-arena-fold', 'details')
        .class(styles.fold)
        .children(h.summary.class(styles.foldSummary).children('Match details: side by side'), tape(h, model, match)),
      h.details
        .attr('data-arena-fold', 'math')
        .class(styles.fold)
        .children(
          h.summary.class(styles.foldSummary).children('Show the math'),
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
        ),
    )
})

/** Dollars per million tokens, in and out: how an API model is priced in the picker. */
const perMillion = (price: { readonly inputPerMillion: number; readonly outputPerMillion: number }) =>
  `$${(price.inputPerMillion / 1_000_000).toFixed(2)} in / $${(price.outputPerMillion / 1_000_000).toFixed(2)} out per M tokens`

/** Picks shown before `More`: a subscription CLI offers a dozen models, an installation lists fifty API ones. */
const picksShown = 8

/** A route's model family: the subscription account's CLI vendor, else the API model's provider; empty when not picked. */
const familyOf = (model: ArenaModel, route: MatchRoute) => {
  if (route.via === 'subscription') return model.routes?.accounts.find(each => each.id === route.account)?.kind ?? ''
  const provider = route.model.split('/')[0] ?? ''
  // An API model named after a vendor's family counts as that family: `anthropic/…` judges like a claude account.
  return { anthropic: 'claude', openai: 'codex' }[provider] ?? provider
}

/** One role's route: Subscription or API, then the account and its CLI's model, or the priced API model. */
const routePicker = ArenaDef.fragment((h, model: ArenaModel, role: 'agent' | 'judge') => {
  const route: MatchRoute = model.form[role]
  const routes = model.routes
  const accounts = (routes?.accounts ?? []).filter(account => role === 'agent' || account.judges)
  const account = accounts.find(each => each.id === route.account)
  const apiModels = (routes?.models ?? []).filter(each => each.available && each.price !== null)
  const pick = (input: {
    readonly value: string
    readonly label: string
    readonly hint: string
    readonly pressed: boolean
    readonly on: typeof ArenaMessage.Type
  }) =>
    h.button
      .key(input.value === '' ? '(default)' : input.value)
      .attr('type', 'button')
      .attr('aria-pressed', input.pressed ? 'true' : 'false')
      .attr('data-arena-pick', `${role}:${input.value === '' ? '(default)' : input.value}`)
      .class(`${buttonClasses.choice} ${styles.pick}`)
      .on('click', input.on)
      .children(h.span.children(input.label), h.span.class(buttonClasses.choiceHint).children(input.hint))
  const shownModels = <A extends { readonly id: string }>(list: ReadonlyArray<A>) => {
    const chosen = list.filter(each => each.id === route.model)
    const first = list.slice(0, picksShown)
    return first.some(each => each.id === route.model) ? first : [...first.slice(0, picksShown - 1), ...chosen]
  }
  // The choices under the switch: still loading, none to offer, the accounts and their models, or the priced API models.
  const choices = () => {
    if (routes === null) return PanelParts.loading(h, { label: 'Reading accounts and models', rows: 2 })
    if (route.via === 'api')
      return apiModels.length === 0
        ? h.p.class(styles.formNote).children('No priced API model has a key configured: add one in Accounts, or use a subscription.')
        : h.div
            .attr('role', 'group')
            .attr('aria-label', `${role} API model`)
            .class(styles.picks)
            .children(
              ...shownModels(apiModels).map(each =>
                pick({
                  value: each.id,
                  label: each.id,
                  hint: each.price === null ? each.provider : perMillion(each.price),
                  pressed: each.id === route.model,
                  on: ArenaMessage.ChoseModel({ role, model: each.id }),
                }),
              ),
            )
    if (accounts.length === 0)
      return h.p
        .class(styles.formNote)
        .children(
          role === 'agent'
            ? 'No subscription account in evals.accounts: add one (notre config search evals.accounts), or use the API.'
            : 'No claude or codex account in evals.accounts can judge: add one, or use the API.',
        )
    const models =
      account === undefined
        ? []
        : [
            ...(role === 'agent'
              ? [
                  pick({
                    value: '',
                    label: 'CLI default',
                    hint: 'what the CLI picks',
                    pressed: route.model === '',
                    on: ArenaMessage.ChoseModel({ role, model: '' }),
                  }),
                ]
              : []),
            ...shownModels(account.models.map(id => ({ id }))).map(each =>
              pick({
                value: each.id,
                label: each.id,
                hint: account.kind,
                pressed: each.id === route.model,
                on: ArenaMessage.ChoseModel({ role, model: each.id }),
              }),
            ),
          ]
    // Two labelled rows, so the account chips and the model chips never read as one pick list.
    return h.div.class(styles.formGroup).children(
      h.span.class(styles.label).children('Account'),
      h.div
        .attr('role', 'group')
        .attr('aria-label', `${role} account`)
        .class(styles.picks)
        .children(
          ...accounts.map(each =>
            pick({
              value: each.id,
              label: each.id,
              hint: `${each.kind} · ${each.agent}`,
              pressed: each.id === route.account,
              on: ArenaMessage.ChoseAccount({ role, account: each.id }),
            }),
          ),
        ),
      models.length === 0 ? [] : h.span.class(styles.label).children('Model'),
      models.length === 0
        ? []
        : h.div
            .attr('role', 'group')
            .attr('aria-label', `${role} model`)
            .class(styles.picks)
            .children(...models),
    )
  }
  return h.div
    .attr('data-arena-route', role)
    .class(styles.formGroup)
    .children(
      h.div.class(styles.formHead).children(
        h.h3.class(styles.formTitle).children(role === 'agent' ? 'Agent: plays both sides' : 'Judge: compares each pair blind'),
        PanelParts.segmented(h, {
          label: role === 'agent' ? 'Agent runs on' : 'Judge runs on',
          value: route.via,
          choice: true,
          marker: `data-arena-via-${role}`,
          options: [
            { value: 'subscription', label: 'Subscription' },
            { value: 'api', label: 'API' },
          ],
          onPick: via => ArenaMessage.ChoseVia({ role, via: via === 'api' ? 'api' : 'subscription' }),
        }),
      ),
      route.via === 'subscription'
        ? h.p
            .class(styles.formNote)
            .children(
              role === 'agent'
                ? 'Spends the account’s quota through its own CLI, no per-token charge. The skill is inlined: a CLI reads its own skills folder.'
                : 'Spends the account’s quota, no per-token charge.',
            )
        : h.p.class(styles.formNote).children('Priced per token from the model’s rate; the estimate below holds a hard cap.'),
      choices(),
    )
})

/** The estimate in one line: only the dollar parts that are not zero, so an all-subscription match reads as quota, not $0.0000. */
const quoteText = (estimate: typeof MatchEstimate.Type) => {
  const priced = [
    ...(estimate.evalMicros > 0 ? [`runs ${dollars(estimate.evalMicros)}`] : []),
    ...(estimate.pairwiseMicros > 0 ? [`judging ${dollars(estimate.pairwiseMicros)}`] : []),
    ...(estimate.totalMicros > 0 ? [`up to ${dollars(estimate.totalMicros)} in all`] : ['no dollars, subscription quota only']),
  ]
  return [`${TextKit.plural({ count: estimate.runs, one: 'run' })} on ${TextKit.plural({ count: estimate.tasks.length, one: 'task' })}`, ...priced].join(' · ')
}

/** Where each role runs, repeated beside the accept box so it can be checked without scrolling back up. */
const routesText = (form: ArenaModel['form']) => {
  const where = (route: MatchRoute) =>
    route.via === 'api' ? `${route.model} (API)` : `${route.model === '' ? 'CLI default' : route.model} on ${route.account}`
  return [`Agent: ${where(form.agent)}`, ...(form.judged ? [`judge: ${where(form.judge)}`] : [])].join(' · ')
}

/** What the estimate asks the person to accept: dollars on the API, quota on a subscription, never one silently for the other. */
const acceptText = (model: ArenaModel, estimate: typeof MatchEstimate.Type) => {
  const judgeRuns = model.form.judged ? estimate.runs : 0
  const { agent, judge } = model.form
  // One account paying both: name it once. An agent run is many model turns, so count runs and calls, never turns.
  const shared = model.form.judged && agent.via === 'subscription' && judge.via === 'subscription' && agent.account === judge.account
  const quota = shared
    ? [
        `${TextKit.plural({ count: estimate.runs, one: 'agent run' })} and about ${TextKit.plural({ count: judgeRuns, one: 'judge call' })}, all on ${agent.account} quota`,
      ]
    : [
        ...(model.form.agent.via === 'subscription' ? [`${TextKit.plural({ count: estimate.runs, one: 'agent run' })} on ${model.form.agent.account}`] : []),
        ...(model.form.judged && model.form.judge.via === 'subscription'
          ? [`about ${TextKit.plural({ count: judgeRuns, one: 'judge call' })} on ${model.form.judge.account}`]
          : []),
      ]
  const quotaText = shared ? (quota[0] ?? '') : quota.length === 0 ? '' : `${quota.join(' and ')} of subscription quota`
  return [estimate.totalMicros > 0 ? `up to ${dollars(estimate.totalMicros)}` : '', quotaText].filter(part => part !== '').join(', plus ')
}

/** On the API, the most the agent can spend per task before any estimate: both sides, every repeat, each held at the cap. */
const worstCase = (form: ArenaModel['form']) => {
  const cap = Math.round(Number.parseFloat(form.capDollars) * 1_000_000)
  if (form.agent.via !== 'api' || !(cap >= 1)) return ''
  const judge = form.judged && form.judge.via === 'api' ? `, plus up to ${dollars(NewMatch.judgeBudgetMicros)} for the judge` : ''
  return `At most ${dollars(cap * 2 * form.repeats)} a task (2 sides × ${TextKit.plural({ count: form.repeats, one: 'repeat' })} × ${dollars(cap)})${judge}. Estimate counts the tasks.`
}

const newMatch = ArenaDef.fragment((h, model: ArenaModel) => {
  const form = model.form
  const plan = NewMatch.plan(form)
  const estimate = model.estimate
  const blocked = estimate !== null && estimate.refusals.length > 0
  return h.section
    .attr('data-arena-form', form.phase)
    .attr('aria-label', 'New match')
    .class(`${styles.card} ${styles.formCard}`)
    .children(
      h.h2.class(styles.ribbon).children('New match'),
      h.div.class(styles.formSides).children(
        ...(['a', 'b'] as const).map(side =>
          h.label
            .key(side)
            .class(panelClasses.field)
            .children(
              h.span.class(styles.label).style({ color: corners[side].ink }).children(`${corners[side].name} · ${side.toUpperCase()}`),
              h.input
                .attr('type', 'text')
                .attr('data-arena-side-input', side.toUpperCase())
                .attr('placeholder', side === 'a' ? 'skill name or /path/to/skill' : 'none, a skill, or a /path')
                .attr('autocomplete', 'off')
                .attr('spellcheck', 'false')
                .class(panelClasses.input)
                .value(form[side])
                .on('input', ({ value }) => ArenaMessage.TypedSide({ side, value })),
            ),
        ),
      ),
      routePicker(h, model, 'agent'),
      // The judge's own section: whether there is one, where it runs, and the family warning, under one divider.
      h.div
        .attr('data-arena-judge-section', '')
        .class(`${styles.formGroup} ${styles.judgeBlock}`)
        .children(
          h.label.class(panelClasses.check).children(
            h.input
              .attr('type', 'checkbox')
              .attr('data-arena-judged', '')
              .checked(form.judged)
              .on('change', () => ArenaMessage.ToggledJudge()),
            'Judge each pair blind, in both orders',
          ),
          form.judged
            ? routePicker(h, model, 'judge')
            : h.p.class(styles.formNote).children('Without a judge the match compares scores only: no win rate, no belt.'),
          form.judged && familyOf(model, form.agent) !== '' && familyOf(model, form.agent) === familyOf(model, form.judge)
            ? h.p
                .attr('data-arena-same-family', '')
                .class(styles.settle)
                .children('The judge and the agent are one model family: a judge can favour writing like its own. Another family judges more fairly.')
            : [],
        ),
      h.div.class(styles.formRow).children(
        h.div.class(styles.formField).children(
          h.span.class(styles.label).children('Repeats per task'),
          PanelParts.segmented(h, {
            label: 'Repeats per task',
            value: String(form.repeats),
            choice: true,
            marker: 'data-arena-repeats',
            options: [1, 2, 3, 4, 5].map(count => ({ value: String(count), label: String(count) })),
            onPick: value => ArenaMessage.ChoseRepeats({ repeats: Number(value) }),
          }),
        ),
        form.agent.via === 'api'
          ? h.label.class(styles.formField).children(
              h.span.class(styles.label).children('Cap per run, $'),
              h.input
                .attr('type', 'text')
                .attr('inputmode', 'decimal')
                .attr('data-arena-cap', '')
                .class(`${panelClasses.input} ${styles.capInput}`)
                .value(form.capDollars)
                .on('input', ({ value }) => ArenaMessage.TypedCap({ value })),
            )
          : [],
      ),
      worstCase(form) === '' ? [] : h.p.attr('data-arena-worst', '').class(styles.formNote).children(worstCase(form)),
      typeof plan === 'string' && form.a.trim() !== '' ? h.p.attr('data-arena-missing', '').class(styles.formNote).children(plan) : [],
      estimate === null
        ? h.button
            .attr('type', 'button')
            .attr('data-arena-estimate', '')
            .attr('disabled', typeof plan === 'string' || form.phase !== 'idle' ? '' : undefined)
            .class(`${buttonClasses.secondary} ${styles.formAction}`)
            .on('click', ArenaMessage.AskedEstimate())
            .children(form.phase === 'estimating' ? 'Estimating…' : 'Estimate the match')
        : h.div
            .attr('data-arena-quote', blocked ? 'refused' : 'ready')
            .class(styles.quote)
            .children(
              h.span.class(styles.quoteLine).children(quoteText(estimate)),
              h.span.attr('data-arena-quote-routes', '').class(styles.formNote).children(routesText(form)),
              blocked
                ? h.ul.class(styles.refusals).children(...estimate.refusals.map(refusal => h.li.key(refusal).children(refusal)))
                : [
                    h.label.class(panelClasses.check).children(
                      h.input
                        .attr('type', 'checkbox')
                        .attr('data-arena-accept', '')
                        .checked(model.accepted)
                        .on('change', () => ArenaMessage.ToggledAccept()),
                      `I accept ${acceptText(model, estimate)}`,
                    ),
                    h.button
                      .attr('type', 'button')
                      .attr('data-arena-play', '')
                      .attr('disabled', !model.accepted || form.phase !== 'idle' ? '' : undefined)
                      .class(`${buttonClasses.primary} ${styles.formAction}`)
                      .on('click', ArenaMessage.AskedPlay())
                      .children(
                        form.phase === 'running'
                          ? 'Playing…'
                          : estimate.totalMicros > 0
                            ? `Play, spend up to ${dollars(estimate.totalMicros)}`
                            : 'Play the match',
                      ),
                  ],
              form.phase === 'running'
                ? h.p
                    .attr('role', 'status')
                    .class(styles.formNote)
                    .children(`Playing ${TextKit.plural({ count: estimate.runs, one: 'run' })}: this takes minutes. The card opens here when the bell rings.`)
                : [],
            ),
      form.error === '' ? [] : PanelParts.error(h, { message: form.error, id: 'arena-form-error' }),
    )
})

const leaderboard = ArenaDef.fragment((h, model: ArenaModel) => {
  const allProvisional = model.standings.every(row => row.matches < provisionalUnder)
  return h.div.class(styles.section).children(
    h.h2.class(styles.sectionHeading).children('Ladder (Elo, from 1000)'),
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
              h.span.class(index === 0 ? styles.rankTop : styles.rank).children(`${index + 1}`),
              h.span.class(styles.standingBody).children(
                playerView(h, model, row.player),
                rankView(h, model, { row, rating: false }),
                (row.recent ?? []).length === 0
                  ? []
                  : h.span
                      .attr('data-arena-form', row.player)
                      .attr(
                        'aria-label',
                        `Latest matches, newest first: ${(row.recent ?? [])
                          .slice(0, 5)
                          .map(entry => entry.result)
                          .join(', ')}`,
                      )
                      .class(styles.form)
                      .children(
                        h.span.class(styles.record).children('Form'),
                        ...(row.recent ?? []).slice(0, 5).map((entry, index) =>
                          h.span
                            .key(`${entry.match}#${index}`)
                            .attr('title', `${eloSigned(entry.change)} Elo`)
                            .class(formOf[entry.result])
                            .children(formLetter[entry.result]),
                        ),
                      ),
                h.span
                  .class(styles.facts)
                  .children(`Pairs ${row.wins} W · ${row.losses} L · ${row.ties} T · ${TextKit.plural({ count: row.matches, one: 'match', many: 'matches' })}`),
                badgeRow(h, model, badgesOf(row, null, null)),
              ),
              h.span
                .class(row.matches < provisionalUnder ? styles.ratingYoung : styles.rating)
                .attr('data-arena-margin', String(Stats.eloMargin(row) ?? ''))
                .attr(
                  'title',
                  `About 95 % sure the rating sits within ±${Stats.eloMargin(row) ?? 0}${row.matches < provisionalUnder ? `; fewer than ${provisionalUnder} matches, so it can still move a lot` : ''}`,
                )
                .children(
                  `${row.rating.toFixed(0)}${Stats.eloMargin(row) === null ? '' : ` ±${Stats.eloMargin(row)}`}`,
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

/** A match row's side as the card would name it: its version number when both sides are one skill, else its full name. */
const rowName = (model: ArenaModel, row: ArenaModel['matches'][number], side: 'a' | 'b') => {
  const player = side === 'a' ? row.a : row.b
  const label = labelOf(model, player, baseOf(row.a) === baseOf(row.b))
  return label !== '' ? label : player.slice(player.lastIndexOf('@'))
}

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
                h.span.class(styles.facts).children(
                  // Settled only as the card says it: the score clears zero, the judge clears 50 %, and the match was not dry.
                  row.verdict !== 'unclear' && !row.judgeOpen && !row.dry
                    ? h.span.attr('data-arena-row-state', 'settled').class(styles.tagSettled).children('Settled')
                    : h.span.attr('data-arena-row-state', 'open').class(styles.tagOpen).children('Open'),
                  ' · ',
                  [
                    row.verdict === 'unclear' ? 'unclear' : `${rowName(model, row, row.verdict)} ${row.judgeOpen ? 'leads' : 'wins'}`,
                    `Δ ${signed(row.scoreDelta)} [${signed(row.scoreDeltaLow)}, ${signed(row.scoreDeltaHigh)}]`,
                    ...(row.winRate === null ? [] : [`judge ${percent(row.winRate)}${row.judgeOpen ? ', not settled' : ''}`]),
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

/** Any edit makes the estimate stale: it and the acceptance go, so Play always spends what was last shown and accepted. */
const edited = (form: ArenaModel['form']) => ({ form: { ...form, error: '' }, estimate: null, accepted: false })

export const ArenaNoDeps = ArenaDef.make({
  init: $ =>
    $.set({
      matches: [],
      match: null,
      standings: [],
      loaded: false,
      error: '',
      allPairs: false,
      form: NewMatch.closed,
      routes: null,
      estimate: null,
      accepted: false,
    }).run(LoadArena.make()),
  update: {
    Loaded: ($, { matches, match, standings }) => $.evolve({ matches, match, standings, loaded: true, error: '' }),
    Failed: ($, { message }) => $.evolve({ error: message, loaded: true }),
    ClickedMatch: ($, { id }) => $.run(OpenMatch.make({ id })),
    Opened: ($, { match }) => $.evolve({ match, allPairs: false }),
    ToggledPairs: $ => $.evolve({ allPairs: !$.model.allPairs }),
    AskedRematch: $ => {
      const match = $.model.match
      const rematch = match === null ? null : rematchOf(match)
      if (match === null || rematch === null) return $.evolve({})
      const opened = $.evolve(edited(rematchForm($.model.form, match, rematch.repeats)))
      return $.model.routes === null ? opened.run(ReadRoutes.make()) : opened
    },
    ToggledForm: $ => {
      const opened = $.evolve({ form: { ...$.model.form, open: !$.model.form.open } })
      return !$.model.form.open && $.model.routes === null ? opened.run(ReadRoutes.make()) : opened
    },
    RoutesRead: ($, { routes }) => $.evolve({ routes, form: NewMatch.withRoutes($.model.form, routes) }),
    TypedSide: ($, { side, value }) => $.evolve(edited({ ...$.model.form, [side]: value })),
    ChoseVia: ($, { role, via }) => {
      const accounts = ($.model.routes?.accounts ?? []).filter(account => role === 'agent' || account.judges)
      const first = accounts[0]
      const api = ($.model.routes?.models ?? []).find(model => model.available && model.price !== null)?.id ?? ''
      const route: MatchRoute =
        via === 'api' ? { via, account: '', model: api } : { via, account: first?.id ?? '', model: role === 'judge' ? (first?.models[0] ?? '') : '' }
      return $.evolve(edited({ ...$.model.form, [role]: route }))
    },
    ChoseAccount: ($, { role, account }) => {
      const chosen = $.model.routes?.accounts.find(each => each.id === account)
      return $.evolve(edited({ ...$.model.form, [role]: { via: 'subscription', account, model: role === 'judge' ? (chosen?.models[0] ?? '') : '' } }))
    },
    ChoseModel: ($, { role, model }) => $.evolve(edited({ ...$.model.form, [role]: { ...$.model.form[role], model } })),
    ToggledJudge: $ => $.evolve(edited({ ...$.model.form, judged: !$.model.form.judged })),
    ChoseRepeats: ($, { repeats }) => $.evolve(edited({ ...$.model.form, repeats })),
    TypedCap: ($, { value }) => $.evolve(edited({ ...$.model.form, capDollars: value })),
    AskedEstimate: $ => {
      const plan = NewMatch.plan($.model.form)
      if (typeof plan === 'string') return $.evolve({ form: { ...$.model.form, error: plan } })

      return $.evolve({ form: { ...$.model.form, phase: 'estimating', error: '' } }).run(EstimateMatch.make({ plan }))
    },
    Estimated: ($, { estimate }) => $.evolve({ estimate, accepted: false, form: { ...$.model.form, phase: 'idle' } }),
    ToggledAccept: $ => $.evolve({ accepted: !$.model.accepted }),
    AskedPlay: $ => {
      const plan = NewMatch.plan($.model.form)
      const estimate = $.model.estimate
      // Only the estimate the person accepted, for the form exactly as it was estimated: any edit since cleared both.
      if (typeof plan === 'string' || estimate === null || !$.model.accepted || estimate.refusals.length > 0) return $.evolve({})

      return $.evolve({ form: { ...$.model.form, phase: 'running', error: '' } }).run(
        PlayMatch.make({ plan: { ...plan, acceptTotalMicros: estimate.totalMicros } }),
      )
    },
    Played: ($, { match }) =>
      $.evolve({ match, allPairs: false, estimate: null, accepted: false, form: { ...$.model.form, open: false, phase: 'idle' } }).run(LoadArena.make()),
    FormFailed: ($, { message }) => $.evolve({ form: { ...$.model.form, phase: 'idle', error: message } }),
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
          actions: [
            h.button
              .attr('type', 'button')
              .attr('data-arena-new', '')
              .attr('aria-expanded', model.form.open ? 'true' : 'false')
              .class(model.form.open ? buttonClasses.secondarySm : buttonClasses.primarySm)
              .on('click', ArenaMessage.ToggledForm())
              .children(model.form.open ? 'Close' : 'New match'),
          ],
        }),
        model.form.open ? newMatch(h, model) : [],
        model.error === '' ? [] : PanelParts.error(h, { message: model.error, id: 'arena-error' }),
        !model.loaded
          ? PanelParts.loading(h, { label: 'Loading matches', rows: 3 })
          : model.match === null
            ? h.div.attr('data-arena-empty', '').children(
                PanelParts.empty(h, {
                  icon: panelIcons.check,
                  title: 'No match yet.',
                  text: 'Press New match to play a skill against no skill or another one. From a shell: notre skill-bench estimate, then notre skill-bench run.',
                }),
              )
            : h.div
                .class(styles.section)
                .children(versusCard(h, model, model.match), model.standings.length === 0 ? [] : leaderboard(h, model), matchList(h, model)),
      ),
})

/** Skill arena on Effect UI: its reads go through the page's connection. */
export const Arena = ArenaNoDeps.pipe(Component.provide([LoadArena.layer, OpenMatch.layer, ReadRoutes.layer, EstimateMatch.layer, PlayMatch.layer]))

export default { component: Arena, events: IslandEvents } satisfies IslandModule
