import { assert, describe, it } from '@effect/vitest'
import { HintActions } from '../src/hint-actions.ts'

/**
 * The owner's rule (2026-12-19, repeated): a warning or error that tells a person what to do offers the button that does
 * it. `HintActions.of` reads the steps a hint names; a view that draws such a hint imports the Notice.
 */
describe('HintActions', () => {
  it('reads every step a hint names, in order, and none with a placeholder', () => {
    const hint =
      'Turn it on with `notre plugins enable agent-browser`, then `notre config set webmcp.autoPair false` and `notre serve --restart`; or set plugins.builtin.web-auth.config.publicUrl.'
    assert.deepStrictEqual(HintActions.of(hint), [
      { _tag: 'PluginEnable', plugin: 'agent-browser' },
      { _tag: 'ConfigSet', key: 'webmcp.autoPair', value: 'false' },
      { _tag: 'ServeRestart' },
      { _tag: 'OpenSetting', key: 'web-auth.publicUrl' },
    ])
    assert.deepStrictEqual(HintActions.of('Enable it (`notre plugins enable <plugin>`), or `notre config set portals.maxTtlSeconds <seconds>`.'), [])
    assert.deepStrictEqual(HintActions.of('the connection dropped; retry when the dot turns green'), [])
  })

  it('labels each step as the button that takes it', () => {
    assert.deepStrictEqual(HintActions.of('`notre plugins enable runs` or `notre config set artifacts.maxBytes 1000`').map(HintActions.label), [
      'Enable runs',
      'Set artifacts.maxBytes',
    ])
  })
})
