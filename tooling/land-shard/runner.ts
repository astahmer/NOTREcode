import { Effect, FileSystem, Runtime, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

/**
 * The one process runner the shard scripts share: argv in, exit code out, output either captured, ignored or written to a
 * log file the way the shell's `>log 2>&1` did. A timeout is wrapped with coreutils `timeout` only where the host has
 * it (macOS ships none: the shell scripts defined a `timeout` function that ran the command alone), so a Mac lander
 * and a Linux fleet host behave as before.
 */

export class ToolExit extends Schema.TaggedError<ToolExit>()('ToolExit', { code: Schema.Number }) {
  override readonly [Runtime.errorExitCode] = this.code
  override readonly [Runtime.errorReported] = false
}

interface RunTimeout {
  readonly seconds: number
  readonly available: boolean
}

interface RunSpec {
  readonly command: string
  readonly args: ReadonlyArray<string>
  readonly cwd?: string | undefined
  readonly env?: Record<string, string> | undefined
  readonly timeout?: RunTimeout | undefined
}

type Spawned = { readonly kind: 'running'; readonly handle: ChildProcessSpawner.ChildProcessHandle } | { readonly kind: 'failed'; readonly message: string }

const argv = (spec: RunSpec): { readonly command: string; readonly args: ReadonlyArray<string> } =>
  spec.timeout !== undefined && spec.timeout.available
    ? { command: 'timeout', args: [String(spec.timeout.seconds), spec.command, ...spec.args] }
    : { command: spec.command, args: spec.args }

const options = (spec: RunSpec, piped: boolean) => ({
  cwd: spec.cwd,
  env: spec.env,
  extendEnv: true,
  stdin: 'ignore' as const,
  stdout: piped ? ('pipe' as const) : ('ignore' as const),
  stderr: piped ? ('pipe' as const) : ('ignore' as const),
})

const spawn = Effect.fn('shard runner spawn')(function* (spec: RunSpec, piped = true) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const { command, args } = argv(spec)

  return yield* spawner.spawn(ChildProcess.make(command, [...args], options(spec, piped))).pipe(
    Effect.map(handle => ({ kind: 'running' as const, handle })),
    Effect.catchTag('PlatformError', error => Effect.succeed({ kind: 'failed' as const, message: error.message })),
  )
})

/** One command's whole stdout and stderr. */
const capture = (spec: RunSpec) =>
  Effect.scoped(
    Effect.gen(function* () {
      const spawned: Spawned = yield* spawn(spec)
      if (spawned.kind === 'failed') return { code: 127, stdout: '', stderr: spawned.message }
      const handle = spawned.handle

      return yield* Effect.all([handle.exitCode, Stream.mkString(Stream.decodeText(handle.stdout)), Stream.mkString(Stream.decodeText(handle.stderr))], {
        concurrency: 'unbounded',
      }).pipe(
        Effect.map(([code, stdout, stderr]) => ({ code: Number(code), stdout, stderr })),
        Effect.catchTag('PlatformError', error => Effect.succeed({ code: 127, stdout: '', stderr: error.message })),
      )
    }),
  )

/** One command whose combined output replaces a file, or appends to it, as the shell's `>log 2>&1` would. */
const toFile = (spec: RunSpec & { readonly file: string; readonly append?: boolean }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const redirected = argv(spec)
      const script = spec.append === true ? 'out=$1; shift; exec "$@" >>"$out" 2>&1' : 'out=$1; shift; exec "$@" >"$out" 2>&1'
      const spawned: Spawned = yield* spawn(
        {
          command: 'bash',
          args: ['-c', script, 'sh', spec.file, redirected.command, ...redirected.args],
          cwd: spec.cwd,
          env: spec.env,
        },
        false,
      )
      const flag = spec.append === true ? 'a' : 'w'
      if (spawned.kind === 'failed') {
        yield* fs.writeFileString(spec.file, `${spawned.message}\n`, { flag }).pipe(Effect.ignore)

        return 127
      }

      return yield* spawned.handle.exitCode.pipe(
        Effect.map(Number),
        Effect.catchTag('PlatformError', () => Effect.succeed(127)),
      )
    }),
  )

/** One command whose output is discarded. */
const ignore = (spec: RunSpec) =>
  Effect.scoped(
    Effect.gen(function* () {
      const spawned: Spawned = yield* spawn(spec, false)
      if (spawned.kind === 'failed') return 127

      return yield* spawned.handle.exitCode.pipe(
        Effect.map(Number),
        Effect.catchTag('PlatformError', () => Effect.succeed(127)),
      )
    }),
  )

/** Whether coreutils `timeout` is on PATH, as the shell's `command -v timeout` checked once at startup. */
const detectTimeout = capture({ command: 'sh', args: ['-c', 'command -v timeout >/dev/null'] }).pipe(Effect.map(result => result.code === 0))

/**
 * A command for a remote shell that ends with its ssh client. A killed client (a deadline, an early refusal, the queue's
 * stop) left Vitest running over there, in the folder the next gate ships its tree to. Without a pty nothing tells the
 * remote shell, but its parent, sshd's process for the connection, is gone: a watcher that holds no output stream sees it.
 * It ignores TERM while it ends the run: the run's first process ends first, and the shell below then stops the watcher.
 */
const withClient = (command: string) =>
  [
    `client=$(ps -o ppid= -p $$); { ${command}; } & run=$!`,
    `(while sleep 1; do kill -0 $run 2>/dev/null || exit; [ "$(ps -o ppid= -p $$)" = "$client" ] && continue`,
    `trap '' TERM; for pid in $(ps -A -o pid=,ppid= | awk -v root=$run '{ kids[$2] = kids[$2] " " $1 } END { q[1] = root; n = 1; for (i = 1; i <= n; i++) { print q[i]; m = split(kids[q[i]], k, " "); for (j = 1; j <= m; j++) q[++n] = k[j] } }'); do kill -TERM $pid; done; exit`,
    `done) </dev/null >/dev/null 2>&1 & watch=$!`,
    `wait $run; code=$?; kill $watch 2>/dev/null; exit $code`,
  ].join('\n')

export const Runner = { withClient, capture, toFile, ignore, detectTimeout }
