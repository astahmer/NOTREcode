import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Button } from '@effect/ui-kit'
import type { ReplayMarker } from '@notrecode/threads/contracts'
import { Duration, Effect, Match, Schema, Stream } from 'effect'
import { copyText } from '@notrecode/web-plugin/clipboard'
import { classes, phoneTargets } from '@notrecode/web-plugin/design'
import { css } from '@notrecode/design/css'
import { Timeline } from '@notrecode/threads/web/timeline-component'
import { Scrubber } from '@notrecode/threads/web/scrubber'
import { TimelineFacts, timelineChannels } from '@notrecode/threads/web/timeline-facts'

/**
 * The replay player, an Effect UI root (`page.ts` mounts it once the archive is folded): a banner that says the page is
 * a replay, the controls an offline player needs, and the real timeline under them. Each waypoint is what the timeline
 * draws at one recorded input, so play, step and seek only move an index; the timeline reads the shown waypoint from
 * its panel channel, as a thread tab's does.
 *
 * The banner is not decoration: the timeline draws exactly as it does live, so a replay that did not announce itself
 * would be a screenshot nobody could tell from a session.
 */

/** The delay between two waypoints at 1x. */
const tickMillis = 800

/** The timeline's channel on this page: the replay draws one timeline and no layout. */
export const replayPanel = 'replay'

const Waypoint = Schema.Struct({
  /** The record the fold stopped at. */
  seq: Schema.Int,
  /** The Message that moved the view there (`Submitted`, `ReceivedEvents`), or `end` for the last boundary. */
  tag: Schema.String,
  facts: TimelineFacts,
})

const ReplayProps = Schema.Struct({
  /** What the person opened: the served path or the picked file's name. */
  name: Schema.String,
  /** The archive's own text, kept so `Copy` hands over exactly the bytes that were opened. */
  archive: Schema.String,
  waypoints: Schema.Array(Waypoint),
})
type ReplayProps = typeof ReplayProps.Type

const Model = Schema.Struct({
  index: Schema.Int,
  playing: Schema.Boolean,
  speed: Schema.Number,
  /** What the last `Copy` did, so the button reports it instead of silently doing nothing. */
  copied: Schema.Literals(['none', 'copied', 'failed']),
})

export const ReplayMessage = UiSchema.TaggedEnum({
  Played: {},
  Paused: {},
  Stepped: { by: Schema.Int },
  Sought: { index: Schema.Int },
  Sped: { speed: Schema.Number },
  Ticked: {},
  Shown: {},
  CopyAsked: {},
  Copied: {},
  CopyFailed: { reason: Schema.String },
})

/** Hands the timeline the rows of the waypoint the player moved to. */
export class ShowWaypoint extends Command.Service<ShowWaypoint>()('replay/ShowWaypoint', {
  args: { facts: TimelineFacts },
  success: ReplayMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.succeed(({ facts }: { readonly facts: TimelineFacts }) =>
      Effect.sync(() => {
        timelineChannels.of(replayPanel).publish(facts)
        return ReplayMessage.Shown()
      }),
    ),
  )
}

/**
 * `Copy`: the archive's own text on the clipboard, so it can be pasted into a bug report without finding the file again.
 * The text is the bytes that were opened, never a re-encoding. `clipboard.ts` owns the secure-context fallback, so the
 * button also works on a page opened over plain HTTP.
 */
export class CopyReplay extends Command.Service<CopyReplay>()('replay/Copy', {
  args: { archive: Schema.String },
  success: ReplayMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.succeed(({ archive }: { readonly archive: string }) =>
      copyText(archive).pipe(Effect.map(copied => (copied ? ReplayMessage.Copied() : ReplayMessage.CopyFailed({ reason: 'this browser refused the copy' })))),
    ),
  )
}

const styles = {
  page: css.class({ display: 'flex', flexDirection: 'column', minHeight: '100dvh', backgroundColor: 'bg' }),
  banner: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 0.75,
    paddingBlock: 0.75,
    paddingInline: 1.5,
    phone: { paddingInline: 1 },
    backgroundColor: 'warning-subtle',
    color: 'fg',
    fontSize: 'sm',
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'warning',
  }),
  bannerTitle: css.class({ fontSize: 'xs', fontWeight: 'medium' }),
  bannerDetail: css.class({ color: 'fg-muted', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  controls: css.class({
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 1,
    paddingBlock: 0.75,
    paddingInline: 1.5,
    phone: { paddingInline: 1 },
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
  }),
  button: css.class({
    paddingBlock: 0.25,
    paddingInline: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'sm',
    backgroundColor: 'bg-muted',
    color: 'fg',
    fontSize: 'sm',
    cursor: 'pointer',
  }),
  body: css.class({ flex: 1, display: 'flex', flexDirection: 'column', paddingInline: 1.5, phone: { paddingInline: 0 }, paddingBlock: 1, minHeight: 0 }),
}

const lastIndex = (props: ReplayProps) => props.waypoints.length - 1

const clamp = (props: ReplayProps, index: number) => Math.min(Math.max(index, 0), lastIndex(props))

/** The waypoints as the scrubber's markers: one per recorded input, in order, named by the Message that moved the view. */
const markersOf = (props: ReplayProps): ReadonlyArray<ReplayMarker> =>
  props.waypoints.map((waypoint, index) => ({
    id: String(index),
    kind: 'turn',
    seq: waypoint.seq,
    at: index,
    endAt: null,
    actor: '',
    actorKind: 'human',
    label: waypoint.tag,
    files: [],
    failed: false,
    callId: null,
  }))

const ReplayDef = Html.component({ name: 'ReplayPage', props: ReplayProps, model: Model, message: ReplayMessage })

export const ReplayPageNoDeps = ReplayDef.make({
  init: () => ({ index: 0, playing: false, speed: 1, copied: 'none' as const }),
  update: ($, message) => {
    const moveTo = (index: number, playing: boolean) => {
      const next = clamp($.props, index)
      const waypoint = $.props.waypoints[next]
      const moved = $.evolve({ index: next, playing })
      return next === $.model.index || waypoint === undefined ? moved : moved.run(ShowWaypoint.make({ facts: waypoint.facts }))
    }
    return ReplayMessage.match(message, {
      Played: () => $.evolve({ playing: true }),
      Paused: () => $.evolve({ playing: false }),
      Stepped: ({ by }) => moveTo($.model.index + by, false),
      Sought: ({ index }) => moveTo(index, false),
      Sped: ({ speed }) => $.evolve({ speed }),
      // A tick ends the recording where it ends: the last waypoint stops playing instead of waiting for another.
      Ticked: () => (!$.model.playing ? $.evolve({}) : $.model.index >= lastIndex($.props) ? $.evolve({ playing: false }) : moveTo($.model.index + 1, true)),
      Shown: () => $.evolve({}),
      CopyAsked: () => $.run(CopyReplay.make({ archive: $.props.archive })),
      Copied: () => $.evolve({ copied: 'copied' as const }),
      CopyFailed: () => $.evolve({ copied: 'failed' as const }),
    })
  },
  subscriptions: ({ model }) => [
    model.playing &&
      Subscription.make('tick', String(model.speed), speed =>
        Stream.tick(Duration.millis(Math.round(tickMillis / Number(speed)))).pipe(
          Stream.drop(1),
          Stream.map(() => ReplayMessage.Ticked()),
        ),
      ),
  ],
  view: (h, model) => {
    const waypoint = h.props.waypoints[clamp(h.props, model.index)]
    return h.div
      .attr('id', 'replay-page')
      .class(styles.page)
      .children(
        h.div
          .attrs({ id: 'replay-banner', role: 'status' })
          .class(styles.banner)
          .children(
            h.span.class(styles.bannerTitle).children('Replay'),
            h.span.class(styles.bannerDetail).children(`${h.props.name} · ${waypoint?.facts.threadId ?? ''} · offline, not live`),
          ),
        h.div
          .attr('id', 'replay-controls')
          .class(classes(styles.controls, phoneTargets))
          .children(
            // The one player (`scrubber.ts`): a recording's waypoints are its markers, one step each, with no clock.
            Scrubber(h, {
              key: 'scrubber',
              props: {
                scope: '',
                markers: markersOf(h.props),
                at: String(clamp(h.props, model.index)),
                playing: model.playing,
                speed: model.speed,
                skipIdle: false,
                zoom: { from: 0, to: 1 },
                filter: { actor: '', file: '' },
                names: {},
                timeline: false,
                follow: null,
              },
              onEmit: event =>
                Match.value(event).pipe(
                  Match.tag('Sought', sought => ReplayMessage.Sought({ index: Number.parseInt(sought.at, 10) })),
                  Match.tag('Stepped', stepped => ReplayMessage.Stepped({ by: stepped.by })),
                  Match.tag('Played', played => (played.playing ? ReplayMessage.Played() : ReplayMessage.Paused())),
                  Match.tag('Sped', sped => ReplayMessage.Sped({ speed: sped.speed })),
                  Match.orElse(() => undefined),
                ),
            }),
            Button(h, { props: { type: 'button' }, onPress: ReplayMessage.CopyAsked() })
              .attrs({ id: 'replay-copy', title: 'Copy this replay, to attach it to a bug report' })
              .class(styles.button)
              .children(model.copied === 'copied' ? 'Copied' : model.copied === 'failed' ? 'Copy failed' : 'Copy'),
          ),
        h.div
          .attr('id', 'replay-thread')
          .class(styles.body)
          .children(Timeline(h, { props: { panel: replayPanel } })),
      )
  },
})

export const ReplayPage = ReplayPageNoDeps.pipe(Component.provide([ShowWaypoint.layer, CopyReplay.layer]))
