/* oxlint-disable antislop/no-export-bag -- the counts are one family: the reads and the appended events of one log, the trial's stop and its notice marker; each is read by its own caller and test, and a class would only add a level of nesting. */
import { Effect, FileSystem, Path } from 'effect'

/**
 * The counts of the output cap, kept as numbers only: one letter per event in `output-cap/counts.log` under the installation
 * home. `c` is a result cut, `r` a saved full text read again for the first time (one letter per file, see `markFirstRead`).
 * Nothing else is written: no command, no output. The trial's two numbers are settings (`claudeOutputCapTrialMinCuts`,
 * `claudeOutputCapTrialReadShare`); these are their defaults.
 */

export const defaultTrialMinimumCuts = 50
export const defaultTrialReadShare = 35

export interface OutputCapCounts {
  readonly cuts: number
  readonly reads: number
}

export interface TrialSettings {
  readonly minimumCuts: number
  /** The share of cut results read again, in percent. */
  readonly readShare: number
}

const logOf = (path: Path.Path, home: string) => path.join(home, 'output-cap', 'counts.log')

/** The counts so far; zero when nothing was cut yet or the file is missing. */
export const readCounts = Effect.fn('output cap counts')(function* (home: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const text = yield* fs.readFileString(logOf(path, home)).pipe(Effect.orElseSucceed(() => ''))
  let cuts = 0
  let reads = 0
  for (const letter of text) {
    if (letter === 'c') cuts += 1
    else if (letter === 'r') reads += 1
  }

  return { cuts, reads } satisfies OutputCapCounts
})

/** One event appended. A count that cannot be kept never fails the turn that made it. */
export const countEvent = (home: string, letter: 'c' | 'r') =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const file = logOf(path, home)
    yield* fs.makeDirectory(path.dirname(file), { recursive: true, mode: 0o700 })
    yield* fs.writeFileString(file, letter, { flag: 'a', mode: 0o600 })
  }).pipe(Effect.ignore)

/**
 * Whether this is the first read of a saved full text: a marker file created exclusively beside it. A second read of the
 * same file, by any later call, is not counted again. A marker that cannot be made counts nothing.
 */
export const markFirstRead = Effect.fn('output cap first read')(function* (fullTextPath: string) {
  const fs = yield* FileSystem.FileSystem

  const created = yield* fs.writeFileString(`${fullTextPath}.read`, '', { flag: 'wx', mode: 0o600 }).pipe(
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  )

  return created
})

/** The saved full texts a tool input names, under `folder`, each once: the folder is the installation's `output-cap` folder. */
export const fullTextsNamedIn = (text: string, folder: string) => {
  const escaped = folder.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return [...new Set(text.match(new RegExp(`${escaped}/[^"\\s\\\\]+\\.txt`, 'g')) ?? [])]
}

/** The trial has stopped: at least `minimumCuts` cuts, and more than `readShare` percent of them read again. */
export const trialStopped = (counts: OutputCapCounts, settings: TrialSettings) =>
  counts.cuts >= settings.minimumCuts && counts.reads * 100 > counts.cuts * settings.readShare

/** The notice that the trial stopped is posted once per installation: its marker is created exclusively, first come first served. */
export const claimStoppedNotice = Effect.fn('output cap stopped notice claim')(function* (home: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const file = path.join(home, 'output-cap', 'stopped-notice')
  yield* fs.makeDirectory(path.dirname(file), { recursive: true, mode: 0o700 })

  const created = yield* fs.writeFileString(file, '', { flag: 'wx', mode: 0o600 }).pipe(
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  )

  return created
})
