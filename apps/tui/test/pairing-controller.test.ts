import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { tuiCallOp, tuiToolsOp } from '@notrecode/tui-mcp/contracts'
import type { UiCaller, UiController } from '@notrecode/ui-control'
import { Deferred, Effect } from 'effect'
import * as Terminal from 'effect/Terminal'
import { runTui } from '../src/runtime.ts'
import { bootedConnection, loadedBuiltins } from './booted-connection.ts'
import { makeFrames, makeTestTerminal, scratchHome } from './harness.ts'

const builtins = await loadedBuiltins(['threads', 'runs', 'tui-mcp', 'plugin-manager'])

/**
 * The paired terminal answers through its `UiController` (golden rule 12): a `tui.call` the controller declares a command
 * for runs through `run`, so it decodes its input, passes the authority check and the frame's `when`, and lands in the
 * same log a replay reads. The refusal an agent gets is the controller's -- a code and a recovery step -- never a policy
 * string the channel guessed from the action's name.
 */

/** Who a paired call travels as: the channel's name in the controller's log. */
const paired: UiCaller = { _tag: 'agent', name: 'tui-mcp' }

describe('a paired terminal answering through its controller', () => {
  it.layer(NodeServices.layer)(it => {
    it.effect(
      'refuses an agent the decision a person makes, naming the controller’s own code and recovery',
      () =>
        Effect.gen(function* () {
          const home = yield* scratchHome({})
          const connection = yield* bootedConnection({
            home,
            project: null,
            pluginLoad: 'off',
            capabilities: [],
            onlyBuiltins: builtins,
          })
          yield* Effect.addFinalizer(() => connection.close)

          const term = yield* makeTestTerminal({ columns: 100, rows: 30 })
          const frames = yield* makeFrames
          // The controller the loop published: the one `tui.tools` and `tui.call` are answered by.
          const captured = yield* Deferred.make<UiController>()
          yield* runTui({
            connection,
            color: 'none',
            onFrame: frames.onFrame,
            onControl: control => Deferred.succeed(captured, control).pipe(Effect.asVoid),
          }).pipe(Effect.provideService(Terminal.Terminal, term.terminal), Effect.forkScoped)

          const pairedFrame = yield* frames.until(seen => seen.model.connection === 'ready' && seen.model.pairing !== null)
          const lease = pairedFrame.model.pairing
          if (lease === null) return yield* Effect.die('the terminal paired no lease')
          const control = yield* Deferred.await(captured)

          // Ending a run is the person's: the answer names the controller's code, and the step that works instead.
          const refused = yield* Effect.flip(connection.invoke(tuiCallOp, { pairing: lease.id, action: 'tui.interrupt', input: { runId: 'run-1' } }))
          assert.match(refused.message, /^authority: /u, 'the refusal is the controller’s, not a policy string')
          assert.include(refused.message, 'Ask the person to press', 'it carries the hint that says what to do instead')

          // The refusal is in the log too, under the channel's own name: nothing was applied to the frame.
          const log = yield* control.records()
          assert.deepStrictEqual(
            log.map(record => `${record.seq}:${record.id}:${record.outcome}:${record.refused}:${JSON.stringify(record.caller)}`),
            ['0:tui.interrupt:refused:authority:{"_tag":"agent","name":"tui-mcp"}'],
          )
        }).pipe(Effect.scoped),
      30_000,
    )

    it.effect(
      'lists what the controller may run, and logs an applied call as the agent that made it',
      () =>
        Effect.gen(function* () {
          const home = yield* scratchHome({})
          const connection = yield* bootedConnection({
            home,
            project: null,
            pluginLoad: 'off',
            capabilities: [],
            onlyBuiltins: builtins,
          })
          yield* Effect.addFinalizer(() => connection.close)

          const term = yield* makeTestTerminal({ columns: 100, rows: 30 })
          const frames = yield* makeFrames
          const captured = yield* Deferred.make<UiController>()
          yield* runTui({
            connection,
            color: 'none',
            onFrame: frames.onFrame,
            onControl: control => Deferred.succeed(captured, control).pipe(Effect.asVoid),
          }).pipe(Effect.provideService(Terminal.Terminal, term.terminal), Effect.forkScoped)

          const pairedFrame = yield* frames.until(seen => seen.model.connection === 'ready' && seen.model.pairing !== null)
          const lease = pairedFrame.model.pairing
          if (lease === null) return yield* Effect.die('the terminal paired no lease')
          const control = yield* Deferred.await(captured)

          // A list is the controller's: every command it lets an agent run is listed, and a command it would refuse as
          // `authority` is not — an agent is never told about an action whose only answer is a refusal.
          const listed = yield* connection.invoke(tuiToolsOp, { pairing: lease.id })
          const names = listed.tools.map(tool => tool.name)
          // `tui.tools` lists the actions `actions.ts` declares. The dialog verbs are the controller's own, reachable
          // through `tui.call` while a request is open: a question is no row of the action catalogue.
          const dialogVerbs = ['dialog.answer', 'dialog.choose']
          for (const command of control.commands().filter(declared => declared.permits(paired) && !dialogVerbs.includes(declared.id)))
            assert.include(names, command.id, `\`${command.id}\` is a command this caller may run`)
          const human = control
            .commands()
            .filter(declared => !declared.permits(paired))
            .map(declared => declared.id)
          assert.deepStrictEqual(human.sort(), ['dialog.answer', 'tui.approve', 'tui.interrupt'], 'the commands a person answers')
          assert.isFalse(
            names.some(name => human.includes(name)),
            'a human command is never advertised as a tool',
          )

          // An applied call: the controller ran it, the loop drew the frame, and the answer is what the person sees. Plugins
          // is the plugin-manager's screen, so its title lands once its module loads, after the answer.
          const opened = yield* connection.invoke(tuiCallOp, { pairing: lease.id, action: 'tui.screen.open', input: { screen: 'plugins' } })
          assert.include(opened.text, 'threads 0', 'the answer is the frame the call drew')
          yield* frames.until(seen => seen.model.overlay._tag === 'Screen' && seen.model.overlay.id === 'plugins' && seen.text.includes('Plugins'))
          const log = yield* control.records()
          assert.deepStrictEqual(
            log.map(record => `${record.seq}:${record.id}:${record.outcome}:${JSON.stringify(record.caller)}`),
            ['0:tui.screen.open:applied:{"_tag":"agent","name":"tui-mcp"}'],
          )
        }).pipe(Effect.scoped),
      30_000,
    )
  })
})
