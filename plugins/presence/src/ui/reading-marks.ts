import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { participantsResolve } from '@notrecode/participants/contracts'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { classes } from '@notrecode/web-plugin/design'
import { iconMasks, isMask } from '@notrecode/web-plugin/icons'
import { Effect, Record, Schema, Stream } from 'effect'
import { presenceChanged, PresenceView, presenceWhereabouts, Watcher, Whereabouts } from '../contracts.ts'
import { Avatar } from './avatar.ts'
import { PageReads } from './page-reads.ts'

/**
 * Reading marks (M17, D54): where each other person reads, as a 16 px avatar at the right of that message's row, and
 * where an agent works, on the tool call it runs. A place, not a cursor: a message or a call, never a caret or a
 * selection (§8.2.2: carets stay on shared surfaces). Slot items of `timeline.message.meta` (`messageId`) and
 * `timeline.tool.meta` (`callId`), one island module for both.
 *
 * Every row follows the one `presence.changed` stream of its thread the header chip follows (`replay`, so the transport
 * shares it and hands its last views to a row drawn late): a page holds one server stream for its thread, never one per
 * message. A tool row also follows each agent on the thread through `presence.whereabouts`, which names the call it runs;
 * one stream per agent, shared the same way. The server masks the focus of a person who hides where they are, so a row
 * draws only the places it is given, never the reader's own; a stale watcher's mark is dimmed. A hidden tab follows
 * nothing.
 */

/** Where a mark sits: on a message (a person's `thread` focus) or on a tool call (an agent's `tool` focus). */
const Place = Schema.Literals(['message', 'tool'])

export const ReadingMarksMessage = UiSchema.TaggedEnum({
  Configured: { threadId: Schema.String, place: Place, anchor: Schema.String, self: Schema.String },
  /** The thread's presence, as `presence.changed` sends it. */
  Changed: { view: PresenceView },
  /** Where one agent on the thread works now (`presence.whereabouts`). */
  AgentMoved: { where: Whereabouts },
  /** `participants.resolve` named the readers' colours (cobalt, green, ink). */
  Colored: { colors: Schema.Record(Schema.String, Schema.String) },
  Hidden: {},
  Shown: {},
  Pressed: { participant: Schema.String, name: Schema.String },
})
export type ReadingMarksMessage = typeof ReadingMarksMessage.Type

/** The row's thread and place, read once, and who reads the page: a row redrawn for another message mounts another island. */
export class Configure extends Command.Service<Configure>()('presence-reading-marks/Configure', { args: {}, success: ReadingMarksMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const params = yield* IslandParams
      const client = yield* KernelClient

      return () =>
        Effect.succeed(
          ReadingMarksMessage.Configured({
            threadId: params.threadId ?? '',
            place: params.messageId === undefined ? 'tool' : 'message',
            anchor: params.messageId ?? params.callId ?? '',
            self: client.participant.id,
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

      return ({ ids }) =>
        client.invoke(participantsResolve, { ids }).pipe(
          Effect.match({
            onSuccess: answer =>
              ReadingMarksMessage.Colored({ colors: Object.fromEntries(answer.profiles.map(profile => [profile.participant, profile.color])) }),
            onFailure: () => ReadingMarksMessage.Colored({ colors: {} }),
          }),
        )
    }),
  )
}

/** The thread's presence, the stream the header chip follows; marks are the lowest presence priority, so a failure is quiet. */
const changes = (threadId: string) =>
  Stream.unwrap(KernelClient.use(client => Effect.succeed(client.stream(presenceChanged, { thread: threadId }, { replay: true })))).pipe(
    Stream.map(view => ReadingMarksMessage.Changed({ view })),
    Stream.catchCause(() => Stream.empty),
  )

/** Where one agent works (each tool call it makes); a page that may not follow it (a guest) draws no agent mark. */
const agentPlace = (participant: string) =>
  Stream.unwrap(KernelClient.use(client => Effect.succeed(client.stream(presenceWhereabouts, { participant }, { replay: true })))).pipe(
    Stream.map(where => ReadingMarksMessage.AgentMoved({ where })),
    Stream.catchCause(() => Stream.empty),
  )

/** Who a press follows: an agent by its run (`run:<id>`), a person by its participant, as the header chip does. */
const followIdOf = (watcher: Watcher) => (Avatar.isAgent(watcher) && watcher.runId !== null ? `run:${watcher.runId}` : watcher.participant)

const Model = Schema.Struct({
  threadId: Schema.String,
  place: Place,
  /** The message id or the tool call id this row is. */
  anchor: Schema.String,
  self: Schema.String,
  /** Everyone else on the thread, the latest view's order; empty until it arrives. */
  watchers: Schema.Array(Watcher),
  /** The call each agent on the thread runs in this thread, by its follow id (a tool row only). */
  calls: Schema.Record(Schema.String, Schema.String),
  hidden: Schema.Boolean,
  colors: Schema.Record(Schema.String, Schema.String),
  asked: Schema.Array(Schema.String),
})
type Model = typeof Model.Type

/**
 * The watchers whose place is this row, once each: a person whose `thread` focus is this message, or (a tool row) an
 * agent whose latest call is this one, or any watcher whose own focus names this call. A fresh lease outranks a stale one
 * of the same participant (two tabs).
 */
export const marksOf = (model: Pick<Model, 'place' | 'anchor' | 'watchers' | 'calls'>) => {
  const here = model.watchers.filter(watcher => {
    if (model.place === 'message') return watcher.focus?.panel === 'thread' && watcher.focus.anchor === model.anchor
    if (watcher.focus?.panel === 'tool' && watcher.focus.anchor === model.anchor) return true
    return Avatar.isAgent(watcher) && model.calls[followIdOf(watcher)] === model.anchor
  })
  const byFollow = new Map<string, Watcher>()
  for (const watcher of here) {
    const known = byFollow.get(followIdOf(watcher))
    if (known === undefined || (known.stale && !watcher.stale)) byFollow.set(followIdOf(watcher), watcher)
  }
  return [...byFollow.values()]
}

/** The agents a tool row follows to their calls, by follow id. */
const agentsOf = (model: Pick<Model, 'place' | 'watchers'>) =>
  model.place === 'tool' ? [...new Set(model.watchers.filter(Avatar.isAgent).map(followIdOf))] : []

/** How many faces a row stacks before "+N". */
const shown = 3

/** "Bea is reading here", "notrecode is working here", "Bea was reading here" (stale). */
const tipOf = (watcher: Watcher) =>
  Avatar.isAgent(watcher) ? `${Avatar.labelOf(watcher)} is working here` : `${Avatar.labelOf(watcher)} ${watcher.stale ? 'was' : 'is'} reading here`

/** "Ada", "Ada and Bea", "Ada, Bea and 3 more". */
const listOf = (names: ReadonlyArray<string>) => {
  const last = names.at(-1) ?? ''
  return names.length < 2 ? last : `${names.slice(0, -1).join(', ')} and ${last}`
}

const styles = {
  wrap: css.class({ display: 'inline-flex', flex: 'none', alignItems: 'center', color: 'fg-muted', fontSize: '2xs', whiteSpace: 'nowrap' }),
  // A 16 px face whose press area reaches 44 px on a phone or a touch screen (the avatar is `position: relative`).
  mark: css.class({
    cursor: 'pointer',
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'accent', outlineOffset: '1px' },
    phone: { '&::after': { content: '""', position: 'absolute', inset: '-14px' } },
    touch: { '&::after': { content: '""', position: 'absolute', inset: '-14px' } },
  }),
  stale: css.class({ opacity: 0.5 }),
  extra: css.class({ marginLeft: 0.25, fontVariantNumeric: 'tabular-nums' }),
}

const Def = Html.component({ name: 'PresenceReadingMarks', model: Model, message: ReadingMarksMessage, events: IslandEvents })

export const ReadingMarksNoDeps = Def.make({
  init: $ =>
    $.set({ threadId: '', place: 'message', anchor: '', self: '', watchers: [], calls: {}, hidden: false, colors: {}, asked: [] }).run(Configure.make()),
  subscriptions: ({ model }) => [
    Subscription.make('visibility', PageReads.tabVisibility.pipe(Stream.map(hidden => (hidden ? ReadingMarksMessage.Hidden() : ReadingMarksMessage.Shown())))),
    ...(model.threadId === '' || model.hidden
      ? []
      : [
          Subscription.make('presence-marks', model.threadId, changes),
          ...agentsOf(model).map(participant => Subscription.make('presence-mark-agent', participant, agentPlace)),
        ]),
  ],
  update: {
    Configured: ($, { threadId, place, anchor, self }) => $.evolve({ threadId, place, anchor, self }),
    Changed: ($, { view }) => {
      const watchers = view.watchers.filter(watcher => watcher.participant !== $.model.self)
      const agents = new Set(agentsOf({ place: $.model.place, watchers }))
      // An agent that left takes its call with it.
      const calls = Record.filter($.model.calls, (_, participant) => agents.has(participant))
      const people = marksOf({ ...$.model, watchers, calls }).filter(watcher => !Avatar.isAgent(watcher))
      const colors = Avatar.unasked(people, $.model.asked)
      return $.evolve({ watchers, calls, asked: colors.asked }).run(...(colors.ids.length === 0 ? [] : [ResolveColors.make({ ids: colors.ids })]))
    },
    AgentMoved: ($, { where }) => {
      // A call in another thread, or a move off the tools, is not on this thread's rows.
      const anchor = where.thread === $.model.threadId && where.focus?.panel === 'tool' ? where.focus.anchor : null
      const others = Record.remove($.model.calls, where.participant)
      return $.evolve({ calls: anchor === null ? others : { ...others, [where.participant]: anchor } })
    },
    Colored: ($, { colors }) => $.evolve({ colors: { ...$.model.colors, ...colors } }),
    Hidden: $ => $.evolve({ hidden: true }),
    Shown: $ => $.evolve({ hidden: false }),
    // A press follows them, in their colour for the frame (the header chip's follow).
    Pressed: ($, { participant, name }) => {
      const color = $.model.colors[participant]
      return $.emit(IslandEvents.RunCommand({ command: 'presence.follow', input: color === undefined ? { participant, name } : { participant, name, color } }))
    },
  },
  view: (h, model) => {
    const marks = marksOf(model)
    if (marks.length === 0) return h.span.attr('hidden', '')
    const faces = marks.slice(0, shown)
    const rest = marks.slice(shown)
    const names = marks.map(Avatar.labelOf)
    const label = rest.length === 0 ? listOf(names) : listOf([...names.slice(0, shown), `${String(rest.length)} more`])
    // An agent wears its directory tile: its glyph, else its name's first letter; a person, the first initial.
    const face = (watcher: Watcher) => {
      const glyph = watcher.agent?.glyph ?? ''
      if (isMask(glyph)) return h.span.class(classes(iconMasks[glyph], Avatar.styles.glyph.mark)).attr('data-glyph', glyph).attr('aria-hidden', 'true')
      return watcher.agent === null ? Avatar.initials(watcher).slice(0, 1) : watcher.agent.name.slice(0, 1).toUpperCase()
    }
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
          ...faces.map((watcher, index) => {
            const follow = followIdOf(watcher)
            const name = Avatar.labelOf(watcher)
            return (
              h.button
                .key(follow)
                .attr('type', 'button')
                .attr('data-mark', follow)
                // A follow control: pressing it is not an own input that ends a follow (`web/follow.ts`).
                .attr('data-follow-control', '')
                .attr('data-color', model.colors[watcher.participant] ?? '')
                .attr('data-shape', Avatar.isAgent(watcher) ? 'square' : 'circle')
                .attr('data-stale', watcher.stale ? 'true' : 'false')
                .attr('data-tip', tipOf(watcher))
                .attr('aria-label', `Follow ${name}: ${tipOf(watcher)}`)
                .class(
                  classes(
                    Avatar.styles.avatar,
                    Avatar.styles.size.mark,
                    styles.mark,
                    Avatar.isAgent(watcher) && Avatar.styles.agentShape,
                    index > 0 && Avatar.styles.stacked,
                    watcher.stale && styles.stale,
                    Avatar.fillOf(watcher, model.colors[watcher.participant]),
                  ),
                )
                .on('click', ReadingMarksMessage.Pressed({ participant: follow, name }))
                .children(face(watcher))
            )
          }),
          ...(rest.length > 0
            ? [
                h.span
                  .attr('data-part', 'presence-extra')
                  .attr('data-tip', `${listOf(rest.map(Avatar.labelOf))} ${rest.length === 1 ? 'is' : 'are'} reading here`)
                  .class(styles.extra)
                  .children(`+${String(rest.length)}`),
              ]
            : []),
        )
    )
  },
})

/** The marks on Effect UI: each row reads its own place (`local`). */
export const ReadingMarks = ReadingMarksNoDeps.pipe(Component.provide([Configure.layer, ResolveColors.layer], { local: true }))

export default { component: ReadingMarks, events: IslandEvents } satisfies IslandModule
