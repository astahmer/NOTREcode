// @vitest-environment happy-dom
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Component } from '@effect/ui'
import { BrowserHost } from '@effect/ui/html'
import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { human } from '@notrecode/kernel-test/invocation'
import { IslandParams } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { Effect, Layer, Schedule, Stream } from 'effect'
import { ThreadTools } from '../src/ui/tools.ts'
import { scratch, session } from './harness.ts'

const person = human('local')

/** Resolves once `holds` is true, checked again on every change the menu draws. */
const until = (element: Element, holds: () => boolean) =>
  Effect.callback<void>(resume => {
    if (holds()) return resume(Effect.void)
    const observer = new MutationObserver(() => {
      if (!holds()) return
      observer.disconnect()
      resume(Effect.void)
    })
    observer.observe(element, { subtree: true, childList: true, attributes: true, characterData: true })
    return Effect.sync(() => observer.disconnect())
  })

/**
 * Every composer draws this menu, a page holds one per tab, and most never open it: its chip needs the agents, only the
 * open menu's details need the tool presets.
 */
describe('the composer agent menu reads', () => {
  it.live('the agents for its chip at once, the presets only once a person reaches for the menu', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* session(
        { home: dirs.home, workspace: dirs.workspace, turns: [], onlyBuiltins: ['threads', 'runs', 'agent-loop', 'agent-presets'] },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const calls: Array<string> = []
          const client = KernelClient.of({
            participant: person.participant,
            invoke: (operation, input) => Effect.suspend(() => (calls.push(operation.id), kernel.invoke(operation, input).pipe(withInvocation(person)))),
            invokeById: () => Effect.die('unused'),
            stream: () => Stream.die('unused'),
            generations: Stream.empty,
            status: Stream.empty,
            nextAttempt: Stream.empty,
            retryNow: Effect.void,
            protocol: Effect.succeed(2),
            backlog: Effect.succeed({ streams: 0, queued: 0 }),
          })
          const element = yield* Effect.acquireRelease(
            Effect.sync(() => document.body.appendChild(document.createElement('div'))),
            created => Effect.sync(() => created.remove()),
          )
          const menu = ThreadTools.pipe(Component.provide([Layer.succeed(IslandParams, IslandParams.of({}))]))
          yield* BrowserHost.mountEffect(menu, {}, element, { head: false }).pipe(Effect.provideService(KernelClient, client))
          const trigger = () => element.querySelector('#thread-tools')
          yield* until(element, () => trigger()?.hasAttribute('disabled') === false)
          assert.deepStrictEqual(calls, ['agents.list'])

          element.firstElementChild?.dispatchEvent(new MouseEvent('mouseenter'))
          // The read draws nothing while the menu is closed: the test asks the counter, not the DOM.
          yield* Effect.suspend(() => (calls.includes('agentPresets.list') ? Effect.void : Effect.fail('not yet'))).pipe(
            Effect.retry(Schedule.spaced('10 millis')),
            Effect.timeout('5 seconds'),
          )
          assert.deepStrictEqual(calls, ['agents.list', 'agentPresets.list'])
        }).pipe(Effect.scoped),
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
