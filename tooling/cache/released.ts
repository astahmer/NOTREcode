import { Clock, Effect, Option } from 'effect'
import { quarantineList, SystemProject } from '../land-queue/system-project.ts'
import { git, type Tree } from './inputs.ts'

/**
 * Files that left the quarantine a short while ago. The list is no input of a pass (`vitest.config.ts` only chooses files
 * with it), so a pass from before a file was listed would answer for it the moment it is released, although it was listed
 * for being flaky. Its key therefore names the last commit that listed it: no earlier pass has that name, and the pass it
 * earns after its release is served like any other.
 */

/** Longer than a pass lives (three days, `passes.ts`): a file released before that has no pass from before its listing. */
const windowSeconds = 4 * 24 * 60 * 60

/** Every commit that changed the list, newest first: the ones in the window, and the one they started from. */
const versions = Effect.fn('cache quarantine versions')(function* (cwd: string) {
  const oldest = (yield* Clock.currentTimeMillis) / 1000 - windowSeconds
  const log = yield* git({ cwd, args: ['log', '--format=%H %ct', '--', quarantineList] })
  const commits = log.split('\n').flatMap(line => {
    const [sha, at] = line.split(' ')
    return sha === undefined || at === undefined ? [] : [{ sha, at: Number(at) }]
  })
  const before = commits.findLastIndex(({ at }) => at >= oldest) + 1

  return commits.slice(0, before + 1).map(({ sha }) => sha)
})

/**
 * The part of one file's key that says it was released, `undefined` for any other file. Where the history cannot be read
 * (a shallow clone, a gate helper's checkout without a commit, a version that does not decode) nobody knows what was released: the list itself is in every key.
 * The tree comes last, so the history is read beside it: both are git calls, and a gate makes them twice per batch.
 */
export const releasedIn = Effect.fn('cache released files')(function* (cwd: string) {
  const unknown = (tree: Tree) => () => `quarantine ${tree.get(quarantineList) ?? 'missing'}`
  if ((yield* git({ cwd, args: ['rev-parse', '--is-shallow-repository'] })).trim() !== 'false') return unknown
  const history = yield* Effect.option(versions(cwd))
  if (Option.isNone(history)) return unknown
  const lists = yield* Effect.forEach(
    history.value,
    sha =>
      git({ cwd, args: ['show', `${sha}:${quarantineList}`] }).pipe(
        Effect.option,
        Effect.map(text => Option.map(Option.flatMap(text, SystemProject.listedIn), files => ({ sha, files }))),
      ),
    { concurrency: 8 },
  )
  const known = Option.all(lists)
  if (Option.isNone(known)) return unknown
  const now = yield* SystemProject.quarantinedIn(cwd)
  const released = new Map<string, string>()
  for (const { sha, files } of known.value) for (const file of files) if (!now.has(file) && !released.has(file)) released.set(file, sha)

  return (_tree: Tree) => (file: string) => {
    const sha = released.get(file)
    return sha === undefined ? undefined : `released after ${sha}`
  }
})
