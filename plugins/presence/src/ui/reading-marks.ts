import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Popover } from '@effect/ui-kit'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { classes } from '@notrecode/web-plugin/design'
import { iconMasks, isMask } from '@notrecode/web-plugin/icons'
import { Clock, Duration, Effect, Record, Schema, Stream } from 'effect'
import { PresenceView, Watcher } from '../contracts/heartbeat.ts'
import { presenceChanged, presenceWhereabouts, Whereabouts } from '../contracts/views.ts'
import { Here } from '../here.ts'
import { Avatar } from './avatar.ts'
import { AvatarPictures } from './avatar-pictures.ts'
import { PageReads } from './page-reads.ts'

/**
 * Reading marks (M19, D54): where each other person reads, as a 16 px avatar at the right of that message's row, and
 * where an agent works, on the tool call it runs. A place, not a cursor: a message or a call, never a caret or a
 * selection (§8.2.2: carets stay on shared surfaces). Slot items of `timeline.message.meta` (`messageId`) and
 * `timeline.tool.meta` (`callId`, `status`), one island module for both.
 *
 * Every row follows the one `presence.changed` stream of its thread (`replay: 'latest'`, so the transport shares it and
 * hands a row drawn late the last view only, however long the page has been open): a page holds one server stream for
 * its thread, never one per message. A tool row also follows each agent on the thread through `presence.whereabouts`,
 * which names the call it runs; one stream per agent, shared the same way. The server masks the focus of a person who
 * hides where they are, so a row draws only the places it is given, never the reader's own nor the one the reader follows
 * (the follow frame already says where they are).
 *
 * A mark is quiet: a person who has not moved for a minute is dimmed, and one still for five minutes is dropped; a mark
 * that moves onto a row fades in (never while this page scrolls, never on reduced motion). An agent is marked only on the
 * call it runs now, its latest, and never counts toward "+N". On a phone a message row has no margin to spare: its
 * readers are a 3 px stripe in their colours on the message's edge, and a tap lists them.
 */

/** Where a mark sits: on a message (a person's `thread` focus) or on a tool call (an agent's `tool` focus). */
const Place = Schema.Literals(['message', 'tool'])

export const ReadingMarksMessage = UiSchema.TaggedEnum({
  Configured: {
    threadId: Schema.String,
    place: Place,
    anchor: Schema.String,
    self: Schema.String,
    /** A tool row's status (`running`, `done`…); `''` on a message row. */
    status: Schema.String,
    /** Who the page follows, `''` for nobody. */
    following: Schema.String,
  },
  /** The thread's presence, as `presence.changed` sends it, when this page got it, and whether it was scrolling then. */
  Changed: { view: PresenceView, at: Schema.Number, scrolling: Schema.Boolean },
  /** Where one agent on the thread works now (`presence.whereabouts`). */
  AgentMoved: { where: Whereabouts },
  /** The clock, while a person is marked here: a still mark dims, then goes. */
  Ticked: { now: Schema.Number },
  /** `participants.resolve` named the readers' colours (cobalt, green, ink) and their pictures' hashes (M20). */
  Colored: { colors: Schema.Record(Schema.String, Schema.String), avatars: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)) },
  /** One picture was read (`''`: it could not be, the initial stays). */
  Pictured: { hash: Schema.String, url: Schema.String },
  /** A picture of someone marked here may have changed (`ProfilePictures.changes`, M44): they are resolved again. */
  FacesChanged: {},
  /** The page started or stopped following someone (`''`: nobody). */
  FollowingChanged: { participant: Schema.String },
  Hidden: {},
  Shown: {},
  Pressed: { participant: Schema.String, name: Schema.String },
  ListOpened: {},
  ListClosed: {},
})
export type ReadingMarksMessage = typeof ReadingMarksMessage.Type

/** The row's thread and place, read once, and who reads the page: a row redrawn for another message mounts another island. */
export class Configure extends Command.Service<Configure>()('presence-reading-marks/Configure', { args: {}, success: ReadingMarksMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const params = yield* IslandParams
      const client = yield* KernelClient

      return () =>
        Effect.sync(() =>
          ReadingMarksMessage.Configured({
            threadId: params.threadId ?? '',
            place: params.messageId === undefined ? 'tool' : 'message',
            anchor: params.messageId ?? params.callId ?? '',
            self: client.participant.id,
            status: params.status ?? '',
            following: PageReads.followingNow(),
          }),
        )
    }),
  )
}

/** The colours of the people marked here; a profile with none, or a refused read, leaves the quiet grey. */
export class ResolveColors extends Command.Service<ResolveColors>()('presence-reading-marks/ResolveColors', {
  args: { ids: Schema.Array(Schema.String) },
  success: ReadingMarksMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ ids }) => AvatarPictures.resolve(client, ids).pipe(Effect.map(ReadingMarksMessage.Colored))
    }),
  )
}

/** One reader's picture, read once for the whole page (`avatar-pictures.ts`). */
export class LoadPicture extends Command.Service<LoadPicture>()('presence-reading-marks/LoadPicture', {
  args: { hash: Schema.String },
  success: ReadingMarksMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ hash }) => AvatarPictures.load(client, hash).pipe(Effect.map(url => ReadingMarksMessage.Pictured({ hash, url })))
    }),
  )
}

/** How long a person may stay on one place before the mark dims, and before it goes. */
const dimAfterMillis = 60_000
const dropAfterMillis = 5 * 60_000

/** How often a row with a person on it reads the clock: dimming a few seconds late is fine, a timer per second is not. */
const tickEvery = Duration.seconds(10)

/**
 * The thread's presence, the stream the header chip follows; marks are the lowest presence priority, so a failure is
 * quiet. Each view carries the page's time and whether it scrolls, read as it arrives.
 */
const changes = (threadId: string) =>
  Stream.unwrap(KernelClient.use(client => Effect.succeed(client.stream(presenceChanged, { thread: threadId }, { replay: 'latest' })))).pipe(
    Stream.mapEffect(view => Clock.currentTimeMillis.pipe(Effect.map(at => ReadingMarksMessage.Changed({ view, at, scrolling: PageReads.scrollingNow() })))),
    Stream.catchCause(() => Stream.empty),
  )

/** Where one agent works (each tool call it makes); a page that may not follow it (a guest) draws no agent mark. */
const agentPlace = (participant: string) =>
  Stream.unwrap(KernelClient.use(client => Effect.succeed(client.stream(presenceWhereabouts, { participant }, { replay: 'latest' })))).pipe(
    Stream.map(where => ReadingMarksMessage.AgentMoved({ where })),
    Stream.catchCause(() => Stream.empty),
  )

const ticks = Stream.tick(tickEvery).pipe(Stream.mapEffect(() => Clock.currentTimeMillis.pipe(Effect.map(now => ReadingMarksMessage.Ticked({ now })))))

/** One mark, by its run for an agent (`run:<id>`): the run whose tool calls the row reads, a person by its participant. */
const keyOf = (watcher: Watcher) => (Avatar.isAgent(watcher) && watcher.runId !== null ? `run:${watcher.runId}` : watcher.participant)

/** One tab of one person: two tabs are two places. */
const sessionOf = (watcher: Watcher) => `${watcher.participant}\n${watcher.session}`

/** Where a watcher is, as a key: its panel and anchor. */
const whereOf = (watcher: Watcher) => (watcher.focus === null ? '' : `${watcher.focus.panel}\n${watcher.focus.anchor ?? ''}`)

/** A person's place as this page first saw it there: the time since is how long they stayed still. */
const Seen = Schema.Struct({ where: Schema.String, since: Schema.Number })

const Model = Schema.Struct({
  threadId: Schema.String,
  place: Place,
  /** The message id or the tool call id this row is. */
  anchor: Schema.String,
  self: Schema.String,
  status: Schema.String,
  following: Schema.String,
  /** Everyone else on the thread, the latest view's order; empty until it arrives. */
  watchers: Schema.Array(Watcher),
  /** The call each agent on the thread runs in this thread, by its follow id (a tool row only). */
  calls: Schema.Record(Schema.String, Schema.String),
  /** Each person's tab, where it is and since when (this page's clock). */
  seen: Schema.Record(Schema.String, Seen),
  /** This page's clock, as the last view or tick read it. */
  now: Schema.Number,
  /** The first view arrived: a later one is a move, and a mark it brings fades in. */
  primed: Schema.Boolean,
  /** The marks the last view brought onto this row (follow ids), drawn fading in. */
  arrived: Schema.Array(Schema.String),
  hidden: Schema.Boolean,
  colors: Schema.Record(Schema.String, Schema.String),
  asked: Schema.Array(Schema.String),
  /** Each reader's picture hash, and each picture's URL by hash (`''` while it loads or once it failed). */
  avatars: Schema.Record(Schema.String, Schema.String),
  pictures: Schema.Record(Schema.String, Schema.String),
  /** The list of everyone here ("+N", the phone's stripe) is open. */
  open: Schema.Boolean,
})
type Model = typeof Model.Type

/** `key`: the mark (an agent's run); `follow`: who a press follows, an agent by its identity (M38), as the header chip. */
type Mark = { readonly watcher: Watcher; readonly key: string; readonly follow: string; readonly dim: boolean }

/**
 * How long a person's tab has been on its place, by this page's clock. A person who chose not to show idle (M75,
 * `hidesIdle`) is never still: the mark neither dims nor goes while she stays.
 */
const stillFor = (model: Pick<Model, 'seen' | 'now'>, watcher: Watcher) =>
  watcher.hidesIdle === true ? 0 : model.now - (model.seen[sessionOf(watcher)]?.since ?? model.now)

/** An agent's place on a tool row: the call it runs now (its latest), else its own `tool` focus. */
const callOf = (model: Pick<Model, 'calls'>, watcher: Watcher) => model.calls[keyOf(watcher)] ?? (watcher.focus?.panel === 'tool' ? watcher.focus.anchor : null)

/**
 * The marks on this row, once each: a person whose `thread` focus is this message, or (a tool row) any person whose own
 * focus names this call, and an agent that runs this call now. A fresh lease outranks a stale one of the same participant
 * (two tabs). Never the reader, nor the one the page follows; a person still for five minutes is gone.
 */
/** The people marked on this row, as `AvatarPictures.people` names them: the faces whose pictures it follows. */
const markedPeople = (model: Model) => AvatarPictures.people(marksOf(model).map(mark => mark.watcher))

const marksOf = (model: Model): ReadonlyArray<Mark> => {
  const here = model.watchers.filter(watcher => {
    if (Here.followOf(watcher) === model.following || keyOf(watcher) === model.following) return false
    if (Avatar.isAgent(watcher))
      return model.place === 'tool' && model.status === 'running' && watcher.activity === 'running' && callOf(model, watcher) === model.anchor
    if (stillFor(model, watcher) >= dropAfterMillis) return false
    const panel = model.place === 'message' ? 'thread' : 'tool'
    return watcher.focus?.panel === panel && watcher.focus.anchor === model.anchor
  })
  const byFollow = new Map<string, Watcher>()
  for (const watcher of here) {
    const known = byFollow.get(keyOf(watcher))
    if (known === undefined || (known.stale && !watcher.stale)) byFollow.set(keyOf(watcher), watcher)
  }
  return [...byFollow.values()].map(watcher => ({
    watcher,
    key: keyOf(watcher),
    follow: Here.followOf(watcher),
    dim: !Avatar.isAgent(watcher) && (watcher.stale || stillFor(model, watcher) >= dimAfterMillis),
  }))
}

/** The agents a tool row follows to their calls, by follow id. */
const agentsOf = (model: Pick<Model, 'place' | 'watchers'>) => (model.place === 'tool' ? [...new Set(model.watchers.filter(Avatar.isAgent).map(keyOf))] : [])

/** How many people a row stacks before "+N"; agents are drawn beside them and never counted. */
const shown = 3

/** "Bea is reading here", "notrecode is working here", "Bea was reading here" (dimmed). */
const tipOf = (mark: Mark) =>
  Avatar.isAgent(mark.watcher) ? `${Avatar.labelOf(mark.watcher)} is working here` : `${Avatar.labelOf(mark.watcher)} ${mark.dim ? 'was' : 'is'} reading here`

/** "Ada", "Ada and Bea", "Ada, Bea and 3 more". */
const listOf = (names: ReadonlyArray<string>) => {
  const last = names.at(-1) ?? ''
  return names.length < 2 ? last : `${names.slice(0, -1).join(', ')} and ${last}`
}

/** Keeps each person tab's place and since when, starting the clock again when it moved. */
const seenOf = (seen: Model['seen'], watchers: ReadonlyArray<Watcher>, at: number) =>
  Object.fromEntries(
    watchers
      .filter(watcher => !Avatar.isAgent(watcher))
      .map(watcher => {
        const known = seen[sessionOf(watcher)]
        return [sessionOf(watcher), known !== undefined && known.where === whereOf(watcher) ? known : { where: whereOf(watcher), since: at }]
      }),
  )

const styles = {
  wrap: css.class({
    display: 'inline-flex',
    flex: 'none',
    alignItems: 'center',
    marginLeft: 1,
    color: 'fg-muted',
    fontSize: '2xs',
    whiteSpace: 'nowrap',
  }),
  // The button is the 44 px press area (Apple's and Material's least target) around a 16 px face: its padding reaches out,
  // its negative margin gives the room back, so the row's line keeps the face's height. A face stacked on the one before
  // overlaps it by 4 px.
  mark: css.class({
    display: 'inline-flex',
    flex: 'none',
    boxSizing: 'content-box',
    padding: 1.75,
    marginBlockStart: '-14px',
    marginBlockEnd: '-14px',
    marginInlineStart: '-14px',
    marginInlineEnd: '-14px',
    borderWidth: 0,
    backgroundColor: 'transparent',
    cursor: 'pointer',
    outlineStyle: 'none',
    '&[data-stacked]': { marginInlineStart: '-18px' },
    '&:focus-visible > [data-part="face"]': { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'accent', outlineOffset: '1px' },
  }),
  // On a phone a message row draws no faces at its right: the stripe on the message's edge stands for them.
  faces: css.class({ display: 'contents', phoneLayout: { '&[data-edge]': { display: 'none' } } }),
  dim: css.class({ opacity: 0.5 }),
  // A mark that moved onto this row fades in; a row drawn with its marks, or a page scrolling, shows them still.
  arrived: css.class({
    animationName: 'enter',
    animationDuration: 'base',
    animationTimingFunction: 'out',
    '@media (prefers-reduced-motion: reduce)': { animationName: 'none' },
  }),
  // "+N", the list's trigger: past three people at the right, and on a phone the 3 px stripe on the message's left edge.
  more: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    boxSizing: 'content-box',
    minHeight: '16px',
    padding: 1.75,
    marginBlockStart: '-14px',
    marginBlockEnd: '-14px',
    marginInlineStart: '-10px',
    marginInlineEnd: '-14px',
    borderWidth: 0,
    backgroundColor: 'transparent',
    color: 'fg-muted',
    fontFamily: 'sans',
    fontSize: '2xs',
    fontVariantNumeric: 'tabular-nums',
    cursor: 'pointer',
    _hover: { color: 'fg' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'accent', outlineOffset: '-12px' },
    '&[data-count="0"]': { display: 'none' },
    phoneLayout: {
      '&[data-edge][data-edge]': {
        display: 'flex',
        flexDirection: 'column',
        gap: 0.25,
        position: 'absolute',
        top: 0,
        bottom: '28px',
        left: '-8px',
        width: '3px',
        minHeight: 0,
        padding: 0,
        marginBlockStart: 0,
        marginBlockEnd: 0,
        marginInlineStart: 0,
        marginInlineEnd: 0,
        borderRadius: 'full',
        overflow: 'visible',
      },
      // Its press area: 44 px wide around the stripe, and never shorter than 44 px.
      '&[data-edge]::after': { content: '""', position: 'absolute', top: 0, left: '-20px', width: '44px', height: '100%', minHeight: '44px' },
      '&[data-edge] > [data-part="presence-extra-count"]': { display: 'none' },
    },
  }),
  // The stripe's colours, one segment per person up to three; hidden off a phone.
  segment: css.class({ display: 'none', phoneLayout: { display: 'block', flex: '1', width: '100%', minHeight: '6px', borderRadius: 'full' } }),
  /** The kit's top-layer `dialog` and positioner draw nothing of their own: the list is the surface. */
  floating: css.class({ margin: 0, padding: 0, borderWidth: 0, backgroundColor: 'transparent', overflow: 'visible' }),
  list: css.class({
    boxSizing: 'border-box',
    width: 'min(280px, 92vw)',
    maxHeight: '60vh',
    overflow: 'auto',
    margin: 0,
    paddingBlock: 1,
    paddingInline: 1.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    backgroundColor: 'bg-raised',
    color: 'fg',
    boxShadow: 'popover',
  }),
  rows: css.class({ margin: 0, padding: 0, listStyle: 'none' }),
  row: css.class({
    display: 'flex',
    gap: 1,
    alignItems: 'center',
    width: '100%',
    minHeight: '44px',
    paddingInline: 0.75,
    borderWidth: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg',
    fontFamily: 'sans',
    fontSize: 'sm',
    textAlign: 'start',
    cursor: 'pointer',
    outlineStyle: 'none',
    _hover: { backgroundColor: 'bg-hover' },
    _focus: { backgroundColor: 'bg-hover' },
  }),
  name: css.class({ flex: '1', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  meta: css.class({ color: 'fg-muted', fontSize: '2xs', whiteSpace: 'nowrap' }),
}

const Def = Html.component({ name: 'PresenceReadingMarks', model: Model, message: ReadingMarksMessage, events: IslandEvents })

export const ReadingMarksNoDeps = Def.make({
  init: $ =>
    $.set({
      threadId: '',
      place: 'message',
      anchor: '',
      self: '',
      status: '',
      following: '',
      watchers: [],
      calls: {},
      seen: {},
      now: 0,
      primed: false,
      arrived: [],
      hidden: false,
      colors: {},
      asked: [],
      avatars: {},
      pictures: {},
      open: false,
    }).run(Configure.make()),
  subscriptions: ({ model }) => [
    Subscription.make('visibility', PageReads.tabVisibility.pipe(Stream.map(hidden => (hidden ? ReadingMarksMessage.Hidden() : ReadingMarksMessage.Shown())))),
    Subscription.make('following', PageReads.followingChanges.pipe(Stream.map(participant => ReadingMarksMessage.FollowingChanged({ participant })))),
    ...(model.threadId === '' || model.hidden
      ? []
      : [
          Subscription.make('presence-marks', model.threadId, changes),
          ...agentsOf(model).map(participant => Subscription.make('presence-mark-agent', participant, agentPlace)),
          // The clock runs only while a person is marked here: a row nobody reads costs no timer.
          ...(marksOf(model).some(mark => !Avatar.isAgent(mark.watcher) && mark.watcher.hidesIdle !== true)
            ? [Subscription.make('presence-marks-clock', ticks)]
            : []),
          // A mark drawn with a picture follows it (M44): only a row someone reads opens the stream, most rows have none.
          ...(markedPeople(model) === ''
            ? []
            : [Subscription.make('presence-faces', markedPeople(model), ids => AvatarPictures.changes(ids, ReadingMarksMessage.FacesChanged()))]),
        ]),
  ],
  update: {
    Configured: ($, { threadId, place, anchor, self, status, following }) => $.evolve({ threadId, place, anchor, self, status, following }),
    Changed: ($, { view, at, scrolling }) => {
      const watchers = view.watchers.filter(watcher => watcher.participant !== $.model.self)
      const agents = new Set(agentsOf({ place: $.model.place, watchers }))
      // An agent that left takes its call with it.
      const calls = Record.filter($.model.calls, (_, participant) => agents.has(participant))
      const before = new Set(marksOf($.model).map(mark => mark.key))
      const next = { ...$.model, watchers, calls, seen: seenOf($.model.seen, watchers, at), now: Math.max($.model.now, at) }
      const marks = marksOf(next)
      // The first view is where everyone already was; a later one moved someone here. A page scrolling moves its rows
      // under the reader's eyes already: a mark landing then appears still.
      const arrived = $.model.primed && !scrolling ? marks.map(mark => mark.key).filter(key => !before.has(key)) : []
      const colors = Avatar.unasked(
        marks.map(mark => mark.watcher).filter(watcher => !Avatar.isAgent(watcher)),
        $.model.asked,
      )

      return $.evolve({
        watchers,
        calls,
        seen: next.seen,
        now: next.now,
        primed: true,
        arrived,
        asked: colors.asked,
        open: $.model.open && marks.length > 0,
      }).run(...(colors.ids.length === 0 ? [] : [ResolveColors.make({ ids: colors.ids })]))
    },
    AgentMoved: ($, { where }) => {
      // A call in another thread (call ids are the run's, two threads may share one), or a move off the tools, is not on
      // this thread's rows.
      const anchor = where.thread === $.model.threadId && where.focus?.panel === 'tool' ? where.focus.anchor : null
      const others = Record.remove($.model.calls, where.participant)
      return $.evolve({ calls: anchor === null ? others : { ...others, [where.participant]: anchor } })
    },
    Ticked: ($, { now }) => $.evolve({ now: Math.max($.model.now, now) }),
    Colored: ($, { colors, avatars }) => {
      const next = AvatarPictures.unloaded($.model, avatars ?? {}, Object.keys(colors))
      return $.evolve({ colors: { ...$.model.colors, ...colors }, avatars: next.avatars, pictures: next.pictures }).run(
        ...next.hashes.map(hash => LoadPicture.make({ hash })),
      )
    },
    Pictured: ($, { hash, url }) => $.evolve({ pictures: { ...$.model.pictures, [hash]: url } }),
    FacesChanged: $ => {
      const people = markedPeople($.model)
      return people === '' ? $ : $.run(ResolveColors.make({ ids: AvatarPictures.idsOf(people) }))
    },
    FollowingChanged: ($, { participant }) => $.evolve({ following: participant }),
    Hidden: $ => $.evolve({ hidden: true, open: false }),
    Shown: $ => $.evolve({ hidden: false }),
    // A press follows them, in their colour for the frame (the header chip's follow).
    // An agent's identity is followed from this row's thread (M38): its runs there, the next one included.
    Pressed: ($, { participant, name }) => {
      const color = $.model.colors[participant]
      const placed = Here.followsAgent(participant) ? { participant, name, thread: $.model.threadId } : { participant, name }
      return $.evolve({ open: false }).emit(IslandEvents.RunCommand({ command: 'presence.follow', input: color === undefined ? placed : { ...placed, color } }))
    },
    ListOpened: $ => $.evolve({ open: true }),
    ListClosed: $ => $.evolve({ open: false }),
  },
  view: (h, model) => {
    const marks = marksOf(model)
    if (marks.length === 0) return h.span.attr('hidden', '')
    const agents = marks.filter(mark => Avatar.isAgent(mark.watcher))
    const people = marks.filter(mark => !Avatar.isAgent(mark.watcher))
    const faces = [...agents, ...people.slice(0, shown)]
    const rest = people.slice(shown)
    const names = [...agents, ...people].map(mark => Avatar.labelOf(mark.watcher))
    const label = rest.length === 0 ? listOf(names) : listOf([...names.slice(0, faces.length), `${String(rest.length)} more`])
    const edge = model.place === 'message'
    const triggerId = `presence-marks-${model.place}-${model.anchor}`
    // An agent wears its directory tile: its glyph, else its name's first letter; a person, the first initial.
    const initial = (watcher: Watcher) => {
      const glyph = watcher.agent?.glyph ?? ''
      if (isMask(glyph)) return h.span.class(classes(iconMasks[glyph], Avatar.styles.glyph.mark)).attr('data-glyph', glyph).attr('aria-hidden', 'true')
      return watcher.agent === null ? Avatar.initials(watcher).slice(0, 1) : Avatar.agentLetter(watcher.agent)
    }
    const face = (mark: Mark) => {
      const url = AvatarPictures.urlOf(model, mark.watcher)
      return h.span
        .attr('data-part', 'face')
        .attr('data-photo', url === '' ? undefined : 'on')
        .attr('aria-hidden', 'true')
        .class(
          classes(
            Avatar.styles.avatar,
            Avatar.styles.size.mark,
            Avatar.isAgent(mark.watcher) && Avatar.styles.agentShape,
            mark.dim && styles.dim,
            model.arrived.includes(mark.key) && styles.arrived,
            Avatar.fillOf(mark.watcher, model.colors[mark.watcher.participant]),
          ),
        )
        .children(initial(mark.watcher), ...Avatar.photo(h, mark.watcher, url, 'mark'))
    }
    const pressOf = (mark: Mark) => ReadingMarksMessage.Pressed({ participant: mark.follow, name: Avatar.labelOf(mark.watcher) })
    const button = (mark: Mark, index: number) =>
      h.button
        .key(mark.key)
        .attr('type', 'button')
        .attr('data-mark', mark.key)
        // A follow control: pressing it is not an own input that ends a follow (`web/follow.ts`).
        .attr('data-follow-control', '')
        .attr('data-color', model.colors[mark.watcher.participant] ?? '')
        .attr('data-shape', Avatar.isAgent(mark.watcher) ? 'square' : 'circle')
        .attr('data-stale', mark.dim ? 'true' : 'false')
        .attr('data-arrived', model.arrived.includes(mark.key) ? '' : undefined)
        .attr('data-stacked', index > 0 ? '' : undefined)
        .attr('data-tip', tipOf(mark))
        .attr('aria-label', `Follow ${Avatar.labelOf(mark.watcher)}: ${tipOf(mark)}`)
        .class(styles.mark)
        .on('click', pressOf(mark))
        .children(face(mark))
    // Everyone here, each a follow: what "+N" and the phone's stripe open.
    const list = h.ul
      .attr('aria-label', model.place === 'tool' ? 'Working here' : 'Reading here')
      .class(styles.rows)
      .children(
        ...marks.map(mark =>
          h.li.key(mark.key).children(
            h.button
              .attr('type', 'button')
              .attr('data-follow', mark.follow)
              .attr('data-follow-control', '')
              .attr('aria-label', `Follow ${Avatar.labelOf(mark.watcher)}`)
              .class(classes(styles.row, mark.dim && styles.dim))
              .on('click', pressOf(mark))
              .children(
                face(mark),
                h.span.class(styles.name).children(Avatar.labelOf(mark.watcher)),
                h.span.class(styles.meta).children(Avatar.isAgent(mark.watcher) ? 'working' : mark.dim ? 'was reading' : 'reading'),
              ),
          ),
        ),
      )
    const others = listOf(rest.map(mark => Avatar.labelOf(mark.watcher)))
    return (
      h.span
        .attr('data-presence', 'marks')
        .attr('data-place', model.place)
        // Someone is here: the row's meta stays in view without a hover, as an open comment count does.
        .attr('data-meta-pinned', '')
        // At the right end of the row's meta line, after Copy and the time, whichever side the message is on.
        .attr('data-meta-end', '')
        .attr('role', 'group')
        .attr('aria-label', `${model.place === 'tool' ? 'Working here' : 'Reading here'}: ${label}`)
        .class(styles.wrap)
        .children(
          h.span
            .attr('data-edge', edge ? '' : undefined)
            .class(styles.faces)
            .children(...faces.map(button)),
          // The kit's Popover, the page's one popover contract (golden rule 15): a press outside or Escape closes it.
          Popover(h, {
            key: 'presence-marks-list',
            props: { open: model.open, id: `${triggerId}-list`, triggerId, side: 'bottom', align: 'end', sideOffset: 4, collisionPadding: 8 },
            onEmit: {
              RequestedOpen: () => ReadingMarksMessage.ListOpened(),
              RequestedClose: () => ReadingMarksMessage.ListClosed(),
              Settled: () => undefined,
            },
            view: popover => {
              const portal = popover.portal(h.dialog.class(styles.floating))
              return h.span.class(styles.wrap).children(
                popover.trigger({
                  element: h.button
                    .attr('id', triggerId)
                    .attr('type', 'button')
                    .attr('data-part', 'presence-extra')
                    .attr('data-count', String(rest.length))
                    .attr('data-edge', edge ? '' : undefined)
                    // The timeline places an edge item against its message's turn (`timeline-component.ts`).
                    .attr('data-meta-edge', edge ? '' : undefined)
                    .attr('data-follow-control', '')
                    .attr('data-tip', rest.length === 0 ? names.join(', ') : `Also ${model.place === 'tool' ? 'here' : 'reading here'}: ${others}`)
                    .attr('aria-label', `Everyone ${model.place === 'tool' ? 'here' : 'reading here'}: ${listOf(names)}`)
                    .attr('aria-expanded', model.open ? 'true' : 'false')
                    .class(styles.more)
                    .children(
                      h.span.attr('data-part', 'presence-extra-count').children(rest.length === 0 ? '' : `+${String(rest.length)}`),
                      ...(edge
                        ? people.slice(0, shown).map(mark =>
                            h.span
                              .key(mark.key)
                              .attr('data-part', 'presence-edge')
                              .attr('aria-hidden', 'true')
                              .class(classes(styles.segment, mark.dim && styles.dim, Avatar.fillOf(mark.watcher, model.colors[mark.watcher.participant]))),
                          )
                        : []),
                    ),
                }),
                ...(portal === undefined
                  ? []
                  : [portal.children(popover.positioner(h.div.class(styles.floating)).children(popover.popup(h.div).class(styles.list).children(list)))]),
              )
            },
          }),
        )
    )
  },
})

/** The marks on Effect UI: each row reads its own place (`local`). */
export const ReadingMarks = ReadingMarksNoDeps.pipe(Component.provide([Configure.layer, ResolveColors.layer, LoadPicture.layer], { local: true }))

export default { component: ReadingMarks, events: IslandEvents } satisfies IslandModule
