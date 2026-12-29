import '../../support/no-network.ts'
import { describe, expect, it } from '@effect/vitest'
import { DateTime } from 'effect'
import type { PullRequestFileViewedOutput } from '../../../src/contracts/pull-request-viewed-files-contract.ts'
import { FIXTURE_HEAD_SHA, makePullRequestTarget } from '../../support/pull-request-fixtures.ts'
import { PAGE_RECEIVED_AT } from '../../support/ui/pull-request-list-pages.ts'
import { ViewedFilesMessage } from '../../../src/ui/pull-request-viewed-files/viewed-files-message.ts'
import {
  beginViewedMoreRead,
  beginViewedRead,
  forgottenViewedFilesState,
  initialViewedFilesState,
  nextViewedMoreRead,
  pressViewedFile,
  readMarksAfterAnswer,
  readMarksAfterFiles,
  receiveViewedFiles,
  seedViewedFoldsOf,
  settleViewedWrite,
  takePendingViewedRead,
  usableViewedAnswer,
  viewedCountOf,
  viewedFileStateIn,
  viewedFilesHereOf,
} from '../../../src/ui/pull-request-viewed-files/viewed-files-state.ts'
import type { ViewedFilesState } from '../../../src/ui/pull-request-viewed-files/viewed-files-state.ts'

const target = makePullRequestTarget(7)
const otherTarget = makePullRequestTarget(8)
const pushedHead = '0a1b2c3d4e5f60718293a4b5c6d7e8f901234567'
const fetchedAt = DateTime.makeUnsafe(PAGE_RECEIVED_AT)

const marks = (
  states: Readonly<Record<string, 'viewed' | 'unviewed' | 'changed-since-viewed'>>,
  overrides: Partial<{ headSha: string; truncated: boolean }> = {},
) => ({
  headSha: FIXTURE_HEAD_SHA,
  states,
  truncated: false,
  ...overrides,
})

const loaded = (
  request: { readonly pullRequest: typeof target; readonly readSeq: number; readonly afterWrite: number },
  viewedFiles: ReturnType<typeof marks>,
  pullRequest: typeof target = request.pullRequest,
) =>
  ViewedFilesMessage.LoadedViewedFiles({
    pullRequest,
    readSeq: request.readSeq,
    afterWrite: request.afterWrite,
    output: { _tag: 'Found', viewedFiles, fetchedAt },
  })

const readFound = (state: ViewedFilesState, states: Readonly<Record<string, 'viewed' | 'unviewed' | 'changed-since-viewed'>>, headSha = FIXTURE_HEAD_SHA) => {
  const started = beginViewedRead(state, target)
  return receiveViewedFiles(started.state, loaded(started.request, marks(states, { headSha })), target)
}

const writeMessage = (
  write: { readonly path: string; readonly viewed: boolean; readonly expectedHeadSha: string },
  writeId: number,
  output: PullRequestFileViewedOutput,
) => ViewedFilesMessage.SucceededWriteFile({ pullRequest: target, write, writeId, output })

describe('Viewed files state', () => {
  it('reads marks with a token and keeps the previous marks while reading again', () => {
    const found = readFound(initialViewedFilesState, { 'src/a.ts': 'viewed' })
    const started = beginViewedRead(found, target)

    expect(started.request).toEqual({ pullRequest: target, readSeq: 2, afterWrite: 0 })
    expect(usableViewedAnswer(started.state, FIXTURE_HEAD_SHA)).toEqual(marks({ 'src/a.ts': 'viewed' }))
    expect(receiveViewedFiles(started.state, loaded(started.request, marks({ 'src/a.ts': 'unviewed' })), target)).toMatchObject({
      read: { _tag: 'Found', answer: { states: { 'src/a.ts': 'unviewed' } } },
    })
  })

  it('drops an answer for another pull request, an older read and a read older than a write', () => {
    const found = readFound(initialViewedFilesState, { 'src/a.ts': 'viewed' })
    const started = beginViewedRead(found, target)

    expect(receiveViewedFiles(started.state, loaded(started.request, marks({ 'src/a.ts': 'unviewed' }), otherTarget), target)).toBe(started.state)
    expect(receiveViewedFiles(started.state, { ...loaded(started.request, marks({ 'src/a.ts': 'unviewed' })), readSeq: 1 }, target)).toBe(started.state)
    expect(receiveViewedFiles(started.state, { ...loaded(started.request, marks({ 'src/a.ts': 'unviewed' })), afterWrite: 1 }, target)).toBe(started.state)

    const pressed = pressViewedFile(started.state, { path: 'src/a.ts', shownHeadSha: FIXTURE_HEAD_SHA })
    expect(pressed).not.toBeNull()
    expect(receiveViewedFiles(pressed!.state, loaded(started.request, marks({ 'src/a.ts': 'unviewed' })), target)).toBe(pressed!.state)
  })

  it('keeps the previous marks and says why a read failed, and drops an answer for another pull request', () => {
    const found = readFound(initialViewedFilesState, { 'src/a.ts': 'viewed' })
    const started = beginViewedRead(found, target)
    const failed = receiveViewedFiles(
      started.state,
      ViewedFilesMessage.FailedReadViewedFiles({ ...started.request, pullRequest: otherTarget, message: 'not ours' }),
      target,
    )
    expect(failed).toBe(started.state)

    const message = receiveViewedFiles(
      started.state,
      ViewedFilesMessage.LoadedViewedFiles({
        ...started.request,
        output: { _tag: 'ForgeRequestFailed', host: target.host, forgeName: 'GitHub', message: 'answered 502' },
      }),
      target,
    )
    expect(viewedFilesHereOf(message, FIXTURE_HEAD_SHA)).toMatchObject({
      answer: marks({ 'src/a.ts': 'viewed' }),
      failure: 'GitHub could not be read: answered 502',
    })
  })

  it('treats marks from another head as unusable, and tells an unknown state from an unviewed one when truncated', () => {
    const found = readFound(initialViewedFilesState, { 'src/a.ts': 'viewed' }, pushedHead)
    expect(usableViewedAnswer(found, FIXTURE_HEAD_SHA)).toBeNull()
    expect(viewedFilesHereOf(found, FIXTURE_HEAD_SHA).answer).toBeNull()

    const cut = readFound(initialViewedFilesState, { 'src/a.ts': 'viewed' })
    const cutAnswer = { ...usableViewedAnswer(cut, FIXTURE_HEAD_SHA)!, truncated: true }
    expect(viewedFileStateIn(cutAnswer, 'src/a.ts')).toBe('viewed')
    expect(viewedFileStateIn(cutAnswer, 'src/z.ts')).toBe('unknown')
    expect(viewedFileStateIn(cutAnswer, 'constructor')).toBe('unknown')
    expect(viewedFileStateIn(marks({}), 'src/z.ts')).toBe('unviewed')
    expect(viewedFileStateIn(marks({}), 'constructor')).toBe('unviewed')
    expect(viewedFileStateIn(marks({ ['constructor']: 'viewed' as const }), 'constructor')).toBe('viewed')
    expect(
      viewedCountOf([{ path: 'src/a.ts' }, { path: 'src/b.ts' }, { path: 'src/z.ts' }], {
        ...marks({ 'src/a.ts': 'viewed', 'src/b.ts': 'changed-since-viewed' }),
        truncated: true,
      }),
    ).toEqual({ viewed: 1, total: 2 })
  })

  it('presses unviewed and changed-since-viewed files to view them, viewed files to unview them, and ignores a busy file', () => {
    const state = readFound(initialViewedFilesState, { 'src/a.ts': 'viewed', 'src/b.ts': 'changed-since-viewed', 'src/c.ts': 'unviewed' })
    const unmark = pressViewedFile(state, { path: 'src/a.ts', shownHeadSha: FIXTURE_HEAD_SHA })!
    expect(unmark.request).toEqual({
      write: { path: 'src/a.ts', viewed: false, expectedHeadSha: FIXTURE_HEAD_SHA },
      writeId: 1,
    })
    expect(unmark.state.writes['src/a.ts']).toEqual({ _tag: 'Busy', writeId: 1, viewed: false })
    expect(usableViewedAnswer(unmark.state, FIXTURE_HEAD_SHA)?.states['src/a.ts']).toBe('viewed')
    expect(pressViewedFile(unmark.state, { path: 'src/a.ts', shownHeadSha: FIXTURE_HEAD_SHA })).toBeNull()

    const markB = pressViewedFile(unmark.state, { path: 'src/b.ts', shownHeadSha: FIXTURE_HEAD_SHA })!
    expect(markB.request.write).toEqual({ path: 'src/b.ts', viewed: true, expectedHeadSha: FIXTURE_HEAD_SHA })
    expect(markB.state.writes['src/a.ts']).toEqual({ _tag: 'Busy', writeId: 1, viewed: false })
    expect(markB.state.writes['src/b.ts']).toEqual({ _tag: 'Busy', writeId: 2, viewed: true })

    const markC = pressViewedFile(markB.state, { path: 'src/c.ts', shownHeadSha: FIXTURE_HEAD_SHA })!
    expect(markC.request.write).toEqual({ path: 'src/c.ts', viewed: true, expectedHeadSha: FIXTURE_HEAD_SHA })
    expect(pressViewedFile(markC.state, { path: 'src/a.ts', shownHeadSha: pushedHead })).toBeNull()
  })

  it('updates the mark only when Done comes back, and folds or opens the file then', () => {
    const state = readFound(initialViewedFilesState, { 'src/a.ts': 'unviewed', 'src/b.ts': 'viewed' })
    const mark = pressViewedFile(state, { path: 'src/a.ts', shownHeadSha: FIXTURE_HEAD_SHA })!
    expect(usableViewedAnswer(mark.state, FIXTURE_HEAD_SHA)?.states['src/a.ts']).toBe('unviewed')

    const done = settleViewedWrite(mark.state, writeMessage(mark.request.write, mark.request.writeId, { _tag: 'Done' }), target, FIXTURE_HEAD_SHA)!
    expect(done.fold).toEqual({ path: 'src/a.ts', open: false })
    expect(usableViewedAnswer(done.state, FIXTURE_HEAD_SHA)?.states['src/a.ts']).toBe('viewed')
    expect(done.state.writes['src/a.ts']).toBeUndefined()

    const unmark = pressViewedFile(done.state, { path: 'src/b.ts', shownHeadSha: FIXTURE_HEAD_SHA })!
    const opened = settleViewedWrite(unmark.state, writeMessage(unmark.request.write, unmark.request.writeId, { _tag: 'Done' }), target, FIXTURE_HEAD_SHA)!
    expect(opened.fold).toEqual({ path: 'src/b.ts', open: true })
    expect(usableViewedAnswer(opened.state, FIXTURE_HEAD_SHA)?.states['src/b.ts']).toBe('unviewed')
  })

  it('settles two files writes in either order and ignores a stale answer or another pull request', () => {
    const state = readFound(initialViewedFilesState, { 'src/a.ts': 'unviewed', 'src/b.ts': 'unviewed' })
    const a = pressViewedFile(state, { path: 'src/a.ts', shownHeadSha: FIXTURE_HEAD_SHA })!
    const b = pressViewedFile(a.state, { path: 'src/b.ts', shownHeadSha: FIXTURE_HEAD_SHA })!

    const settledB = settleViewedWrite(b.state, writeMessage(b.request.write, b.request.writeId, { _tag: 'Done' }), target, FIXTURE_HEAD_SHA)!
    expect(settledB.state.writes['src/a.ts']).toEqual({ _tag: 'Busy', writeId: 1, viewed: true })
    expect(usableViewedAnswer(settledB.state, FIXTURE_HEAD_SHA)?.states).toMatchObject({ 'src/b.ts': 'viewed' })
    const settledA = settleViewedWrite(settledB.state, writeMessage(a.request.write, a.request.writeId, { _tag: 'Done' }), target, FIXTURE_HEAD_SHA)!
    expect(usableViewedAnswer(settledA.state, FIXTURE_HEAD_SHA)?.states).toMatchObject({ 'src/a.ts': 'viewed', 'src/b.ts': 'viewed' })

    const other = settleViewedWrite(
      b.state,
      ViewedFilesMessage.SucceededWriteFile({
        pullRequest: otherTarget,
        write: a.request.write,
        writeId: a.request.writeId,
        output: { _tag: 'Done' },
      }),
      target,
      FIXTURE_HEAD_SHA,
    )
    expect(other).toBeNull()
    expect(settleViewedWrite(b.state, writeMessage(a.request.write, 99, { _tag: 'Done' }), target, FIXTURE_HEAD_SHA)).toBeNull()
  })

  it('leaves the mark off and keeps each refusal on its file until the next press', () => {
    const state = readFound(initialViewedFilesState, { 'src/a.ts': 'unviewed' })
    const refused = (output: PullRequestFileViewedOutput) => {
      const mark = pressViewedFile(state, { path: 'src/a.ts', shownHeadSha: FIXTURE_HEAD_SHA })!
      const settled = settleViewedWrite(mark.state, writeMessage(mark.request.write, mark.request.writeId, output), target, FIXTURE_HEAD_SHA)!
      expect(usableViewedAnswer(settled.state, FIXTURE_HEAD_SHA)?.states['src/a.ts']).toBe('unviewed')
      expect(settled.fold).toBeNull()
      expect(settled.state.rereadWanted).toBe(false)
      return settled
    }

    const moved = refused({ _tag: 'HeadMoved', headSha: pushedHead })
    expect(moved.state.writes['src/a.ts']).toEqual({ _tag: 'HeadMoved', headSha: pushedHead })
    const noted = refused({ _tag: 'NotPermitted', message: 'Your GitHub permissions do not let you mark files as viewed.' })
    expect(noted.state.writes['src/a.ts']).toEqual({ _tag: 'Failed', message: 'Your GitHub permissions do not let you mark files as viewed.' })
    const blocked = refused({ _tag: 'Blocked', message: 'GitHub refused the change.' })
    expect(blocked.state.writes['src/a.ts']).toEqual({ _tag: 'Failed', message: 'GitHub refused the change.' })
    const failed = refused({ _tag: 'ForgeRequestFailed', host: target.host, forgeName: 'GitHub', message: 'answered 502' })
    expect(failed.state.writes['src/a.ts']).toEqual({ _tag: 'Failed', message: 'GitHub could not be read: answered 502' })

    const pressedAgain = pressViewedFile(failed.state, { path: 'src/a.ts', shownHeadSha: FIXTURE_HEAD_SHA })!
    expect(pressedAgain.state.writes['src/a.ts']).toMatchObject({ _tag: 'Busy', viewed: true })
  })

  it('asks for a new read when GitHub did not confirm, keeps the old marks until it answers and drops its message then', () => {
    const state = readFound(initialViewedFilesState, { 'src/a.ts': 'unviewed' })
    const mark = pressViewedFile(state, { path: 'src/a.ts', shownHeadSha: FIXTURE_HEAD_SHA })!
    const unconfirmed = settleViewedWrite(
      mark.state,
      writeMessage(mark.request.write, mark.request.writeId, { _tag: 'Unconfirmed', message: 'GitHub did not answer within 30 seconds.' }),
      target,
      FIXTURE_HEAD_SHA,
    )!
    expect(unconfirmed.state.writes['src/a.ts']).toEqual({
      _tag: 'Unconfirmed',
      message: 'GitHub did not answer within 30 seconds.',
      viewed: true,
      expectedHeadSha: FIXTURE_HEAD_SHA,
    })
    expect(usableViewedAnswer(unconfirmed.state, FIXTURE_HEAD_SHA)?.states['src/a.ts']).toBe('unviewed')
    expect(unconfirmed.state.rereadWanted).toBe(true)
    expect(unconfirmed.fold).toBeNull()
    const reread = takePendingViewedRead(unconfirmed.state, target)!
    expect(reread.request).toEqual({ pullRequest: target, readSeq: 2, afterWrite: 2 })
    expect(usableViewedAnswer(reread.state, FIXTURE_HEAD_SHA)?.states['src/a.ts']).toBe('unviewed')

    const answered = receiveViewedFiles(reread.state, loaded(reread.request, marks({ 'src/a.ts': 'viewed', 'src/b.ts': 'viewed' })), target)
    expect(usableViewedAnswer(answered, FIXTURE_HEAD_SHA)?.states['src/a.ts']).toBe('viewed')
    expect(answered.writes['src/a.ts']).toBeUndefined()
    expect(pressViewedFile(answered, { path: 'src/a.ts', shownHeadSha: FIXTURE_HEAD_SHA })!.state.writes['src/a.ts']).toMatchObject({
      _tag: 'Busy',
      viewed: false,
    })
  })

  it('applies Done only to the answer of its expected head, changes no mark or fold otherwise, and reads again', () => {
    const state = readFound(initialViewedFilesState, { 'src/a.ts': 'unviewed' })
    const mark = pressViewedFile(state, { path: 'src/a.ts', shownHeadSha: FIXTURE_HEAD_SHA })!
    const readB = beginViewedRead(mark.state, target)
    const answerB = receiveViewedFiles(readB.state, loaded(readB.request, marks({ 'src/a.ts': 'unviewed' }, { headSha: pushedHead })), target)
    const settled = settleViewedWrite(answerB, writeMessage(mark.request.write, mark.request.writeId, { _tag: 'Done' }), target, pushedHead)!
    expect(settled.fold).toBeNull()
    expect(usableViewedAnswer(settled.state, pushedHead)?.states['src/a.ts']).toBe('unviewed')
    expect(settled.state.rereadWanted).toBe(true)
    expect(takePendingViewedRead(settled.state, target)!.request).toEqual({ pullRequest: target, readSeq: 3, afterWrite: 2 })

    const started = beginViewedRead(mark.state, target)
    const doneFirst = settleViewedWrite(started.state, writeMessage(mark.request.write, mark.request.writeId, { _tag: 'Done' }), target, FIXTURE_HEAD_SHA)!
    expect(doneFirst.fold).toEqual({ path: 'src/a.ts', open: false })
    expect(doneFirst.state.rereadWanted).toBe(true)
    const replacement = takePendingViewedRead(doneFirst.state, target)!
    expect(replacement.request).toEqual({ pullRequest: target, readSeq: 3, afterWrite: 2 })
    expect(receiveViewedFiles(replacement.state, loaded(started.request, marks({ 'src/a.ts': 'unviewed' }, { headSha: pushedHead })), target)).toBe(
      replacement.state,
    )
    const fresh = receiveViewedFiles(replacement.state, loaded(replacement.request, marks({ 'src/a.ts': 'unviewed' }, { headSha: pushedHead })), target)
    expect(usableViewedAnswer(fresh, pushedHead)?.states['src/a.ts']).toBe('unviewed')
  })

  it('starts one new read once no write waits after a read is abandoned or dropped by a write', () => {
    const state = readFound(initialViewedFilesState, { 'src/a.ts': 'unviewed', 'src/b.ts': 'unviewed' })
    const a = pressViewedFile(state, { path: 'src/a.ts', shownHeadSha: FIXTURE_HEAD_SHA })!
    const b = pressViewedFile(a.state, { path: 'src/b.ts', shownHeadSha: FIXTURE_HEAD_SHA })!
    const whileWaiting = beginViewedRead(b.state, target)
    const settledA = settleViewedWrite(whileWaiting.state, writeMessage(a.request.write, a.request.writeId, { _tag: 'Done' }), target, FIXTURE_HEAD_SHA)!
    expect(settledA.state.rereadWanted).toBe(true)
    expect(takePendingViewedRead(settledA.state, target)).toBeNull()
    const settledB = settleViewedWrite(settledA.state, writeMessage(b.request.write, b.request.writeId, { _tag: 'Done' }), target, FIXTURE_HEAD_SHA)!
    const pending = takePendingViewedRead(settledB.state, target)!
    expect(pending.request).toEqual({ pullRequest: target, readSeq: 3, afterWrite: 4 })
    expect(usableViewedAnswer(pending.state, FIXTURE_HEAD_SHA)?.states).toMatchObject({ 'src/a.ts': 'viewed', 'src/b.ts': 'viewed' })
    expect(takePendingViewedRead(pending.state, target)).toBeNull()

    const unreadWithWrite: ViewedFilesState = {
      ...initialViewedFilesState,
      read: { _tag: 'Reading', previous: null },
      writes: { 'src/a.ts': { _tag: 'Busy', writeId: 1, viewed: true } },
      writeSeq: 1,
      writeEpoch: 1,
    }
    const settledUnread = settleViewedWrite(
      unreadWithWrite,
      writeMessage({ path: 'src/a.ts', viewed: true, expectedHeadSha: FIXTURE_HEAD_SHA }, 1, { _tag: 'Done' }),
      target,
      FIXTURE_HEAD_SHA,
    )!
    expect(settledUnread.state.read).toEqual({ _tag: 'Unread' })
    expect(settledUnread.state.rereadWanted).toBe(true)
    expect(settledUnread.fold).toBeNull()
    expect(takePendingViewedRead(settledUnread.state, target)!.request).toEqual({ pullRequest: target, readSeq: 1, afterWrite: 2 })
  })

  it('asks for marks after a new files head or a stale answer once per shown head, and not for a failure or normal match', () => {
    const firstFiles = readMarksAfterFiles(initialViewedFilesState, pushedHead)
    expect(firstFiles.read).toBe(true)
    expect(firstFiles.state).toMatchObject({ rereadWanted: true, extraReadHead: pushedHead })

    const failed: ViewedFilesState = { ...initialViewedFilesState, read: { _tag: 'Failed', message: 'nope', previous: null } }
    expect(readMarksAfterFiles(failed, pushedHead)).toMatchObject({ read: false })
    expect(readMarksAfterFiles(beginViewedRead(initialViewedFilesState, target).state, pushedHead)).toMatchObject({ read: false })
    const sameFiles = readFound(initialViewedFilesState, { 'src/a.ts': 'unviewed' }, pushedHead)
    expect(readMarksAfterFiles(sameFiles, pushedHead)).toMatchObject({ read: false })
    expect(readMarksAfterFiles(sameFiles, FIXTURE_HEAD_SHA)).toMatchObject({ read: true })

    const stale = readMarksAfterAnswer(sameFiles, { shownHeadSha: FIXTURE_HEAD_SHA, noNotice: true })
    expect(stale).toMatchObject({ read: true })
    expect(stale.state).toMatchObject({ rereadWanted: true, extraReadHead: FIXTURE_HEAD_SHA })
    expect(readMarksAfterAnswer(stale.state, { shownHeadSha: FIXTURE_HEAD_SHA, noNotice: true })).toMatchObject({ read: false })
    expect(readMarksAfterAnswer(sameFiles, { shownHeadSha: FIXTURE_HEAD_SHA, noNotice: false })).toMatchObject({ read: false })
    expect(readMarksAfterAnswer(sameFiles, { shownHeadSha: pushedHead, noNotice: true })).toMatchObject({ read: false })
    expect(readMarksAfterAnswer(failed, { shownHeadSha: FIXTURE_HEAD_SHA, noNotice: true })).toMatchObject({ read: false })
  })

  it('forgets the marks, messages and fold seeding when another pull request opens, dropping old answers', () => {
    const state = readFound(initialViewedFilesState, { 'src/a.ts': 'unviewed' })
    const mark = pressViewedFile(state, { path: 'src/a.ts', shownHeadSha: FIXTURE_HEAD_SHA })!
    const done = settleViewedWrite(mark.state, writeMessage(mark.request.write, mark.request.writeId, { _tag: 'Done' }), target, FIXTURE_HEAD_SHA)!
    const seeded = seedViewedFoldsOf(done.state, [{ path: 'src/a.ts' }], FIXTURE_HEAD_SHA)
    const forgotten = forgottenViewedFilesState(seeded.state)

    expect(forgotten.read).toEqual({ _tag: 'Unread' })
    expect(forgotten.writes).toEqual({})
    expect(forgotten.foldsSeeded).toBe(false)
    expect(forgotten.rereadWanted).toBe(false)
    expect(forgotten.readSeq).toBe(1)
    expect(forgotten.writeSeq).toBe(1)
    expect(forgotten.writeEpoch).toBe(2)
    expect(receiveViewedFiles(forgotten, loaded({ pullRequest: target, readSeq: 1, afterWrite: 0 }, marks({ 'src/a.ts': 'viewed' })), target)).toBe(forgotten)
    expect(pressViewedFile(forgotten, { path: 'src/a.ts', shownHeadSha: FIXTURE_HEAD_SHA })).toBeNull()
  })

  it('starts folding viewed files on the first usable marks and leaves unknown files alone', () => {
    const state = readFound(initialViewedFilesState, { 'src/a.ts': 'viewed', 'src/b.ts': 'changed-since-viewed' })
    const files = [{ path: 'src/a.ts' }, { path: 'src/b.ts' }, { path: 'src/z.ts' }]
    expect(seedViewedFoldsOf(state, files, pushedHead)).toEqual({ state, foldedPaths: [] })

    const seeded = seedViewedFoldsOf(state, files, FIXTURE_HEAD_SHA)
    expect(seeded.foldedPaths).toEqual(['src/a.ts'])
    expect(seeded.state.foldsSeeded).toBe(true)
    expect(seedViewedFoldsOf(seeded.state, files, FIXTURE_HEAD_SHA).foldedPaths).toEqual([])

    const cut = readFound(initialViewedFilesState, { 'src/a.ts': 'viewed' })
    const cutState = { ...cut, read: { _tag: 'Found' as const, answer: { ...usableViewedAnswer(cut, FIXTURE_HEAD_SHA)!, truncated: true } } }
    expect(seedViewedFoldsOf(cutState, files, FIXTURE_HEAD_SHA).foldedPaths).toEqual(['src/a.ts'])
  })

  it('stops reading later viewed pages when a later page names another head, and a new first read starts over', () => {
    const started = beginViewedRead(initialViewedFilesState, target)
    const found = receiveViewedFiles(
      started.state,
      ViewedFilesMessage.LoadedViewedFiles({
        ...started.request,
        output: { _tag: 'Found', viewedFiles: { ...marks({ 'src/a.ts': 'unviewed' }), truncated: true, nextCursor: 'c1' }, fetchedAt },
      }),
      target,
    )
    const more = beginViewedMoreRead(found, target, 'c1')!
    const movedAnswer = ViewedFilesMessage.LoadedViewedFiles({
      ...more.request,
      after: 'c1',
      output: { _tag: 'Found', viewedFiles: marks({ 'src/z.ts': 'viewed' }, { headSha: pushedHead }), fetchedAt },
    })
    const moved = receiveViewedFiles(more.state, movedAnswer, target)
    expect(moved.more).toEqual({ _tag: 'Stopped' })
    expect(nextViewedMoreRead(moved, target, FIXTURE_HEAD_SHA, 5)).toBeNull()

    const again = beginViewedRead(moved, target)
    expect(again.state.more).toEqual({ _tag: 'Idle' })
    const fresh = receiveViewedFiles(
      again.state,
      ViewedFilesMessage.LoadedViewedFiles({
        ...again.request,
        output: { _tag: 'Found', viewedFiles: { ...marks({ 'src/b.ts': 'viewed' }), truncated: true, nextCursor: 'c2' }, fetchedAt },
      }),
      target,
    )
    expect(nextViewedMoreRead(fresh, target, FIXTURE_HEAD_SHA, 5)?.request).toEqual({ pullRequest: target, readSeq: 4, afterWrite: 0, after: 'c2' })
  })

  it('keeps a mark written while a later viewed page was read and drops that older answer', () => {
    const started = beginViewedRead(initialViewedFilesState, target)
    const found = receiveViewedFiles(
      started.state,
      ViewedFilesMessage.LoadedViewedFiles({
        ...started.request,
        output: {
          _tag: 'Found',
          viewedFiles: { ...marks({ 'src/a.ts': 'unviewed' }), truncated: true, nextCursor: 'c1' },
          fetchedAt,
        },
      }),
      target,
    )
    const more = beginViewedMoreRead(found, target, 'c1')!
    const pressed = pressViewedFile(more.state, { path: 'src/a.ts', shownHeadSha: FIXTURE_HEAD_SHA })!
    const done = settleViewedWrite(pressed.state, writeMessage(pressed.request.write, pressed.request.writeId, { _tag: 'Done' }), target, FIXTURE_HEAD_SHA)!
    expect(usableViewedAnswer(done.state, FIXTURE_HEAD_SHA)?.states['src/a.ts']).toBe('viewed')

    const stale = receiveViewedFiles(
      done.state,
      ViewedFilesMessage.LoadedViewedFiles({
        ...more.request,
        after: 'c1',
        output: {
          _tag: 'Found',
          viewedFiles: { ...marks({ 'src/a.ts': 'unviewed', 'src/b.ts': 'viewed' }), truncated: true, nextCursor: 'c2' },
          fetchedAt,
        },
      }),
      target,
    )
    expect(usableViewedAnswer(stale, FIXTURE_HEAD_SHA)?.states['src/a.ts']).toBe('viewed')
    expect(stale.more).toEqual({ _tag: 'Idle' })
  })

  it('does not end a newer first read when an older later page answer arrives', () => {
    const started = beginViewedRead(initialViewedFilesState, target)
    const found = receiveViewedFiles(
      started.state,
      ViewedFilesMessage.LoadedViewedFiles({
        ...started.request,
        output: {
          _tag: 'Found',
          viewedFiles: { ...marks({ 'src/a.ts': 'unviewed' }), truncated: true, nextCursor: 'c1' },
          fetchedAt,
        },
      }),
      target,
    )
    const more = beginViewedMoreRead(found, target, 'c1')!
    const previous = usableViewedAnswer(found, FIXTURE_HEAD_SHA)
    const reading: ViewedFilesState = { ...more.state, read: { _tag: 'Reading', previous }, readSeq: more.state.readSeq + 1 }
    const after = receiveViewedFiles(
      reading,
      ViewedFilesMessage.LoadedViewedFiles({
        ...more.request,
        after: 'c1',
        output: {
          _tag: 'Found',
          viewedFiles: { ...marks({ 'src/a.ts': 'viewed', 'src/b.ts': 'viewed' }), truncated: true, nextCursor: 'c2' },
          fetchedAt,
        },
      }),
      target,
    )
    expect(after.read).toEqual({ _tag: 'Reading', previous })
  })
})
