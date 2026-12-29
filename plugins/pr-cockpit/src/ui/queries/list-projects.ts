import { KernelClient } from '@notrecode/web-plugin/client'
import { explainError } from '@notrecode/web-plugin/errors'
import { Effect, Schema } from 'effect'
import { prCockpitProjectsList } from '../../contracts/projects-list-contract.ts'

export class ProjectListUnreadable extends Schema.TaggedError<ProjectListUnreadable, { readonly brand: unique symbol }>()('ProjectListUnreadable', {
  message: Schema.String,
  hint: Schema.String.pipe(Schema.withConstructorDefault(Effect.succeed('retry, or ⌘K › Traces to see why'))),
}) {}

export const readProjects = Effect.fn('projects read')(function* () {
  const client = yield* KernelClient
  return yield* client
    .invoke(prCockpitProjectsList, {})
    .pipe(
      Effect.mapError(
        error =>
          new ProjectListUnreadable({ message: error._tag === 'PrCockpitProjectsUnavailable' ? `${error.message}. ${error.hint}` : explainError(error).text }),
      ),
    )
})
