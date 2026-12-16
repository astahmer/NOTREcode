import { makeDialogHost } from '@notrecode/ui-control/dialog'
import { assert, describe, it } from '@effect/vitest'
import { createRegistry } from '@notrecode/docklayout/ui/body'
import { Effect } from 'effect'
import { readBadges, RememberBadges } from '../src/web/shell/badge-cache.ts'
import { PanelBadgeCounts } from '../src/web/shell/panel-badges.ts'
import { type ShellBodyRequirements, ShellLayout } from '../src/web/shell/shell-layout.ts'
import { ShellMessage } from '../src/web/shell/shell-model.ts'
import { makeShellActions, makeShellUpdate } from '../src/web/shell/shell-update.ts'
import { pageActions } from '../src/web/shell-actions.ts'
// @vitest-environment happy-dom

/**
 * Owner r70 #3: the rail's pills (Notifications 31, Update 9) came 1–2 s after the page drew, once the plugins' kinds
 * registered and their queries answered. The shell starts from the counts this device last saw, so the first paint
 * draws them in place, and every live answer is kept for the next load.
 */

const registry = createRegistry<ShellBodyRequirements>()
ShellLayout.registerKinds(registry)
const shell = makeShellUpdate({ registry, shellActions: makeShellActions(Effect.succeed(pageActions)), dialogs: makeDialogHost() })

const storageKey = 'notrecode.panel-badges'

describe('rail pills from the counts this device last saw', () => {
  it.effect('the first paint draws the last counts before any kind registers, and a live answer replaces and keeps its own', () =>
    Effect.gen(function* () {
      globalThis.localStorage.setItem(storageKey, JSON.stringify({ 'notrecode-update': { count: 9, tone: 'accent' } }))
      const booted = shell.init('').model
      // Nothing registered the plugin's kind yet: the pill is the stored one, drawn with the page.
      assert.deepStrictEqual(PanelBadgeCounts.badgeOf({ counts: booted.badges, id: 'notrecode-update', kind: undefined, registered: false }), {
        count: 9,
        tone: 'accent',
      })

      const answered = shell.update(booted, ShellMessage.ReceivedBadge({ kind: 'notrecode-update', count: 4, tone: 'accent' }))
      assert.deepStrictEqual(answered.model.badges['notrecode-update'], { count: 4, tone: 'accent' })
      assert.isDefined(answered.commands.find(command => command._tag === 'Effect' && command.name === 'RememberBadges'))
      const remember = RememberBadges.make({ badges: answered.model.badges })
      if (remember._tag === 'Effect') yield* remember.effect
      assert.deepStrictEqual(readBadges(), { 'notrecode-update': { count: 4, tone: 'accent' } })

      // The same answer again writes nothing.
      assert.deepStrictEqual(shell.update(answered.model, ShellMessage.ReceivedBadge({ kind: 'notrecode-update', count: 4, tone: 'accent' })).commands, [])
      globalThis.localStorage.removeItem(storageKey)
    }),
  )

  it.effect('once the kinds registered, a kind that declares no badge or is gone draws no stored pill', () =>
    Effect.sync(() => {
      const counts = { gone: { count: 3, tone: 'danger' as const }, 'notrecode-update': { count: 2, tone: 'accent' as const } }
      assert.isUndefined(PanelBadgeCounts.badgeOf({ counts, id: 'gone', kind: undefined, registered: true }))
      assert.isUndefined(PanelBadgeCounts.badgeOf({ counts, id: 'notrecode-update', kind: { id: 'notrecode-update' }, registered: true }))
      assert.deepStrictEqual(
        PanelBadgeCounts.badgeOf({
          counts,
          id: 'notrecode-update',
          kind: { id: 'notrecode-update', badge: { operation: 'installation.updates', field: 'behind' } },
          registered: true,
        }),
        { count: 2, tone: 'accent' },
      )
      assert.isUndefined(PanelBadgeCounts.badgeOf({ counts: {}, id: 'notrecode-update', kind: undefined, registered: false }))
    }),
  )

  it.effect('a badge with a dangerField keeps the tone its count was read with: danger while an ask waits, else its own', () =>
    Effect.sync(() => {
      const kind = { id: 'notification-inbox', badge: { operation: 'inbox.counts', field: 'forYouAndNeedsAction', dangerField: 'needsAction' } }
      const urgent = { 'notification-inbox': { count: 2, tone: 'danger' as const } }
      const calm = { 'notification-inbox': { count: 2, tone: 'accent' as const } }
      assert.deepStrictEqual(PanelBadgeCounts.badgeOf({ counts: urgent, id: kind.id, kind, registered: true }), { count: 2, tone: 'danger' })
      assert.deepStrictEqual(PanelBadgeCounts.badgeOf({ counts: calm, id: kind.id, kind, registered: true }), { count: 2, tone: 'accent' })
      // Without one, the kind's declared tone wins over the stored one, as before.
      const fixed = { id: 'notification-inbox', badge: { operation: 'inbox.counts', field: 'forYouAndNeedsAction', tone: 'accent' as const } }
      assert.deepStrictEqual(PanelBadgeCounts.badgeOf({ counts: urgent, id: fixed.id, kind: fixed, registered: true }), { count: 2, tone: 'accent' })
    }),
  )

  it.effect('a stored value of another shape is ignored', () =>
    Effect.sync(() => {
      globalThis.localStorage.setItem(storageKey, '{"notrecode-update": 9}')
      assert.deepStrictEqual(readBadges(), {})
      globalThis.localStorage.removeItem(storageKey)
    }),
  )
})
