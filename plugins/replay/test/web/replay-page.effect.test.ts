// @vitest-environment happy-dom
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { CopyReplay, ReplayMessage, ReplayPageNoDeps, ShowWaypoint } from '../../src/web/replay-page.ts'
import { ScrubberEvents } from '@notrecode/threads/web/scrub'
import { Scrubber } from '@notrecode/threads/web/scrubber'
import { Timeline, TimelineEvents } from '@notrecode/threads/web/timeline-component'
import type { TimelineFacts } from '@notrecode/threads/web/timeline-facts'

/**
 * The replay page's player drawn by Effect UI: the banner that says the page is a replay, the controls over the
 * recording's waypoints and the real timeline under them. `replay.system.test.ts` and `replay-phone.system.test.ts` drive
 * the same ids over a recorded archive in a browser; here each waypoint is the timeline's facts and the scene answers
 * the player's Commands. The controls are the shared scrubber (`scrubber.effect.test.ts` draws them); this page turns
 * what it asks for into waypoint moves.
 */

const factsOf = (text: string): TimelineFacts => ({
  scope: '',
  threadId: 'th-1',
  items:
    text === ''
      ? []
      : [
          {
            _tag: 'User',
            key: `u:${text}`,
            messageId: `m:${text}`,
            text,
            files: [],
            quotes: [],
            author: undefined,
            authorName: undefined,
            steer: undefined,
            at: 0,
          },
        ],
  earlier: false,
  later: null,
  landing: false,
  jumpedTo: '',
  newestAsked: false,
  opened: 1,
  late: null,
  above: 0,
  below: 0,
  expanded: [],
  thumbs: {},
  unreadable: {},
  files: {},
})

const waypoints = [
  { seq: 1, tag: 'Typed', facts: factsOf('') },
  { seq: 2, tag: 'Submitted', facts: factsOf('Hello there') },
  { seq: Number.MAX_SAFE_INTEGER, tag: 'end', facts: factsOf('Hi there') },
]

const props = { name: 'thread-turn.notrereplay', archive: '{"notrereplay":1}\n', waypoints }

const control = (id: string) => Locator.attr('id', id)
/** A step moves the player and shows that waypoint's rows in the timeline. */
const shown = (index: number) => ShowWaypoint.make({ facts: waypoints[index]?.facts ?? factsOf('') })

describe('the replay page on Effect UI', () => {
  it.effect('announces itself as a replay and starts on the first waypoint', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ReplayPageNoDeps, props)
      s.expect(control('replay-page')).toExist()
      s.expect(control('replay-banner')).toHaveAttribute('role', 'status')
      s.expect(control('replay-banner')).toHaveText('Replaythread-turn.notrereplay · th-1 · offline, not live')
      s.expect(control('replay-controls')).toExist()
      s.expect(control('replay-thread')).toExist()
      s.childEmit(Timeline, TimelineEvents.ToggledTool({ callId: 'c1' })).expectNone()
      s.expect(control('replay-copy')).toHaveText('Copy')
      s.expect(control('replay-copy')).toHaveAttribute('title', 'Copy this replay, to attach it to a bug report')
    }),
  )

  it.effect('steps and seeks through the waypoints, each one shown in the timeline', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ReplayPageNoDeps, props)
      s.childEmit(Scrubber, 'scrubber', ScrubberEvents.Stepped({ by: 1 }))
      s.expectExact(shown(1))
      s.resolve(ShowWaypoint, ReplayMessage.Shown())
      s.childEmit(Scrubber, 'scrubber', ScrubberEvents.Stepped({ by: -1 }))
      s.expectExact(shown(0))
      s.resolve(ShowWaypoint, ReplayMessage.Shown())
      s.childEmit(Scrubber, 'scrubber', ScrubberEvents.Sought({ at: '2' }))
      s.expectExact(shown(2))
      s.resolve(ShowWaypoint, ReplayMessage.Shown())
      s.childEmit(Scrubber, 'scrubber', ScrubberEvents.Stepped({ by: 1 })).expectNone()
    }),
  )

  it.effect('plays one waypoint per tick at the chosen speed, pauses on a second press and stops at the end', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ReplayPageNoDeps, props)
      assert.deepStrictEqual(s.subscriptions, [])
      s.childEmit(Scrubber, 'scrubber', ScrubberEvents.Sped({ speed: 0.5 }))
      s.childEmit(Scrubber, 'scrubber', ScrubberEvents.Played({ playing: true }))
      const [tick] = s.subscriptions
      assert.isDefined(tick)
      assert.include(tick, '0.5')
      s.subscription(tick, ReplayMessage.Ticked())
      s.expectExact(shown(1))
      s.resolve(ShowWaypoint, ReplayMessage.Shown())
      s.childEmit(Scrubber, 'scrubber', ScrubberEvents.Played({ playing: false }))
      assert.deepStrictEqual(s.subscriptions, [])
      s.childEmit(Scrubber, 'scrubber', ScrubberEvents.Played({ playing: true }))
      const [again] = s.subscriptions
      assert.isDefined(again)
      s.subscription(again, ReplayMessage.Ticked())
      s.expectExact(shown(2))
      s.resolve(ShowWaypoint, ReplayMessage.Shown())
      s.subscription(again, ReplayMessage.Ticked())
      assert.deepStrictEqual(s.subscriptions, [], 'the last waypoint stops playing')
    }),
  )

  it.effect('copies the archive it opened, and says when the browser refused', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ReplayPageNoDeps, props)
      s.click(control('replay-copy'))
      s.expectExact(CopyReplay.make({ archive: props.archive }))
      s.resolve(CopyReplay, ReplayMessage.Copied())
      s.expect(control('replay-copy')).toHaveText('Copied')
      s.click(control('replay-copy'))
      s.resolve(CopyReplay, ReplayMessage.CopyFailed({ reason: 'this browser refused the copy' }))
      s.expect(control('replay-copy')).toHaveText('Copy failed')
    }),
  )
})
