import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, expect, it } from '@effect/vitest'
import { Host } from '@notrecode/host'
import { Deferred, Effect, Fiber, FileSystem, Layer, Path } from 'effect'
import * as Terminal from 'effect/Terminal'
import { view } from '../src/app/view.ts'
import { darkTheme } from '../src/app/theme.ts'
import { Paint } from '../src/render/paint.ts'
import { Canvas } from '../src/render/screen.ts'
import { runTui } from '../src/runtime.ts'
import { bootedConnection, loadedBuiltins, threadScreenBuiltins } from './booted-connection.ts'
import { demoPlugin, makeFrames, makeTestTerminal, replay, scratchHome, type Seen } from './harness.ts'

const builtins = await loadedBuiltins(threadScreenBuiltins)

/**
 * Key-driven flows against a real local runtime (SQLite, runs, the agent loop) with a scripted model: every call the
 * TUI makes is a kernel operation, exactly as with a real model. `NOTRECODE_SCREENSHOTS=1` also writes the frames to
 * `apps/tui/artifacts/`.
 */

const artifacts = process.env['NOTRECODE_SCREENSHOTS'] === '1'

const record = (name: string, seen: Seen) =>
  Effect.gen(function* () {
    if (!artifacts) return
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const directory = path.join(import.meta.dirname, '..', 'artifacts')
    yield* fs.makeDirectory(directory, { recursive: true })
    yield* fs.writeFileString(path.join(directory, `${name}.txt`), `${seen.text}\n`)
    const colored = Paint.frame({ previous: undefined, next: view(seen.model, darkTheme).screen, depth: 'truecolor', cursor: null })
    yield* fs.writeFileString(path.join(directory, `${name}.ansi`), `${colored}\n`)
  })

const snapshot = (name: string, seen: Seen) =>
  Effect.andThen(
    record(name, seen),
    Effect.promise(() => expect(seen.text).toMatchFileSnapshot(`./__screens__/flow-${name}-${seen.model.width}x${seen.model.height}.txt`)),
  )

/** The status line's `ctx` reads the prompt through the newest message, so a frame never depends on a load still in flight. */
const contextCurrent = (seen: Seen) => seen.model.context !== null && seen.model.messages.every(message => message.seq <= (seen.model.context?.through ?? 0))

/**
 * The macOS lander's own name, long enough that the first answer's receipt wraps at 60 columns: pinned so the flow draws
 * the same cells on every host, and a check that only holds for a short name fails here rather than on that machine.
 */
const longMachine = Layer.effect(
  Host,
  Effect.gen(function* () {
    const host = yield* Host

    return { ...host, hostname: Effect.succeed<string | undefined>('Adas-MacBook-Pro.local') }
  }),
)

/** The run ended and its stored reply is drawn: until the message arrives the live text stands in for it, with the caret. */
const settled = (seen: Seen) => seen.model.run === null && seen.text.includes('✓ done') && !seen.text.includes('▍') && contextCurrent(seen)

describe('flows', () => {
  it.layer(NodeServices.layer)(it => {
    it.effect(
      'open a thread, send, approve, steer and resize, all from the keyboard',
      () =>
        Effect.gen(function* () {
          const home = yield* scratchHome({
            plugins: {
              builtin: {
                // Off so the status bar has no inbox badge racing the snapshots; the feature hides instead of failing.
                inbox: { enabled: false },
                // The queue ships on and requires `workspace`, which requires `tools`: this flow runs on its own demo
                // tools and a home with no project, so the built-in tooling stays off.
                'integration-queue': { enabled: false },
                'agent-loop': { config: { agents: [{ id: 'default', tools: ['demo.touch', 'demo.wait'], approvalMode: 'ask' }] } },
              },
            },
          })
          const gate = yield* Deferred.make<void>()
          const connection = yield* bootedConnection({
            home,
            project: null,
            capabilities: ['models', 'agent-loop'],
            onlyBuiltins: builtins,
            plugins: [demoPlugin(gate)],
            scripted: [
              { text: ['Hello ', 'from the agent.'] },
              { text: ['Touching it.'], toolCalls: [{ name: 'demo_touch', params: { name: 'notes.txt' } }] },
              { text: ['Touched.'] },
              { toolCalls: [{ name: 'demo_wait', params: {} }] },
              { text: ['Bye.'] },
            ],
            platform: Layer.merge(NodeServices.layer, longMachine),
          })
          yield* Effect.addFinalizer(() => connection.close)

          const term = yield* makeTestTerminal({ columns: 80, rows: 24 })
          const frames = yield* makeFrames
          const tui = yield* runTui({ connection, color: '256', onFrame: frames.onFrame }).pipe(
            Effect.provideService(Terminal.Terminal, term.terminal),
            Effect.forkScoped,
          )

          yield* frames.until(seen => seen.model.connection === 'ready' && seen.text.includes('no threads yet'))

          // Send: a new thread is created from the first message and its turn runs.
          yield* term.type('Say hello')
          yield* term.press('return')
          const first = yield* frames.until(seen => seen.text.includes('Hello from the agent.') && settled(seen))
          assert.include(first.text, '● Say hello', 'the sidebar lists and marks the new thread')
          yield* snapshot('first-reply', first)

          // Approve: the agent calls a mutation, the run parks, the inline card takes focus, `a` approves.
          yield* term.type('Touch notes.txt')
          yield* term.press('return')
          const parked = yield* frames.until(seen => seen.model.pending !== null && seen.text.includes('Permission needed') && contextCurrent(seen))
          assert.strictEqual(parked.model.focus, 'card')
          assert.include(parked.text, '⏸ permission')
          yield* snapshot('approval', parked)
          yield* term.type('a')
          const approved = yield* frames.until(seen => seen.text.includes('Touched.') && settled(seen))
          assert.include(approved.text, 'demo.touch name=notes.txt')
          assert.notInclude(approved.text, 'Permission needed')

          // Open: Ctrl+N starts a draft, the sidebar opens the thread again (tab to it, enter).
          yield* term.press('ctrl+n')
          yield* frames.until(seen => seen.model.selected === null && seen.text.includes('new thread'))
          yield* term.press('shift+tab', 'shift+tab', 'return')
          const reopened = yield* frames.until(seen => seen.model.selected !== null && seen.text.includes('Touched.'))
          assert.strictEqual(reopened.model.focus, 'composer')

          // Steer: while a tool blocks the turn, Enter queues the message for the next step; it is delivered and applied.
          yield* term.type('Wait for the gate')
          yield* term.press('return')
          yield* frames.until(seen => seen.model.run?.state === 'running' && seen.text.includes('demo.wait'))
          yield* term.type('Then say bye')
          yield* term.press('return')
          yield* frames.until(seen => seen.text.includes('steer next-step · queued'))
          yield* Deferred.succeed(gate, undefined)
          const steered = yield* frames.until(seen => seen.text.includes('Bye.') && seen.text.includes('steer next-step · applied') && settled(seen))
          yield* snapshot('steered', steered)

          // Resize: the next frame is laid out for the new size and the bytes repaint it in full.
          yield* term.resize(60, 20)
          const resized = yield* frames.until(seen => seen.model.width === 60 && seen.model.height === 20)
          yield* snapshot('resized', resized)
          const output = term.output.join('')
          const repaint = output.lastIndexOf('\u001b[2J')
          // Against the frame the loop drew, not `resized.text`: that one is laid out again with the machine folded to
          // `<machine>` so snapshots hold on every host, and a longer name wraps the receipt onto lines the bytes never had.
          assert.strictEqual(
            replay(output.slice(repaint), { columns: 60, rows: 20 }),
            Canvas.toPlainText(resized.frame.screen),
            'the written bytes reproduce the frame',
          )

          yield* term.press('ctrl+q')
          yield* Fiber.join(tui)
          assert.include(term.output.at(-1) ?? '', '\u001b[?1049l', 'quitting restores the main screen')
        }).pipe(Effect.scoped),
      // Boots a runtime with SQLite and the agent loop and runs four scripted turns: ~1.5 s here, more on a loaded worker.
      20_000,
    )
  })
})
