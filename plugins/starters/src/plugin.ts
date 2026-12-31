import { contribute } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { Cache, Duration, Effect, Exit, FileSystem, Option, Path, Schema } from 'effect'
import { startersList, StartersProjectNotFound } from './contracts.ts'
import { deriveStarters } from './derive.ts'
import { readFacts } from './facts.ts'
import type { StarterScreens } from './screens.ts'
import { starterSuggestions, startersSlot } from './ui-metadata.ts'

/**
 * Three starter tasks for an empty thread (VISION §2.14). The project comes from the installation (`runtime.info`), or is
 * that same one or one `projects.list` already names: no caller can use this read to look into a directory it was not given. The tasks are
 * titles and prompts built from the project's README, package scripts, test files and open TODOs; nothing is read from
 * outside the project and nothing is sent.
 */

/** The one field of `runtime.info` this plugin reads. */
const RuntimeWhere = Schema.Struct({ project: Schema.NullOr(Schema.String) })
const decodeWhere = Schema.decodeUnknownOption(RuntimeWhere)

const registered = (operationId: string) =>
  Effect.flatMap(Effect.service(Kernel), kernel => Effect.map(Effect.option(kernel.operation(operationId)), Option.isSome))

/** The project this installation runs for; null for a bare kernel, an installation without one, or a refused read. */
const projectOf = Effect.gen(function* () {
  if (!(yield* registered('runtime.info'))) return null
  const kernel = yield* Kernel
  const info = decodeWhere(yield* kernel.invokeEncoded('runtime.info', {}))

  return Option.isNone(info) ? null : info.value.project
  // A runtime that refuses the read answers "no project": the empty page then draws nothing, which is what a projectless
  // installation looks like anyway. A project folder that is missing still fails, in readFacts.
}).pipe(Effect.orElseSucceed(() => null))

const Known = Schema.Struct({ projects: Schema.Array(Schema.Struct({ path: Schema.String })) })
const decodeKnown = Schema.decodeUnknownOption(Known)

/**
 * The project a caller named, when it is the installation's own or `projects.list` names it too; a refused or absent list
 * knows none. The list alone is not enough: it holds no project before the first thread ran in it, which is exactly when
 * the tasks help most. The own one is compared by its real path, because a page may hold it through a link.
 */
const knownProject = Effect.fn('known project')(function* (project: string, own: string | null) {
  const fs = yield* FileSystem.FileSystem
  const real = (folder: string) => fs.realPath(folder).pipe(Effect.orElseSucceed(() => folder))
  if (own !== null && (own === project || (yield* real(own)) === (yield* real(project)))) return own
  const kernel = yield* Kernel
  const listed = (yield* registered('projects.list'))
    ? decodeKnown(yield* kernel.invokeEncoded('projects.list', { images: false }).pipe(Effect.orElseSucceed(() => null)))
    : Option.none()
  if (Option.isSome(listed) && listed.value.projects.some(known => known.path === project)) return project

  return yield* new StartersProjectNotFound({ project, hint: 'Pick a project the server knows, or add this folder first: notre projects add <folder>' })
})

/** How long a project's tasks are kept: a new thread soon after another reads no file again, and a finished TODO is gone by the next sitting. */
const keptFor = Duration.minutes(10)

export interface StartersDependencies {
  /** Where the project is; default: `runtime.info` per call. A test passes its own directory. */
  readonly project?: Effect.Effect<string | null, never, Kernel>
  /** `phone` (default) draws the tasks on a phone's new thread only; `everywhere` also on a wide page and in the terminal; `none` draws none. */
  readonly screens?: StarterScreens
}

export const startersPlugin = (dependencies: StartersDependencies = {}) => {
  const screens = dependencies.screens ?? 'phone'

  return definePlugin({
    id: 'starters',
    version: '0.1.0',
    operations: [screens === 'everywhere' ? { ...startersList, exposure: ['default'] } : startersList],
    setup: Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path

      const project = dependencies.project ?? projectOf
      // One read per project: pages that ask at once share it, and a read that failed is not kept.
      const tasksOf = yield* Cache.makeWith(
        (root: string) => Effect.map(readFacts({ fs, path, root }), facts => ({ tasks: deriveStarters(facts), unreadable: facts.unreadable })),
        { capacity: 32, timeToLive: exit => (Exit.isSuccess(exit) ? keptFor : Duration.zero) },
      )

      return [
        contribute(startersList).impl({
          name: 'project',
          run: input =>
            Effect.gen(function* () {
              const own = yield* project
              const root = input.project === undefined ? own : yield* knownProject(input.project, own).pipe(Effect.provideService(FileSystem.FileSystem, fs))
              if (root === null) return { project: null, tasks: [], unreadable: 0 }

              return { project: root, ...(yield* Cache.get(tasksOf, root)) }
            }),
        }),
        contributeUi({
          plugin: 'starters',
          entries: screens === 'none' ? [] : [startersSlot(screens), ...(screens === 'everywhere' ? [starterSuggestions] : [])],
        }),
      ]
    }),
  })
}
