import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html, HtmlSubscription } from '@effect/ui/html'
import { Popover } from '@effect/ui-kit'
import { css } from '@notrecode/design/css'
import { participantsResolve } from '@notrecode/participants/contracts'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { classes } from '@notrecode/web-plugin/design'
import { iconMasks, isMask } from '@notrecode/web-plugin/icons'
import { switchControl } from '@notrecode/web-plugin/switch'
import { Duration, Effect, Predicate, Schema, Stream } from 'effect'
import {
  presenceChanged,
  presenceLeave,
  presenceSetVisibility,
  presenceVisibility,
  PresenceView,
  presenceWatch,
  WatchAnswer,
  type Watcher,
} from '../contracts.ts'
import { Avatar } from './avatar.ts'
import { PageReads } from './page-reads.ts'
import { PresentPage } from './present.ts'

const { agentToneOf, fillOf, initials, isAgent, isPersonColor, labelOf } = Avatar

/**
 * Who else is here, in the thread header (owner round 40, after Figma, Zed and Google Docs): a stack of avatars in each
 * person's profile colour, no "N watching" words. The stack and its "+N" are one button (owner round 52, Linear's and
 * Google Docs' avatar stacks). It opens the people list, with where each is and "Hide where I am"; pressing a row follows
 * that person, the followed one wears a ring and a second press stops (the shell draws the follow frame).
 *
 * The slot passes `{ threadId }`; the chip heartbeats `presence.watch` every `heartbeatMillis` the answer names, which
 * keeps its lease, and follows `presence.changed` between beats, so a person joining or leaving and a turn starting or
 * ending show at once. A hidden tab or a page being unloaded leaves (`presence.leave`) and stops following; showing the
 * tab again watches at once. Closing the thread stops the heartbeats and the lease expires on its own.
 */

/** The phone width: the stack's hit area grows to 44 px. */
export const narrowQuery = '(max-width: 767px)'

export const WatchingMessage = UiSchema.TaggedEnum({
  ListOpened: {},
  ListClosed: {},
  /** A heartbeat answered: the view, and who the viewer is. */
  Seen: { answer: WatchAnswer },
  /** `presence.changed` (or a follow announced at once) sent a new view. */
  Changed: { view: PresenceView },
  Failed: { error: Schema.String },
  /** The tab was hidden or the page is being unloaded. */
  Hidden: {},
  Shown: {},
  Left: {},
  VisibilityRead: { shareWhere: Schema.NullOr(Schema.Boolean) },
  ToggledVisibility: {},
  VisibilitySet: { shareWhere: Schema.Boolean },
  VisibilityFailed: { error: Schema.String },
  PressedFollow: { participant: Schema.String, name: Schema.String },
  /** `participants.resolve` named the watchers' colours (cobalt, green, ink). */
  Colored: { colors: Schema.Record(Schema.String, Schema.String) },
  /** The page started or stopped following someone (`''`: nobody). */
  FollowingChanged: { participant: Schema.String },
  WidthChanged: { narrow: Schema.Boolean },
  /** Present (M12): this tab's Present, Stop or Escape; the page hears it and every chip turns. */
  PressedPresent: { on: Schema.Boolean },
  /** The page started or stopped presenting (this chip, another, the palette). */
  PresentingChanged: { on: Schema.Boolean },
  /** "Not now" to one presenter's banner, for that presentation. */
  PressedIgnore: { participant: Schema.String },
  /** This tab's place changed and its scroll rested (`PageReads.placeSettles`): told now, not at the next heartbeat. */
  PlaceSettled: {},
})
export type WatchingMessage = typeof WatchingMessage.Type

/** What a failed call says, with the step that retries: the error's own words when it has some. */
const failure = (error: unknown, fallback: string): string => {
  const words = Predicate.hasProperty(error, 'message') && typeof error.message === 'string' && error.message !== '' ? error.message : fallback
  return `${words}. Reopen the thread to retry.`
}

const threadOf = Effect.gen(function* () {
  return (yield* IslandParams).threadId ?? ''
})

const viewOf = (answer: WatchAnswer): PresenceView => ({
  thread: answer.thread,
  state: answer.state,
  watching: answer.watching,
  watchers: answer.watchers,
  heartbeatMillis: answer.heartbeatMillis,
  ttlMillis: answer.ttlMillis,
})

/** One heartbeat after `delayMillis`, carrying where this tab is and whom it follows ("Bea is following you"). */
export class Watch extends Command.Service<Watch>()('presence-watching/Watch', {
  args: { session: Schema.String, delayMillis: Schema.Number, following: Schema.String },
  success: WatchingMessage,
  // A tab shown again starts a new beat: the one still sleeping from before it hid must not start a second chain.
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const thread = yield* threadOf

      return ({ session, delayMillis, following }) =>
        Effect.sleep(Duration.millis(delayMillis)).pipe(
          Effect.andThen(
            Effect.suspend(() =>
              client.invoke(presenceWatch, {
                thread,
                via: 'web',
                session,
                focus: PageReads.focusNow(),
                following: following === '' ? null : following,
                presenting: PresentPage.now(),
              }),
            ),
          ),
          Effect.match({
            onSuccess: answer => WatchingMessage.Seen({ answer }),
            onFailure: error => WatchingMessage.Failed({ error: failure(error, 'Presence could not be read') }),
          }),
        )
    }),
  )
}

/** One beat now, outside the heartbeat's chain: a follow started or stopped is told at once, and schedules nothing. */
export class Announce extends Command.Service<Announce>()('presence-watching/Announce', {
  args: { session: Schema.String, following: Schema.String },
  success: WatchingMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const thread = yield* threadOf

      return ({ session, following }) =>
        Effect.suspend(() =>
          client.invoke(presenceWatch, {
            thread,
            via: 'web',
            session,
            focus: PageReads.focusNow(),
            following: following === '' ? null : following,
            presenting: PresentPage.now(),
          }),
        ).pipe(
          Effect.match({
            onSuccess: answer => WatchingMessage.Changed({ view: viewOf(answer) }),
            onFailure: error => WatchingMessage.Failed({ error: failure(error, 'Presence could not be read') }),
          }),
        )
    }),
  )
}

/** Best effort: a page being unloaded may not finish the call, and the lease then expires after `ttlMillis`. */
export class Leave extends Command.Service<Leave>()('presence-watching/Leave', { args: { session: Schema.String }, success: WatchingMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const thread = yield* threadOf

      return ({ session }) => client.invoke(presenceLeave, { thread, session }).pipe(Effect.ignore, Effect.as(WatchingMessage.Left()))
    }),
  )
}

/** Starts or ends presenting for the whole page (`ui/present.ts`): every chip hears it, this one at once. */
export class PublishPresent extends Command.Service<PublishPresent>()('presence-watching/PublishPresent', {
  args: { on: Schema.Boolean },
  success: WatchingMessage,
}) {
  static readonly layer = this.toLayer(Effect.succeed(({ on }) => PresentPage.publish(on).pipe(Effect.as(WatchingMessage.PresentingChanged({ on })))))
}

/** Whether the caller shares where it is, so the switch starts from the server's answer, not a guess. */
export class ReadVisibility extends Command.Service<ReadVisibility>()('presence-watching/ReadVisibility', { args: {}, success: WatchingMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        client.invoke(presenceVisibility, {}).pipe(
          Effect.match({
            onSuccess: answer => WatchingMessage.VisibilityRead({ shareWhere: answer.where }),
            onFailure: () => WatchingMessage.VisibilityRead({ shareWhere: null }),
          }),
        )
    }),
  )
}

export class SetVisibility extends Command.Service<SetVisibility>()('presence-watching/SetVisibility', {
  args: { where: Schema.Boolean },
  success: WatchingMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ where }) =>
        client.invoke(presenceSetVisibility, { where }).pipe(
          Effect.match({
            onSuccess: answer => WatchingMessage.VisibilitySet({ shareWhere: answer.where }),
            onFailure: error => WatchingMessage.VisibilityFailed({ error: failure(error, 'Presence could not be changed') }),
          }),
        )
    }),
  )
}

/** The colours of the watchers named here; a profile with none, or a refused read, leaves the quiet grey. */
export class ResolveColors extends Command.Service<ResolveColors>()('presence-watching/ResolveColors', {
  args: { ids: Schema.Array(Schema.String) },
  success: WatchingMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ ids }) =>
        client.invoke(participantsResolve, { ids }).pipe(
          Effect.match({
            onSuccess: answer => WatchingMessage.Colored({ colors: Object.fromEntries(answer.profiles.map(profile => [profile.participant, profile.color])) }),
            onFailure: () => WatchingMessage.Colored({ colors: {} }),
          }),
        )
    }),
  )
}

const WatchingModel = Schema.Struct({
  session: Schema.String,
  open: Schema.Boolean,
  hidden: Schema.Boolean,
  view: Schema.NullOr(PresenceView),
  /** The viewer's participant, from the first heartbeat's answer; until then nobody is known. */
  self: Schema.NullOr(Schema.String),
  /** Whether the caller shares where it is; null until `presence.visibility` answers. */
  shareWhere: Schema.NullOr(Schema.Boolean),
  error: Schema.NullOr(Schema.String),
  /** Each watcher's avatar colour, by participant; `asked` the ids already asked for. */
  colors: Schema.Record(Schema.String, Schema.String),
  asked: Schema.Array(Schema.String),
  /** Who the page follows (`''`: nobody). */
  following: Schema.String,
  narrow: Schema.Boolean,
  /** Whether this page presents (M12). */
  presenting: Schema.Boolean,
  /** Presenters whose banner this tab dismissed; one that stops presenting leaves, so its next presentation asks again. */
  ignored: Schema.Array(Schema.String),
})
type WatchingModel = typeof WatchingModel.Type

/** Who a press follows: an agent by its run (`run:<id>`, Zed's follow), a person by its participant. */
const followIdOf = (watcher: Watcher) => (isAgent(watcher) && watcher.runId !== null ? `run:${watcher.runId}` : watcher.participant)
const activityWords = { running: 'running', 'waiting-approval': 'waiting for approval' } as const
const activityOf = (watcher: Watcher) => (isAgent(watcher) ? watcher.activity : null)
const withActivity = (text: string, watcher: Watcher) => {
  const activity = activityOf(watcher)
  return activity === null ? text : `${text} · ${activityWords[activity]}`
}
/** `notrecode · on mac-1 · mine`: where an agent runs and for whom, words the server resolved; an unread part is left out. */
const withOrigin = (text: string, watcher: Watcher) => {
  const origin = watcher.origin
  if (origin === null) return text
  const words = [origin.machine !== null && origin.machine !== '' ? `on ${origin.machine}` : '', origin.owner ?? ''].filter(Boolean)
  return words.length === 0 ? text : [text, ...words].join(' · ')
}
const age = (ms: number) => {
  const seconds = Math.max(0, Math.round(ms / 1000))
  return seconds < 60 ? `${String(seconds)}s` : `${String(Math.floor(seconds / 60))}m`
}
/** Everyone but the viewer (any of their tabs): alone on a thread, the chip shows nothing. */
const othersOf = (view: PresenceView, self: string) => view.watchers.filter(watcher => watcher.participant !== self)
const distinct = (watchers: ReadonlyArray<Watcher>) => [...new Map(watchers.map(watcher => [watcher.participant, watcher])).values()]
/** The participants presenting in a view, any of their tabs. */
const presentersOf = (view: PresenceView) => new Set(view.watchers.filter(watcher => watcher.presenting).map(watcher => watcher.participant))
/**
 * A dismissal lasts one presentation: a presenter listed and no longer presenting stopped, and is asked about again next
 * time. One that is not listed only stepped away (a hidden tab, a lapsed lease): its presentation goes on.
 */
const stillIgnored = (ignored: ReadonlyArray<string>, view: PresenceView) => {
  const presenters = presentersOf(view)
  const listed = new Set(view.watchers.map(watcher => watcher.participant))
  return ignored.filter(participant => presenters.has(participant) || !listed.has(participant))
}

/** Where a watcher is, as words: `message 3` in the thread panel, `<panel> · <anchor>` anywhere else. */
const whereOf = (watcher: Watcher) => {
  const focus = watcher.focus
  if (focus === null) return ''
  if (focus.panel === 'thread') return focus.anchor === null ? '' : PageReads.messagePlace(focus.anchor)
  if (focus.panel === 'replay') return 'replaying'
  return focus.anchor === null ? focus.panel : `${focus.panel} · ${focus.anchor}`
}

const styles = {
  wrap: css.class({ display: 'inline-flex', alignItems: 'center' }),
  ...Avatar.styles,
  stale: css.class({ opacity: 0.5 }),
  followed: css.class({ zIndex: 1, outlineWidth: '2px', outlineStyle: 'solid', outlineOffset: '1px', outlineColor: 'accent' }),
  ring: {
    cobalt: css.class({ outlineColor: 'accent' }),
    green: css.class({ outlineColor: 'success' }),
    ink: css.class({ outlineColor: 'fg' }),
  },
  agentRing: [
    css.class({ outlineColor: 'agent-1' }),
    css.class({ outlineColor: 'agent-2' }),
    css.class({ outlineColor: 'agent-3' }),
    css.class({ outlineColor: 'agent-4' }),
    css.class({ outlineColor: 'agent-5' }),
    css.class({ outlineColor: 'agent-6' }),
  ],
  // An agent's status on its square's corner: green while it runs, amber while a person must approve it.
  activity: css.class({
    position: 'absolute',
    right: '-3px',
    bottom: '-3px',
    width: '8px',
    height: '8px',
    borderRadius: 'full',
    borderWidth: '2px',
    borderStyle: 'solid',
    borderColor: 'bg',
    backgroundColor: 'success',
  }),
  waiting: css.class({ backgroundColor: 'warning' }),
  // The stack is the header's ghost button (Linear's, Google Docs'): tiles and "+N" in one 28 px face; the button is the
  // hit area, 44 px tall on a phone with the face still 28 px.
  stack: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    boxSizing: 'border-box',
    height: '28px',
    padding: 0,
    borderWidth: 0,
    backgroundColor: 'transparent',
    color: 'fg-muted',
    fontFamily: 'sans',
    fontSize: '2xs',
    cursor: 'pointer',
  }),
  stackNarrow: css.class({ height: '44px' }),
  face: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.5,
    boxSizing: 'border-box',
    height: '28px',
    paddingInline: 0.25,
    borderRadius: 'md',
    color: 'fg-muted',
    fontVariantNumeric: 'tabular-nums',
    whiteSpace: 'nowrap',
    _groupHover: { backgroundColor: 'bg-hover', color: 'fg' },
  }),
  faceCounted: css.class({ paddingRight: 0.75 }),
  faceLit: css.class({ backgroundColor: 'bg-hover', color: 'fg' }),
  /** The kit's top-layer `dialog` and positioner draw nothing of their own: the list is the surface. */
  floating: css.class({ margin: 0, padding: 0, borderWidth: 0, backgroundColor: 'transparent', overflow: 'visible' }),
  list: css.class({
    boxSizing: 'border-box',
    width: 'min(320px, 92vw)',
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
  rows: css.class({ listStyle: 'none', margin: 0, padding: 0 }),
  row: css.class({ display: 'flex', gap: 1, alignItems: 'center', minHeight: '44px' }),
  rowStale: css.class({ opacity: 0.6 }),
  /** A row is the button that follows its watcher: no button chrome, the whole width (Notion's avatar → jump). */
  follow: css.class({
    width: '100%',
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
  verbOn: css.class({ color: 'fg' }),
  visibility: css.class({ borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border', marginTop: 0.5 }),
  followedBy: css.class({
    marginRight: 0.75,
    maxWidth: '220px',
    overflow: 'hidden',
    color: 'fg-muted',
    fontSize: '2xs',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  }),
  followedByNarrow: css.class({ maxWidth: '120px' }),
  /** Present (M12): the banner and the presenter's own "Presenting · Stop", a pill in the presenter's colour. */
  presenting: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.5,
    marginRight: 0.75,
    paddingInline: 0.75,
    height: '24px',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'full',
    color: 'fg',
    fontSize: '2xs',
    whiteSpace: 'nowrap',
  }),
  presentTone: {
    cobalt: css.class({ borderColor: 'accent', color: 'accent' }),
    green: css.class({ borderColor: 'success', color: 'success' }),
    ink: css.class({ borderColor: 'fg', color: 'fg' }),
  },
  presentWho: css.class({ maxWidth: '180px', overflow: 'hidden', textOverflow: 'ellipsis' }),
  /** At phone width the header also holds the title and the avatars: the name gives way, Follow and Ignore stay. */
  presentWhoNarrow: css.class({ maxWidth: '96px' }),
  presentButton: css.class({
    padding: 0,
    borderWidth: 0,
    backgroundColor: 'transparent',
    color: 'inherit',
    fontFamily: 'sans',
    fontSize: '2xs',
    fontWeight: 'medium',
    textDecoration: 'underline',
    cursor: 'pointer',
  }),
}

/** The tile's fill and, when followed, its ring: the agent's tone, the person's colour, else the quiet grey. */
const paintOf = (watcher: Watcher, color: string | undefined, followed: boolean) => {
  const tone = agentToneOf(watcher)
  const ring = tone !== null ? (styles.agentRing[tone] ?? '') : isPersonColor(color) ? styles.ring[color] : ''
  return classes(fillOf(watcher, color), followed && styles.followed, followed && ring)
}

const WatchingDef = Html.component({ name: 'Watching', model: WatchingModel, message: WatchingMessage, events: IslandEvents })

/** After a view lands, a face not asked for yet asks once for its colour (the cursors' and the frame's). */
const askColors = (model: WatchingModel) => {
  if (model.view === null || model.self === null) return { asked: model.asked, ids: [] }
  const ids = distinct(othersOf(model.view, model.self))
    .map(watcher => watcher.participant)
    .filter(participant => !model.asked.includes(participant))
  return { asked: [...model.asked, ...ids], ids }
}

export const WatchingNoDeps = WatchingDef.make({
  init: $ => {
    const session = PageReads.newSession()
    const following = PageReads.followingNow()
    return $.set({
      session,
      open: false,
      hidden: false,
      view: null,
      self: null,
      shareWhere: null,
      error: null,
      colors: {},
      asked: [],
      following,
      narrow: false,
      presenting: PresentPage.now(),
      ignored: [],
    }).run(Watch.make({ session, delayMillis: 0, following }))
  },
  update: {
    ListOpened: $ => $.evolve({ open: true }).run(...($.model.shareWhere === null ? [ReadVisibility.make()] : [])),
    ListClosed: $ => $.evolve({ open: false }),
    // A page that started presenting before the chip knew it hides where stops now: the server never announced it (M12).
    VisibilityRead: ($, { shareWhere }) =>
      $.evolve({ shareWhere }).run(...(shareWhere === false && $.model.presenting ? [PublishPresent.make({ on: false })] : [])),
    ToggledVisibility: $ => $.run(SetVisibility.make({ where: $.model.shareWhere !== true })),
    // Hiding where ends presenting (M12): the page stops, not only this lease.
    VisibilitySet: ($, { shareWhere }) =>
      $.evolve({ shareWhere, error: null }).run(...(!shareWhere && $.model.presenting ? [PublishPresent.make({ on: false })] : [])),
    VisibilityFailed: ($, { error }) => $.evolve({ error }),
    // A heartbeat that landed after the tab was hidden renewed the lease: leave again, schedule nothing.
    Seen: ($, { answer }) => {
      if ($.model.hidden) return $.run(Leave.make({ session: $.model.session }))
      const next = { ...$.model, view: viewOf(answer), self: answer.self.participant, error: null, ignored: stillIgnored($.model.ignored, viewOf(answer)) }
      const colors = askColors(next)
      const beat = Watch.make({ session: $.model.session, delayMillis: answer.heartbeatMillis, following: $.model.following })
      return $.set({ ...next, asked: colors.asked }).run(beat, ...(colors.ids.length === 0 ? [] : [ResolveColors.make({ ids: colors.ids })]))
    },
    Changed: ($, { view }) => {
      if ($.model.hidden) return $
      const colors = askColors({ ...$.model, view })
      return $.evolve({ view, asked: colors.asked, ignored: stillIgnored($.model.ignored, view) }).run(
        ...(colors.ids.length === 0 ? [] : [ResolveColors.make({ ids: colors.ids })]),
      )
    },
    Failed: ($, { error }) => $.evolve({ error }),
    Hidden: $ => ($.model.hidden ? $ : $.evolve({ hidden: true, open: false }).run(Leave.make({ session: $.model.session }))),
    Shown: $ => ($.model.hidden ? $.evolve({ hidden: false }).run(Watch.make({ session: $.model.session, delayMillis: 0, following: $.model.following })) : $),
    Left: $ => $,
    Colored: ($, { colors }) => $.evolve({ colors: { ...$.model.colors, ...colors } }),
    // A hidden tab left the thread: it announces nothing until it is shown again.
    FollowingChanged: ($, { participant }) =>
      $.model.hidden
        ? $.evolve({ following: participant })
        : $.evolve({ following: participant }).run(Announce.make({ session: $.model.session, following: participant })),
    WidthChanged: ($, { narrow }) => $.evolve({ narrow, open: false }),
    PressedPresent: ($, { on }) => $.evolve({ open: false }).run(PublishPresent.make({ on })),
    // The lease says so at once (a hidden tab says it when shown again), so everyone else's banner comes or goes now.
    // A person hiding where cannot present (the palette's Present included): the page stops rather than claim it does.
    PresentingChanged: ($, { on }) => {
      if ($.model.presenting === on) return $
      if (on && $.model.shareWhere === false) return $.run(PublishPresent.make({ on: false }))
      const turned = $.evolve({ presenting: on })
      const read = on && $.model.shareWhere === null ? [ReadVisibility.make()] : []
      return $.model.hidden ? turned.run(...read) : turned.run(Announce.make({ session: $.model.session, following: $.model.following }), ...read)
    },
    PressedIgnore: ($, { participant }) => $.evolve({ ignored: [...$.model.ignored, participant] }),
    // The followed one's press stops; any other follows them, in their colour for the frame.
    PressedFollow: ($, { participant, name }) => {
      const closed = $.evolve({ open: false })
      if ($.model.following === participant) return closed.emit(IslandEvents.RunCommand({ command: 'presence.unfollow', input: {} }))
      const color = $.model.colors[participant]
      return closed.emit(
        IslandEvents.RunCommand({ command: 'presence.follow', input: color === undefined ? { participant, name } : { participant, name, color } }),
      )
    },
    // The reading marks (M19) move with the reader about 700 ms after a scroll rests; a hidden tab tells nothing.
    PlaceSettled: $ => ($.model.hidden ? $ : $.run(Announce.make({ session: $.model.session, following: $.model.following }))),
  },
  subscriptions: ({ model }) => [
    // Who the page follows marks an avatar and turns its press into a stop (owner round 40).
    Subscription.make('following', PageReads.followingChanges.pipe(Stream.map(participant => WatchingMessage.FollowingChanged({ participant })))),
    Subscription.make('visibility', PageReads.tabVisibility.pipe(Stream.map(hidden => (hidden ? WatchingMessage.Hidden() : WatchingMessage.Shown())))),
    HtmlSubscription.onMediaQuery(narrowQuery, narrow => WatchingMessage.WidthChanged({ narrow })),
    // Present (M12): the page's presenting, from any chip or the palette; Escape is listened to only while presenting.
    Subscription.make('presenting', PresentPage.changes.pipe(Stream.map(on => WatchingMessage.PresentingChanged({ on })))),
    model.presenting && Subscription.make('present-escape', PresentPage.escapes.pipe(Stream.map(() => WatchingMessage.PressedPresent({ on: false })))),
    // A page that cannot follow `presence.changed` ends it quietly: the heartbeat still answers every `heartbeatMillis`.
    !model.hidden &&
      Subscription.make(
        'presence-changes',
        Stream.unwrap(
          Effect.gen(function* () {
            const client = yield* KernelClient
            const thread = yield* threadOf

            // Replayed, so the timeline's reading marks share this one server stream instead of opening their own (M19):
            // each view is the whole of it, so a row drawn late gets the last one only, however long the page is open.
            return client.stream(presenceChanged, { thread }, { replay: 'latest' })
          }),
        ).pipe(
          Stream.map(view => WatchingMessage.Changed({ view })),
          Stream.catchCause(() => Stream.empty),
        ),
      ),
    !model.hidden && Subscription.make('place-settles', PageReads.placeSettles.pipe(Stream.map(() => WatchingMessage.PlaceSettled()))),
  ],
  view: (h, model) => {
    if (model.error !== null) return h.span.attr('data-presence', 'error').attr('role', 'status').attr('data-tip', model.error)
    // Until the first heartbeat answers nobody is known, not nobody watching (golden rule 19).
    if (model.view === null || model.self === null) return h.span.attr('data-presence', 'reading')
    const self = model.self
    const others = othersOf(model.view, self)
    // The presenter's own header (M12): "Presenting · Stop"; Stop is a follow control, and Escape ends it too.
    const presentingSelf = model.presenting
      ? [
          h.span
            .attr('data-presence', 'presenting-self')
            .attr('role', 'status')
            .class(styles.presenting)
            .children(
              h.span.attr('data-part', 'present-label').children('Presenting'),
              h.span.attr('aria-hidden', 'true').children('·'),
              h.button
                .attr('type', 'button')
                .attr('data-part', 'present-stop')
                .attr('data-follow-control', '')
                .attr('aria-label', 'Stop presenting')
                .class(styles.presentButton)
                .on('click', WatchingMessage.PressedPresent({ on: false }))
                .children('Stop'),
            ),
        ]
      : []
    if (others.length === 0) return h.span.attr('data-presence', 'alone').children(...presentingSelf)
    const people = distinct(others)
    const count = `${String(model.view.watching)} watching`
    const named = (watcher: Watcher) => withOrigin(labelOf(watcher), watcher)
    const placed = (watcher: Watcher) => (whereOf(watcher) === '' ? named(watcher) : `${named(watcher)} · ${whereOf(watcher)}`)
    // The title names where each person is (Figma and Linear avatars on the object), so the button says what they see.
    const names = people.map(placed).join(', ')
    const followed = (watcher: Watcher) => model.following === followIdOf(watcher)
    const shown = people.slice(0, 3)
    const extra = people.length - shown.length
    // An agent wears its directory tile: its glyph, else its name's first letter; a person, initials.
    const face = (watcher: Watcher) => {
      const glyph = watcher.agent?.glyph ?? ''
      if (isMask(glyph))
        return h.span.class(classes(iconMasks[glyph], styles.glyph.header)).attr('data-part', 'glyph').attr('data-glyph', glyph).attr('aria-hidden', 'true')
      return watcher.agent === null ? initials(watcher) : watcher.agent.name.slice(0, 1).toUpperCase()
    }
    const tile = (watcher: Watcher, options: { readonly stacked: boolean; readonly ring: boolean; readonly fade: boolean }) => {
      const activity = activityOf(watcher)
      const tone = agentToneOf(watcher)
      return h.span
        .key(watcher.participant)
        .attr('data-watcher', followIdOf(watcher))
        .attr('data-color', model.colors[watcher.participant] ?? '')
        .attr('data-shape', isAgent(watcher) ? 'square' : 'circle')
        .attr('data-tone', tone === null ? undefined : String(tone))
        .attr('data-activity', activity ?? undefined)
        .class(
          classes(
            styles.avatar,
            styles.size.header,
            isAgent(watcher) && styles.agentShape,
            options.stacked && styles.stacked,
            options.fade && watcher.stale && styles.stale,
            paintOf(watcher, model.colors[watcher.participant], options.ring && followed(watcher)),
          ),
        )
        .children(
          face(watcher),
          ...(activity === null
            ? []
            : [
                h.span
                  .attr('data-part', 'activity')
                  .attr('aria-hidden', 'true')
                  .class(classes(styles.activity, activity === 'waiting-approval' && styles.waiting)),
              ]),
        )
    }
    const metaOf = (watcher: Watcher) => {
      const activity = activityOf(watcher)
      if (activity !== null) return activityWords[activity]
      return [watcher.kind, watcher.via, watcher.stale ? `away ${age(watcher.ageMillis)}` : ''].filter(Boolean).join(' · ')
    }
    const row = (watcher: Watcher) =>
      h.li
        .key(`${watcher.participant}:${watcher.via}`)
        .attr('data-kind', watcher.kind)
        .children(
          h.button
            .attr('type', 'button')
            .attr('data-follow', followIdOf(watcher))
            .attr('data-follow-control', '')
            .attr('aria-pressed', followed(watcher) ? 'true' : 'false')
            .attr('aria-label', withActivity(followed(watcher) ? `Stop following ${named(watcher)}` : `Follow ${named(watcher)}`, watcher))
            .class(classes(styles.row, styles.follow, watcher.stale && styles.rowStale))
            .on('click', WatchingMessage.PressedFollow({ participant: followIdOf(watcher), name: named(watcher) }))
            .children(
              tile(watcher, { stacked: false, ring: false, fade: false }).attr('aria-hidden', 'true'),
              h.span.class(styles.name).children(placed(watcher)),
              h.span.class(styles.meta).children(metaOf(watcher)),
              // The row's own verb (Linear's and Figma's people lists): what a press does, at its end.
              h.span
                .attr('data-part', 'follow-verb')
                .class(classes(styles.meta, followed(watcher) && styles.verbOn))
                .children(followed(watcher) ? 'Following' : 'Follow'),
            ),
        )
    // "Hide where I am" is the caller's own server-side preference, so it holds across tabs and devices; the avatar stays,
    // only the place goes (P1).
    const visibilityRow =
      model.shareWhere === null
        ? []
        : [
            h.li
              .key('presence-visibility')
              .attr('data-part', 'presence-visibility')
              .class(classes(styles.row, styles.visibility))
              .children(
                switchControl(h, {
                  id: 'presence-share-where',
                  label: 'Hide where I am',
                  checked: !model.shareWhere,
                  onToggle: WatchingMessage.ToggledVisibility(),
                  showLabel: true,
                  labelAfter: true,
                }),
              ),
          ]
    // Present, in the people list (M12); a person hiding where cannot present, so the row says why instead.
    const presentRow = h.li.key('presence-present').children(
      h.button
        .attr('type', 'button')
        .attr('data-part', 'present')
        .attr('disabled', model.shareWhere === false && !model.presenting ? '' : undefined)
        .attr('aria-pressed', model.presenting ? 'true' : 'false')
        .class(classes(styles.row, styles.follow))
        .on('click', WatchingMessage.PressedPresent({ on: !model.presenting }))
        .children(
          h.span.class(styles.name).children(model.presenting ? 'Stop presenting' : 'Present'),
          h.span.class(styles.meta).children(model.presenting ? 'Esc' : model.shareWhere === false ? 'Show where you are to present' : 'Others can follow you'),
        ),
    )
    const list = h.div.class(styles.list).children(
      h.ul
        .attr('aria-label', 'Watching this thread')
        .class(styles.rows)
        .children(...others.map(row), presentRow, ...visibilityRow),
    )
    // Everyone else is offered the presenter's view, never made to follow (D7): Follow is the people list's follow, Ignore
    // dismisses this presentation. A page that already follows the presenter is not asked. Any of the presenter's tabs may
    // be the one presenting: read every session, not one per person.
    const presenter = others.find(watcher => watcher.presenting && !model.ignored.includes(watcher.participant) && !followed(watcher))
    const presenterColor = presenter === undefined ? undefined : model.colors[presenter.participant]
    const banner =
      presenter === undefined
        ? []
        : [
            h.span
              .attr('data-presence', 'presenting')
              .attr('role', 'status')
              .attr('data-color', presenterColor ?? '')
              .class(classes(styles.presenting, isPersonColor(presenterColor) && styles.presentTone[presenterColor]))
              .children(
                h.span
                  .attr('data-part', 'present-who')
                  .class(classes(styles.presentWho, model.narrow && styles.presentWhoNarrow))
                  .children(`${named(presenter)} is presenting`),
                h.span.attr('aria-hidden', 'true').children('·'),
                h.button
                  .attr('type', 'button')
                  .attr('data-part', 'present-follow')
                  .attr('data-follow-control', '')
                  .attr('aria-label', `Follow ${named(presenter)}`)
                  .class(styles.presentButton)
                  .on('click', WatchingMessage.PressedFollow({ participant: followIdOf(presenter), name: named(presenter) }))
                  .children('Follow'),
                h.span.attr('aria-hidden', 'true').children('/'),
                h.button
                  .attr('type', 'button')
                  .attr('data-part', 'present-ignore')
                  .attr('aria-label', `Ignore ${named(presenter)}’s presentation`)
                  .class(styles.presentButton)
                  .on('click', WatchingMessage.PressedIgnore({ participant: presenter.participant }))
                  .children('Ignore'),
              ),
          ]
    // Figma tells the person followed; so does the header, beside the avatars. Any of a person's tabs may be the one
    // following: read every session, then name each person once.
    const followers = distinct(others.filter(watcher => watcher.following === self))
    const followedBy =
      followers.length === 0
        ? []
        : [
            h.span
              .attr('data-presence', 'followed-by')
              .attr('role', 'status')
              .class(classes(styles.followedBy, model.narrow && styles.followedByNarrow))
              .children(`${followers.map(labelOf).join(', ')} ${followers.length === 1 ? 'is' : 'are'} following you`),
          ]
    return h.div
      .attr('data-presence', 'watching')
      .class(styles.wrap)
      .children(
        ...presentingSelf,
        ...banner,
        ...followedBy,
        // The kit's Popover, the page's one popover contract (golden rule 15): a press on the stack, outside it or Escape
        // asks to close, and the focus goes back to the stack.
        Popover(h, {
          key: 'presence-list',
          props: { open: model.open, id: 'presence-list', triggerId: 'presence-chip', side: 'bottom', align: 'end', sideOffset: 4, collisionPadding: 8 },
          onEmit: {
            RequestedOpen: () => WatchingMessage.ListOpened(),
            RequestedClose: () => WatchingMessage.ListClosed(),
            Settled: () => undefined,
          },
          view: popover => {
            const portal = popover.portal(h.dialog.class(styles.floating))
            return h.span.class(styles.wrap).children(
              popover.trigger({
                element: h.button
                  .attr('id', 'presence-chip')
                  .attr('aria-label', `${count}: ${names}`)
                  .attr('data-tip', names)
                  .attr('data-tip-side', 'bottom')
                  .attr('aria-expanded', model.open ? 'true' : 'false')
                  .class(classes('group', styles.stack, model.narrow && styles.stackNarrow))
                  .children(
                    h.span
                      .attr('data-part', 'presence-face')
                      .class(classes(styles.face, extra > 0 && styles.faceCounted, model.open && styles.faceLit))
                      .children(
                        h.span
                          .attr('data-presence', 'avatars')
                          .attr('aria-hidden', 'true')
                          .class(styles.wrap)
                          .children(
                            ...shown.map((watcher, index) =>
                              tile(watcher, { stacked: index > 0, ring: true, fade: true }).attr('data-followed', followed(watcher) ? 'true' : undefined),
                            ),
                          ),
                        ...(extra > 0
                          ? [
                              h.span
                                .attr('data-part', 'presence-extra')
                                .attr('aria-hidden', 'true')
                                .children(`+${String(extra)}`),
                            ]
                          : []),
                      ),
                  ),
              }),
              ...(portal === undefined ? [] : [portal.children(popover.positioner(h.div.class(styles.floating)).children(popover.popup(list)))]),
            )
          },
        }),
      )
  },
})

export const Watching = WatchingNoDeps.pipe(
  Component.provide([Watch.layer, Announce.layer, Leave.layer, ReadVisibility.layer, SetVisibility.layer, ResolveColors.layer, PublishPresent.layer], {
    local: true,
  }),
)

export default { component: Watching, events: IslandEvents } satisfies IslandModule
