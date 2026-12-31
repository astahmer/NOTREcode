import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Deferred, Effect, Fiber, Option } from 'effect'
import * as Terminal from 'effect/Terminal'
import { Layout } from '../src/app/layout.ts'
import { runTui } from '../src/runtime.ts'
import { bootedConnection, loadedBuiltins, threadScreenBuiltins } from './booted-connection.ts'
import { demoPlugin, makeFrames, makeTestTerminal, scratchHome } from './harness.ts'

const builtins = await loadedBuiltins([...threadScreenBuiltins, 'inbox'])

const sgrMouse = (code: number, x: number, y: number, final: 'M' | 'm' = 'M'): ReadonlyArray<Terminal.UserInput> => [
  { input: Option.none(), key: { name: 'undefined', ctrl: false, meta: false, shift: false } },
  ...`${code};${x + 1};${y + 1}${final}`
    .split('')
    .map(char => ({ input: Option.some(char), key: { name: char.toLowerCase(), ctrl: false, meta: false, shift: char === 'M' } })),
]

describe('overlays, the inbox screen and mouse', () => {
  it.layer(NodeServices.layer)(it => {
    it.effect(
      'the inbox screen, reject from the card, the model picker, mouse wheel and clicks, ctrl+c',
      () =>
        Effect.gen(function* () {
          const home = yield* scratchHome({
            plugins: {
              builtin: {
                // The queue ships on and requires `workspace`, which requires `tools`: this flow runs on its own demo
                // tools and a home with no project.
                'integration-queue': { enabled: false },
                'agent-loop': { config: { agents: [{ id: 'default', tools: ['demo.touch'], approvalMode: 'ask' }] } },
              },
            },
          })
          const connection = yield* bootedConnection({
            home,
            project: null,
            capabilities: ['models', 'agent-loop'],
            onlyBuiltins: builtins,
            plugins: [demoPlugin(yield* Deferred.make<void>())],
            scripted: [{ toolCalls: [{ name: 'demo_touch', params: { name: 'a.txt' } }] }, { text: ['Understood, leaving it.'] }],
          })
          yield* Effect.addFinalizer(() => connection.close)
          const term = yield* makeTestTerminal({ columns: 100, rows: 30 })
          const frames = yield* makeFrames
          const tui = yield* runTui({ connection, color: 'truecolor', onFrame: frames.onFrame }).pipe(
            Effect.provideService(Terminal.Terminal, term.terminal),
            Effect.forkScoped,
          )
          yield* frames.until(seen => seen.model.connection === 'ready')
          assert.include(term.output[0] ?? '', '\u001b[?1006h', 'SGR mouse reporting is on by default')

          // A parked approval lands in the inbox as "needs you": the Inbox screen the plugin declares lists it.
          yield* term.type('Touch a.txt')
          yield* term.press('return')
          yield* frames.until(seen => seen.model.pending !== null)
          // The approval card holds focus and a typed key there answers it: Tab reaches the composer for the slash command.
          yield* term.press('tab')
          yield* frames.until(seen => seen.model.focus === 'composer')
          yield* term.type('/inbox')
          yield* term.press('return')
          const inbox = yield* frames.until(
            seen => seen.model.overlay._tag === 'Screen' && seen.model.overlay.id === 'inbox' && seen.model.overlay.rows.length > 0,
          )
          assert.include(inbox.text, 'needs you')
          yield* term.press('escape')
          yield* frames.until(seen => seen.model.overlay._tag === 'None')
          yield* term.press('shift+tab')

          // Reject from the inline card (it holds focus while the approval waits).
          yield* frames.until(seen => seen.model.overlay._tag === 'None' && seen.model.focus === 'card')
          yield* term.type('r')
          const rejected = yield* frames.until(seen => seen.model.run === null && seen.model.lastRun !== null)
          assert.notInclude(rejected.text, 'Permission needed')

          // The picker: agents and models from agents.list and models.list; the choice goes to the status bar.
          yield* term.press('ctrl+o')
          yield* frames.until(seen => seen.model.overlay._tag === 'Picker' && seen.model.pickers.length > 0 && seen.model.agents.length > 0)
          yield* term.type('model scripted/default')
          yield* term.press('return')
          const chosen = yield* frames.until(seen => seen.model.choice.model === 'scripted/default')
          assert.include(chosen.text, 'default · scripted/default')

          // Mouse: a click focuses what it lands on, a sidebar click opens a thread. This thread fits the window, so
          // the wheel has nothing to scroll here; the anchored reading position is `tui-navigation.test.ts`.
          const layout = Layout.of(chosen.model)
          yield* term.raw(sgrMouse(0, layout.timeline.x + 5, layout.timeline.y + 3))
          yield* frames.until(seen => seen.model.focus === 'timeline')
          yield* term.press('ctrl+n')
          yield* frames.until(seen => seen.model.selected === null)
          const sidebar = layout.sidebar
          if (sidebar === null) return assert.fail('100 columns show the sidebar')
          yield* term.raw(sgrMouse(0, sidebar.x + 3, sidebar.y + 2))
          yield* frames.until(seen => seen.model.selected !== null && seen.text.includes('Understood, leaving it.'))

          // Ctrl+C with no run and an empty composer quits.
          yield* term.press('ctrl+c')
          yield* Fiber.join(tui)
          assert.include(term.output.at(-1) ?? '', '\u001b[?1000l', 'mouse reporting is turned off on exit')
        }).pipe(Effect.scoped),
      // A runtime with SQLite, the agent loop and the inbox, and two scripted turns: about a second here.
      20_000,
    )
  })
})
