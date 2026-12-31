import { Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { type StatusRow, StatusRows } from '@notrecode/runtime-contracts/status-rows'
import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { queryAnswers } from '@notrecode/web-plugin/query-answers'
import { Option, Schema, Stream } from 'effect'
import { ThreadGlyph } from './thread-glyph.ts'

/**
 * The threads over a folded sidebar's rail (`shell.rail-threads`, drawn by the layout's `railBelow`): the ones that run and
 * the ones that need the person — a question or an approval waiting, a last turn that failed — as one small tile each, so
 * folding the sidebar no longer hides both. Name and state stay readable without colour: every tile carries its thread's
 * first letter and its state mark, the shell's tip names the thread with what it does, and the button's own name says the
 * same for a screen reader.
 *
 * What it shows is what the thread list already knows: one read of `threads.atWork { includeFailed: true }` — the same
 * groups and words the status bar's "N running" list draws, the failed threads a folded sidebar has no list to show —
 * re-read on the run events the page already follows, never per tile and never on a timer of its own. A press opens the
 * thread; the last tile says how many the rail has no room for (`+8`) and opens the list.
 */

/** A thread the rail draws: its own mark (its first letter), what it does now, and the state mark beside it. */
export interface RailTile {
  readonly id: string
  readonly title: string
  /** What it does or waits for, in the thread list's own words (`Asks a question`, `The last turn failed`). */
  readonly detail: string
  /** The thread's own mark: the first letter of its title. */
  readonly initial: string
  /** The state `ThreadGlyph` draws for it. */
  readonly state: 'waiting' | 'failed' | 'working'
  /** What a press runs: the row's own command from `threads.atWork`, the one its row in the thread list runs. */
  readonly command: StatusRow['command']
}

/** The groups a folded rail shows, in the order it shows them: what needs the person, then what runs. */
const shownGroups = ['asks', 'failed', 'working'] as const

/** The state mark each of those groups draws (`ThreadGlyph.marks` says the words). */
const marks = { asks: 'waiting', failed: 'failed', working: 'working' } as const

/**
 * How many tiles the rail draws before its last one counts the rest: the layout bounds the box over a folded rail to five
 * 32 px rows (`styles.railBelow` in `@notrecode/docklayout/ui/view`), and one of them says `+8`.
 */
const shownTiles = 5

/** `Ana's thread` → `A`: a thread's own mark, as the palette and the thread list draw its initial. */
const initialOf = (title: string): string => {
  const first = [...title.trim()][0]
  return first === undefined ? '·' : first.toLocaleUpperCase()
}

/** What a folded rail draws: one tile per thread that runs or needs the person, and the count it has no room for. */
interface RailTiles {
  readonly tiles: ReadonlyArray<RailTile>
  readonly more: number
}

/**
 * The tiles a folded rail draws from the list's groups, and how many threads it has no room for (`more`): what needs the
 * person first, then what runs. Threads in line for a slot and threads that only wait are not drawn — nothing of them
 * needs the person and nothing of them moves.
 */
const tilesOf = (rows: StatusRows, tileRoom = shownTiles): RailTiles => {
  const drawn = rows.groups.flatMap(group => {
    const state = shownGroups.find(id => id === group.id)
    if (state === undefined) return []
    return group.rows.map((row): RailTile => ({
      id: row.id,
      title: row.title,
      detail: row.detail,
      initial: initialOf(row.title),
      state: marks[state],
      command: row.command,
    }))
  })
  // One tile of the room says how many the rail leaves out, so the list never takes the last row of the box.
  const room = drawn.length > tileRoom ? tileRoom - 1 : drawn.length
  return { tiles: drawn.slice(0, room), more: drawn.length - room }
}

export const RailThreadsMessage = UiSchema.TaggedEnum({
  /** The threads that run or need the person, `null` when the read failed: the rail then draws nothing, not a `0`. */
  Listed: { rows: Schema.NullOr(StatusRows) },
  Pressed: { command: Schema.NonEmptyString, input: Schema.Record(Schema.String, Schema.Json) },
})

const Model = Schema.Struct({ rows: Schema.NullOr(StatusRows) })

const styles = {
  // The rail's own column width, so every tile lands on the rail items' centre line. The hairline under the last tile is
  // the island's own: with nothing to draw, the island draws no root, so the rail gets no air and no line either.
  root: css.class({
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    gap: 0.25,
    paddingBottom: 0.5,
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
  }),
  tile: css.class({
    position: 'relative',
    display: 'grid',
    placeItems: 'center',
    boxSizing: 'border-box',
    width: '32px',
    height: '32px',
    padding: 0,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg-raised',
    color: 'fg-muted',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    '&:active': { backgroundColor: 'bg-active' },
    // A phone gets a 44 px finger target around the 32 px tile without growing the folded rail's 32 px rows.
    phone: { '&::after': { content: '""', position: 'absolute', inset: '-8px' } },
  }),
  // A thread's own mark: the first letter of its name, in the rail's small size.
  initial: css.class({ fontSize: '2xs', lineHeight: 'none', fontWeight: 'medium' }),
  // The state mark at the tile's corner, its own 8 px, so the letter keeps the middle.
  mark: css.class({ position: 'absolute', right: '1px', bottom: '1px' }),
  // The threads the rail has no room for: a count, as the rail's own + is a glyph.
  more: css.class({ fontSize: '3xs', lineHeight: 'none', color: 'fg-subtle' }),
}

const decodeRows = Schema.decodeUnknownOption(StatusRows)

/** One read of what runs or needs the person, re-read after the run events the page already watches. */
const listed = () =>
  queryAnswers({ operation: 'threads.atWork', input: { includeFailed: true }, watch: 'runs.watchLifecycle', watchSnapshot: false }).pipe(
    Stream.map(answer => RailThreadsMessage.Listed({ rows: answer === null ? null : Option.getOrNull(decodeRows(answer)) })),
  )

export const railThreadsComponent = Html.component({ name: 'RailThreads', model: Model, message: RailThreadsMessage, events: IslandEvents }).make({
  init: $ => $.set({ rows: null }),
  subscriptions: () => [Subscription.make('listed', listed())],
  update: {
    Listed: ($, { rows }) => $.set({ rows }),
    Pressed: ($, { command, input }) => $.emit(IslandEvents.RunCommand({ command, input })),
  },
  view: (h, model) => {
    const rows = model.rows
    if (rows === null) return h.span([])
    const { tiles, more } = tilesOf(rows)
    if (tiles.length === 0 && more === 0) return h.span([])
    return h.div
      .class(styles.root)
      .attr('data-rail-threads', '')
      .children(
        ...tiles.map(tile =>
          h.button
            .attr('type', 'button')
            .attr('data-rail-thread', tile.id)
            .class(styles.tile)
            .attr('aria-label', `${tile.title}: ${tile.detail}`)
            .attr('data-tip', `${tile.title} · ${tile.detail}`)
            .attr('data-tip-side', 'right')
            // The row's own command, never a second name for opening a thread; a row the list cannot open presses nothing.
            // The page's own prefix comes off, as every other island runs a row's command (`status-rows.ts`).
            .on('click', () =>
              tile.command === null
                ? undefined
                : RailThreadsMessage.Pressed({ command: tile.command.command.replace(/^page\./u, ''), input: tile.command.input }),
            )
            .children(
              h.span.class(styles.initial).attr('aria-hidden', 'true').children(tile.initial),
              h.span
                .class(ThreadGlyph.style, styles.mark)
                .attr('data-state', tile.state)
                .attr('data-mark', ThreadGlyph.marks[tile.state][0])
                .attr('aria-hidden', 'true'),
            ),
        ),
        more > 0 &&
          h.button
            .attr('type', 'button')
            .attr('data-rail-threads-more', '')
            .class(styles.tile)
            .attr('aria-label', `${String(more)} more threads`)
            .attr('data-tip', `${String(more)} more threads`)
            .attr('data-tip-side', 'right')
            .on('click', () => RailThreadsMessage.Pressed({ command: 'panel.open', input: { kind: 'threads' } }))
            .children(
              h.span
                .class(styles.more)
                .attr('aria-hidden', 'true')
                .children(`+${String(more)}`),
            ),
      )
  },
})

/** The tiles a folded rail draws, and the words it keeps for a screen reader: what the component renders, without a page. */
export class RailThreads {
  static readonly shown = shownTiles
  static readonly tiles = tilesOf
  static readonly initialOf = initialOf
}

export default { component: railThreadsComponent, events: IslandEvents } satisfies IslandModule
