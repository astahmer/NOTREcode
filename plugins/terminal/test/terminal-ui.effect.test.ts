import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { describe, it } from '@effect/vitest'
import { IslandEvents } from '@notrecode/web-plugin'
import { Effect } from 'effect'
import { AttachTerminal, OpenTerminal, RestartSupervisor, TerminalMessage, TerminalNoDeps } from '../src/ui/terminal.ts'

/**
 * A terminal panel owns one shell (owner r33 item 14): the first open pins that shell's key and thread in the panel's
 * params, so a reload reaches the same shell whatever thread is focused then; a panel whose params already pin it keeps
 * them as they are. Closing the panel ends the shell: `terminal-panel.system.test.ts` proves it on the real app.
 */
describe('the terminal panel', () => {
  it.effect('gives a setup terminal an accessible Back control', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TerminalNoDeps, {})
      s.resolve(OpenTerminal, TerminalMessage.Opened({ name: 'terminal:here:setup', thread: '', pin: null, command: true }))
        .expectMount(AttachTerminal({ name: 'terminal:here:setup', run: 0 }))
        .expect(Locator.attr('aria-label', 'Back'))
        .toExist()
    }),
  )

  it.effect('pins its new shell in the panel params on the first open', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TerminalNoDeps, {})
      s.resolve(OpenTerminal, TerminalMessage.Opened({ name: 'terminal:t1:p3-mfx2', thread: 't1', pin: { key: 'p3-mfx2', thread: 't1' } }))
        .emitted(IslandEvents.ParamsChanged({ params: { key: 'p3-mfx2', thread: 't1' } }))
        .expectMount(AttachTerminal({ name: 'terminal:t1:p3-mfx2', run: 0 }))
        .expect(Locator.attr('data-terminal', 'terminal:t1:p3-mfx2'))
        .toExist()
    }),
  )

  it.effect('reopens a pinned shell without touching the params again', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TerminalNoDeps, {})
      s.resolve(OpenTerminal, TerminalMessage.Opened({ name: 'terminal:t1:p3-mfx2', thread: 't1', pin: null }))
        .expectMount(AttachTerminal({ name: 'terminal:t1:p3-mfx2', run: 0 }))
        .expect(Locator.attr('data-terminal', 'terminal:t1:p3-mfx2'))
        .toExist()
    }),
  )

  // An older build's supervisor runs the owner's shells and starts no new one on its old code: the panel offers the one
  // press that replaces it (the process rows' Restart supervisor), then opens its shell on the current one.
  it.effect("offers Restart supervisor when an older build's supervisor refuses a new shell, then opens it again", () =>
    Effect.gen(function* () {
      const restart = Locator.attr('data-terminal-action', 'restart-supervisor')
      const s = yield* HtmlScene.make(TerminalNoDeps, {})
      s.resolve(OpenTerminal, TerminalMessage.Failed({ message: 'a supervisor from an older notrecode build runs 8 processes', outdated: true }))
        .expect(Locator.attr('data-terminal-error'))
        .toHaveText('A supervisor from an older notrecode build runs 8 processes')
        .click(restart)
        .expect(restart)
        .toHaveText('Restarting supervisor…')
        .resolve(RestartSupervisor, TerminalMessage.Restarted())
        .resolve(OpenTerminal, TerminalMessage.Opened({ name: 'terminal:t1:p3-mfx2', thread: 't1', pin: null }))
        .expectMount(AttachTerminal({ name: 'terminal:t1:p3-mfx2', run: 0 }))
        .expect(restart)
        .toBeAbsent()
    }),
  )

  // Lead review of round 33: a terminal in the hidden bottom panel whose shell exits non-zero flashes the panel's status
  // item; the panel tells the layout with `IslandEvents.Alerted`. A clean exit (0) or a stop says nothing.
  it.effect('tells the layout when its shell exits non-zero, not when it exits cleanly', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TerminalNoDeps, {})
      s.resolve(OpenTerminal, TerminalMessage.Opened({ name: 'terminal:t1:p3-mfx2', thread: 't1', pin: null }))
        .expectMount(AttachTerminal({ name: 'terminal:t1:p3-mfx2', run: 0 }))
        .mounted(AttachTerminal, TerminalMessage.Ended({ status: 'exited', exitCode: 2 }))
        .emitted(IslandEvents.Alerted({ message: 'The shell in this terminal exited with code 2.' }))
        .expect(Locator.attr('data-terminal-ended', 'exited'))
        .toExist()
      const clean = yield* HtmlScene.make(TerminalNoDeps, {})
      clean
        .resolve(OpenTerminal, TerminalMessage.Opened({ name: 'terminal:t1:p4', thread: 't1', pin: null }))
        .expectMount(AttachTerminal({ name: 'terminal:t1:p4', run: 0 }))
        .mounted(AttachTerminal, TerminalMessage.Ended({ status: 'exited', exitCode: 0 }))
        // An unacknowledged emitted event fails the scene's end check: none was emitted.
        .expect(Locator.attr('data-terminal-ended', 'exited'))
        .toExist()
    }),
  )

  // Lead review of round 33: closing a terminal whose shell runs something asks first (VS Code, iTerm); a shell at its
  // prompt closes silently. The panel tells the layout what closing would cost, and that it costs nothing again.
  it.effect('tells the layout to ask before closing while its shell runs something', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TerminalNoDeps, {})
      s.resolve(OpenTerminal, TerminalMessage.Opened({ name: 'terminal:t1:p3-mfx2', thread: 't1', pin: null }))
        .expectMount(AttachTerminal({ name: 'terminal:t1:p3-mfx2', run: 0 }))
        .mounted(AttachTerminal, TerminalMessage.Running({ commands: ['npm', 'node'] }))
        .emitted(IslandEvents.ClosePrompt({ question: 'npm and node are still running in this terminal. Close it and end them?' }))
        .mounted(AttachTerminal, TerminalMessage.Running({ commands: [] }))
        .emitted(IslandEvents.ClosePrompt({ question: null }))
    }),
  )

  // r34 sweep: a refusal drew one raw lowercase sentence with backticks; it is the panel error with its recovery now.
  it.effect('shows a refusal as the panel error, its recovery on its own line and no raw backticks', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TerminalNoDeps, {})
      s.resolve(
        OpenTerminal,
        TerminalMessage.Failed({
          message: 'only the owner of this installation can use its terminals — Open the page as the owner (`notre serve` prints the owner’s link).',
          outdated: false,
        }),
      )
        .expect(Locator.text('Only the owner of this installation can use its terminals'))
        .toExist()
        .expect(Locator.text('Open the page as the owner (notre serve prints the owner’s link).'))
        .toExist()
        // A refused terminal is settled: nothing still says it is opening.
        .expect(Locator.attr('aria-busy', 'true'))
        .toBeAbsent()
    }),
  )

  it.effect('the floating toolbar runs the panel’s layout commands', () =>
    Effect.gen(function* () {
      const split = yield* HtmlScene.make(TerminalNoDeps, {})
      split
        .resolve(OpenTerminal, TerminalMessage.Opened({ name: 'terminal:t1:p6', thread: 't1', pin: null, instance: 'p6' }))
        .expectMount(AttachTerminal({ name: 'terminal:t1:p6', run: 0 }))
        .expect(Locator.attr('data-terminal-toolbar'))
        .toExist()
        .click(Locator.attr('data-terminal-action', 'splitRight'))
        .emitted(IslandEvents.RunCommand({ command: 'tab.layout', input: { panel: 'p6', action: 'splitRight' } }))
      const hide = yield* HtmlScene.make(TerminalNoDeps, {})
      hide
        .resolve(OpenTerminal, TerminalMessage.Opened({ name: 'terminal:t1:p6', thread: 't1', pin: null }))
        .expectMount(AttachTerminal({ name: 'terminal:t1:p6', run: 0 }))
        .click(Locator.attr('data-terminal-action', 'hide'))
        .emitted(IslandEvents.RunCommand({ command: 'layout.command', input: { command: 'toggleBottom' } }))
    }),
  )

  it.effect('says the shell is starting before it has a name', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TerminalNoDeps, {})
      s.expect(Locator.attr('data-terminal-waiting')).toHaveText('Starting the shell…')
      s.resolve(OpenTerminal, TerminalMessage.Opened({ name: 'terminal:t1:p3-mfx2', thread: 't1', pin: null }))
        .expectMount(AttachTerminal({ name: 'terminal:t1:p3-mfx2', run: 0 }))
        .expect(Locator.attr('data-terminal-waiting'))
        .toBeAbsent()
    }),
  )

  it.effect('says when Run in terminal waits for the shell prompt or for it to come back, and hides it once over or ended', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(TerminalNoDeps, {})
      s.resolve(OpenTerminal, TerminalMessage.Opened({ name: 'terminal:t1:p3-mfx2', thread: 't1', pin: null })).expectMount(
        AttachTerminal({ name: 'terminal:t1:p3-mfx2', run: 0 }),
      )
      s.mounted(AttachTerminal, TerminalMessage.Waiting({ until: 'prompt' }))
      s.expect(Locator.attr('data-terminal-waiting')).toHaveText('Waiting for the shell prompt. The command runs as soon as it shows.')
      s.mounted(AttachTerminal, TerminalMessage.Waiting({ until: 'interrupt' }))
      s.expect(Locator.attr('data-terminal-waiting')).toHaveText('Waiting for the prompt to come back. The command runs as soon as it does.')
      s.mounted(AttachTerminal, TerminalMessage.Waiting({ until: null }))
      s.expect(Locator.attr('data-terminal-waiting')).toBeAbsent()
      s.mounted(AttachTerminal, TerminalMessage.Waiting({ until: 'prompt' }))
      s.expect(Locator.attr('data-terminal-waiting')).toHaveText('Waiting for the shell prompt. The command runs as soon as it shows.')
      s.mounted(AttachTerminal, TerminalMessage.Ended({ status: 'exited', exitCode: 0 }))
      s.expect(Locator.attr('data-terminal-waiting')).toBeAbsent()
    }),
  )
})
