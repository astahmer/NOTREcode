import { Schema } from 'effect'

export const ShownDiff = Schema.TaggedUnion({
  AllChanges: {
    headSha: Schema.NullOr(Schema.String),
  },
  OneCommit: {
    sha: Schema.String,
    parentSha: Schema.NullOr(Schema.String),
  },
})
export type ShownDiff = typeof ShownDiff.Type

export const commitsOfShownDiff = (shown: ShownDiff): { readonly newSide: string | null; readonly oldSide: string | null } =>
  shown._tag === 'AllChanges' ? { newSide: shown.headSha, oldSide: null } : { newSide: shown.sha, oldSide: shown.parentSha }
