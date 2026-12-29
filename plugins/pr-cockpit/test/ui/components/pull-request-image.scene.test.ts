import '../../support/no-network.ts'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { makePullRequestTarget } from '../../support/pull-request-fixtures.ts'
import { DrawPullRequestImage } from '../../../src/ui/components/draw-pull-request-image.ts'
import { PullRequestImageMessage, PullRequestImageView } from '../../../src/ui/components/pull-request-image.ts'
import type { PullRequestImageProps } from '../../../src/ui/components/pull-request-image.ts'

const light = 'https://example.com/light.png'
const dark = 'https://example.com/dark.png'
const props: PullRequestImageProps = {
  pullRequest: makePullRequestTarget(7),
  imageText: { _tag: 'Remark', id: 'IC_1' },
  sources: [],
  address: light,
  alt: 'The queue',
  width: null,
  height: null,
  inLink: false,
}
const drawing = (address: string) => DrawPullRequestImage({ pullRequest: props.pullRequest, imageText: props.imageText, address, width: null, height: null })
const image = Locator.tag('img')
const link = Locator.tag('a')

describe('PullRequestImageView', () => {
  it.effect('keeps the alternative text until the image is ready, then shows it in the link to the original', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(PullRequestImageView, props)
      s.expectMount(drawing(light)).expect(image).toBeAbsent().expect(link).toHaveText('The queue')
      s.mounted(DrawPullRequestImage, { url: 'blob:1', width: '64' })
        .expect(Locator.inside(link, image))
        .toHaveAttribute('src', 'blob:1')
        .expect(image)
        .toHaveAttribute('alt', 'The queue')
        .expect(image)
        .toHaveAttribute('width', '64')
        .expect(link)
        .toHaveAttribute('href', light)
    }),
  )

  it.effect('keeps the alternative text, or a short label, for an image that is missing or fails to show', () =>
    Effect.gen(function* () {
      const missing = yield* HtmlScene.make(PullRequestImageView, { ...props, alt: ' ' })
      missing.mounted(DrawPullRequestImage, null).expect(image).toBeAbsent().expect(link).toHaveText('Image')

      const failing = yield* HtmlScene.make(PullRequestImageView, props)
      failing.mounted(DrawPullRequestImage, { url: 'blob:1', width: null }).fire(image, 'error').expect(image).toBeAbsent().expect(link).toHaveText('The queue')
    }),
  )

  it.effect('draws the picture made for the theme, and never the other one’s in its place', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(PullRequestImageView, { ...props, sources: [{ scheme: 'dark', address: dark }] })
      s.subscription('page-scheme:null', PullRequestImageMessage.ReceivedPageScheme({ scheme: 'dark' })).expectMount(drawing(dark))
      s.mounted(DrawPullRequestImage, { url: 'blob:dark', width: null }).expect(image).toHaveAttribute('src', 'blob:dark')
      s.subscription('page-scheme:null', PullRequestImageMessage.ReceivedPageScheme({ scheme: 'light' }))
        .expectMount(drawing(light))
        .expect(image)
        .toBeAbsent()
      s.mounted(DrawPullRequestImage, { url: 'blob:light', width: null }).expect(image).toHaveAttribute('src', 'blob:light')
    }),
  )

  it.effect('never shows again an image freed by a change of theme, and keeps the one shown without a change', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(PullRequestImageView, { ...props, sources: [{ scheme: 'dark', address: dark }] })
      const receive = (scheme: 'light' | 'dark') => s.subscription('page-scheme:null', PullRequestImageMessage.ReceivedPageScheme({ scheme }))
      receive('light').mounted(DrawPullRequestImage, { url: 'blob:light', width: null })
      receive('light').expect(image).toHaveAttribute('src', 'blob:light')
      receive('dark').expectMount(drawing(dark))
      receive('light').expectMount(drawing(light)).expect(image).toBeAbsent()
      s.mounted(DrawPullRequestImage, { url: 'blob:light-again', width: null }).expect(image).toHaveAttribute('src', 'blob:light-again')
    }),
  )
})
