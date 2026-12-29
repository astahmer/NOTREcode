import { assert, describe, it } from '@effect/vitest'
import { MailTexts } from '../src/ui/mail-text.ts'

describe('mail text', () => {
  it('reads the mail the mail plugin posts: id, sender, the mail it answers and the body', () => {
    const text = 'Message mail-1 from agent:lead (reply to mail-0):\n\nLanded.\n\nAnswer it with agents_send { "replyTo": "mail-1", "body": "…" }.'
    assert.deepStrictEqual(MailTexts.parse(text), { id: 'mail-1', from: 'agent:lead', replyTo: 'mail-0', body: 'Landed.' })
  })

  it('reads both forms of the answer line: the one stored messages keep and the one the mail plugin posts now, which adds the wake false sentence', () => {
    const stored = 'Message mail-1 from agent:lead (reply to mail-0):\n\nLanded.\n\nAnswer it with agents_send { "replyTo": "mail-1", "body": "…" }.'
    const posted =
      'Message mail-1 from agent:lead (reply to mail-0):\n\nThanks.\n\nAnswer it with agents_send { "replyTo": "mail-1", "body": "…" }. A thanks or a plain status goes with "wake": false.'
    assert.deepStrictEqual(MailTexts.parse(stored), { id: 'mail-1', from: 'agent:lead', replyTo: 'mail-0', body: 'Landed.' })
    assert.deepStrictEqual(MailTexts.parse(posted), { id: 'mail-1', from: 'agent:lead', replyTo: 'mail-0', body: 'Thanks.' })
  })

  it('reads a reply an agent relayed by hand when agents.send was refused: the thread it came from, the mail it answers, the body', () => {
    const thread = '417b8111-0c2d-4f7e-9a51-3c1f0b6d2e90'
    const text = `[from thread ${thread}, re 9f2c11aa; agents.send rate-limited]\n\nLanded on main.`
    assert.deepStrictEqual(MailTexts.parse(text), { id: null, from: thread, replyTo: '9f2c11aa', body: 'Landed on main.' })
    assert.deepStrictEqual(MailTexts.parse(`[from thread ${thread}] Done.`), { id: null, from: thread, replyTo: null, body: 'Done.' })
  })

  it('leaves a person’s words that merely start with a bracket alone', () => {
    assert.strictEqual(MailTexts.parse('[from the docs] read this'), null)
    assert.strictEqual(MailTexts.parse('see [from thread abc, re x] above'), null)
  })
})
