import { type Duration, Effect, FileSystem, Option, type PlatformError, Queue, Ref, Schedule, type Scope, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

/**
 * A real terminal for the CLI: Python's `pty.fork` allocates the pty and copies the pipe a test writes to, because
 * `script` refuses a socket stdin (`tcgetattr`). The shell line records the pid of the process it execs into (the CLI
 * itself), so a test signals exactly that pid. `python3` is on macOS and the Ubuntu runners, unlike `expect`.
 */
export interface PtySession {
  readonly handle: ChildProcessSpawner.ChildProcessHandle
  /** Everything the terminal received, stdout and stderr together (the pty merges them). */
  readonly text: () => Effect.Effect<string>
  /** Writes what a person types. The queue ends only with the terminal. */
  readonly type: (input: string) => Effect.Effect<boolean>
  /** Waits for text the terminal printed; the failure names what it printed instead. */
  readonly waitFor: (needle: string, what: string, timeout?: Duration.Input) => Effect.Effect<string, Error>
  /** The pid of the CLI process the shell line execs into. */
  readonly nodePid: Effect.Effect<number, Error>
  /** `None` when the terminal was still running after the limit. */
  readonly exitWithin: (limit: Duration.Input) => Effect.Effect<Option.Option<number>, PlatformError.PlatformError>
}

const quote = (word: string) => `'${word.replaceAll("'", `'\\''`)}'`

/**
 * `pty.fork` runs the argv on a pty slave and the loop copies both ways until the terminal closes. Not `pty.spawn`: before
 * Python 3.10 (macOS's `/usr/bin/python3` is 3.9) its copy loop keeps reading the test's stdin pipe after the child
 * exited, so the runner never left and every `exitWithin` timed out.
 */
const ptyRunner = [
  'import os, pty, select, sys',
  'pid, fd = pty.fork()',
  'if pid == 0:',
  '    os.execv("/bin/sh", ["/bin/sh", "-c", sys.argv[1]])',
  'inputs = [fd, 0]',
  'while True:',
  '    ready = select.select(inputs, [], [])[0]',
  '    if fd in ready:',
  '        try:',
  '            data = os.read(fd, 4096)',
  '        except OSError:',
  '            data = b""',
  '        if not data:',
  '            break',
  '        os.write(1, data)',
  '    if 0 in ready:',
  '        data = os.read(0, 4096)',
  '        if data:',
  '            os.write(fd, data)',
  '        else:',
  '            inputs.remove(0)',
  'os._exit(0)',
  '',
].join('\n')

/**
 * One CLI in a pty, as a person runs it: `args` after the CLI entry (`entry`: a built bundle, else the source CLI), `cwd`
 * the project, `pidFile` where the exec'd pid is written before the CLI starts. Boot text and keys are both streamed, so a
 * test waits on a line before typing.
 */
export const spawnPty = (options: {
  readonly entry?: string
  readonly args: ReadonlyArray<string>
  readonly cwd: string
  readonly env: Readonly<Record<string, string>>
  readonly pidFile: string
}): Effect.Effect<PtySession, unknown, ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Scope.Scope> =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const fs = yield* FileSystem.FileSystem
    const node = globalThis.process?.execPath ?? 'node'
    const cli = options.entry ?? `${import.meta.dirname}/../src/main.ts`
    const line = `echo $$ > ${quote(options.pidFile)}; exec ${quote(node)} ${quote(cli)} ${options.args.map(quote).join(' ')}`
    const handle = yield* spawner.spawn(
      // -B: macOS python caches bytecode under $HOME/Library, which would write into a home a test proves untouched.
      ChildProcess.make('python3', ['-B', '-c', ptyRunner, line], {
        cwd: options.cwd,
        // The real spawner keeps a terminal's environment: a pty test needs the scratch home and the model file.
        env: options.env,
        extendEnv: true,
        stdin: 'pipe',
        killSignal: 'SIGKILL',
      }),
    )
    const keys = yield* Queue.unbounded<Uint8Array>()
    const output = yield* Ref.make('')
    const encoder = new TextEncoder()
    yield* Stream.fromQueue(keys).pipe(Stream.run(handle.stdin), Effect.forkScoped)
    for (const stream of [handle.stdout, handle.stderr])
      yield* stream.pipe(
        Stream.decodeText(),
        Stream.runForEach(text => Ref.update(output, current => current + text)),
        Effect.forkScoped,
      )

    const text = () => Ref.get(output)
    const type = (input: string) => Queue.offer(keys, encoder.encode(input))
    const waitFor = (needle: string, what: string, timeout: Duration.Input = '60 seconds') =>
      Effect.gen(function* () {
        const found = yield* Ref.get(output).pipe(
          Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: seen => seen.includes(needle) }),
          Effect.timeoutOption(timeout),
        )
        if (Option.isNone(found)) {
          const seen = yield* Ref.get(output)
          return yield* Effect.fail(new Error(`${what}: the terminal never printed ${JSON.stringify(needle)}; saw: ${seen.slice(-2000)}`))
        }

        return found.value
      })
    const readPid = fs.readFileString(options.pidFile).pipe(
      Effect.map(content => Number.parseInt(content.trim(), 10)),
      Effect.filterOrFail(
        pid => Number.isSafeInteger(pid) && pid > 0,
        () => new Error(`no pid in ${options.pidFile}`),
      ),
    )
    const nodePid = Effect.gen(function* () {
      const pid = yield* readPid.pipe(Effect.retry({ schedule: Schedule.spaced('50 millis') }), Effect.timeoutOption('30 seconds'))
      if (Option.isNone(pid)) return yield* Effect.fail(new Error(`the shell line never wrote a pid to ${options.pidFile}`))

      return pid.value
    })
    const exitWithin = (limit: Duration.Input) => handle.exitCode.pipe(Effect.timeoutOption(limit))
    return { handle, text, type, waitFor, nodePid, exitWithin }
  })
