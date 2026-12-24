// @vitest-environment happy-dom
import type { Command } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { ComposerBar } from '../src/ui/composer-bar.ts'
import { ThreadViewMessage, ThreadViewModel, ThreadViewPart } from '../src/ui/thread-view-part.ts'

/**
 * Stop on a turn that never reaches a step boundary (a hung CLI turn): the turn stays busy, and once it runs on past
 * `web.forceStopAfter` the same seat becomes Force stop, which sends `agent.interrupt` with `force`.
 */

const running: ThreadViewModel = { ...ThreadViewPart.init().model, threadId: 't1', runId: 'run-1', busy: true }

const argsOf = (command: Command.Command<unknown, unknown> | undefined) => (command === undefined || command._tag === 'Interrupt' ? undefined : command.args)

const step = (model: ThreadViewModel, message: ThreadViewMessage) => ThreadViewPart.update(model, message)

const SeatHost = (model: ThreadViewModel) =>
  Html.component({ name: 'ForceStopSeat', model: ThreadViewModel, message: ThreadViewMessage }).make({
    init: $ => $.set(model),
    update: ($, message) => $.set(ThreadViewPart.update($.model, message).model),
    view: (h, current) => h.div.children(...ComposerBar.send(h, current, message => message)),
  })

describe('Stop becomes Force stop on a turn that runs on', () => {
  it('stays busy after a Stop the turn has not applied, and offers Force stop once the wait ran out', () => {
    const pressed = step(running, ThreadViewMessage.Interrupt())
    assert.strictEqual(pressed.commands[0]?.name, 'InterruptTurn')
    assert.deepStrictEqual(argsOf(pressed.commands[0]), { runId: 'run-1', force: false })

    const stillRunning = step(running, ThreadViewMessage.Interrupted({ runId: 'run-1', state: 'running' }))
    assert.isTrue(stillRunning.model.busy, 'the turn is still running: its Stop stays')
    assert.deepStrictEqual(stillRunning.model.stopping, { runId: 'run-1', force: false })
    assert.strictEqual(stillRunning.commands[0]?.name, 'AwaitStop')
    assert.deepStrictEqual(argsOf(stillRunning.commands[0]), { runId: 'run-1', millis: 10_000 })
    assert.lengthOf(step(stillRunning.model, ThreadViewMessage.Interrupted({ runId: 'run-1', state: 'running' })).commands, 0, 'a second Stop waits once')

    const overdue = step(stillRunning.model, ThreadViewMessage.StopOverdue({ runId: 'run-1' })).model
    assert.deepStrictEqual(overdue.stopping, { runId: 'run-1', force: true })
    const forced = step(overdue, ThreadViewMessage.ForceStop())
    assert.deepStrictEqual(argsOf(forced.commands[0]), { runId: 'run-1', force: true })
    const stopped = step(overdue, ThreadViewMessage.Interrupted({ runId: 'run-1', state: 'cancelled' })).model
    assert.isFalse(stopped.busy)
    assert.isNull(stopped.stopping)
  })

  it('settles the live step and the running call when a forced turn is cancelled', () => {
    const live: ThreadViewModel = {
      ...running,
      live: {
        runId: 'run-1',
        step: 1,
        text: '',
        reasoning: '',
        calls: [{ callId: 'c1', operationId: 'shell.run', input: { command: 'while true' } }],
      },
      toolStatus: { c1: 'running' },
    }
    const stopped = step(live, ThreadViewMessage.Interrupted({ runId: 'run-1', state: 'cancelled' })).model
    assert.isFalse(stopped.busy)
    assert.lengthOf(stopped.live.calls, 0, 'the running call leaves the live step')
    assert.deepStrictEqual(stopped.toolStatus, {}, 'no call stays marked running')
  })

  it('leaves a turn that settled, or another turn, without Force stop', () => {
    const settled = step(running, ThreadViewMessage.Interrupted({ runId: 'run-1', state: 'cancelled' })).model
    assert.isFalse(settled.busy)
    assert.isNull(settled.stopping)

    const waiting = step(running, ThreadViewMessage.Interrupted({ runId: 'run-1', state: 'running' })).model
    const ended = step(waiting, ThreadViewMessage.RunSettled({ runId: 'run-1' })).model
    assert.isNull(ended.stopping, 'a turn that ended on its own forgets its Stop')
    assert.isNull(step(ended, ThreadViewMessage.StopOverdue({ runId: 'run-1' })).model.stopping)
    const next = { ...waiting, runId: 'run-2' }
    assert.deepStrictEqual(step(next, ThreadViewMessage.StopOverdue({ runId: 'run-1' })).model.stopping, waiting.stopping)
  })

  it('waits `web.forceStopAfter` seconds, 10 when unset or out of range', () => {
    const after = (forceStopAfter: number | string | undefined) =>
      ThreadViewPart.preferencesOf({ toolCalls: undefined, busyEnter: undefined, fontSize: undefined, forceStopAfter }).forceStopAfterMillis
    assert.deepStrictEqual([1, 30, 600].map(after), [1_000, 30_000, 600_000])
    assert.deepStrictEqual([undefined, 0, 601, 2.5, '5'].map(after), [10_000, 10_000, 10_000, 10_000, 10_000])
  })

  it.effect('Force stop says that background commands stay on our own loop, and claims nothing for another agent', () =>
    Effect.gen(function* () {
      const overdue: ThreadViewModel = { ...running, profiles: ['default'], stopping: { runId: 'run-1', force: true } }
      const stays = 'Force stop. Background commands keep running: shell.kill stops each one'
      const own = yield* HtmlScene.make(SeatHost({ ...overdue, agent: { id: 'default', model: 'm' } }), {})
      own.expect(Locator.attr('data-tip', stays)).toHaveText('Force stop')
      own.expect(Locator.attr('aria-description', stays)).toExist()
      for (const id of ['claude', '']) {
        const other = yield* HtmlScene.make(SeatHost({ ...overdue, agent: { id, model: 'm' } }), {})
        other.expect(Locator.attr('data-tip', 'Force stop')).toExist()
        other.expect(Locator.attr('data-tip', stays)).toBeAbsent()
      }
    }),
  )

  it.effect('the seat reads Force stop in words, on its own and beside a draft', () =>
    Effect.gen(function* () {
      const forced = { ...running, stopping: { runId: 'run-1', force: true } }
      const alone = yield* HtmlScene.make(SeatHost(forced), {})
      alone.expect(Locator.attr('aria-label', 'Force stop')).toHaveText('Force stop')
      const drafted = yield* HtmlScene.make(SeatHost({ ...forced, draft: 'try again' }), {})
      drafted.expect(Locator.attr('aria-label', 'Force stop')).toHaveText('Force stop')
      const plain = yield* HtmlScene.make(SeatHost({ ...running, stopping: { runId: 'run-1', force: false } }), {})
      plain.expect(Locator.attr('aria-label', 'Stop')).toExist()
      plain.expect(Locator.attr('aria-label', 'Force stop')).toBeAbsent()
    }),
  )

  it.effect('a turn that has not started is left, not stopped', () =>
    Effect.gen(function* () {
      const place = { at: 3, of: 7, working: 1, limit: 1, first: false }
      const s = yield* HtmlScene.make(SeatHost({ ...running, place }), {})
      s.expect(Locator.attr('aria-label', 'Leave the line')).toExist()
      s.expect(Locator.attr('aria-label', 'Stop')).toBeAbsent()
    }),
  )
})
