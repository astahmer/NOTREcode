import { Schema } from 'effect'

export const ForgeHost = Schema.String.check(Schema.isNonEmpty(), Schema.isLowercased(), Schema.isTrimmed()).pipe(Schema.brand('ForgeHost'))
export type ForgeHost = typeof ForgeHost.Type

export const RepositoryRef = Schema.Struct({
  host: ForgeHost,
  owner: Schema.NonEmptyString,
  name: Schema.NonEmptyString,
})
export type RepositoryRef = typeof RepositoryRef.Type

export const repositorySlug = (repository: RepositoryRef): string => `${repository.owner}/${repository.name}`

export const repositoryKey = (repository: RepositoryRef): string => `${repository.host}/${repository.owner}/${repository.name}`.toLowerCase()

export const RepositoryUnreadableReason = Schema.Literals(['not-a-repository', 'no-origin', 'unrecognized-remote', 'git-unavailable', 'git-failed'])
export type RepositoryUnreadableReason = typeof RepositoryUnreadableReason.Type

export const ProjectRef = Schema.Struct({
  path: Schema.String,
  name: Schema.String,
})
export type ProjectRef = typeof ProjectRef.Type
