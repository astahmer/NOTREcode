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
const call = (over: { readonly input?: string; readonly output: string; readonly isError?: boolean }) =>
  ReadMailCall.callOf({ input: over.input ?? input, output: over.output, isError: over.isError === true })

const threadId = 'e387b442-7316-4c0e-9a1f-123456789abc'
const threadCall = call({
  input: JSON.stringify({ to: `thread:${threadId}`, body: sent.body }),
  output: JSON.stringify({ ...sent, id: 'm2', to: `thread:${threadId}`, thread: 'thread-full', agent: null }),
})
const threadLabel = {
  chip: true,
  found: true,
  label: 'Fix the login flow',
  prefix: '',
  icon: 'chat',
  card: ['dev/notrecode', 'Updated 3h'],
  tone: null,
  open: { command: 'page.thread.open', input: { threadId: 'thread-full', newTab: true } },
  actions: [],
}

describe('the mail tool call card (nha0zz64)', () => {
  it.effect('nha0zz64: a call reads as to, first line and state, from a native or an MCP text result', () =>
    Effect.sync(() => {
      assert.deepStrictEqual(ReadMailCall.callOf({ input, output: JSON.stringify(sent), isError: false }), {
        to: 'agent:coder',
        line: 'Add a minimap.',
        body: 'Add a minimap.\n\nKeep it under 200 px.',
        id: 'm1',
        replyTo: null,
        error: '',
        state: 'delivered',
      })
      // Claude's MCP spelling answers `{ text }` holding the mail's JSON.
      assert.deepStrictEqual(ReadMailCall.callOf({ input, output: JSON.stringify({ text: JSON.stringify({ ...sent, state: 'answered' }) }), isError: false }), {
        to: 'agent:coder',
        line: 'Add a minimap.',
        body: 'Add a minimap.\n\nKeep it under 200 px.',
        id: 'm1',
        replyTo: null,
        error: '',
        state: 'answered',
      })
      assert.deepStrictEqual(ReadMailCall.callOf({ input, output: '', isError: false }), {
        to: 'agent:coder',
        line: 'Add a minimap.',
        body: 'Add a minimap.\n\nKeep it under 200 px.',
        id: null,
        replyTo: null,
        error: '',
        state: 'sending',
      })
      assert.deepStrictEqual(ReadMailCall.callOf({ input, output: 'Too many messages this hour.', isError: true }), {
        to: 'agent:coder',
        line: 'Add a minimap.',
        body: 'Add a minimap.\n\nKeep it under 200 px.',
        id: null,
        replyTo: null,
        error: 'Too many messages this hour.',
        state: 'failed',
      })
      assert.deepStrictEqual(
        ReadMailCall.callOf({
          input,
          output: JSON.stringify({ _tag: 'OperationFailed', error: { _tag: 'MailRefused', message: 'Too many messages this hour.', hint: 'Wait.' } }),
          isError: true,
        }),
        {
          to: 'agent:coder',
          line: 'Add a minimap.',
          body: 'Add a minimap.\n\nKeep it under 200 px.',
          id: null,
          replyTo: null,
          error: 'Too many messages this hour.',
          state: 'failed',
        },
      )
      assert.deepStrictEqual(ReadMailCall.callOf({ input: JSON.stringify({ replyTo: 'm0', body: 'Done.' }), output: '', isError: false }), {
        to: 'reply',
        line: 'Done.',
        body: 'Done.',
        id: null,
        replyTo: 'm0',
        error: '',
        state: 'sending',
      })
      // `agents.mail { id }` names no recipient: the mail it answered does.
      assert.deepStrictEqual(ReadMailCall.callOf({ input: JSON.stringify({ id: 'm1' }), output: JSON.stringify(sent), isError: false }), {
        to: 'agent:coder',
        line: 'Add a minimap.',
        body: 'Add a minimap.\n\nKeep it under 200 px.',
        id: 'm1',
        replyTo: null,
        error: '',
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
        MailCardMessage.Loaded({ call: ReadMailCall.callOf({ input, output: JSON.stringify(sent), isError: false }), recipient: null }),
      )
      s.expect(Locator.attr('data-mail-call-to', 'agent:coder'))
        .toHaveText('To agent:coder')
        .expect(Locator.attr('data-mail-call-line', ''))
        .toHaveText('Add a minimap.')
        .expect(Locator.attr('data-mail-state', 'delivered'))
        .toHaveText('delivered')
    }),
  )

  it.effect('opens on click to the whole markdown body, ids and a failed call’s error, its name kept', () =>
    Effect.gen(function* () {
      const replied = call({
        input: JSON.stringify({ to: 'agent:coder', body: sent.body }),
        output: JSON.stringify({ ...sent, replyTo: 'm0' }),
      })
      const s = yield* HtmlScene.make(MailCardNoDeps, {})
      s.expectHas(ReadMailCall.make()).resolve(ReadMailCall, MailCardMessage.Loaded({ call: replied, recipient: null, callId: 'c1' }))
      const toggle = Locator.attr('data-mail-call-toggle')
      s.expect(toggle)
        .toHaveAttribute('aria-expanded', 'false')
        .expect(Locator.attr('data-mail-call-body', ''))
        .toBeAbsent()
        .expect(Locator.attr('data-mail-call-line', ''))
        .toHaveText('Add a minimap.')
        .expect(Locator.text('Keep it under 200 px.'))
        .toBeAbsent()
        // The row's accessible name carries the line the open card hides.
        .expect(toggle)
        .toHaveAttribute('aria-label', 'To agent:coder, Add a minimap., delivered')
      s.click(toggle)
        .expect(toggle)
        .toHaveAttribute('aria-expanded', 'true')
        .expect(toggle)
        .toHaveAttribute('aria-label', 'To agent:coder, Add a minimap., delivered')
        .expect(Locator.attr('data-mail-call-body', ''))
        .toExist()
        .expect(Locator.attr('data-mail-call-text', ''))
        .toHaveText(/Add a minimap\.\s*Keep it under 200 px\./u)
        .expect(Locator.attr('data-mail-call-id', 'm1'))
        .toHaveText('Mail m1')
        .expect(Locator.attr('data-mail-call-reply-to', 'm0'))
        .toHaveText('Reply to m0')
      s.click(toggle).expect(toggle).toHaveAttribute('aria-expanded', 'false').expect(Locator.attr('data-mail-call-body', '')).toBeAbsent()

      const failed = call({ output: JSON.stringify('Too many messages this hour.'), isError: true })
      const f = yield* HtmlScene.make(MailCardNoDeps, {})
      f.expectHas(ReadMailCall.make()).resolve(ReadMailCall, MailCardMessage.Loaded({ call: failed, recipient: null }))
      f.expect(Locator.attr('data-mail-call', 'failed')).toExist().expect(Locator.attr('data-mail-call-error', '')).toBeAbsent()
      f.click(Locator.attr('data-mail-call-toggle')).expect(Locator.attr('data-mail-call-error', '')).toHaveText('Too many messages this hour.')
    }),
  )

  it.effect('draws a thread recipient with its title, opens it on click without toggling, and keeps an unresolved id short', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(MailCardNoDeps, {})
      s.expectHas(ReadMailCall.make()).resolve(ReadMailCall, MailCardMessage.Loaded({ call: threadCall, recipient: threadLabel, callId: 'c2' }))
      const toggle = Locator.attr('data-mail-call-toggle')
      const recipient = Locator.attr('data-mail-call-recipient', threadId)
      s.expect(Locator.attr('data-mail-call-to', `thread:${threadId}`))
        .toHaveText('To Fix the login flow')
        .expect(recipient)
        .toHaveText('Fix the login flow')
      s.click(recipient)
        .emitted(IslandEvents.RunCommand({ command: 'thread.open', input: { threadId: 'thread-full', newTab: true } }))
        .expect(toggle)
        .toHaveAttribute('aria-expanded', 'false')
        .expect(Locator.attr('data-mail-call-body', ''))
        .toBeAbsent()

      const u = yield* HtmlScene.make(MailCardNoDeps, {})
      u.expectHas(ReadMailCall.make()).resolve(ReadMailCall, MailCardMessage.Loaded({ call: threadCall, recipient: null }))
      u.expect(Locator.attr('data-mail-call-to', `thread:${threadId}`)).toHaveText('To e387b442')
      u.expect(Locator.attr('data-mail-call-recipient', threadId)).toBeAbsent()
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
