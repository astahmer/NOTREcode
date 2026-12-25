// @vitest-environment happy-dom
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Component } from '@effect/ui'
import { BrowserHost } from '@effect/ui/html'
import { assert, describe, it } from '@effect/vitest'
import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { contribute } from '@notrecode/kernel/contribution'
import { CurrentInvocation, withInvocation } from '@notrecode/kernel/invocation'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { temporaryDatabase } from '@notrecode/kernel-test/database'
import { agent, human } from '@notrecode/kernel-test/invocation'
import { makeThreadsPlugin, threadsPlugin } from '@notrecode/threads'
import { messagesList, messagesSend, messagesWatch, threadsCreate } from '@notrecode/threads/contracts'
import { IslandParams } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { Effect, Layer, Option, Schema, Stream } from 'effect'
import { SqlClient } from 'effect/sql'
import { notreuiClosedWatch, replyPartKind } from '../src/contracts.ts'
import { notreuiPlugin } from '../src/plugin.ts'
import card from '../src/ui/card.ts'

/**
 * Closed cards (upstream `rune-betterui`'s `retired`) on a real kernel with the real threads plugin: a message the
 * person writes after a card closes it unless it was answered, and a card's own reply closes nothing. `agent.run` is a
 * stand-in (no agent loop here).
 */

const alice = human('alice')
const bot = agent('bot')

const agentRun = defineOperation({
  id: 'agent.run',
  kind: 'mutation',
  description: 'Test stand-in for agent.run.',
  input: Schema.Struct({ threadId: Schema.String }),
  output: Schema.Struct({}),
})
const agentStandIn = definePlugin({
  id: 'agent-stand-in',
  version: '0.0.0',
  operations: [agentRun],
  setup: Effect.succeed([contribute(agentRun).impl({ name: 'record', strength: 'default', run: () => Effect.succeed({}) })]),
})

/** The page's client, calling as Alice. */
const clientOf = (kernel: KernelShape) =>
  KernelClient.of({
    participant: alice.participant,
    invoke: (operation, input) => kernel.invoke(operation, input).pipe(withInvocation(alice)),
    invokeById: (operation, input) => kernel.invokeEncoded(operation, input).pipe(withInvocation(alice)),
    stream: (operation, input) => kernel.stream(operation, input).pipe(Stream.provideService(CurrentInvocation, alice)),
    generations: Stream.empty,
    status: Stream.empty,
    nextAttempt: Stream.empty,
    retryNow: Effect.void,
    protocol: Effect.succeed(2),
    backlog: Effect.succeed({ streams: 0, queued: 0 }),
  })

const settled = (element: Element, what: string, predicate: () => boolean) =>
  Effect.callback<void>(resume => {
    if (predicate()) return resume(Effect.void)
    const observer = new MutationObserver(() => {
      if (!predicate()) return
      observer.disconnect()
      resume(Effect.void)
    })
    observer.observe(element, { subtree: true, childList: true, attributes: true, characterData: true })
    return Effect.sync(() => observer.disconnect())
  }).pipe(
    Effect.timeout('3 seconds'),
    Effect.mapError(() => new Error(`timed out waiting for ${what}: ${element.innerHTML.slice(0, 400)}`)),
  )

const mount = (kernel: KernelShape, params: { readonly threadId: string; readonly text: string }) =>
  Effect.gen(function* () {
    const element = yield* Effect.acquireRelease(
      Effect.sync(() => document.body.appendChild(document.createElement('div'))),
      created => Effect.sync(() => created.remove()),
    )
    const island = card.component.pipe(Component.provide([Layer.succeed(IslandParams, IslandParams.of({ threadId: params.threadId, name: 'notreui' }))]))
    yield* BrowserHost.mountEffect(island, { text: params.text, open: 'false' }, element, { head: false }).pipe(
      Effect.provideService(KernelClient, clientOf(kernel)),
    )
    yield* settled(element, 'the stored state', () => element.querySelector('[data-notreui-card-island]')?.getAttribute('aria-busy') === 'false')

    return element
  })

const buttonNamed = (element: Element, name: string): HTMLButtonElement => {
  const found = [...element.querySelectorAll('button')].find(button => button.textContent?.trim().startsWith(name) === true)
  if (found === undefined) throw new Error(`no button named ${name}: ${[...element.querySelectorAll('button')].map(b => b.textContent).join(' | ')}`)
  return found
}

const plan = `root = Card("Plan", [pick])
pick = Actions([Button("Starter"), Button("Team")])`
const region = `root = Card("Region", [pick])
pick = Actions([Button("Europe"), Button("America")])`

const islandOf = (element: Element) => element.querySelector('[data-notreui-card-island]')
const closedOf = (element: Element) => islandOf(element)?.getAttribute('data-notreui-closed')

describe('a closed notreui card', () => {
  it.live('closes when the person writes after it, not when a card replies; an answered card keeps its strip', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin, notreuiPlugin(), agentStandIn])
      const thread = yield* kernel.invoke(threadsCreate, { title: 'pricing' }).pipe(withInvocation(alice))
      yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'Which plan should we pick?' }] }).pipe(withInvocation(alice))
      yield* kernel
        .invoke(messagesSend, {
          thread: thread.id,
          parts: [{ _tag: 'Text', text: `Two questions.\n\n<!--notreui\n${plan}\n-->\n\n<!--notreui\n${region}\n-->` }],
        })
        .pipe(withInvocation(bot))

      const planCard = yield* mount(kernel, { threadId: thread.id, text: plan })
      const regionCard = yield* mount(kernel, { threadId: thread.id, text: region })
      yield* settled(regionCard, 'the closed list', () => closedOf(regionCard) === 'false')

      // A card's reply is the person's message too, but it closes neither card.
      buttonNamed(planCard, 'Team').click()
      yield* settled(planCard, 'the answer', () => planCard.querySelector('[data-notreui-answered]')?.getAttribute('data-notreui-answered') === 'Team')
      const reply = yield* kernel.stream(messagesWatch, { thread: thread.id, cursor: 0 }).pipe(
        Stream.flatMap(event => Stream.fromIterable(event._tag === 'Snapshot' ? event.messages : [event.message])),
        Stream.filter(message => message.author.kind === 'human' && message.parts.some(part => part._tag === 'Text' && part.text.includes('Team'))),
        Stream.runHead,
        Effect.provideService(CurrentInvocation, alice),
        Effect.timeout('3 seconds'),
      )
      assert.deepStrictEqual(
        Option.getOrUndefined(reply)?.parts.map(part => part._tag),
        ['Text', 'Extension'],
        'the reply carries its notreui.reply part',
      )

      // A message the person writes closes the card nobody answered; the answered one keeps its strip.
      yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'Actually, let me think.' }] }).pipe(withInvocation(alice))
      yield* settled(regionCard, 'the region card to close', () => closedOf(regionCard) === 'true')
      assert.strictEqual(regionCard.querySelector('[data-notreui-closed-note]')?.textContent?.startsWith('Closed'), true)
      assert.include(regionCard.querySelector('[data-notreui-closed-note]')?.getAttribute('data-tip'), 'Locked after a new message')
      assert.strictEqual(islandOf(regionCard)?.getAttribute('data-notreui-locked'), 'true')
      assert.isTrue(buttonNamed(regionCard, 'Europe').disabled, 'a closed card takes no answer')
      assert.isNull(regionCard.querySelector('[data-notreui-answered]'))
      assert.isNotNull(regionCard.querySelector('[data-notreui-action="expand"]'))
      assert.isNotNull(regionCard.querySelector('[data-notreui-action="pin"]'))
      assert.isNotNull(regionCard.querySelector('[data-notreui-action="copy-program"]'))

      assert.strictEqual(closedOf(planCard), 'false', 'an answered card is never drawn closed')
      assert.isNull(planCard.querySelector('[data-notreui-closed-note]'))
      assert.strictEqual(planCard.querySelector('[data-notreui-answered]')?.getAttribute('data-notreui-answered'), 'Team')

      // Drawn again (a reload): the history alone says it is closed.
      const again = yield* mount(kernel, { threadId: thread.id, text: region })
      yield* settled(again, 'the reloaded region card to close', () => closedOf(again) === 'true')
    }).pipe(Effect.scoped, Effect.provide(temporaryDatabase('notreui-closed.db')), Effect.provide(NodeServices.layer)),
  )

  it.live('is found without reading the messages that carry no card', () =>
    Effect.gen(function* () {
      const read: Array<number> = []
      const counting = definePlugin({
        id: 'counting',
        version: '0.0.0',
        setup: Effect.succeed([
          contribute(messagesList).around({
            name: 'count',
            wrap: next => input => Effect.tap(next(input), page => Effect.sync(() => read.push(page.messages.length))),
          }),
        ]),
      })
      const kernel = yield* makeKernelWithBus([threadsPlugin, notreuiPlugin(), agentStandIn, counting])
      const thread = yield* kernel.invoke(threadsCreate, { title: 'long' }).pipe(withInvocation(alice))
      const say = (who: typeof alice, text: string) =>
        kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text }] }).pipe(withInvocation(who))
      const closedNow = kernel.stream(notreuiClosedWatch, { threadId: thread.id }).pipe(
        Stream.runHead,
        Effect.map(event => Option.getOrThrow(event).closed.length),
        Effect.provideService(CurrentInvocation, alice),
      )
      yield* Effect.forEach(Array.from({ length: 40 }), () => say(bot, 'working'), { discard: true })
      read.length = 0
      assert.strictEqual(yield* closedNow, 0)
      assert.isAtMost(
        read.reduce((sum, count) => sum + count, 0),
        1,
        'a thread with no card reads its newest message only',
      )

      yield* say(bot, `Pick.\n\n<!--NOTREUI\n${plan}\n-->`)
      assert.strictEqual(yield* closedNow, 0, 'nobody wrote after the card')
      yield* say(alice, 'Something else.')
      // More replies than one page of the person's messages: the message they wrote is still found behind them.
      yield* Effect.forEach(
        Array.from({ length: 7 }),
        () =>
          kernel
            .invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Extension', kind: replyPartKind, data: { cardKey: 'other' } }] })
            .pipe(withInvocation(alice)),
        { discard: true },
      )
      read.length = 0
      assert.strictEqual(yield* closedNow, 1, 'the card before what the person wrote is closed')
      assert.isAtMost(
        read.reduce((sum, count) => sum + count, 0),
        10,
        'the newest message, the card and the messages the person sent',
      )
    }).pipe(Effect.scoped, Effect.provide(temporaryDatabase('notreui-closed-reads.db')), Effect.provide(NodeServices.layer)),
  )

  // The server ends a page of what a person wrote early while a thread's turns are not worked out: the card asks on.
  it.live('closes though the message after it sits behind pages that ended early', () =>
    Effect.gen(function* () {
      const threads = makeThreadsPlugin({ turnFill: { pause: '1 hour', calm: 0, resumeAfter: '1 hour' } })
      const kernel = yield* makeKernelWithBus([threads, notreuiPlugin(), agentStandIn])
      const thread = yield* kernel.invoke(threadsCreate, { title: 'long' }).pipe(withInvocation(alice))
      const say = (who: typeof alice, text: string) =>
        kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text }] }).pipe(withInvocation(who))
      yield* say(bot, `Pick.\n\n<!--notreui\n${region}\n-->`)
      yield* say(alice, 'Something else.')
      const sql = yield* SqlClient.SqlClient
      yield* sql`WITH RECURSIVE n(seq) AS (SELECT 3 UNION ALL SELECT seq + 1 FROM n WHERE seq < 3000)
        INSERT INTO messages (id, thread_id, seq, parts, author, on_behalf_of, chain, correlation_id, at)
        SELECT 'm-' || seq, ${thread.id}, seq, '[{"_tag":"Text","text":"working"}]', '{"id":"bot","kind":"agent","installation":null}', NULL, NULL, 'c', seq FROM n`
      const first = yield* kernel.invoke(messagesList, { thread: thread.id, author: 'human', order: 'desc', limit: 5 }).pipe(withInvocation(alice))
      assert.deepStrictEqual([first.messages, first.partial], [[], true], 'the first page ends before the message')

      const element = yield* mount(kernel, { threadId: thread.id, text: region })
      yield* settled(element, 'the card to close', () => closedOf(element) === 'true')
    }).pipe(Effect.scoped, Effect.provide(temporaryDatabase('notreui-closed-early.db')), Effect.provide(NodeServices.layer)),
  )
})
