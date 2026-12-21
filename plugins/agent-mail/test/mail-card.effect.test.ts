import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { IslandEvents } from '@notrecode/web-plugin'
import { Effect } from 'effect'
import { mailCallCards, mailToolViews } from '../src/ui-metadata.ts'
import mailCardIsland, { MailCard, MailCardMessage, MailCardNoDeps, ReadMailCall } from '../src/ui/mail-card.ts'

/** Ask nha0zz64: a mail tool call reads as one mail line (to, first line, state), not its JSON. */

const sent = {
  id: 'm1',
  from: { id: 'agent:planner', kind: 'agent' },
  fromThread: 't-planner',
  to: 'agent:coder',
  toKind: 'agent',
  thread: 't-coder',
  agent: 'coder',
  body: 'Add a minimap.\n\nKeep it under 200 px.',
  replyTo: null,
  depth: 0,
  state: 'delivered',
  reason: null,
  messageId: null,
  runId: null,
  answerId: null,
  createdAt: 1,
  deliveredAt: 1,
  readAt: null,
  answeredAt: null,
}

const input = JSON.stringify({ to: 'agent:coder', body: sent.body })

describe('the mail tool call card (nha0zz64)', () => {
  it.effect('nha0zz64: a call reads as to, first line and state, from a native or an MCP text result', () =>
    Effect.sync(() => {
      assert.deepStrictEqual(ReadMailCall.callOf({ input, output: JSON.stringify(sent), isError: false }), {
        to: 'agent:coder',
        line: 'Add a minimap.',
        state: 'delivered',
      })
      // Claude's MCP spelling answers `{ text }` holding the mail's JSON.
      assert.deepStrictEqual(ReadMailCall.callOf({ input, output: JSON.stringify({ text: JSON.stringify({ ...sent, state: 'answered' }) }), isError: false }), {
        to: 'agent:coder',
        line: 'Add a minimap.',
        state: 'answered',
      })
      assert.deepStrictEqual(ReadMailCall.callOf({ input, output: '', isError: false }), { to: 'agent:coder', line: 'Add a minimap.', state: 'sending' })
      assert.deepStrictEqual(ReadMailCall.callOf({ input, output: 'Too many messages this hour.', isError: true }), {
        to: 'agent:coder',
        line: 'Add a minimap.',
        state: 'failed',
      })
      assert.deepStrictEqual(ReadMailCall.callOf({ input: JSON.stringify({ replyTo: 'm0', body: 'Done.' }), output: '', isError: false }), {
        to: 'reply',
        line: 'Done.',
        state: 'sending',
      })
      // `agents.mail { id }` names no recipient: the mail it answered does.
      assert.deepStrictEqual(ReadMailCall.callOf({ input: JSON.stringify({ id: 'm1' }), output: JSON.stringify(sent), isError: false }), {
        to: 'agent:coder',
        line: 'Add a minimap.',
        state: 'delivered',
      })
      assert.strictEqual(mailCardIsland.component, MailCard)
      assert.strictEqual(mailCardIsland.events, IslandEvents)
    }),
  )

  it.effect('nha0zz64: draws one line with the recipient, the first line and the state chip', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(MailCardNoDeps, {})
      s.expectHas(ReadMailCall.make()).resolve(
        ReadMailCall,
        MailCardMessage.Loaded({ call: ReadMailCall.callOf({ input, output: JSON.stringify(sent), isError: false }) }),
      )
      s.expect(Locator.attr('data-mail-call-to', 'agent:coder'))
        .toHaveText('To agent:coder')
        .expect(Locator.attr('data-mail-call-line', ''))
        .toHaveText('Add a minimap.')
        .expect(Locator.attr('data-mail-state', 'delivered'))
        .toHaveText('delivered')
    }),
  )

  it('nha0zz64: the kernel and Claude spelling of the send and mail tools hides its JSON row behind the card', () => {
    const tools = ['agents.send', 'mcp__notrecode__agents_send', 'agents.mail', 'mcp__notrecode__agents_mail']
    assert.deepStrictEqual(
      mailToolViews.map(view => [view.tool, view.row]),
      tools.map(tool => [tool, 'hidden']),
    )
    assert.deepStrictEqual(
      mailCallCards.map(card => [card.slot, card.source.module]),
      tools.map(tool => [`timeline.card:${tool}`, '@notrecode/agent-mail/ui/mail-card']),
    )
  })
})
