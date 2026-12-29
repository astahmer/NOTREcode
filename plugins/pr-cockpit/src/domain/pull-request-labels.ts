import { Schema } from 'effect'

export const PullRequestLabelCandidate = Schema.Struct({
  name: Schema.String,
  color: Schema.String,
  description: Schema.NullOr(Schema.String),
})
export type PullRequestLabelCandidate = typeof PullRequestLabelCandidate.Type

export const PullRequestLabelCandidates = Schema.Struct({
  labels: Schema.Array(PullRequestLabelCandidate),
  hasMore: Schema.Boolean,
})
export type PullRequestLabelCandidates = typeof PullRequestLabelCandidates.Type

export const LabelChangeKind = Schema.Literals(['add', 'remove'])
export type LabelChangeKind = typeof LabelChangeKind.Type

export const LabelChangeRefusal = Schema.Struct({
  name: Schema.String,
  change: LabelChangeKind,
  message: Schema.String,
  /** The forge gave no answer (or a 5xx), so this label may or may not have changed. */
  unknown: Schema.optionalKey(Schema.Boolean),
})
export type LabelChangeRefusal = typeof LabelChangeRefusal.Type

export const PullRequestLabelsChange = Schema.Struct({
  add: Schema.Array(Schema.String),
  remove: Schema.Array(Schema.String),
})
export type PullRequestLabelsChange = typeof PullRequestLabelsChange.Type

export const ChangeLabelsResult = Schema.TaggedUnion({
  Done: {},
  PartlyChanged: { refused: Schema.Array(LabelChangeRefusal) },
  NotPermitted: { message: Schema.String },
  Blocked: { message: Schema.String },
})
export type ChangeLabelsResult = typeof ChangeLabelsResult.Type

// oxlint-disable-next-line antislop/no-export-bag -- the label change model: contracts, forge readers, labels state and the label tests share label selection, toggling, change folding and search matching
export const pullRequestLabelsChangeRefusal = (context: {
  readonly viewerMayLabel: boolean
  readonly forgeName: string
  readonly number: number
}): string | null => (context.viewerMayLabel ? null : `Your ${context.forgeName} permissions do not let you change the labels of #${context.number}.`)

export type SelectionDraft<T> = ReadonlyMap<string, { readonly item: T; readonly selected: boolean }>

export const emptySelection = <T>(): SelectionDraft<T> => new Map()

export const isSelected = <T>(draft: SelectionDraft<T>, key: string, hostSelected: boolean): boolean => draft.get(key)?.selected ?? hostSelected

export const toggleSelection = <T>(draft: SelectionDraft<T>, key: string, item: T, hostSelected: boolean): SelectionDraft<T> => {
  const next = new Map(draft)
  const selected = !isSelected(draft, key, hostSelected)
  if (selected === hostSelected) {
    next.delete(key)
  } else {
    next.set(key, { item, selected })
  }
  return next
}

export const selectionChanges = <T>(draft: SelectionDraft<T>, hostSelected: (key: string, item: T) => boolean) => {
  const add: Array<T> = []
  const remove: Array<T> = []
  for (const [key, { item, selected }] of draft) {
    if (selected === hostSelected(key, item)) {
      continue
    }
    const destination = selected ? add : remove
    destination.push(item)
  }
  return { add, remove }
}

// Letters NFKD leaves whole (ł, ø, ß) or splits with a spacing mark (Ŀ, ŉ), as T3’s path folds.

const SPECIAL_LATIN_FOLDS = new Map<string, string>([
  ['æ', 'ae'],
  ['ð', 'd'],
  ['đ', 'd'],
  ['ħ', 'h'],
  ['ı', 'i'],
  ['ĸ', 'q'],
  ['ł', 'l'],
  ['ŀ', 'l'],
  ['ŉ', 'n'],
  ['ŋ', 'n'],
  ['ø', 'o'],
  ['œ', 'oe'],
  ['ß', 'ss'],
  ['ŧ', 't'],
  ['þ', 'th'],
])

const foldLatinLetter = (letter: string): string => {
  const base = letter.normalize('NFD').replaceAll(/\p{M}+/gu, '')
  return SPECIAL_LATIN_FOLDS.get(base) ?? base
}

export const foldLabelSearchText = (text: string): string =>
  text
    .toLowerCase()
    .normalize('NFC')
    .replaceAll(/\p{Script=Latin}\p{M}*/gu, foldLatinLetter)
    .replaceAll('ς', 'σ')

export const matchingPullRequestLabels = <T extends { readonly name: string; readonly description: string | null }>(
  labels: ReadonlyArray<T>,
  query: string,
): ReadonlyArray<T> => {
  const needle = foldLabelSearchText(query.trim())
  if (needle.length === 0) {
    return labels
  }
  return labels.filter(label => foldLabelSearchText(`${label.name} ${label.description ?? ''}`).includes(needle))
}
