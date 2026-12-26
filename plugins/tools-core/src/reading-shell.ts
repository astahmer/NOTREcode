import { CurrentInvocation } from '@notrecode/kernel/invocation'
import { OnlyReads } from '@notrecode/runtime-contracts/only-reads'
import { threadsAncestry } from '@notrecode/threads/ancestry'
import { Clock, Duration, Effect, FileSystem, Option, Path, Scope } from 'effect'
import { ShellFailure, type ShellRunResult } from './contracts.ts'
import { installationHome } from './installation-home.ts'
import { quoteShell } from './shell-words.ts'

/**
 * The shell of a thread that only reads. No list of reading commands: the OS sandbox runs any command with the whole
 * disk read-only, no network and no local sockets, and one temporary folder to write in. Where there is no such sandbox
 * no command runs.
 */

/**
 * Reading commands that write on the side, told not to: Git refreshes its index, jj snapshots the working copy, and many
 * tools keep a cache.
 */
const prelude = (temporary: string) =>
  [
    `export TMPDIR=${quoteShell(temporary)} XDG_CACHE_HOME=${quoteShell(`${temporary}/cache`)} GIT_OPTIONAL_LOCKS=0`,
    'jj() { command jj --ignore-working-copy "$@"; }',
    '',
  ].join('\n')

const unavailable = (command: string, reason: string) =>
  new ShellFailure({
    command,
    message: `this thread only reads (its setting, or plan mode), and a command is kept from writing by the OS sandbox, which cannot run here (${reason}); the command did not run.`,
    hint: 'Read with the file tools (read, search, list) instead. Commands work in such a thread on macOS, and on Linux x86-64 with bubblewrap installed; only a person can let the thread write.',
  })

const refusedWrite = /Operation not permitted|Read-only file system|EROFS|EPERM|Permission denied/iu

const writeHint =
  'only-reads: this thread only reads (its setting, or plan mode). Its commands can write in $TMPDIR and nowhere else, and reach no network and no local service. Say what you would change; only a person can let this thread write.'

/** A refused write names the rule, once. Nothing else about the output changes. */
const report = (output: ShellRunResult): ShellRunResult =>
  output._tag !== 'Completed' || output.exitCode === 0 || !refusedWrite.test(output.stderr) || output.stderr.includes('only-reads:')
    ? output
    : { ...output, stderr: `${output.stderr.trimEnd()}\n${writeHint}\n` }

/** How long the folder of a held thread stays after its last use. */
const keptFor = Duration.days(7)

const threadPrefix = 'thread-'

/** Removes the folders of threads that ran nothing for a while. One that cannot be read or removed stays for the next time. */
const sweep = Effect.fn('old temporary folders remove')(function* (threads: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const before = (yield* Clock.currentTimeMillis) - Duration.toMillis(keptFor)
  const names = (yield* fs.readDirectory(threads)).filter(name => name.startsWith(threadPrefix))
  yield* Effect.forEach(
    names,
    name =>
      Effect.gen(function* () {
        const folder = path.join(threads, name)
        const used = Option.getOrUndefined((yield* fs.stat(folder)).mtime)
        if (used !== undefined && used.getTime() < before) yield* fs.remove(folder, { recursive: true })
      }).pipe(Effect.ignore),
    { discard: true },
  )
})

/**
 * The folders of threads that only read, in the installation's home, so a session kept warm by one server still has them
 * under the next: `cli` for the temporary files of the CLIs themselves, and for each thread a folder with its shell
 * program and `tmp`, the one place its commands can write. Made on the first command of a held thread, so nothing is made
 * where no thread is held. A kernel without a home keeps them for as long as it lives.
 */
const folders = Effect.fn('reading folders')(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const scope = yield* Effect.scope
  const base = yield* Effect.cached(
    Effect.gen(function* () {
      const home = yield* installationHome
      const found = Option.isNone(home)
        ? yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-only-reads-' }).pipe(Scope.provide(scope))
        : path.join(home.value, 'only-reads')
      yield* fs.makeDirectory(path.join(found, 'cli'), { recursive: true, mode: 0o700 })
      yield* fs.makeDirectory(path.join(found, 'threads'), { recursive: true, mode: 0o700 })
      // The sandboxes match the path the kernel resolved.
      const real = yield* fs.realPath(found)
      yield* sweep(path.join(real, 'threads')).pipe(Effect.provideService(FileSystem.FileSystem, fs), Effect.provideService(Path.Path, path), Effect.ignore)

      return real
    }).pipe(Effect.uninterruptible),
  )

  return (threadId: string) =>
    Effect.gen(function* () {
      const root = yield* base
      const thread = path.join(root, 'threads', `${threadPrefix}${encodeURIComponent(threadId)}`)
      const temporary = path.join(thread, 'tmp')
      yield* fs.makeDirectory(path.join(temporary, 'cache'), { recursive: true })
      const now = yield* Clock.currentTimeMillis
      yield* fs.utimes(thread, new Date(now), new Date(now))

      return { cli: path.join(root, 'cli'), temporary, thread }
    })
})

/**
 * Whether the calling thread only reads. A person at the keyboard is never held, and a thread whose settings cannot be
 * read counts as held: its commands can do no harm in there.
 */
const heldThread = Effect.gen(function* () {
  const { participant, scope } = yield* CurrentInvocation
  if (participant.kind === 'human' || scope.thread === undefined) return undefined

  return (yield* OnlyReads.stateOf(scope.thread, threadsAncestry)) === 'free' ? undefined : scope.thread
})

export const ReadingShell = { folders, heldThread, prelude, report, unavailable } as const
