// @vitest-environment happy-dom
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator, Story } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { ApprovalModeMessage, ApprovalModeNoDeps, AskConfirm, LoadMode, SetMode } from '../src/ui/approval-mode.ts'

/**
 * The Approval mode panel (`plans/channel-parity.md`, rank 2): one thread's tool policy from `approvals.getMode`, and
 * `approvals.setMode` behind an explicit Apply. Nothing here is an agent action — the panel is the person's own control,
 * so a choice writes nothing, `full-access` needs a second confirmation, and a refused write stays visible as it was
 * rather than showing the change it asked for.
 */

const thread = 't1'

/** What `approvals.getMode` answers for the panel's thread, decoded into the island's own message. */
const loaded = (mode: 'ask' | 'auto-edit' | 'full-access' | 'full-auto', source: 'thread' | 'project' | 'default') =>
  ApprovalModeMessage.Loaded({ threadId: thread, mode, source })

const noThread = ApprovalModeMessage.Loaded({ threadId: '', mode: null, source: null })

const button = (name: string | RegExp) => HtmlLocator.role('button', { name })

/** The segmented choice the panel draws for one mode: a pressed button, not a radio, so a click is the only event. */
const choice = (mode: string) => Locator.attr('data-approval-mode-choice', mode)

const apply = () => button('Apply')

const reset = () => button('Reset to the inherited mode')

describe('Approval mode on Effect UI', () => {
  it.effect('scene: with no thread open it says to open one and offers no control for a mode', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ApprovalModeNoDeps, {})
      // The one call the panel makes at mount answers at once, with no thread: the kernel is asked nothing about a thread.
      s.expectExact(LoadMode)
        .resolve(LoadMode, noThread)
        .expect(Locator.text('Open a thread first'))
        .toExist()
        .expect(apply())
        .toBeAbsent()
        .expect(reset())
        .toBeAbsent()
        .expect(choice('ask'))
        .toBeAbsent()
    }),
  )

  it.effect('scene: a read shows the mode in effect and where it came from, and choosing alone writes nothing', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ApprovalModeNoDeps, {})
      s.resolve(LoadMode, loaded('ask', 'default'))
        .expect(Locator.attr('data-approval-mode-effective', 'ask'))
        .toHaveText('Now: ask — the installation default.')
        // The choice is the panel's own state: Apply is the only thing that writes, and it names this thread.
        .click(choice('auto-edit'))
        .expect(Locator.attr('data-approval-mode-effective', 'ask'))
        .toHaveText('Now: ask — the installation default.')
        .click(apply())
        .expectExact(SetMode.make({ level: 'thread', id: thread, mode: 'auto-edit' }))
        .resolve(SetMode, ApprovalModeMessage.Applied({ level: 'thread', id: thread, mode: 'auto-edit' }))
        // After a write the panel reads the same thread again: the mode it shows is the one the server answers, not its own.
        .expectExact(LoadMode)
        .resolve(LoadMode, loaded('auto-edit', 'thread'))
        .expect(Locator.attr('data-approval-mode-effective', 'auto-edit'))
        .toHaveText('Now: auto-edit — set for this thread.')
        .expect(Locator.text(`Saved the approval mode of thread ${thread}.`))
        .toExist()
    }),
  )

  it.effect('scene: Reset clears this thread’s own setting, and the inherited mode comes back', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ApprovalModeNoDeps, {})
      s.resolve(LoadMode, loaded('auto-edit', 'thread'))
        .click(reset())
        .expectExact(SetMode.make({ level: 'thread', id: thread, mode: null }))
        .resolve(SetMode, ApprovalModeMessage.Applied({ level: 'thread', id: thread, mode: null }))
        .expectExact(LoadMode)
        .resolve(LoadMode, loaded('ask', 'default'))
        .expect(Locator.attr('data-approval-mode-effective', 'ask'))
        .toHaveText('Now: ask — the installation default.')
    }),
  )

  it.effect('scene: full access asks for a second, explicit confirmation before it writes', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ApprovalModeNoDeps, {})
      s.resolve(LoadMode, loaded('ask', 'default'))
        .click(choice('full-access'))
        .click(apply())
        // The first click only asks: the confirmation is the second human step, and no write left the panel yet.
        .expectExact(
          AskConfirm.make({
            title: 'Turn on full access for this thread?',
            body: 'Full access asks nothing: file changes, commands, processes, code mode and MCP callers’ writes run without a question.',
            confirmLabel: 'Turn on full access',
            danger: true,
          }),
        )
        .resolve(AskConfirm, ApprovalModeMessage.Cancelled())
        .expectNone()
        .click(apply())
        .resolve(AskConfirm, ApprovalModeMessage.Confirmed())
        .expectExact(SetMode.make({ level: 'thread', id: thread, mode: 'full-access' }))
        .resolve(SetMode, ApprovalModeMessage.Applied({ level: 'thread', id: thread, mode: 'full-access' }))
        .expectExact(LoadMode)
        .resolve(LoadMode, loaded('full-access', 'thread'))
        .expect(Locator.attr('data-approval-mode-source', 'thread'))
        .toExist()
    }),
  )

  it.effect('scene: a refused write stays an alert with what to do next, and the mode the panel shows does not move', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ApprovalModeNoDeps, {})
      s.resolve(LoadMode, loaded('ask', 'default'))
        .click(choice('auto-edit'))
        .click(apply())
        .resolve(
          SetMode,
          ApprovalModeMessage.Failed({
            message: 'OperationDenied: only a person may change the approval mode. Ask the person to do it themselves.',
          }),
        )
        .expect(HtmlLocator.role('alert'))
        .toHaveText('OperationDenied: only a person may change the approval mode. Ask the person to do it themselves.')
        .expect(Locator.attr('data-approval-mode-effective', 'ask'))
        .toHaveText('Now: ask — the installation default.')
        .expect(Locator.text('Saved the approval mode'))
        .toBeAbsent()
    }),
  )

  it.effect('scene: the panel states its scope, so no reader takes it for a promise a subscription CLI cannot keep', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ApprovalModeNoDeps, {})
      s.resolve(LoadMode, loaded('ask', 'default'))
        // Claude Code and Codex ask on the approval card too; a CLI that cannot ask refuses the write, and the note names
        // the native agent as the route instead of widening anything.
        .expect(Locator.attr('data-approval-mode-scope', ''))
        .toHaveText(
          'This mode covers the native agent, Claude Code and Codex: what must be asked waits on the run’s approval card. Other subscription CLIs (Copilot, Vibe, pi…) cannot ask, so they refuse the write; ask the native agent to run it instead. In a turn already running, a CLI’s own tools keep the mode it started with; a change reaches them from the next turn.',
        )
    }),
  )

  it.effect('story: a write in flight is busy until its own read comes back, and the older name reads as the mode it means', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(ApprovalModeNoDeps, {})
      s.resolve(LoadMode, loaded('full-auto', 'thread'))
      // `full-auto` is `approvals.getMode`’s older answer for full access: the controls show the mode it means.
      assert.strictEqual(s.model.choice, 'full-access')
      s.send(ApprovalModeMessage.ClickedMode({ mode: 'ask' }))
      s.send(ApprovalModeMessage.ClickedApply())
      // Busy from the click until the re-read answers: the write and its read are one settled step, so no second one runs.
      assert.isTrue(s.model.busy, 'the panel is saving')
      s.resolve(SetMode, ApprovalModeMessage.Applied({ level: 'thread', id: thread, mode: 'ask' })).resolve(LoadMode, loaded('ask', 'thread'))
      assert.isFalse(s.model.busy)
      assert.strictEqual(s.model.mode, 'ask')
      assert.strictEqual(s.model.choice, 'ask')
    }),
  )
})
