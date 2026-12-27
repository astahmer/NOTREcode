// @vitest-environment happy-dom
import { Subscription } from '@effect/ui'
import { Menu, MenuEvents } from '@effect/ui-kit'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { ApprovalModeChipNoDeps, ChipMessage } from '../src/ui/approval-mode-chip.ts'
import { ApprovalModeMessage, AskConfirm, fullAccessQuestion, LoadMode, SetMode } from '../src/ui/approval-mode.ts'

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
      s.resolve(LoadMode, loaded('ask', 'default'))
      s.expect(chip).toHaveText('Ask')
      s.expect(chip).toHaveAttribute('aria-label', 'Approval mode: Ask')
      s.childEmit(Menu, 'approval-mode', opened)
      // A project's mode is no setting the chip hears about, so an opening menu asks again.
      s.expectExact(LoadMode).resolve(LoadMode, loaded('ask', 'project'))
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
      s.resolve(LoadMode, loaded('ask', 'default'))
      s.childEmit(Menu, 'approval-mode', picked('ask'))
      s.expectNone()
      s.childEmit(Menu, 'approval-mode', picked('auto-edit'))
      s.expectExact(write('auto-edit'))
      s.expect(chip).toHaveText('Ask')
      s.resolve(SetMode, applied('auto-edit')).expectExact(LoadMode).resolve(LoadMode, loaded('auto-edit', 'thread'))
      s.expect(chip).toHaveText('Auto-edit')
      s.childEmit(Menu, 'approval-mode', picked('inherit'))
      s.expectExact(write(null)).resolve(SetMode, applied(null)).resolve(LoadMode, loaded('ask', 'default'))
      s.expect(chip).toHaveText('Ask')
    }),
  )

  it.effect('full access is written only once the person confirmed it', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ApprovalModeChipNoDeps, {})
      s.resolve(LoadMode, loaded('ask', 'default'))
      s.childEmit(Menu, 'approval-mode', picked('full-access'))
      s.expectExact(AskConfirm.make(fullAccessQuestion)).resolve(AskConfirm, ApprovalModeMessage.Cancelled()).expectNone()
      s.expect(chip).toHaveText('Ask')
      s.childEmit(Menu, 'approval-mode', picked('full-access'))
      s.resolve(AskConfirm, ApprovalModeMessage.Confirmed())
        .expectExact(write('full-access'))
        .resolve(SetMode, applied('full-access'))
        .resolve(LoadMode, loaded('full-access', 'thread'))
      s.expect(chip).toHaveText('Full access')
      s.expect(chip).toHaveAttribute('data-full-access', '')
    }),
  )

  it.effect('a refused write reopens the menu with the reason, and the mode does not move', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ApprovalModeChipNoDeps, {})
      s.resolve(LoadMode, loaded('ask', 'default'))
      s.childEmit(Menu, 'approval-mode', picked('auto-edit'))
      s.resolve(SetMode, ApprovalModeMessage.Failed({ message: 'The mode could not be saved. Try again.' }))
      s.expect(Locator.attr('role', 'alert')).toHaveText('The mode could not be saved. Try again.')
      s.expect(chip).toHaveAttribute('aria-expanded', 'true')
      s.expect(chip).toHaveText('Ask')
    }),
  )

  it.effect('reads again when the mode is written elsewhere, and the older `full-auto` reads as full access', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ApprovalModeChipNoDeps, {})
      s.resolve(LoadMode, loaded('ask', 'default'))
      s.subscription(Subscription.keyOf('approval-mode'), ChipMessage.Changed())
      s.expectExact(LoadMode).resolve(LoadMode, loaded('full-auto', 'parent'))
      s.expect(chip).toHaveText('Full access')
    }),
  )

  it.effect('draws nothing on a new thread, or for a viewer who may not read the mode', () =>
    Effect.gen(function* () {
      const fresh = yield* HtmlScene.make(ApprovalModeChipNoDeps, {})
      fresh.resolve(LoadMode, ApprovalModeMessage.Refused({ hint: 'Open a thread first.' }))
      fresh.expect(chip).toBeAbsent()
      const guest = yield* HtmlScene.make(ApprovalModeChipNoDeps, {})
      guest.resolve(LoadMode, ApprovalModeMessage.Failed({ message: 'Only the owner may read it.' }))
      guest.expect(chip).toBeAbsent()
    }),
  )
})
