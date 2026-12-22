// @vitest-environment happy-dom
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Component } from '@effect/ui'
import { BrowserHost } from '@effect/ui/html'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { human } from '@notrecode/kernel-test/invocation'
import { parseBlocks } from '@notrecode/runtime-contracts/markdown'
import { IslandParams } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { Effect, Layer, Schema, Stream } from 'effect'
import { notreuiSavedList, notreuiStateGet } from '../src/contracts.ts'
import { evaluateProgram } from '../src/lang/evaluate.ts'
import { parseProgram } from '../src/lang/parse.ts'
import { notreuiPlugin } from '../src/plugin.ts'
import card from '../src/ui/card.ts'
import { CardState } from '../src/ui/card-chrome.ts'
import { temporaryDatabase } from '@notrecode/kernel-test/database'

/** A fresh SQLite file per test; scoped to the test that created it. */
const database = temporaryDatabase('notreui.db')

/**
 * The card island mounted on a real kernel with the NOTREui plugin over SQLite: what it draws, what a press stores,
 * and what a reply posts. `messages.send` and `agent.run` are stand-ins that record their calls (the threads and agent
 * plugins are not what these tests are about); `failSend` makes the next post fail.
 */

const sent: Array<{ readonly thread: string; readonly text: string }> = []
const runs: Array<string> = []
let failSend = false

class SendRefused extends Schema.TaggedError<SendRefused>()('SendRefused', { message: Schema.String }) {}

const messagesSend = defineOperation({
  id: 'messages.send',
  kind: 'mutation',
  description: 'Test stand-in for messages.send.',
  input: Schema.Struct({
    thread: Schema.String,
    parts: Schema.Array(
      Schema.Union([Schema.TaggedStruct('Text', { text: Schema.String }), Schema.TaggedStruct('Extension', { kind: Schema.String, data: Schema.Json })]),
    ),
  }),
  output: Schema.Struct({}),
  error: SendRefused,
})
const agentRun = defineOperation({
  id: 'agent.run',
  kind: 'mutation',
  description: 'Test stand-in for agent.run.',
  input: Schema.Struct({ threadId: Schema.String }),
  output: Schema.Struct({}),
})

const threadStandIn = definePlugin({
  id: 'thread-stand-in',
  version: '0.0.0',
  operations: [messagesSend, agentRun],
  setup: Effect.succeed([
    contribute(messagesSend).impl({
      name: 'record',
      strength: 'default',
      run: input =>
        failSend
          ? Effect.fail(new SendRefused({ message: 'the thread is archived' }))
          : Effect.sync(() => {
              sent.push({ thread: input.thread, text: input.parts.map(part => (part._tag === 'Text' ? part.text : '')).join('') })
              return {}
            }),
    }),
    contribute(agentRun).impl({ name: 'record', strength: 'default', run: input => Effect.sync(() => (runs.push(input.threadId), {})) }),
  ]),
})

const clientOf = (kernel: KernelShape) =>
  KernelClient.of({
    participant: human('alice').participant,
    invoke: (operation, input) => kernel.invoke(operation, input),
    invokeById: (operation, input) => kernel.invokeEncoded(operation, input),
    stream: (operation, input) => kernel.stream(operation, input),
    generations: Stream.empty,
    status: Stream.empty,
    nextAttempt: Stream.empty,
    retryNow: Effect.void,
    protocol: Effect.succeed(2),
    backlog: Effect.succeed({ streams: 0, queued: 0 }),
  })

/** Resolves once `predicate` holds: the island's commands answer on their own fibers. */
const settled = (element: Element, predicate: () => boolean) =>
  Effect.callback<void>(resume => {
    if (predicate()) return resume(Effect.void)
    const observer = new MutationObserver(() => {
      if (!predicate()) return
      observer.disconnect()
      resume(Effect.void)
    })
    observer.observe(element, { subtree: true, childList: true, attributes: true, characterData: true })
    return Effect.sync(() => observer.disconnect())
  }).pipe(Effect.timeout('3 seconds'))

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
    // Loaded: the stored state was read, so presses are live.
    yield* settled(element, () => element.querySelector('[data-notreui-card-island]')?.getAttribute('aria-busy') === 'false')

    return element
  })

const buttonNamed = (element: Element, name: string): HTMLButtonElement => {
  const found = [...element.querySelectorAll('button')].find(
    button => button.textContent?.trim() === name || button.getAttribute('aria-label') === name || button.textContent?.trim().startsWith(name) === true,
  )
  if (found === undefined) throw new Error(`no button named ${name}: ${[...element.querySelectorAll('button')].map(b => b.textContent).join(' | ')}`)
  return found
}

const choice = `root = Card("Deploy strategy", [pick])
pick = Actions([Button("Canary"), Button("Rolling")])`

describe('the notreui card island', () => {
  it.live('draws a program through the catalog, with the lines it left out folded', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([notreuiPlugin(), threadStandIn])
      const element = yield* mount(kernel, {
        threadId: 't1',
        text: 'root = Card("Weekly revenue", [Metrics([Metric("Orders", 1284, "+5%")])])\nthis line is broken',
      })
      assert.include(element.textContent, 'Weekly revenue')
      assert.include(element.textContent, 'Orders')
      assert.strictEqual(element.querySelector('[data-notreui-diagnostics]')?.getAttribute('data-notreui-diagnostics'), '1')
      assert.include(element.querySelector('[data-notreui-diagnostics] summary')?.textContent, '1 line left out')
      assert.isNotNull(element.querySelector('[data-notreui-action="expand"]'))
      assert.isNull(element.querySelector('[data-notreui-fallback]'))
    }).pipe(Effect.scoped, Effect.provide(database), Effect.provide(NodeServices.layer)),
  )

  it.live('a program that draws nothing shows its code', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([notreuiPlugin(), threadStandIn])
      const element = yield* mount(kernel, { threadId: 't1', text: 'x = 1' })
      assert.include(element.querySelector('[data-notreui-fallback] pre')?.textContent, 'x = 1')
      assert.isNull(element.querySelector('[data-notreui-action="expand"]'))
    }).pipe(Effect.scoped, Effect.provide(database), Effect.provide(NodeServices.layer)),
  )

  it.live('a once-mode pick posts the reply, starts a turn and locks the card; Change unlocks it', () =>
    Effect.gen(function* () {
      sent.length = 0
      runs.length = 0
      failSend = false
      const kernel = yield* makeKernel([notreuiPlugin(), threadStandIn])
      const element = yield* mount(kernel, { threadId: 't1', text: choice })
      const island = () => element.querySelector('[data-notreui-card-island]')

      buttonNamed(element, 'Canary').click()
      yield* settled(element, () => island()?.getAttribute('data-notreui-locked') === 'true' && island()?.getAttribute('aria-busy') === 'false')
      assert.deepStrictEqual(sent, [{ thread: 't1', text: 'Canary' }])
      assert.deepStrictEqual(runs, ['t1'])
      assert.strictEqual(element.querySelector('[data-notreui-answered]')?.getAttribute('data-notreui-answered'), 'Canary')
      assert.isTrue(buttonNamed(element, 'Rolling').disabled, 'a locked card disables its buttons')

      const cardKey = yield* CardState.key(choice)
      const stored = yield* kernel.invoke(notreuiStateGet, { threadId: 't1', cardKey })
      assert.deepStrictEqual({ locked: stored.locked, answered: stored.answered }, { locked: true, answered: ['Canary'] })

      buttonNamed(element, 'Change').click()
      yield* settled(element, () => island()?.getAttribute('data-notreui-locked') === 'false' && island()?.getAttribute('aria-busy') === 'false')
      assert.isFalse(buttonNamed(element, 'Rolling').disabled)
      assert.strictEqual((yield* kernel.invoke(notreuiStateGet, { threadId: 't1', cardKey })).locked, false)
      assert.strictEqual(sent.length, 1, 'Change sends nothing')
    }).pipe(Effect.scoped, Effect.provide(database), Effect.provide(NodeServices.layer)),
  )

  it.live('a refused post unlocks the card again and says why', () =>
    Effect.gen(function* () {
      failSend = true
      const kernel = yield* makeKernel([notreuiPlugin(), threadStandIn])
      const element = yield* mount(kernel, { threadId: 't1', text: choice })
      buttonNamed(element, 'Rolling').click()
      yield* settled(
        element,
        () =>
          element.querySelector('[data-notreui-error]') !== null && element.querySelector('[data-notreui-card-island]')?.getAttribute('aria-busy') === 'false',
      )
      assert.include(element.querySelector('[data-notreui-error]')?.textContent, 'The answer was not sent')
      assert.strictEqual(element.querySelector('[data-notreui-card-island]')?.getAttribute('data-notreui-locked'), 'false')
      failSend = false
    }).pipe(Effect.scoped, Effect.provide(database), Effect.provide(NodeServices.layer)),
  )

  it.live('Copy program writes the program as a notreui comment; Pin saves it from its thread', () =>
    Effect.gen(function* () {
      const written: Array<string> = []
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: (text: string) => (written.push(text), Promise.resolve()) } })
      const kernel = yield* makeKernel([notreuiPlugin(), threadStandIn])
      const element = yield* mount(kernel, { threadId: 't1', text: choice })

      buttonNamed(element, 'Copy program').click()
      yield* settled(element, () => element.querySelector('[role="status"]')?.textContent === 'Program copied')
      assert.deepStrictEqual(written, [`<!--notreui\n${choice}\n-->`])

      buttonNamed(element, 'Pin').click()
      yield* settled(element, () => element.querySelector('[data-notreui-action="pin"]')?.getAttribute('aria-pressed') === 'true')
      const saved = yield* kernel.invoke(notreuiSavedList, {})
      assert.deepStrictEqual(
        saved.cards.map(row => ({ title: row.title, threadId: row.threadId, source: row.source })),
        [{ title: 'Deploy strategy', threadId: 't1', source: choice }],
      )
    }).pipe(Effect.scoped, Effect.provide(database), Effect.provide(NodeServices.layer)),
  )

  it('copies a program holding --> so its comment still closes at the end and draws the same text', () => {
    const source = 'root = Card("Flow", [Text("build --> test")])'
    const copied = CardState.comment(source)
    assert.strictEqual(copied, '<!--notreui\nroot = Card("Flow", [Text("build --\\> test")])\n-->')
    const [block, ...rest] = parseBlocks(`Here.\n\n${copied}`).slice(1)
    assert.deepStrictEqual(rest, [])
    assert.deepInclude(block, { _tag: 'Comment', name: 'notreui', text: 'root = Card("Flow", [Text("build --\\> test")])' })
    const drawn = evaluateProgram(parseProgram(block?._tag === 'Comment' ? block.text : ''), {
      card: { vars: {}, initials: {} },
      shared: { vars: {}, initials: {} },
    })
    assert.include(JSON.stringify(drawn.root), 'build --> test')
  })

  it('never writes a password field’s variable', () => {
    const root = {
      _tag: 'Component',
      name: 'Card',
      args: [
        'Sign in',
        [{ _tag: 'Component', name: 'Input', args: ['PIN', { _tag: 'Binding', name: 'pin', scope: 'card', value: '' }, '', { type: 'Password' }] }],
      ],
    } as const
    assert.deepStrictEqual(CardState.secrets(root as never), ['pin'])
    assert.deepStrictEqual(CardState.withoutSecrets({ pin: '1234', name: 'Ada' }, ['pin']), { name: 'Ada' })
  })
})
