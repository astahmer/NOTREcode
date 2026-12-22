import { afterAll, afterEach, assert, beforeAll, describe, it } from '@effect/vitest'
import { pageSettingsUrl, decodePageSettingsUrl, encodePageSettingsUrl, pageSettingsUrlDefaults } from '../src/page-settings-url.ts'

/**
 * The page-settings URL seam (`@notrecode/web-plugin/page-settings-url`): the page's `settings`, `settingsIn`, `configQ`
 * and `configOnly` parameters, read and written by a plugin's Settings view without importing the app's `PageUrl`.
 */
// The seam is the page's, named once at boot (`apps/web/src/web/url-state.ts`) and kept in the worker's module graph
// (`isolate: false`). This file reads the defaults, so it takes that baseline and gives the page back when it is done.
let releaseBaseline = (): void => {}
const releaseNamed: Array<() => void> = []
beforeAll(() => {
  releaseBaseline = pageSettingsUrl.reset()
})
afterEach(() => {
  for (const release of releaseNamed.splice(0).reverse()) release()
})
afterAll(() => releaseBaseline())

describe('the page-settings URL seam', () => {
  it('decodes the Settings parameters with their defaults and ignores a value it cannot read', () => {
    assert.deepStrictEqual(decodePageSettingsUrl(''), pageSettingsUrlDefaults)
    assert.deepStrictEqual(decodePageSettingsUrl('?settingsIn=plugins&configQ=git&configOnly=1&settings=plugin:webmcp'), {
      settings: 'plugin:webmcp',
      settingsIn: 'plugins',
      configQ: 'git',
      configOnly: true,
    })
    assert.deepStrictEqual(decodePageSettingsUrl('?settingsIn=bogus&settings=NOT%20A%20SECTION'), pageSettingsUrlDefaults)
  })

  it('writes a typed change with the defaults left out of the address bar', () => {
    assert.deepStrictEqual(encodePageSettingsUrl({ configQ: '', configOnly: false, settingsIn: 'all', settings: '' }), {
      settings: null,
      settingsIn: null,
      configQ: null,
      configOnly: null,
    })
    assert.deepStrictEqual(encodePageSettingsUrl({ configQ: 'usage', configOnly: true, settingsIn: 'plugins', settings: 'general' }), {
      settings: 'general',
      settingsIn: 'plugins',
      configQ: 'usage',
      configOnly: '1',
    })
  })

  it('reads and writes through the view the shell provides, and nothing before it', () => {
    assert.deepStrictEqual(pageSettingsUrl.of().read(), pageSettingsUrlDefaults)
    pageSettingsUrl.of().write({ configQ: 'git' })
    pageSettingsUrl.of().patch({ configQ: 'git' })

    const written: Array<string> = []
    releaseNamed.push(
      pageSettingsUrl.provide({
        read: () => ({ ...pageSettingsUrlDefaults, settingsIn: 'harness', configQ: 'git' }),
        write: changes => {
          written.push(`write:${JSON.stringify(changes)}`)
        },
        patch: changes => {
          written.push(`patch:${JSON.stringify(changes)}`)
        },
      }),
    )
    assert.strictEqual(pageSettingsUrl.of().read().settingsIn, 'harness')
    pageSettingsUrl.of().write({ configQ: 'usage', configOnly: true })
    pageSettingsUrl.of().patch({ 'p.plugin-manager.disable': 'webmcp' })
    assert.deepStrictEqual(written, ['write:{"configQ":"usage","configOnly":true}', 'patch:{"p.plugin-manager.disable":"webmcp"}'])
  })
})
