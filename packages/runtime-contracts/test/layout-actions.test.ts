import { assert, describe, it } from '@effect/vitest'
import { Schema } from 'effect'
import { LayoutAction, PanelSource } from '../src/layout/actions.ts'

/**
 * The layout-message contract a plugin's part sends to the shell's layout (A24 seam 3): open a panel, close a tab, or
 * start dragging a panel source in from outside the layout, with no dependency on the docklayout plugin.
 */
describe('the layout-action contract', () => {
  it('decodes the messages a plugin part sends the layout', () => {
    assert.deepStrictEqual(Schema.decodeUnknownSync(LayoutAction)({ _tag: 'OpenedPanel', kind: 'usage', params: {}, background: true }), {
      _tag: 'OpenedPanel',
      kind: 'usage',
      params: {},
      background: true,
    })
    assert.deepStrictEqual(Schema.decodeUnknownSync(LayoutAction)({ _tag: 'ClosedTab', panel: 'p1' }), { _tag: 'ClosedTab', panel: 'p1' })
    assert.deepStrictEqual(
      Schema.decodeUnknownSync(LayoutAction)({
        _tag: 'PressedSource',
        source: { kind: 'settings-section', params: { section: 'general' }, title: 'General' },
        x: 1,
        y: 2,
      }),
      { _tag: 'PressedSource', source: { kind: 'settings-section', params: { section: 'general' }, title: 'General' }, x: 1, y: 2 },
    )
    assert.deepStrictEqual(Schema.decodeUnknownSync(PanelSource)({ kind: 'thread', params: { threadId: 't1' } }), {
      kind: 'thread',
      params: { threadId: 't1' },
    })
    assert.isTrue(Schema.is(LayoutAction)({ _tag: 'ClosedTab', panel: 'p1' }))
    assert.isFalse(Schema.is(LayoutAction)({ _tag: 'ActivatedTab', panel: 'p1' }))
  })
})
