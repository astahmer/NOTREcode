import { Schema } from 'effect'
import { PULL_REQUEST_FILES_FIRST_PAGES, PULL_REQUEST_FILES_LIMIT, PULL_REQUEST_FILES_PAGE_LIMIT } from '../../domain/pull-request-files.ts'
import type { PullRequestFile } from '../../domain/pull-request-files.ts'

export const FilePageEntry = Schema.Struct({
  nextPage: Schema.Int,
  loading: Schema.Boolean,
  failure: Schema.NullOr(Schema.String),
})
export type FilePageEntry = typeof FilePageEntry.Type

export const FilePagesState = Schema.Struct({
  entries: Schema.Record(Schema.String, FilePageEntry),
})
export type FilePagesState = typeof FilePagesState.Type

export const initialFilePagesState: FilePagesState = { entries: {} }

// oxlint-disable-next-line antislop/no-export-bag -- the file pages state seam: the detail panel tracks per-diff page entries and limits through these pure helpers, and the page state tests drive them by name
export const initialFilePageEntry = (): FilePageEntry => ({ nextPage: PULL_REQUEST_FILES_FIRST_PAGES + 1, loading: false, failure: null })

export const filePageLimitReached = (filesCount: number, entry: FilePageEntry): boolean =>
  filesCount >= PULL_REQUEST_FILES_LIMIT || entry.nextPage > PULL_REQUEST_FILES_PAGE_LIMIT

export interface FilePageIdentity {
  readonly pullRequest: string
  readonly baseBranch: string | null
  readonly headSha: string | null
  readonly commitSha: string | null
  readonly firstRead: ReadonlyArray<PullRequestFile>
}

export type FilePageRelation = 'same' | 'base-became-known' | 'changed'

const sameFileInPage = (left: PullRequestFile, right: PullRequestFile): boolean =>
  left.path === right.path &&
  left.previousPath === right.previousPath &&
  left.status === right.status &&
  left.additions === right.additions &&
  left.deletions === right.deletions &&
  left.patch === right.patch

const sameFirstRead = (left: ReadonlyArray<PullRequestFile>, right: ReadonlyArray<PullRequestFile>): boolean =>
  left.length === right.length &&
  left.every((file, index) => {
    const other = right[index]
    return other !== undefined && sameFileInPage(file, other)
  })

export const filePageRelationOf = (before: FilePageIdentity, after: FilePageIdentity): FilePageRelation => {
  if (
    before.pullRequest !== after.pullRequest ||
    before.headSha !== after.headSha ||
    before.commitSha !== after.commitSha ||
    !sameFirstRead(before.firstRead, after.firstRead)
  ) {
    return 'changed'
  }
  if (before.baseBranch === after.baseBranch) {
    return 'same'
  }
  return before.baseBranch === null && after.baseBranch !== null ? 'base-became-known' : 'changed'
}

export const moveFilePageEntry = (state: FilePagesState, fromKey: string, toKey: string): FilePagesState => {
  if (fromKey === toKey || !Object.hasOwn(state.entries, fromKey)) {
    return state
  }
  const entry = state.entries[fromKey]
  if (entry === undefined) {
    return state
  }
  const entries = { ...state.entries }
  delete entries[fromKey]
  entries[toKey] = entry
  return { entries }
}

export const filePageEntryOf = (state: FilePagesState, diffKey: string): FilePageEntry =>
  Object.hasOwn(state.entries, diffKey) ? (state.entries[diffKey] ?? initialFilePageEntry()) : initialFilePageEntry()

export const forgetFilePageEntry = (state: FilePagesState, diffKey: string): FilePagesState => {
  if (!Object.hasOwn(state.entries, diffKey)) {
    return state
  }
  const entries = { ...state.entries }
  delete entries[diffKey]
  return { entries }
}

const withEntry = (state: FilePagesState, diffKey: string, entry: FilePageEntry): FilePagesState => ({
  entries: { ...state.entries, [diffKey]: entry },
})

interface LoadMoreFilePageStart {
  readonly state: FilePagesState
  readonly page: number | null
}

export const startLoadMoreFilePage = (state: FilePagesState, diffKey: string): LoadMoreFilePageStart => {
  const entry = filePageEntryOf(state, diffKey)
  if (entry.loading) {
    return { state, page: null }
  }
  return {
    state: withEntry(state, diffKey, { ...entry, loading: true, failure: null }),
    page: entry.nextPage,
  }
}

export const receiveMoreFilePage = (state: FilePagesState, diffKey: string, page: number): FilePagesState => {
  const entry = filePageEntryOf(state, diffKey)
  return entry.loading && entry.nextPage === page ? withEntry(state, diffKey, { nextPage: page + 1, loading: false, failure: null }) : state
}

export const failMoreFilePage = (state: FilePagesState, diffKey: string, page: number, message: string): FilePagesState => {
  const entry = filePageEntryOf(state, diffKey)
  return entry.loading && entry.nextPage === page ? withEntry(state, diffKey, { nextPage: entry.nextPage, loading: false, failure: message }) : state
}

export const headMovedFilePage = (state: FilePagesState, diffKey: string, page: number): FilePagesState => {
  const entry = filePageEntryOf(state, diffKey)
  return entry.loading && entry.nextPage === page ? withEntry(state, diffKey, { nextPage: entry.nextPage, loading: false, failure: null }) : state
}
