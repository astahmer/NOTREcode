// @vitest-environment happy-dom
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { ImageGallery } from '@notrecode/threads/web/image-gallery-component'
import { GalleryKeys, ZoomImage } from '@notrecode/threads/web/image-zoom'

/**
 * DSH's gallery strip (owner round 5, r5-img3): under the open image, one thumbnail per image the thread holds — sent or
 * named in a message — the open one marked; a press jumps there as a step by the distance, which the thread view owns.
 * An image still being read is an empty frame, never a broken image.
 */

const images = [
  { uri: 'artifact:first', name: 'first.png', src: 'data:image/png;base64,AAAA', thumb: 'data:image/png;base64,AAAA', place: { number: 1, of: 1 } },
  { uri: 'shots/second.png', name: 'second.png', src: 'data:image/png;base64,BBBB', thumb: 'data:image/png;base64,BBBB', place: null },
  { uri: 'shots/third.png', name: 'third.png', src: '', thumb: '', place: null },
]

const thumb = (uri: string) => Locator.attr('data-gallery-thumb', uri)

describe('the image gallery’s strip', () => {
  it.effect('draws a thumbnail per image, marks the open one, and a press steps to its image', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(ImageGallery, { images, index: 1, menu: null })
      // The picture's own gestures mount with it (`image-zoom.ts`): nothing to resolve, only to acknowledge.
      s.expectMount(GalleryKeys({}))
      s.expectMount(ZoomImage({ uri: 'shots/second.png' }))
      s.expect(Locator.attr('data-gallery-thumb')).toHaveCount(3)
      s.expect(thumb('shots/second.png')).toHaveAttribute('aria-current', 'true')
      s.expect(thumb('artifact:first')).toHaveAttribute('aria-label', 'Image 1, first.png')
      s.expect(thumb('shots/second.png')).toHaveAttribute('aria-label', 'second.png')
      s.expect(Locator.attr('data-part', 'gallery-count')).toHaveText('2 of 3 · second.png')
      s.click(thumb('artifact:first')).emitted({ _tag: 'Stepped', delta: -1 })
      s.click(thumb('shots/third.png')).emitted({ _tag: 'Stepped', delta: 1 })
    }),
  )

  it.effect('numbers each image as its message or draft does: "Image n of N" and a number per strip thumbnail (owner round 33, item 13)', () =>
    Effect.gen(function* () {
      const numbered = [
        { uri: 'artifact:a', name: 'a.png', src: 'data:image/png;base64,AAAA', thumb: 'data:image/png;base64,AAAA', place: { number: 1, of: 2 } },
        { uri: 'artifact:b', name: 'b.png', src: 'data:image/png;base64,BBBB', thumb: 'data:image/png;base64,BBBB', place: { number: 2, of: 2 } },
        { uri: 'pending:0', name: 'c.png', src: 'data:image/png;base64,CCCC', thumb: 'data:image/png;base64,CCCC', place: { number: 1, of: 1 } },
      ]
      const s = yield* HtmlScene.make(ImageGallery, { images: numbered, index: 1, menu: null })
      s.expectMount(GalleryKeys({}))
      s.expectMount(ZoomImage({ uri: 'artifact:b' }))
      s.expect(Locator.attr('data-part', 'gallery-count')).toHaveText('Image 2 of 2 · b.png')
      s.expect(Locator.inside(thumb('artifact:b'), Locator.attr('data-part', 'thumb-number'))).toHaveText('2')
      s.expect(Locator.inside(thumb('pending:0'), Locator.attr('data-part', 'thumb-number'))).toHaveText('1')
      // A new message's (or the draft's) images start a new run in the strip, set apart from the previous one.
      s.expect(thumb('pending:0')).toHaveAttribute('data-run-start', '')
      s.expect(thumb('artifact:b')).toHaveAttribute('data-run-start', false)
      const alone = yield* HtmlScene.make(ImageGallery, { images: numbered.slice(2), index: 0, menu: null })
      alone.expectMount(GalleryKeys({}))
      alone.expectMount(ZoomImage({ uri: 'pending:0' }))
      alone.expect(Locator.attr('data-part', 'gallery-count')).toHaveText('Image 1 of 1 · c.png')
    }),
  )

  it.effect('an image still being read is an empty frame, and one image draws no strip', () =>
    Effect.gen(function* () {
      const reading = yield* HtmlScene.make(ImageGallery, { images, index: 2, menu: null })
      reading.expectMount(GalleryKeys({}))
      reading.expect(Locator.attr('data-gallery-image', 'shots/third.png')).toHaveText('Reading the image…')
      const one = yield* HtmlScene.make(ImageGallery, { images: images.slice(0, 1), index: 0, menu: null })
      one.expectMount(GalleryKeys({}))
      one.expectMount(ZoomImage({ uri: 'artifact:first' }))
      one.expect(Locator.attr('data-part', 'gallery-strip')).toBeAbsent()
    }),
  )
})
