import { assert, describe, it } from '@effect/vitest'
import { Notice } from '../src/notice.ts'

/**
 * The owner's rule (2026-12-19, repeated): a warning or error that tells a person what to do offers the button that does
 * it. `Notice.hintActions` reads the steps a hint names; a view that draws such a hint imports the Notice.
 */
describe('Notice', () => {
  it('reads every step a hint names, in order, and none with a placeholder', () => {
    const hint =
      'Turn it on with `notre plugins enable agent-browser`, then `notre config set webmcp.autoPair false` and `notre serve --restart`; or set plugins.builtin.web-auth.config.publicUrl.'
    assert.deepStrictEqual(Notice.hintActions(hint), [
      Notice.HintAction.PluginEnable({ plugin: 'agent-browser' }),
      Notice.HintAction.ConfigSet({ key: 'webmcp.autoPair', value: 'false' }),
      Notice.HintAction.ServeRestart(),
      Notice.HintAction.OpenSetting({ key: 'web-auth.publicUrl' }),
    ])
    assert.deepStrictEqual(Notice.hintActions('Enable it (`notre plugins enable <plugin>`), or `notre config set portals.maxTtlSeconds <seconds>`.'), [])
    assert.deepStrictEqual(Notice.hintActions('the connection dropped; retry when the dot turns green'), [])
  })

  it('labels each step as the button that takes it', () => {
    assert.deepStrictEqual(
      Notice.hintActions('`notre plugins enable runs` or `notre config set artifacts.maxBytes 1000`').map(Notice.label),
      ['Enable runs', 'Set artifacts.maxBytes'],
    )
  })
})
