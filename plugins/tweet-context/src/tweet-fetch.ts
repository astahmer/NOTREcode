import type { Kernel } from '@notrecode/kernel/kernel-service'
import { Clock, Duration, Effect, FileSystem, Option, Path, Result, Schema, Stream, type Types } from 'effect'
import { FetchHttpClient, HttpClient, HttpClientRequest, type HttpClientResponse } from 'effect/http'
import { Bytes } from './bytes.ts'
import { type Post, type StoredImage, type TweetContext, TweetContextFailed, type TweetContextInput, TweetLimits } from './contracts.ts'
import type { FrameSampler, FrameSamplingFailed } from './frame-sampler.ts'
import { type ImagesUnavailable, storeImages } from './images.ts'
import {
  FxPost,
  FxThreadResponse,
  type FxVideo,
  ImageMediaType,
  type MediaItem,
  QuoteTombstone,
  type TweetReference,
  TweetModel,
  VideoUnavailable,
} from './tweet-model.ts'

/**
 * Public X post context through FxEmbed: text, quote, same-author thread, photos and sampled video stills, within fixed
 * budgets. Ported from `@dshfiles/tweet-context` 0.1.0 `src/tweet-context.ts` (MIT); images go to `artifacts.put`.
 */

const API_TIMEOUT = Duration.seconds(15)
const MEDIA_TIMEOUT = Duration.seconds(30)
const MEDIA_BUDGET_MILLIS = 100_000
const decodeJson = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown))
const decodeThreadResponse = Schema.decodeUnknownEffect(FxThreadResponse)
const decodeQuotedPost = Schema.decodeUnknownResult(FxPost)
const decodeTombstone = Schema.decodeUnknownResult(QuoteTombstone)
const decodeImageMediaType = Schema.decodeUnknownResult(ImageMediaType)
const utf8 = new TextDecoder('utf-8', { fatal: true })

const photoProblems = {
  'unsupported-url': 'The post service returned an unsupported photo URL.',
  unreachable: 'Could not fetch the X photo from pbs.twimg.com.',
  'invalid-redirect': 'The photo host returned an invalid redirect.',
  'too-many-redirects': 'The photo host redirected too many times.',
  'unsupported-type': 'The X photo response was not a supported image.',
  'too-large': 'The X photo exceeds the 10 MB download limit.',
  empty: 'The X photo response was empty.',
} as const

const openInBrowser = 'Open the post in a browser to see it'
const photoHints = {
  'unsupported-url': `${openInBrowser}; only photos on pbs.twimg.com are downloaded.`,
  unreachable: 'Check the network connection and retry.',
  'invalid-redirect': `Retry later, or ${openInBrowser.toLowerCase()}.`,
  'too-many-redirects': `Retry later, or ${openInBrowser.toLowerCase()}.`,
  'http-status': `Retry in a minute; if it persists, ${openInBrowser.toLowerCase()}.`,
  'unsupported-type': `${openInBrowser}; only PNG, JPEG, WebP and GIF photos are read.`,
  'too-large': `${openInBrowser}; photos over 10 MB are not downloaded.`,
  empty: `Retry; if it persists, ${openInBrowser.toLowerCase()}.`,
} satisfies Record<keyof typeof photoProblems | 'http-status', string>

class PhotoUnavailable extends Schema.TaggedError<PhotoUnavailable>()('PhotoUnavailable', {
  reason: Schema.Literals([
    'unsupported-url',
    'unreachable',
    'invalid-redirect',
    'too-many-redirects',
    'http-status',
    'unsupported-type',
    'too-large',
    'empty',
  ]),
  status: Schema.optionalKey(Schema.Int),
  hint: Schema.String,
}) {
  static readonly of = (reason: keyof typeof photoHints, status?: number) =>
    status === undefined ? new PhotoUnavailable({ reason, hint: photoHints[reason] }) : new PhotoUnavailable({ reason, status, hint: photoHints[reason] })

  override get message(): string {
    if (this.reason === 'http-status') return `X photo download failed (HTTP ${String(this.status)}).`
    return photoProblems[this.reason]
  }
}

const videoProblem = (reason: 'unsupported-url' | 'unreachable' | 'not-mp4' | 'too-large' | 'empty' | 'temp-directory', status?: number) =>
  new VideoUnavailable({
    message:
      status !== undefined
        ? `X video download failed (HTTP ${String(status)}).`
        : {
            'unsupported-url': 'The post service returned an unsupported video URL.',
            unreachable: 'Could not fetch the X video from video.twimg.com.',
            'not-mp4': 'The X video response was not an MP4 file.',
            'too-large': 'The X video exceeds the 25 MB download limit.',
            empty: 'The X video response was empty.',
            'temp-directory': 'Could not prepare a private temporary folder for the X video.',
          }[reason],
    hint: {
      'unsupported-url': `${openInBrowser}; only videos on video.twimg.com are downloaded.`,
      unreachable: 'Check the network connection and retry.',
      'not-mp4': `${openInBrowser}; only MP4 videos are sampled.`,
      'too-large': 'Download the video and read a trimmed clip of it with animations.frames.',
      empty: `Retry; if it persists, ${openInBrowser.toLowerCase()}.`,
      'temp-directory': 'Retry; if it persists, check free space and permissions in the temporary folder.',
    }[reason],
  })

type MediaError = PhotoUnavailable | VideoUnavailable | FrameSamplingFailed | ImagesUnavailable

const contentType = (response: HttpClientResponse.HttpClientResponse) => response.headers['content-type']?.split(';')[0]?.trim().toLowerCase()

const isRedirect = (response: HttpClientResponse.HttpClientResponse) => response.status >= 300 && response.status < 400

/** A post while its media is processed in order; it becomes a `Post` as is. */
interface PostDraft {
  readonly url: string
  readonly author: Post['author']
  postedAt?: string
  readonly text: string
  readonly photos: Array<Post['photos'][number]>
  readonly videos: Array<Post['videos'][number]>
  readonly warnings: Array<string>
}

type PhotoItem = Extract<MediaItem, { kind: 'photo' }>['photo']

export const makeTweetFetch = Effect.fn('tweet context make fetch')(function* (input: { readonly sampleFrames: FrameSampler }) {
  const http = yield* HttpClient.HttpClient
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path

  /** A media host request: redirects come back to us (never followed by fetch) so every hop is checked against the trusted host. */
  const requestMedia = (url: URL, accept: string) =>
    http.execute(HttpClientRequest.get(url, { headers: { accept } })).pipe(Effect.provideService(FetchHttpClient.RequestInit, { redirect: 'manual' }))

  const fetchPost = Effect.fn('tweet context fetch post', { kind: 'client', attributes: { 'server.address': 'api.fxtwitter.com' } })(
    function* (tweet: TweetReference) {
      const response = yield* http
        .execute(HttpClientRequest.get(`https://api.fxtwitter.com/2/thread/${tweet.id}`, { headers: { accept: 'application/json' } }))
        .pipe(
          Effect.provideService(FetchHttpClient.RequestInit, { redirect: 'error' }),
          Effect.mapError(() => TweetContextFailed.of('unreachable')),
        )
      yield* Effect.annotateCurrentSpan({ 'http.response.status_code': response.status })
      if (response.status < 200 || response.status >= 300) return yield* TweetContextFailed.of('http-status', response.status)
      const body = yield* Bytes.bounded({
        stream: response.stream,
        maxBytes: TweetLimits.maxApiResponseBytes,
        onOverflow: () => TweetContextFailed.of('unreadable'),
      }).pipe(Effect.catchTag('HttpClientError', () => Effect.fail(TweetContextFailed.of('unreadable'))))
      const text = Result.try({ try: () => utf8.decode(body), catch: () => TweetContextFailed.of('unreadable') })
      if (Result.isFailure(text)) return yield* text.failure
      const json = yield* decodeJson(text.success).pipe(Effect.mapError(() => TweetContextFailed.of('unreadable')))
      const payload = yield* decodeThreadResponse(json).pipe(Effect.mapError(() => TweetContextFailed.of('unsupported')))
      if (payload.code !== 200) return yield* TweetContextFailed.of('unsupported')

      return { status: payload.status, thread: payload.thread ?? [] }
    },
    Effect.timeoutOrElse({ duration: API_TIMEOUT, orElse: () => Effect.fail(TweetContextFailed.of('unreachable')) }),
  )

  const photoResponse = Effect.fnUntraced(function* (rawUrl: string) {
    let url = TweetModel.trustedMediaUrl(rawUrl, 'pbs.twimg.com')
    for (let redirects = 0; redirects <= TweetLimits.maxRedirects; redirects += 1) {
      if (url === undefined) return yield* PhotoUnavailable.of('unsupported-url')
      const response = yield* requestMedia(url, 'image/jpeg,image/png,image/webp,image/gif').pipe(Effect.mapError(() => PhotoUnavailable.of('unreachable')))
      if (!isRedirect(response)) return response
      const location = response.headers['location']
      if (location === undefined) return yield* PhotoUnavailable.of('invalid-redirect')
      url = TweetModel.trustedMediaUrl(new URL(location, url).href, 'pbs.twimg.com')
    }
    return yield* PhotoUnavailable.of('too-many-redirects')
  })

  const downloadPhoto = Effect.fn('tweet context download photo', { kind: 'client', attributes: { 'server.address': 'pbs.twimg.com' } })(
    function* (rawUrl: string) {
      const response = yield* photoResponse(rawUrl)
      if (response.status < 200 || response.status >= 300) return yield* PhotoUnavailable.of('http-status', response.status)
      const mediaType = decodeImageMediaType(contentType(response))
      if (Result.isFailure(mediaType)) return yield* PhotoUnavailable.of('unsupported-type')
      const data = yield* Bytes.bounded({
        stream: response.stream,
        maxBytes: TweetLimits.maxPhotoBytes,
        onOverflow: () => PhotoUnavailable.of('too-large'),
      }).pipe(Effect.catchTag('HttpClientError', () => Effect.fail(PhotoUnavailable.of('unreachable'))))
      if (data.byteLength === 0) return yield* PhotoUnavailable.of('empty')

      return { data, mediaType: mediaType.success }
    },
    Effect.timeoutOrElse({ duration: MEDIA_TIMEOUT, orElse: () => Effect.fail(PhotoUnavailable.of('unreachable')) }),
  )

  const videoResponse = Effect.fnUntraced(function* (start: URL) {
    let url: URL | undefined = start
    for (let redirects = 0; redirects <= TweetLimits.maxRedirects; redirects += 1) {
      if (url === undefined) return yield* videoProblem('unreachable')
      const response = yield* requestMedia(url, 'video/mp4').pipe(Effect.mapError(() => videoProblem('unreachable')))
      if (!isRedirect(response)) return response
      const location = response.headers['location']
      if (location === undefined) return yield* videoProblem('unreachable')
      url = TweetModel.trustedMediaUrl(new URL(location, url).href, 'video.twimg.com')
    }
    return yield* videoProblem('unreachable')
  })

  const downloadVideo = Effect.fn('tweet context download video', { kind: 'client', attributes: { 'server.address': 'video.twimg.com' } })(
    function* (request: { readonly url: URL; readonly path: string }) {
      const response = yield* videoResponse(request.url)
      if (response.status < 200 || response.status >= 300) return yield* videoProblem('unreachable', response.status)
      if (contentType(response) !== 'video/mp4') return yield* videoProblem('not-mp4')
      const declared = Number(response.headers['content-length'] ?? '0')
      if (!Number.isInteger(declared) || declared < 0 || declared > TweetLimits.maxVideoBytes) return yield* videoProblem('too-large')
      let received = 0
      const counted = Stream.mapEffect(response.stream, chunk => {
        received += chunk.byteLength
        return received > TweetLimits.maxVideoBytes ? Effect.fail(videoProblem('too-large')) : Effect.succeed(chunk)
      })
      yield* Stream.run(counted, fs.sink(request.path, { flag: 'wx' })).pipe(
        Effect.catchTags({
          HttpClientError: () => Effect.fail(videoProblem('unreachable')),
          PlatformError: () => Effect.fail(videoProblem('unreachable')),
        }),
      )
      yield* Effect.annotateCurrentSpan({ 'http.response.body.size': received })
      if (received === 0) return yield* videoProblem('empty')
    },
    Effect.timeoutOrElse({ duration: MEDIA_TIMEOUT, orElse: () => Effect.fail(videoProblem('unreachable')) }),
  )

  const sampleVideo = Effect.fn('tweet context sample video')(function* (request: {
    readonly video: FxVideo
    readonly postId: string
    readonly maxFrames: number
    readonly startSeconds: number | undefined
    readonly endSeconds: number | undefined
  }) {
    const format = yield* TweetModel.selectVideoFormat(request.video)
    const url = TweetModel.trustedMediaUrl(format.url, 'video.twimg.com')
    if (url === undefined) return yield* videoProblem('unsupported-url')
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-tweet-context-' }).pipe(Effect.mapError(() => videoProblem('temp-directory')))
    const frameDirectory = path.join(directory, 'frames')
    const videoPath = path.join(directory, 'post.mp4')
    yield* fs.makeDirectory(frameDirectory).pipe(Effect.mapError(() => videoProblem('temp-directory')))
    yield* downloadVideo({ url, path: videoPath })
    const sampled = yield* input.sampleFrames({
      videoPath,
      frameDirectory,
      durationSeconds: request.video.duration,
      maxFrames: request.maxFrames,
      startSeconds: request.startSeconds,
      endSeconds: request.endSeconds,
    })
    const stored = yield* storeImages(
      sampled.map((frame, index) => ({
        data: frame.data,
        mediaType: 'image/jpeg',
        name: `tweet-${request.postId}-frame-${String(index + 1).padStart(2, '0')}.jpg`,
      })),
    )

    return {
      stored,
      video: {
        durationSeconds: request.video.duration,
        frames: sampled.flatMap((frame, index) => {
          const image = stored[index]
          return image === undefined ? [] : [{ atSeconds: frame.atSeconds, image: image.uri }]
        }),
      },
    }
  }, Effect.scoped)

  const sameAuthorFollowUps = (request: { readonly post: FxPost; readonly thread: ReadonlyArray<FxPost>; readonly tweetId: string }) => {
    const seen = new Set([request.tweetId])
    return request.thread.filter(threadPost => {
      const sameAuthor =
        request.post.author.id !== undefined && threadPost.author.id !== undefined
          ? request.post.author.id === threadPost.author.id
          : request.post.author.screen_name.toLowerCase() === threadPost.author.screen_name.toLowerCase()
      if (threadPost.id === undefined || seen.has(threadPost.id) || !sameAuthor) return false
      seen.add(threadPost.id)
      return true
    })
  }

  const fetchContext = Effect.fnUntraced(function* (request: TweetContextInput) {
    if (request.startSeconds !== undefined && request.endSeconds !== undefined && request.startSeconds >= request.endSeconds)
      return yield* TweetContextFailed.of('invalid-window')
    const tweet = yield* TweetModel.parseTweetUrl(request.url)
    const fetched = yield* fetchPost(tweet)
    const post = fetched.status
    const quoted = post.quote === undefined || post.quote === null ? undefined : decodeQuotedPost(post.quote)
    const quotedPost = quoted !== undefined && Result.isSuccess(quoted) && quoted.success.id !== undefined ? quoted.success : undefined
    const followUps = sameAuthorFollowUps({ post, thread: fetched.thread, tweetId: tweet.id })
    const posts = [
      { post, id: tweet.id },
      ...(quotedPost?.id === undefined ? [] : [{ post: quotedPost, id: quotedPost.id }]),
      ...followUps.slice(0, TweetLimits.maxThreadPosts).flatMap(threadPost => (threadPost.id === undefined ? [] : [{ post: threadPost, id: threadPost.id }])),
    ]
    const allMedia = posts.map(item => TweetModel.postMedia(item.post))
    const videoDemands = allMedia
      .flat()
      .slice(0, TweetLimits.maxMediaItems)
      .flatMap(item =>
        item.kind === 'video'
          ? [
              Math.min(
                TweetLimits.maxVideoFrames,
                Math.max(1, Math.ceil(Math.min(item.video.duration, TweetLimits.maxVideoWindowSeconds) * TweetLimits.videoScanFps)),
              ),
            ]
          : [],
      )
    const deadline = (yield* Clock.currentTimeMillis) + MEDIA_BUDGET_MILLIS
    const images: Array<StoredImage> = []
    let remainingMedia: number = TweetLimits.maxMediaItems
    let remainingFrames = Math.min(TweetLimits.maxVideoFrames, Math.max(0, Math.floor(request.maxFrames ?? TweetLimits.defaultVideoFrames)))

    const photoWork = Effect.fnUntraced(function* (work: { readonly photo: PhotoItem; readonly id: string; readonly output: PostDraft }) {
      const photo = yield* downloadPhoto(work.photo.url)
      const extension = photo.mediaType.split('/')[1] ?? 'jpg'
      const [image] = yield* storeImages([
        { ...photo, name: `tweet-${work.id}-photo-${String(work.output.photos.length + 1)}.${extension === 'jpeg' ? 'jpg' : extension}` },
      ])
      if (image === undefined) return yield* PhotoUnavailable.of('empty')
      images.push(image)
      const photoEntry: Types.Mutable<Post['photos'][number]> = { image: image.uri }
      if (work.photo.altText !== undefined) photoEntry.altText = TweetModel.limitedText(work.photo.altText)
      work.output.photos.push(photoEntry)
    })

    const videoWork = Effect.fnUntraced(function* (work: { readonly video: FxVideo; readonly id: string; readonly output: PostDraft }) {
      const demand = videoDemands.shift() ?? 1
      const share = Math.floor(remainingFrames / (videoDemands.length + 1))
      const reserved = videoDemands.reduce((total, futureDemand) => total + Math.min(futureDemand, Math.max(1, share)), 0)
      const frameBudget = Math.min(demand, Math.max(1, remainingFrames - reserved))
      if (remainingFrames <= 0) {
        work.output.warnings.push('Video frame budget exhausted.')
        return
      }
      const sampled = yield* sampleVideo({
        video: work.video,
        postId: work.id,
        maxFrames: frameBudget,
        startSeconds: request.startSeconds,
        endSeconds: request.endSeconds,
      })
      remainingFrames -= sampled.video.frames.length
      images.push(...sampled.stored)
      work.output.videos.push(sampled.video)
    })

    /** One media item within the shared 100 s budget; `None` means the budget ran out while it was running. */
    const processMedia = (work: { readonly media: Exclude<MediaItem, { kind: 'unsupported' }>; readonly id: string; readonly output: PostDraft }) =>
      Effect.gen(function* () {
        const remaining = deadline - (yield* Clock.currentTimeMillis)
        const job: Effect.Effect<void, MediaError, Kernel> =
          work.media.kind === 'photo'
            ? photoWork({ photo: work.media.photo, id: work.id, output: work.output })
            : videoWork({ video: work.media.video, id: work.id, output: work.output })
        const label = work.media.kind === 'photo' ? 'Photo' : 'Video'
        return yield* job.pipe(
          Effect.catch(error => Effect.sync(() => work.output.warnings.push(`${label} unavailable: ${error.message}`))),
          Effect.timeoutOption(Duration.millis(Math.max(0, remaining))),
        )
      })

    const outputs: Array<PostDraft> = []
    for (const [postIndex, item] of posts.entries()) {
      const output: PostDraft = {
        url: `https://x.com/i/status/${item.id}`,
        author: { name: item.post.author.name || item.post.author.screen_name, username: item.post.author.screen_name },
        text: TweetModel.limitedText(item.post.text),
        photos: [],
        videos: [],
        warnings: [],
      }
      if (item.post.created_at !== undefined) output.postedAt = item.post.created_at
      // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- media items share one ordered item, frame and time budget.
      for (const media of allMedia[postIndex] ?? []) {
        if (remainingMedia <= 0) {
          output.warnings.push(`Media limit of ${String(TweetLimits.maxMediaItems)} items reached.`)
          break
        }
        if ((yield* Clock.currentTimeMillis) >= deadline) {
          output.warnings.push('Media processing time limit reached.')
          break
        }
        remainingMedia -= 1
        if (media.kind === 'unsupported') {
          output.warnings.push('Unsupported media item was not retrieved.')
          continue
        }
        const finished = yield* processMedia({ media, id: item.id, output })
        if (Option.isNone(finished)) {
          output.warnings.push('Media processing time limit reached.')
          break
        }
      }
      outputs.push(output)
    }
    const [primary] = outputs
    if (primary === undefined) return yield* TweetContextFailed.of('unsupported')

    const quoteOutput = quotedPost === undefined ? undefined : outputs[1]
    const quoteUnavailable =
      quoted !== undefined && quotedPost === undefined
        ? Result.match(decodeTombstone(post.quote), {
            onSuccess: tombstone => tombstone.message ?? tombstone.reason ?? 'Unavailable',
            onFailure: () => 'Unsupported quoted post',
          })
        : undefined
    const result: Types.Mutable<TweetContext> = { post: primary, threadPosts: outputs.slice(quotedPost === undefined ? 1 : 2), images, untrusted: true }
    if (quoteOutput !== undefined) result.quote = quoteOutput
    if (quoteUnavailable !== undefined) result.quoteUnavailable = quoteUnavailable
    if (followUps.length > TweetLimits.maxThreadPosts)
      result.threadWarning = `Thread was truncated to ${String(TweetLimits.maxThreadPosts)} same-author follow-up posts.`
    return result
  })

  return Effect.fn('tweet context fetch')(function* (request: TweetContextInput) {
    const output = yield* fetchContext(request)
    yield* Effect.annotateCurrentSpan({ 'tweet_context.posts': 1 + output.threadPosts.length, 'tweet_context.images': output.images.length })

    return output
  })
})
