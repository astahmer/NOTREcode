import { Schema } from 'effect'
import { AUTHOR_FILTER_ME, authorFilterOf, authorOfFilter, sameAuthorFilter } from './pull-request-filters.ts'
import type { AuthorFilter, LabelFilter } from './pull-request-filters.ts'
import { PullRequestAuthor, PullRequestLabel } from './pull-request.ts'
import type { PullRequestListEntry } from './pull-request.ts'

export const PullRequestFilterOptionKind = Schema.Literals(['authors', 'labels'])
export type PullRequestFilterOptionKind = typeof PullRequestFilterOptionKind.Type

export const PullRequestFilterOptions = Schema.Struct({
  authors: Schema.Array(PullRequestAuthor),
  labels: Schema.Array(PullRequestLabel),
  truncated: Schema.Boolean,
})
export type PullRequestFilterOptions = typeof PullRequestFilterOptions.Type

const authorOptionKey = (author: PullRequestAuthor): string => authorFilterOf(author).toLowerCase()

const labelOptionKey = (label: PullRequestLabel): string => label.name.toLowerCase()

const distinctByKey = <Option>(options: ReadonlyArray<Option>, keyOf: (option: Option) => string): ReadonlyArray<Option> => {
  const byKey = new Map<string, Option>()
  for (const option of options) {
    if (!byKey.has(keyOf(option))) {
      byKey.set(keyOf(option), option)
    }
  }
  return [...byKey].toSorted(([left], [right]) => (left < right ? -1 : 1)).map(([, option]) => option)
}

// oxlint-disable-next-line antislop/no-export-bag -- the filter option merge seam: contracts, forge readers and the filter option tests share option kinds, merging and author and label choice helpers
export const mergePullRequestFilterOptions = (reads: ReadonlyArray<PullRequestFilterOptions>, limit: number): PullRequestFilterOptions => {
  const authors = distinctByKey(
    reads.flatMap(read => read.authors),
    authorOptionKey,
  )
  const labels = distinctByKey(
    reads.flatMap(read => read.labels),
    labelOptionKey,
  )
  return {
    authors: authors.slice(0, limit),
    labels: labels.slice(0, limit),
    truncated: reads.some(read => read.truncated) || authors.length > limit || labels.length > limit,
  }
}

export interface PullRequestFilterChoice<Option> {
  readonly key: string
  readonly option: Option
  readonly loadedCount: number
}

interface ChoiceSources<Option> {
  readonly loaded: ReadonlyArray<Option>
  readonly offered: ReadonlyArray<Option>
  readonly offeredFor: string | null
  readonly search: string
  readonly applied: ReadonlyArray<Option>
  readonly ticked: ReadonlyArray<Option>
}

const choicesOf = <Option>(
  sources: ChoiceSources<Option>,
  keyOf: (option: Option) => string,
  textOf: (option: Option) => string,
): ReadonlyArray<PullRequestFilterChoice<Option>> => {
  const sought = sources.search.trim().toLowerCase()
  const matchesSearch = (option: Option) => textOf(option).toLowerCase().includes(sought)
  const loadedByKey = new Map<string, PullRequestFilterChoice<Option>>()
  for (const option of sources.loaded) {
    const key = keyOf(option)
    const known = loadedByKey.get(key)
    loadedByKey.set(key, { key, option: known?.option ?? option, loadedCount: (known?.loadedCount ?? 0) + 1 })
  }
  const loaded = [...loadedByKey.values()]
    .filter(choice => matchesSearch(choice.option))
    .toSorted((left, right) => right.loadedCount - left.loadedCount || (left.key < right.key ? -1 : 1))
  const offeredByKey = new Map(sources.offered.map(option => [keyOf(option), option]))
  const offered = distinctByKey(sources.offered, keyOf)
    .filter(option => !loadedByKey.has(keyOf(option)) && (sources.offeredFor === sought || matchesSearch(option)))
    .map(option => ({ key: keyOf(option), option, loadedCount: 0 }))
  const found = [...loaded, ...offered]
  const known = (option: Option): PullRequestFilterChoice<Option> => {
    const key = keyOf(option)
    return loadedByKey.get(key) ?? { key, option: offeredByKey.get(key) ?? option, loadedCount: 0 }
  }
  const applied = sources.applied.map(known)
  const appliedKeys = new Set(applied.map(choice => choice.key))
  const rest = found.filter(choice => !appliedKeys.has(choice.key))
  const restKeys = new Set(rest.map(choice => choice.key))
  const leftOut = sources.ticked.map(known).filter(choice => !appliedKeys.has(choice.key) && !restKeys.has(choice.key))
  return [...applied, ...leftOut, ...rest]
}

export interface PullRequestFilterChoicesRequest {
  readonly loaded: ReadonlyArray<PullRequestListEntry>
  readonly offered: PullRequestFilterOptions | null
  readonly offeredFor: string | null
  readonly search: string
}

export const authorChoicesOf = (
  request: PullRequestFilterChoicesRequest & { readonly picked: AuthorFilter },
): ReadonlyArray<PullRequestFilterChoice<PullRequestAuthor>> =>
  choicesOf(
    {
      ...request,
      loaded: request.loaded.flatMap(entry => (entry.author === null ? [] : [entry.author])),
      offered: request.offered?.authors ?? [],
      applied: request.picked === '' || sameAuthorFilter(request.picked, AUTHOR_FILTER_ME) ? [] : [authorOfFilter(request.picked)],
      ticked: [],
    },
    authorOptionKey,
    author => author.login,
  )

const unknownLabel = (name: string): PullRequestLabel => ({ name, color: '' })

export const labelChoicesOf = (
  request: PullRequestFilterChoicesRequest & { readonly applied: LabelFilter; readonly ticked: LabelFilter },
): ReadonlyArray<PullRequestFilterChoice<PullRequestLabel>> =>
  choicesOf(
    {
      ...request,
      loaded: request.loaded.flatMap(entry => entry.labels),
      offered: request.offered?.labels ?? [],
      applied: request.applied.map(unknownLabel),
      ticked: request.ticked.map(unknownLabel),
    },
    labelOptionKey,
    label => label.name,
  )
