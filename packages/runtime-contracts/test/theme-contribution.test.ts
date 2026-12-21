import { assert, describe, it } from '@effect/vitest'
import { Schema } from 'effect'
import type { ThemeContribution } from '../src/ui.ts'
import { UiContribution } from '../src/ui-contribution.ts'

/** A theme a plugin contributes: dshfiles' colour roles per scheme, where it comes from, and an optional decoration. */

const roles = {
  bg: '#0b1d26',
  panel: '#10242e',
  raised: '#152b36',
  selected: '#1b323d',
  line: '#213842',
  border: '#2b434e',
  borderStrong: '#3c5560',
  strong: '#5d7883',
  faint: '#87a2ad',
  muted: '#9db6c0',
  text: '#e3f1f6',
  accent: '#5fc4dd',
  onAccent: '#0b1d26',
  success: '#65c67d',
  warning: '#dca331',
  danger: '#fa8880',
  info: '#6ab6f0',
}

const nightReef: ThemeContribution = {
  _tag: 'Theme',
  plugin: 'themes',
  id: 'night-reef',
  title: 'Night Reef',
  description: 'Coral and drifting light under a dark sea.',
  provenance: { source: 'dshfiles ui-styles gallery; scene from anthropics/claude-plugins-official theme-examples', license: 'MIT; scene Apache-2.0' },
  dark: { colors: roles, decoration: { module: '@notrecode/themes/theme/scene', name: 'night-reef', animation: { fps: 30, continuous: true } } },
}

const decode = Schema.decodeUnknownResult(UiContribution)

describe('Theme contribution', () => {
  it('is a UI contribution any client decodes', () => {
    assert.deepStrictEqual(Schema.decodeUnknownSync(UiContribution)(nightReef), nightReef)
  })

  it('needs at least one scheme', () => {
    const { dark: _dark, ...none } = nightReef
    assert.isTrue(decode(none)._tag === 'Failure')
  })

  it('takes opaque #rrggbb colours for every role', () => {
    assert.isTrue(decode({ ...nightReef, dark: { colors: { ...roles, accent: 'red' } } })._tag === 'Failure')
    const { info: _info, ...missing } = roles
    assert.isTrue(decode({ ...nightReef, dark: { colors: missing } })._tag === 'Failure')
  })

  it('declares an animated decoration with the frames a second it draws at most, or a still one', () => {
    const scene = (decoration: {
      readonly module: string
      readonly name: string
      readonly animation?: { readonly fps: number; readonly continuous?: boolean }
    }) => decode({ ...nightReef, dark: { colors: roles, decoration } })
    assert.isTrue(scene({ module: '@notrecode/themes/theme/koi-pond', name: 'koi-pond', animation: { fps: 60, continuous: true } })._tag === 'Success')
    assert.isTrue(scene({ module: '@notrecode/themes/theme/night-sky', name: 'night-sky' })._tag === 'Success')
    for (const fps of [0, 121, 29.5])
      assert.isTrue(scene({ module: '@notrecode/themes/theme/scene', name: 'night-reef', animation: { fps, continuous: true } })._tag === 'Failure')
    assert.isTrue(
      scene({ module: '@notrecode/themes/theme/scene', name: 'night-reef', animation: { fps: 60 } })._tag === 'Failure',
      'continuous motion is declared',
    )
  })

  it('names itself with an id a selector can carry, and says where it comes from', () => {
    assert.isTrue(decode({ ...nightReef, id: 'Night Reef' })._tag === 'Failure')
    const { provenance: _provenance, ...anonymous } = nightReef
    assert.isTrue(decode(anonymous)._tag === 'Failure')
  })
})
