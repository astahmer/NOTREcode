import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Console, Effect, FileSystem, Option, Path, Schema, Stdio } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { Results } from './hold-durations.ts'

/**
 * `node tooling/test-select/size-report.ts --fresh <record dir> --known <map dir>`: the unit files that grew slow, for
 * main-check's log. It names, and refuses nothing. Run from the checkout main-check tested, before its record replaces
 * the lander's map.
 *
 * - A known file whose recorded time passes `GREW_MS`. The record lets a file grow by a quarter a run at most
 *   (`holdDurations`), so a file of 5 s needs two slow runs in a row to get there: one slow run names no such file.
 * - A file added since the map's commit that takes over `NEW_MS`, with the commit that added it.
 *
 * The first line counts both, so ten runs can be counted from the log. A run whose known files cost over `BUSY` times what they did says so on each line: the host was busy, not the tests.
 */

const GREW_MS = 7500
const NEW_MS = 1000
const BUSY = 1.2

/** Each unit file `git log --diff-filter=A --name-only --format=%x00%h%x20%s` lists, with the commit that added it. */
export const addedFiles = (log: string): ReadonlyMap<string, string> =>
  new Map(
    log.split('\0').flatMap(entry => {
      const [commit = '', ...files] = entry.split('\n').filter(line => line !== '')
      return files.map(file => [file, commit] as const)
    }),
  )

export const sizeLines = (input: { readonly known: Results; readonly fresh: Results; readonly added: ReadonlyMap<string, string> }): ReadonlyArray<string> => {
  const before = input.known.projects['unit']?.files ?? {}
  const files = Object.entries(input.fresh.projects['unit']?.files ?? {}).sort(([, a], [, b]) => b.duration - a.duration)
  const total = { before: 0, now: 0 }
  for (const [file, { duration }] of files) {
    const known = before[file]?.duration
    if (known === undefined) continue
    total.before += known
    total.now += duration
  }
  const busy = total.now > BUSY * total.before ? ' (busy run)' : ''
  const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`
  const named = files.flatMap(([file, { duration }]) => {
    const commit = input.added.get(file)
    if (commit !== undefined) return duration > NEW_MS ? [`sizes: new file ${file} takes ${seconds(duration)}, added by ${commit}${busy}`] : []
    const known = before[file]?.duration
    return known !== undefined && known <= GREW_MS && duration > GREW_MS ? [`sizes: ${file} grew from ${seconds(known)} to ${seconds(duration)}${busy}`] : []
  })
  const all = files.filter(([file]) => input.added.has(file)).length
  return [`sizes: ${String(named.length)} file(s) to look at, ${String(all)} added since the last run${busy}`, ...named]
}

const decodeResults = Schema.decodeUnknownOption(Schema.fromJsonString(Results))

const program = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const args = yield* (yield* Stdio.Stdio).args
  const read = (flag: string, file: string) => {
    const directory = args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined
    return directory === undefined ? Effect.succeedNone : Effect.option(fs.readFileString(path.join(directory, file)))
  }
  const [fresh, known, sha] = yield* Effect.all([read('--fresh', 'results.json'), read('--known', 'results.json'), read('--known', 'sha')])
  const [now, before] = [Option.flatMap(fresh, decodeResults), Option.flatMap(known, decodeResults)]
  if (Option.isNone(now) || Option.isNone(before) || Option.isNone(sha))
    return yield* Console.log('sizes: nothing to compare (--fresh and --known each need a results.json, and --known the sha of its run)')
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const log = yield* spawner.string(
    ChildProcess.make('git', ['log', '--diff-filter=A', '--name-only', '--format=%x00%h %s', `${sha.value.trim()}..HEAD`], { stdin: 'ignore' }),
  )
  yield* Effect.forEach(sizeLines({ known: before.value, fresh: now.value, added: addedFiles(log) }), line => Console.log(line), { discard: true })
})

if (import.meta.main) NodeRuntime.runMain(program.pipe(Effect.provide(NodeServices.layer)))
