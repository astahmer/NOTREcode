// @vitest-environment happy-dom
import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { afterEach, beforeEach, vi } from 'vitest'
import { CallReveal } from '../src/ui/call-reveal.ts'

/** The mark a jump leaves on the message it lands on: the bubble of a message a person wrote, the whole row of an answer. */

const landed = () => [...document.querySelectorAll('[data-landed]')].map(element => element.id)
const jump = (messageId: string, wash = true) => Effect.runPromise(CallReveal.revealMessage({ root: 'scroll', messageId, wash, glide: true }))

describe('the mark of a jump', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    document.body.innerHTML = `<div id="scroll">
      <article id="row1" data-message-id="m1"><div id="bubble" data-part="message-bubble">Thursday</div><time>12:00</time></article>
      <article id="row2" data-message-id="m2"><p>Noted.</p></article>
      <article id="row3" data-message-id="m3"><div id="mail" data-part="mail-body">From an agent</div></article>
    </div>`
  })
  afterEach(() => {
    vi.runAllTimers()
    vi.useRealTimers()
  })

  it('is on one message at a time, and goes by itself', async () => {
    assert.isTrue(await jump('m1'))
    assert.deepStrictEqual(landed(), ['bubble'])
    await jump('m2')
    assert.deepStrictEqual(landed(), ['row2'])
    await jump('m3')
    assert.deepStrictEqual(landed(), ['mail'])
    vi.advanceTimersByTime(2_400)
    assert.deepStrictEqual(landed(), [])
  })

  it('is not left by Find in thread, which marks its own words', async () => {
    assert.isTrue(await jump('m1', false))
    assert.deepStrictEqual(landed(), [])
  })
})
