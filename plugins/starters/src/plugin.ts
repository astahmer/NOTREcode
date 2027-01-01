import { contribute } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { installationProject, registeredProject, unregisteredProjectHint } from '@notrecode/runtime-contracts/registered-project'
import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { Cache, Duration, Effect, Exit, FileSystem, Path } from 'effect'
import { startersList, StartersProjectNotFound } from './contracts.ts'
import { deriveStarters } from './derive.ts'
import { readFacts } from './facts.ts'
import type { StarterScreens } from './screens.ts'
import { starterSuggestions, startersSlot } from './ui-metadata.ts'
/** The reads `registeredProject` makes: the installation's own project and the registered ones. */
const projectReads = { info: 'runtime.info', list: 'projects.list' } as const


/**
 * Three starter tasks for an empty thread (VISION §2.14). The project comes from the installation (`runtime.info`), or is
 * that same one or one `projects.list` already names: no caller can use this read to look into a directory it was not given. The tasks are
 * titles and prompts built from the project's README, package scripts, test files and open TODOs; nothing is read from
 * outside the project and nothing is sent.
 */

/** The project a caller named, when it is registered (`registeredProject`); any other folder is refused. */
const knownProject = (project: string, own: string | null) =>
  Effect.flatMap(registeredProject(projectReads, project, own), known =>
    known === null ? Effect.fail(new StartersProjectNotFound({ project, hint: unregisteredProjectHint })) : Effect.succeed(known),
  )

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

      const project = dependencies.project ?? installationProject(projectReads)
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
