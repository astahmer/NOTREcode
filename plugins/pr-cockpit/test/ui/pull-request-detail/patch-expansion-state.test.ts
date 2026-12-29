import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { ForgeHost } from '../../../src/domain/forge-repository.ts'
import { parseUnifiedPatch } from '../../../src/domain/unified-patch.ts'
import {
  failPatchExpansion,
  forgetPatchExpansion,
  initialPatchExpansionState,
  patchExpansionCanRetry,
  patchExpansionFailureSentence,
  patchExpansionFileOf,
  patchTextToneSourceOf,
  pressPatchGap,
  receivePatchExpansionOutput,
  receivePatchExpansionTones,
  retryPatchExpansion,
} from '../../../src/ui/pull-request-detail/patch-expansion-state.ts'

const hunks = parseUnifiedPatch('@@ -2,2 +2,2 @@\n a\n-b\n+c\n@@ -8,1 +8,1 @@\n d')
const text = 'line1\na\nc\nline4\nline5\nline6\nline7\nd'
const key = 'github.com/octo-org/octo-repo#7|main|all:abc'

describe('patch expansion state', () => {
  it('reads only on the first press, queues further presses while loading, and applies them when the text arrives', () => {
    const started = pressPatchGap(initialPatchExpansionState, key, 'src/a.ts', 0, 'top')
    expect(started.read).toBe(true)
    expect(patchExpansionFileOf(started.state, key, 'src/a.ts')).toEqual({
      _tag: 'Loading',
      pending: [{ gapIndex: 0, press: 'top' }],
    })
    const again = pressPatchGap(started.state, key, 'src/a.ts', 1, 'all')
    expect(again.read).toBe(false)
    expect(patchExpansionFileOf(again.state, key, 'src/a.ts')).toEqual({
      _tag: 'Loading',
      pending: [
        { gapIndex: 0, press: 'top' },
        { gapIndex: 1, press: 'all' },
      ],
    })
    const loaded = receivePatchExpansionOutput(again.state, key, 'src/a.ts', { _tag: 'Found', text }, hunks)
    expect(patchExpansionFileOf(loaded, key, 'src/a.ts')).toEqual({
      _tag: 'Ready',
      text,
      openings: {
        '0': { top: 20, bottom: 0, all: false },
        '1': { top: 0, bottom: 0, all: true },
      },
      tones: {},
    })
    const openedAgain = pressPatchGap(loaded, key, 'src/a.ts', 0, 'bottom')
    expect(openedAgain.read).toBe(false)
    expect(patchExpansionFileOf(openedAgain.state, key, 'src/a.ts')).toMatchObject({
      _tag: 'Ready',
      openings: { '0': { top: 20, bottom: 20, all: false } },
    })
  })

  it('keeps a mismatch as its own state and failure reasons with their retry rules', () => {
    const loading = pressPatchGap(initialPatchExpansionState, key, 'src/a.ts', 0, 'all').state
    const mismatch = receivePatchExpansionOutput(loading, key, 'src/a.ts', { _tag: 'Found', text: 'a\nwrong\nc' }, hunks)
    expect(patchExpansionFileOf(mismatch, key, 'src/a.ts')).toEqual({ _tag: 'Mismatch', pending: [{ gapIndex: 0, press: 'all' }] })
    const mismatchAgain = pressPatchGap(mismatch, key, 'src/a.ts', 1, 'top')
    expect(mismatchAgain.read).toBe(false)
    expect(patchExpansionFileOf(mismatchAgain.state, key, 'src/a.ts')).toEqual({
      _tag: 'Mismatch',
      pending: [
        { gapIndex: 0, press: 'all' },
        { gapIndex: 1, press: 'top' },
      ],
    })
    expect(receivePatchExpansionOutput(mismatch, key, 'src/a.ts', { _tag: 'Found', text }, hunks)).toBe(mismatch)

    const timedOut = receivePatchExpansionOutput(loading, key, 'src/a.ts', { _tag: 'Unavailable', reason: 'time' }, hunks)
    expect(patchExpansionFileOf(timedOut, key, 'src/a.ts')).toEqual({
      _tag: 'Failed',
      reason: 'time',
      pending: [{ gapIndex: 0, press: 'all' }],
    })
    expect(patchExpansionCanRetry('time')).toBe(true)
    const retried = retryPatchExpansion(timedOut, key, 'src/a.ts', 0)
    expect(retried.read).toBe(true)
    expect(patchExpansionFileOf(retried.state, key, 'src/a.ts')).toEqual({ _tag: 'Loading', pending: [{ gapIndex: 0, press: 'all' }] })
    expect(retryPatchExpansion(loading, key, 'src/a.ts', 0)).toEqual({ state: loading, read: false })

    const tooLarge = receivePatchExpansionOutput(loading, key, 'src/a.ts', { _tag: 'Unavailable', reason: 'too-large' }, hunks)
    expect(patchExpansionCanRetry('too-large')).toBe(false)
    expect(patchExpansionCanRetry('not-text')).toBe(false)
    expect(retryPatchExpansion(tooLarge, key, 'src/a.ts', 0)).toEqual({ state: tooLarge, read: false })
    expect(pressPatchGap(tooLarge, key, 'src/a.ts', 1, 'top')).toMatchObject({ read: false })
    expect(patchExpansionFileOf(pressPatchGap(tooLarge, key, 'src/a.ts', 1, 'top').state, key, 'src/a.ts')).toEqual({
      _tag: 'Failed',
      reason: 'too-large',
      pending: [
        { gapIndex: 0, press: 'all' },
        { gapIndex: 1, press: 'top' },
      ],
    })

    const failedRead = receivePatchExpansionOutput(
      loading,
      key,
      'src/a.ts',
      { _tag: 'ForgeRequestFailed', host: ForgeHost.make('github.com'), forgeName: 'GitHub', message: 'down' },
      hunks,
    )
    expect(patchExpansionFileOf(failedRead, key, 'src/a.ts')).toEqual({
      _tag: 'Failed',
      reason: 'failed',
      pending: [{ gapIndex: 0, press: 'all' }],
    })
    const transportFailed = failPatchExpansion(loading, key, 'src/a.ts')
    expect(patchExpansionFileOf(transportFailed, key, 'src/a.ts')).toEqual({
      _tag: 'Failed',
      reason: 'failed',
      pending: [{ gapIndex: 0, press: 'all' }],
    })
    expect(failPatchExpansion(mismatch, key, 'src/a.ts')).toBe(mismatch)
  })

  it('moves the pressed gap’s pending requests to the end while keeping every request and the others’ order', () => {
    const first = pressPatchGap(initialPatchExpansionState, key, 'src/a.ts', 0, 'top').state
    const second = pressPatchGap(first, key, 'src/a.ts', 1, 'all').state
    const third = pressPatchGap(second, key, 'src/a.ts', 0, 'bottom').state
    expect(patchExpansionFileOf(third, key, 'src/a.ts')).toMatchObject({
      _tag: 'Loading',
      pending: [
        { gapIndex: 0, press: 'top' },
        { gapIndex: 1, press: 'all' },
        { gapIndex: 0, press: 'bottom' },
      ],
    })
    const failed = receivePatchExpansionOutput(third, key, 'src/a.ts', { _tag: 'Unavailable', reason: 'time' }, hunks)
    const retried = retryPatchExpansion(failed, key, 'src/a.ts', 0)
    expect(retried.read).toBe(true)
    expect(patchExpansionFileOf(retried.state, key, 'src/a.ts')).toEqual({
      _tag: 'Loading',
      pending: [
        { gapIndex: 1, press: 'all' },
        { gapIndex: 0, press: 'top' },
        { gapIndex: 0, press: 'bottom' },
      ],
    })
    const retriedOther = retryPatchExpansion(failed, key, 'src/a.ts', 1)
    expect(patchExpansionFileOf(retriedOther.state, key, 'src/a.ts')).toEqual({
      _tag: 'Loading',
      pending: [
        { gapIndex: 0, press: 'top' },
        { gapIndex: 0, press: 'bottom' },
        { gapIndex: 1, press: 'all' },
      ],
    })
  })

  it('ignores answers for another diff, forgets everything on reset, and describes each failure in one sentence', () => {
    const loading = pressPatchGap(initialPatchExpansionState, key, 'src/a.ts', 0, 'top').state
    expect(receivePatchExpansionOutput(loading, 'other', 'src/a.ts', { _tag: 'Found', text }, hunks)).toBe(loading)
    expect(patchExpansionFileOf(loading, 'other', 'src/a.ts')).toEqual({ _tag: 'Idle' })
    expect(failPatchExpansion(loading, 'other', 'src/a.ts')).toBe(loading)
    expect(forgetPatchExpansion(loading)).toEqual(initialPatchExpansionState)
    for (const reason of ['too-large', 'not-text', 'missing', 'time', 'failed'] as const) {
      expect(patchExpansionFailureSentence(reason).endsWith('.')).toBe(true)
    }
    expect(patchTextToneSourceOf('src/a.ts', 'a\nb\n')).toEqual({ path: 'src/a.ts', keys: ['n1', 'n2'], text: 'a\nb' })
    expect(patchTextToneSourceOf('src/a.ts', 'a\nb')).toEqual({ path: 'src/a.ts', keys: ['n1', 'n2'], text: 'a\nb' })
    const loaded = receivePatchExpansionOutput(loading, key, 'src/a.ts', { _tag: 'Found', text }, hunks)
    const tones = { n2: [{ text: 'c', tone: 'keyword' as const }] }
    const toned = receivePatchExpansionTones(loaded, key, 'src/a.ts', tones)
    expect(patchExpansionFileOf(toned, key, 'src/a.ts')).toMatchObject({ _tag: 'Ready', tones })
    expect(receivePatchExpansionTones(loaded, 'other', 'src/a.ts', tones)).toBe(loaded)
    expect(receivePatchExpansionTones(loaded, key, 'src/b.ts', tones)).toBe(loaded)
    expect(receivePatchExpansionTones(loading, key, 'src/a.ts', tones)).toBe(loading)
  })
})
