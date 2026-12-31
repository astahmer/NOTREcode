import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { Effect, type Scope, Option, Schema, Stream } from 'effect'

/**
 * One host, one landing at a time: `integration-queue.hostLockPath` is an absolute path every participating
 * installation on that host names, and `withHostLock` holds an exclusive `flock` on it for the whole body it guards.
 *
 * Ported from the owner fleet lander (`~/fleet/land-git.sh:62-70,110-117`, SHA-256
 * `aa776fced51fbc0bc9ab8417ba78fb68a347c876fdfaa181613ca16e6e6aab40`): the outcome — a hostile second lander waits
 * instead of interleaving — is carried over. Its stale-PID unlink and its push-after-rebase loop are not: `flock` owns
 * the liveness, the file is never removed, and a holder that dies releases the path because its descriptor closes.
 *
 * The child is `flock -x -w <wait> <path> /bin/sh -c 'printf "%s\n" held; IFS= read -r _'`. It prints one ready line
 * once it holds the lock, then blocks on stdin, and the caller keeps stdin open for as long as the body runs. The body
 * races the holder's exit, so a holder killed underneath a landing fails the landing instead of letting two landers
 * run; closing the scope (success, failure, cancellation or the process dying) kills the child, which drops the lock.
 */

/** How long `flock` waits for another participant on this host before it gives up, in seconds. */
const lockWaitSeconds = 30

/** The line the shell prints when `flock` handed it the lock: the only evidence the path is held. */
const lockReadyLine = 'held'

/** What a landing can do when the host lock cannot be taken: nothing. It fails closed, with a recovery path. */
export class HostLockUnavailable extends Schema.TaggedError<HostLockUnavailable>()('HostLockUnavailable', {
  /** The configured path, as written. */
  path: Schema.String,
  message: Schema.String,
  hint: Schema.String,
}) {}

/** The recovery a failed lock names: the setting, what it must be, and how to prove the binary works. */
const hostLockHint =
  'Set `integration-queue.hostLockPath` to an existing, writable absolute path on this machine’s local filesystem — one same path for every installation that lands here — and make sure `flock` (util-linux) is installed (`flock --version`). Re-enqueue the thread once the path is free (`notre integrations enqueue <thread>`).'

/** The first non-empty line of what the child said: enough for a message, never a whole log. */
const firstLine = (text: string) =>
  text
    .split('\n')
    .map(line => line.trim())
    .find(line => line.length > 0) ?? ''

/** The command that holds the path: exclusive, bounded wait, one ready line, then blocked on stdin. */
const holder = (path: string) =>
  ChildProcess.make('flock', ['-x', '-w', String(lockWaitSeconds), path, '/bin/sh', '-c', `printf "%s\\n" ${lockReadyLine}; IFS= read -r _`])

/**
 * Runs `body` while this host's landing lock is held, and fails closed with a hint when it cannot be held. The lock is
 * taken before anything is staged and released after the body finished — a scope close (a failure, a cancellation, the
 * owner dying) is a release, and the file itself stays where it is for the next lander.
 */
export const withHostLock = <A, E, R>(
  path: string,
  body: Effect.Effect<A, E, R>,
): Effect.Effect<A, E | HostLockUnavailable, R | ChildProcessSpawner.ChildProcessSpawner> => {
  const acquired: Effect.Effect<A, E | HostLockUnavailable, R | ChildProcessSpawner.ChildProcessSpawner | Scope.Scope> = Effect.gen(function* () {
    const handle = yield* holder(path).pipe(
      // A missing `flock`, or a path no process can open: the landing does not happen.
      Effect.catchCause(cause =>
        Effect.fail(
          new HostLockUnavailable({
            path,
            message: `the machine lock ${path} could not be taken: ${firstLine(String(cause)) || 'flock could not be started'}`,
            hint: hostLockHint,
          }),
        ),
      ),
    )
    const ready = yield* Stream.runHead(Stream.splitLines(Stream.decodeText(handle.stdout))).pipe(Effect.orElseSucceed(() => Option.none<string>()))
    if (Option.isNone(ready) || ready.value.trim() !== lockReadyLine) {
      // No ready line: `flock` gave up after its wait, or could not open the path at all. Nothing may be staged.
      const code = yield* handle.exitCode.pipe(Effect.orElseSucceed(() => 1))
      const said = yield* Stream.runFold(
        Stream.decodeText(handle.stderr),
        () => '',
        (all, text) => `${all}${text}`,
      ).pipe(Effect.orElseSucceed(() => ''))
      const detail = firstLine(said) || `flock exited ${Number(code)}`
      return yield* new HostLockUnavailable({
        path,
        message: `the machine lock ${path} was not free within ${lockWaitSeconds}s (${detail})`,
        hint: hostLockHint,
      })
    }
    // The lock is held. Keep stdin open: the shell's `read` ends the moment it closes, which releases the lock.
    yield* Effect.forkChild(Stream.run(Stream.never, handle.stdin).pipe(Effect.catchCause(() => Effect.void)))
    // The body and the holder's exit race: a holder that goes away mid-landing is a lock nobody holds.
    const lost = handle.exitCode.pipe(
      Effect.catchCause(() => Effect.succeed(1 as const)),
      Effect.flatMap(code =>
        Effect.fail(
          new HostLockUnavailable({
            path,
            message: `the machine lock ${path} was released while the landing ran (the holder exited ${Number(code)})`,
            hint: hostLockHint,
          }),
        ),
      ),
    )
    return yield* Effect.raceFirst(body, lost)
  })
  return Effect.scoped(acquired)
}
