import { Host } from '@notrecode/host'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { Config, Effect, FileSystem, Option, Path, Schedule, Schema, Stream } from 'effect'
import { bounded } from './bounded.ts'

/**
 * The profile folders of the browsers this machine starts, and the proof of which processes belong to one: every process
 * of a Chromium names its profile on its command line, so nothing else is ever signalled.
 *
 * A browser normally ends with its sidecar, and its folder with the session. What a killed server or a frozen browser
 * leaves behind is ended here: at the close of a session, and once when a server starts. This is not a row of the
 * leftovers ledger, which a person reviews days later: a browser nobody drives uses the processor and memory now.
 */

const folderPrefix = 'notrecode-browser-'
/** Names the server a profile belongs to, inside the profile. A folder without it is nobody's to judge, and stays. */
const ownerFile = 'notrecode-owner.json'

const Owner = Schema.fromJsonString(Schema.Struct({ hostname: Schema.String, pid: Schema.Int }))

/**
 * The process groups of `ps -o pid=,pgid=,command=` whose browser uses `profileDir`, or a folder in it as the Chromium that
 * hands out DevTools does; never the group `self` runs in.
 */
export const browserGroups = (rows: string, profileDir: string, self: number): ReadonlyArray<number> => {
  const flag = `--user-data-dir=${profileDir}`
  const all = rows.split('\n').flatMap(row => {
    const [, pid, group, command] = /^\s*(\d+)\s+(\d+)\s+(.*)$/u.exec(row) ?? []
    return command === undefined ? [] : [{ pid: Number(pid), group: Number(group), command: `${command.trimEnd()} ` }]
  })
  const own = all.find(({ pid }) => pid === self)?.group

  return [
    ...new Set(
      all
        .filter(({ command, group }) => (command.includes(`${flag} `) || command.includes(`${flag}/`)) && group > 1 && group !== own)
        .map(({ group }) => group),
    ),
  ]
}

export const makeProfiles = Effect.fn('browser profiles make')(function* (profileRoot: string | undefined) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const host = yield* Host
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const hostname = (yield* host.hostname) ?? ''

  const processRows = bounded(
    Effect.scoped(
      Effect.gen(function* () {
        const listing = yield* spawner.spawn(
          ChildProcess.make('ps', ['-ww', '-eo', 'pid=,pgid=,command='], { stdin: 'ignore', stderr: 'ignore', forceKillAfter: '2 seconds' }),
        )

        return yield* Stream.mkString(Stream.decodeText(listing.stdout))
      }),
    ).pipe(Effect.orElseSucceed(() => '')),
    '5 seconds',
  ).pipe(Effect.map(Option.getOrElse(() => '')))

  /** Kills every process of the browser that uses this profile, frozen or not, and waits until they are gone. */
  const endBrowser = Effect.fn('browser processes end')(function* (profileDir: string) {
    const groups = browserGroups(yield* processRows, profileDir, host.pid)
    yield* Effect.forEach(
      groups,
      pid =>
        Effect.gen(function* () {
          yield* host.signalGroup({ pid, signal: 'SIGKILL' }).pipe(Effect.ignore)
          yield* bounded(Effect.repeat(host.isGroupAlive(pid), { while: alive => alive, schedule: Schedule.spaced('20 millis') }), '2 seconds')
        }),
      { discard: true },
    )

    return groups.length
  })

  return {
    /** A new profile folder, removed with the scope it is made in. */
    make: Effect.gen(function* () {
      const profileDir = yield* fs.makeTempDirectoryScoped(
        profileRoot === undefined ? { prefix: folderPrefix } : { prefix: folderPrefix, directory: profileRoot },
      )
      yield* fs.writeFileString(path.join(profileDir, ownerFile), yield* Schema.encodeEffect(Owner)({ hostname, pid: host.pid }).pipe(Effect.orDie))

      return profileDir
    }),
    endBrowser,
    /** Ends the browsers, and removes the profiles, of servers of this machine that no longer run. */
    sweep: Effect.gen(function* () {
      const root = profileRoot ?? (yield* Config.String('TMPDIR').pipe(Effect.orElseSucceed(() => '/tmp')))
      const names = yield* fs.readDirectory(root).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))
      for (const name of names.filter(each => each.startsWith(folderPrefix))) {
        const profileDir = path.join(root, name)
        const owner = yield* fs.readFileString(path.join(profileDir, ownerFile)).pipe(Effect.flatMap(Schema.decodeEffect(Owner)), Effect.option)
        // Another machine or container can share this folder: its pids say nothing here.
        if (Option.isNone(owner) || owner.value.hostname !== hostname || host.isGone === undefined) continue
        if (!(yield* host.isGone(owner.value.pid))) continue
        yield* endBrowser(profileDir)
        yield* fs.remove(profileDir, { recursive: true, force: true }).pipe(Effect.ignore)
      }
    }).pipe(Effect.withSpan('browser profiles sweep')),
  }
})
