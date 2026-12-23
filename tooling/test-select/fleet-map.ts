import { captureProcess } from '@notrecode/kernel/bounded-output'
import { Clock, Config, Effect, FileSystem, Option, Path, Schema } from 'effect'
import { configuredWorkers } from '../test-remote/configured.ts'
import { parseWorkerList } from '../test-remote/worker.ts'
import { decodeRecord, mergeRecord } from './merge-record.ts'

/**
 * The fleet's test map in this checkout. main-check records what every unit file loaded and read after each push and
 * keeps it on the landers (`LANDER_TEST_MAP`, tooling/land-queue); a fresh workspace has none, and without one the
 * selector can only answer "everything". This copies that map to where `select` already reads it
 * (`node_modules/.vitest`), asks again once it was not checked for an hour, and says how old it is.
 *
 * It comes from the first configured fleet worker that answers, or from `NOTRECODE_TEST_MAP`: a folder on this machine
 * (a lander's own map) or `<ssh target>:<folder>`.
 */

const cacheDir = 'node_modules/.vitest'
/** Where Vitest keeps its record: `<cacheDir>/vitest/<sha1 of the root project's name>`, and that name is empty here. */
const vitestDir = `${cacheDir}/vitest/da39a3ee5e6b4b0d3255bfef95601890afd80709`
const noteFile = `${cacheDir}/fleet-map.json`
/** The landers' map folder, relative to the home an SSH login starts in. */
const remoteFolder = 'fleet/test-map'

/** How long a map is used before the fleet is asked for a newer one, and how long a fleet that did not answer is left alone. */
const askAgainMs = 60 * 60_000
const retryMs = 5 * 60_000

/** What this checkout knows about its copy: the commit of main it was recorded on, when, and when the fleet was last asked. */
const Note = Schema.fromJsonString(
  Schema.Struct({
    sha: Schema.String,
    recordedAt: Schema.Number,
    from: Schema.String,
    askedAt: Schema.Number,
    /** `NOTRECODE_TEST_MAP` when the fleet was asked: naming another place asks at once. */
    named: Schema.String,
    /** Why the last question got no map; absent when it did. */
    failure: Schema.optionalKey(Schema.String),
  }),
)
type Note = typeof Note.Type

type TestMap =
  | { readonly _tag: 'Map'; readonly sha: string; readonly ageMs: number; readonly from: string; readonly warning?: string | undefined }
  | { readonly _tag: 'None'; readonly why: string }

type Source = { readonly _tag: 'Folder'; readonly folder: string } | { readonly _tag: 'Ssh'; readonly target: string; readonly folder: string }

class MapUnavailable extends Schema.TaggedError<MapUnavailable>()('MapUnavailable', { message: Schema.String }) {}

const folderPattern = /^[\w./~-]+$/u

/** `NOTRECODE_TEST_MAP`: a folder here, or `<ssh target>:<folder>`. Both parts reach a shell, so neither may hold more than a path. */
const sourceOf = (named: string): Source | undefined => {
  const colon = named.indexOf(':')
  if (colon === -1) return { _tag: 'Folder', folder: named }
  const target = parseWorkerList(`map=${named.slice(0, colon)}`)
  const folder = named.slice(colon + 1)
  return target._tag === 'Workers' && target.workers[0] !== undefined && folderPattern.test(folder)
    ? { _tag: 'Ssh', target: target.workers[0].sshTarget, folder }
    : undefined
}

const sources = Effect.fn('test map sources')(function* (root: string, named: string) {
  if (named !== '') {
    const source = sourceOf(named)
    return source === undefined ? yield* new MapUnavailable({ message: 'NOTRECODE_TEST_MAP is neither a folder nor `<ssh target>:<folder>`' }) : [source]
  }
  const { parsed } = yield* configuredWorkers(root)
  if (parsed._tag !== 'Workers') return yield* new MapUnavailable({ message: `${parsed.message}. ${parsed.hint}` })

  return parsed.workers.map((worker): Source => ({ _tag: 'Ssh', target: worker.sshTarget, folder: remoteFolder }))
})

const nameOf = (source: Source) => (source._tag === 'Ssh' ? source.target : source.folder)

/** One source's map copied into `into`; its `sha` alone when it is the one this checkout has. */
const copyFrom = Effect.fn('test map copy')(function* (input: { readonly source: Source; readonly into: string; readonly known: string }) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const { source, into } = input
  const failed = (why: string) => new MapUnavailable({ message: `${nameOf(source)}: ${why}` })
  const folder = source._tag === 'Folder' ? source.folder : into
  if (source._tag === 'Ssh') {
    yield* fs.makeDirectory(into, { recursive: true })
    // `known` is this checkout's own note, but it reaches a shell: only a commit id does.
    const known = /^[0-9a-f]{40}$/u.test(input.known) ? input.known : ''
    const files = 'f="sha dependencies.json reads.json results.json"; [ ! -e coverage.json ] || f="$f coverage.json"'
    const remote = `cd ${source.folder} || exit 1; if [ "$(cat sha)" = "${known}" ]; then f=sha; else ${files}; fi; COPYFILE_DISABLE=1 tar czf - $f`
    const copied = yield* captureProcess({
      command: 'sh',
      args: ['-c', 'ssh -o BatchMode=yes -o ConnectTimeout=4 -- "$1" "$2" | tar xzf - -C "$3"', 'sh', source.target, `sh -c '${remote}'`, into],
      timeout: '30 seconds',
      maxBytes: 64 * 1024,
    })
    if (copied.timedOut) return yield* failed('no answer in 30 s')
    if (!(yield* fs.exists(path.join(into, 'sha')))) return yield* failed(copied.stderr.trim().split('\n')[0] || 'it has no test map')
  }
  const sha = (yield* fs.readFileString(path.join(folder, 'sha')).pipe(Effect.mapError(() => failed('it has no test map')))).trim()
  const stamp = yield* fs.stat(path.join(folder, 'sha'))
  const recordedAt = Option.match(stamp.mtime, { onNone: () => 0, onSome: date => date.getTime() })

  return { sha, recordedAt, from: nameOf(source), folder }
})

const replace = Effect.fn('test map replace')(function* (file: string, text: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  yield* fs.makeDirectory(path.dirname(file), { recursive: true })
  yield* fs.writeFileString(`${file}.next`, text)
  yield* fs.rename(`${file}.next`, file)
})

/** A copied map put where `select` reads it, with this checkout's own later runs folded in. A torn copy installs nothing. */
const install = Effect.fn('test map install')(function* (input: { readonly root: string; readonly folder: string; readonly from: string }) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const text = (file: string) => Effect.option(fs.readFileString(file))
  const fresh = Option.flatMap(yield* text(path.join(input.folder, 'dependencies.json')), decodeRecord)
  const reads = yield* text(path.join(input.folder, 'reads.json'))
  const whole = Option.isSome(reads) && Option.isSome(Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown))(reads.value))
  if (Option.isNone(fresh) || !whole) return yield* new MapUnavailable({ message: `${input.from}: its test map is incomplete` })
  const target = path.join(input.root, vitestDir, 'dependencies.json')
  const own = Option.flatMap(yield* text(target), decodeRecord)
  const record = Option.match(own, { onNone: () => fresh.value, onSome: from => mergeRecord({ into: fresh.value, from, unite: true }).record })
  yield* replace(target, JSON.stringify(record))
  yield* replace(path.join(input.root, cacheDir, 'reads.json'), reads.value)
  for (const file of ['results.json', 'coverage.json']) {
    const extra = yield* text(path.join(input.folder, file))
    if (Option.isSome(extra)) yield* replace(path.join(input.root, cacheDir, file), extra.value)
  }
})

/** The map this checkout selects from, fetched when it is missing or was not checked for an hour. It never fails: no map is an answer with its reason. */
const ensure = Effect.fn('test map ensure')(function* (root: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const now = yield* Clock.currentTimeMillis
  const named = (yield* Config.String('NOTRECODE_TEST_MAP').pipe(Config.withDefault(''))).trim()
  const file = path.join(root, noteFile)
  const installed = yield* fs.exists(path.join(root, vitestDir, 'dependencies.json'))
  const note = Option.flatMap(yield* Effect.option(fs.readFileString(file)), Schema.decodeUnknownOption(Note))
  const had = Option.filter(note, value => value.sha !== '' && installed)
  const answer = (value: Note): TestMap =>
    value.sha === ''
      ? { _tag: 'None', why: value.failure ?? 'the fleet has no test map' }
      : {
          _tag: 'Map',
          sha: value.sha,
          ageMs: Math.max(0, now - value.recordedAt),
          from: value.from,
          ...(value.failure === undefined ? {} : { warning: value.failure }),
        }
  const usable = Option.isSome(had) || Option.exists(note, value => value.sha === '')
  if (Option.isSome(note) && usable && note.value.named === named && now - note.value.askedAt < (note.value.failure === undefined ? askAgainMs : retryMs))
    return answer(note.value)

  const known = Option.match(had, {
    onNone: () => ({ sha: '', recordedAt: 0, from: '' }),
    onSome: ({ sha, recordedAt, from }) => ({ sha, recordedAt, from }),
  })
  // Nobody to ask costs nothing to find out again, so only an answer or a fleet that did not give one is remembered.
  let asked = false
  const next: Note = yield* Effect.scoped(
    Effect.gen(function* () {
      const candidates = yield* sources(root, named)
      asked = true
      const staging = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-test-map-' })
      const why: Array<string> = []
      const copies = candidates.map((source, at) =>
        copyFrom({ source, into: path.join(staging, String(at)), known: known.sha }).pipe(Effect.tapError(error => Effect.sync(() => why.push(error.message)))),
      )
      const copy = yield* Effect.raceAll(copies).pipe(Effect.mapError(() => new MapUnavailable({ message: why.join('; ') })))
      // A lander that is behind the one asked last never replaces a later map.
      if (copy.sha === known.sha || copy.recordedAt < known.recordedAt) return { ...known, named, askedAt: now }
      yield* install({ root, folder: copy.folder, from: copy.from })

      return { sha: copy.sha, recordedAt: copy.recordedAt, from: copy.from, named, askedAt: now }
    }),
  ).pipe(Effect.catch(error => Effect.succeed({ ...known, named, askedAt: now, failure: error.message })))
  if (asked) yield* Effect.ignore(replace(file, JSON.stringify(next)))

  return answer(next)
})

/** The record as it was before a run, folded back after it: a file that failed while loading records fewer modules than it needs. */
const keepingRows = Effect.fn('test map keep rows')(function* <A, E, R>(root: string, run: Effect.Effect<A, E, R>) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const file = path.join(root, vitestDir, 'dependencies.json')
  const read = Effect.map(Effect.option(fs.readFileString(file)), text => Option.flatMap(text, decodeRecord))
  const before = yield* read
  const result = yield* run
  const after = yield* read
  if (Option.isSome(before) && Option.isSome(after))
    yield* Effect.ignore(replace(file, JSON.stringify(mergeRecord({ into: before.value, from: after.value, unite: true }).record)))

  return result
})

const age = (ms: number) => {
  const minutes = Math.round(ms / 60_000)
  if (minutes < 60) return `${String(minutes)} min old`
  return minutes < 48 * 60 ? `${String(Math.round(minutes / 60))} h old` : `${String(Math.round(minutes / 1440))} days old`
}

/** The one line a run prints about its map. */
const describe = (map: TestMap) =>
  map._tag === 'Map'
    ? `test map: main ${map.sha.slice(0, 9)}, ${age(map.ageMs)}${map.warning === undefined ? '' : ` (no newer one: ${map.warning})`}`
    : `test map: none (${map.why}); the import graph answers instead, and it cannot see a file a test reads without importing it`

export class FleetMap {
  static readonly ensure = ensure
  static readonly describe = describe
  static readonly keepingRows = keepingRows
  static readonly sourceOf = sourceOf
  static readonly resultsFile = `${cacheDir}/results.json`
}
