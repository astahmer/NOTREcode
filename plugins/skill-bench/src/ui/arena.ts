import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { describeError } from '@notrecode/web-plugin/errors'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { panelClasses, panelIcons, PanelParts } from '@notrecode/web-plugin/panel'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { EvalRoutes, evalsRoutes } from '@notrecode/evals/contracts'
import { Effect, Option, Schema, Stream } from 'effect'
import {
  LiveMatch,
  Match,
  MatchEstimate,
  skillbenchDraft,
  skillbenchEstimate,
  skillbenchLeaderboard,
  skillbenchLive,
  skillbenchMatch,
  skillbenchMatches,
  skillbenchRun,
} from '../contracts.ts'
import { Stats } from '../stats.ts'
import { ModelPicker } from '@notrecode/models/ui/picker'
import { Lineup, MatchForm, type MatchRoute, NewMatch, PickerPick } from './new-match.ts'

/**
 * The Skill arena: the newest match as a versus card (the two players, the verdict, the score difference with its
 * interval drawn on a −1…+1 track, the win rate on a 0…1 track), each task's pair as two bars, the leaderboard, and the
 * earlier matches to open. Reading only: a match spends tokens, so it starts on the CLI and agent channels, where its
 * estimate is shown and accepted first.
 */

const Rows = skillbenchMatches.output
const Role = Schema.Literals(['agent', 'judge'])
type Role = typeof Role.Type

/** Where this browser keeps the lineup it last played with: each person has their own accounts and keys. */
const lineupKey = 'notrecode.skill-bench.lineup'
const decodeLineup = Schema.decodeUnknownOption(Schema.fromJsonString(Lineup))

/** Keeps the lineup a match was played with, so this browser's next New match starts from it. */
export const RememberLineup = Command.make('skill-bench-island/RememberLineup', { args: { lineup: Lineup } }, ({ lineup }) =>
  Effect.sync(() => {
    try {
      globalThis.localStorage?.setItem(lineupKey, JSON.stringify(lineup))
    } catch {
      // No storage: the next form starts from the first account again.
    }
    return Component.noop
  }),
)
const Standings = skillbenchLeaderboard.output

export const ArenaMessage = UiSchema.TaggedEnum({
  Loaded: { matches: Rows, match: Schema.NullOr(Match), standings: Standings },
  Failed: { message: Schema.String },
  ClickedMatch: { id: Schema.String },
  AskedRematch: {},
  Opened: { match: Schema.NullOr(Match) },
  ToggledForm: {},
  RoutesRead: { routes: EvalRoutes, kept: Schema.NullOr(Lineup) },
  TypedSide: { side: Schema.Literals(['a', 'b']), value: Schema.String },
  /** A contest: a further skill on the same tasks. */
  AddedSkill: {},
  TypedMore: { index: Schema.Int, value: Schema.String },
  RemovedSkill: { index: Schema.Int },
  /** The composer's model picker on a row kept a pick (`picker.applied`). */
  Picked: { role: Role, index: Schema.Int, pick: PickerPick },
  /** Anything else a row's picker asks of the page (a Settings section), passed on. */
  PickerAsked: { event: IslandEvents },
  AddedRoute: { role: Role },
  ChoseBoard: { agent: Schema.String },
  BoardRead: { agent: Schema.String, standings: Standings },
  RemovedRoute: { role: Role, index: Schema.Int },
  ToggledJudge: {},
  ChoseRepeats: { repeats: Schema.Int },
  TypedCap: { value: Schema.String },
  AskedEstimate: {},
  Estimated: { estimate: MatchEstimate },
  ToggledAccept: {},
  ToggledParallel: {},
  AskedPlay: {},
  Played: { match: Match },
  FormFailed: { message: Schema.String },
  /** Side A has no eval task yet: draft some on the judge's route. */
  AskedDraft: {},
  Drafted: { skill: Schema.String, files: Schema.Array(Schema.String) },
  /** The live board's feed (`skillbench.live`): the match in play, or the last one played. */
  LiveSeen: { live: Schema.NullOr(LiveMatch) },
  DismissedLive: {},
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

/** The leaderboard over every agent, or over one agent's pairs only: a skill can climb on one provider and not another. */
export class LoadBoard extends Command.Service<LoadBoard>()('skill-bench-island/LoadBoard', {
  args: { agent: Schema.String },
  success: ArenaMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ agent }) =>
        client.invoke(skillbenchLeaderboard, { includeDry: true, ...(agent === '' ? {} : { agent }) }).pipe(
          Effect.match({
            onSuccess: standings => ArenaMessage.BoardRead({ agent, standings }),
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

      const kept = Effect.sync(() => {
        try {
          return Option.getOrNull(decodeLineup(globalThis.localStorage?.getItem(lineupKey) ?? ''))
        } catch {
          return null
        }
      })

      return () =>
        Effect.all([client.invoke(evalsRoutes, {}), kept]).pipe(
          Effect.match({
            onSuccess: ([routes, kept]) => ArenaMessage.RoutesRead({ routes, kept }),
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

/** Drafts side A's eval tasks with one model call, written as task files a person reads before estimating again. */
export class DraftTasks extends Command.Service<DraftTasks>()('skill-bench-island/DraftTasks', {
  args: { draft: skillbenchDraft.input },
  success: ArenaMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ draft }) =>
        client.invoke(skillbenchDraft, draft).pipe(
          Effect.match({
            onSuccess: drafted => ArenaMessage.Drafted({ skill: drafted.skill, files: drafted.written.map(each => each.file) }),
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

const playerBase = { display: 'inline-flex', alignItems: 'baseline', gap: 0.5, minWidth: 0, maxWidth: '100%', fontWeight: 'semibold' } as const
const hashBase = { whiteSpace: 'nowrap', fontFamily: 'mono', fontSize: 'xs', fontWeight: 'normal', color: 'fg-subtle' } as const
const ratingBase = {
  gridArea: 'rating',
  display: 'flex',
  flexDirection: 'column',
  alignItems: 'flex-end',
  gap: 0.25,
  fontVariantNumeric: 'tabular-nums',
  whiteSpace: 'nowrap',
} as const
const ladderGrid = {
  display: 'grid',
  // Fixed tracks, not auto: each row is its own grid, and only fixed widths line the columns up from row to row.
  // The name track stops at 24rem, so the form sits by the name and the spare width goes before the Elo.
  gridTemplateColumns: '28px 30px minmax(0, 24rem) minmax(0, 1fr) 6rem',
  gridTemplateAreas: '"medal crest name form rating"',
  columnGap: 1.75,
  rowGap: 0.75,
  paddingInline: 0.5,
  phone: {
    gridTemplateColumns: '28px 30px minmax(0, 1fr) auto',
    gridTemplateAreas: '"medal crest name rating" "medal crest form rating"',
    columnGap: 1.25,
    paddingInline: 0,
  },
} as const
const formBase = {
  display: 'inline-grid',
  placeItems: 'center',
  width: '22px',
  height: '22px',
  borderRadius: 'sm',
  fontSize: 'xs',
  fontWeight: 'medium',
  fontVariantNumeric: 'tabular-nums',
} as const

const plateBase = {
  position: 'relative',
  display: 'flex',
  alignItems: 'center',
  gap: 1.75,
  minWidth: 0,
  paddingBlock: 1.75,
  paddingInline: 2,
  borderRadius: 'lg',
  overflow: 'hidden',
} as const
const stripBase = { position: 'absolute', insetBlock: 0, width: '3px' } as const
const hexBase = { display: 'grid', placeItems: 'center', flexShrink: 0, lineHeight: 'none' } as const
const tileBase = {
  display: 'grid',
  placeItems: 'center',
  height: '32px',
  borderRadius: 'md',
  fontSize: 'xs',
  fontWeight: 'medium',
  fontVariantNumeric: 'tabular-nums',
  animation: 'fade 300ms ease-out',
} as const
const styles = {
  section: css.class({ display: 'flex', flexDirection: 'column', gap: 1 }),
  card: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 2,
    padding: 2.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    backgroundColor: 'bg-raised',
    phone: { padding: 1.75, gap: 2 },
  }),
  caption: css.class({ fontSize: 'sm', color: 'fg-muted' }),
  label: css.class({ fontSize: 'xs', fontWeight: 'medium', color: 'fg-subtle' }),
  // Two exclusive sizes: a fighter's name in its corner, and the same name in a list.
  player: css.class({ ...playerBase, fontSize: 'md' }),
  playerLarge: css.class({ ...playerBase, fontSize: 'lg', phone: { fontSize: 'md' } }),
  playerName: css.class({ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  playerHash: css.class({ ...hashBase, flexShrink: 0 }),
  // A version label (`v2`) is shorter than its hash: there the label stays whole and the hash gives way.
  playerNameWhole: css.class({ flexShrink: 0, whiteSpace: 'nowrap' }),
  playerHashShrink: css.class({ ...hashBase, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' }),
  facts: css.class({ color: 'fg-muted', fontSize: 'sm', fontVariantNumeric: 'tabular-nums' }),
  sub: css.class({ color: 'fg-muted', fontSize: 'sm', fontVariantNumeric: 'tabular-nums' }),
  check: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.5,
    paddingBlock: 0.25,
    paddingInline: 1,
    borderRadius: 'sm',
    fontSize: 'sm',
    fontWeight: 'medium',
    backgroundColor: 'bg-muted',
    color: 'fg',
  }),
  checkOk: css.class({ color: 'success', fontWeight: 'medium' }),
  checkOpen: css.class({ color: 'warning', fontWeight: 'medium' }),
  checkOpenBody: css.class({ backgroundColor: 'warning-subtle', color: 'warning-ink' }),
  sectionHeading: css.class({ margin: 0, paddingBlockStart: '12px', fontSize: 'lg', fontWeight: 'semibold', color: 'fg' }),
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
  checks: css.class({ display: 'flex', flexWrap: 'wrap', justifyContent: 'center', gap: 0.75, margin: 0 }),
  ribbon: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1.5,
    margin: 0,
    fontSize: 'xs',
    fontWeight: 'semibold',
    color: 'fg-subtle',
    '&::before, &::after': { content: '""', flex: '1', height: '1px', backgroundColor: 'border' },
  }),
  rows: css.class({ display: 'flex', flexDirection: 'column', gap: 0, margin: 0, padding: 0, listStyle: 'none' }),
  // The lineup of several agents or judges: rows between hairlines, the chosen one open on its picker.
  roster: css.class({ display: 'flex', flexDirection: 'column', margin: 0, padding: 0, listStyle: 'none', borderTop: '1px solid var(--notre-color-border)' }),
  // The judge section's own divider closes the agents' lineup, so its last row draws no second line.
  seat: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    paddingBlock: 0.75,
    borderBottom: '1px solid var(--notre-color-border)',
    '&:last-child': { borderBottom: 'none' },
  }),
  seatNumber: css.class({
    display: 'inline-grid',
    placeItems: 'center',
    flexShrink: 0,
    width: '1.4rem',
    height: '1.4rem',
    borderRadius: 'md',
    backgroundColor: 'bg-muted',
    color: 'fg-subtle',
    fontSize: 'xs',
    fontVariantNumeric: 'tabular-nums',
  }),
  // The picker's chip is capped for the composer's crowded row; a lineup row gives it the whole column.
  seatPicker: css.class({ flex: '1', minWidth: 0, '& [aria-haspopup="dialog"]': { maxWidth: '100%' } }),
  seatVia: css.class({ color: 'fg-subtle', fontSize: 'xs', whiteSpace: 'nowrap' }),
  boardHead: css.class({ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 1 }),
  // Many agents' tabs scroll sideways inside the board instead of running past its edge.
  boardTabs: css.class({ flexBasis: '100%', minWidth: 0, overflowX: 'auto' }),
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
  roundNumber: css.class({ fontFamily: 'sans', fontWeight: 'medium', color: 'fg-subtle' }),
  reason: css.class({ fontSize: 'sm', color: 'fg-muted', lineHeight: 'tight', textAlign: 'center' }),
  chip: css.class({ paddingBlock: 0.25, paddingInline: 1, borderRadius: 'sm', fontSize: 'xs', fontWeight: 'medium', whiteSpace: 'nowrap' }),
  chipSide: css.class({ backgroundColor: 'bg-muted' }),
  settle: css.class({ fontSize: 'sm', color: 'warning-ink', fontWeight: 'medium' }),
  // The folds as a row of links; an open one drops below the rest at full width.
  folds: css.class({
    display: 'flex',
    flexWrap: 'wrap',
    columnGap: 2.5,
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: 'border',
  }),

  chipTie: css.class({ backgroundColor: 'transparent', color: 'fg-muted', borderWidth: '1px', borderStyle: 'dashed', borderColor: 'border-strong' }),
  board: css.class({
    display: 'flex',
    flexDirection: 'column',
    margin: 0,
    padding: 0,
    listStyle: 'none',
    // A list, not a card: rows between hairlines.
    borderBlockWidth: '1px',
    borderBlockStyle: 'solid',
    borderBlockColor: 'border',
  }),
  // One row per version: rank, who, tier and form, Elo. On a phone tier and form drop under the name.
  standing: css.class({
    ...ladderGrid,
    alignItems: 'center',
    paddingBlock: 1.5,
    '& + &': { borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' },
  }),
  standingBody: css.class({ gridArea: 'name', display: 'flex', flexDirection: 'column', gap: 0.25, minWidth: 0 }),
  standingForm: css.class({ gridArea: 'form', display: 'flex', justifyContent: 'flex-start' }),
  ratingValue: css.class({ fontFamily: 'mono', fontSize: 'lg', fontWeight: 'medium' }),
  ratingMargin: css.class({ fontSize: 'xs', fontWeight: 'normal', color: 'fg-subtle' }),
  formNone: css.class({ color: 'fg-subtle', fontSize: 'sm' }),
  rating: css.class({ ...ratingBase, color: 'fg' }),
  ratingYoung: css.class({ ...ratingBase, color: 'fg-muted' }),
  formCard: css.class({ gap: 2 }),
  formSides: css.class({
    display: 'grid',
    gridTemplateColumns: 'repeat(2, minmax(0, 1fr))',
    gap: 2,
    phone: { gridTemplateColumns: 'minmax(0, 1fr)', gap: 1.5 },
  }),
  // A further side: its field, then the button that takes it out.
  moreSide: css.class({ display: 'flex', alignItems: 'flex-end', gap: 0.5, minWidth: 0, '& > label': { flex: '1', minWidth: 0 } }),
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
  tierText: css.class({ fontSize: 'xs', fontWeight: 'medium' }),
  badges: css.class({ display: 'flex', flexWrap: 'wrap', gap: 0.75, justifyContent: 'flex-start' }),
  // A feat is neither selection nor an outcome: plain muted text, never the accent.
  badge: css.class({ color: 'fg-muted', fontSize: 'xs', fontWeight: 'medium', whiteSpace: 'nowrap' }),
  // Block, not flex: a closed details' hidden content box still takes a flex gap, leaving dead space under each title.
  fold: css.class({
    display: 'block',
    minWidth: 0,
    '&[open]': { flexBasis: '100%', order: 1, paddingBlockEnd: '16px' },
    '&[open] > summary': { marginBlockEnd: '8px' },
    '&[open] > summary::before': { transform: 'rotate(90deg)' },
  }),
  foldBody: css.class({ display: 'flex', flexDirection: 'column', gap: 1.5 }),
  foldSummary: css.class({
    display: 'flex',
    alignItems: 'center',
    minHeight: '40px',
    fontSize: 'sm',
    fontWeight: 'medium',
    color: 'fg-muted',
    gap: 0.75,
    cursor: 'pointer',
    touch: { minHeight: '44px' },
    _hover: { color: 'fg' },
    // A flex summary loses its marker: draw one, turned down while the section is open.
    '&::before': { content: '"▸"', transition: 'transform 160ms ease-out' },
  }),
  form: css.class({ display: 'flex', alignItems: 'center', gap: 0.5 }),
  formWin: css.class({ ...formBase, backgroundColor: 'success-subtle', color: 'success' }),
  formLoss: css.class({ ...formBase, backgroundColor: 'danger-subtle', color: 'danger-ink' }),
  formOpen: css.class({ ...formBase, borderWidth: '1px', borderStyle: 'dashed', borderColor: 'border-strong', color: 'fg-subtle' }),
  // The stage: the newest match as a result screen, tinted blue from A's side and red from B's, on the theme's surface.
  stage: css.class({
    position: 'relative',
    display: 'flex',
    flexDirection: 'column',
    gap: 2.5,
    padding: 2.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    overflow: 'hidden',
    phone: { padding: 1.75, gap: 2 },
  }),
  stageBar: css.class({ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 1.5 }),
  eyebrow: css.class({
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontSize: 'xs',
    fontWeight: 'medium',
    color: 'fg-muted',
  }),
  // A badge: 20 px tall, a dot and a word.
  status: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.75,
    flexShrink: 0,
    height: '20px',
    paddingInline: 1,
    borderRadius: 'sm',
    fontSize: 'xs',
    fontWeight: 'medium',
    animation: 'enter 300ms cubic-bezier(0.23, 1, 0.32, 1)',
  }),
  statusDot: css.class({ width: '7px', height: '7px', borderRadius: 'full', flexShrink: 0 }),
  result: css.class({ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 1, textAlign: 'center' }),
  resultWord: css.class({ margin: 0, fontWeight: 'semibold', letterSpacing: 'display', lineHeight: 'none', textWrap: 'balance', overflowWrap: 'anywhere' }),
  resultSub: css.class({ margin: 0, fontSize: 'base', color: 'fg-muted' }),
  versus: css.class({
    display: 'grid',
    gridTemplateColumns: 'minmax(0, 1fr) auto minmax(0, 1fr)',
    alignItems: 'center',
    columnGap: 2,
    phone: { gridTemplateColumns: 'minmax(0, 1fr)', rowGap: 1 },
  }),
  vs: css.class({
    display: 'grid',
    placeItems: 'center',
    justifySelf: 'center',
    width: '40px',
    height: '40px',
    transform: 'rotate(45deg)',
    borderWidth: '2px',
    borderStyle: 'solid',
    borderColor: 'border-strong',
    borderRadius: 'md',
    backgroundColor: 'bg',
    phone: { width: '30px', height: '30px' },
  }),
  vsText: css.class({ transform: 'rotate(-45deg)', fontSize: 'xs', color: 'fg-muted' }),
  // Two exclusive plates: B mirrors A on a wide screen and lines up with it once the plates stack.
  plateA: css.class({ ...plateBase }),
  plateB: css.class({ ...plateBase, flexDirection: 'row-reverse', textAlign: 'end', phone: { flexDirection: 'row', textAlign: 'start' } }),
  stripA: css.class({ ...stripBase, insetInlineStart: 0 }),
  stripB: css.class({ ...stripBase, insetInlineEnd: 0, phone: { insetInlineEnd: 'auto', insetInlineStart: 0 } }),
  plateWho: css.class({ display: 'flex', flexDirection: 'column', gap: 0.25, flex: '1 1 auto', minWidth: 0 }),
  plateName: css.class({ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 'base', fontWeight: 'semibold', color: 'fg' }),
  plateFacts: css.class({
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontSize: 'xs',
    color: 'fg-muted',
    fontVariantNumeric: 'tabular-nums',
  }),
  plateScore: css.class({
    flexShrink: 0,
    fontWeight: 'semibold',
    letterSpacing: 'display',
    lineHeight: 'none',
    fontVariantNumeric: 'tabular-nums',
  }),
  hex: css.class({ ...hexBase, fontWeight: 'semibold', width: '46px', height: '52px', fontSize: 'base' }),
  hexSmall: css.class({ ...hexBase, fontWeight: 'semibold', width: '30px', height: '34px', fontSize: '3xs' }),
  stageLabel: css.class({
    display: 'flex',
    justifyContent: 'space-between',
    flexWrap: 'wrap',
    columnGap: 1.5,
    rowGap: 0.25,
    marginBlockEnd: '8px',
    fontSize: '3xs',
    fontWeight: 'medium',
    color: 'fg-muted',
    fontVariantNumeric: 'tabular-nums',
  }),
  // As many tiles a row as fit at 40 px or more; a short match's tiles stretch across the stage.
  tiles: css.class({ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(40px, 1fr))', gap: 0.75 }),
  tilePick: css.class({ ...tileBase }),
  tileTie: css.class({ ...tileBase, color: 'fg-muted' }),
  tileNone: css.class({ ...tileBase, backgroundColor: 'bg-muted', color: 'fg-subtle' }),
  // The live board: a run still to play is an empty slot, the one in play pulses, a graded one lands in its side's colour.
  liveTiles: css.class({ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(28px, 1fr))', gap: 0.5 }),
  liveTileWait: css.class({ ...tileBase, height: '24px', animation: 'none', borderWidth: '1px', borderStyle: 'dashed', borderColor: 'border-strong' }),
  liveTileOn: css.class({ ...tileBase, height: '24px', animation: 'pulse 1.2s ease-in-out infinite', borderWidth: '2px', borderStyle: 'solid' }),
  liveTileDone: css.class({ ...tileBase, height: '24px', fontSize: '3xs', animation: 'enter 300ms cubic-bezier(0.23, 1, 0.32, 1)' }),
  liveLanes: css.class({ display: 'grid', gridTemplateColumns: 'auto minmax(0, 1fr)', alignItems: 'center', columnGap: 1.25, rowGap: 0.75 }),
  liveLane: css.class({ fontSize: 'xs', fontWeight: 'semibold', fontVariantNumeric: 'tabular-nums' }),
  // The tug of war: A pulls from the start, B from the end, the judged pairs deciding where the rope sits.
  rope: css.class({ position: 'relative', display: 'flex', height: '14px', borderRadius: 'full', overflow: 'hidden', backgroundColor: 'bg-muted' }),
  ropeSide: css.class({ height: '100%', transition: 'width 600ms cubic-bezier(0.23, 1, 0.32, 1)' }),
  // A contest's rows, on the live board and in its ranking: crest, name and number on a line, the lane or bar beneath.
  contestRows: css.class({ display: 'flex', flexDirection: 'column', gap: 1.75, margin: 0, padding: 0, listStyle: 'none' }),
  contestRow: css.class({
    display: 'grid',
    gridTemplateColumns: '30px minmax(0, 1fr) auto',
    gridTemplateAreas: '"crest who score" "crest bar bar"',
    alignItems: 'center',
    columnGap: 1.5,
    rowGap: 0.75,
  }),
  contestWho: css.class({ gridArea: 'who', display: 'flex', flexDirection: 'column', gap: 0.25, minWidth: 0 }),
  contestFacts: css.class({ fontSize: 'xs', color: 'fg-muted', lineHeight: 'normal' }),
  contestScore: css.class({ gridArea: 'score', fontSize: 'xl', fontWeight: 'semibold', lineHeight: 'none', fontVariantNumeric: 'tabular-nums' }),
  contestBar: css.class({ gridArea: 'bar', minWidth: 0 }),
  contestTrack: css.class({ display: 'block', height: '6px', borderRadius: 'full', overflow: 'hidden', backgroundColor: 'bg-muted' }),
  duels: css.class({ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(min(100%, 15rem), 1fr))', gap: 0.5 }),
  duel: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 0.25,
    minWidth: 0,
    minHeight: '44px',
    paddingBlock: 0.75,
    paddingInline: 1,
    borderWidth: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg',
    font: 'inherit',
    textAlign: 'start',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover' },
    '&[aria-current="true"]': { backgroundColor: 'bg-active', $raw: { boxShadow: 'inset 2px 0 0 var(--notre-color-accent)' } },
  }),
  liveBell: css.class({
    margin: 0,
    textAlign: 'center',
    fontWeight: 'semibold',
    letterSpacing: 'display',
    lineHeight: 'none',
    animation: 'enter 400ms cubic-bezier(0.23, 1, 0.32, 1)',
  }),
  liveFoot: css.class({ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 1.5, flexWrap: 'wrap' }),
  lock: css.class({
    display: 'flex',
    alignItems: 'flex-end',
    gap: 2,
    paddingBlockStart: '16px',
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: 'border',
    phone: { flexDirection: 'column', alignItems: 'stretch' },
  }),
  lockBody: css.class({ flex: '1 1 auto', minWidth: 0 }),
  segments: css.class({ display: 'grid', gap: 0.5 }),
  segment: css.class({ height: '10px', borderRadius: 'sm', backgroundColor: 'border', animation: 'fade 300ms ease-out' }),
  medal: css.class({
    gridArea: 'medal',
    display: 'grid',
    placeItems: 'center',
    width: '28px',
    height: '28px',
    borderRadius: 'full',
    fontSize: 'xs',
    fontWeight: 'semibold',
    fontVariantNumeric: 'tabular-nums',
  }),
  crest: css.class({ gridArea: 'crest', display: 'flex' }),
  pips: css.class({ display: 'inline-flex', alignItems: 'center', gap: 0.5, marginInlineStart: '6px' }),
  pip: css.class({ width: '14px', height: '4px', borderRadius: 'sm', backgroundColor: 'border' }),
  // A list, not cards: rows between hairlines.
  history: css.class({
    display: 'flex',
    flexDirection: 'column',
    margin: 0,
    padding: 0,
    listStyle: 'none',
    borderBlockWidth: '1px',
    borderBlockStyle: 'solid',
    borderBlockColor: 'border',
    '& > li + li': { borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' },
  }),
  matchCard: css.class({
    position: 'relative',
    display: 'grid',
    gridTemplateColumns: '7rem minmax(0, 1fr) auto',
    alignItems: 'center',
    columnGap: 1.75,
    rowGap: 0.5,
    width: '100%',
    paddingBlock: 1.25,
    paddingInline: 1.5,
    borderWidth: 0,
    backgroundColor: 'transparent',
    color: 'fg',
    font: 'inherit',
    textAlign: 'start',
    cursor: 'pointer',
    minHeight: '44px',
    _hover: { backgroundColor: 'bg-hover' },
    // DESIGN: a selected row is a wash and an accent edge.
    '&[aria-current="true"]': { backgroundColor: 'bg-active', $raw: { boxShadow: 'inset 2px 0 0 var(--notre-color-accent)' } },
    phone: { gridTemplateColumns: 'minmax(0, 1fr) auto' },
  }),
  matchTag: css.class({ display: 'inline-flex', alignItems: 'center', gap: 0.75, fontSize: 'sm', fontWeight: 'medium', phone: { gridColumn: '1 / -1' } }),
  matchWho: css.class({ display: 'flex', flexDirection: 'column', gap: 0.25, minWidth: 0 }),
  matchDelta: css.class({ fontFamily: 'mono', fontSize: 'md', fontWeight: 'medium', fontVariantNumeric: 'tabular-nums', whiteSpace: 'nowrap' }),
}

const ArenaModel = Schema.Struct({
  matches: Rows,
  match: Schema.NullOr(Match),
  standings: Standings,
  loaded: Schema.Boolean,
  error: Schema.String,
  form: MatchForm,
  /** The agent the leaderboard is cut to, or empty for every agent pooled. */
  boardAgent: Schema.String,
  /** Where turns can run, read when the form first opens. */
  routes: Schema.NullOr(EvalRoutes),
  /** The estimate of the form as it stands; any edit clears it, and with it the acceptance. */
  estimate: Schema.NullOr(MatchEstimate),
  accepted: Schema.Boolean,
  /** The match in play, or the last one played since the server started. */
  live: Schema.NullOr(LiveMatch),
  /** The match the board shows: one seen in play on this page, until dismissed. A match over before the page opened is not news. */
  liveShown: Schema.String,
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

/**
 * A player as its readable name. The `@hash8` shows in small print only when no version number tells it apart; it is
 * always in the title. A skill name gives way first, so the hash always shows; a bare version keeps its label.
 */
const playerView = ArenaDef.fragment((h, model: ArenaModel, player: string, input: { readonly short?: boolean; readonly large?: boolean } = {}) => {
  const size = input.large === true ? styles.playerLarge : styles.player
  if (player === 'none') return h.span.class(size).children(h.span.class(styles.playerName).children('no skill'))
  const at_ = player.lastIndexOf('@')
  const label = labelOf(model, player, input.short === true)
  const versioned = model.standings.some(row => row.player === player && row.version !== undefined)
  return h.span
    .class(size)
    .attr('data-tip', player)
    .children(
      label === '' ? [] : h.span.class(input.short === true ? styles.playerNameWhole : styles.playerName).children(label),
      at_ < 0 || versioned ? [] : h.span.class(input.short === true ? styles.playerHashShrink : styles.playerHash).children(player.slice(at_)),
    )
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

const eloSigned = (change: number) => `${change >= 0 ? '+' : '−'}${Math.abs(Math.round(change))}`

/** Facts worth a badge, each one checkable on the card: nothing earned by a rating alone. */
const badgesOf = (row: StandingValue | undefined, match: MatchValue | null, id: 'a' | 'b' | null) => [
  ...(streakOf(row) >= 2 ? [{ id: 'streak', text: `${streakOf(row)} wins in a row`, title: `Won its last ${streakOf(row)} matches, each one settled` }] : []),
  ...(match !== null && id !== null && match.pairs.length >= 2 && match.pairs.every(pair => pair.winner === id)
    ? [{ id: 'flawless', text: 'Flawless', title: 'Won every judged pair of this match' }]
    : []),
  ...(row !== undefined && row.losses === 0 && row.wins >= 2
    ? [{ id: 'unbeaten', text: `Unbeaten ${row.wins}–0`, title: `Won ${row.wins} judged pairs across its matches and lost none` }]
    : []),
]

/** A version's tier as one word in its colour, under its rating; how far to the next tier is in the title. */
const rankView = ArenaDef.fragment((h, _model: ArenaModel, row: StandingValue | undefined) => {
  const tier = tierOf(row)
  return h.span.attr('data-arena-rank', tier.name).attr('data-tip', tier.next).class(styles.tierText).style({ color: tier.ink }).children(tier.name)
})

const badgeRow = ArenaDef.fragment((h, _model: ArenaModel, badges: ReturnType<typeof badgesOf>) =>
  badges.length === 0
    ? []
    : h.span
        .class(styles.badges)
        .children(
          ...badges.map(badge =>
            h.span.key(badge.id).attr('data-arena-badge', badge.id).attr('data-tip', badge.title).class(styles.badge).children(badge.text),
          ),
        ),
)

/** Two versions of one skill: the name once, then their version numbers (or hashes) tell the sides apart. */
const sharedSkill = (match: MatchValue) => (match.a.skill !== null && match.a.skill === match.b.skill ? match.a.skill : null)
const shortName = (model: ArenaModel, match: MatchValue, side: SideValue) => {
  const label = labelOf(model, side.player, sharedSkill(match) !== null)
  return label !== '' ? label : side.player.slice(side.player.lastIndexOf('@'))
}

/** The two tests behind the verdict, each settled or not: the score difference, then the blind judge. */
const checksOf = (match: MatchValue) => [
  match.verdict === 'unclear' ? { id: 'score', settled: false, text: 'Score: within chance' } : { id: 'score', settled: true, text: 'Score: significant' },
  match.winRate === null
    ? { id: 'judge', settled: true, text: 'Judge: not run' }
    : Stats.judgeOpen(match)
      ? { id: 'judge', settled: false, text: 'Judge: not settled yet (crosses 50 %)' }
      : { id: 'judge', settled: true, text: 'Judge: agrees' },
]

/** Both checks hold: the only state that earns the winner the belt. */
const beltOf = (match: MatchValue) => (match.verdict !== 'unclear' && !Stats.judgeOpen(match) && !match.dry ? match.verdict : null)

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

  return { repeats, pairs: tasks * repeats * (match.contest?.duels.length ?? 1), short: wanted > maxRepeats }
}

/** The form set to play a stored match again: the same sides, routes and judge, and the repeats `rematchOf` asks for. */
const rematchForm = (form: ArenaModel['form'], match: MatchValue, repeats: number): ArenaModel['form'] => {
  const agentRoute = (route: { readonly model: string | null; readonly account?: string | undefined }): MatchRoute | null =>
    route.account !== undefined
      ? { via: 'subscription', account: route.account, model: route.model ?? '' }
      : route.model === null
        ? null
        : { via: 'api', account: '', model: route.model }
  const judgeRoute = (seat: { readonly model: string; readonly account?: string | undefined }): MatchRoute =>
    seat.account !== undefined ? { via: 'subscription', account: seat.account, model: seat.model } : { via: 'api', account: '', model: seat.model }
  const several = (match.agents ?? []).map(agentRoute).filter(route => route !== null)
  const one = agentRoute(match)
  const agents = several.length > 0 ? several : one === null ? form.agents : [one]
  // An older match keeps one judge, stored as `model on account`; a newer one lists its seats.
  const judgeModel = (match.judgeModel ?? '').replace(match.judgeAccount === undefined ? /$^/u : ` on ${match.judgeAccount}`, '')
  const judges: ReadonlyArray<MatchRoute> =
    match.judges !== undefined && match.judges.length > 0
      ? match.judges.map(judgeRoute)
      : match.judgeModel === null
        ? form.judges
        : [judgeRoute(match.judgeAccount === undefined ? { model: judgeModel } : { model: judgeModel, account: match.judgeAccount })]

  return {
    ...form,
    open: true,
    a: match.a.source ?? '',
    b: match.b.player === 'none' ? 'none' : (match.b.source ?? ''),
    // A duel of a contest replays the contest: the open duel's sides first, then everyone else.
    more: (match.contest?.ranking ?? [])
      .filter(each => each.player !== match.a.player && each.player !== match.b.player)
      .map(each => (each.player === 'none' ? 'none' : (each.source ?? ''))),
    repeats,
    agents,
    judged: match.judgeModel !== null,
    judges,
  }
}

/** The judge picked differently once the order was swapped: it preferred a position, not a side, and the pair counts as a tie. */
const splitDecision = (pair: MatchValue['pairs'][number]) => pair.firstOrder !== null && pair.secondOrder !== null && pair.firstOrder !== pair.secondOrder

/** The side ahead on score; `null` when the two score the same. */
const leaderOf = (match: MatchValue): 'a' | 'b' | null => {
  if (match.verdict !== 'unclear') return match.verdict
  if (match.scoreDelta === 0) return null
  return match.scoreDelta > 0 ? 'a' : 'b'
}

/**
 * Each side keeps one colour wherever it is drawn, from the theme's identity slots: A the first (azure in the default
 * theme), B the fifth (magenta). A theme that repaints them repaints the arena; the slots reach 4.5:1 as text on the
 * page in either scheme, and the page's own background reads on them as a fill.
 */
const team = { a: 'var(--notre-color-agent-1)', b: 'var(--notre-color-agent-5)' } as const
/** Text on a team's fill: the page's background, light on a dark slot and dark on a light one. */
const onTeam = 'var(--notre-color-bg)'
/** What still has to be won, in the page's attention colour: the open status and the settle bar. */
const pending = 'var(--notre-color-warning)'
const tint = (colour: string, share: number) => `color-mix(in srgb, ${colour} ${share}%, transparent)`
const hexClip = 'polygon(50% 0, 100% 25%, 100% 75%, 50% 100%, 0 75%, 0 25%)'

/** A player's crest: its version number, the initials of its skill, or ∅ for no skill. */
const crestOf = (model: ArenaModel, player: string) => {
  if (player === 'none') return '∅'
  const version = labelOf(model, player, true)
  if (version !== '') return version
  return baseOf(player)
    .split(/[-_\s]+/u)
    .filter(part => part !== '')
    .slice(0, 2)
    .map(part => part.slice(0, 1).toUpperCase())
    .join('')
}

/** A hexagon in a colour: a side's crest on the stage, a tier's on the ladder. */
const hexagon = ArenaDef.fragment((h, _model: ArenaModel, input: { readonly text: string; readonly colour: string; readonly small?: boolean }) =>
  h.span
    .attr('aria-hidden', 'true')
    .class(input.small === true ? styles.hexSmall : styles.hex)
    .style({
      clipPath: hexClip,
      color: onTeam,
      backgroundColor: input.colour,
    })
    .children(input.text),
)

/** One side's plate on the stage: its crest, its name, its tier and Elo, and its score; B mirrors A across the VS. */
const plate = ArenaDef.fragment((h, model: ArenaModel, input: { readonly id: 'a' | 'b'; readonly match: MatchValue }) => {
  const { id, match } = input
  const side = match[id]
  const row = model.standings.find(each => each.player === side.player)
  // Two versions of one skill: the crest carries the number, the plate the full name.
  const name = sharedSkill(match) !== null && labelOf(model, side.player, true) !== '' ? labelOf(model, side.player) : shortName(model, match, side)
  return h.div
    .attr('data-arena-side', id.toUpperCase())
    .attr('data-ahead', match.verdict === id ? 'true' : 'false')
    .attr('data-tip', side.source ?? side.player)
    .class(id === 'a' ? styles.plateA : styles.plateB)
    .children(
      h.span.class(id === 'a' ? styles.stripA : styles.stripB).style({ backgroundColor: team[id] }),
      hexagon(h, model, { text: crestOf(model, side.player), colour: team[id] }),
      h.span
        .class(styles.plateWho)
        .children(
          h.span.class(styles.plateName).children(name),
          row === undefined ? [] : h.span.class(styles.plateFacts).children(`${tierOf(row).name} · ${row.rating.toFixed(0)} Elo`),
        ),
      h.span
        .class(styles.plateScore)
        .attr('data-tip', 'Score, 0 to 1: the mean grade of its runs')
        // The token scale stops at 22 px; a side's score is the stage's display number, sized to the viewport.
        .style({
          fontSize: 'clamp(34px, 8vw, 48px)',
          color: leaderOf(match) === id ? 'var(--notre-color-fg)' : 'var(--notre-color-fg-muted)',
        })
        .children(side.score.toFixed(2)),
    )
})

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
  (
    h,
    _model: ArenaModel,
    input: { readonly id: 'a' | 'b'; readonly ink: string; readonly share: number; readonly strength: string; readonly even?: boolean },
  ) =>
    h.div
      .class(input.id === 'a' ? styles.half : `${styles.half} ${styles.halfB}`)
      .attr('aria-hidden', 'true')
      .children(
        h.span.class(styles.halfFill).style({
          width: at(input.share, 0, 1),
          backgroundColor: input.even === true ? 'var(--notre-color-fg-subtle)' : input.ink,
          opacity: input.strength,
        }),
      ),
)

/** One side of a mirrored row: A's value then its bar, B's bar then its value, so both bars meet at the middle. */
const sideCells = ArenaDef.fragment(
  (
    h,
    model: ArenaModel,
    input: {
      readonly id: 'a' | 'b'
      readonly match: MatchValue
      readonly text: string
      readonly share: number
      readonly better: 'a' | 'b' | null
      readonly even?: boolean
    },
  ) => {
    const value = h.span
      .class(
        `${input.id === 'a' ? styles.tapeValue : `${styles.tapeValue} ${styles.tapeValueB}`} ${input.better === null ? '' : input.better === input.id ? styles.better : styles.worse}`,
      )
      .children(input.text)
    // An even row draws both bars in one neutral ink: neither side's colour should read as a win or a loss.
    const fill = half(h, model, {
      id: input.id,
      ink: team[input.id],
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
                ...sideCells(h, model, { id: 'a', match, text: metric.a, share: metric.bars[0], better: metric.better, even: metric.even === true }),
                h.span
                  .class(styles.middleLabel)
                  .attr('data-tip', metric.even === true ? 'Within 10 % of each other: too close to call a win' : undefined)
                  .children(metric.even === true ? `${metric.label.split(',')[0]} · even` : metric.label),
                ...sideCells(h, model, { id: 'b', match, text: metric.b, share: metric.bars[1], better: metric.better, even: metric.even === true }),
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

const winnerText = (winner: 'a' | 'b' | 'tie' | null, council = false) =>
  winner === null ? 'not judged' : `${council ? 'Council' : 'Judge'}: ${winner === 'tie' ? 'tie' : winner.toUpperCase()}`
const winnerChip = (winner: 'a' | 'b' | 'tie' | null) => (winner === 'a' || winner === 'b' ? styles.chipSide : styles.chipTie)

/** A round's tile: filled in the colour of the side the judge picked, striped for a tie, blank when not judged. */
const tileOf = { tie: styles.tileTie, none: styles.tileNone } as const
const tieStripes = 'repeating-linear-gradient(135deg, var(--notre-color-bg-muted) 0 6px, var(--notre-color-bg-hover) 6px 12px)'

/** A match in a version's form: the letter a ladder prints and its colour. */
const formLetter = { win: 'W', loss: 'L', open: '–' } as const
const formOf = { win: styles.formWin, loss: styles.formLoss, open: styles.formOpen } as const

/** The judge's pick for every round as a row of tiles, with the tally over them. */
/** How a council voted on a pair, judge by judge, as the `Every round` fold and the tile tips read it. */
const votesText = (pair: MatchValue['pairs'][number]) =>
  (pair.votes ?? []).map(vote => `${vote.judge}: ${vote.pick === null ? 'no vote' : vote.pick === 'tie' ? 'tie' : vote.pick.toUpperCase()}`).join(' · ')

/** Whether a council judged the match: several judges, each pair by majority. */
const councilOf = (match: MatchValue) => (match.judges ?? []).length > 1

/**
 * One row per agent when several played: its own two scores as the rounds show them, and its own verdict, so a skill that
 * helps one provider and not another shows it instead of pooling it away.
 */
const agentRows = ArenaDef.fragment((h, model: ArenaModel, match: MatchValue) => {
  const agents = match.agents ?? []
  if (agents.length < 2) return []
  const verdictText = (agent: (typeof agents)[number]) =>
    agent.verdict === 'unclear' ? 'Too close to call' : `${shortName(model, match, match[agent.verdict])} ahead`
  return h.div
    .attr('data-arena-agents', '')
    .class(styles.section)
    .children(
      h.ol.class(styles.rows).children(
        ...agents.map(agent =>
          h.li
            .key(agent.label)
            .attr('data-arena-agent', agent.label)
            .attr('data-verdict', agent.verdict)
            .class(styles.round)
            .children(
              h.span.class(styles.roundName).children(agent.label),
              h.div.class(styles.mirror).children(
                ...sideCells(h, model, {
                  id: 'a',
                  match,
                  text: agent.a.score.toFixed(2),
                  share: agent.a.score,
                  better: agent.a.score === agent.b.score ? null : agent.a.score > agent.b.score ? 'a' : 'b',
                }),
                h.span.class(styles.middleLabel).children(
                  h.span
                    .class(`${styles.chip} ${agent.verdict === 'unclear' ? styles.chipTie : styles.chipSide}`)
                    .style(agent.verdict === 'unclear' ? {} : { color: team[agent.verdict] })
                    .attr(
                      'data-tip',
                      `${signed(agent.scoreDelta)} points${agent.winRate === null ? '' : ` · A wins ${percent(agent.winRate)} of judged pairs`}`,
                    )
                    .children(verdictText(agent)),
                ),
                ...sideCells(h, model, {
                  id: 'b',
                  match,
                  text: agent.b.score.toFixed(2),
                  share: agent.b.score,
                  better: agent.a.score === agent.b.score ? null : agent.a.score > agent.b.score ? 'a' : 'b',
                }),
              ),
            ),
        ),
      ),
    )
})

const roundTiles = ArenaDef.fragment((h, model: ArenaModel, match: MatchValue) => {
  const tally = (winner: 'a' | 'b' | 'tie') => pairsWon(match, winner)
  const name = (id: 'a' | 'b') => shortName(model, match, match[id])
  const splits = match.pairs.filter(splitDecision).length
  return h.div.children(
    h.div
      .class(styles.stageLabel)
      .children(
        h.span.children(councilOf(match) ? `Rounds · council’s pick of ${(match.judges ?? []).length}` : 'Rounds · judge’s pick'),
        h.span
          .attr('data-arena-tally', '')
          .children(
            `${name('a')} ${tally('a')} · ${name('b')} ${tally('b')} · ${TextKit.plural({ count: tally('tie'), one: 'tie' })}${splits === 0 ? '' : `, ${splits} when the order was swapped`}`,
          ),
      ),
    h.div
      .attr('data-arena-dots', '')
      .attr('role', 'img')
      .attr('aria-label', `Judge picked A ${tally('a')}, B ${tally('b')}, tie ${tally('tie')}`)
      .class(styles.tiles)
      .children(
        ...match.pairs.map((pair, index) =>
          h.span
            .key(`${pair.task}#${pair.attempt}`)
            .attr('data-dot', pair.winner ?? 'none')
            .attr(
              'data-tip',
              [
                `R${index + 1} ${pair.task} #${pair.attempt}${pair.agent === undefined ? '' : ` on ${pair.agent}`}: ${splitDecision(pair) ? 'draw, judge flipped' : winnerText(pair.winner)}`,
                votesText(pair),
              ]
                .filter(part => part !== '')
                .join(' · '),
            )
            .class(pair.winner === 'a' || pair.winner === 'b' ? styles.tilePick : tileOf[pair.winner ?? 'none'])
            .style(
              pair.winner === 'a' || pair.winner === 'b'
                ? { backgroundColor: team[pair.winner], color: onTeam }
                : pair.winner === 'tie'
                  ? { background: tieStripes }
                  : {},
            )
            .children(`R${index + 1}`),
        ),
      ),
  )
})

/** Every round, pair by pair: the two scores as bars, the judge's pick and its reason. */
const roundsList = ArenaDef.fragment((h, model: ArenaModel, match: MatchValue) =>
  h.div.class(styles.section).children(
    h.ol
      .attr('data-arena-pairs', '')
      .class(styles.rows)
      .children(
        ...match.pairs.map((pair, index) =>
          h.li
            .key(`${pair.task}#${pair.attempt}`)
            .attr('data-arena-pair', `${pair.task}#${pair.attempt}`)
            .attr('data-winner', pair.winner ?? 'none')
            .attr('data-split', splitDecision(pair) ? 'true' : 'false')
            .class(styles.round)
            .children(
              h.span
                .class(styles.roundName)
                .children(
                  h.span.class(styles.roundNumber).children(`R${index + 1}`),
                  ` ${pair.task} #${pair.attempt}`,
                  pair.agent === undefined ? [] : h.span.class(styles.roundNumber).children(` · ${pair.agent}`),
                ),
              h.div.class(styles.mirror).children(
                ...sideCells(h, model, {
                  id: 'a',
                  match,
                  text: pair.aScore.toFixed(2),
                  share: pair.aScore,
                  better: pair.aScore === pair.bScore ? null : pair.aScore > pair.bScore ? 'a' : 'b',
                }),
                h.span.class(styles.middleLabel).children(
                  h.span
                    .class(`${styles.chip} ${winnerChip(pair.winner)}`)
                    .style(pair.winner === 'a' || pair.winner === 'b' ? { color: team[pair.winner] } : {})
                    .attr('data-arena-votes', (pair.votes ?? []).length === 0 ? undefined : `${pair.task}#${pair.attempt}`)
                    .attr(
                      'data-tip',
                      (pair.votes ?? []).length > 0
                        ? votesText(pair)
                        : splitDecision(pair)
                          ? 'The judge picked a different side once the order was swapped: a tie'
                          : undefined,
                    )
                    .children(splitDecision(pair) ? 'Draw: judge flipped' : winnerText(pair.winner, (pair.votes ?? []).length > 0)),
                ),
                ...sideCells(h, model, {
                  id: 'b',
                  match,
                  text: pair.bScore.toFixed(2),
                  share: pair.bScore,
                  better: pair.aScore === pair.bScore ? null : pair.aScore > pair.bScore ? 'a' : 'b',
                }),
              ),
              pair.reason === '' ? [] : h.span.class(styles.reason).children(pair.reason),
            ),
        ),
      ),
  ),
)

/** The match's state for the chip on the stage: a settled win, a lead still open, a result within chance, or a dry run. */
const bannerOf = (match: MatchValue) => {
  if (match.dry) return { id: 'practice', word: 'Dry run', why: 'no turns were spent', dot: 'var(--notre-color-fg-subtle)', ink: 'var(--notre-color-fg-muted)' }
  if (beltOf(match) !== null)
    return {
      id: 'victory',
      word: 'Settled',
      why: match.winRate === null ? 'the score difference clears chance' : 'the score and the judge agree',
      dot: 'var(--notre-color-success)',
      ink: 'var(--notre-color-success-ink)',
    }
  if (match.verdict !== 'unclear')
    return { id: 'leading', word: 'In progress', why: 'the judge has not settled it yet', dot: pending, ink: 'var(--notre-color-warning-ink)' }
  return { id: 'no-contest', word: 'Too close', why: 'within chance', dot: 'var(--notre-color-fg-subtle)', ink: 'var(--notre-color-fg-muted)' }
}

/**
 * How near the result is to settled: the pairs judged so far against those plus the ones the settle line asks for.
 * Full once both checks hold; `null` when no number of pairs would settle it, so no bar promises an end.
 */
const confidenceOf = (match: MatchValue) => {
  const unit = match.verdict === 'unclear' ? { one: 'round' } : { one: 'judged pair' }
  const done = Math.max(1, match.pairs.length || match.a.runs)
  if (beltOf(match) !== null) return { share: 1, settled: true, done, total: done, text: TextKit.plural({ count: done, ...unit }), more: 0 }
  const more = roundsToSettle(match)
  if (more === null || more > 99 || match.dry) return null
  return { share: done / (done + more), settled: false, done, total: done + more, text: `${done} / ${TextKit.plural({ count: done + more, ...unit })}`, more }
}

/** Most segments the settle bar draws; past it each segment stands for several pairs. */
const maxSegments = 20

/** The settle bar as segments to fill, amber while open and green once settled, with the rematch that would fill it. */
const lockBar = ArenaDef.fragment((h, _model: ArenaModel, match: MatchValue) => {
  const confidence = confidenceOf(match)
  if (confidence === null) return []
  const rematch = rematchOf(match)
  const segments = Math.min(maxSegments, confidence.total)
  const lit = Math.round(confidence.share * segments)
  const ink = confidence.settled ? 'var(--notre-color-success)' : pending
  return h.div
    .attr('data-arena-meters', '')
    .class(styles.lock)
    .children(
      h.div
        .attr('data-arena-confidence', confidence.settled ? 'settled' : 'open')
        .class(styles.lockBody)
        .children(
          h.div
            .class(styles.stageLabel)
            .children(
              h.span.children(confidence.settled ? 'Win locked' : 'Lock the win'),
              h.span
                .attr('data-tip', confidence.settled ? undefined : `About ${confidence.more} more to settle, if the effect holds`)
                .children(confidence.text),
            ),
          h.div
            .class(styles.segments)
            .attr('role', 'progressbar')
            .attr('aria-label', `Confidence: ${confidence.text}`)
            .attr('aria-valuemin', '0')
            .attr('aria-valuemax', '100')
            .attr('aria-valuenow', String(Math.round(confidence.share * 100)))
            .style({ gridTemplateColumns: `repeat(${segments}, minmax(0, 1fr))` })
            .children(
              ...Array.from({ length: segments }, (_, index) =>
                h.span
                  .key(String(index))
                  .class(styles.segment)
                  .style(index < lit ? { backgroundColor: ink } : {}),
              ),
            ),
        ),
      rematch === null || confidence.settled
        ? []
        : h.button
            .attr('type', 'button')
            .attr('data-arena-rematch', String(rematch.repeats))
            .attr(
              'data-tip',
              rematch.short
                ? `A new match of the same sides, agent and judge at ${maxRepeats} repeats a task, the most the form plays: fewer pairs than the settle line asks for. Its pairs do not add to this match.`
                : 'A new match of the same sides, agent and judge, sized to settle. Its pairs do not add to this match.',
            )
            // The stage's one next step, so the accent fill.
            .class(buttonClasses.accentSm)
            .on('click', ArenaMessage.AskedRematch())
            .children(`Rematch · ${TextKit.plural({ count: rematch.pairs, one: 'pair' })}`),
    )
})

/** The result as the stage shouts it: who wins or leads, in their colour, and by how much underneath. */
const resultOf = (model: ArenaModel, match: MatchValue) => {
  const gap = Math.abs(match.scoreDelta).toFixed(2)
  if (match.dry) return { headline: 'No contest', sub: 'Nothing was played, so it decides nothing', ink: 'var(--notre-color-fg-muted)' }
  if (match.verdict === 'unclear') return { headline: 'Too close to call', sub: `${gap} points apart · within chance`, ink: 'var(--notre-color-fg-muted)' }
  const winner = shortName(model, match, match[match.verdict])
  return {
    headline: `${winner} ${beltOf(match) !== null ? 'wins' : 'leads'}`,
    sub: `Ahead by ${gap} points · ${bannerOf(match).why}`,
    ink: team[match.verdict],
  }
}

/** The stage's eyebrow: a ranked match or a dry run's practice, and the skill it is about. */
const eyebrowOf = (match: MatchValue) => `${match.dry ? 'Practice' : 'Ranked match'} · ${match.a.skill ?? match.b.skill ?? 'no skill'}`

/** The live feed of matches as arena messages: the board follows whatever plays, from this page or a shell. */
const followLive = Stream.unwrap(KernelClient.use(client => Effect.succeed(client.stream(skillbenchLive, {})))).pipe(
  Stream.map(live => ArenaMessage.LiveSeen({ live })),
  // A view: a server without the feed shows no board.
  Stream.catch(() => Stream.empty),
)

type LiveValue = typeof LiveMatch.Type

/** The sides' letters, in plan order. */
const letters = ['A', 'B', 'C', 'D', 'E', 'F'] as const
const letterOf = (index: number) => letters[index] ?? String(index + 1)
/** A colour per player of the live board: the two sides' own, then four more of the theme's identity slots. */
const playerColours = [team.a, team.b, ...[3, 2, 4, 6].map(slot => `var(--notre-color-agent-${slot})`)]
const colourOf = (index: number) => playerColours[index] ?? team.a

/** A player's name among the others: the skill, or no skill; its version or hash too when another player is the same skill. */
const nameAmong = (model: ArenaModel, player: string, players: ReadonlyArray<string>) => {
  if (player === 'none') return 'no skill'
  if (players.filter(other => baseOf(other) === baseOf(player)).length < 2) return baseOf(player)
  const label = labelOf(model, player)
  return label === baseOf(player) ? player : label
}
const liveName = (model: ArenaModel, live: LiveValue, index: number) => nameAmong(model, live.players[index] ?? '', live.players)

/** A player's judged points so far: a pair won is one, a tie half. */
const livePoints = (live: LiveValue, index: number) =>
  live.pairs.done.reduce((total, pair) => {
    const as = pair.a === index ? 'a' : pair.b === index ? 'b' : null
    return as === null ? total : total + (pair.winner === as ? 1 : pair.winner === 'tie' ? 0.5 : 0)
  }, 0)

/** A player's graded runs and their mean score, and whether that mean leads every other player's. */
const liveScoreOf = (live: LiveValue, index: number) => {
  const mean = (player: number) => {
    const runs = live.runs.done.filter(run => run.player === player)
    return runs.length === 0 ? null : runs.reduce((total, run) => total + run.score, 0) / runs.length
  }
  const own = mean(index)
  const done = live.runs.done.filter(run => run.player === index)
  return { mean: own, ahead: own !== null && live.players.every((_, other) => other === index || own > (mean(other) ?? -1)), done }
}

/** One player's lane: a slot per run it plays, each graded run in its colour with its score, those in play pulsing. */
const liveTiles = ArenaDef.fragment((h, model: ArenaModel, input: { readonly live: LiveValue; readonly index: number }) => {
  const { live, index } = input
  const colour = colourOf(index)
  const { done } = liveScoreOf(live, index)
  const running = live.runs.running.filter(run => run.player === index)
  const slots = Math.max(Math.ceil(live.runs.total / live.players.length), done.length + running.length)
  const waiting = slots - done.length - running.length
  return h.div
    .attr('data-arena-live-lane', letterOf(index))
    .attr('role', 'img')
    .attr('aria-label', `${liveName(model, live, index)}: ${done.length} of ${slots} runs graded, ${done.filter(run => run.pass).length} passed`)
    .class(styles.liveTiles)
    .children(
      ...done.map(run =>
        h.span
          .key(`${run.agent}:${run.task}#${run.attempt}`)
          .attr('data-live-run', run.pass ? 'pass' : 'fail')
          .attr(
            'data-tip',
            `${run.task} #${run.attempt}${run.agent === '' ? '' : ` on ${run.agent}`}: ${run.pass ? 'passed' : 'failed'}, score ${run.score.toFixed(2)}`,
          )
          .class(styles.liveTileDone)
          .style(
            run.pass
              ? { backgroundColor: colour, color: onTeam }
              : { backgroundColor: tint(colour, 14), color: 'var(--notre-color-fg-muted)', textDecoration: 'line-through' },
          )
          .children(run.score.toFixed(1)),
      ),
      ...running.map(run =>
        h.span
          .key(`running-${run.agent}:${run.task}#${run.attempt}`)
          .attr('data-live-run', 'running')
          .attr('data-tip', `${run.task} #${run.attempt}${run.agent === '' ? '' : ` on ${run.agent}`}: playing now`)
          .class(styles.liveTileOn)
          .style({ borderColor: colour, backgroundColor: tint(colour, 18) }),
      ),
      ...Array.from({ length: Math.max(0, waiting) }, (_, at_) => h.span.key(`wait-${at_}`).attr('data-live-run', 'wait').class(styles.liveTileWait)),
    )
})

/** A side's plate on a board of two: crest, name, runs passed so far and the mean grade of those graded, as the score. */
const livePlate = ArenaDef.fragment((h, model: ArenaModel, input: { readonly live: LiveValue; readonly index: 0 | 1 }) => {
  const { live, index } = input
  const { mean, ahead, done } = liveScoreOf(live, index)
  return h.div
    .attr('data-arena-live-side', letterOf(index))
    .class(index === 0 ? styles.plateA : styles.plateB)
    .children(
      h.span.class(index === 0 ? styles.stripA : styles.stripB).style({ backgroundColor: colourOf(index) }),
      hexagon(h, model, { text: crestOf(model, live.players[index] ?? ''), colour: colourOf(index) }),
      h.span
        .class(styles.plateWho)
        .children(
          h.span.class(styles.plateName).children(liveName(model, live, index)),
          h.span.class(styles.plateFacts).children(`${done.filter(run => run.pass).length}/${done.length} passed`),
        ),
      h.span
        .class(styles.plateScore)
        .attr('data-tip', 'Score so far, 0 to 1: the mean grade of its graded runs')
        .style({ fontSize: 'clamp(28px, 6vw, 40px)', color: ahead ? 'var(--notre-color-fg)' : 'var(--notre-color-fg-muted)' })
        .children(mean === null ? '–' : mean.toFixed(2)),
    )
})

/** One player of a contest on the board: crest, name and score on a line, its lane of runs under the name. */
const liveRow = ArenaDef.fragment((h, model: ArenaModel, input: { readonly live: LiveValue; readonly index: number }) => {
  const { live, index } = input
  const { mean, ahead, done } = liveScoreOf(live, index)
  const judged = live.pairs.done.length > 0
  return h.li
    .key(live.players[index] ?? String(index))
    .attr('data-arena-live-side', letterOf(index))
    .class(styles.contestRow)
    .children(
      h.span.class(styles.crest).children(hexagon(h, model, { text: crestOf(model, live.players[index] ?? ''), colour: colourOf(index), small: true })),
      h.span.class(styles.contestWho).children(
        h.span
          .class(styles.plateName)
          .attr('data-tip', live.players[index])
          .children(liveName(model, live, index)),
        h.span
          .class(styles.plateFacts)
          .children(
            `${done.filter(run => run.pass).length}/${done.length} passed${judged ? ` · ${TextKit.plural({ count: livePoints(live, index), one: 'point' })}` : ''}`,
          ),
      ),
      h.span
        .class(styles.contestScore)
        .attr('data-tip', 'Score so far, 0 to 1: the mean grade of its graded runs')
        .style({ color: ahead ? 'var(--notre-color-fg)' : 'var(--notre-color-fg-muted)' })
        .children(mean === null ? '–' : mean.toFixed(2)),
      h.div.class(styles.contestBar).children(liveTiles(h, model, { live, index })),
    )
})

/** What the board says up top: where the match is, in the words of a round counter. */
const liveStatusOf = (live: LiveValue) => {
  const graded = live.runs.done.length
  const judged = live.pairs.done.length
  switch (live.phase) {
    case 'playing':
      return {
        word: 'Live',
        eyebrow:
          live.runs.running.length > 1
            ? `${live.runs.running.length} playing · ${graded} of ${live.runs.total} graded`
            : `Run ${Math.min(graded + 1, live.runs.total)} of ${live.runs.total}`,
        dot: pending,
      }
    case 'judging':
      return { word: 'Judging', eyebrow: `Pair ${Math.min(judged + 1, live.pairs.total)} of ${live.pairs.total}`, dot: pending }
    case 'done':
      return { word: 'Final', eyebrow: `${graded} runs · ${judged} judged pairs`, dot: 'var(--notre-color-success)' }
    case 'failed':
      return { word: 'Stopped', eyebrow: `${graded} of ${live.runs.total} runs graded`, dot: 'var(--notre-color-danger)' }
  }
}

/** The bell once the match is over: who won, no clear winner, or that it stopped; nothing while it plays. */
const liveBellOf = (model: ArenaModel, live: LiveValue): { readonly text: string; readonly ink: string } | null => {
  if (live.phase === 'failed') return { text: 'Match stopped', ink: 'var(--notre-color-danger-ink)' }
  if (live.phase !== 'done') return null
  if (live.winner !== null) return { text: `${liveName(model, live, live.winner)} wins`, ink: colourOf(live.winner) }
  return { text: 'No clear winner', ink: 'var(--notre-color-fg)' }
}

/**
 * The live board: the match in play drawn as it happens. Each side's runs fill their lane as they are graded, the one in
 * play pulsing; then the judge's picks pull a rope between the sides; then the bell, with the result. Two sides face each
 * other; the three to six of a contest stack, a row each.
 */
const liveBoard = ArenaDef.fragment((h, model: ArenaModel, live: LiveValue) => {
  const status = liveStatusOf(live)
  const judged = live.pairs.done.filter(pair => pair.winner !== null).length
  // Every judged pair gives out one point, so the shares of all players fill the rope.
  const shares = live.players.map((_, index) => (judged === 0 ? 1 / live.players.length : livePoints(live, index) / judged))
  const tally = live.players.map((_, index) => `${letterOf(index)} ${livePoints(live, index)}`)
  const contest = live.players.length > 2
  const bell = liveBellOf(model, live)
  return h.article
    .attr('data-arena-live', live.phase)
    .attr('aria-live', 'polite')
    .attr('aria-label', 'Live match')
    .class(styles.stage)
    .style({
      background: `radial-gradient(60% 90% at 0% 30%, ${tint(team.a, 10)}, transparent 70%), radial-gradient(60% 90% at 100% 30%, ${tint(team.b, 8)}, transparent 70%), var(--notre-color-bg-raised)`,
    })
    .children(
      h.div.class(styles.stageBar).children(
        h.span.attr('data-arena-live-round', '').class(styles.eyebrow).children(status.eyebrow),
        h.span
          .attr('data-arena-live-status', live.phase)
          .class(styles.status)
          .style({ backgroundColor: tint(status.dot, 14), color: 'var(--notre-color-fg)' })
          .children(
            h.span
              .class(styles.statusDot)
              .attr('aria-hidden', 'true')
              .style({
                backgroundColor: status.dot,
                animation: live.phase === 'playing' || live.phase === 'judging' ? 'pulse 1.2s ease-in-out infinite' : 'none',
              }),
            status.word,
          ),
      ),
      bell === null
        ? []
        : h.p
            .attr('data-arena-live-bell', live.winner === null ? live.phase : letterOf(live.winner))
            .class(styles.liveBell)
            .style({ color: bell.ink, fontSize: 'clamp(26px, 6vw, 36px)' })
            .children(bell.text),
      ...(contest
        ? []
        : [
            h.div
              .class(styles.versus)
              .children(
                livePlate(h, model, { live, index: 0 }),
                h.span.class(styles.vs).attr('aria-hidden', 'true').children(h.span.class(styles.vsText).children('VS')),
                livePlate(h, model, { live, index: 1 }),
              ),
          ]),
      h.div.children(
        h.div.class(styles.stageLabel).children(h.span.children('Runs'), h.span.children(`${live.runs.done.length} / ${live.runs.total} graded`)),
        contest
          ? h.ol
              .attr('aria-label', 'Players')
              .class(styles.contestRows)
              .children(...live.players.map((_, index) => liveRow(h, model, { live, index })))
          : h.div.class(styles.liveLanes).children(
              ...live.players.flatMap((_, index) => [
                h.span
                  .class(styles.liveLane)
                  .style({ color: colourOf(index) })
                  .children(letterOf(index)),
                liveTiles(h, model, { live, index }),
              ]),
            ),
      ),
      live.pairs.total === 0
        ? []
        : h.div.children(
            h.div
              .class(styles.stageLabel)
              .children(
                h.span.children('Judge'),
                h.span
                  .attr('data-arena-live-tally', '')
                  .children([...(contest ? [] : tally), `${live.pairs.done.length} / ${live.pairs.total} pairs`].join(' · ')),
              ),
            h.div
              .attr('data-arena-rope', (shares[0] ?? 0).toFixed(2))
              .attr('role', 'img')
              .attr('aria-label', `Judge: ${tally.join(', ')} of ${live.pairs.done.length} pairs`)
              .class(styles.rope)
              .children(
                ...shares.map((share, index) =>
                  h.span
                    .key(letterOf(index))
                    .class(styles.ropeSide)
                    .style({ width: `${(share * 100).toFixed(1)}%`, backgroundColor: judged === 0 ? 'transparent' : colourOf(index) }),
                ),
              ),
          ),
      live.phase === 'done' || live.phase === 'failed'
        ? h.div
            .class(styles.liveFoot)
            .children(
              h.span.attr('data-arena-live-summary', '').class(styles.caption).children(live.summary),
              h.button
                .attr('type', 'button')
                .attr('data-arena-live-dismiss', '')
                .class(buttonClasses.secondarySm)
                .on('click', ArenaMessage.DismissedLive())
                .children('Dismiss'),
            )
        : [],
    )
})

/** The contest's outcome in one line, and why it reads so. */
const contestResult = (dry: boolean, contest: NonNullable<MatchValue['contest']>, name: (player: string) => string) => {
  const [top] = contest.ranking
  if (dry) return { headline: 'No contest', why: 'Nothing was played, so it decides nothing' }
  if (contest.winner !== null) return { headline: `${name(contest.winner)} wins`, why: 'It beat every other skill beyond chance' }
  if (top === undefined) return { headline: 'Nothing was played', why: '' }
  const level = contest.ranking.filter(each => each.points === top.points && each.score === top.score)
  if (level.length > 1)
    return { headline: 'No clear winner', why: `${level.map(each => name(each.player)).join(', ')} are level on ${percent(top.points)} of the points` }
  return {
    headline: 'No clear winner',
    why: `${name(top.player)} leads with ${percent(top.points)} of the points, but has not beaten every other skill beyond chance`,
  }
}

/**
 * A contest's ranking over the duel that is open below it: every player by its share of the points, then each duel to
 * open. The open duel's two players wear its colours, so the ranking and the card under it read as one.
 */
const contestCard = ArenaDef.fragment((h, model: ArenaModel, match: MatchValue) => {
  const contest = match.contest
  if (contest === undefined) return []
  const players = contest.ranking.map(each => each.player)
  const name = (player: string) => nameAmong(model, player, players)
  const colour = (player: string) => (player === match.a.player ? team.a : player === match.b.player ? team.b : 'var(--notre-color-fg-subtle)')
  const { headline, why } = contestResult(match.dry, contest, name)
  return h.article
    .attr('data-arena-contest', contest.id)
    .attr('aria-label', 'Contest ranking')
    .class(styles.stage)
    .children(
      h.div
        .class(styles.stageBar)
        .children(
          h.span
            .class(styles.eyebrow)
            .children(
              `${match.dry ? 'Practice contest' : 'Contest'} · ${players.length} players · ${TextKit.plural({ count: contest.duels.length, one: 'duel' })}`,
            ),
        ),
      h.div.class(styles.result).children(
        h.p
          .attr('data-arena-contest-winner', contest.winner ?? '')
          .class(styles.resultWord)
          .style({ color: 'var(--notre-color-fg)', fontSize: 'clamp(26px, 6vw, 36px)' })
          .children(headline),
        h.p.class(styles.resultSub).children(why),
      ),
      h.ol
        .attr('aria-label', 'Ranking')
        .class(styles.contestRows)
        .children(
          ...contest.ranking.map((each, index) =>
            h.li
              .key(each.player)
              .attr('data-arena-contest-rank', String(index + 1))
              .class(styles.contestRow)
              .children(
                h.span.class(styles.crest).children(hexagon(h, model, { text: crestOf(model, each.player), colour: colour(each.player), small: true })),
                h.span.class(styles.contestWho).children(
                  h.span
                    .class(styles.plateName)
                    .attr('data-tip', each.source ?? each.player)
                    .children(`${index + 1}. ${name(each.player)}`),
                  h.span
                    .class(styles.contestFacts)
                    .children(
                      `Score ${each.score.toFixed(2)} · ${each.passed}/${each.runs} passed · duels ${each.won} won, ${each.lost} lost, ${each.open} open`,
                    ),
                ),
                h.span
                  .class(styles.contestScore)
                  .attr('data-tip', 'Its share of the points over every pair of its duels: a pair won is one, a tie half')
                  .children(percent(each.points)),
                h.span
                  .class(`${styles.contestBar} ${styles.contestTrack}`)
                  .attr('aria-hidden', 'true')
                  .children(
                    h.span
                      .class(styles.ropeSide)
                      .style({ display: 'block', width: `${(each.points * 100).toFixed(1)}%`, backgroundColor: colour(each.player) }),
                  ),
              ),
          ),
        ),
      h.div.children(
        h.div.class(styles.stageLabel).children(h.span.children('Duels'), h.span.children('Open one to see its rounds')),
        h.div.class(styles.duels).children(
          ...contest.duels.map(duel =>
            h.button
              .key(duel.id)
              .attr('type', 'button')
              .attr('data-arena-duel', duel.id)
              .attr('aria-current', duel.id === match.id ? 'true' : 'false')
              .class(styles.duel)
              .on('click', () => ArenaMessage.ClickedMatch({ id: duel.id }))
              .children(
                h.span.class(styles.plateName).children(`${name(duel.a)} vs ${name(duel.b)}`),
                h.span
                  .class(styles.plateFacts)
                  .children(
                    match.dry
                      ? 'Dry run'
                      : duel.verdict === 'unclear'
                        ? `Too close · ${Math.abs(duel.scoreDelta).toFixed(2)} apart`
                        : `${name(duel[duel.verdict])} ahead by ${Math.abs(duel.scoreDelta).toFixed(2)}`,
                  ),
              ),
          ),
        ),
      ),
    )
})

const versusCard = ArenaDef.fragment((h, model: ArenaModel, match: MatchValue) => {
  const checks = checksOf(match)
  const banner = bannerOf(match)
  const result = resultOf(model, match)
  /** The score gauge spans ±0.5 unless the interval reaches past it, so a small difference is not a speck on a wide track. */
  const reach = Math.max(0.5, Math.ceil(Math.max(Math.abs(match.scoreDeltaLow), Math.abs(match.scoreDeltaHigh)) * 2) / 2)
  return h.article
    .attr('data-arena-match', match.id)
    .class(styles.stage)
    .style({
      background: `radial-gradient(60% 90% at 0% 30%, ${tint(team.a, 10)}, transparent 70%), radial-gradient(60% 90% at 100% 30%, ${tint(team.b, 8)}, transparent 70%), var(--notre-color-bg-raised)`,
    })
    .children(
      h.div.class(styles.stageBar).children(
        h.span.class(styles.eyebrow).children(eyebrowOf(match)),
        h.span
          .attr('data-arena-banner', banner.id)
          .attr('data-tip', banner.why)
          .class(styles.status)
          .style({ backgroundColor: tint(banner.dot, 14), color: banner.ink })
          .children(h.span.class(styles.statusDot).attr('aria-hidden', 'true').style({ backgroundColor: banner.dot }), banner.word),
      ),
      h.div
        .class(styles.result)
        .children(
          h.p
            .attr('data-arena-verdict', match.verdict)
            .class(styles.resultWord)
            .style({ color: result.ink, fontSize: 'clamp(28px, 7vw, 40px)' })
            .children(result.headline),
          h.p.class(styles.resultSub).children(result.sub),
        ),
      h.div
        .attr('data-arena-bout', '')
        .class(styles.versus)
        .children(
          plate(h, model, { id: 'a', match }),
          h.span.class(styles.vs).attr('aria-hidden', 'true').children(h.span.class(styles.vsText).children('VS')),
          plate(h, model, { id: 'b', match }),
        ),
      match.pairs.length === 0 ? [] : roundTiles(h, model, match),
      lockBar(h, model, match),
      h.div.class(styles.folds).children(
        (match.agents ?? []).length < 2
          ? []
          : h.details
              .attr('data-arena-fold', 'agents')
              .class(styles.fold)
              .children(h.summary.class(styles.foldSummary).children(`By agent (${(match.agents ?? []).length})`), agentRows(h, model, match)),
        match.pairs.length === 0
          ? []
          : h.details
              .attr('data-arena-fold', 'rounds')
              .class(styles.fold)
              .children(h.summary.class(styles.foldSummary).children(`Every round (${match.pairs.length})`), roundsList(h, model, match)),
        h.details
          .attr('data-arena-fold', 'details')
          .class(styles.fold)
          .children(h.summary.class(styles.foldSummary).children('Side by side'), tape(h, model, match)),
        h.details
          .attr('data-arena-fold', 'math')
          .class(styles.fold)
          .children(
            h.summary.class(styles.foldSummary).children('Statistics'),
            h.div.class(styles.foldBody).children(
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
              h.span
                .attr('data-arena-counts', '')
                .class(styles.sub)
                .children(
                  [
                    `Score difference ${signed(match.scoreDelta)}, 95 % [${signed(match.scoreDeltaLow)}, ${signed(match.scoreDeltaHigh)}]`,
                    `${TextKit.plural({ count: match.a.runs, one: 'run' })} a side`,
                    ...(match.pairs.length === 0
                      ? []
                      : [
                          `${TextKit.plural({ count: match.pairs.length, one: 'judged pair' })}: A ${pairsWon(match, 'a')} · B ${pairsWon(match, 'b')} · tie ${pairsWon(match, 'tie')}`,
                        ]),
                  ].join(' · '),
                ),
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
                    (match.agents ?? []).length > 1
                      ? `Agents: ${(match.agents ?? []).map(agent => agent.label).join(', ')}`
                      : `Agent: ${match.model ?? 'default model'}${match.account === undefined ? '' : ` on ${match.account} (subscription)`}`,
                    ...judgeFacts(match),
                    ...(match.dry ? ['dry'] : []),
                  ].join(' · '),
                ),
            ),
          ),
      ),
    )
})

/** Who judged, for the card's setup line: a council by its seats, one judge by its model, and what judging cost in dollars. */
const judgeFacts = (match: MatchValue): ReadonlyArray<string> => {
  const cost = match.judgeCostMicros > 0 ? [`Judge cost: ${dollars(match.judgeCostMicros)}`] : []
  if (councilOf(match))
    return [
      `Council: ${(match.judges ?? []).map(seat => (seat.account === undefined ? seat.model : `${seat.model} on ${seat.account}`)).join(', ')}, by majority`,
      ...cost,
    ]
  if (match.judgeModel === null) return []
  return match.judgeAccount === undefined
    ? [`Judge: ${match.judgeModel}`, `Judge cost: ${dollars(match.judgeCostMicros)}`]
    : [`Judge: ${match.judgeModel} (subscription)`]
}

/** A route's model family: the subscription account's CLI vendor, else the API model's provider; empty when not picked. */
const familyOf = (model: ArenaModel, route: MatchRoute) => {
  if (route.via === 'subscription') return model.routes?.accounts.find(each => each.id === route.account)?.kind ?? ''
  const provider = route.model.split('/')[0] ?? ''
  // An API model named after a vendor's family counts as that family: `anthropic/…` judges like a claude account.
  return { anthropic: 'claude', openai: 'codex' }[provider] ?? provider
}

/** A route as its chip reads: the API model, or the CLI's model on its account. */
const routeLabel = (route: MatchRoute) =>
  route.via === 'api' ? route.model || 'API model' : `${route.model === '' ? 'CLI default' : route.model} · ${route.account || 'account'}`

/** A pick as the composer's picker reports it (`picker.applied`). */
const decodePick = Schema.decodeUnknownOption(PickerPick)

/** One role's lineup: a numbered row per entry, each picked with the composer's model picker. */
const routePicker = ArenaDef.fragment((h, model: ArenaModel, role: Role) => {
  const list = role === 'agent' ? model.form.agents : model.form.judges
  const routes = model.routes
  const most = role === 'agent' ? NewMatch.maxAgents : NewMatch.maxJudges
  const several = list.length > 1
  const sides = model.form.more.length > 0 ? 'every side' : 'both sides'
  const noun = role === 'agent' ? 'agent' : 'judge'
  const vias = new Set(list.map(each => each.via))
  // A row's picker starts on its route, so a row remounts (by key) whenever its route changes from outside.
  const row = (each: MatchRoute, at: number) => {
    const anchor = `skill-arena-${role}-${at + 1}`
    return h.li
      .key(`${role}-${at + 1}`)
      .attr('id', anchor)
      .attr('data-arena-seat', `${role}-${at + 1}`)
      .attr('data-arena-seat-route', routeLabel(each))
      .class(styles.seat)
      .children(
        h.span
          .class(styles.seatNumber)
          .attr('aria-hidden', 'true')
          .children(String(at + 1)),
        h.div.class(styles.seatPicker).children(
          routes === null
            ? h.span.class(styles.seatVia).children(routeLabel(each))
            : ModelPicker(h, {
                key: `${anchor}:${each.via}:${each.account}:${each.model}`,
                props: { target: { anchor, ...NewMatch.pickerStart(each, routes) } },
                onEmit: event => {
                  if (event._tag !== 'RunCommand' || event.command !== 'picker.applied') return ArenaMessage.PickerAsked({ event })
                  const pick = decodePick(event.input)
                  return pick._tag === 'Some' ? ArenaMessage.Picked({ role, index: at, pick: pick.value }) : undefined
                },
              }),
        ),
        h.span.class(styles.seatVia).children(each.via === 'api' ? 'API' : 'subscription'),
        several
          ? h.button
              .attr('type', 'button')
              .attr('data-arena-remove', `${role}-${at + 1}`)
              .attr('aria-label', `Remove ${noun} ${at + 1}`)
              .attr('data-tip', `Remove ${noun} ${at + 1}`)
              .class(buttonClasses.iconSm)
              .on('click', ArenaMessage.RemovedRoute({ role, index: at }))
              .children(h.span.class(iconMasks.close).attr('aria-hidden', 'true'))
          : [],
      )
  }
  // What the lineup costs: quota on a subscription, per token on an API model.
  const notes = [
    ...(vias.has('subscription')
      ? [
          role === 'agent'
            ? 'A subscription spends the account’s quota through its own CLI, no per-token charge. The skill is inlined: a CLI reads its own skills folder.'
            : 'A subscription spends the account’s quota, no per-token charge.',
        ]
      : []),
    ...(vias.has('api') ? ['An API model is priced per token; the estimate below holds a hard cap.'] : []),
  ]
  return h.div
    .attr('data-arena-route', role)
    .class(styles.formGroup)
    .children(
      h.div.class(styles.formHead).children(
        h.h3
          .class(styles.formTitle)
          .children(
            role === 'agent'
              ? several
                ? `Agents: each plays ${sides}`
                : `Agent: plays ${sides}`
              : several
                ? 'Judges: the majority picks'
                : 'Judge: compares each pair blind',
          ),
        routes === null || list.length >= most
          ? []
          : h.button
              .attr('type', 'button')
              .attr('data-arena-add', role)
              .attr('data-tip', role === 'agent' ? `Each agent plays every task on ${sides}` : 'Judges vote; the majority picks each pair')
              .class(buttonClasses.ghostSm)
              .on('click', ArenaMessage.AddedRoute({ role }))
              .children(role === 'agent' ? '+ Add agent' : '+ Add judge'),
      ),
      routes === null
        ? PanelParts.loading(h, { label: 'Reading accounts and models', rows: 2 })
        : h.ol
            .attr('aria-label', role === 'agent' ? 'Agents' : 'Judges')
            .class(styles.roster)
            .children(...list.map(row)),
      ...notes.map(note => h.p.class(styles.formNote).children(note)),
    )
})

/** The estimate in one line: only the dollar parts that are not zero, so an all-subscription match reads as quota, not $0.0000. */
const quoteText = (estimate: typeof MatchEstimate.Type) => {
  const priced = [
    ...(estimate.evalMicros > 0 ? [`runs ${dollars(estimate.evalMicros)}`] : []),
    ...(estimate.pairwiseMicros > 0 ? [`judging ${dollars(estimate.pairwiseMicros)}`] : []),
    ...(estimate.totalMicros > 0 ? [`up to ${dollars(estimate.totalMicros)} in all`] : ['no dollars, subscription quota only']),
  ]
  return [
    `${TextKit.plural({ count: estimate.runs, one: 'run' })} on ${TextKit.plural({ count: estimate.tasks.length, one: 'task' })}`,
    ...(estimate.duels > 1 ? [`${estimate.duels} duels`] : []),
    ...priced,
  ].join(' · ')
}

/** Where each role runs, repeated beside the accept box so it can be checked without scrolling back up. */
const routesText = (form: ArenaModel['form']) => {
  const where = (route: MatchRoute) =>
    route.via === 'api' ? `${route.model} (API)` : `${route.model === '' ? 'CLI default' : route.model} on ${route.account}`
  const named = (role: Role, list: ReadonlyArray<MatchRoute>) =>
    `${list.length > 1 ? `${role === 'agent' ? 'Agents' : 'judges'}` : role === 'agent' ? 'Agent' : 'judge'}: ${list.map(where).join(', ')}`
  return [named('agent', form.agents), ...(form.judged ? [named('judge', form.judges)] : [])].join(' · ')
}

/** What the estimate asks the person to accept: dollars on the API, quota on a subscription, never one silently for the other. */
const acceptText = (model: ArenaModel, estimate: typeof MatchEstimate.Type) => {
  const { agents, judges } = model.form
  // Each agent plays its share of the runs; every judge is asked about every pair of every agent and duel, in both orders.
  const runsEach = Math.round(estimate.runs / Math.max(1, agents.length))
  const judgeCalls = model.form.judged ? estimate.comparisons : 0
  // Grouped by account, so one account paying for several seats is named once. An agent run is many model turns, so
  // count runs and calls, never turns.
  const accounts = new Map<string, { runs: number; calls: number }>()
  const add = (account: string, runs: number, calls: number) => {
    const was = accounts.get(account) ?? { runs: 0, calls: 0 }
    accounts.set(account, { runs: was.runs + runs, calls: was.calls + calls })
  }
  for (const agent of agents) if (agent.via === 'subscription') add(agent.account, runsEach, 0)
  if (model.form.judged) for (const judge of judges) if (judge.via === 'subscription') add(judge.account, 0, judgeCalls)
  const quota = [...accounts].map(
    ([account, { runs, calls }]) =>
      [
        ...(runs > 0 ? [TextKit.plural({ count: runs, one: 'agent run' })] : []),
        ...(calls > 0 ? [`about ${TextKit.plural({ count: calls, one: 'judge call' })}`] : []),
      ].join(' and ') + ` on ${account}`,
  )
  const [only] = [...accounts]
  // One account paying for agents and judges alike: name it once.
  const quotaText =
    accounts.size === 1 && only !== undefined && only[1].runs > 0 && only[1].calls > 0
      ? `${TextKit.plural({ count: only[1].runs, one: 'agent run' })} and about ${TextKit.plural({ count: only[1].calls, one: 'judge call' })}, all on ${only[0]} quota`
      : quota.length === 0
        ? ''
        : `${quota.join(', ')} of subscription quota`
  return [estimate.totalMicros > 0 ? `up to ${dollars(estimate.totalMicros)}` : '', quotaText].filter(part => part !== '').join(', plus ')
}

/** On the API, the most the agent can spend per task before any estimate: every side, every repeat, each held at the cap. */
const worstCase = (form: ArenaModel['form']) => {
  const cap = Math.round(Number.parseFloat(form.capDollars) * 1_000_000)
  const onApi = form.agents.filter(agent => agent.via === 'api').length
  if (onApi === 0 || !(cap >= 1)) return ''
  const apiJudges = form.judged ? form.judges.filter(judge => judge.via === 'api').length : 0
  const judge =
    apiJudges === 0 ? '' : `, plus up to ${dollars(NewMatch.judgeBudgetMicros * apiJudges)} for ${apiJudges === 1 ? 'the judge' : `${apiJudges} judges`}`
  const sides = 2 + form.more.length
  const agents = onApi === 1 ? '' : ` × ${onApi} API agents`
  return `At most ${dollars(cap * sides * form.repeats * onApi)} a task (${sides} sides × ${TextKit.plural({ count: form.repeats, one: 'repeat' })}${agents} × ${dollars(cap)})${judge}. Estimate counts the tasks.`
}

/** Whether no judge stands outside the agents' model families: a council with one outsider already checks the rest. */
const sameFamily = (model: ArenaModel) => {
  const agents = new Set(model.form.agents.map(route => familyOf(model, route)).filter(family => family !== ''))
  const judges = model.form.judges.map(route => familyOf(model, route))
  return agents.size > 0 && judges.every(family => family !== '' && agents.has(family))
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
              h.span.class(styles.label).children(`Side ${side.toUpperCase()}`),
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
        ...form.more.map((text, index) => {
          const letter = letterOf(index + 2)
          return h.div
            .key(`more-${index}`)
            .class(styles.moreSide)
            .children(
              h.label.class(panelClasses.field).children(
                h.span.class(styles.label).children(`Side ${letter}`),
                h.input
                  .attr('type', 'text')
                  .attr('data-arena-side-input', letter)
                  .attr('placeholder', 'a skill, a /path, or none')
                  .attr('autocomplete', 'off')
                  .attr('spellcheck', 'false')
                  .class(panelClasses.input)
                  .value(text)
                  .on('input', ({ value }) => ArenaMessage.TypedMore({ index, value })),
              ),
              h.button
                .attr('type', 'button')
                .attr('data-arena-remove-skill', letter)
                .attr('aria-label', `Remove side ${letter}`)
                .attr('data-tip', `Remove side ${letter}`)
                .class(buttonClasses.iconSm)
                .on('click', ArenaMessage.RemovedSkill({ index }))
                .children(h.span.class(iconMasks.close).attr('aria-hidden', 'true')),
            )
        }),
      ),
      h.div.class(styles.formHead).children(
        h.p
          .attr('data-arena-contest-note', '')
          .class(styles.formNote)
          .children(
            form.more.length === 0
              ? 'More skills for the same job? Add them: all play the same tasks, then are ranked.'
              : `${form.more.length + 2} sides play the same tasks; then all ${((form.more.length + 2) * (form.more.length + 1)) / 2} duels between them are ${form.judged ? 'judged' : 'scored'} and ranked.`,
          ),
        form.more.length + 2 >= NewMatch.maxPlayers
          ? []
          : h.button
              .attr('type', 'button')
              .attr('data-arena-add-skill', '')
              .class(buttonClasses.ghostSm)
              .on('click', ArenaMessage.AddedSkill())
              .children('+ Add skill'),
      ),
      routePicker(h, model, 'agent'),
      NewMatch.lanes(form) < 2
        ? []
        : h.label.class(panelClasses.check).children(
            h.input
              .attr('type', 'checkbox')
              .attr('data-arena-parallel', '')
              .checked(form.parallel)
              .on('change', () => ArenaMessage.ToggledParallel()),
            'Play different accounts at the same time',
          ),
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
          form.judged && sameFamily(model)
            ? h.p
                .attr('data-arena-same-family', '')
                .class(styles.settle)
                .children(
                  form.judges.length === 1 && form.agents.length === 1
                    ? 'The judge and the agent are one model family: a judge can favour writing like its own. Another family judges more fairly.'
                    : 'Every judge shares a model family with an agent: a judge can favour writing like its own. A judge from another family judges more fairly.',
                )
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
        form.agents.some(agent => agent.via === 'api')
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
      // The one refusal a person cannot fix in this form: the skill has no tasks yet. One model call drafts them.
      form.error.includes('no eval task names')
        ? h.button
            .attr('type', 'button')
            .attr('data-arena-draft', '')
            .attr('disabled', form.phase !== 'idle' ? '' : undefined)
            .class(`${buttonClasses.secondary} ${styles.formAction}`)
            .on('click', ArenaMessage.AskedDraft())
            .children(form.phase === 'drafting' ? 'Drafting tasks…' : 'Draft tasks with the judge (one model call)')
        : [],
      form.note === '' ? [] : h.p.attr('role', 'status').attr('data-arena-drafted', '').class(styles.formNote).children(form.note),
    )
})

/** A version's latest results as letters, newest first: settled wins and losses, and `–` for a match still open. */
const formView = ArenaDef.fragment((h, _model: ArenaModel, row: StandingValue) => {
  const recent = (row.recent ?? []).slice(0, 5)
  return recent.length === 0
    ? h.span.class(styles.formNone).children('–')
    : h.span
        .attr('data-arena-form', row.player)
        .attr('aria-label', `Latest matches, newest first: ${recent.map(entry => entry.result).join(', ')}`)
        .class(styles.form)
        .children(
          ...recent.map((entry, index) =>
            h.span
              .key(`${entry.match}#${index}`)
              .attr('data-tip', `${eloSigned(entry.change)} Elo`)
              .class(formOf[entry.result])
              .children(formLetter[entry.result]),
          ),
        )
})

/** The top three's medals, gold, silver and bronze, as plates the theme paints: a fill and the ink that reads on it. */
const medals = [
  { fill: 'var(--notre-color-warning-subtle)', ink: 'var(--notre-color-warning-ink)', ring: 'var(--notre-color-warning)' },
  { fill: 'var(--notre-color-bg-muted)', ink: 'var(--notre-color-fg)', ring: 'var(--notre-color-fg-subtle)' },
  { fill: 'var(--notre-color-agent-3-subtle)', ink: 'var(--notre-color-agent-3)', ring: 'var(--notre-color-agent-3)' },
] as const

/** A version still placing: a pip per placement match, lit as they are played. */
const pips = ArenaDef.fragment((h, _model: ArenaModel, row: StandingValue) =>
  h.span
    .class(styles.pips)
    .attr('aria-hidden', 'true')
    .children(
      ...Array.from({ length: provisionalUnder }, (_, index) =>
        h.span
          .key(String(index))
          .class(styles.pip)
          .style(index < row.matches ? { backgroundColor: 'var(--notre-color-fg-muted)' } : {}),
      ),
    ),
)

/** Every agent the listed matches were played on, in the order first seen: the leaderboard's tabs when there are two or more. */
const boardAgents = (model: ArenaModel) => [...new Set(model.matches.flatMap(row => row.agents))]

const leaderboard = ArenaDef.fragment((h, model: ArenaModel) => {
  const allProvisional = model.standings.every(row => row.matches < provisionalUnder)
  const agents = boardAgents(model)
  // A tab names the model alone; when two tabs would read the same, each adds its account, or API.
  const short = (agent: string) => agent.split(' on ')[0] ?? agent
  const tabLabel = (agent: string) =>
    agents.filter(other => short(other) === short(agent)).length > 1 ? `${short(agent)} · ${agent.split(' on ')[1] ?? 'API'}` : short(agent)
  return h.div.class(styles.section).children(
    h.div.class(styles.boardHead).children(
      h.h2.class(styles.sectionHeading).children('Leaderboard'),
      agents.length < 2
        ? []
        : h.div.class(styles.boardTabs).children(
            PanelParts.segmented(h, {
              label: 'Leaderboard by agent',
              value: model.boardAgent,
              marker: 'data-arena-board-agent',
              options: [{ value: '', label: 'All agents' }, ...agents.map(agent => ({ value: agent, label: tabLabel(agent), tip: agent }))],
              onPick: agent => ArenaMessage.ChoseBoard({ agent }),
            }),
          ),
    ),
    allProvisional
      ? h.span
          .attr('data-arena-provisional', '')
          .class(styles.caption)
          .children(`Elo from 1000. Provisional: every player has fewer than ${provisionalUnder} matches.`)
      : h.span.class(styles.caption).children(`Elo from 1000. A version ranks after ${provisionalUnder} matches.`),
    h.ol
      .attr('data-arena-leaderboard', '')
      .class(styles.board)
      .children(
        ...model.standings.map((row, index) => {
          const medal = medals[index]
          const tier = tierOf(row)
          const placing = row.matches < provisionalUnder
          return h.li
            .key(row.player)
            .attr('data-arena-standing', row.player)
            .class(styles.standing)
            .children(
              h.span
                .class(styles.medal)
                .style(
                  medal === undefined
                    ? { color: 'var(--notre-color-fg-subtle)' }
                    : { backgroundColor: medal.fill, color: medal.ink, boxShadow: `inset 0 0 0 1.5px ${medal.ring}` },
                )
                .children(`${index + 1}`),
              h.span
                .class(styles.crest)
                .children(
                  hexagon(h, model, { text: placing ? '?' : tier.name.slice(0, 1), colour: placing ? 'var(--notre-color-fg-subtle)' : tier.ink, small: true }),
                ),
              h.span.class(styles.standingBody).children(
                playerView(h, model, row.player),
                h.span
                  .class(styles.facts)
                  .attr('data-tip', 'Judged pairs won, lost and tied across its matches')
                  .children(
                    rankView(h, model, row),
                    placing ? pips(h, model, row) : [],
                    ` · ${TextKit.plural({ count: row.matches, one: 'match', many: 'matches' })} · pairs ${row.wins}–${row.losses}–${row.ties}`,
                  ),
                badgeRow(h, model, badgesOf(row, null, null)),
              ),
              h.span.class(styles.standingForm).children(formView(h, model, row)),
              h.span
                .class(placing ? styles.ratingYoung : styles.rating)
                .attr('data-arena-margin', String(Stats.eloMargin(row) ?? ''))
                .attr(
                  'data-tip',
                  `About 95 % sure the rating sits within ±${Stats.eloMargin(row) ?? 0}${placing ? `; fewer than ${provisionalUnder} matches, so it can still move a lot` : ''}`,
                )
                .children(
                  h.span.class(styles.ratingValue).children(row.rating.toFixed(0)),
                  Stats.eloMargin(row) === null ? [] : h.span.class(styles.ratingMargin).children(`±${Stats.eloMargin(row)}`),
                  !allProvisional && placing
                    ? h.span
                        .class(styles.provisional)
                        .attr('data-tip', `Fewer than ${provisionalUnder} matches: the rating can still move a lot`)
                        .children('provisional')
                    : [],
                ),
            )
        }),
      ),
  )
})

/** A match row's side as the card would name it: its version number when both sides are one skill, else its full name. */
const rowName = (model: ArenaModel, row: ArenaModel['matches'][number], side: 'a' | 'b') => {
  const player = side === 'a' ? row.a : row.b
  const label = labelOf(model, player, baseOf(row.a) === baseOf(row.b))
  return label !== '' ? label : player.slice(player.lastIndexOf('@'))
}

/** A past match's tag: settled only as the card says it (score clears zero, judge clears 50 %, not dry), else why not. */
const rowStateOf = (row: ArenaModel['matches'][number]) => {
  if (row.verdict !== 'unclear' && !row.judgeOpen && !row.dry) return { id: 'settled', word: 'Settled', glyph: '✓', ink: 'var(--notre-color-success-ink)' }
  if (row.dry) return { id: 'open', word: 'Dry run', glyph: '○', ink: 'var(--notre-color-fg-muted)' }
  if (row.verdict === 'unclear') return { id: 'open', word: 'Too close', glyph: '≈', ink: 'var(--notre-color-fg-muted)' }
  return { id: 'open', word: 'In progress', glyph: '●', ink: 'var(--notre-color-warning-ink)' }
}

const matchList = ArenaDef.fragment((h, model: ArenaModel) =>
  h.div.class(styles.section).children(
    h.h2.class(styles.sectionHeading).children('Match history'),
    h.ul
      .attr('data-arena-matches', '')
      .class(styles.history)
      .children(
        ...model.matches.map(row => {
          const state = rowStateOf(row)
          const ahead = row.scoreDelta === 0 ? null : row.scoreDelta > 0 ? 'a' : 'b'
          return h.li.key(row.id).children(
            h.button
              .attr('type', 'button')
              .attr('data-arena-open', row.id)
              .attr('aria-current', model.match?.id === row.id ? 'true' : 'false')
              .class(styles.matchCard)
              .on('click', () => ArenaMessage.ClickedMatch({ id: row.id }))
              .children(
                h.span
                  .attr('data-arena-row-state', state.id)
                  .class(styles.matchTag)
                  .style({ color: state.ink })
                  .children(h.span.attr('aria-hidden', 'true').children(state.glyph), state.word),
                h.span
                  .class(styles.matchWho)
                  .children(
                    h.span
                      .class(styles.matchPlayers)
                      .children(playerView(h, model, row.a), h.span.class(styles.facts).children('vs'), playerView(h, model, row.b)),
                    h.span
                      .class(styles.facts)
                      .children(
                        row.verdict === 'unclear'
                          ? 'Too close to call'
                          : `${rowName(model, row, row.verdict)} ${row.judgeOpen ? 'leads' : 'wins'} by ${Math.abs(row.scoreDelta).toFixed(2)}`,
                        row.contest === undefined ? '' : ` · contest of ${row.contest.players}`,
                      ),
                  ),
                h.span
                  .class(styles.matchDelta)
                  .attr('data-tip', 'Score difference, A − B')
                  .style({ color: ahead === null || row.verdict === 'unclear' ? 'var(--notre-color-fg-muted)' : team[ahead] })
                  .children(signed(row.scoreDelta)),
              ),
          )
        }),
      ),
  ),
)

/** The form with one agent's or judge's route changed. */
const withRoute = (form: ArenaModel['form'], role: Role, index: number, change: (route: MatchRoute) => MatchRoute): ArenaModel['form'] => {
  const list = (role === 'agent' ? form.agents : form.judges).map((route, at) => (at === index ? change(route) : route))
  return role === 'agent' ? { ...form, agents: list } : { ...form, judges: list }
}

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
      form: NewMatch.closed,
      boardAgent: '',
      routes: null,
      estimate: null,
      accepted: false,
      live: null,
      liveShown: '',
    }).run(LoadArena.make()),
  update: {
    // A fresh load reads the pooled board, so the tabs go back to every agent.
    Loaded: ($, { matches, match, standings }) => $.evolve({ matches, match, standings, boardAgent: '', loaded: true, error: '' }),
    ChoseBoard: ($, { agent }) => $.evolve({ boardAgent: agent }).run(LoadBoard.make({ agent })),
    BoardRead: ($, { agent, standings }) => (agent === $.model.boardAgent ? $.evolve({ standings }) : $.evolve({})),
    Failed: ($, { message }) => $.evolve({ error: message, loaded: true }),
    ClickedMatch: ($, { id }) => $.run(OpenMatch.make({ id })),
    Opened: ($, { match }) => $.evolve({ match }),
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
    RoutesRead: ($, { routes, kept }) => $.evolve({ routes, form: NewMatch.withRoutes($.model.form, routes, kept) }),
    TypedSide: ($, { side, value }) => $.evolve(edited({ ...$.model.form, [side]: value })),
    AddedSkill: $ =>
      $.model.form.more.length + 2 >= NewMatch.maxPlayers ? $.evolve({}) : $.evolve(edited({ ...$.model.form, more: [...$.model.form.more, ''] })),
    TypedMore: ($, { index, value }) => $.evolve(edited({ ...$.model.form, more: $.model.form.more.map((text, at_) => (at_ === index ? value : text)) })),
    RemovedSkill: ($, { index }) => $.evolve(edited({ ...$.model.form, more: $.model.form.more.filter((_, at_) => at_ !== index) })),
    Picked: ($, { role, index, pick }) => {
      const routes = $.model.routes
      if (routes === null) return $.evolve({})
      const route = NewMatch.fromPick(pick, routes, role === 'judge')
      return typeof route === 'string'
        ? $.evolve({ form: { ...$.model.form, error: route } })
        : $.evolve(edited(withRoute($.model.form, role, index, () => route)))
    },
    PickerAsked: ($, { event }) => $.emit(event),
    AddedRoute: ($, { role }) => {
      const routes = $.model.routes
      if (routes === null) return $.evolve({})
      const list = role === 'agent' ? $.model.form.agents : $.model.form.judges
      const added = [...list, NewMatch.firstRoute(routes, role === 'judge', list)]
      return $.evolve(edited(role === 'agent' ? { ...$.model.form, agents: added } : { ...$.model.form, judges: added }))
    },
    RemovedRoute: ($, { role, index }) => {
      const list = role === 'agent' ? $.model.form.agents : $.model.form.judges
      if (list.length <= 1) return $.evolve({})
      const left = list.filter((_, at) => at !== index)
      return $.evolve(edited(role === 'agent' ? { ...$.model.form, agents: left } : { ...$.model.form, judges: left }))
    },
    ToggledParallel: $ => $.evolve(edited({ ...$.model.form, parallel: !$.model.form.parallel })),
    ToggledJudge: $ => $.evolve(edited({ ...$.model.form, judged: !$.model.form.judged })),
    ChoseRepeats: ($, { repeats }) => $.evolve(edited({ ...$.model.form, repeats })),
    TypedCap: ($, { value }) => $.evolve(edited({ ...$.model.form, capDollars: value })),
    AskedEstimate: $ => {
      const plan = NewMatch.plan($.model.form)
      if (typeof plan === 'string') return $.evolve({ form: { ...$.model.form, error: plan } })

      return $.evolve({ form: { ...$.model.form, phase: 'estimating', error: '', note: '' } }).run(EstimateMatch.make({ plan }))
    },
    AskedDraft: $ => {
      const draft = NewMatch.draft($.model.form)
      if (typeof draft === 'string') return $.evolve({ form: { ...$.model.form, error: draft } })

      return $.evolve({ form: { ...$.model.form, phase: 'drafting' } }).run(DraftTasks.make({ draft }))
    },
    Drafted: ($, { skill, files }) => {
      const folder = files[0]?.replace(/\/[^/]*$/, '') ?? ''
      const note =
        files.length === 0
          ? `Nothing drafted for ${skill}: every task file already exists.`
          : `Drafted ${TextKit.plural({ count: files.length, one: 'task file' })} for ${skill} in ${folder}: read them, then estimate again.`
      return $.evolve({ form: { ...$.model.form, phase: 'idle', error: '', note } })
    },
    Estimated: ($, { estimate }) => $.evolve({ estimate, accepted: false, form: { ...$.model.form, phase: 'idle' } }),
    ToggledAccept: $ => $.evolve({ accepted: !$.model.accepted }),
    AskedPlay: $ => {
      const plan = NewMatch.plan($.model.form)
      const estimate = $.model.estimate
      // Only the estimate the person accepted, for the form exactly as it was estimated: any edit since cleared both.
      if (typeof plan === 'string' || estimate === null || !$.model.accepted || estimate.refusals.length > 0) return $.evolve({})

      return $.evolve({ form: { ...$.model.form, phase: 'running', error: '' } })
        .run(RememberLineup.make({ lineup: NewMatch.lineupOf($.model.form) }))
        .run(PlayMatch.make({ plan: { ...plan, acceptTotalMicros: estimate.totalMicros } }))
    },
    Played: ($, { match }) => $.evolve({ match, estimate: null, accepted: false, form: { ...$.model.form, open: false, phase: 'idle' } }).run(LoadArena.make()),
    FormFailed: ($, { message }) => $.evolve({ form: { ...$.model.form, phase: 'idle', error: message } }),
    LiveSeen: ($, { live }) => {
      const before = $.model.live
      const playing = live !== null && (live.phase === 'playing' || live.phase === 'judging')
      const next = $.evolve({ live, liveShown: playing ? live.key : $.model.liveShown })
      // The bell: a match this page watched just ended, so its card and the board read it (one started from a shell too).
      const ended = live !== null && live.phase === 'done' && before !== null && before.key === live.key && before.phase !== 'done'

      return ended ? next.run(LoadArena.make()) : next
    },
    DismissedLive: $ => $.evolve({ liveShown: '' }),
  },
  subscriptions: () => [Subscription.make('live', followLive)],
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
        model.live !== null && model.live.key === model.liveShown ? liveBoard(h, model, model.live) : [],
        model.form.open ? newMatch(h, model) : [],
        model.error === '' ? [] : PanelParts.error(h, { message: model.error, id: 'arena-error' }),
        !model.loaded
          ? PanelParts.loading(h, { label: 'Loading matches', rows: 3 })
          : model.match === null
            ? // A read that failed says so above: claiming nothing was played would be a second, false answer.
              model.error !== ''
              ? []
              : h.div.attr('data-arena-empty', '').children(
                  PanelParts.empty(h, {
                    icon: panelIcons.check,
                    title: 'No match yet.',
                    text: 'Press New match to play a skill against no skill or another one. From a shell: notre skill-bench estimate, then notre skill-bench run.',
                  }),
                )
            : h.div
                .class(styles.section)
                .children(
                  contestCard(h, model, model.match),
                  versusCard(h, model, model.match),
                  model.standings.length === 0 && model.boardAgent === '' ? [] : leaderboard(h, model),
                  matchList(h, model),
                ),
      ),
})

/** Skill arena on Effect UI: its reads go through the page's connection. */
export const Arena = ArenaNoDeps.pipe(
  Component.provide([LoadArena.layer, LoadBoard.layer, OpenMatch.layer, ReadRoutes.layer, EstimateMatch.layer, DraftTasks.layer, PlayMatch.layer]),
)

export default { component: Arena, events: IslandEvents } satisfies IslandModule
