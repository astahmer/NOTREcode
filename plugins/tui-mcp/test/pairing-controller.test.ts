import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { tuiCallOp, tuiPairOp, tuiToolsOp } from '@notrecode/tui-mcp/contracts'
import { Effect, FileSystem, Path } from 'effect'
import * as Terminal from 'effect/Terminal'
import { localConnection } from '@notrecode/sdk'
import { runTui, makeFrames, makeTestTerminal, scratchHome } from '@notrecode/cli-plugin/testing/tui'

/**
 * The terminal pairs itself: a running `notre tui` opens a lease on its own connection, shows its id in the status line,
 * replaces it after a plugin generation, and revokes it with one key. Every claim is asked of the kernel too — a lease
 * the terminal replaced or revoked is gone for good.
 */

/** A plugin file a person drops into the installation's directory: nothing but the public API, so it loads as a generation. */
const droppedPlugin = `import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Effect, Schema } from 'effect'

const ping = defineOperation({ id: 'demo.ping', kind: 'query', description: 'Pings.', input: Schema.Struct({}), output: Schema.String })

export default definePlugin({
  id: 'demo-dropped',
  version: '1.0.0',
  operations: [ping],
  setup: Effect.succeed([]),
})
`

describe('the terminal pairing', () => {
  it.layer(NodeServices.layer)(it => {
    it.effect(
      'shows its lease in the status line, replaces it after a plugin generation, and revokes it from the palette',
      () =>
        Effect.gen(function* () {
          const home = yield* scratchHome({})
          const connection = localConnection({ home, project: null, pluginLoad: 'watch', capabilities: [] })
          yield* Effect.addFinalizer(() => connection.close)

          const term = yield* makeTestTerminal({ columns: 100, rows: 30 })
          const frames = yield* makeFrames
          yield* runTui({ connection, color: 'none', onFrame: frames.onFrame }).pipe(Effect.provideService(Terminal.Terminal, term.terminal), Effect.forkScoped)

          // The first start loads the whole runtime: a frame's window opens once it connected.
          yield* frames.booted
          const paired = yield* frames.until(seen => seen.model.connection === 'ready' && seen.model.pairing !== null)
          const lease = paired.model.pairing
          if (lease === null) return yield* Effect.die('the terminal paired a lease it did not show')
          assert.match(lease.id, /^[a-f0-9-]{36}$/u, 'a random id, never a pid, a tty or a port')
          // The frame masks the random part so a capture stays reproducible; the model holds the id a caller has to name.
          assert.include(paired.text, 'pair <lease>', 'the status line shows the lease the caller names')
          // The expiry itself is the kernel's clock (`plugins/tui-mcp/test/pairing.test.ts`); here it must at least be
          // a real end, so the status line is never a lease without one.
          assert.isAbove(lease.expiresAt, 0)

          // A new plugin generation ends every lease, and the terminal pairs again under the new one.
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const plugins = path.join(home, 'plugins')
          yield* fs.makeDirectory(plugins, { recursive: true })
          yield* fs.writeFileString(path.join(plugins, 'demo.plugin.ts'), droppedPlugin)
          // The plugin host loads a real module: give the generation its own window, well past a frame's eight seconds.
          const again = yield* frames.until(seen => seen.model.pairing !== null && seen.model.pairing.id !== lease.id, { timeoutMs: 25_000 })
          const second = again.model.pairing
          if (second === null) return yield* Effect.die('no lease after the generation')
          assert.notStrictEqual(second.id, lease.id, 'a generation is a new lease, never the old one resumed')
          assert.include(again.text, 'pair <lease>', 'the chip shows the new lease alone')
          const stale = yield* Effect.flip(connection.invoke(tuiPairOp, { _tag: 'Close', pairing: lease.id }))
          assert.include(stale.message, 'missing, revoked, expired')

          // Revoking is the person's: the palette row, and nothing a paired agent can run, ends the lease.
          yield* term.press('ctrl+p')
          const listed = yield* frames.until(seen => seen.text.includes('Revoke the terminal pairing'))
          assert.strictEqual(listed.model.pairing?.id, second.id)
          yield* term.type('revoke')
          yield* term.press('return')
          const revoked = yield* frames.until(seen => seen.model.pairing === null && seen.model.notice === 'pairing revoked')
          assert.notInclude(revoked.text, 'pair <lease>', 'the chip leaves with the lease')
          const gone = yield* Effect.flip(connection.invoke(tuiPairOp, { _tag: 'Close', pairing: second.id }))
          assert.include(gone.message, 'missing, revoked, expired')
        }).pipe(Effect.scoped),
      // The plugin host watches a directory and loads a real module, and the runtime boots once: the wait is on the
      // generation and the frame, never on a sleep.
      30_000,
    )
  })
})

describe('an agent driving the paired terminal', () => {
  it.layer(NodeServices.layer)(it => {
    it.effect(
      'lists the terminal’s actions, reads the frame, opens a screen for real, and refuses what a person decides',
      () =>
        Effect.gen(function* () {
          const home = yield* scratchHome({})
          const connection = localConnection({ home, project: null, pluginLoad: 'off', capabilities: [] })
          yield* Effect.addFinalizer(() => connection.close)

          const term = yield* makeTestTerminal({ columns: 100, rows: 30 })
          const frames = yield* makeFrames
          yield* runTui({ connection, color: 'none', onFrame: frames.onFrame }).pipe(Effect.provideService(Terminal.Terminal, term.terminal), Effect.forkScoped)

          // The first start loads the whole runtime: a frame's window opens once it connected.
          yield* frames.booted
          const paired = yield* frames.until(seen => seen.model.connection === 'ready' && seen.model.pairing !== null)
          const lease = paired.model.pairing
          if (lease === null) return yield* Effect.die('the terminal paired no lease')

          const listed = yield* connection.invoke(tuiToolsOp, { pairing: lease.id })
          assert.deepStrictEqual(
            listed.tools.map(tool => tool.name),
            [
              'tui.screen.open',
              'tui.screen.close',
              'tui.screen.filter',
              'tui.thread.select',
              'tui.thread.rename',
              'tui.thread.archive',
              'tui.thread.restore',
              'tui.sidebar.archived',
              'tui.frame.read',
              'tui.composer.type',
              'tui.composer.edit',
              'tui.composer.vim',
              'tui.transcript.raw',
              'tui.interface.set',
              'tui.composer.history.previous',
              'tui.composer.history.next',
              'tui.composer.history.search',
              'tui.palette.run',
              'tui.panes.set',
            ],
          )
          assert.isTrue(listed.tools.every(tool => typeof tool.inputSchema === 'object'))

          // The frame is what the person sees, id and all: reading it is the read-only action.
          const read = yield* connection.invoke(tuiCallOp, { pairing: lease.id, action: 'tui.frame.read', input: {} })
          assert.include(read.text, 'local', 'the status line names the connection')
          assert.include(read.text, lease.id.slice(0, 8), 'and the lease a caller has to name')

          // A real change: the screen opens in the running terminal. The shell draws no screen of its own: Plugins is the
          // plugin-manager's, so the call answers with the overlay up and loading, and the module's title lands after it.
          const opened = yield* connection.invoke(tuiCallOp, { pairing: lease.id, action: 'tui.screen.open', input: { screen: 'plugins' } })
          assert.strictEqual(opened.action, 'tui.screen.open')
          const drawn = yield* frames.until(
            seen => seen.model.overlay._tag === 'Screen' && seen.model.overlay.id === 'plugins' && seen.text.includes('Plugins'),
          )
          assert.strictEqual(drawn.model.overlay._tag, 'Screen')

          // The composer takes text only while no screen covers it: the controller refuses `tui.composer.type` over one.
          const covered = yield* Effect.flip(
            connection.invoke(tuiCallOp, { pairing: lease.id, action: 'tui.composer.type', input: { text: 'summarize the diff' } }),
          )
          assert.match(covered.message, /^precondition: /u, 'a screen over the composer refuses typing')
          const coveredFrame = yield* frames.until(seen => seen.model.overlay._tag === 'Screen')
          assert.strictEqual(coveredFrame.model.composer.text, '', 'and nothing reached the composer')

          // The agent that opened the screen closes it with a command: `tui.screen.close` is the Escape key's own Message,
          // so the terminal never traps a caller behind a screen it drew (golden rule 12).
          const closed = yield* connection.invoke(tuiCallOp, { pairing: lease.id, action: 'tui.screen.close', input: {} })
          assert.notInclude(closed.text, 'Plugins', 'the frame the call answers is the thread the screen covered')
          yield* frames.until(seen => seen.model.overlay._tag === 'None')

          const composed = yield* connection.invoke(tuiCallOp, { pairing: lease.id, action: 'tui.composer.type', input: { text: 'summarize the diff' } })
          assert.include(composed.text, 'summarize the diff')
          const typed = yield* frames.until(seen => seen.model.composer.text === 'summarize the diff')
          assert.isNull(typed.model.run, 'typing never sends')

          // A person decides: the channel refuses the row, and the terminal's own registry refuses it too.
          const decided = yield* Effect.flip(connection.invoke(tuiCallOp, { pairing: lease.id, action: 'tui.palette.run', input: { action: 'approve' } }))
          assert.include(decided.message, 'approve decides')
          const unknown = yield* Effect.flip(connection.invoke(tuiCallOp, { pairing: lease.id, action: 'tui.screen.open', input: { screen: 'nope' } }))
          assert.include(unknown.message, 'unknown screen nope')
        }).pipe(Effect.scoped),
      30_000,
    )
  })
})
