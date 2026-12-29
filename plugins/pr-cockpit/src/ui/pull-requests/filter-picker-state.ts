import { Schema } from 'effect'
import { PullRequestFilterOptionKind } from '../../domain/pull-request-filter-options.ts'
import { ProjectFilter } from '../../domain/project-filter.ts'
import { LABEL_FILTER_MAX, LabelFilter, sameLabelName } from '../../domain/pull-request-filters.ts'
import { FoundFilterOptions } from '../queries/list-filter-options.ts'
import { PullRequestListUnreadable } from '../queries/list-pull-requests.ts'
import { RemoteAnswer } from '../queries/remote-answer.ts'

export const FilterPickerKind = Schema.Union([PullRequestFilterOptionKind, Schema.Literal('projects')])
export type FilterPickerKind = typeof FilterPickerKind.Type

const ForgeOptionsPicker = Schema.Struct({
  kind: PullRequestFilterOptionKind,
  search: Schema.String,
  ticked: LabelFilter,
  options: RemoteAnswer(FoundFilterOptions, PullRequestListUnreadable),
})

const ProjectPicker = Schema.Struct({ kind: Schema.Literal('projects'), search: Schema.String, ticked: ProjectFilter })

export const FilterPickerState = Schema.Union([ForgeOptionsPicker, ProjectPicker])
export type FilterPickerState = typeof FilterPickerState.Type
export type ForgeOptionsPicker = typeof ForgeOptionsPicker.Type

// oxlint-disable-next-line antislop/no-export-bag -- the filter picker state: the filter picker dialog and list panel and its message schema share the picker state schema, kinds and label and project toggle helpers
export const isLabelTicked = (ticked: LabelFilter, name: string): boolean => ticked.some(each => sameLabelName(each, name))

export const toggleLabel = (ticked: LabelFilter, name: string): LabelFilter => {
  if (isLabelTicked(ticked, name)) {
    return ticked.filter(each => !sameLabelName(each, name))
  }
  return ticked.length >= LABEL_FILTER_MAX ? ticked : [...ticked, name]
}

export const toggleProject = (ticked: ProjectFilter, path: string): ProjectFilter =>
  ticked.includes(path) ? ticked.filter(each => each !== path) : [...ticked, path]
