import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, expect, it } from '@effect/vitest'
import { Effect, Fiber, FileSystem, Path, type Scope } from 'effect'
import * as Terminal from 'effect/Terminal'
import { runTui } from '../src/runtime.ts'
import { bootedConnection, loadedBuiltins, threadScreenBuiltins } from './booted-connection.ts'
import { makeFrames, makeTestTerminal, scratchHome, type Seen } from './harness.ts'
import { frameMatching } from './screen-frames.ts'

/**
 * The Starters screen (`plans/work/ui-parity.md`, the TUI half of the starters plugin): `/starters` reads `starters.list` and
 * draws the project's three starter tasks — the same task the empty draft offers — one row each, with the fact that
 * suggested it. The rows say why a task is here, which the draft's own three rows cannot: a row above the composer has one
 * line for a title, while the screen has a whole column. Nothing is sent from here, and no read names a path: the project
 * comes from the installation, and the rows carry its titles and sources, never a file's contents.
 *
 * The project below is the web's own fixture (`apps/web/test/starter-tasks.system.test.ts`): a README, a manifest with a
 * test script, a lockfile, one TODO and one test file. The three tasks it yields are the three the ranking promises, so
 * the frame is stable and the snapshots hold on any machine.
 */

/** The thread screen and the starters it lists. */
const builtins = await loadedBuiltins([...threadScreenBuiltins, 'starters'])

/** A project with a README, a manifest with a test script, a lockfile, one TODO and one test file. */
const scratchProject = (root: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    yield* fs.makeDirectory(path.join(root, 'src'), { recursive: true })
    yield* fs.writeFileString(path.join(root, 'README.md'), '# Widget\n\nA widget that queues work.\n')
    yield* fs.writeFileString(path.join(root, 'package.json'), JSON.stringify({ name: 'widget', scripts: { test: 'vitest run' } }))
    yield* fs.writeFileString(path.join(root, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\n")
    yield* fs.writeFileString(path.join(root, 'src', 'queue.ts'), 'export const drain = 1\n// TODO: queue drains twice on restart\n')
    yield* fs.writeFileString(path.join(root, 'src', 'queue.test.ts'), 'test("drains", () => {})\n')

    return root
  })

/** Thread ids are minted per run: the snapshots keep the frame's shape with them folded, at their own width. */
const clean = (text: string) =>
  text
    .replace(/●/gu, ' ')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gu, match => '<id>'.padEnd(match.length))
    .replace(/[0-9a-f]{6,}[0-9a-f-]*…/gu, match => '<id>'.padEnd(match.length))

const snapshot = (name: string, seen: Seen) =>
  Effect.promise(() => expect(clean(seen.text)).toMatchFileSnapshot(`./__screens__/flow-${name}-${seen.model.width}x${seen.model.height}.txt`))

const settled = (seen: Seen) => seen.model.connection === 'ready'
const inScreen = (seen: Seen, id: string, rows: number) =>
  seen.model.overlay._tag === 'Screen' && seen.model.overlay.id === id && seen.model.overlay.rows.length === rows && settled(seen)
const shows = (seen: Seen) => seen.model.overlay._tag === 'Screen' && seen.model.overlay.id === 'starters' && settled(seen)
/** What the rows say, joined: the screen's own words, without the frame's chrome around them. */
const said = (seen: Seen) => (seen.model.overlay._tag === 'Screen' ? seen.model.overlay.rows : []).map(row => `${row.label} ${row.detail}`).join('\n')

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

/**
 * Every built-in the TUI boots but the one this session never needs, with starters on every screen: by default the plugin
 * this screen belongs to answers a phone's page alone.
 */
const config = { plugins: { builtin: { inbox: { enabled: false }, starters: { enabled: true, config: { screens: 'everywhere' } } } } }

describe('the starters screen', () => {
  live(
    'lists the project’s three starter tasks with why each was suggested, and offers no key but esc',
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path
        const home = yield* scratchHome(config)
        const project = yield* scratchProject(path.join(path.dirname(home), 'widget'))
        const connection = yield* bootedConnection({ home, project, capabilities: ['models'], onlyBuiltins: builtins })
        yield* Effect.addFinalizer(() => connection.close)

        const term = yield* makeTestTerminal({ columns: 80, rows: 24 })
        const frames = yield* makeFrames
        const tui = yield* runTui({ connection, color: '256', onFrame: frames.onFrame }).pipe(
          Effect.provideService(Terminal.Terminal, term.terminal),
          Effect.forkScoped,
        )
        yield* frameMatching(frames, seen => settled(seen) && seen.model.selected === null, 'the ready runtime')

        // `/starters` is the plugin's own screen, listed from its manifest row: the palette names it and its first read.
        yield* term.type('/starters')
        const listed = yield* frameMatching(frames, seen => seen.text.includes('/starters') && seen.model.focus === 'composer', 'the slash row')
        assert.include(listed.text, 'Starters · starters.list', 'the slash list carries the plugin screen and the operation it loads')

        yield* term.press('return')
        const opened = yield* frameMatching(frames, seen => inScreen(seen, 'starters', 3), 'the starters screen')
        assert.include(opened.text, 'Starters · 3', 'three rows: the three tasks the ranking promises')
        // The three tasks the fixture earns, in the ranking's order: the test script, the first TODO, the README.
        assert.include(opened.text, 'Run the test suite')
        assert.include(opened.text, 'Finish the TODO in queue.ts')
        assert.include(opened.text, 'Explain this project')
        // Each row says why it is here, which the draft's one-line rows above the composer cannot.
        assert.include(said(opened), 'the project declares a test script', 'the test row names the script that suggested it')
        assert.include(said(opened), 'an open TODO', 'the TODO row names the comment that suggested it')
        assert.include(said(opened), 'its README', 'the introduction row names the file that suggested it')
        // The read names no path and sends nothing: the rows are titles and sources, and the screen has no action key.
        assert.notInclude(said(opened), project, 'no row carries the project path')
        assert.include(opened.text, '[esc] close', 'read-only: esc is the only key the footer offers')
        assert.notMatch(opened.text, /\[(?!esc\])[^\]]+\]/u, 'no action key is offered')
        yield* snapshot('starters', opened)

        // A wide terminal keeps the same three rows: the screen grows its box, not its content.
        yield* term.resize(120, 40)
        const wide = yield* frameMatching(frames, seen => shows(seen) && seen.model.width === 120, 'the wide frame')
        yield* snapshot('starters', wide)

        yield* term.press('escape', 'ctrl+q')
        yield* Fiber.join(tui)
      }),
    30_000,
  )

  live(
    'says an installation without a project has no starters, and names the next step',
    () =>
      Effect.gen(function* () {
        const home = yield* scratchHome(config)
        const connection = yield* bootedConnection({ home, project: null, capabilities: ['models'], onlyBuiltins: builtins })
        yield* Effect.addFinalizer(() => connection.close)

        const term = yield* makeTestTerminal({ columns: 80, rows: 24 })
        const frames = yield* makeFrames
        yield* runTui({ connection, color: '256', onFrame: frames.onFrame }).pipe(Effect.provideService(Terminal.Terminal, term.terminal), Effect.forkScoped)
        yield* frameMatching(frames, seen => settled(seen) && seen.model.selected === null, 'the ready runtime')

        yield* term.type('/starters')
        yield* frameMatching(frames, seen => seen.text.includes('/starters') && seen.model.focus === 'composer', 'the slash row')
        yield* term.press('return')
        const opened = yield* frameMatching(frames, seen => inScreen(seen, 'starters', 1), 'the starters screen without a project')
        assert.include(opened.text, 'No starter task', 'the empty screen says there is no task to offer')
        assert.include(said(opened), 'notre setup', 'and names the command that picks a project')
        assert.include(opened.text, '[esc] close', 'the empty screen still closes with esc')
        yield* snapshot('starters-no-project', opened)
      }),
    30_000,
  )
})
