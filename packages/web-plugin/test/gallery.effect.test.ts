// @vitest-environment happy-dom
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { SelectField, SelectFieldEvents } from '../src/select-field.ts'
import { Effect } from 'effect'
import { Gallery } from '../src/gallery/gallery-page.ts'
import galleryRoute from '../src/gallery/route.ts'

/**
 * The primitives gallery (`/?gallery`) drawn by Effect UI: every DESIGN.md primitive in its states, with no kernel
 * connection. `redesign.system.test.ts` and `touch-hover.system.test.ts` read `#gallery` and its list rows in a browser.
 */

const button = (name: string) => HtmlLocator.role('button', { name })

const sections = ['Buttons', 'Fields', 'Badges, dots and keycaps', 'Cards', 'List rows', 'Code, diff and prose', 'Empty, loading and error']

describe('the primitives gallery on Effect UI', () => {
  it.effect('draws every section of primitives under #gallery', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(Gallery, {})
      s.expect(Locator.attr('id', 'gallery')).toExist()
      s.expect(HtmlLocator.role('heading', { name: 'Primitives' })).toExist()
      for (const title of sections) s.expect(Locator.attr('aria-label', title)).toExist()
      s.expect(Locator.attr('aria-current', 'true')).toHaveText(/^Fix the sign-in cookie path/u)
      s.expect(Locator.attr('href', '#')).toHaveCount(3)
      s.expect(Locator.attr('aria-busy', 'true')).toHaveAttribute('aria-label', 'Loading')
      s.expect(Locator.tag('kbd')).toHaveCount(6)
    }),
  )

  it.effect('every button counts its presses, the disabled one does not take any', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(Gallery, {})
      s.expect(Locator.attr('id', 'gallery-pressed')).toHaveText('pressed 0')
      s.click(button('Next step'))
      s.expect(Locator.attr('id', 'gallery-pressed')).toHaveText('pressed 1')
      s.click(button('Search'))
      s.expect(Locator.attr('id', 'gallery-pressed')).toHaveText('pressed 2')
      s.expect(button('Disabled')).toHaveAttribute('disabled')
    }),
  )

  it.effect('the fields keep what is typed and show an invalid value with its fix', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(Gallery, {})
      s.expect(HtmlLocator.label('Device name')).toHaveAttribute('placeholder', 'Phone')
      s.type(Locator.attr('id', 'gallery-name'), 'Pixel 9')
      assert.strictEqual(HtmlLocator.value(s.get(Locator.attr('id', 'gallery-name'))), 'Pixel 9')
      s.expect(Locator.attr('id', 'gallery-port')).toHaveAttribute('aria-invalid', 'true')
      s.expect(Locator.attr('id', 'gallery-port-error')).toHaveText('Use at least 50 ms, or unset it to go back to 250 ms')
      s.expect(Locator.attr('id', 'gallery-port-error')).toHaveAttribute('role', 'alert')
      s.expect(HtmlLocator.role('alert')).toHaveCount(2)
      s.childEmit(SelectField, 'model', SelectFieldEvents.Changed({ value: 'scripted/alt' }))
      s.expect(Locator.attr('id', 'gallery-json')).toExist()
    }),
  )
})

describe('the gallery page route', () => {
  it.effect('leaves a page without `?gallery` to the next route, with nothing drawn', () =>
    Effect.gen(function* () {
      if (galleryRoute._tag !== 'Detached') return yield* Effect.die('the gallery opens before any connection')
      const container = document.createElement('div')
      for (const search of ['', '?thread=t1', '?galleryx'])
        assert.isFalse(yield* galleryRoute.open({ container, address: { search, hash: '' } }), `${search} does not ask for the gallery`)
      assert.strictEqual(container.childElementCount, 0)
    }),
  )
})
