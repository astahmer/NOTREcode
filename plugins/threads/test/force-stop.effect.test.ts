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
 * Stop says Stopping at the press, before the server answers. On a turn that never reaches a step boundary (a hung CLI
 * turn) the turn stays busy, and once it runs on past `web.forceStopAfter` the same seat becomes Force stop, which sends
 * `agent.interrupt` with `force`.
 */

const running: ThreadViewModel = { ...ThreadViewPart.init().model, threadId: 't1', runId: 'run-1', busy: true }

const argsOf = (command: Command.Command<unknown, unknown> | undefined) => (command === undefined || command._tag === 'Interrupt' ? undefined : command.args)

const step = (model: ThreadViewModel, message: ThreadViewMessage) => ThreadViewPart.update(model, message)

const SeatHost = (model: ThreadViewModel) =>
  Html.component({ name: 'ForceStopSeat', model: ThreadViewModel, message: ThreadViewMessage }).make({
    init: $ => $.set(model),
    update: ($, message) => $.set(ThreadViewPart.update($.model, message).model),
    view: (h, current) => h.div.children(ComposerBar.stopNote(h, current), ...ComposerBar.send(h, current, message => message)),
  })

describe('Stop becomes Force stop on a turn that runs on', () => {
  it('stays busy after a Stop the turn has not applied, and offers Force stop once the wait ran out', () => {
    const pressed = step(running, ThreadViewMessage.Interrupt())
    assert.strictEqual(pressed.commands[0]?.name, 'InterruptTurn')
    assert.deepStrictEqual(argsOf(pressed.commands[0]), { runId: 'run-1', force: false })
    assert.deepStrictEqual(pressed.model.stopping, { runId: 'run-1', force: false, also: null }, 'the press itself shows, before any answer')
    assert.strictEqual(pressed.commands[1]?.name, 'AwaitStop')
    assert.deepStrictEqual(argsOf(pressed.commands[1]), { runId: 'run-1', millis: 10_000 }, 'the wait counts from the press')
    assert.lengthOf(step(pressed.model, ThreadViewMessage.Interrupt()).commands, 0, 'a second Stop asks nothing twice')

    const stillRunning = step(pressed.model, ThreadViewMessage.Interrupted({ runId: 'run-1', state: 'running' }))
    assert.isTrue(stillRunning.model.busy, 'the turn is still running: its Stop stays')
    assert.deepStrictEqual(stillRunning.model.stopping, { runId: 'run-1', force: false, also: null })
    assert.lengthOf(stillRunning.commands, 0, 'the answer starts no second wait')

    const overdue = step(stillRunning.model, ThreadViewMessage.StopOverdue({ runId: 'run-1' })).model
    assert.deepStrictEqual(overdue.stopping, { runId: 'run-1', force: true, also: null })
    const forced = step(overdue, ThreadViewMessage.ForceStop())
    assert.deepStrictEqual(argsOf(forced.commands[0]), { runId: 'run-1', force: true })
    assert.deepStrictEqual(forced.model.stopping, { runId: 'run-1', force: false, also: null }, 'Force stop says Stopping at its press too')
    const stopped = step(overdue, ThreadViewMessage.Interrupted({ runId: 'run-1', state: 'cancelled' })).model
    assert.isFalse(stopped.busy)
    assert.isNull(stopped.stopping)
  })

  it('reads the names of what Force stop ends while it is offered, and stops reading once it is not', () => {
    const pressed = step(running, ThreadViewMessage.Interrupt()).model
    const offered = step(pressed, ThreadViewMessage.StopOverdue({ runId: 'run-1' }))
    assert.deepStrictEqual([offered.commands[0]?.name, argsOf(offered.commands[0])], ['NameBackground', { runId: 'run-1', afterMillis: 0 }])
    const names = ThreadViewMessage.NamedBackground({ runId: 'run-1', also: 'Also ends 1 background command: pnpm dev.' })
    const named = step(offered.model, names)
    assert.strictEqual(named.model.stopping?.also, 'Also ends 1 background command: pnpm dev.')
    assert.strictEqual(named.commands[0]?.name, 'NameBackground', 'a command may end, or start, while the button is there')
    assert.lengthOf(step(step(named.model, ThreadViewMessage.ForceStop()).model, names).commands, 0, 'the press ends the reading')
    assert.lengthOf(step({ ...named.model, runId: 'run-2' }, names).commands, 0, 'another turn asks for its own')
  })

  it('gives the button back when the request fails, and never calls a running turn over', () => {
    const refused = (force: boolean, tag: string) => ThreadViewMessage.StopFailed({ runId: 'run-1', force, message: 'No answer', tag })
    const pressed = step(running, ThreadViewMessage.Interrupt()).model
    const back = step(pressed, refused(false, 'AgentLoopFailure')).model
    assert.deepStrictEqual([back.busy, back.stopping, back.error, back.errorTag], [true, null, 'No answer', 'AgentLoopFailure'])
    assert.lengthOf(step(back, ThreadViewMessage.Interrupt()).commands, 2, 'Stop can be pressed again')
    const forced = step(pressed, refused(true, 'AgentLoopFailure')).model
    assert.deepStrictEqual(forced.stopping, { runId: 'run-1', force: true, also: null }, 'a failed Force stop is offered again')
    const unknown = step(pressed, refused(false, 'AgentRunNotFound')).model
    assert.deepStrictEqual([unknown.busy, unknown.stopping, unknown.error], [false, null, 'No answer'], 'a turn the server lost frees the composer')
    const next = { ...running, runId: 'run-2' }
    assert.strictEqual(step(next, refused(false, 'AgentLoopFailure')).model.error, '', 'the answer about an earlier turn says nothing here')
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

    const waiting = step(running, ThreadViewMessage.Interrupt()).model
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

  it.effect('the line above the row says Stopping, then what Force stop ends, by name', () =>
    Effect.gen(function* () {
      const note = Locator.attr('data-part', 'stop-note')
      const own: ThreadViewModel = { ...running, profiles: ['default'], agent: { id: 'default', model: 'm' } }
      const idle = yield* HtmlScene.make(SeatHost(own), {})
      idle.expect(note).toBeAbsent()
      const pressed = yield* HtmlScene.make(SeatHost(step(own, ThreadViewMessage.Interrupt()).model), {})
      pressed.expect(note).toHaveText('Stopping…')
      pressed.expect(note).toHaveAttribute('role', 'status')
      const overdue: ThreadViewModel = { ...own, stopping: { runId: 'run-1', force: true, also: '' } }
      const forced = yield* HtmlScene.make(SeatHost(overdue), {})
      forced.expect(note).toHaveText('Force stop ends this turn.')
      const also = 'Also ends 2 background commands: pnpm dev, tail -f.'
      const named = { ...overdue, stopping: { runId: 'run-1', force: true, also } }
      const byThread = yield* HtmlScene.make(SeatHost({ ...named, agent: { id: '', model: '' }, threadAgent: 'default' }), {})
      byThread.expect(note).toHaveText(`Force stop ends this turn. ${also}`)
      for (const [id, lead] of [
        ['claude', 'The command is still running. '],
        ['', ''],
      ] as const) {
        const other = yield* HtmlScene.make(SeatHost({ ...named, agent: { id, model: 'm' }, threadAgent: '' }), {})
        other.expect(note).toHaveText(`${lead}Force stop ends this turn. ${also}`)
      }
      // Not read yet, or not readable: the line still warns that they end.
      const unread = yield* HtmlScene.make(SeatHost({ ...overdue, stopping: { runId: 'run-1', force: true, also: null } }), {})
      unread.expect(note).toHaveText('Force stop ends this turn and its background commands.')
    }),
  )

  it.effect('the seat reads Force stop in words, on its own and beside a draft', () =>
    Effect.gen(function* () {
      const forced = { ...running, stopping: { runId: 'run-1', force: true, also: null } }
      const alone = yield* HtmlScene.make(SeatHost(forced), {})
      alone.expect(Locator.attr('aria-label', 'Force stop')).toHaveText('Force stop')
      const drafted = yield* HtmlScene.make(SeatHost({ ...forced, draft: 'try again' }), {})
      drafted.expect(Locator.attr('aria-label', 'Force stop')).toHaveText('Force stop')
      // A press on the turn before this one says nothing about this one.
      const plain = yield* HtmlScene.make(SeatHost({ ...running, stopping: { runId: 'run-0', force: true, also: null } }), {})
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

  it.effect('the pressed seat reads Stopping in words, on its own, beside a draft and beside an answer', () =>
    Effect.gen(function* () {
      const pressed = step(running, ThreadViewMessage.Interrupt()).model
      for (const model of [pressed, { ...pressed, draft: 'try again' }, { ...pressed, answering: 'the question' }]) {
        const scene = yield* HtmlScene.make(SeatHost(model), {})
        scene.expect(Locator.attr('aria-label', 'Stopping…')).toHaveText('Stopping…')
        scene.expect(Locator.attr('aria-label', 'Stopping…')).toHaveAttribute('aria-busy', 'true')
        scene.expect(Locator.attr('aria-label', 'Stop')).toBeAbsent()
        scene.expect(Locator.attr('aria-label', 'Interrupt and send now (⌘/Ctrl+Enter)')).toBeAbsent()
      }
    }),
  )
})
