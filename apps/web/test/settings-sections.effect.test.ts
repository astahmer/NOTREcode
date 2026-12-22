import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { SettingsSectionsMessage as SettingsSectionsPartMessage } from '@notrecode/web-plugin/settings-sections-part'
import { SettingsSectionsPart } from '@notrecode/config/web/settings-sections-part'

/**
 * The shell's own Settings state (`settings-sections-part.ts`): the search narrows the list, and a section picked from
 * that narrowed list stays inside those results, so the query is still in the box afterwards.
 */
describe('web: Settings search and a picked section', () => {
  it.effect('a section picked while searching keeps the query and lands inside the results', () =>
    Effect.sync(() => {
      const typed = SettingsSectionsPart.update(SettingsSectionsPart.init(), SettingsSectionsPartMessage.Filtered({ value: 'webmcp' }))
      const modified = SettingsSectionsPart.update(typed.model, SettingsSectionsPartMessage.ToggledModified())
      const picked = SettingsSectionsPart.update(modified.model, SettingsSectionsPartMessage.Opened({ value: 'plugin:webmcp', push: false }))
      assert.strictEqual(picked.model.query, 'webmcp', 'the query stays in the box')
      assert.isTrue(picked.model.modified, 'and so does Modified')
      assert.strictEqual(picked.selected, 'plugin:webmcp', 'the section is the one Settings shows once the search clears')
      assert.deepStrictEqual(
        picked.commands.filter(command => command._tag === 'Effect').map(command => [command.name, command.args]),
        [['RevealSettingsSection', { section: 'plugin:webmcp' }]],
        'the results scroll to the picked section instead of the search being thrown away',
      )
    }),
  )
})
