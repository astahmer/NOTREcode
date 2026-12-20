import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { presenceSettings } from '../src/ui-metadata.ts'
import { LoadAgents, PresenceSettingsMessage, PresenceSettingsNoDeps, SaveAgents } from '../src/ui/settings.ts'

/**
 * Settings › Presence (M21): one "Agents" control, grouped · all · hidden, read with `presence.visibility` and written
 * with `presence.setVisibility`. What each choice does to the presence views is proved on the server (`agents.test.ts`)
 * and in Here now's own scenes.
 */

const segment = (value: string) => Locator.attr('data-presence-agents', value)
const help = Locator.attr('data-presence-settings', 'help')
const error = Locator.attr('data-presence-settings', 'error')

describe('Settings › Presence', () => {
  it('is a People & sharing section of the plugins group, drawn by the settings island', () => {
    assert.deepInclude(presenceSettings, {
      _tag: 'SettingsSection',
      plugin: 'presence',
      id: 'presence.settings',
      title: 'Presence',
      group: 'plugins',
      category: 'people',
      source: { _tag: 'Island', module: '@notrecode/presence/ui/settings' },
    })
    assert.isAtMost(presenceSettings.description.length, 160)
  })

  it.effect('reads the choice, and a press stores the new one with presence.setVisibility', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(PresenceSettingsNoDeps, {})
      s.expectHas(LoadAgents.make())
      s.resolve(LoadAgents, PresenceSettingsMessage.Loaded({ agents: 'all' }))
      s.expect(segment('all')).toHaveAttribute('aria-pressed', 'true')
      s.expect(segment('grouped')).toHaveAttribute('aria-pressed', 'false')
      s.expect(segment('hidden')).toHaveText('Hidden')
      s.expect(help).toHaveText('Hidden still shows an agent waiting for your approval.')
      s.click(segment('hidden'))
      s.expectHas(SaveAgents.make({ agents: 'hidden', previous: 'all' }))
      // Drawn at once, then held by the server's answer.
      s.expect(segment('hidden')).toHaveAttribute('aria-pressed', 'true')
      s.resolve(SaveAgents, PresenceSettingsMessage.Loaded({ agents: 'hidden' }))
      s.expect(segment('hidden')).toHaveAttribute('aria-pressed', 'true')
      s.expect(error).toBeAbsent()
    }),
  )

  it.effect('a refused write says so and shows the choice that still holds', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(PresenceSettingsNoDeps, {})
      s.resolve(LoadAgents, PresenceSettingsMessage.Loaded({ agents: 'grouped' }))
      s.click(segment('all'))
      s.expectHas(SaveAgents.make({ agents: 'all', previous: 'grouped' }))
      s.resolve(SaveAgents, PresenceSettingsMessage.Failed({ message: 'The agents choice was not saved (offline).', agents: 'grouped' }))
      s.expect(segment('grouped')).toHaveAttribute('aria-pressed', 'true')
      s.expect(error).toHaveText('The agents choice was not saved (offline).')
    }),
  )
})
