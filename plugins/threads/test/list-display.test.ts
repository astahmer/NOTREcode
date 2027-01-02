import { assert, describe, it } from '@effect/vitest'
import { Schema } from 'effect'
import { DisplayChoice, resolveListDisplay } from '../src/ui/list-display.ts'

/**
 * The installation's `threads.listDisplay` and the device's Display choices resolve field by field: what this device
 * chose wins, then the installation's default, then today's list.
 */

const defaults = {
  runningShows: 'subagents',
  dense: true,
  modelLogos: true,
  modelNames: false,
  expandSubagents: true,
  runningSubagentsOnly: true,
  creators: true,
  presence: true,
  hereNow: true,
  projectIcon: true,
  projectName: false,
  filterRow: true,
  largeIcon: false,
  quietHead: false,
  stateLine: false,
} as const

const choice = (value: Record<string, boolean>): DisplayChoice => Schema.decodeUnknownSync(DisplayChoice)(value)

const fields: ReadonlyArray<Exclude<keyof typeof defaults, 'runningShows'>> = [
  'dense',
  'modelLogos',
  'modelNames',
  'expandSubagents',
  'runningSubagentsOnly',
  'creators',
  'presence',
  'hereNow',
  'projectIcon',
  'projectName',
  'filterRow',
  'largeIcon',
  'quietHead',
  'stateLine',
]

describe('the thread list Display resolution', () => {
  it('puts the state under the title on phones unless the installation or device says otherwise', () => {
    assert.isTrue(resolveListDisplay({}, {}, true).stateLine)
    assert.isFalse(resolveListDisplay({}, {}, false).stateLine)
    assert.isFalse(resolveListDisplay({ stateLine: false }, {}, true).stateLine)
    assert.isTrue(resolveListDisplay({ stateLine: 'phone' }, {}, true).stateLine)
    assert.isFalse(resolveListDisplay({ stateLine: 'phone' }, {}, false).stateLine)
    assert.isTrue(resolveListDisplay({ stateLine: false }, { stateLine: true }, true).stateLine)
  })

  it('hides model logos on phones unless the installation or device asks for them', () => {
    assert.isFalse(resolveListDisplay({}, {}, true).modelLogos)
    assert.isTrue(resolveListDisplay({ modelLogos: true }, {}, true).modelLogos)
    assert.isTrue(resolveListDisplay({ modelLogos: false }, { modelLogos: true }, true).modelLogos)
    assert.isFalse(resolveListDisplay({ modelLogos: true }, { modelLogos: false }, true).modelLogos)
  })

  it('resolves every field: device choice, then the installation’s listDisplay, then today’s default', () => {
    for (const field of fields) {
      const fallback = defaults[field]
      const flipped = !fallback
      assert.strictEqual(resolveListDisplay({}, {}, false)[field], fallback, `${field} falls back to today’s default`)
      assert.strictEqual(
        resolveListDisplay(choice({ [field]: flipped }), {}, false)[field],
        flipped,
        `${field}: the installation’s default applies when the device chose nothing`,
      )
      assert.strictEqual(
        resolveListDisplay(choice({ [field]: fallback }), choice({ [field]: flipped }), false)[field],
        flipped,
        `${field}: the device’s choice wins over the installation’s default`,
      )
    }
  })

  it('draws the large icon on phones only when the installation says `phone`, and a device’s own choice wins', () => {
    assert.isTrue(resolveListDisplay({ largeIcon: 'phone' }, {}, true).largeIcon)
    assert.isFalse(resolveListDisplay({ largeIcon: 'phone' }, {}, false).largeIcon)
    assert.isTrue(resolveListDisplay({ largeIcon: 'phone' }, { largeIcon: true }, false).largeIcon)
    assert.isFalse(resolveListDisplay({ largeIcon: 'phone' }, { largeIcon: false }, true).largeIcon)
  })
})
