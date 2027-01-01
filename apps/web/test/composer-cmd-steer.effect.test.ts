// @vitest-environment happy-dom
import { Html } from '@effect/ui/html'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { ComposerBar } from '@notrecode/threads/web/composer-bar'
import { Composer, ComposerEvents, Mentions } from '@notrecode/threads/web/composer-component'
import { ComposerScroll } from '@notrecode/threads/web/composer-scroll'
import { type ComposerFacts, composerChannels } from '@notrecode/threads/web/composer-facts'
import { ThreadViewMessage, ThreadViewModel, ThreadViewPart } from '@notrecode/threads/web/thread-view-part'
import { iconMasks } from '@notrecode/web-plugin/icons'

/**
 * Holding Cmd on a Mac or Ctrl elsewhere while a turn runs previews the steer seat and makes Mod+Enter steer instead of
 * queueing; releasing the key or leaving the field restores the queue seat and plain Enter still queues.
 */

const facts = (seed: Partial<ComposerFacts> = {}): ComposerFacts => ({
  busyEnter: 'queue',
  composerHint: '',
  scope: '',
  threadId: 't1',
  opened: 0,
  draft: '',
  draftReplaces: 0,
  taken: null,
  recalling: false,
  busy: false,
  sideChat: false,
  subagentWorking: false,
  answerWait: false,
  runId: '',
  pending: [],
  preparing: 0,
  arriving: [],
  inLine: false,
  sendsQueued: 0,
  ...seed,
})

const field = Locator.attr('id', 'message-draft')

const opened = (panel: string, seed: Partial<ComposerFacts> = {}) =>
  Effect.gen(function* () {
    composerChannels.of(panel).publish(facts(seed))
    const s = yield* HtmlScene.make(Composer, { panel })
    s.expectMount(Mentions({}))
    s.expectMount(ComposerScroll.keep({ threadId: seed.threadId ?? 't1' }))

    return s
  })

const running = (seed: Partial<ThreadViewModel> = {}): ThreadViewModel => ({
  ...ThreadViewPart.init().model,
  threadId: 't1',
  runId: 'run-1',
  busy: true,
  draft: 'more',
  ...seed,
})

const SeatHost = (model: ThreadViewModel) =>
  Html.component({ name: 'CmdSteerSeat', model: ThreadViewModel, message: ThreadViewMessage }).make({
    init: $ => $.set(model),
    update: ($, message) => $.set(ThreadViewPart.update($.model, message).model),
    view: (h, current) => h.div.children(...ComposerBar.send(h, current, message => message)),
  })

describe('holding Cmd/Ctrl while a turn runs', () => {
  it.effect('switches the icon to steer, steers now on Cmd+Enter, queues on Enter, and restores Queue on keyup', () =>
    Effect.gen(function* () {
      const s = yield* opened('p-cmd-steer', { busy: true, runId: 'r1', draft: 'more' })
      s.keydown(field, 'Meta', { meta: true }).emitted(ComposerEvents.ModifierHeld({ held: true }))
      s.keydown(field, 'Enter', { meta: true }).emitted(ComposerEvents.SubmittedNow())
      s.fire(field, 'keyup', { key: 'Meta', meta: false }).emitted(ComposerEvents.ModifierHeld({ held: false }))
      s.keydown(field, 'Enter').emitted(ComposerEvents.SubmittedQueue())
    }),
  )

  it.effect('Ctrl (non-mac) behaves the same and leaving the field clears the held icon', () =>
    Effect.gen(function* () {
      const s = yield* opened('p-ctrl-steer', { busy: true, runId: 'r1', draft: 'more' })
      s.keydown(field, 'Control', { ctrl: true }).emitted(ComposerEvents.ModifierHeld({ held: true }))
      s.keydown(field, 'Enter', { ctrl: true }).emitted(ComposerEvents.SubmittedNow())
      s.blur(field).emitted(ComposerEvents.ModifierHeld({ held: false }))
      s.keydown(field, 'Enter').emitted(ComposerEvents.SubmittedQueue())
    }),
  )

  it.effect('an empty draft with Cmd+Enter still steers the queue (SubmittedNow)', () =>
    Effect.gen(function* () {
      const s = yield* opened('p-cmd-empty', { busy: true, runId: 'r1', draft: '' })
      s.keydown(field, 'Enter', { meta: true }).emitted(ComposerEvents.SubmittedNow())
    }),
  )

  it.effect('the send seat shows Queue normally and Steer while the modifier is held', () =>
    Effect.gen(function* () {
      const queued = yield* HtmlScene.make(SeatHost(running()), {})
      queued
        .expect(Locator.attr('id', 'send'))
        .toHaveAttribute('aria-label', 'Queue for the agent (Enter)')
        .expect(Locator.inside(Locator.attr('id', 'send'), Locator.attr('aria-hidden', 'true')))
        .toHaveAttribute('class', iconMasks.queue)

      const steered = yield* HtmlScene.make(SeatHost(running({ modifierHeld: true })), {})
      steered
        .expect(Locator.attr('id', 'send'))
        .toHaveAttribute('aria-label', 'Steer now (⌘/Ctrl+Enter)')
        .expect(Locator.inside(Locator.attr('id', 'send'), Locator.attr('aria-hidden', 'true')))
        .toHaveAttribute('class', iconMasks.steer)

      const restored = ThreadViewPart.update(running({ modifierHeld: true }), ThreadViewMessage.ModifierHeld({ held: false })).model
      assert.isFalse(restored.modifierHeld)
    }),
  )

  it.effect('with Enter set to steer, the seat queues until the turn has its id, then steers', () =>
    Effect.gen(function* () {
      const starting = running({ busyEnter: 'steer', runId: '' })
      for (const model of [starting, { ...starting, modifierHeld: true }]) {
        const s = yield* HtmlScene.make(SeatHost(model), {})
        s.expect(Locator.attr('id', 'send')).toHaveAttribute('aria-label', 'Queue for the agent (Enter)')
        s.expect(Locator.attr('id', 'steer')).toHaveAttribute('aria-label', 'Steer now, once the turn has started')
        s.click(Locator.attr('id', 'send'))
        s.expect(Locator.attr('id', 'send')).toBeAbsent()
      }

      const pressed = ThreadViewPart.update(starting, ThreadViewMessage.SubmittedQueue()).model
      assert.deepStrictEqual(
        pressed.queuing.map(entry => entry.text),
        ['more'],
      )
      assert.strictEqual(pressed.draft, '')

      const started = yield* HtmlScene.make(SeatHost({ ...starting, runId: 'run-1' }), {})
      started.expect(Locator.attr('id', 'send')).toHaveAttribute('aria-label', 'Steer now (Enter)')
      started.expect(Locator.attr('id', 'queue')).toHaveAttribute('aria-label', 'Queue for the agent (Alt+Enter)')
    }),
  )

  it.effect('with Enter set to steer, the empty field says queue until the turn has its id', () =>
    Effect.gen(function* () {
      const starting = yield* opened('p-steer-starting', { busy: true, busyEnter: 'steer', runId: '' })
      starting.expect(field).toHaveAttribute('placeholder', 'Queue a message for after this turn')
      const started = yield* opened('p-steer-started', { busy: true, busyEnter: 'steer', runId: 'r1' })
      started.expect(field).toHaveAttribute('placeholder', 'Steer the turn now')
    }),
  )
})
