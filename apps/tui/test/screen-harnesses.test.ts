import * as NodeServices from '@effect/platform-node/NodeServices'
import { aiAccountsPlugin } from '@notrecode/ai-accounts'
import { assert, describe, expect, it } from '@effect/vitest'
import { localConnection } from '@notrecode/sdk'
import { Effect, Fiber, FileSystem, Path, Schema, type Scope } from 'effect'
import * as Terminal from 'effect/Terminal'
import { runTui } from '../src/runtime.ts'
import { makeFrames, makeTestTerminal, scratchHome, type Seen } from './harness.ts'
import { frameMatching } from './screen-frames.ts'

/**
 * The Harnesses screen (VISION 3.24, the TUI half of the fleet update): `/harnesses` lists every harness CLI on this
 * machine with its version and the installer that owns it, then every enrolled machine with its own CLIs and whether its
 * owner granted this installation. Enter shows one CLI's plan; `u` runs the fleet update, and only after a second press:
 * the confirmation is the person's, exactly as the web panel's "Update all machines" is. Nothing is mocked: the real
 * ai-accounts plugin reads versions off a scratch PATH of fake CLIs and holds the real enrollment, so no installer exists
 * here and none can run — the fleet's one outcome is the machine that is enrolled without an address.
 */

const snapshot = (name: string, seen: Seen) =>
  Effect.promise(() => expect(seen.text).toMatchFileSnapshot(`./__screens__/flow-harnesses-${name}-${seen.model.width}x${seen.model.height}.txt`))

const screenOf = (seen: Seen) => (seen.model.overlay._tag === 'Screen' && seen.model.overlay.id === 'harnesses' ? seen.model.overlay : undefined)
const settled = (seen: Seen) => seen.model.connection === 'ready'
const inScreen = (seen: Seen) => (screenOf(seen)?.rows.length ?? 0) > 0 && settled(seen)
const armed = (seen: Seen, key: string) => screenOf(seen)?.confirming?.action === key && settled(seen)
const shows = (seen: Seen, operation: string, text: string) =>
  seen.model.overlay._tag === 'OpResult' && seen.model.overlay.operation === operation && seen.text.includes(text) && settled(seen)

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>, timeout: number) =>
  it.live(name, () => test().pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie), timeout)

/** A receipt as `harness.receipts` answers it: the durable record of one machine's dispatch. */
const Receipt = Schema.Struct({ peerId: Schema.String, state: Schema.String })
const Receipts = Schema.Array(Receipt)

const config = { plugins: { builtin: { inbox: { enabled: false } } } }

/**
 * The CLIs this machine has: two shell scripts on a scratch PATH, each printing its own version banner. No `npm` is on
 * that PATH, so no installer can run from here even by accident — the trap this screen must never fall into is updating a
 * real CLI, and this machine has none to update.
 */
const fakeClis = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const bin = yield* fs.makeTempDirectoryScoped({ prefix: 'notre-tui-harnesses-bin-' })
  const write = (name: string, banner: string) =>
    fs.writeFileString(path.join(bin, name), `#!/bin/sh\nprintf '%s\\n' '${banner}'\n`).pipe(Effect.andThen(fs.chmod(path.join(bin, name), 0o755)))
  yield* write('claude', '2.1.314 (Claude Code)')
  yield* write('codex', 'codex-cli 0.159.2')

  return {
    bin,
    /** What the CLI still prints: an update that touched it would have changed this. */
    banner: (name: string) => fs.readFileString(path.join(bin, name)),
  }
})

describe('the harnesses screen', () => {
  live(
    'lists this machine’s CLIs and every enrolled machine, shows one CLI’s plan on Enter, and runs the fleet update only on a second u',
    () =>
      Effect.gen(function* () {
        const clis = yield* fakeClis
        const home = yield* scratchHome(config)
        const connection = localConnection({
          home,
          project: null,
          capabilities: ['models', 'agent-loop'],
          scripted: [{ text: ['Ready.'] }],
          // The machine's own PATH: two fake CLIs and the system's shell, nothing that could install one.
          env: { PATH: `${clis.bin}:/usr/bin:/bin` },
          // The plugin owns the harness inventory and the consent store; the runtime does not load it, so the test boots
          // it as a person who installed it would.
          plugins: [aiAccountsPlugin()],
        })
        yield* Effect.addFinalizer(() => connection.close)
        // One machine this installation may coordinate, enrolled without an address: nothing is ever sent to it, so its
        // own installer reports itself unreachable, which is the honest answer and the one that records a receipt.
        yield* connection.invokeEncoded('harness.peerEnroll', {
          peerId: 'peer-ubuntu',
          kind: 'worker',
          principal: 'installation:coordinator',
          machineId: 'machine-ubuntu',
          note: 'the BuildBox box',
          confirm: true,
        })

        const term = yield* makeTestTerminal({ columns: 80, rows: 24 })
        const frames = yield* makeFrames
        const tui = yield* runTui({ connection, color: '256', onFrame: frames.onFrame }).pipe(
          Effect.provideService(Terminal.Terminal, term.terminal),
          Effect.forkScoped,
        )
        yield* frameMatching(frames, seen => settled(seen) && seen.model.selected === null, 'the ready runtime')

        yield* term.type('/harnesses')
        yield* frameMatching(frames, seen => seen.text.includes('/harnesses') && seen.model.focus === 'composer', 'the slash row')
        yield* term.press('return')
        const opened = yield* frameMatching(frames, inScreen, 'the harness rows')
        assert.include(opened.text, 'Agent CLIs · this machine ·', 'the title names the machine group Tab is in')
        assert.include(opened.text, 'Claude Code 2.1.314', 'the row names the CLI and the version it reports')
        assert.include(opened.text, 'Codex 0.159.2', 'the second CLI on this PATH is a row too')
        assert.include(opened.text, 'not installed', 'a CLI this machine does not have is a row, not an omission')
        assert.include(opened.text, 'nothing notrecode runs', 'a CLI no registry target is known for says so')
        yield* term.press('tab')
        const machines = yield* frameMatching(frames, seen => (screenOf(seen)?.section ?? 0) > 0, 'the machine rows')
        assert.include(machines.text, 'peer-ubuntu', 'the enrolled machine is a row')
        assert.include(machines.text, 'unreachable', 'a machine enrolled without an address says so')
        yield* snapshot('machines', machines)

        // Back to this machine's rows, and Enter on the first: that CLI's own plan, the argv an update would run.
        yield* term.press('shift+tab')
        yield* frameMatching(frames, seen => (screenOf(seen)?.section ?? 0) === 0, 'this machine’s rows again')
        yield* term.press('return')
        const plan = yield* frameMatching(frames, seen => shows(seen, 'harness.updatePlan', 'Claude Code'), 'the CLI plan')
        assert.include(plan.text, 'manual install', 'the plan names the installer that owns the CLI')
        assert.include(plan.text, 'undo:', 'the plan says how to undo what it would do')
        yield* snapshot('cli', plan)

        // `u` asks first: the first press arms, and nothing is dispatched — no receipt, no report.
        yield* term.press('escape')
        yield* frameMatching(frames, inScreen, 'the screen after esc')
        yield* term.type('u')
        const asking = yield* frameMatching(frames, seen => armed(seen, 'u'), 'the armed fleet update')
        assert.include(asking.text, 'press u again to run it')
        assert.deepStrictEqual(Schema.decodeUnknownSync(Receipts)(yield* connection.invokeEncoded('harness.receipts', {})), [], 'nothing ran')
        yield* snapshot('armed', asking)

        // The second `u` is the person's approval: one plan, one dispatch, one durable receipt.
        yield* term.type('u')
        const reported = yield* frameMatching(frames, seen => shows(seen, 'harness.fleetUpdate', 'peer-ubuntu'), 'the fleet report')
        assert.include(reported.text, 'unreachable', 'the machine’s own outcome is what the report shows')
        yield* snapshot('report', reported)
        const receipts = Schema.decodeUnknownSync(Receipts)(yield* connection.invokeEncoded('harness.receipts', {}))
        assert.deepStrictEqual(
          receipts.map(receipt => ({ peerId: receipt.peerId, state: receipt.state })),
          [{ peerId: 'peer-ubuntu', state: 'unreachable' }],
          'one machine, one receipt',
        )
        // Nothing was installed anywhere: the CLI this screen listed still reports the version it reported.
        assert.include(yield* clis.banner('claude'), '2.1.314', 'no installer ran')

        yield* term.press('escape', 'escape', 'ctrl+q')
        yield* Fiber.join(tui)
      }),
    // Boots the plugin with SQLite, probes seven CLIs on a scratch PATH and dispatches one fleet plan: a few seconds here.
    60_000,
  )
})
