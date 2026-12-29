import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { Effect, Fiber, Stream } from 'effect'
import { ForgeHost } from '../../../src/domain/forge-repository.ts'
import { makePullRequestTarget } from '../../support/pull-request-fixtures.ts'
import {
  changedImageEntryOf,
  changedImagesKeyOf,
  changedImageUnavailableSentence,
  changedImageUrlLifetime,
  drawnImageUrlsOf,
  forgetChangedImages,
  formatByteSize,
  imageSizeLabel,
  initialChangedImagesState,
  receiveChangedImageDrawn,
  receiveChangedImageFailure,
  receiveChangedImageOutput,
  startChangedImageRead,
} from '../../../src/ui/pull-request-detail/changed-images-state.ts'

const image = (byteSize: number) => ({ _tag: 'Image' as const, mediaType: 'image/png' as const, bytes: new Uint8Array(byteSize), byteSize })

describe('changed images state', () => {
  it('reads nothing before a press, keeps images for the same diff, and forgets them for another', () => {
    expect(changedImageEntryOf(initialChangedImagesState, 'all:b', 'a.png')).toBeUndefined()
    const started = startChangedImageRead(initialChangedImagesState, 'all:b', 'a.png')
    expect(changedImageEntryOf(started, 'all:b', 'a.png')).toEqual({ _tag: 'Reading' })
    const failed = receiveChangedImageFailure(started, 'all:b', 'a.png', 'NOTREcode is not reachable')
    expect(changedImageEntryOf(failed, 'all:b', 'a.png')).toEqual({ _tag: 'Failed', message: 'NOTREcode is not reachable' })
    const retried = startChangedImageRead(failed, 'all:b', 'a.png')
    const loaded = receiveChangedImageOutput(retried, 'all:b', 'a.png', {
      _tag: 'Found',
      before: { _tag: 'Absent' },
      after: image(3),
    })
    expect(changedImageEntryOf(loaded, 'all:b', 'a.png')).toEqual({
      _tag: 'Loaded',
      before: { _tag: 'Absent' },
      after: image(3),
      drawn: {},
    })
    expect(changedImageEntryOf(loaded, 'all:c', 'a.png')).toBeUndefined()
    expect(startChangedImageRead(loaded, 'all:c', 'a.png').entries['a.png']).toEqual({ _tag: 'Reading' })
    expect(startChangedImageRead(loaded, 'all:c', 'a.png').entries).not.toHaveProperty('other')
  })

  it('keeps a top-level read failure as the failure message and ignores answers for an old diff', () => {
    const started = startChangedImageRead(initialChangedImagesState, 'all:b', 'a.png')
    const failed = receiveChangedImageOutput(started, 'all:b', 'a.png', {
      _tag: 'ForgeRequestFailed',
      host: ForgeHost.make('github.com'),
      forgeName: 'GitHub',
      message: 'answered 502',
    })
    expect(changedImageEntryOf(failed, 'all:b', 'a.png')).toEqual({ _tag: 'Failed', message: 'GitHub could not be read: answered 502' })
    expect(receiveChangedImageOutput(started, 'all:c', 'a.png', { _tag: 'Found', before: { _tag: 'Absent' }, after: { _tag: 'Absent' } })).toBe(started)
  })

  it('records drawn dimensions per side and keeps a drawn null as a failed decode', () => {
    const loaded = receiveChangedImageOutput(startChangedImageRead(initialChangedImagesState, 'all:b', 'a.png'), 'all:b', 'a.png', {
      _tag: 'Found',
      before: image(1),
      after: image(2),
    })
    const drawn = receiveChangedImageDrawn(loaded, 'all:b', 'a.png', 'before', { url: 'blob:before', width: 640, height: 480 })
    expect(changedImageEntryOf(drawn, 'all:b', 'a.png')).toMatchObject({ drawn: { before: { url: 'blob:before', width: 640, height: 480 } } })
    const failed = receiveChangedImageDrawn(drawn, 'all:b', 'a.png', 'after', null)
    expect(changedImageEntryOf(failed, 'all:b', 'a.png')).toMatchObject({ drawn: { after: null } })
    expect(receiveChangedImageDrawn(loaded, 'all:c', 'a.png', 'before', null)).toBe(loaded)
  })

  it('names the diff key by pull request, base branch and commits, so another pull request or base never shares it', () => {
    const target = makePullRequestTarget(7)
    const otherTarget = makePullRequestTarget(8)
    const all = { _tag: 'AllChanges' as const, headSha: 'b'.repeat(40) }
    const one = { _tag: 'OneCommit' as const, sha: 'b'.repeat(40), parentSha: 'a'.repeat(40) }
    const root = { _tag: 'OneCommit' as const, sha: 'b'.repeat(40), parentSha: null }
    expect(changedImagesKeyOf(target, all, 'main')).toContain('github.com/octo-org/octo-repo#7|main|all:')
    expect(changedImagesKeyOf(target, all, 'main')).toBe(`github.com/octo-org/octo-repo#7|main|all:${'b'.repeat(40)}`)
    expect(changedImagesKeyOf(target, { _tag: 'AllChanges', headSha: null }, null)).toBe('github.com/octo-org/octo-repo#7||all:')
    expect(changedImagesKeyOf(target, one, 'main')).toBe(`github.com/octo-org/octo-repo#7|main|commit:${'b'.repeat(40)}:${'a'.repeat(40)}`)
    expect(changedImagesKeyOf(target, root, 'main')).toBe(`github.com/octo-org/octo-repo#7|main|commit:${'b'.repeat(40)}:`)
    expect(changedImagesKeyOf(target, all, 'main')).not.toBe(changedImagesKeyOf(otherTarget, all, 'main'))
    expect(changedImagesKeyOf(target, all, 'main')).not.toBe(changedImagesKeyOf(target, all, 'release'))
    expect(changedImagesKeyOf(target, all, 'main')).not.toBe(changedImagesKeyOf(target, one, 'main'))

    const firstKey = changedImagesKeyOf(target, all, 'main')
    const secondKey = changedImagesKeyOf(otherTarget, all, 'main')
    const firstStarted = startChangedImageRead(initialChangedImagesState, firstKey, 'a.png')
    const secondStarted = startChangedImageRead(initialChangedImagesState, secondKey, 'a.png')
    expect(receiveChangedImageOutput(secondStarted, firstKey, 'a.png', { _tag: 'Found', before: { _tag: 'Absent' }, after: image(1) })).toBe(secondStarted)
    expect(receiveChangedImageDrawn(firstStarted, firstKey, 'a.png', 'before', { url: 'blob:first', width: 1, height: 1 }).entries['a.png']).toMatchObject({
      _tag: 'Reading',
    })
  })

  it('releases drawn object URLs when an entry is dropped or read again, and lists the active ones', () => {
    const original = URL.revokeObjectURL
    const revoked: Array<string> = []
    URL.revokeObjectURL = (url: string) => {
      revoked.push(url)
    }
    try {
      const started = startChangedImageRead(initialChangedImagesState, 'all:b', 'a.png')
      const loaded = receiveChangedImageOutput(started, 'all:b', 'a.png', { _tag: 'Found', before: image(1), after: image(2) })
      const drawn = receiveChangedImageDrawn(
        receiveChangedImageDrawn(loaded, 'all:b', 'a.png', 'before', { url: 'blob:before', width: 24, height: 16 }),
        'all:b',
        'a.png',
        'after',
        { url: 'blob:after', width: 32, height: 20 },
      )
      expect(drawnImageUrlsOf(drawn)).toEqual(['blob:before', 'blob:after'])
      expect(revoked).toEqual([])

      startChangedImageRead(drawn, 'all:b', 'a.png')
      expect(revoked).toEqual(['blob:before', 'blob:after'])

      revoked.length = 0
      const two = receiveChangedImageDrawn(
        receiveChangedImageDrawn(
          receiveChangedImageOutput(startChangedImageRead(initialChangedImagesState, 'all:b', 'a.png'), 'all:b', 'a.png', {
            _tag: 'Found',
            before: image(1),
            after: image(2),
          }),
          'all:b',
          'a.png',
          'before',
          { url: 'blob:one', width: 1, height: 1 },
        ),
        'all:b',
        'a.png',
        'before',
        { url: 'blob:again', width: 1, height: 1 },
      )
      expect(revoked).toEqual(['blob:one'])
      revoked.length = 0
      expect(forgetChangedImages(two)).toEqual(initialChangedImagesState)
      expect(revoked).toEqual(['blob:again'])

      revoked.length = 0
      const other = receiveChangedImageDrawn(
        receiveChangedImageOutput(startChangedImageRead(initialChangedImagesState, 'all:b', 'a.png'), 'all:b', 'a.png', {
          _tag: 'Found',
          before: image(1),
          after: image(2),
        }),
        'all:b',
        'a.png',
        'before',
        { url: 'blob:old-diff', width: 1, height: 1 },
      )
      startChangedImageRead(other, 'all:c', 'a.png')
      expect(revoked).toEqual(['blob:old-diff'])
    } finally {
      URL.revokeObjectURL = original
    }
  })

  it('revokes an ImageDrawn that arrives for a replaced diff or an entry no longer shown', () => {
    const original = URL.revokeObjectURL
    const revoked: Array<string> = []
    URL.revokeObjectURL = (url: string) => {
      revoked.push(url)
    }
    try {
      const loaded = receiveChangedImageOutput(startChangedImageRead(initialChangedImagesState, 'all:b', 'a.png'), 'all:b', 'a.png', {
        _tag: 'Found',
        before: image(1),
        after: image(2),
      })
      expect(receiveChangedImageDrawn(loaded, 'all:c', 'a.png', 'before', { url: 'blob:replaced-diff', width: 1, height: 1 })).toBe(loaded)
      expect(revoked).toEqual(['blob:replaced-diff'])

      revoked.length = 0
      expect(receiveChangedImageDrawn(loaded, 'all:b', 'other.png', 'before', { url: 'blob:no-entry', width: 1, height: 1 })).toBe(loaded)
      expect(revoked).toEqual(['blob:no-entry'])

      revoked.length = 0
      const reading = startChangedImageRead(initialChangedImagesState, 'all:b', 'a.png')
      expect(receiveChangedImageDrawn(reading, 'all:b', 'a.png', 'before', { url: 'blob:reading-entry', width: 1, height: 1 })).toBe(reading)
      expect(revoked).toEqual(['blob:reading-entry'])
    } finally {
      URL.revokeObjectURL = original
    }
  })

  it.effect('releases a drawn URL when its subscription lifetime closes', () =>
    Effect.gen(function* () {
      const original = URL.revokeObjectURL
      const revoked: Array<string> = []
      URL.revokeObjectURL = (url: string) => {
        revoked.push(url)
      }
      try {
        const running = yield* Effect.forkChild(Stream.runForEach(changedImageUrlLifetime('blob:kept'), () => Effect.void))
        yield* Effect.yieldNow
        expect(revoked).toEqual([])
        yield* Fiber.interrupt(running)
        expect(revoked).toEqual(['blob:kept'])
      } finally {
        URL.revokeObjectURL = original
      }
    }),
  )

  it('formats pixel and byte sizes plainly, with one sentence for each unavailable reason', () => {
    expect(formatByteSize(0)).toBe('0 B')
    expect(formatByteSize(1023)).toBe('1023 B')
    expect(formatByteSize(1024)).toBe('1 KB')
    expect(formatByteSize(12_288)).toBe('12 KB')
    expect(formatByteSize(1536)).toBe('1.5 KB')
    expect(formatByteSize(5 * 1024 * 1024)).toBe('5 MB')
    expect(imageSizeLabel(640, 480, 12_288)).toBe('640 × 480, 12 KB')
    for (const reason of ['missing', 'status', 'size', 'type', 'time', 'network', 'redirects', 'lfs', 'merge-base', 'revision'] as const) {
      expect(changedImageUnavailableSentence(reason).endsWith('.')).toBe(true)
    }
    expect(changedImageUnavailableSentence('lfs')).toBe('This image is stored with Git LFS.')
    expect(changedImageUnavailableSentence('merge-base')).toContain('common base')
  })
})
