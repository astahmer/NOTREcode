import { assert, describe, it } from '@effect/vitest'
import { type Duration, Effect, FileSystem, Option, Path, Schedule, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { scratch, withScript } from '@notrecode/cli-testing/scratch'
import { spawnPty, type PtySession } from './pty.ts'
import { platform } from './shared-server.ts'

/**
 * SR1 at the surfaces a person uses: `notre replay record` in a real terminal — one scripted turn, then ctrl+q — writes an
 * archive, and `notre replay play` in another real terminal opens that archive and draws its last frame. The player runs
 * against a home of its own, and that home is still empty when it ends: the player opened a file, not a kernel, so no
 * database, no plugin history, no socket and no child process of its own may appear. A later change that boots the
 * runtime in `play` fails this test rather than passing a unit one that never reached a terminal.
 */

/** The terminal both sessions run in: a recording and a player that disagreed about their size would disagree about every row. */
const size = { columns: 80, rows: 24 }

// A VT reader has to match the escape character.
// oxlint-disable-next-line eslint/no-control-regex
const csi = /^\u001b\[([0-9;?<>]*)([A-Za-z])/u

/** The cursor a `CSI H` names, 1-based in the sequence and 0-based here, both defaulting to the first cell. */
const position = (params: string): readonly [number, number] => {
  const [row = '', column = ''] = params.split(';')
  return [Math.max((Number.parseInt(row, 10) || 1) - 1, 0), Math.max((Number.parseInt(column, 10) || 1) - 1, 0)]
}

/**
 * The text a terminal shows after the bytes the TUI wrote: the subset of VT `Paint` emits and nothing else, so a row
 * that moved is a row this test saw move. Reads the escape sequences back into a grid — the only way to know what a
 * person saw, and what `apps/tui/test/harness.ts` does for the in-process terminal.
 */
const visibleText = (written: string): string => {
  let grid = Array.from({ length: size.rows }, () => Array.from({ length: size.columns }, () => ' '))
  let x = 0
  let y = 0
  let at = 0
  while (at < written.length) {
    const char = written[at] ?? ''
    if (char === '\u001b') {
      const kind = written[at + 1]
      // An OSC sequence (the player's title) ends on BEL.
      if (kind === ']') {
        const end = written.indexOf('\u0007', at)
        at = end === -1 ? written.length : end + 1
        continue
      }
      const match = kind === '[' ? csi.exec(written.slice(at, at + 32)) : null
      if (match === null) throw new Error(`unknown escape at ${at}: ${JSON.stringify(written.slice(at, at + 12))}`)
      const [, params = '', final = ''] = match
      if (final === 'H') [y, x] = position(params)
      else if (final === 'J' && params === '2') grid = Array.from({ length: size.rows }, () => Array.from({ length: size.columns }, () => ' '))
      else if (!['J', 'm', 'h', 'l', 'u'].includes(final)) throw new Error(`unexpected CSI ${params}${final} at ${at}`)
      at += match[0].length
      continue
    }
    if (char === '\r') x = 0
    else if (char === '\n') {
      y += 1
      x = 0
    } else if (!'\t\u0007'.includes(char)) {
      const row = grid[y]
      if (row !== undefined && x >= 0 && x < size.columns) row[x] = char
      x += 1
    }
    at += 1
  }
  return grid.map(row => row.join('').trimEnd()).join('\n')
}

/**
 * The screen a session ended on: everything up to the moment it left full-screen mode. What the command prints after
 * `CSI ?1049l` belongs to the shell's screen, not to the frame the session drew.
 */
const lastScreen = (written: string): string => {
  const leaving = written.lastIndexOf('\u001b[?1049l')
  return visibleText(leaving === -1 ? written : written.slice(0, leaving))
}

/** Repeats a read of what the terminal printed until it satisfies `predicate`; a deadline is not a fixed sleep. */
const waitUntil = (session: PtySession, predicate: (text: string) => boolean, what: string, timeout: Duration.Input = '60 seconds') =>
  Effect.gen(function* () {
    const found = yield* session.text().pipe(Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: predicate }), Effect.timeoutOption(timeout))
    if (Option.isNone(found)) {
      const seen = yield* session.text()
      return yield* Effect.fail(new Error(`${what}: the terminal never printed it; saw: ${seen.slice(-2000)}`))
    }

    return found.value
  })

/** The pid of every child of `pid`, from `ps`, so a daemon, a `serve` worker or a supervisor the player started shows up. */
const childrenOf = (pid: number) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const child = yield* spawner.spawn(ChildProcess.make('ps', ['-A', '-o', 'pid=,ppid='], { stdin: 'ignore' }))
    const output = yield* child.stdout.pipe(Stream.decodeText(), Stream.mkString)

    return output
      .split('\n')
      .map(line =>
        line
          .trim()
          .split(/\s+/u)
          .map(part => Number.parseInt(part, 10)),
      )
      .filter(parts => parts.length === 2 && parts[1] === pid)
      .map(parts => parts[0] ?? 0)
  })

/**
 * Everything under `directory`, relative to it, or nothing when the directory does not exist: what a command left in a
 * home of its own. A socket is a file here, so an entry's `type` names it.
 */
const entriesUnder = (directory: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const walk = (relative: string): Effect.Effect<ReadonlyArray<{ readonly path: string; readonly type: string }>, never, never> =>
      Effect.gen(function* () {
        const base = relative === '' ? directory : path.join(directory, relative)
        const listed = yield* fs.readDirectoryEntries(base).pipe(Effect.orElseSucceed(() => []))
        const here = listed.map(entry => ({ path: path.join(relative, entry.name), type: entry.type }))
        const deeper = yield* Effect.forEach(
          listed.filter(entry => entry.type === 'Directory'),
          entry => walk(path.join(relative, entry.name)),
          { concurrency: 'unbounded' },
        )

        return [...here, ...deeper.flat()]
      })
    return yield* walk('')
  })

describe('notre replay in a real terminal', () => {
  it.live(
    'a session recorded in a terminal plays back offline on the same last frame, reaching no kernel, socket or child',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        // One scripted turn, so the recorded conversation is the script's own text and not a model's.
        const script = yield* withScript(dirs, [{ text: ['Replayed ', 'exactly.'] }])
        const archive = path.join(dirs.root, 'session.notrereplay')
        // The player's home starts empty and must stay empty: the recording carries every answer it needs.
        const playHome = path.join(dirs.root, 'play-home')
        yield* fs.makeDirectory(playHome, { recursive: true })
        const shell = {
          PATH: globalThis.process?.env?.PATH ?? '/usr/bin:/bin',
          TERM: 'xterm-256color',
        }
        const recordEnvironment = { ...shell, HOME: dirs.home, NOTRECODE_HOME: dirs.home, NOTRECODE_SCRIPTED_MODEL: script.NOTRECODE_SCRIPTED_MODEL }
        // A source run caches its compiled modules under the home (main.ts): a cache, not installation data.
        const playEnvironment = { ...shell, HOME: playHome, NOTRECODE_HOME: playHome, NOTRECODE_COMPILE_CACHE: 'off' }
        const terminal = (options: { readonly args: ReadonlyArray<string>; readonly env: Readonly<Record<string, string>>; readonly pidFile: string }) =>
          Effect.acquireRelease(spawnPty({ args: options.args, cwd: dirs.project, env: options.env, pidFile: options.pidFile }), session =>
            session.handle.kill({ killSignal: 'SIGKILL' }).pipe(Effect.ignore, Effect.timeoutOption('10 seconds')),
          )

        const recorder = yield* terminal({
          args: ['replay', 'record', '--out', archive, '--color', '256'],
          env: recordEnvironment,
          pidFile: path.join(dirs.root, 'record.pid'),
        })
        yield* recorder.waitFor('recording this session to', 'the record command announced where the archive goes')
        yield* recorder.waitFor('no threads yet', 'the recorded session drew its first frame')
        yield* recorder.type('Say it plainly')
        yield* recorder.type('\r')
        yield* recorder.waitFor('✓ done', 'the recorded turn ran to its end')
        yield* recorder.type('\u0011')
        yield* recorder.waitFor('every call recorded', 'the recorder finished and wrote the archive')
        const recordedExit = yield* recorder.exitWithin('30 seconds')
        assert.isTrue(Option.isSome(recordedExit), 'the recorded session left its terminal after ctrl+q')
        assert.isTrue(yield* fs.exists(archive), `the recording was written to ${archive}`)

        const player = yield* terminal({ args: ['replay', 'play', archive, '--color', '256'], env: playEnvironment, pidFile: path.join(dirs.root, 'play.pid') })
        yield* player.waitFor('frame 1/', 'the player drew its first frame')
        // `end` jumps to the last frame; the player's title names the frame it shows, so the number repeating means the end.
        yield* player.type('\u001b[4~')
        yield* waitUntil(player, text => /frame (\d+)\/\1 /u.test(text), 'the player reached the last frame')
        // A player that booted a runtime would fork the shared server or a supervisor, and leave its home behind.
        const children = yield* childrenOf(yield* player.nodePid)
        assert.deepStrictEqual(children, [], 'the player started no child process: no daemon, no serve worker, no supervisor')
        const left = yield* entriesUnder(playHome)
        assert.deepStrictEqual(
          left.map(entry => entry.path),
          [],
          `the player touched no installation data, so no database and no socket appeared in ${playHome}`,
        )

        yield* player.type('q')
        yield* player.waitFor('frames replayed offline', 'the player finished and said how many frames it drew')
        const playedExit = yield* player.exitWithin('30 seconds')
        assert.isTrue(Option.isSome(playedExit), 'the player left its terminal after q')

        const recordedScreen = lastScreen(yield* recorder.text())
        const playedScreen = lastScreen(yield* player.text())
        assert.include(recordedScreen, 'Say it plainly', 'the session ended on the thread it created from the composer')
        assert.include(recordedScreen, 'Replayed exactly.', 'and on the answer the scripted turn gave it')
        assert.include(playedScreen, 'Replayed exactly.', 'the player ended on the same answer, read from the archive')

        // The two sessions end on the same screen: every row agrees but the two a capture cannot carry. The author label
        // is missing from an archive (it holds no identity), and the footer draws the viewing process's own connection.
        const recordedRows = recordedScreen.split('\n')
        const playedRows = playedScreen.split('\n')
        assert.strictEqual(playedRows.length, recordedRows.length, 'both sessions drew a terminal of the same size')
        const differing = recordedRows.flatMap((row, index) => (row === playedRows[index] ? [] : [index]))
        assert.strictEqual(
          differing.length,
          2,
          `only the author label and the footer differ; these rows did: ${JSON.stringify(differing.map(index => [recordedRows[index], playedRows[index]]))}`,
        )
        const [author, footer] = differing
        assert.isDefined(author, 'the author label is one of the two rows')
        assert.isDefined(footer, 'and the footer the other')
        assert.include(recordedRows[author ?? 0], 'you', 'the session knew who typed the prompt')
        assert.include(playedRows[author ?? 0], 'local', 'a recording carries no identity, so the player reads as the local viewer')
        assert.include(recordedRows[footer ?? 0], 'local', 'the footer the session drew names the connection it ran on')
        assert.include(playedRows[footer ?? 0], 'remote', 'and the player draws its own: it read a file, not this runtime')

        if (process.env['NOTRECODE_SCREENSHOTS'] === '1') {
          const artifacts = path.join(import.meta.dirname, '..', '..', 'tui', 'artifacts')
          yield* fs.makeDirectory(artifacts, { recursive: true })
          yield* fs.writeFileString(path.join(artifacts, 'replay-pty-record.txt'), `${recordedScreen}\n`)
          yield* fs.writeFileString(path.join(artifacts, 'replay-pty-play.txt'), `${playedScreen}\n`)
        }
      }).pipe(Effect.scoped, Effect.provide(platform)),
    // Justified: two real terminals, a real kernel recording a turn, and a real player on a shared machine.
    240_000,
  )
})
