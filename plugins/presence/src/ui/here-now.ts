import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html, HtmlSubscription } from '@effect/ui/html'
import { MenuTrigger, Popover } from '@effect/ui-kit'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { anchoredPanel } from '@notrecode/web-plugin/anchored-panel'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { KernelClient } from '@notrecode/web-plugin/client'
import { classes, phoneTargets, truncate } from '@notrecode/web-plugin/design'
import { deviceStore } from '@notrecode/web-plugin/device-store'
import { headerChip } from '@notrecode/web-plugin/header-chip'
import { iconMasks, isMask } from '@notrecode/web-plugin/icons'
import { Link } from '@notrecode/web-plugin/link'
import { Menu } from '@notrecode/web-plugin/menu'
import { shellChannel } from '@notrecode/web-plugin/shell-channel'
import { Effect, Schema, Stream } from 'effect'
import { Agents } from '../agents.ts'
import { AgentsChoice, type HereEntry, PresenceOverview, presenceOverview, presenceSetVisibility } from '../contracts.ts'
import { Here } from '../here.ts'
import { Avatar } from './avatar.ts'
import { AvatarPictures } from './avatar-pictures.ts'
import { PageReads } from './page-reads.ts'
import { LeftPerson, RecentlyLeft } from './recently-left.ts'
import { isGuestSubject } from '@notrecode/runtime-contracts/guests'

/**
 * "Here now" (plan §9 M17, D42, D45, D46): who else is where, after Live Share's participant list. A compact section under
 * the thread list (`sidebar.sections`) and, on a phone, a 44 px chip in the thread header (`thread.header.actions`, an
 * avatar stack and the count) that opens the same list in a bottom sheet. One module draws both: the header passes a
 * `threadId`, the sidebar none.
 *
 * A row press jumps: it opens the thread at their place (the message they read, the tool call an agent runs) and follows
 * no one. Following is the row's own small eye button (`data-follow-control`), and a second press on it stops (D42).
 * People on the reader's open thread come first, then the other active ones (they publish a place, or type), then the
 * idle ones (no place); agents fold into one row, "3 agents running", that opens on a press. At most `shownRows` rows,
 * then "+N". A guest wears a "guest" tag.
 *
 * The head's ⋯ menu is a shortcut to the reader's "Agents" setting (M21, also in Settings › Presence): grouped folds the
 * agents as above, all lists each on its own row, hidden has the server leave them out (one waiting for approval stays).
 *
 * It follows the page's one `presence.overview` stream, shared with the rows' avatars (the transport replays its last
 * answer), so it adds no server stream. The server already left out the reader, threads they cannot read and people who
 * hide where they are; nothing is drawn while nobody else is here. An agent is listed only while its run heartbeats a
 * lease (the overview's limit, README open item 6).
 */

/** The rows listed before "+N": the sidebar is the thread list's first. */
export const shownRows = 5

/** The phone width: the header chip draws only here, where the sidebar is a drawer away. */
export const narrowQuery = '(max-width: 767px)'

/** The faces the header chip stacks before its count. */
const chipFaces = 3

const Intent = Schema.optionalKey(Schema.Literals(['current', 'newTab', 'split']))

export const HereNowMessage = UiSchema.TaggedEnum({
  /** The island's params: the thread header passes a `threadId`, the sidebar none. */
  Placed: { header: Schema.Boolean, thread: Schema.optionalKey(Schema.String) },
  /** The page's overview changed. */
  Received: { overview: PresenceOverview },
  /** `participants.resolve` named the faces' colours (cobalt, green, ink) and their pictures' hashes (M20). */
  Colored: { colors: Schema.Record(Schema.String, Schema.String), avatars: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)) },
  /** One picture was read (`''`: it could not be, the initials stay). */
  Pictured: { hash: Schema.String, url: Schema.String },
  /** One of the people drawn may have a new picture (M44): resolve them again. */
  FacesChanged: {},
  Toggled: {},
  /** "+N" was pressed (or "Show fewer"): every row, or the first `shownRows` again. */
  ToggledMore: {},
  /** The agents' row was pressed: its agents unfold under it, or fold back. */
  ToggledAgents: {},
  WidthChanged: { narrow: Schema.Boolean },
  ReceivedActive: { thread: Schema.String },
  FollowingChanged: { participant: Schema.String },
  /** A row was pressed: open the thread at their place, following no one. */
  PressedRow: {
    thread: Schema.String,
    title: Schema.String,
    messageId: Schema.optionalKey(Schema.String),
    callId: Schema.optionalKey(Schema.String),
    intent: Intent,
  },
  /** A row's eye was pressed: open their thread and follow them, or stop following the one followed. */
  PressedFollow: { thread: Schema.String, title: Schema.String, participant: Schema.String, follow: Schema.String, name: Schema.String },
  SheetOpened: {},
  SheetClosed: {},
  /** The head's ⋯ was pressed: the "Agents" menu opens, or closes. */
  AgentsMenuToggled: {},
  AgentsMenuClosed: {},
  /** A choice of the "Agents" menu: drawn at once, then stored for the reader on the server. */
  PickedAgents: { agents: AgentsChoice },
  /** The server's answer to a pick: the choice it holds now. */
  AgentsSaved: { agents: AgentsChoice },
  /** Recently left (M22): who left lately, as the page remembers them, and the time. */
  LeftChanged: { left: Schema.Array(LeftPerson), now: Schema.Number },
  LeftTicked: { now: Schema.Number },
})
export type HereNowMessage = typeof HereNowMessage.Type

const Model = Schema.Struct({
  /** This island's number on the page: its ids are its own, the sidebar's and the header's both drawn. */
  instance: Schema.Number,
  header: Schema.Boolean,
  /** The thread whose header draws the chip (`''` in the sidebar): its own people are the watching stack's. */
  thread: Schema.String,
  overview: Schema.NullOr(PresenceOverview),
  colors: Schema.Record(Schema.String, Schema.String),
  asked: Schema.Array(Schema.String),
  /** Each face's picture hash, and each picture's URL by hash (`''` while it loads or once it failed). */
  avatars: Schema.Record(Schema.String, Schema.String),
  pictures: Schema.Record(Schema.String, Schema.String),
  collapsed: Schema.Boolean,
  narrow: Schema.Boolean,
  more: Schema.Boolean,
  agentsOpen: Schema.Boolean,
  sheetOpen: Schema.Boolean,
  active: Schema.String,
  following: Schema.String,
  /** How the reader wants agents shown: the overview's word for it, or the one just picked. */
  agents: AgentsChoice,
  agentsMenu: Schema.Boolean,
  /** Recently left (M22): the page's memory, and the clock its "left 4m ago" reads. */
  left: Schema.Array(LeftPerson),
  now: Schema.Number,
})
type Model = typeof Model.Type

/** Each drawn island takes the next number (`canvas.ts`'s ids): two on one page never share an `id`. */
let instances = 0

/** Whether this device folded the section: kept with the thread list's own folds. */
const foldedStore = deviceStore('notrecode.presence.here-now-folded', Schema.Boolean, false)

export const RememberHereNowFolded = Command.make('RememberHereNowFolded', { args: { folded: Schema.Boolean } }, ({ folded }) =>
  Effect.sync(() => foldedStore.write(folded)).pipe(Effect.as(Component.noop)),
)

/** Where the island is drawn, read once: a thread header passes its thread, the sidebar nothing. */
export class Configure extends Command.Service<Configure>()('presence-here-now/Configure', { args: {}, success: HereNowMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const params = yield* IslandParams

      const thread = params.threadId ?? ''
      return () => Effect.succeed(HereNowMessage.Placed({ header: thread !== '', thread }))
    }),
  )
}

/** The colours of the faces named here; a profile with none, or a refused read, leaves the quiet grey. */
export class ResolveColors extends Command.Service<ResolveColors>()('presence-here-now/ResolveColors', {
  args: { ids: Schema.Array(Schema.String) },
  success: HereNowMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ ids }) => AvatarPictures.resolve(client, ids).pipe(Effect.map(HereNowMessage.Colored))
    }),
  )
}

/** One face's picture, read once for the whole page (`avatar-pictures.ts`). */
export class LoadPicture extends Command.Service<LoadPicture>()('presence-here-now/LoadPicture', {
  args: { hash: Schema.String },
  success: HereNowMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ hash }) => AvatarPictures.load(client, hash).pipe(Effect.map(url => HereNowMessage.Pictured({ hash, url })))
    }),
  )
}

/** Stores the reader's "Agents" choice; a refused write answers the choice it had, so the menu shows what holds. */
export class SetAgents extends Command.Service<SetAgents>()('presence-here-now/SetAgents', {
  args: { agents: AgentsChoice, previous: AgentsChoice },
  success: HereNowMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ agents, previous }) =>
        client.invoke(presenceSetVisibility, { agents }).pipe(
          Effect.match({
            onSuccess: answer => HereNowMessage.AgentsSaved({ agents: answer.agents }),
            onFailure: () => HereNowMessage.AgentsSaved({ agents: previous }),
          }),
        )
    }),
  )
}

/** The page's one overview (the rows follow the same one): snapshots only, so a section drawn late takes the last one. */
const overview = Stream.unwrap(KernelClient.use(client => Effect.succeed(client.stream(presenceOverview, {}, { replay: true })))).pipe(
  Stream.map(answer => HereNowMessage.Received({ overview: answer })),
  // Presence is the quietest part of the page (D20): a refused or broken stream leaves the section empty, never an error.
  Stream.catchCause(() => Stream.empty),
)

const styles = {
  section: css.class({ display: 'flex', flexDirection: 'column', gap: 'px', margin: 0, padding: 0 }),
  // The thread list's section head: quiet, small, a chevron and a count.
  head: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    width: '100%',
    minHeight: '24px',
    paddingInline: 1.25,
    paddingBlock: 0.25,
    border: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-subtle',
    font: 'inherit',
    fontSize: 'xs',
    fontWeight: 'medium',
    textAlign: 'left',
    cursor: 'pointer',
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '-2px' },
    phone: { minHeight: '44px' },
  }),
  // The head: the fold button, then the ⋯ shortcut at its end.
  headRow: css.class({ display: 'flex', alignItems: 'center', gap: 0.25, minWidth: 0 }),
  // The ⋯: as quiet as the count, the 44 px target on touch.
  menuButton: css.class({
    display: 'inline-flex',
    flex: 'none',
    alignItems: 'center',
    justifyContent: 'center',
    boxSizing: 'border-box',
    width: '24px',
    height: '24px',
    padding: 0,
    border: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-subtle',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '-2px' },
    '&[aria-expanded="true"]': { backgroundColor: 'bg-active', color: 'fg' },
    touch: { width: '44px', height: '44px' },
    phone: { width: '44px', height: '44px' },
  }),
  dots: css.class({ width: '14px', height: '14px' }),
  menuPositioner: css.class({ margin: 0, padding: 0, border: 0, backgroundColor: 'transparent', overflow: 'visible', outline: 'none' }),
  menuPopup: css.class({
    minWidth: '200px',
    maxWidth: '260px',
    padding: 0.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    backgroundColor: 'bg-raised',
    color: 'fg',
    boxShadow: 'popover',
    fontSize: 'sm',
    outline: 'none',
  }),
  menuLabel: css.class({ paddingInline: 1, paddingBlock: 0.5, color: 'fg-subtle', fontSize: 'xs', fontWeight: 'medium' }),
  menuItem: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    minHeight: '32px',
    paddingInline: 1,
    borderRadius: 'sm',
    cursor: 'pointer',
    outline: 'none',
    '&[data-highlighted]': { backgroundColor: 'bg-hover' },
    touch: { minHeight: '44px' },
    phone: { minHeight: '44px' },
  }),
  check: css.class({ display: 'inline-block', width: '2ch', flex: 'none', color: 'fg-muted' }),
  menuHelp: css.class({ margin: 0, paddingInline: 1, paddingBlock: 0.5, color: 'fg-subtle', fontSize: 'xs' }),
  chevron: css.class({ flex: 'none', transitionProperty: 'transform', transitionDuration: 'fast', transitionTimingFunction: 'out' }),
  chevronOpen: css.class({ transform: 'rotate(90deg)' }),
  label: css.class({ flex: 1, minWidth: 0 }),
  count: css.class({
    flex: 'none',
    minWidth: '18px',
    paddingInline: 0.75,
    borderRadius: 'full',
    backgroundColor: 'bg-hover',
    color: 'fg-muted',
    textAlign: 'center',
    fontVariantNumeric: 'tabular-nums',
  }),
  rows: css.class({ display: 'flex', flexDirection: 'column', gap: 'px', margin: 0, padding: 0, listStyle: 'none' }),
  nested: css.class({ paddingLeft: 2 }),
  entry: css.class({ display: 'flex', alignItems: 'center', gap: 0.25, minWidth: 0 }),
  // A row is 30 px on a desktop (Live Share's, Linear's sidebar rows) and the 44 px target on touch.
  pressable: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    minWidth: 0,
    boxSizing: 'border-box',
    minHeight: '30px',
    paddingInline: 1.25,
    paddingBlock: 0,
    border: 0,
    borderRadius: 'md',
    backgroundColor: 'transparent',
    color: 'inherit',
    font: 'inherit',
    fontSize: 'sm',
    textAlign: 'left',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover' },
    _focusVisible: { backgroundColor: 'bg-hover', outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '-2px' },
    touch: { minHeight: '44px' },
    phone: { minHeight: '44px' },
  }),
  row: css.class({ flex: 1, '&[aria-current="true"]': { color: 'fg' } }),
  name: css.class({ flex: '0 1 auto', minWidth: '3ch' }),
  detail: css.class({ flex: '1 1 0', minWidth: 0, color: 'fg-subtle', fontSize: 'xs' }),
  guest: css.class({
    flex: 'none',
    paddingInline: 0.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'sm',
    color: 'fg-muted',
    fontSize: '2xs',
    lineHeight: 'snug',
  }),
  // The eye: a small quiet square on a desktop, the 44 px target on touch, filled while it follows.
  follow: css.class({
    display: 'inline-flex',
    flex: 'none',
    alignItems: 'center',
    justifyContent: 'center',
    boxSizing: 'border-box',
    width: '26px',
    height: '26px',
    padding: 0,
    border: 0,
    borderRadius: 'md',
    backgroundColor: 'transparent',
    color: 'fg-subtle',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '-2px' },
    '&[aria-pressed="true"]': { backgroundColor: 'bg-active', color: 'fg' },
    touch: { width: '44px', height: '44px' },
    phone: { width: '44px', height: '44px' },
  }),
  eye: css.class({ width: '14px', height: '14px' }),
  faces: css.class({ display: 'inline-flex', flex: 'none', alignItems: 'center' }),
  more: css.class({ marginBlock: 0.25, marginInline: 1.25, color: 'fg-subtle', fontSize: 'xs' }),
  overflow: css.class({ color: 'fg-muted', fontSize: 'xs' }),
  chip: css.class({ gap: 0.5, fontVariantNumeric: 'tabular-nums' }),
  sheetBody: css.class({ gap: 0, paddingInline: 1, paddingBlock: 1 }),
  /** Recently left (M22): the row's look, dimmed, and no press. */
  left: css.class({ display: 'flex', alignItems: 'center', gap: 1, minWidth: 0, minHeight: '30px', paddingInline: 1.25, fontSize: 'sm', opacity: 0.4 }),
  leftTime: css.class({ flex: 'none', color: 'fg-subtle', fontSize: 'xs', whiteSpace: 'nowrap' }),
}

const Def = Html.component({ name: 'PresenceHereNow', model: Model, message: HereNowMessage, events: IslandEvents })

/** One person or agent listed: the entry, and what the order and a jump read. */
interface Row extends HereEntry {
  /** The message they read, or the tool call an agent runs: where a jump lands. */
  readonly messageId: string | null
  readonly callId: string | null
  /** They publish a place or type: listed before the idle ones. */
  readonly busy: boolean
  readonly guest: boolean
}

/** A line of the list: someone, or the agents folded into one row. */
type Line = { readonly _tag: 'Someone'; readonly row: Row } | { readonly _tag: 'Agents'; readonly rows: ReadonlyArray<Row> }

/** A guest's participant id: an invitation's or a bridged chat poster's (`isGuestSubject`). */
const isGuest = isGuestSubject

/** Each face of the overview as a row: the page's open thread names a message by its place, any other `reading`. */
const rowsOf = (model: Model): ReadonlyArray<Row> =>
  (model.overview?.threads ?? []).flatMap(thread =>
    // A pick of Hidden draws at once, before the server's next overview leaves the agents out (one waiting stays).
    thread.watchers
      .filter(watcher => model.agents !== 'hidden' || watcher.kind !== 'agent' || watcher.activity === 'waiting-approval')
      .map((watcher): Row => {
        const focus = watcher.focus ?? null
        const anchor = focus?.anchor ?? null
        return {
          participant: watcher.participant,
          kind: watcher.kind,
          name: Here.nameOf(watcher),
          agent: watcher.agent,
          thread: thread.thread,
          title: thread.title ?? thread.thread,
          place: Here.placeOf(watcher, thread.thread === model.active ? PageReads.messagePlace : () => 'reading'),
          follow: Here.followOf(watcher),
          messageId: focus?.panel === 'thread' ? anchor : null,
          callId: focus?.panel === 'tool' ? anchor : null,
          busy: focus !== null || watcher.typing === true,
          guest: isGuest(watcher.participant),
        }
      }),
  )

/**
 * The list's lines in order: people on the open thread, then the other active ones, then agents (one row past one), then
 * the idle ones. Each keeps the overview's order (the thread seen last first, then its faces seen last first).
 */
const linesOf = (model: Model): ReadonlyArray<Line> => {
  const rows = rowsOf(model)
  const people = rows.filter(row => row.kind !== 'agent')
  const agents = rows.filter(row => row.kind === 'agent')
  const someone = (row: Row): Line => ({ _tag: 'Someone', row })
  const here = people.filter(row => row.thread === model.active)
  const elsewhere = people.filter(row => row.thread !== model.active)
  // Grouped (the default) folds two agents or more into one row; all lists each. Hidden ones never reach the page.
  const folded: ReadonlyArray<Line> = model.agents === 'grouped' && agents.length > 1 ? [{ _tag: 'Agents', rows: agents }] : agents.map(someone)
  return [...here.map(someone), ...elsewhere.filter(row => row.busy).map(someone), ...folded, ...elsewhere.filter(row => !row.busy).map(someone)]
}

/** How many people a line holds. */
const sizeOf = (line: Line) => (line._tag === 'Agents' ? line.rows.length : 1)

/** The faces the overview capped on each thread: they count, and are named per thread, but have no row. */
const cappedOf = (model: Model) =>
  (model.overview?.threads ?? []).flatMap(row => {
    const extra = row.watching - row.watchers.length
    return extra > 0 ? [{ thread: row.thread, title: row.title ?? row.thread, extra }] : []
  })

/** The people Here now draws, for `AvatarPictures.changes`. */
const herePeople = (model: Model) => AvatarPictures.people((model.overview?.threads ?? []).flatMap(row => row.watchers))

/** Each id not asked yet, and the list of the ones asked. */
const unasked = (model: Model, overview: PresenceOverview) =>
  Avatar.unasked(
    overview.threads.flatMap(row => row.watchers),
    model.asked,
  )

const ids = (model: Model) => {
  const of = (part: string) => `here-now-${part}-${String(model.instance)}`
  return {
    head: of('head'),
    rows: of('rows'),
    chip: of('chip'),
    sheet: of('sheet'),
    sheetTitle: of('sheet-title'),
    agents: of('agents'),
    menu: of('agents-menu'),
    menuTrigger: of('agents-menu-trigger'),
  }
}

const face = Def.fragment((h, model: Model, entry: Pick<Row, 'participant' | 'kind' | 'name' | 'agent'>, stacked: boolean) => {
  const glyph = entry.agent?.glyph ?? ''
  const agent = entry.kind === 'agent'
  const look = { participant: entry.participant, kind: entry.kind, name: entry.name, agent: entry.agent }
  const url = AvatarPictures.urlOf(model, look)
  return h.span
    .attr('data-color', model.colors[entry.participant] ?? '')
    .attr('data-photo', url === '' ? undefined : 'on')
    .attr('data-shape', agent ? 'square' : 'circle')
    .attr('data-agent-identity', entry.agent?.identity)
    .attr('aria-hidden', 'true')
    .class(
      classes(
        Avatar.styles.avatar,
        Avatar.styles.size.row,
        agent && Avatar.styles.agentShape,
        stacked && Avatar.styles.stacked,
        Avatar.fillOf(look, model.colors[entry.participant]),
      ),
    )
    .children(
      isMask(glyph)
        ? h.span.class(classes(iconMasks[glyph], Avatar.styles.glyph.row)).attr('data-glyph', glyph)
        : entry.agent === null
          ? Avatar.initialsAt(look, 'row')
          : Avatar.agentLetter(entry.agent),
      ...Avatar.photo(h, look, url, 'row'),
    )
})

/**
 * Whether the page follows this row's one: an agent followed by its identity is followed from one thread (M38), the
 * open one the follow keeps it in, so its rows in other threads are not followed and their eye follows it there.
 */
const followsRow = (model: Pick<Model, 'following' | 'active'>, follow: string, thread: string) =>
  model.following === follow && (!Here.followsAgent(follow) || thread === model.active)

const entryRow = Def.fragment((h, model: Model, entry: Row) => {
  const followed = followsRow(model, entry.follow, entry.thread)
  const current = entry.thread === model.active
  return h.li
    .key(`${entry.thread}/${entry.participant}`)
    .class(styles.entry)
    .attr('data-here', entry.follow)
    .attr('data-here-thread', entry.thread)
    .children(
      // The row is the jump (Live Share's participant row): their thread, at their message or tool call; never a follow.
      Link.on(
        h.button
          .attr('type', 'button')
          .attr('data-part', 'here-row')
          .attr('aria-current', current ? 'true' : undefined)
          .attr('aria-label', `Go to ${entry.name}${entry.guest ? ' (guest)' : ''} on ${entry.title}, ${entry.place}`)
          .class(classes(styles.pressable, styles.row)),
        {
          as: 'button',
          activate: intent =>
            HereNowMessage.PressedRow({
              thread: entry.thread,
              title: entry.title,
              ...(entry.messageId === null ? {} : { messageId: entry.messageId }),
              ...(entry.callId === null ? {} : { callId: entry.callId }),
              intent,
            }),
        },
      ).children(
        face(h, model, entry, false),
        h.span.class(classes(styles.name, truncate)).attr('data-part', 'here-name').children(entry.name),
        entry.guest && h.span.class(styles.guest).attr('data-part', 'here-guest').children('guest'),
        h.span
          .class(classes(styles.detail, truncate))
          .children(h.span.attr('data-part', 'here-thread').children(entry.title), ' · ', h.span.attr('data-part', 'here-place').children(entry.place)),
      ),
      h.button
        .attr('type', 'button')
        .attr('data-follow-control', '')
        .attr('data-part', 'here-follow')
        .attr('aria-pressed', String(followed))
        .attr('aria-label', followed ? `Stop following ${entry.name}` : `Follow ${entry.name}`)
        .attr('data-tip', followed ? 'Stop following' : 'Follow')
        .class(styles.follow)
        .on('click', () =>
          HereNowMessage.PressedFollow({
            thread: entry.thread,
            title: entry.title,
            participant: entry.participant,
            follow: entry.follow,
            name: entry.name,
          }),
        )
        .children(h.span.class(classes(iconMasks.eye, styles.eye)).attr('aria-hidden', 'true')),
    )
})

const agentsRow = Def.fragment((h, model: Model, rows: ReadonlyArray<Row>) => {
  const words = `${String(rows.length)} agents running`
  return h.li
    .key('agents')
    .class(styles.rows)
    .attr('data-here', 'agents')
    .children(
      h.button
        .attr('type', 'button')
        .attr('data-part', 'here-agents')
        .attr('aria-expanded', String(model.agentsOpen))
        .attr('aria-controls', ids(model).agents)
        .class(classes(styles.pressable, styles.row))
        .on('click', () => HereNowMessage.ToggledAgents())
        .children(
          h.span.class(styles.faces).children(...rows.slice(0, chipFaces).map((row, index) => face(h, model, row, index > 0))),
          h.span.class(classes(styles.name, truncate)).children(words),
          h.span.class(classes(iconMasks.chevron, styles.chevron, model.agentsOpen && styles.chevronOpen)).attr('aria-hidden', 'true'),
        ),
      model.agentsOpen &&
        h.ul
          .attr('id', ids(model).agents)
          .class(classes(styles.rows, styles.nested))
          .children(...rows.map(row => entryRow(h, model, row))),
    )
})

/** The ones who left lately (M22) drawn under the list, at most this many: a trace, not a second list. */
const leftRows = 3

/** Who left lately, to draw: persons only, the latest first, none the overview names again. */
const leftOf = (model: Model) => {
  const here = new Set(rowsOf(model).map(row => row.participant))
  return RecentlyLeft.shownAt(model.left, model.now)
    .filter(person => !here.has(person.participant))
    .slice(0, leftRows)
}

const leftRow = Def.fragment((h, model: Model, person: LeftPerson) =>
  h.li
    .key(`left/${person.participant}`)
    .class(styles.left)
    .attr('data-part', 'here-left')
    .attr('data-left', person.participant)
    .children(
      face(h, model, { participant: person.participant, kind: 'human', name: person.name ?? person.participant, agent: null }, false),
      h.span
        .class(classes(styles.name, truncate))
        .attr('data-part', 'here-name')
        .children(person.name ?? person.participant),
      h.span.class(classes(styles.detail, truncate)).children(person.title),
      // The when outlasts the where in a narrow sidebar: the title gives way first.
      h.span
        .class(styles.leftTime)
        .attr('data-part', 'here-left-time')
        .children(RecentlyLeft.ago(model.now - person.at)),
    ),
)

/** The list itself, the section's and the sheet's: at most `shownRows` lines, then "+N". */
const listOf = Def.fragment((h, model: Model) => {
  const lines = linesOf(model)
  const capped = cappedOf(model)
  const hidden = lines.slice(shownRows)
  const cut = !model.more && hidden.length > 0
  const shown = cut ? lines.slice(0, shownRows) : lines
  const left = hidden.reduce(
    (sum, line) => sum + sizeOf(line),
    capped.reduce((sum, row) => sum + row.extra, 0),
  )
  return h.ul
    .attr('id', ids(model).rows)
    .class(styles.rows)
    .children(
      ...shown.map(line => (line._tag === 'Agents' ? agentsRow(h, model, line.rows) : entryRow(h, model, line.row))),
      ...(cut
        ? [
            h.li.key('overflow').children(
              h.button
                .attr('type', 'button')
                .attr('data-part', 'here-overflow')
                .attr('aria-expanded', 'false')
                .attr('aria-label', `Show ${String(left)} more`)
                .class(classes(styles.pressable, styles.overflow))
                .on('click', () => HereNowMessage.ToggledMore())
                .children(`+${String(left)}`),
            ),
          ]
        : [
            ...capped.map(row =>
              h.li
                .key(`more/${row.thread}`)
                .class(styles.more)
                .attr('data-part', 'here-more')
                .children(`+${String(row.extra)} more on ${row.title}`),
            ),
            ...(model.more && hidden.length > 0
              ? [
                  h.li.key('fewer').children(
                    h.button
                      .attr('type', 'button')
                      .attr('data-part', 'here-fewer')
                      .attr('aria-expanded', 'true')
                      .class(classes(styles.pressable, styles.overflow))
                      .on('click', () => HereNowMessage.ToggledMore())
                      .children('Show fewer'),
                  ),
                ]
              : []),
          ]),
      ...leftOf(model).map(person => leftRow(h, model, person)),
    )
})

/** The head's ⋯: the reader's "Agents" choice, the same three as Settings › Presence. */
const agentsMenu = Def.fragment((h, model: Model) => {
  const { menu, menuTrigger } = ids(model)
  return h.span.attr('data-here-now', 'agents-menu').children(
    MenuTrigger(h, {
      element: h.button
        .attr('id', menuTrigger)
        .attr('type', 'button')
        .attr('data-part', 'here-agents-menu')
        .attr('data-final-focus', menu)
        .attr('aria-label', 'Here now options')
        .attr('data-tip', 'Agents: grouped, all or hidden')
        .class(styles.menuButton),
      props: { open: model.agentsMenu, popupId: menu },
      onPress: HereNowMessage.AgentsMenuToggled(),
    }).children(h.span.class(classes(iconMasks.dots, styles.dots)).attr('aria-hidden', 'true')),
    Menu(h, {
      key: 'here-agents',
      props: { open: model.agentsMenu, id: menu, triggerId: menuTrigger, side: 'bottom', align: 'end', items: Agents.choices },
      onEmit: {
        Picked: ({ value }) => {
          const picked = Agents.choices.find(choice => choice.value === value)
          return picked === undefined ? undefined : HereNowMessage.PickedAgents({ agents: picked.value })
        },
        RequestedClose: ({ reason }) => (reason === 'item-press' ? undefined : HereNowMessage.AgentsMenuClosed()),
        Highlighted: () => undefined,
        RequestedQuery: () => undefined,
        Settled: () => undefined,
        RequestedOpen: () => undefined,
      },
      view: parts =>
        parts.positioner(h.div.class(styles.menuPositioner)).children(
          parts
            .popup(h.div.class(styles.menuPopup))
            .attr('aria-label', 'Agents')
            .children(
              h.div.class(styles.menuLabel).attr('aria-hidden', 'true').children('Agents'),
              ...Agents.choices.map(choice =>
                parts
                  .item({ element: h.div, value: choice.value })
                  .class(styles.menuItem)
                  .attr('data-agents-choice', choice.value)
                  .attr('role', 'menuitemradio')
                  .attr('aria-checked', String(model.agents === choice.value))
                  .children(
                    h.span
                      .class(styles.check)
                      .attr('aria-hidden', 'true')
                      .children(model.agents === choice.value ? '✓' : ''),
                    choice.label,
                  ),
              ),
              h.p.class(styles.menuHelp).children(Agents.help),
            ),
        ),
    }),
  )
})

/** The phone's header chip: the stack and the count, opening the list in a bottom sheet (the Share sheet's). */
const chipView = Def.fragment((h, model: Model, total: number) => {
  const { chip, sheet, sheetTitle } = ids(model)
  const faces = rowsOf(model).slice(0, chipFaces)
  return Popover(h, {
    key: 'here-now-sheet',
    props: { open: model.sheetOpen, id: sheet, triggerId: chip, side: 'bottom', align: 'end', sideOffset: 4, collisionPadding: 8 },
    onEmit: {
      RequestedOpen: () => HereNowMessage.SheetOpened(),
      RequestedClose: () => HereNowMessage.SheetClosed(),
      Settled: () => undefined,
    },
    view: popover => {
      const portal = popover.portal(h.dialog)
      return h.span.attr('data-here-now', 'chip').children(
        popover.trigger({
          element: h.button
            .attr('type', 'button')
            .attr('id', chip)
            .attr('data-part', 'here-chip')
            .attr('aria-label', `Here now: ${String(total)} ${total === 1 ? 'other' : 'others'}`)
            .attr('aria-expanded', String(model.sheetOpen))
            .class(classes(headerChip.chip, styles.chip))
            .children(
              h.span.class(styles.faces).children(...faces.map((row, index) => face(h, model, row, index > 0))),
              h.span.attr('data-part', 'here-count').children(String(total)),
            ),
        }),
        !(portal === undefined || !model.sheetOpen) &&
          portal.children(
            popover.backdrop(h.div.class(anchoredPanel.layer)),
            popover.positioner(h.div).children(
              popover
                .popup(h.div.class(classes(anchoredPanel.popup, phoneTargets)))
                .attr('data-here-now', 'sheet')
                .attr('aria-labelledby', sheetTitle)
                .children(
                  h.div.class(anchoredPanel.header).children(
                    h.h2.attr('id', sheetTitle).class(anchoredPanel.title).children('Here now'),
                    h.button
                      .attr('type', 'button')
                      .attr('data-part', 'here-sheet-close')
                      .attr('aria-label', 'Close')
                      .attr('data-tip', 'Close')
                      .class(buttonClasses.iconSm)
                      .on('click', () => HereNowMessage.SheetClosed())
                      .children(h.span.class(iconMasks.close).attr('aria-hidden', 'true')),
                  ),
                  h.div.class(classes(anchoredPanel.body, styles.sheetBody)).children(listOf(h, model)),
                ),
            ),
          ),
      )
    },
  })
})

const opened = (thread: string, title: string, intent: 'current' | 'newTab' | 'split') =>
  IslandEvents.RunCommand(Link.command({ command: 'thread.open', input: { threadId: thread, title } }, intent))

export const HereNowNoDeps = Def.make({
  init: $ =>
    $.set({
      instance: ++instances,
      header: false,
      thread: '',
      overview: null,
      colors: {},
      asked: [],
      avatars: {},
      pictures: {},
      collapsed: foldedStore.read(),
      narrow: false,
      more: false,
      agentsOpen: false,
      sheetOpen: false,
      active: shellChannel.current().activeThreadId,
      following: PageReads.followingNow(),
      agents: 'grouped',
      agentsMenu: false,
      left: [],
      now: 0,
    }).run(Configure.make()),
  update: {
    Placed: ($, { header, thread }) => $.evolve({ header, thread: thread ?? '' }),
    Received: ($, { overview }) => {
      const colors = unasked($.model, overview)
      return $.evolve({ overview, asked: colors.asked, agents: overview.agents ?? $.model.agents }).run(
        ...(colors.ids.length === 0 ? [] : [ResolveColors.make({ ids: colors.ids })]),
      )
    },
    Colored: ($, { colors, avatars }) => {
      const next = AvatarPictures.unloaded($.model, avatars ?? {}, Object.keys(colors))
      return $.evolve({ colors: { ...$.model.colors, ...colors }, avatars: next.avatars, pictures: next.pictures }).run(
        ...next.hashes.map(hash => LoadPicture.make({ hash })),
      )
    },
    Pictured: ($, { hash, url }) => $.evolve({ pictures: { ...$.model.pictures, [hash]: url } }),
    FacesChanged: $ => {
      const people = herePeople($.model)
      return people === '' ? $ : $.run(ResolveColors.make({ ids: people.split(',') }))
    },
    Toggled: $ => $.evolve({ collapsed: !$.model.collapsed }).run(RememberHereNowFolded.make({ folded: !$.model.collapsed })),
    ToggledMore: $ => $.evolve({ more: !$.model.more }),
    ToggledAgents: $ => $.evolve({ agentsOpen: !$.model.agentsOpen }),
    WidthChanged: ($, { narrow }) => $.evolve({ narrow, sheetOpen: narrow && $.model.sheetOpen }),
    ReceivedActive: ($, { thread }) => $.evolve({ active: thread }),
    FollowingChanged: ($, { participant }) => $.evolve({ following: participant }),
    // A jump: the thread, then (in this tab) the message or tool call they are on. No follow: the eye is for that.
    PressedRow: ($, { thread, title, messageId, callId, intent }) => {
      const where = intent ?? 'current'
      const closed = $.evolve({ sheetOpen: false })
      // The reveal names the focused thread's message: only the same tab reveals (the Deliverables' jump).
      if (where !== 'current') return closed.emit(opened(thread, title, where))
      if (messageId !== undefined)
        return closed.emit(opened(thread, title, where), IslandEvents.RunCommand({ command: 'timeline.message.reveal', input: { messageId } }))
      if (callId !== undefined)
        return closed.emit(opened(thread, title, where), IslandEvents.RunCommand({ command: 'timeline.tool.reveal', input: { callId } }))
      return closed.emit(opened(thread, title, where))
    },
    // Open their thread at once, then follow them from there in their colour for the frame (read by their participant:
    // an agent is followed by its identity from that thread, M38, or by its run, but coloured as itself). The one
    // already followed stops (D42).
    PressedFollow: ($, { thread, title, participant, follow, name }) => {
      const closed = $.evolve({ sheetOpen: false })
      if (followsRow($.model, follow, thread)) return closed.emit(IslandEvents.RunCommand({ command: 'presence.unfollow', input: {} }))
      const color = $.model.colors[participant]
      const placed = Here.followsAgent(follow) ? { participant: follow, name, thread } : { participant: follow, name }
      return closed.emit(
        opened(thread, title, 'current'),
        IslandEvents.RunCommand({ command: 'presence.follow', input: color === undefined ? placed : { ...placed, color } }),
      )
    },
    SheetOpened: $ => $.evolve({ sheetOpen: true }),
    SheetClosed: $ => $.evolve({ sheetOpen: false }),
    AgentsMenuToggled: $ => $.evolve({ agentsMenu: !$.model.agentsMenu }),
    AgentsMenuClosed: $ => $.evolve({ agentsMenu: false }),
    PickedAgents: ($, { agents }) => $.evolve({ agents, agentsMenu: false, agentsOpen: false }).run(SetAgents.make({ agents, previous: $.model.agents })),
    AgentsSaved: ($, { agents }) => $.evolve({ agents }),
    LeftChanged: ($, { left, now }) => $.evolve({ left, now }),
    LeftTicked: ($, { now }) => $.evolve({ now }),
  },
  subscriptions: ({ model }) => [
    Subscription.make('presence-here', overview),
    // The faces were resolved once; a picture changed since redraws with no reload (M44).
    herePeople(model) !== '' && Subscription.make('presence-faces', herePeople(model), ids => AvatarPictures.changes(ids, HereNowMessage.FacesChanged())),
    Subscription.make('shell', shellChannel.changes.pipe(Stream.map(snapshot => HereNowMessage.ReceivedActive({ thread: snapshot.activeThreadId })))),
    Subscription.make('following', PageReads.followingChanges.pipe(Stream.map(participant => HereNowMessage.FollowingChanged({ participant })))),
    HtmlSubscription.onMediaQuery(narrowQuery, narrow => HereNowMessage.WidthChanged({ narrow })),
    // Recently left (M22): the page's memory, and a coarse clock only while a "left 4m ago" is drawn.
    Subscription.make('presence-left', RecentlyLeft.changes.pipe(Stream.map(({ left, now }) => HereNowMessage.LeftChanged({ left, now })))),
    leftOf(model).length > 0 && Subscription.make('presence-left-tick', RecentlyLeft.ticks.pipe(Stream.map(now => HereNowMessage.LeftTicked({ now })))),
  ],
  view: (h, model) => {
    const people = rowsOf(model).length
    // The overview caps each thread's faces: the count says everyone here, the "+N more" ones included.
    const total = cappedOf(model).reduce((sum, row) => sum + row.extra, people)
    if (model.header) {
      // The watching stack beside the chip already draws this thread's own people: on a 390 px bar a second stack of the
      // same faces took Share's room. The chip is for who is elsewhere, so it waits for someone on another thread.
      const away = rowsOf(model).some(row => row.thread !== model.thread) || cappedOf(model).some(row => row.thread !== model.thread)
      return !away || !model.narrow ? h.span.attr('hidden', '').attr('data-here-now', 'chip-empty') : chipView(h, model, total)
    }
    // Who left lately keeps the section (M22), though never the count.
    if (people === 0 && leftOf(model).length === 0) return h.section.attr('hidden', '').attr('data-here-now', 'empty')
    const { head, rows } = ids(model)
    return h.section
      .class(classes(styles.section, phoneTargets))
      .attr('data-here-now', 'shown')
      .attr('aria-labelledby', head)
      .children(
        h.div.class(styles.headRow).children(
          h.button
            .attr('type', 'button')
            .attr('id', head)
            .attr('aria-expanded', String(!model.collapsed))
            .attr('aria-controls', rows)
            .class(styles.head)
            .on('click', () => HereNowMessage.Toggled())
            .children(
              h.span.class(classes(iconMasks.chevron, styles.chevron, model.collapsed ? false : styles.chevronOpen)).attr('aria-hidden', 'true'),
              h.span.class(classes(styles.label, truncate)).children('Here now'),
              // Nobody here but who left: no "0" beside them.
              total > 0 && h.span.class(styles.count).attr('data-part', 'here-count').children(String(total)),
            ),
          agentsMenu(h, model),
        ),
        !model.collapsed && listOf(h, model),
      )
  },
})

/** "Here now" on Effect UI: colours read through the page's client, the place from the island's params. */
export const HereNow = HereNowNoDeps.pipe(Component.provide([ResolveColors.layer, Configure.layer, LoadPicture.layer, SetAgents.layer], { local: true }))

export default { component: HereNow, events: IslandEvents } satisfies IslandModule
