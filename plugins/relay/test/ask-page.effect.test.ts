// @vitest-environment happy-dom
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { RadioGroup, RadioGroupEvents } from '@effect/ui-kit'
import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { askRefusals } from '../src/refusals.ts'
import { AskForThread, AskMessage, AskNoDeps, OpenThread } from '../src/web/ask-page.ts'

/**
 * M58: the page a phone opens from a thread's relay link, with no invitation. It asks for View or Comment under a name
 * the person types, shows the two words both screens read while it waits, and says plainly why it ended when it was
 * not let in. `relay-ask.test.ts` runs the same request against a loopback relay; here the request is a Command the
 * scene answers.
 */

const link = {
  relay: 'wss://relay.example',
  rendezvous: 'rv-1',
  installation: 'did:key:z6MkhaXgBZDvotDkL5257faiztiGiC2QtKLGpbnnEGta2doK',
  thread: 'thr-42',
}

const page = Locator.attr('id', 'ask')
const name = Locator.attr('id', 'ask-name')
const submit = Locator.attr('id', 'ask-submit')

describe('asking for a thread from its relay link', () => {
  it.effect('asks to view by default, and cannot ask with no name', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(AskNoDeps, link)
      s.expect(page).toHaveAttribute('data-phase', 'ready')
      s.expect(HtmlLocator.role('heading', { name: 'Ask to join this thread' })).toExist()
      s.expect(HtmlLocator.label('Your name')).toExist()
      s.expect(Locator.attr('data-ask-role', 'viewer')).toHaveAttribute('aria-checked', 'true')
      s.expect(submit).toHaveAttribute('disabled')
      s.submit(Locator.tag('form'))
      s.expectNone()
      s.expect(page).toHaveAttribute('data-phase', 'ready')
    }),
  )

  it.effect('shows the two words while it waits, then opens the thread once let in', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(AskNoDeps, link)
      s.type(name, ' Cleo ')
      s.childEmit(RadioGroup, 'ask-role', RadioGroupEvents.Picked({ value: 'commenter' }))
      s.click(submit)
      s.expectExact(AskForThread.make({ link, role: 'commenter', name: 'Cleo' }))
      s.expect(page).toHaveAttribute('data-phase', 'asking')
      s.expect(submit).toHaveText('Asking…')
      s.next(AskForThread, AskMessage.Shown({ code: 'amber-otter' }))
      s.expect(page).toHaveAttribute('data-phase', 'waiting')
      s.expect(Locator.attr('id', 'ask-code')).toHaveText('amber-otter')
      s.expect(Locator.attr('id', 'ask-status')).toHaveText('You asked to comment on this thread as Cleo. Waiting for the person who shares it…')
      s.expect(name).toBeAbsent()
      s.resolve(AskForThread, AskMessage.Approved({ thread: 'thr-42' }))
      s.expectExact(OpenThread.make({ thread: 'thr-42' }))
      s.expect(page).toHaveAttribute('data-phase', 'approved')
      s.expect(Locator.attr('id', 'ask-open')).toHaveText('Open the thread')
      s.resolve(OpenThread, AskMessage.Left())
    }),
  )

  it.effect('a refusal says why, by its own words, and lets the person ask again', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(AskNoDeps, link)
      s.type(name, 'Dan')
      s.click(submit)
      s.expectExact(AskForThread.make({ link, role: 'viewer', name: 'Dan' }))
      s.next(AskForThread, AskMessage.Shown({ code: 'amber-otter' }))
      s.resolve(AskForThread, AskMessage.Refused({ reason: askRefusals.denied }))
      s.expect(page).toHaveAttribute('data-phase', 'refused')
      s.expect(page).toHaveAttribute('data-refusal', 'denied')
      s.expect(HtmlLocator.role('heading', { name: 'Not let in' })).toExist()
      s.expect(HtmlLocator.role('alert')).toHaveText(askRefusals.denied)
      s.click(Locator.attr('id', 'ask-again'))
      s.expect(page).toHaveAttribute('data-phase', 'ready')
      assert.strictEqual(HtmlLocator.value(s.get(name)), 'Dan')
    }),
  )

  it.effect('an expired, closed or busy request reads as such', () =>
    Effect.gen(function* () {
      for (const [reason, refusal, heading] of [
        [askRefusals.expired, 'expired', 'Nobody answered'],
        [askRefusals.closed, 'closed', 'This link takes no requests'],
        [askRefusals.busy, 'busy', 'Too many requests'],
      ] as const) {
        const s = yield* HtmlScene.make(AskNoDeps, link)
        s.type(name, 'Eve')
        s.click(submit)
        s.expectExact(AskForThread.make({ link, role: 'viewer', name: 'Eve' }))
        s.resolve(AskForThread, AskMessage.Refused({ reason }))
        s.expect(page).toHaveAttribute('data-refusal', refusal)
        s.expect(HtmlLocator.role('heading', { name: heading })).toExist()
      }
    }),
  )

  it.effect('a request the installation dropped by stopping reads as ended, and asking again is one tap (M63)', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(AskNoDeps, link)
      s.type(name, 'Gus')
      s.click(submit)
      s.expectExact(AskForThread.make({ link, role: 'viewer', name: 'Gus' }))
      s.next(AskForThread, AskMessage.Shown({ code: 'amber-otter' }))
      s.resolve(AskForThread, AskMessage.Refused({ reason: askRefusals.stopped }))
      s.expect(page).toHaveAttribute('data-refusal', 'stopped')
      s.expect(HtmlLocator.role('heading', { name: 'Request ended' })).toExist()
      s.expect(HtmlLocator.role('alert')).toHaveText(askRefusals.stopped)
      s.click(Locator.attr('id', 'ask-again'))
      s.expect(page).toHaveAttribute('data-phase', 'ready')
    }),
  )

  it.effect('a phone already let in is told so and opens the app, with no second request to send (M63)', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(AskNoDeps, link)
      s.type(name, 'Hal')
      s.click(submit)
      s.expectExact(AskForThread.make({ link, role: 'viewer', name: 'Hal' }))
      s.resolve(AskForThread, AskMessage.Refused({ reason: askRefusals.already }))
      s.expect(page).toHaveAttribute('data-refusal', 'already')
      s.expect(HtmlLocator.role('heading', { name: 'Already let in' })).toExist()
      s.expect(Locator.attr('id', 'ask-again')).toBeAbsent()
      s.click(Locator.attr('id', 'ask-open'))
      s.expectExact(OpenThread.make({ thread: link.thread }))
      s.resolve(OpenThread, AskMessage.Left())
    }),
  )

  it.effect('a relay that cannot be reached is a plain error, not a refusal', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(AskNoDeps, link)
      s.type(name, 'Fay')
      s.click(submit)
      s.expectExact(AskForThread.make({ link, role: 'viewer', name: 'Fay' }))
      s.resolve(AskForThread, AskMessage.Failed({ message: 'the relay closed — connect again' }))
      s.expect(page).toHaveAttribute('data-phase', 'failed')
      s.expect(Locator.attr('id', 'ask-error')).toHaveText('the relay closed — connect again')
      s.expect(submit).toHaveText('Ask')
    }),
  )
})
