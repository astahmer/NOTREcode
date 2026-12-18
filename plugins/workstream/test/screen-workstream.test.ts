import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, expect, it } from '@effect/vitest'
import { Effect, Fiber, FileSystem, Path, Ref, Schema, type Scope } from 'effect'
import * as Terminal from 'effect/Terminal'
import {
  runTui,
  makeFrames,
  makeTestTerminal,
  scratchHome,
  type Seen,
  atScratch,
  frameMatching,
  localConnection,
  type Connection,
} from '@notrecode/cli-plugin/testing/tui'

/**
 * The Workstream screen (owner 2026-12-08): the board the CLI prints and the web panel draws, with the same filters.
 * `/` reads the typed filter into the board's own input (`stage:built`, `needs-you`, `kind:ask`, a bare query), `d`
 * opens the person's decision form on an ask that waits for one, and `c`/`x` do the same for a close and a decline.
 * Nothing is mocked: the real workstream plugin answers the board, every call is recorded, and the frames are kept.
 */

interface Call {
  readonly operation: string
  readonly input: Schema.Json
}

const recorded = (inner: Connection, calls: Ref.Ref<ReadonlyArray<Call>>): Connection => ({
  ...inner,
  invokeEncoded: (operation, input) =>
    Effect.andThen(
      Ref.update(calls, all => [...all, { operation, input }]),
      inner.invokeEncoded(operation, input),
    ),
})

const callsOf = (calls: Ref.Ref<ReadonlyArray<Call>>, operation: string) =>
  Effect.map(Ref.get(calls), all => all.filter(call => call.operation === operation).map(call => call.input))

const settled = (seen: Seen) => seen.model.connection === 'ready'
const inScreen = (seen: Seen) =>
  seen.model.overlay._tag === 'Screen' && seen.model.overlay.id === 'workstream' && seen.model.overlay.rows.length >= 1 && settled(seen)

/** The sections the screen drew, in the order it drew them. */
const sectionsOf = (seen: Seen) => (seen.model.overlay._tag === 'Screen' ? [...new Set(seen.model.overlay.rows.map(row => row.section ?? ''))] : [])

const snapshot = (name: string, root: string, seen: Seen) =>
  Effect.promise(() => expect(atScratch(seen, root)).toMatchFileSnapshot(`./__screens__/flow-workstream-${name}-${seen.model.width}x${seen.model.height}.txt`))

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

const config = { plugins: { builtin: { workstream: { enabled: true }, inbox: { enabled: false } } } }

const files = {
  'open-work.md': [
    '---',
    'work: workstream',
    'id: ws000001',
    '---',
    '',
    '# Roadmap',
    '',
    '- [ ] **NOT STARTED** A minimap beside the scrollbar ^eeee0005',
    '- [ ] **IN FLIGHT** Sticky scroll headers ^ffff0006',
    '',
  ].join('\n'),
  'asks.md': [
    '---',
    'work: workstream',
    'id: ws000002',
    '---',
    '',
    '# Asks',
    '',
    '- [ ] Fold the diff into the review pane ^aaaa0001 state:open seen:#1 owner:person',
    '- [ ] Compare two themes side by side ^bbbb0002 state:answered seen:#2 answer:#3 owner:agent',
    '- [ ] Sort the palette by recency ^cccc0003 state:open seen:#4 owner:person',
    '',
  ].join('\n'),
}

const seed = Effect.gen(function* () {
  const home = yield* scratchHome(config)
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped()
  const work = path.join(root, 'plans', 'work')
  yield* fs.makeDirectory(work, { recursive: true })
  for (const [name, text] of Object.entries(files)) yield* fs.writeFileString(path.join(work, name), text)

  return { home, root }
})

describe('the workstream screen', () => {
  live(
    'lists the board by stage with what the person owes first, filters it through the board input, and opens the decision form',
    () =>
      Effect.gen(function* () {
        const dirs = yield* seed
        const calls = yield* Ref.make<ReadonlyArray<Call>>([])
        const inner = localConnection({ home: dirs.home, project: dirs.root, capabilities: ['models', 'agent-loop'], scripted: [{ text: ['noted'] }] })
        yield* Effect.addFinalizer(() => inner.close)
        const connection = recorded(inner, calls)

        const term = yield* makeTestTerminal({ columns: 120, rows: 40 })
        const frames = yield* makeFrames
        const tui = yield* runTui({ connection, color: '256', onFrame: frames.onFrame }).pipe(
          Effect.provideService(Terminal.Terminal, term.terminal),
          Effect.forkScoped,
        )
        yield* frameMatching(frames, seen => settled(seen), 'the ready runtime')

        yield* term.type('/workstream')
        yield* frameMatching(frames, seen => seen.text.includes('/workstream') && seen.model.focus === 'composer', 'the slash row')
        yield* term.press('return')
        const board = yield* frameMatching(frames, seen => inScreen(seen), 'the board')

        assert.deepStrictEqual(sectionsOf(board), ['Needs you', 'Queued', 'In progress'], 'what the person owes first, then the stages')
        assert.include(board.text, 'Fold the diff into the review pane', 'a title the board read')
        assert.notInclude(board.text, '**NOT STARTED**', 'the roadmap mark is gone from the title')
        yield* snapshot('board', dirs.root, board)

        // `/` narrows through the board's own input: the call the screen sent carries the parsed filter.
        yield* term.type('/')
        yield* term.type('stage:built')
        yield* term.press('return')
        const filtered = yield* frameMatching(frames, seen => settled(seen) && !seen.text.includes('Needs you'), 'the stage filter')
        assert.strictEqual(filtered.model.overlay._tag, 'Screen', 'the filter line narrows the screen, it does not run a row action')
        if (filtered.model.overlay._tag === 'Screen') assert.strictEqual(filtered.model.overlay.rows.length, 0, 'the fixture holds nothing built')
        assert.isTrue(
          (yield* callsOf(calls, 'workstream.board')).some(input => JSON.stringify(input) === JSON.stringify({ stage: ['built'] })),
          'the typed filter is read into the board input',
        )

        // The filter line keeps the previous query: clear it the way a person does, then type the next one.
        yield* term.type('/')
        yield* term.press(...Array.from({ length: 'stage:built'.length }, () => 'backspace'))
        yield* term.type('needs-you')
        yield* term.press('return')
        const needs = yield* frameMatching(frames, seen => settled(seen) && seen.text.includes('Needs you'), 'the needs-you filter')
        assert.isTrue(
          (yield* callsOf(calls, 'workstream.board')).some(input => JSON.stringify(input) === JSON.stringify({ needsYou: true })),
          'the typed filter sets the needs-you field',
        )
        yield* snapshot('needs-you', dirs.root, needs)

        // The first row of the narrowed board waits on the person: `d` opens the decision form seeded with what it knows.
        yield* term.type('d')
        const form = yield* frameMatching(frames, seen => seen.model.overlay._tag === 'OpForm', 'the decision form')
        if (form.model.overlay._tag === 'OpForm') {
          assert.strictEqual(form.model.overlay.tool.operation, 'workstream.asks.decide')
          assert.include(form.model.overlay.input.text, '"words":""', 'the person types their own words')
          assert.include(form.model.overlay.input.text, '"apply":true')
        }

        yield* term.press('escape', 'escape', 'ctrl+q')
        yield* Fiber.join(tui)
      }),
    90_000,
  )

  it('wires the close and the decline to the answer that records the person words', () =>
    Effect.gen(function* () {
      const screen = (yield* Effect.promise(() => import('@notrecode/workstream/tui/work'))).default
      const row = (stage: 'landed' | 'in-progress') => ({
        key: '/p:ak000004',
        label: 'The comment popover idea is loved',
        detail: '',
        section: stage === 'landed' ? 'Landed' : 'Needs you',
        data:
          stage === 'landed'
            ? { id: 'ak000004', project: '/p', kind: 'ask', stage, attention: null, next: null }
            : { id: 'ak000004', project: '/p', kind: 'ask', stage, attention: { action: 'decide' }, next: 'decide' },
      })
      const close = screen.actions.find(action => action.key === 'c')
      const decline = screen.actions.find(action => action.key === 'x')
      const decide = screen.actions.find(action => action.key === 'd')
      assert.isTrue(close?.appliesTo?.(row('landed')) ?? false, 'close acts on a landed ask')
      assert.isFalse(close?.appliesTo?.(row('in-progress')) ?? true, 'close does not act on a decision')
      assert.isTrue(decline?.appliesTo?.(row('in-progress')) ?? false, 'decline acts on an open ask')
      assert.deepStrictEqual(close?.input(row('landed')), {
        root: '/p',
        id: 'ak000004',
        state: 'closed-by-owner',
        words: '',
        by: 'owner',
        apply: true,
      })
      assert.deepStrictEqual(decline?.input(row('in-progress')), { root: '/p', id: 'ak000004', state: 'declined', words: '', by: 'owner', apply: true })
      assert.deepStrictEqual(decide?.input(row('in-progress')), { root: '/p', id: 'ak000004', words: '', by: 'owner', apply: true })
      assert.isTrue(decide?.human ?? false, 'a decision belongs to the person, never to a driver')
    }))
})
