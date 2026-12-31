// @vitest-environment happy-dom
import { Subscription } from '@effect/ui'
import { IslandEvents } from '@notrecode/web-plugin'
import { Menu, MenuEvents } from '@effect/ui-kit'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { ApprovalModeChipNoDeps, ChipMessage } from '../src/ui/approval-mode-chip.ts'
import { ApprovalModeMessage, AskConfirm, fullAccessQuestion, LoadComposerMode, SetMode } from '../src/ui/approval-mode.ts'

/**
 * The composer's approval mode chip: the mode this thread's next tool call runs under, in sight, and a menu that changes
 * it. Ask and Auto-edit write at once, full access only after the same confirmation as the panel, and a refused write
 * leaves the mode as it was with the reason in the open menu.
 */

const thread = 't1'

const loaded = (mode: 'ask' | 'auto-edit' | 'full-access' | 'full-auto', source: 'thread' | 'parent' | 'project' | 'default') =>
  ApprovalModeMessage.Loaded({ threadId: thread, mode, source })

const chip = Locator.attr('data-approval-mode-chip')
const option = (mode: string) => Locator.attr('data-approval-mode-option', mode)
const opened = MenuEvents.RequestedOpen({ reason: 'trigger-press', triggerId: `approval-mode-chip-${thread}` })
const picked = (value: string) => MenuEvents.Picked({ value })
const write = (mode: 'ask' | 'auto-edit' | 'full-access' | null) => SetMode.make({ level: 'thread', id: thread, mode })
const applied = (mode: 'ask' | 'auto-edit' | 'full-access' | null) => ApprovalModeMessage.Applied({ level: 'thread', id: thread, mode })

describe('the composer’s approval mode chip', () => {
  it.effect('names the mode in effect, and its menu says what each mode does and where this one comes from', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ApprovalModeChipNoDeps, {})
      s.expect(chip).toBeAbsent()
      s.resolve(LoadComposerMode, loaded('ask', 'default'))
      s.expect(chip).toHaveText('Ask')
      s.expect(chip).toHaveAttribute('aria-label', 'Approval mode: Ask')
      s.childEmit(Menu, 'approval-mode', opened)
      // A project's mode is no setting the chip hears about, so an opening menu asks again.
      s.expectExact(LoadComposerMode).resolve(LoadComposerMode, loaded('ask', 'project'))
      s.expect(option('ask')).toHaveAttribute('aria-checked', 'true')
      s.expect(option('full-access')).toHaveAttribute('aria-checked', 'false')
      s.expect(option('auto-edit')).toHaveText(/File changes run; commands still ask\./u)
      s.expect(Locator.attr('data-approval-mode-source', 'project')).toHaveText('Ask: from this project’s setting.')
      // Nothing of its own to clear.
      s.expect(option('inherit')).toBeAbsent()
    }),
  )

  it.effect('a pick writes this thread’s mode at once and shows the one the server answers', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ApprovalModeChipNoDeps, {})
      s.resolve(LoadComposerMode, loaded('ask', 'default'))
      s.childEmit(Menu, 'approval-mode', picked('ask'))
      s.expectNone()
      s.childEmit(Menu, 'approval-mode', picked('auto-edit'))
      s.expectExact(write('auto-edit'))
      s.expect(chip).toHaveText('Ask')
      s.resolve(SetMode, applied('auto-edit')).expectExact(LoadComposerMode).resolve(LoadComposerMode, loaded('auto-edit', 'thread'))
      s.expect(chip).toHaveText('Auto-edit')
      s.childEmit(Menu, 'approval-mode', picked('inherit'))
      s.expectExact(write(null)).resolve(SetMode, applied(null)).resolve(LoadComposerMode, loaded('ask', 'default'))
      s.expect(chip).toHaveText('Ask')
    }),
  )

  it.effect('full access is written only once the person confirmed it', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ApprovalModeChipNoDeps, {})
      s.resolve(LoadComposerMode, loaded('ask', 'default'))
      s.childEmit(Menu, 'approval-mode', picked('full-access'))
      s.expectExact(AskConfirm.make(fullAccessQuestion)).resolve(AskConfirm, ApprovalModeMessage.Cancelled()).expectNone()
      s.expect(chip).toHaveText('Ask')
      s.childEmit(Menu, 'approval-mode', picked('full-access'))
      s.resolve(AskConfirm, ApprovalModeMessage.Confirmed())
        .expectExact(write('full-access'))
        .resolve(SetMode, applied('full-access'))
        .resolve(LoadComposerMode, loaded('full-access', 'thread'))
      s.expect(chip).toHaveText('Full access')
      s.expect(chip).toHaveAttribute('data-full-access', '')
    }),
  )

  it.effect('a refused write reopens the menu with the reason, and the mode does not move', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ApprovalModeChipNoDeps, {})
      s.resolve(LoadComposerMode, loaded('ask', 'default'))
      s.childEmit(Menu, 'approval-mode', picked('auto-edit'))
      // The refusal may have come from a server whose mode is not the one this chip last read: it reads again, so both the
      // mode it shows and the line that says where it comes from are the server's.
      s.resolve(SetMode, ApprovalModeMessage.Failed({ message: 'The mode could not be saved. Try again.' }))
        .expectExact(LoadComposerMode)
        .resolve(LoadComposerMode, loaded('auto-edit', 'thread'))
      s.expect(Locator.attr('role', 'alert')).toHaveText('The mode could not be saved. Try again.')
      s.expect(chip).toHaveAttribute('aria-expanded', 'true')
      s.expect(chip).toHaveText('Auto-edit')
    }),
  )

  it.effect('reads again when the mode is written elsewhere, and the older `full-auto` reads as full access', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ApprovalModeChipNoDeps, {})
      s.resolve(LoadComposerMode, loaded('ask', 'default'))
      s.subscription(Subscription.keyOf('approval-mode'), ChipMessage.Changed())
      s.expectExact(LoadComposerMode).resolve(LoadComposerMode, loaded('full-auto', 'parent'))
      s.expect(chip).toHaveText('Full access')
    }),
  )

  it.effect('draws nothing for a viewer who may not read the mode', () =>
    Effect.gen(function* () {
      const guest = yield* HtmlScene.make(ApprovalModeChipNoDeps, {})
      guest.resolve(LoadComposerMode, ApprovalModeMessage.Failed({ message: 'Only the owner may read it.' }))
      guest.expect(chip).toBeAbsent()
      const refused = yield* HtmlScene.make(ApprovalModeChipNoDeps, {})
      refused.resolve(LoadComposerMode, ApprovalModeMessage.Refused({ hint: 'Open a thread first.' }))
      refused.expect(chip).toBeAbsent()
    }),
  )

  it.effect('names the mode a new thread will run under, and where it comes from', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ApprovalModeChipNoDeps, {})
      s.resolve(LoadComposerMode, ApprovalModeMessage.Loaded({ threadId: '', mode: 'auto-edit', source: 'project' }))
      s.expect(chip).toHaveText('Auto-edit')
      // Opening the menu reads again: a project's mode is no setting the chip hears about.
      s.childEmit(Menu, 'approval-mode', opened)
        .expectExact(LoadComposerMode)
        .resolve(LoadComposerMode, ApprovalModeMessage.Loaded({ threadId: '', mode: 'auto-edit', source: 'project' }))
      s.expect(option('auto-edit')).toHaveAttribute('aria-checked', 'true')
      s.expect(Locator.attr('data-approval-mode-source', 'project')).toHaveText('Auto-edit: from this project’s setting.')
      // Nothing of its own to clear: the draft it may hold is not a setting yet.
      s.expect(option('inherit')).toBeAbsent()
    }),
  )

  it.effect('a pick on a new thread is a draft its composer keeps, and writes nothing', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ApprovalModeChipNoDeps, {})
      s.resolve(LoadComposerMode, ApprovalModeMessage.Loaded({ threadId: '', mode: 'ask', source: 'default' }))
      s.childEmit(Menu, 'approval-mode', picked('auto-edit')).emitted(IslandEvents.ThreadSettingDrafted({ key: 'approvals.mode', value: 'auto-edit' }))
      s.expectNone()
      s.expect(chip).toHaveText('Auto-edit')
      s.expect(Locator.attr('data-approval-mode-source', 'draft')).toExist()
      // The draft is the composer's: it goes to the thread its first message creates, and a later pick replaces it.
      s.childEmit(Menu, 'approval-mode', picked('ask')).emitted(IslandEvents.ThreadSettingDrafted({ key: 'approvals.mode', value: 'ask' }))
      s.expectNone()
      s.expect(chip).toHaveText('Ask')
    }),
  )

  it.effect('full access on a new thread asks at the pick, and Cancel keeps the draft it had', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ApprovalModeChipNoDeps, {})
      s.resolve(LoadComposerMode, ApprovalModeMessage.Loaded({ threadId: '', mode: 'ask', source: 'default' }))
      s.childEmit(Menu, 'approval-mode', picked('full-access'))
      s.expectExact(AskConfirm.make(fullAccessQuestion)).resolve(AskConfirm, ApprovalModeMessage.Cancelled())
      s.expect(chip).toHaveText('Ask')
      s.childEmit(Menu, 'approval-mode', picked('full-access'))
      s.resolve(AskConfirm, ApprovalModeMessage.Confirmed()).emitted(IslandEvents.ThreadSettingDrafted({ key: 'approvals.mode', value: 'full-access' }))
      s.expect(chip).toHaveText('Full access')
      s.expect(chip).toHaveAttribute('data-full-access', '')
    }),
  )

  it.effect('names each mode with the words a setting gives it, and keeps its own name for the others', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ApprovalModeChipNoDeps, {})
      s.resolve(LoadComposerMode, loaded('auto-edit', 'thread'))
      s.expect(chip).toHaveText('Auto-edit')
      s.subscription(Subscription.keyOf('mode-labels'), ChipMessage.Relabelled({ labels: { 'auto-edit': 'Auto accept edits' } }))
      s.expect(chip).toHaveText('Auto accept edits')
      s.expect(chip).toHaveAttribute('aria-label', 'Approval mode: Auto accept edits')
      s.childEmit(Menu, 'approval-mode', opened)
      s.expectExact(LoadComposerMode).resolve(LoadComposerMode, loaded('auto-edit', 'thread'))
      s.expect(option('auto-edit')).toHaveText(/^Auto accept edits/u)
      s.expect(option('ask')).toHaveText(/^Ask/u)
    }),
  )
})
