import { builtin } from '@notrecode/runtime/builtin-kit'
import { assert, describe, it } from '@effect/vitest'
import { SettingsCatalog, withConfigBuiltin } from '@notrecode/config'
import { teamBuiltin } from '../src/builtin.ts'

/**
 * `notre config` and the web Settings page both render whatever `config.schema` serves, and that registry is built from
 * the runtime's built-in list, which carries this entry. So what a user can switch is what the entry declares: the test
 * pins the key, its default and the three scopes it is switchable at.
 */
const registry = SettingsCatalog.make({ builtins: withConfigBuiltin([builtin(teamBuiltin)]) })

describe('team settings visibility', () => {
  it('lists team.commitTrailers in notre config and Settings, switchable per installation, project and thread', () => {
    const team = registry.plugins.find(plugin => plugin.id === 'team')
    if (team === undefined) return assert.fail('the team built-in carries settings')
    assert.include(
      team.settings.map(setting => setting.key),
      'team.commitTrailers',
    )
    const setting = registry.find('team.commitTrailers')?.info
    assert.deepInclude(setting, {
      plugin: 'team',
      path: ['plugins', 'builtin', 'team', 'config', 'commitTrailers'],
      scopes: ['installation', 'project', 'thread'],
      apply: 'live',
      secret: false,
      hasDefault: true,
      default: true,
    })
    assert.strictEqual(setting?.jsonSchema['type'], 'boolean')
    // The off switch has to be discoverable from the setting itself, not only from a README.
    assert.include(setting?.description, 'NOTRECODE_NO_TRAILERS=1')
  })
})
