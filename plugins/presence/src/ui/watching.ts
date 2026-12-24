import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html, HtmlSubscription } from '@effect/ui/html'
import { Popover } from '@effect/ui-kit'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { classes } from '@notrecode/web-plugin/design'
import { iconMasks, isMask } from '@notrecode/web-plugin/icons'
import { PanelParts } from '@notrecode/web-plugin/panel'
import { switchControl } from '@notrecode/web-plugin/switch'
import { Duration, Effect, Predicate, Schema, Stream } from 'effect'
import { presenceLeave, PresenceView, presenceWatch, WatchAnswer, type Watcher } from '../contracts/heartbeat.ts'
import { presenceChanged, presenceSetStatus, PresenceStatus, presenceVisibility } from '../contracts/views.ts'
import { Here } from '../here.ts'
import { Status } from '../status.ts'
import { Avatar } from './avatar.ts'
import { AvatarPictures } from './avatar-pictures.ts'
import { PageReads } from './page-reads.ts'
import { BarPress, PresentPage, type PresentBarState } from './present.ts'
import { LeftPerson, RecentlyLeft } from './recently-left.ts'
import { isGuestSubject } from '@notrecode/runtime-contracts/guests'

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
  /** A heartbeat answered: the view, and who the viewer is; `sent` is whether it said this page presents. */
  Seen: { answer: WatchAnswer, sent: Schema.Boolean },
  /** `presence.changed` (or a follow announced at once) sent a new view. */
  Changed: { view: PresenceView },
  Failed: { error: Schema.String },
  /** The tab was hidden or the page is being unloaded. */
  Hidden: {},
  Shown: {},
  Left: {},
  /** `presence.visibility` answered (`shareWhere` null: it could not); the status and idle choice with it (M75). */
  VisibilityRead: { shareWhere: Schema.NullOr(Schema.Boolean), status: Schema.optionalKey(PresenceStatus), showIdle: Schema.optionalKey(Schema.Boolean) },
  /** Visible · Hide where I am · Invisible, picked in the people list (M75). */
  PickedStatus: { status: Schema.String },
  /** "Show when I'm idle", switched in the people list (M75). */
  ToggledIdle: {},
  VisibilitySet: { shareWhere: Schema.Boolean, status: Schema.optionalKey(PresenceStatus), showIdle: Schema.optionalKey(Schema.Boolean) },
  VisibilityFailed: { error: Schema.String },
  PressedFollow: { participant: Schema.String, name: Schema.String },
  /** `participants.resolve` named the watchers' colours (cobalt, green, ink) and their pictures' hashes (M20). */
  Colored: { colors: Schema.Record(Schema.String, Schema.String), avatars: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)) },
  /** One picture was read (`''`: it could not be, the initials stay). */
  Pictured: { hash: Schema.String, url: Schema.String },
  /** One of the other people here may have a new picture (M44): resolve them again. */
  FacesChanged: {},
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
  /** A beat told at once answered (a follow, Present or Stop, a take over): as `Seen`, and schedules nothing. */
  Announced: { answer: WatchAnswer, sent: Schema.Boolean, takeOver: Schema.Boolean },
  /** The bar under the header shrank to the header's chip (`key`: whose banner; `''`: none is shrunk). */
  Collapsed: { key: Schema.String },
  /** A press on this thread's bar (`present-bar.ts`), or on the header's chip once it shrank. */
  PressedBar: { press: BarPress },
  /** Recently left (M22): who left lately, as the page remembers them, and the time. */
  LeftChanged: { left: Schema.Array(LeftPerson), now: Schema.Number },
  LeftTicked: { now: Schema.Number },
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

/**
 * One `presence.watch` now: where this tab is, whom it follows and whether the page presents, read as it is sent, so the
 * answer is read against what it was told.
 */
const beat = (
  input: {
    readonly client: KernelClient['Service']
    readonly thread: string
    readonly session: string
    readonly following: string
    readonly takeOver: boolean
  },
  toMessage: (answer: WatchAnswer, sent: boolean) => WatchingMessage,
) =>
  Effect.suspend(() => {
    const presenting = PresentPage.now()
    return input.client
      .invoke(presenceWatch, {
        thread: input.thread,
        via: 'web',
        session: input.session,
        focus: PageReads.focusNow(),
        following: input.following === '' ? null : input.following,
        presenting,
        ...(input.takeOver && presenting ? { takeOver: true } : {}),
      })
      .pipe(
        Effect.match({
          onSuccess: answer => toMessage(answer, presenting),
          onFailure: error => WatchingMessage.Failed({ error: failure(error, 'Presence could not be read') }),
        }),
      )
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
          Effect.andThen(beat({ client, thread, session, following, takeOver: false }, (answer, sent) => WatchingMessage.Seen({ answer, sent }))),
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
        beat({ client, thread, session, following, takeOver: false }, (answer, sent) => WatchingMessage.Announced({ answer, sent, takeOver: false }))
    }),
  )
}

/** "Take over from Sam?" answered yes: one beat that ends Sam's presentation and starts this page's (M12). */
export class TakeOver extends Command.Service<TakeOver>()('presence-watching/TakeOver', {
  args: { session: Schema.String, following: Schema.String },
  success: WatchingMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const thread = yield* threadOf

      return ({ session, following }) =>
        beat({ client, thread, session, following, takeOver: true }, (answer, sent) => WatchingMessage.Announced({ answer, sent, takeOver: true }))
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
            onSuccess: answer => WatchingMessage.VisibilityRead({ shareWhere: answer.where, status: answer.status, showIdle: answer.showIdle }),
            onFailure: () => WatchingMessage.VisibilityRead({ shareWhere: null }),
          }),
        )
    }),
  )
}

/** `presence.setStatus` (M75): the status or the idle choice, stored on the server for every tab, device and terminal. */
export class SetStatus extends Command.Service<SetStatus>()('presence-watching/SetStatus', {
  args: { status: Schema.optionalKey(PresenceStatus), showIdle: Schema.optionalKey(Schema.Boolean) },
  success: WatchingMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return input =>
        client.invoke(presenceSetStatus, input).pipe(
          Effect.match({
            onSuccess: answer => WatchingMessage.VisibilitySet({ shareWhere: answer.where, status: answer.status, showIdle: answer.showIdle }),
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

      return ({ ids }) => AvatarPictures.resolve(client, ids).pipe(Effect.map(WatchingMessage.Colored))
    }),
  )
}

/** One watcher's picture, read once for the whole page (`avatar-pictures.ts`). */
export class LoadPicture extends Command.Service<LoadPicture>()('presence-watching/LoadPicture', {
  args: { hash: Schema.String },
  success: WatchingMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ hash }) => AvatarPictures.load(client, hash).pipe(Effect.map(url => WatchingMessage.Pictured({ hash, url })))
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
  /** Whether the caller shares where it is (false while Invisible); null until `presence.visibility` answers. */
  shareWhere: Schema.NullOr(Schema.Boolean),
  /** Who sees the caller, and whether they see it idle (M75); null until `presence.visibility` answers. */
  status: Schema.NullOr(PresenceStatus),
  showIdle: Schema.NullOr(Schema.Boolean),
  error: Schema.NullOr(Schema.String),
  /** Each watcher's avatar colour, by participant; `asked` the ids already asked for. */
  colors: Schema.Record(Schema.String, Schema.String),
  asked: Schema.Array(Schema.String),
  /** Each watcher's picture hash, and each picture's URL by hash (`''` while it loads or once it failed). */
  avatars: Schema.Record(Schema.String, Schema.String),
  pictures: Schema.Record(Schema.String, Schema.String),
  /** Who the page follows (`''`: nobody). */
  following: Schema.String,
  narrow: Schema.Boolean,
  /** Whether this page presents (M12). */
  presenting: Schema.Boolean,
  /** Presenters whose banner this tab dismissed; one that stops presenting leaves, so its next presentation asks again. */
  ignored: Schema.Array(Schema.String),
  /** Whether the server said this page's presentation is the thread's one (M12: one presenter per thread). */
  confirmed: Schema.Boolean,
  /** The presenter a Present here would take over from, while "Take over from Sam?" waits for an answer. */
  asking: Schema.NullOr(Schema.String),
  /** "Take over" was pressed: the next beat that says this page presents ends the other presentation. */
  takeOver: Schema.Boolean,
  /** The banner (`presenter`, `viewer:<participant>`) that shrank from the bar to the header's chip; `''`: none. */
  collapsed: Schema.String,
  /** Recently left (M22): the page's memory, and the clock its "left 4m ago" reads. */
  left: Schema.Array(LeftPerson),
  now: Schema.Number,
})
type WatchingModel = typeof WatchingModel.Type

/** Who a press follows: an agent by its identity (M38), else by its run (`run:<id>`, Zed's follow), a person by itself. */
const followIdOf = (watcher: Watcher) => Here.followOf(watcher)
/** One face of the stack, by its run for an agent: two runs of one agent are two faces, though a press follows the agent. */
const watcherIdOf = (watcher: Watcher) => (isAgent(watcher) && watcher.runId !== null ? `run:${watcher.runId}` : watcher.participant)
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

/** Participants other than `self` presenting in a view: the presentation a Present here would take over. */
const presentersElse = (view: PresenceView, self: string) => [...presentersOf(view)].filter(participant => participant !== self)

/**
 * What a beat's answer means for this page's presentation (M12). The server keeps one presenter per thread, and never
 * lets a guest, or a person hiding where they are (in this tab or another one), present:
 * - granted: the presentation is the thread's, and any question is settled;
 * - refused while someone else presents, before it was ever granted: ask "Take over from Sam?" (a beat that raced the
 *   take over is not an answer);
 * - refused otherwise (it was granted and someone took over, the person hid where in another tab, a guest): the page stops.
 */
const verdictOf = (model: WatchingModel, answer: WatchAnswer, sent: boolean, tookOver: boolean) => {
  const kept = { confirmed: model.confirmed, asking: model.asking, takeOver: model.takeOver, stop: false }
  if (!sent || !model.presenting) return kept
  if (answer.self.presenting) return { confirmed: true, asking: null, takeOver: false, stop: false }
  const others = presentersElse(viewOf(answer), answer.self.participant)
  if (others.length > 0 && !model.confirmed && !tookOver) return model.takeOver ? kept : { ...kept, asking: model.asking ?? others[0] ?? null }
  return { confirmed: false, asking: null, takeOver: false, stop: true }
}

/**
 * When the presenter stops, the people following them stop too (Figma's spotlight): the followed one was presenting and
 * is still listed, no longer presenting. One no longer listed only stepped away (a hidden tab, a lapsed lease, another
 * thread it took its followers to).
 */
const presenterStopped = (before: PresenceView | null, after: PresenceView, following: string) => {
  if (before === null || following === '') return false
  const was = before.watchers.some(watcher => watcher.participant === following && watcher.presenting)
  const listed = after.watchers.some(watcher => watcher.participant === following)

  return was && listed && !after.watchers.some(watcher => watcher.participant === following && watcher.presenting)
}

/** This tab's own lease says it no longer presents (taken over, hidden where in another tab): ask the server at once. */
const ownLeaseDropped = (model: WatchingModel, view: PresenceView) => {
  const own = view.watchers.filter(watcher => watcher.session === model.session)
  return model.presenting && model.confirmed && own.length > 0 && !own.some(watcher => watcher.presenting)
}

/** Whom the page follows: a person by participant, so a follow of anything else never matches a presenter. */
const unfollowIf = (stopped: boolean) => (stopped ? [IslandEvents.RunCommand({ command: 'presence.unfollow', input: {} })] : [])

/**
 * The spotlight this thread shows (M12): a question to take over, this page presenting, or another person presenting
 * that this page neither ignored nor follows. `key` names the banner, so it shrinks once (after 8 s) per presentation.
 */
const spotOf = (model: WatchingModel) => {
  if (model.view === null || model.self === null) return null
  const self = model.self
  const view = model.view
  const others = othersOf(view, self)
  const followersOf = (participant: string) =>
    distinct(view.watchers.filter(watcher => watcher.following === participant && watcher.participant !== participant)).length
  const nameOf = (participant: string) => {
    const watcher = others.find(each => each.participant === participant)
    return watcher === undefined ? participant : labelOf(watcher)
  }
  if (model.asking !== null)
    return {
      key: 'ask',
      participant: model.asking,
      bar: { role: 'ask', who: nameOf(model.asking), color: model.colors[model.asking] ?? '', following: 0 },
    } as const
  if (model.presenting)
    return { key: 'presenter', participant: self, bar: { role: 'presenter', who: '', color: model.colors[self] ?? '', following: followersOf(self) } } as const
  const presenter = others.find(watcher => watcher.presenting && !model.ignored.includes(watcher.participant) && model.following !== followIdOf(watcher))
  if (presenter === undefined) return null
  return {
    key: `viewer:${presenter.participant}`,
    participant: presenter.participant,
    bar: { role: 'viewer', who: labelOf(presenter), color: model.colors[presenter.participant] ?? '', following: followersOf(presenter.participant) },
  } as const
}

/** The bar under the header, until it shrinks to the header's chip; a question to take over never shrinks. */
const barOf = (model: WatchingModel): PresentBarState | null => {
  const spot = spotOf(model)
  return spot === null || (spot.key !== 'ask' && model.collapsed === spot.key) ? null : spot.bar
}

/**
 * `presence.follow`'s input: the follow frame wears the followed one's colour when it has one; an agent followed by its
 * identity is followed from this thread (M38), whose runs of it the follow watches.
 */
const followInput = (participant: string, name: string, color: string | undefined, thread: string) => {
  const placed = Here.followsAgent(participant) && thread !== '' ? { participant, name, thread } : { participant, name }
  return color === undefined ? placed : { ...placed, color }
}

/** "N following", the presenter's count. */
const followingOf = (bar: PresentBarState) => `${String(bar.following)} following`

/** Shrinks the bar after `collapseMillis` (owner round: a banner that stays is noise; the chip keeps Stop and Follow). */
const collapseMillis = 8_000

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
  /** Recently left (M22): dimmer than away, and no press. */
  rowLeft: css.class({ paddingInline: 0.75, fontSize: 'sm', opacity: 0.4 }),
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
  /**
   * The name and its facts: one line on a wide page; two on a phone, where "anthony · message 12", "human · web" and
   * Follow on one 320 px line cut the name to a few letters.
   */
  text: css.class({
    display: 'contents',
    phone: { display: 'flex', flex: '1', flexDirection: 'column', gap: 0.25, minWidth: 0, '& > *': { flex: 'none', maxWidth: '100%' } },
  }),
  verbOn: css.class({ color: 'fg' }),
  visibility: css.class({ borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border', marginTop: 0.5, paddingInline: 0.5 }),
  /** Invisible (M75): a quiet word with its struck eye beside the stack, never a colour others would take for a person. */
  invisibleMark: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.5,
    marginRight: 0.75,
    paddingInline: 0.75,
    height: '22px',
    borderRadius: 'sm',
    borderWidth: '1px',
    borderStyle: 'dashed',
    borderColor: 'border',
    color: 'fg-muted',
    fontSize: '2xs',
    fontWeight: 'medium',
    whiteSpace: 'nowrap',
  }),
  invisibleIcon: css.class({ width: '12px', height: '12px', flex: 'none' }),
  /** At phone width the header keeps the eye alone; the status role and tip still say the word. */
  invisibleWordNarrow: css.class({ position: 'absolute', width: '1px', height: '1px', overflow: 'hidden', clipPath: 'inset(50%)', whiteSpace: 'nowrap' }),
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
  /** Present (M12): the bar, shrunk to the header after 8 s: a flat chip outlined in the presenter's colour. */
  presenting: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    height: '24px',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderRadius: 'sm',
    fontSize: '2xs',
    whiteSpace: 'nowrap',
  }),
  /** One colour class per chip (an atomic class does not override another): the presenter's, the page's own, or none. */
  presentPlain: css.class({ borderColor: 'border', color: 'fg' }),
  presentTone: {
    cobalt: css.class({ borderColor: 'accent', color: 'accent' }),
    green: css.class({ borderColor: 'success', color: 'success' }),
    ink: css.class({ borderColor: 'fg', color: 'fg' }),
  },
  presentWho: css.class({ maxWidth: '180px', overflow: 'hidden', textOverflow: 'ellipsis' }),
  /**
   * At phone width the header holds the title, this chip and the avatars on one line beside the title's 160 px floor
   * (`header-measures.ts`, threads), with each press 44 px wide: the words give way and the outline carries the colour,
   * so Follow and Ignore (or the count and Stop) fit with the avatars in 150 px of a 390 px phone.
   */
  presentingWide: css.class({ gap: 0.75, marginRight: 0.75, paddingInline: 0.75 }),
  presentingNarrow: css.class({ gap: 0.25, marginRight: 0.5, paddingInline: 0.25 }),
  presentDot: css.class({ display: 'inline-block', flex: 'none', width: '6px', height: '6px', borderRadius: 'full', backgroundColor: 'currentColor' }),
  /** The presenter's own chip is in the page's accent, as its bar is. */
  presentSelf: css.class({ borderColor: 'accent', color: 'accent' }),
  presentMuted: css.class({ color: 'fg-muted' }),
  presentButton: css.class({
    position: 'relative',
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
  /** At phone width each press is 44 px tall and at least as wide, the chip still 24 px. */
  presentButtonNarrow: css.class({
    _before: { content: '""', position: 'absolute', top: '50%', left: '50%', width: 'max(100%, 44px)', height: '44px', transform: 'translate(-50%, -50%)' },
  }),
}

/** The tile's fill and, when followed, its ring: the agent's tone, the person's colour, else the quiet grey. */
const paintOf = (watcher: Watcher, color: string | undefined, followed: boolean) => {
  const tone = agentToneOf(watcher)
  const ring = tone !== null ? (styles.agentRing[tone] ?? '') : isPersonColor(color) ? styles.ring[color] : ''
  return classes(fillOf(watcher, color), followed && styles.followed, followed && ring)
}

/** What the Present row says beside its label: how to stop, why this person cannot present, or what presenting does. */
const presentHint = (model: WatchingModel) => {
  if (model.presenting) return 'Esc'
  if (model.status === 'invisible') return 'Be visible to present'
  if (model.shareWhere === false) return 'Show where you are to present'
  return 'Others can follow you'
}

/** Who left this thread lately (M22), to list dimmed under the people here: never one listed here again, never counted. */
const leftHere = (model: WatchingModel) => {
  const view = model.view
  if (view === null) return []
  const here = new Set(view.watchers.map(watcher => watcher.participant))
  return RecentlyLeft.shownAt(model.left, model.now).filter(person => person.thread === view.thread && !here.has(person.participant))
}

const WatchingDef = Html.component({ name: 'Watching', model: WatchingModel, message: WatchingMessage, events: IslandEvents })

/** The other people here, for `AvatarPictures.changes`: the faces the stack draws. */
const othersHere = (model: WatchingModel) =>
  model.view === null || model.self === null ? '' : AvatarPictures.people(distinct(othersOf(model.view, model.self)))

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
      status: null,
      showIdle: null,
      error: null,
      colors: {},
      asked: [],
      avatars: {},
      pictures: {},
      following,
      narrow: false,
      presenting: PresentPage.now(),
      ignored: [],
      confirmed: false,
      asking: null,
      takeOver: false,
      collapsed: '',
      left: [],
      now: 0,
    }).run(Watch.make({ session, delayMillis: 0, following }))
  },
  update: {
    ListOpened: $ => $.evolve({ open: true }).run(...($.model.shareWhere === null ? [ReadVisibility.make()] : [])),
    ListClosed: $ => $.evolve({ open: false }),
    // A page that started presenting before the chip knew it hides where stops now: the server never announced it (M12).
    VisibilityRead: ($, { shareWhere, status, showIdle }) =>
      $.evolve({ shareWhere, status: status ?? null, showIdle: showIdle ?? null }).run(
        ...(shareWhere === false && $.model.presenting ? [PublishPresent.make({ on: false })] : []),
      ),
    // Drawn at once, then held by the server's answer (`VisibilitySet`).
    PickedStatus: ($, { status }) => {
      const picked = Status.parse(status)
      if (picked === undefined || picked === $.model.status) return $
      return $.evolve({ status: picked }).run(SetStatus.make({ status: picked }))
    },
    ToggledIdle: $ => $.run(SetStatus.make({ showIdle: $.model.showIdle === false })),
    // Hiding where or going Invisible ends presenting (M12): the page stops, not only this lease.
    VisibilitySet: ($, { shareWhere, status, showIdle }) =>
      $.evolve({ shareWhere, status: status ?? $.model.status, showIdle: showIdle ?? $.model.showIdle, error: null }).run(
        ...(!shareWhere && $.model.presenting ? [PublishPresent.make({ on: false })] : []),
      ),
    // `PickedStatus` drew the choice before the server held it: a refusal reads back the one it holds, or the list
    // would keep claiming Invisible (or Visible) for a person the others see otherwise.
    VisibilityFailed: ($, { error }) => $.evolve({ error }).run(ReadVisibility.make()),
    // A heartbeat that landed after the tab was hidden renewed the lease: leave again, schedule nothing.
    Seen: ($, { answer, sent }) => {
      if ($.model.hidden) return $.run(Leave.make({ session: $.model.session }))
      const view = viewOf(answer)
      const { stop, ...verdict } = verdictOf($.model, answer, sent, false)
      const next = { ...$.model, ...verdict, view, self: answer.self.participant, error: null, ignored: stillIgnored($.model.ignored, view) }
      const colors = askColors(next)
      const beat = Watch.make({ session: $.model.session, delayMillis: answer.heartbeatMillis, following: $.model.following })
      return $.set({ ...next, asked: colors.asked })
        .run(beat, ...(colors.ids.length === 0 ? [] : [ResolveColors.make({ ids: colors.ids })]), ...(stop ? [PublishPresent.make({ on: false })] : []))
        .emit(...unfollowIf(presenterStopped($.model.view, view, $.model.following)))
    },
    Announced: ($, { answer, sent, takeOver }) => {
      if ($.model.hidden) return $
      const view = viewOf(answer)
      const { stop, ...verdict } = verdictOf($.model, answer, sent, takeOver)
      const next = { ...$.model, ...verdict, view, self: answer.self.participant, error: null, ignored: stillIgnored($.model.ignored, view) }
      const colors = askColors(next)
      return $.set({ ...next, asked: colors.asked })
        .run(...(colors.ids.length === 0 ? [] : [ResolveColors.make({ ids: colors.ids })]), ...(stop ? [PublishPresent.make({ on: false })] : []))
        .emit(...unfollowIf(presenterStopped($.model.view, view, $.model.following)))
    },
    Changed: ($, { view }) => {
      if ($.model.hidden) return $
      const colors = askColors({ ...$.model, view })
      // Taken over, or hidden where in another tab: this tab's own lease says so first; the server's answer decides.
      const verify = ownLeaseDropped($.model, view) ? [Announce.make({ session: $.model.session, following: $.model.following })] : []
      return $.evolve({ view, asked: colors.asked, ignored: stillIgnored($.model.ignored, view) })
        .run(...(colors.ids.length === 0 ? [] : [ResolveColors.make({ ids: colors.ids })]), ...verify)
        .emit(...unfollowIf(presenterStopped($.model.view, view, $.model.following)))
    },
    Failed: ($, { error }) => $.evolve({ error }),
    Hidden: $ => ($.model.hidden ? $ : $.evolve({ hidden: true, open: false }).run(Leave.make({ session: $.model.session }))),
    Shown: $ => ($.model.hidden ? $.evolve({ hidden: false }).run(Watch.make({ session: $.model.session, delayMillis: 0, following: $.model.following })) : $),
    Left: $ => $,
    Colored: ($, { colors, avatars }) => {
      const next = AvatarPictures.unloaded($.model, avatars ?? {}, Object.keys(colors))
      return $.evolve({ colors: { ...$.model.colors, ...colors }, avatars: next.avatars, pictures: next.pictures }).run(
        ...next.hashes.map(hash => LoadPicture.make({ hash })),
      )
    },
    Pictured: ($, { hash, url }) => $.evolve({ pictures: { ...$.model.pictures, [hash]: url } }),
    FacesChanged: $ => {
      const people = othersHere($.model)
      return people === '' ? $ : $.run(ResolveColors.make({ ids: AvatarPictures.idsOf(people) }))
    },
    // A hidden tab left the thread: it announces nothing until it is shown again.
    FollowingChanged: ($, { participant }) => {
      // The first value repeats the mount's own read, which its first heartbeat already tells.
      if (participant === $.model.following) return $
      const followed = $.evolve({ following: participant })
      return $.model.hidden ? followed : followed.run(Announce.make({ session: $.model.session, following: participant }))
    },
    WidthChanged: ($, { narrow }) => $.evolve({ narrow, open: false }),
    // One presenter per thread: a Present while someone else presents asks first ("Take over from Sam?").
    PressedPresent: ($, { on }) => {
      const closed = $.evolve({ open: false })
      const others = on && !$.model.presenting && $.model.view !== null && $.model.self !== null ? presentersElse($.model.view, $.model.self) : []
      const other = others[0]
      return other === undefined ? closed.run(PublishPresent.make({ on })) : closed.evolve({ asking: other, takeOver: false })
    },
    // The lease says so at once (a hidden tab says it when shown again), so everyone else's banner comes or goes now.
    // A person hiding where cannot present (the palette's Present included): the page stops rather than claim it does.
    PresentingChanged: ($, { on }) => {
      if ($.model.presenting === on) return $
      if (on && $.model.shareWhere === false) return $.run(PublishPresent.make({ on: false }))
      if (!on) {
        const ended = $.evolve({ presenting: false, confirmed: false, asking: null, takeOver: false })
        return $.model.hidden ? ended : ended.run(Announce.make({ session: $.model.session, following: $.model.following }))
      }
      // The palette's Present while someone else presents asks too; a Present after "Take over" takes over.
      const others = $.model.view !== null && $.model.self !== null ? presentersElse($.model.view, $.model.self) : []
      const turned = $.evolve({ presenting: true, confirmed: false, asking: $.model.takeOver ? null : ($.model.asking ?? others[0] ?? null) })
      const read = $.model.shareWhere === null ? [ReadVisibility.make()] : []
      const tell = $.model.takeOver ? TakeOver : Announce
      return $.model.hidden ? turned.run(...read) : turned.run(tell.make({ session: $.model.session, following: $.model.following }), ...read)
    },
    Collapsed: ($, { key }) => $.evolve({ collapsed: key }),
    // The bar's presses, and the header chip's once it shrank: the same moves as the people list's.
    PressedBar: ($, { press }) => {
      const spot = spotOf($.model)
      switch (press) {
        case 'stop':
          return $.model.presenting ? $.run(PublishPresent.make({ on: false })) : $
        case 'follow':
          return spot === null || spot.bar.role !== 'viewer'
            ? $
            : $.emit(
                IslandEvents.RunCommand({
                  command: 'presence.follow',
                  input: followInput(spot.participant, spot.bar.who, $.model.colors[spot.participant], $.model.view?.thread ?? ''),
                }),
              )
        case 'ignore':
          return spot === null || spot.bar.role !== 'viewer' ? $ : $.evolve({ ignored: [...$.model.ignored, spot.participant] })
        case 'take-over':
          if ($.model.asking === null) return $
          return $.model.presenting
            ? $.evolve({ asking: null, takeOver: true }).run(TakeOver.make({ session: $.model.session, following: $.model.following }))
            : $.evolve({ asking: null, takeOver: true }).run(PublishPresent.make({ on: true }))
        case 'cancel':
          return $.model.presenting ? $.evolve({ asking: null }).run(PublishPresent.make({ on: false })) : $.evolve({ asking: null })
      }
    },
    PressedIgnore: ($, { participant }) => $.evolve({ ignored: [...$.model.ignored, participant] }),
    // The followed one's press stops; any other follows them, in their colour for the frame.
    PressedFollow: ($, { participant, name }) => {
      const closed = $.evolve({ open: false })
      if ($.model.following === participant) return closed.emit(IslandEvents.RunCommand({ command: 'presence.unfollow', input: {} }))
      return closed.emit(
        IslandEvents.RunCommand({ command: 'presence.follow', input: followInput(participant, name, $.model.colors[participant], $.model.view?.thread ?? '') }),
      )
    },
    // The reading marks (M19) move with the reader about 700 ms after a scroll rests; a hidden tab tells nothing.
    PlaceSettled: $ => ($.model.hidden ? $ : $.run(Announce.make({ session: $.model.session, following: $.model.following }))),
    LeftChanged: ($, { left, now }) => $.evolve({ left, now }),
    LeftTicked: ($, { now }) => $.evolve({ now }),
  },
  subscriptions: ({ model }) => {
    const spot = spotOf(model)
    const bar = barOf(model)

    return [
      // Who the page follows marks an avatar and turns its press into a stop (owner round 40).
      Subscription.make('following', PageReads.followingChanges.pipe(Stream.map(participant => WatchingMessage.FollowingChanged({ participant })))),
      Subscription.make('visibility', PageReads.tabVisibility.pipe(Stream.map(hidden => (hidden ? WatchingMessage.Hidden() : WatchingMessage.Shown())))),
      // The faces were resolved once; a picture changed since redraws with no reload (M44).
      othersHere(model) !== '' && Subscription.make('presence-faces', othersHere(model), ids => AvatarPictures.changes(ids, WatchingMessage.FacesChanged())),
      HtmlSubscription.onMediaQuery(narrowQuery, narrow => WatchingMessage.WidthChanged({ narrow })),
      // Present (M12): the page's presenting, from any chip or the palette; Escape is listened to only while presenting.
      Subscription.make('presenting', PresentPage.changes.pipe(Stream.map(on => WatchingMessage.PresentingChanged({ on })))),
      model.presenting && Subscription.make('present-escape', PresentPage.escapes.pipe(Stream.map(() => WatchingMessage.PressedPresent({ on: false })))),
      // The bar under the header (`present-bar.ts`) draws what this chip says, and hands its presses back.
      Subscription.make('present-bar', [JSON.stringify(bar)] as const, () =>
        Stream.unwrap(threadOf.pipe(Effect.map(thread => PresentPage.barShown(thread, bar)))),
      ),
      Subscription.make(
        'present-bar-presses',
        Stream.unwrap(threadOf.pipe(Effect.map(thread => Stream.merge(PresentPage.barPresses(thread), PresentPage.barHeld(thread))))).pipe(
          Stream.map(press => WatchingMessage.PressedBar({ press })),
        ),
      ),
      // After 8 s the bar shrinks to the header's chip, once per presentation; a question to take over waits for an answer.
      spot !== null &&
        spot.key !== 'ask' &&
        model.collapsed !== spot.key &&
        Subscription.make('present-collapse', [spot.key] as const, ([key]) =>
          Stream.fromEffect(Effect.sleep(Duration.millis(collapseMillis)).pipe(Effect.as(WatchingMessage.Collapsed({ key })))),
        ),
      spot === null && model.collapsed !== '' && Subscription.make('present-uncollapse', Stream.succeed(WatchingMessage.Collapsed({ key: '' }))),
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
      // Recently left (M22): the page's memory, and a coarse clock only while a "left 4m ago" is drawn.
      Subscription.make('presence-left', RecentlyLeft.changes.pipe(Stream.map(({ left, now }) => WatchingMessage.LeftChanged({ left, now })))),
      leftHere(model).length > 0 && Subscription.make('presence-left-tick', RecentlyLeft.ticks.pipe(Stream.map(now => WatchingMessage.LeftTicked({ now })))),
    ]
  },
  view: (h, model) => {
    if (model.error !== null) return h.span.attr('data-presence', 'error').attr('role', 'status').attr('data-tip', model.error)
    // Until the first heartbeat answers nobody is known, not nobody watching (golden rule 19).
    if (model.view === null || model.self === null) return h.span.attr('data-presence', 'reading')
    const self = model.self
    const others = othersOf(model.view, self)
    // Present (M12): once the bar under the header shrank (after 8 s), the header keeps a chip in the presenter's colour
    // with the same moves: Follow and Ignore for everyone else, "N following" and Stop for the presenter.
    const spot = spotOf(model)
    const shrunk = spot !== null && spot.key !== 'ask' && model.collapsed === spot.key ? spot : null
    const chipButton = (part: string, label: string, text: string, press: BarPress, followControl: boolean) =>
      h.button
        .attr('type', 'button')
        .attr('data-part', part)
        .attr('data-follow-control', followControl ? '' : undefined)
        .attr('aria-label', label)
        .class(classes(styles.presentButton, model.narrow && styles.presentButtonNarrow))
        .on('click', WatchingMessage.PressedBar({ press }))
        .children(text)
    const compact =
      shrunk === null
        ? []
        : [
            h.span
              .attr('data-presence', 'present-chip')
              .attr('data-role', shrunk.bar.role)
              .attr('data-color', shrunk.bar.color)
              .attr('role', 'status')
              // A phone's header fits its pinned chips beside the title or folds them into the ⋯ (`FitHeader`): there the
              // chip keeps its presses in the presenter's colour (the presenter's, a dot and the count) and names the rest
              // for a screen reader.
              .attr(
                'aria-label',
                model.narrow ? (shrunk.bar.role === 'presenter' ? `Presenting, ${followingOf(shrunk.bar)}` : `${shrunk.bar.who} is presenting`) : undefined,
              )
              .attr('data-tip', model.narrow && shrunk.bar.role !== 'presenter' ? `${shrunk.bar.who} is presenting` : undefined)
              .class(
                classes(
                  styles.presenting,
                  model.narrow ? styles.presentingNarrow : styles.presentingWide,
                  shrunk.bar.role === 'presenter'
                    ? styles.presentSelf
                    : isPersonColor(shrunk.bar.color)
                      ? styles.presentTone[shrunk.bar.color]
                      : styles.presentPlain,
                ),
              )
              .children(
                ...(model.narrow && shrunk.bar.role === 'presenter' ? [h.span.attr('aria-hidden', 'true').class(styles.presentDot)] : []),
                ...(shrunk.bar.role === 'presenter'
                  ? [
                      ...(model.narrow ? [] : [h.span.attr('data-part', 'present-label').children('Presenting')]),
                      h.span
                        .attr('data-part', 'present-count')
                        .attr('aria-hidden', model.narrow ? 'true' : undefined)
                        .class(styles.presentMuted)
                        .children(model.narrow ? String(shrunk.bar.following) : followingOf(shrunk.bar)),
                      chipButton('present-stop', 'Stop presenting', 'Stop', 'stop', true),
                    ]
                  : [
                      ...(model.narrow ? [] : [h.span.attr('data-part', 'present-who').class(styles.presentWho).children(shrunk.bar.who)]),
                      chipButton('present-follow', `Follow ${shrunk.bar.who}`, 'Follow', 'follow', true),
                      chipButton('present-ignore', `Ignore ${shrunk.bar.who}’s presentation`, '×', 'ignore', false),
                    ]),
              ),
          ]
    // Invisible (M75): nobody else sees this page's person, so the header says so, alone or not; the server marks the
    // reader's own watchers, so a choice made on another device shows here at the next view.
    const invisibleMark = Status.invisibleIn(model.view.watchers, self)
      ? [
          h.span
            .key('presence-invisible')
            .attr('data-presence', 'invisible')
            .attr('role', 'status')
            .attr('data-tip', 'Invisible: nobody else sees you. Change it in the people list or Settings › Presence.')
            .attr('data-tip-side', 'bottom')
            .class(styles.invisibleMark)
            .children(
              h.span.class(classes(iconMasks.eyeOff, styles.invisibleIcon)).attr('aria-hidden', 'true'),
              h.span.class(model.narrow ? styles.invisibleWordNarrow : undefined).children('Invisible'),
            ),
        ]
      : []
    if (others.length === 0) return h.span.attr('data-presence', 'alone').children(...invisibleMark, ...compact)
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
      return watcher.agent === null ? initials(watcher) : Avatar.agentLetter(watcher.agent)
    }
    const tile = (watcher: Watcher, options: { readonly stacked: boolean; readonly ring: boolean; readonly fade: boolean }) => {
      const activity = activityOf(watcher)
      const tone = agentToneOf(watcher)
      const url = AvatarPictures.urlOf(model, watcher)
      return h.span
        .key(watcher.participant)
        .attr('data-watcher', watcherIdOf(watcher))
        .attr('data-color', model.colors[watcher.participant] ?? '')
        .attr('data-photo', url === '' ? undefined : 'on')
        .attr('data-shape', isAgent(watcher) ? 'square' : 'circle')
        .attr('data-tone', tone === null ? undefined : String(tone))
        .attr('data-agent-identity', watcher.agent?.identity)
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
          ...Avatar.photo(h, watcher, url, 'header'),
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
              h.span.class(styles.text).children(h.span.class(styles.name).children(placed(watcher)), h.span.class(styles.meta).children(metaOf(watcher))),
              // The row's own verb (Linear's and Figma's people lists): what a press does, at its end.
              h.span
                .attr('data-part', 'follow-verb')
                .class(classes(styles.meta, followed(watcher) && styles.verbOn))
                .children(followed(watcher) ? 'Following' : 'Follow'),
            ),
        )
    // Recently left (M22): their face and "left 4m ago", dimmed; nothing to press, they are gone.
    const leftRow = (person: LeftPerson) => {
      const look = { participant: person.participant, kind: 'human' as const, name: person.name, agent: null }
      return h.li
        .key(`left:${person.participant}`)
        .attr('data-part', 'presence-left')
        .attr('data-left', person.participant)
        .class(classes(styles.row, styles.rowLeft))
        .children(
          h.span
            .attr('aria-hidden', 'true')
            .attr('data-color', model.colors[person.participant] ?? '')
            .attr('data-shape', 'circle')
            .attr('data-photo', AvatarPictures.urlOf(model, look) === '' ? undefined : 'on')
            .class(classes(styles.avatar, styles.size.header, fillOf(look, model.colors[person.participant])))
            .children(initials(look), ...Avatar.photo(h, look, AvatarPictures.urlOf(model, look), 'header')),
          h.span.class(styles.name).children(labelOf(look)),
          h.span
            .attr('data-part', 'presence-left-time')
            .class(styles.meta)
            .children(RecentlyLeft.ago(model.now - person.at)),
        )
    }
    // Who sees the caller (M75) is its own server-side choice, so it holds across tabs, devices and terminals: Visible,
    // Hide where I am (the avatar stays, only the place goes, P1) or Invisible (nothing of it shows to anyone else).
    const status = model.status ?? (model.shareWhere === false ? 'hide-where' : 'visible')
    const visibilityRow =
      model.shareWhere === null
        ? []
        : [
            h.li
              .key('presence-visibility')
              .attr('id', 'presence-status')
              .attr('data-part', 'presence-visibility')
              .class(classes(styles.row, styles.visibility))
              .children(
                PanelParts.segmented(h, {
                  label: 'Who sees you',
                  value: status,
                  options: Status.choices,
                  marker: 'data-presence-status',
                  choice: true,
                  onPick: picked => WatchingMessage.PickedStatus({ status: picked }),
                }),
              ),
            ...(status === 'invisible'
              ? []
              : [
                  h.li
                    .key('presence-idle')
                    .attr('data-part', 'presence-idle')
                    .class(styles.row)
                    .children(
                      switchControl(h, {
                        id: 'presence-show-idle',
                        label: Status.idleLabel,
                        checked: model.showIdle !== false,
                        onToggle: WatchingMessage.ToggledIdle(),
                        showLabel: true,
                        labelAfter: true,
                      }),
                    ),
                ]),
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
        .children(h.span.class(styles.name).children(model.presenting ? 'Stop presenting' : 'Present'), h.span.class(styles.meta).children(presentHint(model))),
    )
    const list = h.div.class(styles.list).children(
      h.ul
        .attr('aria-label', 'Watching this thread')
        .class(styles.rows)
        // A guest can follow a presentation but not present (the server refuses it too).
        .children(...others.map(row), ...leftHere(model).map(leftRow), ...(isGuestSubject(self) ? [] : [presentRow]), ...visibilityRow),
    )
    // Figma tells the person followed; so does the header, beside the avatars. Any of a person's tabs may be the one
    // following: read every session, then name each person once.
    const followers = distinct(others.filter(watcher => watcher.following === self))
    // While presenting, the bar (or its chip) says "N following" instead.
    const followedBy =
      followers.length === 0 || model.presenting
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
        ...invisibleMark,
        ...compact,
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
  Component.provide(
    [
      Watch.layer,
      Announce.layer,
      Leave.layer,
      ReadVisibility.layer,
      SetStatus.layer,
      ResolveColors.layer,
      PublishPresent.layer,
      TakeOver.layer,
      LoadPicture.layer,
    ],
    {
      local: true,
    },
  ),
)

export default { component: Watching, events: IslandEvents } satisfies IslandModule
