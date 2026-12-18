import { Effect, FileSystem, Option, Path } from 'effect'
import type { LandingFleet, LandingLogResult } from './contracts.ts'
import { RefusedNote } from './refused.ts'

/**
 * The refusal note and gate log of one refused fleet line: `<directory>/refused/<bookmark>.txt` (written by the
 * consumer's refusal, cleared on the next push or enqueue) names the newest `<state>/gate-logs/<ts>-<bookmark>`
 * directory, and the failing gate's own log is its `<gate>.log` there. Only `.log` files inside a gate-logs folder named
 * for the bookmark are read, each cut to its last 4 000 characters, so one panel click never loads a whole gate log.
 */

const logTailChars = 4_000
const maxFiles = 8

const readOptional = (fs: FileSystem.FileSystem, file: string) => fs.readFileString(file).pipe(Effect.orElseSucceed(() => ''))

/** The log directory the refused note names, kept inside a `gate-logs` folder named for the bookmark. */
const gateDirFrom = (input: { readonly note: string; readonly path: Path.Path; readonly bookmark: string }): Option.Option<string> => {
  const line = input.note.split('\n').find(candidate => candidate.startsWith('gate log:'))
  const raw = line?.slice('gate log:'.length).trim() ?? ''
  if (raw === '' || raw.startsWith('none') || !input.path.isAbsolute(raw)) return Option.none()
  const normalized = input.path.normalize(raw)
  if (!normalized.split(input.path.sep).includes('gate-logs')) return Option.none()
  if (!normalized.endsWith(`-${input.path.normalize(input.bookmark)}`)) return Option.none()

  return Option.some(normalized)
}

/** The gate's own log first (`lint.log`), then its follow-up, then the rest by name. */
const orderedNames = (input: { readonly names: ReadonlyArray<string>; readonly gate: string | undefined }): ReadonlyArray<string> => {
  const preferred = input.gate === undefined ? [] : [`${input.gate}.log`, `${input.gate}.m3.log`]
  const rank = (name: string) => {
    const at = preferred.indexOf(name)

    return at === -1 ? preferred.length : at
  }

  return input.names
    .filter(name => name.endsWith('.log'))
    .toSorted((left, right) => rank(left) - rank(right) || left.localeCompare(right))
    .slice(0, maxFiles)
}

export const readFleetLog = Effect.fn('fleet log read')(function* (input: {
  readonly fs: FileSystem.FileSystem
  readonly path: Path.Path
  readonly fleet: LandingFleet
  readonly bookmark: string
  readonly gate: string | undefined
}): Effect.fn.Return<LandingLogResult> {
  const directory = input.path.dirname(input.fleet.ledger)
  const note = yield* readOptional(input.fs, RefusedNote.file({ path: input.path, directory, branch: input.bookmark }))
  const gateDir = Option.getOrUndefined(gateDirFrom({ note, path: input.path, bookmark: input.bookmark }))
  if (gateDir === undefined) return { note, gateDir: null, files: [], truncated: false }
  const names = yield* input.fs.readDirectory(gateDir).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))
  const ordered = orderedNames({ names, gate: input.gate })
  const raw = yield* Effect.forEach(
    ordered,
    name =>
      Effect.map(readOptional(input.fs, input.path.join(gateDir, name)), text => ({
        name,
        text,
      })),
    { concurrency: 4 },
  )
  const files = raw.map(file => (file.text.length > logTailChars ? { name: file.name, text: file.text.slice(-logTailChars) } : file))

  return { note, gateDir, files, truncated: raw.some(file => file.text.length > logTailChars) }
})
