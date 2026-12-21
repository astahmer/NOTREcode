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
import { threadsPlugin } from '@notrecode/threads'
import { messagesSend, messagesWatch, threadsCreate } from '@notrecode/threads/contracts'
import { IslandParams } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { Effect, Layer, Option, Schema, Stream } from 'effect'
import { betteruiPlugin } from '../src/plugin.ts'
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
    const island = card.component.pipe(Component.provide([Layer.succeed(IslandParams, IslandParams.of({ ...params, name: 'betterui', open: 'false' }))]))
    yield* BrowserHost.mountEffect(island, {}, element, { head: false }).pipe(Effect.provideService(KernelClient, clientOf(kernel)))
    yield* settled(element, 'the stored state', () => element.querySelector('[data-betterui-card-island]')?.getAttribute('aria-busy') === 'false')

    return element
  })

const buttonNamed = (element: Element, name: string): HTMLButtonElement => {
  const found = [...element.querySelectorAll('button')].find(button => button.textContent?.trim().startsWith(name) === true)
  if (found === undefined) throw new Error(`no button named ${name}: ${[...element.querySelectorAll('button')].map(b => b.textContent).join(' | ')}`)
  return found
}

const plan = `root = Card("Plan", [pick])
pick = Choice([Option("Starter", "Small team"), Option("Team", "Up to 50")])`
const region = `root = Card("Region", [pick])
pick = Choice([Option("Europe", "Paris"), Option("America", "Virginia")])`

const islandOf = (element: Element) => element.querySelector('[data-betterui-card-island]')
const closedOf = (element: Element) => islandOf(element)?.getAttribute('data-betterui-closed')

describe('a closed betterui card', () => {
  it.live('closes when the person writes after it, not when a card replies; an answered card keeps its strip', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin, betteruiPlugin(), agentStandIn])
      const thread = yield* kernel.invoke(threadsCreate, { title: 'pricing' }).pipe(withInvocation(alice))
      yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'Which plan should we pick?' }] }).pipe(withInvocation(alice))
      yield* kernel
        .invoke(messagesSend, {
          thread: thread.id,
          parts: [{ _tag: 'Text', text: `Two questions.\n\n<!--betterui\n${plan}\n-->\n\n<!--betterui\n${region}\n-->` }],
        })
        .pipe(withInvocation(bot))

      const planCard = yield* mount(kernel, { threadId: thread.id, text: plan })
      const regionCard = yield* mount(kernel, { threadId: thread.id, text: region })
      yield* settled(regionCard, 'the closed list', () => closedOf(regionCard) === 'false')

      // A card's reply is the person's message too, but it closes neither card.
      buttonNamed(planCard, 'Team').click()
      yield* settled(planCard, 'the answer', () => planCard.querySelector('[data-betterui-answered]')?.getAttribute('data-betterui-answered') === 'Team')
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
        'the reply carries its betterui.reply part',
      )

      // A message the person writes closes the card nobody answered; the answered one keeps its strip.
      yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'Actually, let me think.' }] }).pipe(withInvocation(alice))
      yield* settled(regionCard, 'the region card to close', () => closedOf(regionCard) === 'true')
      assert.strictEqual(regionCard.querySelector('[data-betterui-closed-note]')?.textContent?.startsWith('Closed'), true)
      assert.include(regionCard.querySelector('[data-betterui-closed-note]')?.getAttribute('title'), 'Locked after a new message')
      assert.strictEqual(islandOf(regionCard)?.getAttribute('data-betterui-locked'), 'true')
      assert.isTrue(buttonNamed(regionCard, 'Europe').disabled, 'a closed card takes no answer')
      assert.isNull(regionCard.querySelector('[data-betterui-answered]'))
      assert.isNotNull(regionCard.querySelector('[data-betterui-action="expand"]'))
      assert.isNotNull(regionCard.querySelector('[data-betterui-action="pin"]'))
      assert.isNotNull(regionCard.querySelector('[data-betterui-action="copy-program"]'))

      assert.strictEqual(closedOf(planCard), 'false', 'an answered card is never drawn closed')
      assert.isNull(planCard.querySelector('[data-betterui-closed-note]'))
      assert.strictEqual(planCard.querySelector('[data-betterui-answered]')?.getAttribute('data-betterui-answered'), 'Team')

      // Drawn again (a reload): the history alone says it is closed.
      const again = yield* mount(kernel, { threadId: thread.id, text: region })
      yield* settled(again, 'the reloaded region card to close', () => closedOf(again) === 'true')
    }).pipe(Effect.scoped, Effect.provide(temporaryDatabase('betterui-closed.db')), Effect.provide(NodeServices.layer)),
  )
})
