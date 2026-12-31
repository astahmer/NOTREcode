import { Clock, Duration, Effect, FileSystem, Option } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { Host } from './host.ts'

/**
 * Whether the pid a lock file names still belongs to the server that wrote it. After a crash of the machine (or a kill,
 * and enough new processes) the OS hands the number to any other program, and a lock judged by the number alone then keeps
 * the home closed with nobody there to remove it.
 */

/** `ps` tells the age in whole seconds, and a file system may round the time of the lock. */
const slack = Duration.toMillis('2 seconds')

/** `[[days-]hours:]minutes:seconds` of `ps -o etime=`: the one form of a start time no locale changes. */
const ageOf = (etime: string): number | undefined => {
  const found = /^(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+)$/u.exec(etime)
  if (found === null) return undefined
  const [days = 0, hours = 0, minutes = 0, seconds = 0] = found.slice(1).map(part => Number(part ?? 0))

  return (((days * 24 + hours) * 60 + minutes) * 60 + seconds) * 1000
}

/** `notre serve :7340` (the title a server gives itself), or its command line before that: `… main.ts [flags] serve …`. */
const isServe = (command: string): boolean => /(?:\bnotre|\.[cm]?[jt]s)\s+(?:-\S+\s+(?:[^\s-]\S*\s+)?)*serve(?:\s|$)/u.test(command)

/**
 * `false` only when both say so: the process started after the lock was written, and it is no `notre serve`. The second
 * covers a clock that was set back or forth under a living server. Whatever cannot be read leaves the lock held.
 *
 * A lock that names this very process is judged by its age alone: a server killed in a container starts again with the
 * same pid, finds it in the lock, and is itself a `notre serve` (2026-12-25, refused three times in a sandbox).
 */
const holds = Effect.fn('lock holder check')(function* (input: { readonly pid: number; readonly lock: string }) {
  const host = yield* Host
  if (!(yield* host.isAlive(input.pid))) return false
  if (host.platform === 'win32') return true
  const own = input.pid === host.pid
  const fs = yield* FileSystem.FileSystem
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner

  return yield* Effect.gen(function* () {
    const written = Option.getOrUndefined((yield* fs.stat(input.lock)).mtime)
    const line = (yield* spawner.string(
      ChildProcess.make('ps', ['-ww', '-o', 'etime=', '-o', 'command=', '-p', String(input.pid)], { stdin: 'ignore' }),
    )).trim()
    const [etime = '', ...command] = line.split(/\s+/u)
    const age = ageOf(etime)
    if (written === undefined || age === undefined) return true
    const started = (yield* Clock.currentTimeMillis) - age

    return started <= written.getTime() + slack || (!own && isServe(command.join(' ')))
  }).pipe(
    Effect.timeoutOption('5 seconds'),
    Effect.map(Option.getOrElse(() => true)),
    Effect.orElseSucceed(() => true),
  )
})

export const LockHolder = { holds, ageOf, isServe } as const
