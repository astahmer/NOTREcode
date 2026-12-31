import { describe, expect, it } from '@effect/vitest'
import { Effect } from 'effect'
import { TweetLimits } from '../src/contracts.ts'
import { TweetModel } from '../src/tweet-model.ts'

describe('low-contrast UI frame sampling', () => {
  const stride = TweetLimits.videoScanEdge * 3
  const frameSize = stride * TweetLimits.videoScanHeight

  it('detects a pale moving highlight even when the whole-frame score collapses four states to one still', () => {
    const scan = new Uint8Array(4 * frameSize).fill(248)
    for (let frame = 0; frame < 4; frame += 1) {
      const top = frame * frameSize + (4 + frame * 6) * stride
      scan.fill(232, top, top + 3 * stride)
    }
    const frames = TweetModel.scanFrames(scan)
    expect(frames).toHaveLength(4)
    for (const frame of frames.slice(1)) {
      expect(frame.change).toBeGreaterThan(0)
      expect(frame.sharpness).toBeGreaterThan(0)
    }
    expect(TweetModel.selectInformativeFrames(frames, 4)).toHaveLength(1)
  })

  it('keeps a pale panel at the distinctness boundary after a duplicate and a slightly smaller panel', () => {
    const scan = new Uint8Array(4 * frameSize).fill(248)
    // A 16-level change over half the image averages 8. One row less is below the threshold.
    scan.fill(232, 2 * frameSize, 2 * frameSize + frameSize / 2 - stride)
    scan.fill(232, 3 * frameSize, 3 * frameSize + frameSize / 2)
    const frames = TweetModel.scanFrames(scan)
    expect(TweetModel.selectInformativeFrames(frames, 4).map(frame => frame.index)).toEqual([0, 3])
  })
})

describe('tweet URL parsing', () => {
  it.effect('normalizes status links and drops tracking parameters', () =>
    Effect.gen(function* () {
      expect(yield* TweetModel.parseTweetUrl(' https://x.com/preetsuthar17/status/2111694212857266430?ref=share#video ')).toEqual({
        id: '2111694212857266430',
        url: 'https://x.com/i/status/2111694212857266430',
      })
      expect((yield* TweetModel.parseTweetUrl('https://mobile.twitter.com/i/web/status/42')).id).toBe('42')
    }),
  )

  it.effect.each([
    'http://x.com/user/status/123',
    'https://x.com.evil.example/user/status/123',
    'https://example.com/user/status/123',
    'https://x.com/user/likes/123',
    'https://user:pass@x.com/user/status/123',
    'https://x.com:8443/user/status/123',
  ])('rejects unsupported URL %s', url =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(TweetModel.parseTweetUrl(url))
      expect(error.reason).toBe('invalid-url')
      expect(error.hint).toContain('https://x.com/<user>/status/<id>')
    }),
  )
})

describe('tweet video variant selection', () => {
  it.effect('chooses the highest-bitrate MP4 under the bounded download size', () =>
    Effect.gen(function* () {
      const video = {
        duration: 30,
        formats: [
          { url: 'https://video.twimg.com/clip/playlist.m3u8', container: 'm3u8' },
          { url: 'https://video.twimg.com/clip/320.mp4', container: 'mp4', bitrate: 632_000, codec: 'h264' },
          { url: 'https://video.twimg.com/clip/720.mp4', container: 'mp4', bitrate: 2_176_000, codec: 'h264' },
          { url: 'https://video.twimg.com/clip/1080.mp4', container: 'mp4', bitrate: 10_368_000, codec: 'h264' },
        ],
      }
      expect((yield* TweetModel.selectVideoFormat(video)).url).toBe('https://video.twimg.com/clip/720.mp4')
    }),
  )

  it.effect('rejects posts without a size-limited MP4 variant, and videos over 10 minutes', () =>
    Effect.gen(function* () {
      const playlistOnly = yield* Effect.flip(
        TweetModel.selectVideoFormat({ duration: 30, formats: [{ url: 'https://video.twimg.com/clip/playlist.m3u8', container: 'm3u8' }] }),
      )
      expect(playlistOnly.message).toContain('No size-limited MP4 video variant')
      const long = yield* Effect.flip(TweetModel.selectVideoFormat({ duration: 601, formats: [] }))
      expect(long.message).toContain('longer than 10 minutes')
    }),
  )

  it('trusts only https URLs on the exact media host, with no port or credentials', () => {
    expect(TweetModel.trustedMediaUrl('https://pbs.twimg.com/media/a.jpg', 'pbs.twimg.com')?.href).toBe('https://pbs.twimg.com/media/a.jpg')
    for (const url of [
      'http://pbs.twimg.com/a.jpg',
      'https://pbs.twimg.com.evil.example/a.jpg',
      'https://pbs.twimg.com:444/a.jpg',
      'https://u@pbs.twimg.com/a.jpg',
      'not a url',
    ])
      expect(TweetModel.trustedMediaUrl(url, 'pbs.twimg.com')).toBeUndefined()
  })
})
