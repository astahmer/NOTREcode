import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import type { ChromeSession } from '../src/contracts.ts'
import { SessionCardMessage, SessionCardNoDeps, TakeStep } from '../src/ui/session-card.ts'

/** The card above the message box: the one place where the owner sees, answers, stops and lets go on. */
const card = Locator.attr('data-browser-use')
const shown = Effect.fn('shown')(function* (session: ChromeSession) {
  const s = yield* HtmlScene.make(SessionCardNoDeps, {})

  s.subscription('session:', SessionCardMessage.Loaded({ session }))
  return s
})
const asking = {
  _tag: 'Asking',
  id: 4,
  question: 'Press the button “Pay now” on shop.example?',
  warning: 'It looks like it pays or sends something in your name.',
  detail: '',
  scope: 'Yes covers this one press only.',
  yes: 'Yes, press once',
  begins: false,
} as const

describe('the card of a thread that uses the owner’s Chrome', () => {
  it.effect('draws nothing for a thread without a session', () =>
    Effect.gen(function* () {
      const s = yield* shown({ _tag: 'None' })
      s.expect(card).toHaveAttribute('data-empty', 'true')
    }),
  )

  it.effect('answers the question it shows, by its number', () =>
    Effect.gen(function* () {
      const s = yield* shown(asking)
      s.click(HtmlLocator.role('button', { name: 'Yes, press once' }))
      s.expectHas(TakeStep.make({ step: { _tag: 'Answer', id: 4, answer: 'yes' } }))
      s.resolve(TakeStep, SessionCardMessage.Done())
    }),
  )

  it.effect('says what to know first on a line of its own, and draws no such line without it', () =>
    Effect.gen(function* () {
      const warned = yield* shown(asking)
      warned.expect(Locator.attr('data-part', 'warning')).toHaveText(asking.warning)
      const plain = yield* shown({ ...asking, warning: '' })
      plain.expect(Locator.attr('data-part', 'warning')).toBeAbsent()
      plain.expect(Locator.attr('data-part', 'scope')).toHaveText(asking.scope)
    }),
  )

  it.effect('names the site the agent is on, and leaves it out when it is not known', () =>
    Effect.gen(function* () {
      const on = yield* shown({ _tag: 'Acting', site: 'shop.example', note: '' })
      on.expect(Locator.text('The agent is using your Chrome on shop.example')).toExist()
      const unknown = yield* shown({ _tag: 'Acting', site: '', note: 'Know this.' })
      unknown.expect(Locator.text('The agent is using your Chrome')).toExist()
      unknown.expect(Locator.text('In a tab of its own. Know this.')).toExist()
    }),
  )

  it.effect('stops at once from a question and while the agent acts', () =>
    Effect.gen(function* () {
      for (const session of [asking, { _tag: 'Acting', site: 'shop.example', note: '' }] satisfies ReadonlyArray<ChromeSession>) {
        const s = yield* shown(session)
        s.click(HtmlLocator.role('button', { name: 'Stop using Chrome' }))
        s.expectHas(TakeStep.make({ step: { _tag: 'Stop' } }))
        s.resolve(TakeStep, SessionCardMessage.Done())
      }
    }),
  )

  it.effect('offers only a yes and a no before the first page, while there is nothing to stop', () =>
    Effect.gen(function* () {
      const s = yield* shown({ ...asking, begins: true })
      s.expect(HtmlLocator.role('button', { name: 'No' })).toExist()
      s.expect(HtmlLocator.role('button', { name: 'Stop using Chrome' })).toBeAbsent()
    }),
  )

  it.effect('says why it ended, and lets the agent go on only when pressed', () =>
    Effect.gen(function* () {
      const s = yield* shown({ _tag: 'Ended', reason: 'you pressed Cancel in Chrome' })
      s.click(HtmlLocator.role('button', { name: 'Let it use Chrome again' }))
      s.expectHas(TakeStep.make({ step: { _tag: 'GoOn' } }))
      s.resolve(TakeStep, SessionCardMessage.Done())
    }),
  )
})
