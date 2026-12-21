import { assert, describe, it } from '@effect/vitest'
import { Schema } from 'effect'
import { type ComposerCommand, UiContribution } from '../src/ui-contribution.ts'

const status: ComposerCommand = {
  _tag: 'ComposerCommand',
  plugin: 'runtime',
  id: 'runtime.status',
  slash: 'status',
  title: 'Status',
  icon: 'activity',
  section: 'commands',
  run: { _tag: 'Operation', operation: 'runtime.info', input: {} },
}

const decode = Schema.decodeUnknownSync(UiContribution)

describe('ComposerCommand', () => {
  it('keeps the icon a declaration names', () => {
    assert.deepStrictEqual(decode(status), status)
  })

  // Owner 2026-12-19: a declaration names its icon (the type requires it); only a manifest loaded without one falls back.
  it('decodes a manifest that names no icon to the generic dots mark', () => {
    const { icon: _icon, ...manifest } = status
    assert.deepStrictEqual(decode(manifest), { ...status, icon: 'dots' })
  })

  it('refuses an icon that is not a name', () => {
    assert.throws(() => decode({ ...status, icon: 3 }))
  })
})
