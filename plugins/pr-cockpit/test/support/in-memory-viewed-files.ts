import { Record } from 'effect'
import { PULL_REQUEST_VIEWED_FILES_FIRST_PAGES, PULL_REQUEST_VIEWED_FILES_PAGE_SIZE } from '../../src/domain/pull-request-viewed-files.ts'
import type {
  PullRequestFileViewedResult,
  PullRequestFileViewedWrite,
  PullRequestViewedFiles,
  ViewedFileState,
} from '../../src/domain/pull-request-viewed-files.ts'

export interface InMemoryViewedFiles {
  readonly states: Readonly<Record<string, ViewedFileState>>
  readonly truncated: boolean
}

export const noInMemoryViewedFiles: InMemoryViewedFiles = { states: {}, truncated: false }

export interface InMemoryViewedFilesWriteContext {
  readonly headSha: string
  readonly refusal: string | null
}

export interface InMemoryViewedFilesWriteOutcome {
  readonly files: InMemoryViewedFiles
  readonly result: PullRequestFileViewedResult
}

export const readInMemoryViewedFiles = (files: InMemoryViewedFiles, headSha: string, after?: string | null): PullRequestViewedFiles => {
  const entries = Object.entries(files.states)
  const offset = after === undefined || after === null ? 0 : Number(after)
  const start = Number.isInteger(offset) && offset >= 0 ? offset : 0
  const take =
    after === undefined || after === null ? PULL_REQUEST_VIEWED_FILES_PAGE_SIZE * PULL_REQUEST_VIEWED_FILES_FIRST_PAGES : PULL_REQUEST_VIEWED_FILES_PAGE_SIZE
  const slice = entries.slice(start, start + take)
  const next = start + slice.length
  const hasMore = next < entries.length
  return {
    headSha,
    states: Object.fromEntries(slice),
    truncated: after === undefined || after === null ? hasMore || files.truncated : hasMore,
    ...(hasMore ? { nextCursor: String(next) } : null),
  }
}

export const applyInMemoryFileViewedWrite = (
  files: InMemoryViewedFiles,
  write: PullRequestFileViewedWrite,
  { headSha, refusal }: InMemoryViewedFilesWriteContext,
): InMemoryViewedFilesWriteOutcome => {
  if (refusal !== null) {
    return { files, result: { _tag: 'NotPermitted', message: refusal } }
  }
  if (write.viewed) {
    if (headSha !== write.expectedHeadSha) {
      return { files, result: { _tag: 'HeadMoved', headSha } }
    }
    return { files: { ...files, states: { ...files.states, [write.path]: 'viewed' } }, result: { _tag: 'Done' } }
  }
  const states = Record.remove(files.states, write.path)
  return { files: { ...files, states }, result: { _tag: 'Done' } }
}
