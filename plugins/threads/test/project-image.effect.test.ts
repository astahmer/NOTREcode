// @vitest-environment happy-dom
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { projectImage } from '../src/ui-metadata.ts'
import { LoadDetected, ProjectImageMessage, ProjectImageSheetEvents, ProjectImageSheetNoDeps, ShrinkImage, pickedImage } from '../src/ui/project-image.ts'

/**
 * The shared project picture sheet (T11, plan B B4): a project's picture before → after, the rows a person picks from
 * (photos, a camera on touch, the repository's own icon or initials when a set picture can go back to them) and one
 * "Use this picture" that hands the pick up as `Chosen`. Files go through `ShrinkImage`; the page command
 * `page.threads.project.image` applies the pick through `projects.setImage`.
 */

const path = '/home/me/app'
const logo = 'data:image/png;base64,iVBORw0KGgo='
const picked = 'data:image/webp;base64,UklGRg=='
const pngFile = (size = 16, name = 'logo.png') => new File([Uint8Array.from({ length: size }, (_, index) => index % 251)], name, { type: 'image/png' })

const sheet = (options: { readonly image?: string | null; readonly imageSource?: 'set' | 'detected' | null; readonly open?: boolean } = {}) =>
  HtmlScene.make(ProjectImageSheetNoDeps, {
    id: 'project-image',
    path,
    name: 'app',
    image: options.image === undefined ? logo : options.image,
    imageSource: options.imageSource === undefined ? 'set' : options.imageSource,
    open: options.open ?? true,
  })

/** The sheet's rows by the choice each makes (`photos`, `camera`, `repository`, `initials`). */
const choice = (value: string) => Locator.attr('data-project-image-choice', value)

describe('the shared project picture sheet', () => {
  it.effect('previews the picture before → after, captions where it shows, and offers no picture until one is picked', () =>
    Effect.gen(function* () {
      const s = yield* sheet({ imageSource: null })
      s.expect(Locator.attr('data-project-image-sheet', path)).toExist()
      s.expect(Locator.inside(Locator.attr('data-project-image-before'), Locator.attr('src', logo))).toExist()
      s.expect(Locator.inside(Locator.attr('data-project-image-after'), Locator.attr('src', logo))).toExist()
      s.expect(Locator.text('Shown wherever this project is named')).toExist()
      s.expect(Locator.attr('data-project-image-use')).toBeDisabled()
      // The current picture is found in the folder, not set by a person: there is no set picture to go back from.
      s.expect(choice('repository')).toBeAbsent()
      s.expect(choice('initials')).toBeAbsent()
    }),
  )

  it.effect('offers the repository’s icon, not Back to initials, when a set picture has a logo to fall back to', () =>
    Effect.gen(function* () {
      const s = yield* sheet({ imageSource: 'set', image: picked })
      s.expectHas(LoadDetected.make({ path }))
      s.resolve(LoadDetected, ProjectImageMessage.Detected({ image: logo }))
      s.expect(choice('repository')).toHaveText("Use this project's picture file")
      s.expect(choice('initials')).toBeAbsent()
      // Picking it clears the set picture: the preview shows the found logo and "Use this picture" sends null.
      s.click(choice('repository'))
      s.expect(Locator.inside(Locator.attr('data-project-image-after'), Locator.attr('src', logo))).toExist()
      s.expect(Locator.attr('data-project-image-use')).toBeDisabled(false)
      s.click(Locator.attr('data-project-image-use')).emitted(ProjectImageSheetEvents.Chosen({ path, image: null }))
    }),
  )

  it.effect('offers Back to initials, not the repository’s icon, when the folder has no logo', () =>
    Effect.gen(function* () {
      const s = yield* sheet({ imageSource: 'set', image: picked })
      s.resolve(LoadDetected, ProjectImageMessage.Detected({ image: null }))
      s.expect(choice('initials')).toHaveText('Back to initials')
      s.expect(choice('repository')).toBeAbsent()
      s.click(choice('initials'))
      s.expect(Locator.inside(Locator.attr('data-project-image-after'), Locator.attr('data-project-mark', 'badge'))).toHaveText('AP')
      s.click(Locator.attr('data-project-image-use')).emitted(ProjectImageSheetEvents.Chosen({ path, image: null }))
    }),
  )

  it.effect('reads a picked photo through ShrinkImage, then Use this picture sends the data URL', () =>
    Effect.gen(function* () {
      const s = yield* sheet({ imageSource: null })
      const file = pngFile()
      s.change(Locator.attr('id', 'project-image-photos'), { files: [file] })
        .expectHas(ShrinkImage.make({ path, file }))
        .resolve(ShrinkImage, ProjectImageMessage.Picked({ image: picked }))
      s.expect(Locator.inside(Locator.attr('data-project-image-after'), Locator.attr('src', picked))).toExist()
      s.expect(Locator.attr('data-project-image-use')).toBeDisabled(false)
      s.click(Locator.attr('data-project-image-use')).emitted(ProjectImageSheetEvents.Chosen({ path, image: picked }))
    }),
  )

  it.effect('shows the ShrinkImage refusal in place and keeps Use this picture disabled', () =>
    Effect.gen(function* () {
      const s = yield* sheet({ imageSource: null })
      const file = new File([new Uint8Array(300 * 1024)], 'logo.svg', { type: 'image/svg+xml' })
      s.change(Locator.attr('id', 'project-image-photos'), { files: [file] })
        .expectHas(ShrinkImage.make({ path, file }))
        .resolve(ShrinkImage, ProjectImageMessage.Refused({ message: 'Pick a PNG, JPEG, WebP or SVG under 256 KB.' }))
      s.expect(Locator.attr('data-project-image-error')).toHaveText('Pick a PNG, JPEG, WebP or SVG under 256 KB.')
      s.expect(Locator.attr('data-project-image-use')).toBeDisabled()
    }),
  )

  it.effect('refuses a 300 KB SVG (not shrinkable) and a file that is not a picture without drawing anything', () =>
    Effect.gen(function* () {
      const heavy = new File([new Uint8Array(300 * 1024)], 'logo.svg', { type: 'image/svg+xml' })
      const refused = yield* pickedImage(heavy)
      assert.strictEqual(refused._tag, 'Refused')
      assert.include(refused._tag === 'Refused' ? refused.message : '', 'Pick a PNG, JPEG, WebP or SVG under 256 KB')
      const text = yield* pickedImage(new File(['notes'], 'notes.txt', { type: 'text/plain' }))
      assert.strictEqual(text._tag, 'Refused')
    }),
  )

  it.effect('offers Take a photo only on a touch screen (`pointer: coarse`), with the rear camera', () =>
    Effect.gen(function* () {
      const fine = yield* sheet({ imageSource: null })
      fine.expect(choice('camera')).toBeAbsent()
      const original = Object.getOwnPropertyDescriptor(window, 'matchMedia')
      Object.defineProperty(window, 'matchMedia', {
        configurable: true,
        writable: true,
        value: (query: string) => ({ matches: query === '(pointer: coarse)' }),
      })
      const touch = yield* sheet({ imageSource: null })
      if (original === undefined) Reflect.deleteProperty(window, 'matchMedia')
      else Object.defineProperty(window, 'matchMedia', original)
      touch.expect(choice('camera')).toExist()
      touch.expect(Locator.attr('id', 'project-image-camera')).toHaveAttribute('capture', 'environment')
      // Both file inputs stay in the tab order: their rows are labels, which a keyboard cannot reach.
      touch.expect(Locator.inside(Locator.attr('data-project-image-sheet'), Locator.attr('tabindex', '-1'))).toBeAbsent()
    }),
  )

  it.effect('closes with its × and emits Closed', () =>
    Effect.gen(function* () {
      const s = yield* sheet({ imageSource: null })
      s.click(Locator.attr('data-project-image-close')).emitted(ProjectImageSheetEvents.Closed())
    }),
  )
})

describe('page.threads.project.image', () => {
  it('is a human page command that sets the project’s picture through projects.setImage', () => {
    assert.strictEqual(projectImage._tag, 'PageCommand')
    assert.strictEqual(projectImage.id, 'page.threads.project.image')
    assert.strictEqual(projectImage.authority, 'human')
    assert.deepInclude(projectImage.run, { _tag: 'Operation', operation: 'projects.setImage' })
    assert.include(projectImage.description, 'Runs only when the person asked')
  })
})
