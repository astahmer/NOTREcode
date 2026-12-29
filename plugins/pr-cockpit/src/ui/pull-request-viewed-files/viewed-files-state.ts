import { Match, Record, Schema } from 'effect'
import type { PullRequestFileViewedOutput } from '../../contracts/pull-request-viewed-files-contract.ts'
import { PullRequestViewedFiles, viewedCount } from '../../domain/pull-request-viewed-files.ts'
import type { PullRequestFileViewedWrite, ViewedFileState } from '../../domain/pull-request-viewed-files.ts'
import { samePullRequestTarget } from '../../domain/pull-request-target.ts'
import type { PullRequestTarget } from '../../domain/pull-request-target.ts'
import { readFailureMessage } from '../queries/read-failure-message.ts'
import type { ViewedFilesMessage } from './viewed-files-message.ts'

export const ViewedFileWrite = Schema.TaggedUnion({
  Busy: { writeId: Schema.Int, viewed: Schema.Boolean },
  HeadMoved: { headSha: Schema.String },
  Failed: { message: Schema.String },
  Unconfirmed: { message: Schema.String, viewed: Schema.Boolean, expectedHeadSha: Schema.String },
})
export type ViewedFileWrite = typeof ViewedFileWrite.Type

const ViewedFilesRead = Schema.TaggedUnion({
  Unread: {},
  Reading: { previous: Schema.NullOr(PullRequestViewedFiles) },
  Found: { answer: PullRequestViewedFiles },
  Failed: { message: Schema.String, previous: Schema.NullOr(PullRequestViewedFiles) },
})
type ViewedFilesRead = typeof ViewedFilesRead.Type

const ViewedFilesMore = Schema.TaggedUnion({
  Idle: {},
  Reading: { cursor: Schema.String, readSeq: Schema.Int },
  Failed: { cursor: Schema.String, message: Schema.String },
  Stopped: {},
})
type ViewedFilesMore = typeof ViewedFilesMore.Type

export const ViewedFilesState = Schema.Struct({
  read: ViewedFilesRead,
  writes: Schema.Record(Schema.String, ViewedFileWrite),
  readSeq: Schema.Int,
  writeSeq: Schema.Int,
  writeEpoch: Schema.Int,
  foldsSeeded: Schema.Boolean,
  rereadWanted: Schema.Boolean,
  extraReadHead: Schema.NullOr(Schema.String),
  more: ViewedFilesMore,
})
export type ViewedFilesState = typeof ViewedFilesState.Type

export const initialViewedFilesState: ViewedFilesState = {
  read: { _tag: 'Unread' },
  writes: {},
  readSeq: 0,
  writeSeq: 0,
  writeEpoch: 0,
  foldsSeeded: false,
  rereadWanted: false,
  extraReadHead: null,
  more: { _tag: 'Idle' },
}

export type SeenViewedFileState = ViewedFileState | 'unknown'

const latestAnswerOf = (read: ViewedFilesRead): PullRequestViewedFiles | null => {
  return Match.valueTags(read, {
    Unread: () => {
      return null
    },
    Reading: read => {
      return read.previous
    },
    Found: read => {
      return read.answer
    },
    Failed: read => {
      return read.previous
    },
  })
}

// oxlint-disable-next-line antislop/no-export-bag -- the viewed files state seam: the detail panel and views, commits view and viewed files tests share its state, reads, writes, counts and fold seeding helpers
export const usableViewedAnswer = (state: ViewedFilesState, shownHeadSha: string | null): PullRequestViewedFiles | null => {
  if (shownHeadSha === null) {
    return null
  }
  const answer = latestAnswerOf(state.read)
  return answer !== null && answer.headSha === shownHeadSha ? answer : null
}

export const ownValueOf = <Value>(record: Record.ReadonlyRecord<string, Value>, key: string): Value | undefined =>
  Object.hasOwn(record, key) ? record[key] : undefined

export const viewedFileStateIn = (answer: PullRequestViewedFiles, path: string): SeenViewedFileState => {
  const state = ownValueOf(answer.states, path)
  if (state !== undefined) {
    return state
  }
  return answer.truncated ? 'unknown' : 'unviewed'
}

const countedViewedFiles = <File extends { readonly path: string }>(files: ReadonlyArray<File>, answer: PullRequestViewedFiles): ReadonlyArray<File> =>
  answer.truncated ? files.filter(file => Object.hasOwn(answer.states, file.path)) : files

export const viewedCountOf = (files: ReadonlyArray<{ readonly path: string }>, answer: PullRequestViewedFiles) =>
  viewedCount(countedViewedFiles(files, answer), answer.states)

export interface ViewedFilesHere {
  readonly answer: PullRequestViewedFiles | null
  readonly failure: string | null
  readonly writes: Record.ReadonlyRecord<string, ViewedFileWrite>
}

export const viewedFilesHereOf = (state: ViewedFilesState, shownHeadSha: string | null): ViewedFilesHere => ({
  answer: usableViewedAnswer(state, shownHeadSha),
  failure: state.read._tag === 'Failed' ? state.read.message : state.more._tag === 'Failed' ? state.more.message : null,
  writes: state.writes,
})

interface ReadViewedRequest {
  readonly pullRequest: PullRequestTarget
  readonly readSeq: number
  readonly afterWrite: number
  readonly after?: string | null
}

interface ViewedReadStart {
  readonly state: ViewedFilesState
  readonly request: ReadViewedRequest
}

export const beginViewedRead = (state: ViewedFilesState, pullRequest: PullRequestTarget): ViewedReadStart => {
  const readSeq = state.readSeq + 1
  return {
    state: {
      ...state,
      readSeq,
      rereadWanted: false,
      more: { _tag: 'Idle' },
      read: { _tag: 'Reading', previous: latestAnswerOf(state.read) },
    },
    request: { pullRequest, readSeq, afterWrite: state.writeEpoch },
  }
}

export const beginViewedMoreRead = (state: ViewedFilesState, pullRequest: PullRequestTarget, cursor: string): ViewedReadStart | null => {
  if (state.more._tag === 'Reading') {
    return null
  }
  const readSeq = state.readSeq + 1
  return {
    state: { ...state, readSeq, more: { _tag: 'Reading', cursor, readSeq } },
    request: { pullRequest, readSeq, afterWrite: state.writeEpoch, after: cursor },
  }
}

export const nextViewedMoreRead = (
  state: ViewedFilesState,
  pullRequest: PullRequestTarget,
  shownHeadSha: string | null,
  loadedFilesCount: number,
): ViewedReadStart | null => {
  if (shownHeadSha === null || state.read._tag !== 'Found' || state.more._tag !== 'Idle') {
    return null
  }
  const answer = usableViewedAnswer(state, shownHeadSha)
  if (answer === null || answer.nextCursor === undefined || loadedFilesCount <= Object.keys(answer.states).length) {
    return null
  }
  return beginViewedMoreRead(state, pullRequest, answer.nextCursor)
}

export const retryMoreViewedRead = (state: ViewedFilesState, pullRequest: PullRequestTarget) => {
  if (state.more._tag !== 'Failed') {
    return null
  }
  const { cursor } = state.more
  const idle = { ...state, more: { _tag: 'Idle' as const } }
  return beginViewedMoreRead(idle, pullRequest, cursor)
}

const hasWaitingViewedWrite = (state: ViewedFilesState): boolean => Object.values(state.writes).some(write => write._tag === 'Busy')

export const takePendingViewedRead = (state: ViewedFilesState, pullRequest: PullRequestTarget): ViewedReadStart | null =>
  state.rereadWanted && !hasWaitingViewedWrite(state) ? beginViewedRead(state, pullRequest) : null

const writesAfterAnswer = (
  writes: Record.ReadonlyRecord<string, ViewedFileWrite>,
  answer: PullRequestViewedFiles,
): Record.ReadonlyRecord<string, ViewedFileWrite> => {
  const kept: Array<[string, ViewedFileWrite]> = []
  for (const [path, write] of Object.entries(writes)) {
    if (write._tag === 'HeadMoved') {
      continue
    }
    if (write._tag === 'Unconfirmed') {
      const asked = write.viewed ? 'viewed' : 'unviewed'
      if (answer.headSha === write.expectedHeadSha && viewedFileStateIn(answer, path) === asked) {
        continue
      }
    }
    kept.push([path, write])
  }
  return Object.fromEntries(kept)
}

interface ViewedMarksRead {
  readonly state: ViewedFilesState
  readonly read: boolean
}

export const readMarksAfterFiles = (state: ViewedFilesState, shownHeadSha: string | null): ViewedMarksRead => {
  const cleared = state.extraReadHead === null ? state : { ...state, extraReadHead: null }
  if (shownHeadSha === null || cleared.read._tag === 'Reading' || cleared.read._tag === 'Failed') {
    return { state: cleared, read: false }
  }
  const held = latestAnswerOf(cleared.read)
  if (held !== null && held.headSha === shownHeadSha) {
    return { state: cleared, read: false }
  }
  return { state: { ...cleared, rereadWanted: true, extraReadHead: shownHeadSha }, read: true }
}

export const readMarksAfterAnswer = (
  state: ViewedFilesState,
  options: { readonly shownHeadSha: string | null; readonly noNotice: boolean },
): ViewedMarksRead => {
  const { shownHeadSha, noNotice } = options
  if (shownHeadSha === null || !noNotice || state.read._tag !== 'Found' || state.read.answer.headSha === shownHeadSha || state.extraReadHead === shownHeadSha) {
    return { state, read: false }
  }
  return { state: { ...state, rereadWanted: true, extraReadHead: shownHeadSha }, read: true }
}

const receiveMoreViewedFiles = (
  state: ViewedFilesState,
  message: Extract<ViewedFilesMessage, { readonly _tag: 'LoadedViewedFiles' | 'FailedReadViewedFiles' }>,
  target: PullRequestTarget,
): ViewedFilesState => {
  if (
    !samePullRequestTarget(target, message.pullRequest) ||
    state.more._tag !== 'Reading' ||
    message.after !== state.more.cursor ||
    message.readSeq !== state.more.readSeq
  ) {
    return state
  }
  if (message._tag === 'FailedReadViewedFiles') {
    return { ...state, more: { _tag: 'Failed', cursor: state.more.cursor, message: message.message } }
  }
  if (message.output._tag !== 'Found') {
    return { ...state, more: { _tag: 'Failed', cursor: state.more.cursor, message: readFailureMessage(message.output) } }
  }
  if (state.read._tag !== 'Found') {
    return { ...state, more: { _tag: 'Idle' } }
  }
  const current = state.read.answer
  if (current.headSha !== message.output.viewedFiles.headSha) {
    return { ...state, more: { _tag: 'Stopped' } }
  }
  if (message.afterWrite !== state.writeEpoch) {
    return { ...state, more: { _tag: 'Idle' } }
  }
  const nextAnswer: PullRequestViewedFiles = {
    headSha: current.headSha,
    states: { ...current.states, ...message.output.viewedFiles.states },
    truncated: message.output.viewedFiles.truncated,
    ...(message.output.viewedFiles.nextCursor === undefined ? null : { nextCursor: message.output.viewedFiles.nextCursor }),
  }
  return {
    ...state,
    read: { _tag: 'Found', answer: nextAnswer },
    writes: writesAfterAnswer(state.writes, nextAnswer),
    more: { _tag: 'Idle' },
  }
}

export const receiveViewedFiles = (
  state: ViewedFilesState,
  message: Extract<ViewedFilesMessage, { readonly _tag: 'LoadedViewedFiles' | 'FailedReadViewedFiles' }>,
  target: PullRequestTarget | null,
): ViewedFilesState => {
  if (target === null || !samePullRequestTarget(target, message.pullRequest)) {
    return state
  }
  if (message.after !== undefined) {
    return receiveMoreViewedFiles(state, message, target)
  }
  if (state.read._tag !== 'Reading' || message.readSeq !== state.readSeq || message.afterWrite !== state.writeEpoch) {
    return state
  }
  if (message._tag === 'FailedReadViewedFiles') {
    return { ...state, read: { _tag: 'Failed', message: message.message, previous: state.read.previous } }
  }
  const { output } = message
  if (output._tag !== 'Found') {
    return { ...state, read: { _tag: 'Failed', message: readFailureMessage(output), previous: state.read.previous } }
  }
  return {
    ...state,
    read: { _tag: 'Found', answer: output.viewedFiles },
    writes: writesAfterAnswer(state.writes, output.viewedFiles),
  }
}

export interface WriteViewedRequest {
  readonly write: PullRequestFileViewedWrite
  readonly writeId: number
}

export const pressViewedFile = (
  state: ViewedFilesState,
  options: { readonly path: string; readonly shownHeadSha: string | null },
): { readonly state: ViewedFilesState; readonly request: WriteViewedRequest } | null => {
  const answer = usableViewedAnswer(state, options.shownHeadSha)
  if (answer === null || options.shownHeadSha === null) {
    return null
  }
  const fileState = viewedFileStateIn(answer, options.path)
  if (fileState === 'unknown' || ownValueOf(state.writes, options.path)?._tag === 'Busy') {
    return null
  }
  const viewed = fileState !== 'viewed'
  const writeSeq = state.writeSeq + 1
  const abandonedRead = state.read._tag === 'Reading'
  const read: ViewedFilesRead = state.read._tag === 'Reading' && state.read.previous !== null ? { _tag: 'Found', answer: state.read.previous } : state.read
  return {
    state: {
      ...state,
      read,
      writeSeq,
      writeEpoch: state.writeEpoch + 1,
      rereadWanted: state.rereadWanted || abandonedRead,
      writes: { ...state.writes, [options.path]: { _tag: 'Busy', writeId: writeSeq, viewed } },
    },
    request: {
      write: { path: options.path, viewed, expectedHeadSha: options.shownHeadSha },
      writeId: writeSeq,
    },
  }
}

type SettledWriteOutcome =
  | { readonly _tag: 'Done' }
  | { readonly _tag: 'HeadMoved'; readonly headSha: string }
  | { readonly _tag: 'Unconfirmed'; readonly message: string }
  | { readonly _tag: 'Failed'; readonly message: string }

const outcomeOfWriteOutput = (output: PullRequestFileViewedOutput): SettledWriteOutcome => {
  return Match.value(output).pipe(
    Match.tag('Done', () => ({ _tag: 'Done' }) as const),
    Match.tag('HeadMoved', output => ({ _tag: 'HeadMoved', headSha: output.headSha }) as const),
    Match.tag('NotPermitted', 'Blocked', output => ({ _tag: 'Failed', message: output.message }) as const),
    Match.tag('Unconfirmed', output => ({ _tag: 'Unconfirmed', message: output.message }) as const),
    Match.tag(
      'SignInRequired',
      'NotFound',
      'UnsupportedHost',
      'ForgeRequestFailed',
      output => ({ _tag: 'Failed', message: readFailureMessage(output) }) as const,
    ),
    Match.exhaustive,
  )
}

const withAnswer = (read: ViewedFilesRead, answer: PullRequestViewedFiles): ViewedFilesRead => {
  return Match.valueTags(read, {
    Failed: read => {
      return { _tag: 'Failed', message: read.message, previous: answer } as const
    },
    Reading: () => {
      return { _tag: 'Found', answer } as const
    },
    Found: () => {
      return { _tag: 'Found', answer } as const
    },
    Unread: () => {
      return { _tag: 'Found', answer } as const
    },
  })
}

type SettledViewedHeadMove = { readonly _tag: 'Ignored' } | { readonly _tag: 'Moved'; readonly headSha: string }

export interface SettledViewedWrite {
  readonly state: ViewedFilesState
  readonly fold: { readonly path: string; readonly open: boolean } | null
  readonly headMove: SettledViewedHeadMove | null
}

export const settleViewedWrite = (
  state: ViewedFilesState,
  message: Extract<ViewedFilesMessage, { readonly _tag: 'SucceededWriteFile' | 'FailedWriteFile' }>,
  target: PullRequestTarget | null,
  shownHeadSha: string | null,
): SettledViewedWrite | null => {
  if (target === null || !samePullRequestTarget(target, message.pullRequest)) {
    return null
  }
  const { path } = message.write
  const busy = ownValueOf(state.writes, path)
  if (busy === undefined || busy._tag !== 'Busy' || busy.writeId !== message.writeId) {
    return null
  }
  const outcome = message._tag === 'FailedWriteFile' ? { _tag: 'Unconfirmed' as const, message: message.message } : outcomeOfWriteOutput(message.output)
  const writeEpoch = state.writeEpoch + 1
  const restWrites = Record.remove(state.writes, path)
  const wasReading = state.read._tag === 'Reading'
  const baseRead: ViewedFilesRead =
    state.read._tag === 'Reading' ? (state.read.previous === null ? { _tag: 'Unread' } : { _tag: 'Found', answer: state.read.previous }) : state.read
  const needsRead = state.rereadWanted || wasReading
  if (outcome._tag === 'Unconfirmed') {
    return {
      state: {
        ...state,
        writeEpoch,
        rereadWanted: true,
        writes: {
          ...restWrites,
          [path]: { _tag: 'Unconfirmed', message: outcome.message, viewed: message.write.viewed, expectedHeadSha: message.write.expectedHeadSha },
        },
        read: baseRead,
      },
      fold: null,
      headMove: null,
    }
  }
  if (outcome._tag === 'Done') {
    const baseAnswer = latestAnswerOf(baseRead)
    const applies = baseAnswer !== null && baseAnswer.headSha === message.write.expectedHeadSha && shownHeadSha === baseAnswer.headSha
    const read = applies
      ? withAnswer(baseRead, {
          ...baseAnswer,
          states: { ...baseAnswer.states, [path]: message.write.viewed ? 'viewed' : 'unviewed' },
        })
      : baseRead
    return {
      state: { ...state, read, writeEpoch, rereadWanted: needsRead || !applies, writes: restWrites },
      fold: applies ? { path, open: !message.write.viewed } : null,
      headMove: null,
    }
  }
  if (outcome._tag === 'HeadMoved') {
    const ignored = outcome.headSha === shownHeadSha || message.write.expectedHeadSha !== shownHeadSha
    if (ignored) {
      return {
        state: { ...state, read: baseRead, writeEpoch, rereadWanted: true, writes: restWrites },
        fold: null,
        headMove: { _tag: 'Ignored' },
      }
    }
    return {
      state: {
        ...state,
        read: baseRead,
        writeEpoch,
        rereadWanted: needsRead,
        writes: { ...restWrites, [path]: { _tag: 'HeadMoved', headSha: outcome.headSha } },
      },
      fold: null,
      headMove: { _tag: 'Moved', headSha: outcome.headSha },
    }
  }
  return {
    state: { ...state, read: baseRead, writeEpoch, rereadWanted: needsRead, writes: { ...restWrites, [path]: { _tag: 'Failed', message: outcome.message } } },
    fold: null,
    headMove: null,
  }
}

export const forgottenViewedFilesState = (state: ViewedFilesState): ViewedFilesState => ({
  read: { _tag: 'Unread' },
  writes: {},
  readSeq: state.readSeq,
  writeSeq: state.writeSeq,
  writeEpoch: state.writeEpoch,
  foldsSeeded: false,
  rereadWanted: false,
  extraReadHead: null,
  more: { _tag: 'Idle' },
})

export interface ViewedFoldSeeds {
  readonly state: ViewedFilesState
  readonly foldedPaths: ReadonlyArray<string>
}

export const seedViewedFoldsOf = (state: ViewedFilesState, files: ReadonlyArray<{ readonly path: string }>, shownHeadSha: string | null): ViewedFoldSeeds => {
  if (state.foldsSeeded) {
    return { state, foldedPaths: [] }
  }
  const answer = usableViewedAnswer(state, shownHeadSha)
  if (answer === null) {
    return { state, foldedPaths: [] }
  }
  const foldedPaths = files.flatMap(file => (viewedFileStateIn(answer, file.path) === 'viewed' ? [file.path] : []))
  return { state: { ...state, foldsSeeded: true }, foldedPaths }
}
