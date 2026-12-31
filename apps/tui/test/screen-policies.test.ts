import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, expect, it } from '@effect/vitest'
import { localConnection } from '@notrecode/sdk'
import { Effect, Fiber, type Scope } from 'effect'
import * as Terminal from 'effect/Terminal'
import { runTui } from '../src/runtime.ts'
import { makeFrames, makeTestTerminal, scratchHome, type Seen } from './harness.ts'
import { frameMatching } from './screen-frames.ts'

/**
 * The Policies screen (VISION 3.24, the TUI half): the deny rules this installation enforces. `/policies` lists them with
 * where each comes from and whether it applies, `c` dry-runs one call and shows the rule that would deny it, and `x`
 * removes a saved rule after a second press. Nothing is mocked: the real policies plugin answers over SQLite, the same
 * operations `notre policies list|check|remove` and the web panel call. Saving a rule stays a command.
 */

/** The frame's shape without the run-specific parts: a thread id or a lease would make a snapshot churn. */
const clean = (text: string) =>
  text
    .replace(/●/gu, ' ')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gu, '<id>')
    .replace(/[0-9a-f]{6,}[0-9a-f-]*…/gu, '<id>…')

const snapshot = (name: string, seen: Seen) =>
  Effect.promise(() => expect(clean(seen.text)).toMatchFileSnapshot(`./__screens__/flow-${name}-${seen.model.width}x${seen.model.height}.txt`))

const settled = (seen: Seen) => seen.model.connection === 'ready'
const inScreen = (seen: Seen) =>
  seen.model.overlay._tag === 'Screen' && seen.model.overlay.id === 'policies' && seen.model.overlay.rows.length >= 1 && settled(seen)
const shows = (seen: Seen, operation: string) => seen.model.overlay._tag === 'OpResult' && seen.model.overlay.operation === operation && settled(seen)
const inForm = (seen: Seen, operation: string) => seen.model.overlay._tag === 'OpForm' && seen.model.overlay.tool.operation === operation && settled(seen)

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

/** One installation rule (read-only through the operations) and one the person saves, so both sources are on screen. */
const installationRule = { name: 'no force push', tool: 'shell.*', match: 'push.*--force', reason: 'rewrites shared history' }
const savedRule = { name: 'no shell runs', tool: 'shell.run', match: '', reason: 'shell runs by hand only' }

const config = {
  plugins: { builtin: { inbox: { enabled: false }, policies: { enabled: true, config: { rules: [installationRule] } } } },
}

describe('the policies screen', () => {
  live(
    'lists the rules in force, checks a call against them and removes a saved one after a second press',
    () =>
      Effect.gen(function* () {
        const home = yield* scratchHome(config)
        const connection = localConnection({ home, project: null })
        yield* Effect.addFinalizer(() => connection.close)
        // The saved rule comes from the operation `notre policies save` calls; the person at the keyboard is who may save.
        yield* connection.invokeEncoded('policies.save', savedRule)

        const term = yield* makeTestTerminal({ columns: 80, rows: 24 })
        const frames = yield* makeFrames
        const tui = yield* runTui({ connection, color: '256', onFrame: frames.onFrame }).pipe(
          Effect.provideService(Terminal.Terminal, term.terminal),
          Effect.forkScoped,
        )

        yield* frameMatching(frames, settled, 'the ready runtime')
        yield* term.type('/policies')
        // The slash row needs the exposed operations, which arrive after the first frame.
        yield* frameMatching(frames, seen => seen.text.includes('/policies') && seen.model.focus === 'composer', 'the slash row')
        yield* term.press('return')
        const shown = yield* frameMatching(frames, seen => inScreen(seen) && seen.model.tools !== null, 'the policies screen')
        assert.include(shown.text, 'Policies · installation · 2', 'the header names the section and the count')
        assert.include(shown.text, '⊘ no force push', 'the installation rule opens the list')
        assert.include(shown.text, 'shell.* · /push.*--force/ · denies · rewrites shared', 'the row says what it covers, that it applies, and why')
        assert.include(shown.text, '⊘ no shell runs', 'the saved rule follows it')
        assert.include(shown.text, 'shell.run · any call · denies · shell runs by hand', 'an empty pattern denies every call of its tool')
        assert.include(shown.text, '[c] Check a call  [x] Remove twice  [esc] close', 'every key the screen answers is in the footer')
        yield* snapshot('policies', shown)

        // `c` opens the dry run's form: the operation id and the arguments object it seeds are the two fields it takes.
        yield* term.type('c')
        const form = yield* frameMatching(frames, seen => inForm(seen, 'policies.check'), 'the check form')
        assert.include(form.text, 'policies.check')
        assert.include(form.text, '{"tool":"","arguments":{}}')
        yield* snapshot('policies-check-form', form)

        // Home then nine rights puts the caret between the empty tool's quotes; Enter runs the read the CLI's dry run runs.
        yield* term.press('home', 'right', 'right', 'right', 'right', 'right', 'right', 'right', 'right', 'right')
        yield* term.type('shell.run')
        yield* term.press('return')
        const checked = yield* frameMatching(frames, seen => shows(seen, 'policies.check'), 'the check result')
        assert.include(checked.text, 'denied by no shell runs: Denied by policy “no shell runs”: shell runs', 'the result names the rule that decides, and why')
        yield* snapshot('policies-check', checked)

        // A form's answer belongs to no screen, so Esc closes to the composer and `/policies` lists the rules again.
        yield* term.press('escape')
        yield* frameMatching(frames, seen => seen.model.overlay._tag === 'None' && settled(seen), 'the composer')
        yield* term.type('/policies')
        yield* frameMatching(frames, seen => seen.text.includes('/policies') && seen.model.focus === 'composer', 'the slash row again')
        yield* term.press('return')
        yield* frameMatching(frames, inScreen, 'the list after the check')

        // On the saved rule, the first press only arms the removal: nothing is deleted until the second one.
        yield* term.press('down')
        yield* term.type('x')
        const armed = yield* frameMatching(
          frames,
          seen => inScreen(seen) && seen.model.overlay._tag === 'Screen' && seen.model.overlay.confirming?.action === 'x',
          'the armed remove',
        )
        assert.include(armed.text, 'press x again to run it · any other key cancels')
        // SAFETY: `policies.list` answers `{ rules: ListedRule[] }`; this test counts them and reads their names.
        const before = (yield* connection.invokeEncoded('policies.list', {})) as { readonly rules: ReadonlyArray<{ readonly name: string }> }
        assert.deepStrictEqual(before.rules.map(rule => rule.name).toSorted(), ['no force push', 'no shell runs'], 'the first press removed nothing')
        yield* snapshot('policies-remove-armed', armed)

        yield* term.type('x')
        const removed = yield* frameMatching(frames, seen => shows(seen, 'policies.remove'), 'the remove result')
        assert.include(removed.text, 'removed', 'the result says the rule is gone')
        yield* snapshot('policies-removed', removed)

        // Esc reloads the list, which the removal shortened; the installation rule is the one left.
        yield* term.press('escape')
        const shorter = yield* frameMatching(
          frames,
          seen => inScreen(seen) && seen.model.overlay._tag === 'Screen' && seen.model.overlay.rows.length === 1,
          'the list without the removed rule',
        )
        assert.notInclude(shorter.text, 'no shell runs', 'the removed rule left the screen')
        // SAFETY: the same `policies.list` output: the saved rule is gone from the store, not just the frame.
        const after = (yield* connection.invokeEncoded('policies.list', {})) as { readonly rules: ReadonlyArray<{ readonly name: string }> }
        assert.deepStrictEqual(
          after.rules.map(rule => rule.name),
          ['no force push'],
          'the installation rule is untouched',
        )

        // The same rows at a wider terminal: both sizes are the recorded evidence.
        yield* term.resize(120, 40)
        const wide = yield* frameMatching(frames, seen => inScreen(seen) && seen.model.width === 120, 'the wide frame')
        yield* snapshot('policies-wide', wide)

        // `x` on what is left, an installation rule: the first press refuses, without asking to confirm, and says where
        // that rule is changed.
        yield* term.type('x')
        const refused = yield* frameMatching(
          frames,
          seen => inScreen(seen) && seen.model.overlay._tag === 'Screen' && seen.model.overlay.error !== '',
          'the refusal',
        )
        assert.isNull(refused.model.overlay._tag === 'Screen' ? refused.model.overlay.confirming : null, 'a refused removal never arms')
        assert.include(refused.text, 'settings own that deny policy', 'the error names who owns the rule')
        yield* snapshot('policies-refused', refused)

        yield* term.press('escape', 'ctrl+q')
        yield* Fiber.join(tui)
      }),
    60_000,
  )
})
