import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import memoryScreen from '@notrecode/memory/tui/memory'
import { localConnection } from '@notrecode/sdk'
import type { UiCaller, UiController } from '@notrecode/ui-control'
import { Effect } from 'effect'
import { runCommand } from '../src/app/commands.ts'
import { step } from '../src/app/loop.ts'
import { type Command, type Model, type Msg, TuiModel } from '../src/app/model.ts'
import { ScreenRegistry } from '../src/app/screens/index.ts'
import { darkTheme } from '../src/app/theme.ts'
import { TuiControl } from '../src/app/ui-control.ts'
import { view } from '../src/app/view.ts'
import { Canvas } from '../src/render/screen.ts'
import { scratchHome } from './harness.ts'

/**
 * A screen's filter as a command (`tui.screen.filter`): `/` narrows the Memory screen through `memory.search`, and a key
 * press is not the only way to reach it — a driver names the screen and the query, and lands in the same narrowing path
 * the filter line's keystrokes take. The screen here is the real Memory screen over a real connection, so the read, the
 * rows and the refusals are the ones a person gets.
 */

ScreenRegistry.remember(memoryScreen)

const paired: UiCaller = { _tag: 'agent', name: 'tui-mcp' }

const alpha = 'alpha: deploys go through the overlay chart'
const beta = 'beta: the sourdough starter needs a twelve hour proof'

type Local = ReturnType<typeof localConnection>

interface Terminal {
  readonly control: UiController
  readonly model: () => Model
  /** The frame as the person sees it, drawn from the model the calls left. */
  readonly frame: () => string
  /** Runs every command the terminal asked for, as the runtime does, until none is left. */
  readonly settle: () => Effect.Effect<void>
}

/** A controller over one terminal, with the commands its Messages asked for run against the connection. */
const terminal = (connection: Local, start: Model): Effect.Effect<Terminal> =>
  Effect.gen(function* () {
    let model = start
    const pending: Array<Command> = []
    const apply = (messages: ReadonlyArray<Msg>) => {
      for (const message of messages) {
        const next = step(model, message, [])
        model = next.model
        pending.push(...next.commands)
      }
    }
    const control = yield* TuiControl.make({
      model: () => model,
      commands: TuiControl.commands,
      dispatch: messages => Effect.sync(() => apply(messages)),
    })

    const settle = () =>
      Effect.gen(function* () {
        while (pending.length > 0) {
          const command = pending.shift()
          if (command === undefined) return
          yield* runCommand(connection, command, message => Effect.sync(() => apply([message])))
        }
      })
    return { control, frame: () => Canvas.toPlainText(view(model, darkTheme).screen), model: () => model, settle }
  })

/** The screen the model has open, or `undefined` when no screen covers the thread. */
const openScreen = (model: Model) => (model.overlay._tag === 'Screen' ? model.overlay : undefined)

/** The note rows of the open Memory screen: its Review section is not what a query narrows. */
const noteRows = (model: Model) => openScreen(model)?.rows.filter(row => row.section !== 'review').length

/** One scratch installation with two notes in it, a Memory screen and the controller over it. */
const scene = <A, E>(use: (scene: { readonly connection: Local; readonly terminal: Terminal }) => Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    const home = yield* scratchHome({})
    const connection = localConnection({ home, project: null, capabilities: ['memory'] })
    yield* Effect.addFinalizer(() => connection.close)
    yield* connection.invokeEncoded('memory.note', { scope: 'personal', kind: 'user', text: alpha })
    yield* connection.invokeEncoded('memory.note', { scope: 'project', kind: 'project', text: beta })
    return yield* use({
      connection,
      terminal: yield* terminal(connection, { ...TuiModel.initial({ width: 80, height: 24, channel: 'local' }), connection: 'ready' }),
    })
  }).pipe(Effect.scoped)

describe('a screen’s filter as a command', () => {
  it.layer(NodeServices.layer)(it => {
    it.effect(
      'narrows the open screen by a query, exactly as typing it into the filter line does',
      () =>
        scene(({ terminal }) =>
          Effect.gen(function* () {
            yield* terminal.control.run('tui.screen.open', { screen: 'memory' }, paired)
            yield* terminal.settle()
            assert.strictEqual(noteRows(terminal.model()), 2, 'the screen lists both notes')
            assert.include(terminal.frame(), 'alpha', 'one note is on the screen')
            assert.include(terminal.frame(), 'beta', 'and the other')

            yield* terminal.control.run('tui.screen.filter', { screen: 'memory', query: 'alpha' }, paired)
            yield* terminal.settle()

            const narrowed = openScreen(terminal.model())
            assert.strictEqual(narrowed?.rows.length, 1, 'the query narrowed the rows to the note it matches')
            assert.strictEqual(narrowed?.query.text, 'alpha', 'the line holds the query, as typing it would leave it')
            assert.isFalse(narrowed?.filtering, 'and the line is not taking the keys: a caller has no enter to press')
            const frame = terminal.frame()
            assert.include(frame, 'alpha', 'the note that matches is drawn')
            assert.notInclude(frame, 'beta', 'the note that does not match is narrowed out')

            // An empty query asks the load again: the whole list comes back, as Escape on the line does.
            yield* terminal.control.run('tui.screen.filter', { screen: 'memory', query: '' }, paired)
            yield* terminal.settle()
            assert.strictEqual(noteRows(terminal.model()), 2, 'clearing the query brings the whole list back')
          }),
        ),
      20_000,
    )

    it.effect(
      'refuses a screen that is not open, and names the one that is',
      () =>
        scene(({ terminal }) =>
          Effect.gen(function* () {
            const covered = yield* terminal.control.run('tui.screen.filter', { screen: 'memory', query: 'alpha' }, paired).pipe(Effect.flip)
            assert.strictEqual(covered.code, 'precondition')
            assert.match(covered.message, /shows no screen/u, 'nothing is narrowed while the thread has the keys')

            yield* terminal.control.run('tui.screen.open', { screen: 'memory' }, paired)
            yield* terminal.settle()
            const wrong = yield* terminal.control.run('tui.screen.filter', { screen: 'traces', query: 'alpha' }, paired).pipe(Effect.flip)
            assert.strictEqual(wrong.code, 'precondition')
            assert.match(wrong.message, /the traces screen is not open: this terminal shows memory/u)
            assert.strictEqual(noteRows(terminal.model()), 2, 'a refused call narrows nothing')
          }),
        ),
      20_000,
    )

    it.effect(
      'refuses a screen that declares no filter, naming the screens that do',
      () =>
        scene(({ terminal }) =>
          Effect.gen(function* () {
            yield* terminal.control.run('tui.screen.open', { screen: 'health' }, paired)
            yield* terminal.settle()
            const refused = yield* terminal.control.run('tui.screen.filter', { screen: 'health', query: 'alpha' }, paired).pipe(Effect.flip)
            assert.strictEqual(refused.code, 'precondition')
            assert.match(refused.message, /the Health screen declares no filter/u)
            assert.match(refused.message, /tui\.screen\.open/u, 'and the hint names the call that opens one that does')
            assert.strictEqual(openScreen(terminal.model())?.query.text, '', 'a refused call leaves the filter line empty')
          }),
        ),
      20_000,
    )
  })
})
