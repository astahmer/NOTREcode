import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html, HtmlSubscription } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { participantsResolve } from '@notrecode/participants/contracts'
import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { classes, phoneTargets, truncate } from '@notrecode/web-plugin/design'
import { deviceStore } from '@notrecode/web-plugin/device-store'
import { iconMasks, isMask } from '@notrecode/web-plugin/icons'
import { Link } from '@notrecode/web-plugin/link'
import { shellChannel } from '@notrecode/web-plugin/shell-channel'
import { Effect, Schema, Stream } from 'effect'
import { type HereEntry, PresenceOverview, presenceOverview } from '../contracts.ts'
import { Here } from '../here.ts'
import { Avatar } from './avatar.ts'
import { PageReads } from './page-reads.ts'

/**
 * "Here now" (plan §9 M17, D42, D45, D46): a compact section under the thread list (`sidebar.sections`) naming each other
 * person, then each agent, on a thread the reader can read, with the thread's title and where in it they are. A press on
 * someone opens their thread and follows them (the shell's `presence.follow`); a press on the title only opens it.
 *
 * It follows the page's one `presence.overview` stream, shared with the rows' avatars (the transport replays its last
 * answer), so the section adds no server stream and nothing runs at setup. The server already left out the reader,
 * threads they cannot read and people who hide where they are; the section draws nothing while nobody else is here. A
 * message is named by its place ("message 12") on the thread this page draws; elsewhere the person is `reading`. On a
 * phone, past `phoneEntries` the list folds to a count the reader opens.
 */

/** Past this many entries a phone shows the count, not the list: the sidebar is the thread list's first. */
export const phoneEntries = 3

/** The phone width (the header chip's): the section folds to its count past `phoneEntries`. */
export const narrowQuery = '(max-width: 767px)'

export const HereNowMessage = UiSchema.TaggedEnum({
  /** The page's overview changed. */
  Received: { overview: PresenceOverview },
  /** `participants.resolve` named the faces' colours (cobalt, green, ink). */
  Colored: { colors: Schema.Record(Schema.String, Schema.String) },
  Toggled: {},
  /** The phone's count was pressed: the list unfolds until the width changes. */
  Expanded: {},
  WidthChanged: { narrow: Schema.Boolean },
  ReceivedActive: { thread: Schema.String },
  FollowingChanged: { participant: Schema.String },
  /** Someone was pressed: open their thread and follow them. */
  PressedEntry: {
    thread: Schema.String,
    title: Schema.String,
    follow: Schema.String,
    name: Schema.String,
    intent: Schema.optionalKey(Schema.Literals(['current', 'newTab', 'split'])),
  },
  /** A thread's title was pressed: only open it. */
  PressedThread: { thread: Schema.String, title: Schema.String, intent: Schema.optionalKey(Schema.Literals(['current', 'newTab', 'split'])) },
})
export type HereNowMessage = typeof HereNowMessage.Type

const Model = Schema.Struct({
  overview: Schema.NullOr(PresenceOverview),
  colors: Schema.Record(Schema.String, Schema.String),
  asked: Schema.Array(Schema.String),
  collapsed: Schema.Boolean,
  narrow: Schema.Boolean,
  expanded: Schema.Boolean,
  active: Schema.String,
  following: Schema.String,
})
type Model = typeof Model.Type

/** Whether this device folded the section: kept with the thread list's own folds. */
const foldedStore = deviceStore('notrecode.presence.here-now-folded', Schema.Boolean, false)

export const RememberHereNowFolded = Command.make('RememberHereNowFolded', { args: { folded: Schema.Boolean } }, ({ folded }) =>
  Effect.sync(() => foldedStore.write(folded)).pipe(Effect.as(Component.noop)),
)

/** The colours of the faces named here; a profile with none, or a refused read, leaves the quiet grey. */
export class ResolveColors extends Command.Service<ResolveColors>()('presence-here-now/ResolveColors', {
  args: { ids: Schema.Array(Schema.String) },
  success: HereNowMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ ids }) =>
        client.invoke(participantsResolve, { ids }).pipe(
          Effect.match({
            onSuccess: answer => HereNowMessage.Colored({ colors: Object.fromEntries(answer.profiles.map(profile => [profile.participant, profile.color])) }),
            onFailure: () => HereNowMessage.Colored({ colors: {} }),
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
  entry: css.class({ display: 'flex', alignItems: 'stretch', gap: 0.5, minWidth: 0 }),
  pressable: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    minWidth: 0,
    minHeight: '32px',
    paddingInline: 1.25,
    paddingBlock: 0.25,
    border: 0,
    borderRadius: 'md',
    backgroundColor: 'transparent',
    color: 'inherit',
    font: 'inherit',
    textAlign: 'left',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover' },
    _focusVisible: { backgroundColor: 'bg-hover', outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '-2px' },
    phone: { minHeight: '44px' },
  }),
  who: css.class({
    flex: 1,
    fontSize: 'sm',
    '&[aria-pressed="true"]': { outlineWidth: '1px', outlineStyle: 'solid', outlineColor: 'border-strong', outlineOffset: '-1px' },
  }),
  lines: css.class({ display: 'flex', flexDirection: 'column', minWidth: 0, lineHeight: 'snug' }),
  place: css.class({ color: 'fg-subtle', fontSize: 'xs' }),
  thread: css.class({ flex: 'none', maxWidth: '45%', color: 'fg-muted', fontSize: 'xs', paddingInline: 0.75 }),
  more: css.class({ marginBlock: 0.25, marginInline: 1.25, color: 'fg-subtle', fontSize: 'xs' }),
  folded: css.class({ fontSize: 'sm', color: 'fg-muted' }),
}

const Def = Html.component({ name: 'PresenceHereNow', model: Model, message: HereNowMessage, events: IslandEvents })

/** The page's open thread names a message by its place; any other thread's reader is `reading`. */
const entriesOf = (model: Model): ReadonlyArray<HereEntry> =>
  model.overview === null ? [] : Here.hereOf(model.overview, (thread, anchor) => (thread === model.active ? PageReads.messagePlace(anchor) : 'reading'))

/** Each id not asked yet, and the list of the ones asked. */
const unasked = (model: Model, overview: PresenceOverview) =>
  Avatar.unasked(
    overview.threads.flatMap(row => row.watchers),
    model.asked,
  )

const face = Def.fragment((h, model: Model, entry: HereEntry) => {
  const glyph = entry.agent?.glyph ?? ''
  const agent = entry.kind === 'agent'
  const look = { participant: entry.participant, kind: entry.kind, name: entry.name, agent: entry.agent }
  return h.span
    .attr('data-color', model.colors[entry.participant] ?? '')
    .attr('data-shape', agent ? 'square' : 'circle')
    .attr('aria-hidden', 'true')
    .class(classes(Avatar.styles.avatar, Avatar.styles.size.row, agent && Avatar.styles.agentShape, Avatar.fillOf(look, model.colors[entry.participant])))
    .children(
      isMask(glyph)
        ? h.span.class(classes(iconMasks[glyph], Avatar.styles.glyph.row)).attr('data-glyph', glyph)
        : entry.agent === null
          ? Avatar.initials(look)
          : entry.agent.name.slice(0, 1).toUpperCase(),
    )
})

const entryRow = Def.fragment((h, model: Model, entry: HereEntry) => {
  const followed = model.following === entry.follow
  return h.li
    .key(`${entry.thread}/${entry.participant}`)
    .class(styles.entry)
    .attr('data-here', entry.follow)
    .children(
      Link.on(
        h.button
          .attr('type', 'button')
          .attr('data-follow-control', '')
          .attr('data-part', 'here-who')
          .attr('aria-pressed', String(followed))
          .attr('aria-label', `Follow ${entry.name} on ${entry.title}, ${entry.place}`)
          .class(classes(styles.pressable, styles.who)),
        {
          as: 'button',
          activate: intent =>
            HereNowMessage.PressedEntry({
              thread: entry.thread,
              title: entry.title,
              follow: entry.follow,
              name: entry.name,
              intent,
            }),
        },
      ).children(
        face(h, model, entry),
        h.span
          .class(styles.lines)
          .children(
            h.span.class(truncate).children(entry.name),
            h.span.class(classes(styles.place, truncate)).attr('data-part', 'here-place').children(entry.place),
          ),
      ),
      Link.on(
        h.button
          .attr('type', 'button')
          .attr('data-part', 'here-thread')
          .attr('aria-current', entry.thread === model.active ? 'true' : undefined)
          .attr('aria-label', `Open ${entry.title}`)
          .attr('data-tip', entry.title)
          .class(classes(styles.pressable, styles.thread)),
        {
          as: 'button',
          activate: intent => HereNowMessage.PressedThread({ thread: entry.thread, title: entry.title, intent }),
        },
      ).children(h.span.class(truncate).children(entry.title)),
    )
})

export const HereNowNoDeps = Def.make({
  init: $ =>
    $.set({
      overview: null,
      colors: {},
      asked: [],
      collapsed: foldedStore.read(),
      narrow: false,
      expanded: false,
      active: shellChannel.current().activeThreadId,
      following: PageReads.followingNow(),
    }),
  update: {
    Received: ($, { overview }) => {
      const colors = unasked($.model, overview)
      return $.evolve({ overview, asked: colors.asked }).run(...(colors.ids.length === 0 ? [] : [ResolveColors.make({ ids: colors.ids })]))
    },
    Colored: ($, { colors }) => $.evolve({ colors: { ...$.model.colors, ...colors } }),
    Toggled: $ => $.evolve({ collapsed: !$.model.collapsed }).run(RememberHereNowFolded.make({ folded: !$.model.collapsed })),
    Expanded: $ => $.evolve({ expanded: true }),
    WidthChanged: ($, { narrow }) => $.evolve({ narrow, expanded: false }),
    ReceivedActive: ($, { thread }) => $.evolve({ active: thread }),
    FollowingChanged: ($, { participant }) => $.evolve({ following: participant }),
    // Open their thread at once, then follow them from there (in their colour for the frame); a second press on the one
    // already followed stops following, as the header's avatar does (D42), so `aria-pressed` toggles what it says.
    PressedEntry: ($, { thread, title, follow, name, intent }) => {
      if ($.model.following === follow) return $.emit(IslandEvents.RunCommand({ command: 'presence.unfollow', input: {} }))
      const open = IslandEvents.RunCommand(Link.command({ command: 'thread.open', input: { threadId: thread, title } }, intent ?? 'current'))
      const color = $.model.colors[follow]
      return $.emit(
        open,
        IslandEvents.RunCommand({
          command: 'presence.follow',
          input: color === undefined ? { participant: follow, name } : { participant: follow, name, color },
        }),
      )
    },
    PressedThread: ($, { thread, title, intent }) =>
      $.emit(IslandEvents.RunCommand(Link.command({ command: 'thread.open', input: { threadId: thread, title } }, intent ?? 'current'))),
  },
  subscriptions: () => [
    Subscription.make('presence-here', overview),
    Subscription.make('shell', shellChannel.changes.pipe(Stream.map(snapshot => HereNowMessage.ReceivedActive({ thread: snapshot.activeThreadId })))),
    Subscription.make('following', PageReads.followingChanges.pipe(Stream.map(participant => HereNowMessage.FollowingChanged({ participant })))),
    HtmlSubscription.onMediaQuery(narrowQuery, narrow => HereNowMessage.WidthChanged({ narrow })),
  ],
  view: (h, model) => {
    const entries = entriesOf(model)
    if (entries.length === 0) return h.section.attr('hidden', '').attr('data-here-now', 'empty')
    const more = (model.overview?.threads ?? []).flatMap(row => {
      const extra = row.watching - row.watchers.length
      return extra > 0 ? [{ thread: row.thread, title: row.title ?? row.thread, extra }] : []
    })
    // The overview caps each thread's faces: the count and the fold say everyone here, the "+N more" rows included.
    const total = more.reduce((sum, row) => sum + row.extra, entries.length)
    const folded = model.narrow && !model.expanded && total > phoneEntries
    return h.section
      .class(classes(styles.section, phoneTargets))
      .attr('data-here-now', 'shown')
      .attr('aria-labelledby', 'here-now-head')
      .children(
        h.button
          .attr('type', 'button')
          .attr('id', 'here-now-head')
          .attr('aria-expanded', String(!model.collapsed))
          .attr('aria-controls', 'here-now-rows')
          .class(styles.head)
          .on('click', () => HereNowMessage.Toggled())
          .children(
            h.span.class(classes(iconMasks.chevron, styles.chevron, model.collapsed ? false : styles.chevronOpen)).attr('aria-hidden', 'true'),
            h.span.class(classes(styles.label, truncate)).children('Here now'),
            h.span.class(styles.count).attr('data-part', 'here-count').children(String(total)),
          ),
        !model.collapsed &&
          (folded
            ? h.button
                .attr('type', 'button')
                .attr('data-part', 'here-folded')
                .class(classes(styles.pressable, styles.folded))
                .on('click', () => HereNowMessage.Expanded())
                .children(`${String(total)} others here · Show`)
            : h.ul
                .attr('id', 'here-now-rows')
                .class(styles.rows)
                .children(
                  ...entries.map(entry => entryRow(h, model, entry)),
                  ...more.map(row =>
                    h.li
                      .key(`more/${row.thread}`)
                      .class(styles.more)
                      .attr('data-part', 'here-more')
                      .children(`+${String(row.extra)} more on ${row.title}`),
                  ),
                )),
      )
  },
})

/** "Here now" on Effect UI: colours read through the page's client. */
export const HereNow = HereNowNoDeps.pipe(Component.provide([ResolveColors.layer], { local: true }))

export default { component: HereNow, events: IslandEvents } satisfies IslandModule
