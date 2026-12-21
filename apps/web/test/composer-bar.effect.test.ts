// @vitest-environment happy-dom
import { BrowserHost, Html } from '@effect/ui/html'
import { assert, describe, it } from '@effect/vitest'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { Effect } from 'effect'
import { SceneKernel } from '@notrecode/web-testing/scenes/kernel'
import { KernelClient } from '../src/web/kernel-client.ts'
import { ComposerBar } from '@notrecode/threads/web/composer-bar'
import { ThreadPanelMessage, ThreadPanelPart } from '@notrecode/threads/web/thread-panel-part'
import { ThreadViewMessage, ThreadViewModel, ThreadViewPart } from '@notrecode/threads/web/thread-view-part'
import { composerAnswers } from '@notrecode/web-plugin/composer-answers'
import { appeared } from './fixtures/appeared.ts'

/**
 * The send seat while the turn waits on its own question (council round 10, codex-ask20): under the composer's Answering
 * chip it answers, with the send arrow, "Answer" in words and the asker's name (Slack's reply-in-place); with the chip
 * closed it keeps the send arrow and sends for after the answer. The panel follows the composer's answer channel, so the seat moves with the chip.
 */

const waiting: ThreadViewModel = { ...ThreadViewPart.init().model, threadId: 't1', runId: 'run-1', busy: true, answerWait: true, draft: 'Shorter' }

const SeatHost = Html.component({ name: 'SeatHost', model: ThreadViewModel, message: ThreadPanelMessage }).make({
  init: $ => $.set(waiting),
  update: ($, message) => (message._tag === 'GotThreadViewMessage' ? $.set(ThreadViewPart.update($.model, message.message).model) : $),
  subscriptions: $ =>
    ThreadPanelPart.subscriptions({ ...ThreadPanelPart.init().model, threadView: $.model }, message => message, 'p-seat').flatMap(subscription =>
      subscription.key.startsWith('p-seat/answering') ? [subscription] : [],
    ),
  view: (h, model) => h.div.children(...ComposerBar.send(h, model, message => ThreadPanelMessage.GotThreadViewMessage({ message }))),
})

describe('the send seat while a question waits', () => {
  it.effect('answers the asker under the Answering chip, and keeps the send arrow once the chip closes', () =>
    Effect.gen(function* () {
      const element = document.createElement('div')
      document.body.append(element)
      yield* Effect.addFinalizer(() => Effect.sync(() => element.remove()))
      const answers = composerAnswers.of('p-seat')
      answers.publish({ ...answers.current(), as: 'codex' })
      const scene = yield* SceneKernel.make({ scene: 'composer-bar-seat', fixtures: [] })
      yield* BrowserHost.mountEffect(SeatHost, {}, element, { head: false }).pipe(Effect.provideService(KernelClient, KernelClient.of(scene.client)))

      const seat = yield* appeared(element, '#send[aria-label="Answer codex"]')
      assert.strictEqual(seat.getAttribute('data-tip'), 'Answer codex')
      assert.strictEqual(seat.getAttribute('type'), 'submit', 'the composer form decides what the draft answers')
      assert.strictEqual(seat.firstElementChild?.getAttribute('class'), iconMasks.send, 'the send arrow, not the queue glyph')
      // Council round 11 (codex-ask20): the seat says "Answer" in words beside its arrow, not only in its tooltip.
      assert.strictEqual(seat.textContent, 'Answer')

      // The chip closed: nothing runs to queue behind, so the seat keeps the send arrow and no words.
      answers.publish({ ...answers.current(), as: '' })
      const after = yield* appeared(element, '#send[aria-label^="Send after the answer"]')
      assert.strictEqual(after.firstElementChild?.getAttribute('class'), iconMasks.send, 'the send arrow, never the queue glyph')
      assert.strictEqual(after.textContent, 'Send after the answer', "the label is the reader's only")
    }).pipe(Effect.scoped),
  )

  it('follows the answer channel only while the turn waits on its question', () => {
    const keys = (answerWait: boolean) =>
      ThreadPanelPart.subscriptions({ ...ThreadPanelPart.init().model, threadView: { ...waiting, answerWait } }, message => message, 'p1').map(
        subscription => subscription.key,
      )
    assert.include(keys(true), 'p1/answering')
    assert.notInclude(keys(false), 'p1/answering')
    const panel = ThreadPanelPart.init().model
    const step = ThreadPanelPart.update(panel, ThreadPanelMessage.GotThreadViewMessage({ message: ThreadViewMessage.GotAnswering({ as: 'codex' }) }))
    assert.strictEqual(step.model.threadView.answering, 'codex')
  })
})
