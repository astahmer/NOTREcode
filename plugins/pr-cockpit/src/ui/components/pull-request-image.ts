import { Mount, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Effect, Queue, Schema, Stream } from 'effect'
import { PullRequestTarget } from '../../domain/pull-request-target.ts'
import { PullRequestImageText } from '../../domain/pull-request-image.ts'
import { css } from '@notrecode/design/css'
import { DrawnImage, DrawPullRequestImage } from './draw-pull-request-image.ts'
import { dependsOnScheme, imageAddressIn, ImageSource, PageScheme } from './image-sources.ts'

const styles = {
  link: css.class({ color: 'accent-ink', textUnderlineOffset: '3px' }),
  image: css.class({ maxWidth: '100%', height: 'auto', verticalAlign: 'middle' }),
}

export const PullRequestImageMessage = UiSchema.TaggedEnum({
  ReceivedPageScheme: { scheme: PageScheme },
  CompletedDrawImage: { address: Schema.String, drawn: Schema.NullOr(DrawnImage) },
  FailedShowImage: {},
})
export type PullRequestImageMessage = typeof PullRequestImageMessage.Type

const readPageScheme = (): PageScheme => (document.documentElement.dataset['scheme'] === 'dark' ? 'dark' : 'light')

const receivedPageScheme = () => PullRequestImageMessage.ReceivedPageScheme({ scheme: readPageScheme() })

const pageSchemes = () =>
  Stream.callback<PullRequestImageMessage>(queue =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const observer = new MutationObserver(() => Queue.offerUnsafe(queue, receivedPageScheme()))
        observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-scheme'] })
        Queue.offerUnsafe(queue, receivedPageScheme())
        return observer
      }),
      observer => Effect.sync(() => observer.disconnect()),
    ),
  )

export const PullRequestImageProps = Schema.Struct({
  pullRequest: PullRequestTarget,
  imageText: PullRequestImageText,
  sources: Schema.Array(ImageSource),
  address: Schema.String,
  alt: Schema.String,
  width: Schema.NullOr(Schema.String),
  height: Schema.NullOr(Schema.String),
  inLink: Schema.Boolean,
})
export type PullRequestImageProps = typeof PullRequestImageProps.Type

const PullRequestImageDef = Html.component({
  name: 'PullRequestImage',
  props: PullRequestImageProps,
  model: Schema.Struct({
    scheme: Schema.NullOr(PageScheme),
    drawn: Schema.NullOr(Schema.Struct({ address: Schema.String, image: DrawnImage })),
  }),
  message: PullRequestImageMessage,
})

export const PullRequestImageView = PullRequestImageDef.make({
  init: $ => $.set({ scheme: null, drawn: null }),
  subscriptions: $ => (dependsOnScheme($.props) ? [Subscription.make('page-scheme', null, pageSchemes)] : []),
  update: {
    ReceivedPageScheme: ($, { scheme }) => (scheme === $.model.scheme ? $.model : $.evolve({ scheme, drawn: null })),
    CompletedDrawImage: ($, { address, drawn }) => $.evolve({ drawn: drawn === null ? null : { address, image: drawn } }),
    FailedShowImage: $ => $.evolve({ drawn: null }),
  },
  view: (h, model) => {
    const { props } = h
    const alt = props.alt.trim() === '' ? 'Image' : props.alt
    const known = model.scheme !== null || !dependsOnScheme(props)
    const address = imageAddressIn(model.scheme ?? 'light', props)
    const drawn = model.drawn?.address === address ? model.drawn.image : null
    const shown =
      drawn === null
        ? alt
        : h.img
            .class(styles.image)
            .attr('src', drawn.url)
            .attr('alt', alt)
            .attr('width', drawn.width ?? undefined)
            .on('error', PullRequestImageMessage.FailedShowImage())
    const place = h.span.key(known ? address : 'scheme-unknown').attr('data-pr-image', drawn === null ? 'text' : 'drawn')
    const { pullRequest, imageText, width, height } = props
    return (
      known
        ? place.onMount(
            DrawPullRequestImage({
              pullRequest,
              imageText,
              address,
              width,
              height,
            }).pipe(Mount.map(image => PullRequestImageMessage.CompletedDrawImage({ address, drawn: image }))),
          )
        : place
    ).children(props.inLink ? shown : h.a.class(styles.link).attr('href', address).attr('target', '_blank').attr('rel', 'noreferrer').children(shown))
  },
})
