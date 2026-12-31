import { LaunchPriority } from '@notrecode/host'
import { Duration, Effect, Record, Schema } from 'effect'

/**
 * The supervisor's one door to a pseudo-terminal. `effect/process` spawns pipes, never a terminal, so a shell that needs
 * line editing, colours and a size gets one from the runtime it runs in. On Node that is the prebuilt `@lydell/node-pty`
 * (darwin and linux binaries, no install script), imported only here and only when a terminal starts: a supervisor that
 * never opens one never loads the addon. Listed in `tooling/tree-rules/node-adapters.ts`. On Bun (the release
 * binary and its supervisor) it is Bun's own PTY, `Bun.spawn({ terminal })`: node-pty loads there but loses the session's
 * output (oven-sh/bun#25822, `test/pty-runtime.system.test.ts`), and a binary has no platform package beside it anyway.
 */
export class PtyUnavailable extends Schema.TaggedError<PtyUnavailable>()('PtyUnavailable', { message: Schema.String, hint: Schema.String }) {}

export interface Pty {
  readonly pid: number
  readonly write: (data: string) => void
  readonly resize: (size: { readonly cols: number; readonly rows: number }) => void
  /** SIGHUP, as a terminal window closing sends it. */
  readonly hangUp: () => void
  readonly onData: (listener: (data: string) => void) => void
  /** `exitCode` is null for a session a signal ended (Ctrl+C on a command that is its own process): it gave no code. */
  readonly onExit: (listener: (exit: { readonly exitCode: number | null }) => void) => void
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))

/** node-pty's own failure is a paragraph of npm advice; its first line names what is missing. */
const firstLine = (text: string) => text.split('\n', 1)[0] ?? text

interface PtyOptions {
  readonly command: string
  readonly cwd: string
  /** The niceness this shell runs at (`LaunchPriority`), or null for the supervisor's own. */
  readonly priority?: number | null | undefined
  readonly env: Readonly<Record<string, string>>
  readonly cols: number
  readonly rows: number
}

/** Terminal.app's session variables would make macOS zsh restore and save that app's session in our shell. */
const inheritedAppVars = new Set(['TERM_PROGRAM', 'TERM_PROGRAM_VERSION', 'TERM_SESSION_ID'])

const terminalEnv = (env: Readonly<Record<string, string>>) => ({
  ...Record.filter(env, (_value, key) => !inheritedAppVars.has(key)),
  TERM: 'xterm-256color',
  COLORTERM: 'truecolor',
})

/** The part of Bun's API this adapter calls (Bun ≥ 1.3.5); typed here because the workspace carries no Bun types. */
interface BunTerminal {
  readonly write: (data: string) => number
  readonly resize: (cols: number, rows: number) => void
  readonly close: () => void
}

interface BunSubprocess {
  readonly pid: number
  readonly exited: Promise<number>
  /** The signal that ended it, once it has. */
  readonly signalCode?: string | null | undefined
  /** Absent on a Bun older than 1.3.5, which ignores the `terminal` option and spawns pipes. */
  readonly terminal?: BunTerminal | undefined
  readonly kill: (signal?: string) => void
}

interface BunRuntime {
  readonly spawn: (
    command: ReadonlyArray<string>,
    options: {
      readonly cwd: string
      readonly env: Readonly<Record<string, string>>
      readonly terminal: {
        readonly cols: number
        readonly rows: number
        readonly name: string
        readonly data: (terminal: BunTerminal, data: Uint8Array) => void
        /** The PTY stream closed (EOF): every byte the session wrote has been delivered. */
        readonly exit: (terminal: BunTerminal) => void
      }
    },
  ) => BunSubprocess
}

const isBunRuntime = (value: unknown): value is BunRuntime =>
  typeof value === 'object' && value !== null && 'spawn' in value && typeof value.spawn === 'function'

const bunRuntime = (): BunRuntime | undefined => {
  const candidate: unknown = Object.getOwnPropertyDescriptor(globalThis, 'Bun')?.value
  return isBunRuntime(candidate) ? candidate : undefined
}

/**
 * A shell that exits while a background job still holds the terminal never sends EOF; past this the exit is reported
 * anyway, as node-pty does, and the terminal is closed.
 */
const eofGraceMs = 500

const bunPty = Effect.fn('pty spawn bun')(function* (bun: BunRuntime, options: PtyOptions) {
  // `nice` in front of the shell, so a line's own `|` and `&&` keep their meaning and the whole tree is niced with it.
  const program = yield* LaunchPriority.shellCommand({ priority: options.priority, script: options.command })
  const decoder = new TextDecoder()
  const pending: Array<string> = []
  let dataListener: ((data: string) => void) | undefined
  let exitListener: ((exit: { readonly exitCode: number | null }) => void) | undefined
  let processExit: number | null | undefined
  let streamClosed = false
  let reported: number | null | undefined
  let closeTerminal: (() => void) | undefined
  // Bun delivers output from the moment it spawns, before the caller attaches a listener; nothing is dropped meanwhile.
  const emit = (text: string) => {
    if (text === '') return
    if (dataListener === undefined) pending.push(text)
    else dataListener(text)
  }
  const finish = () => {
    if (processExit === undefined || !streamClosed || reported !== undefined) return
    reported = processExit
    emit(decoder.decode())
    closeTerminal?.()
    exitListener?.({ exitCode: reported })
  }
  const spawned = yield* Effect.try({
    try: () =>
      bun.spawn([program[0], ...program[1]], {
        cwd: options.cwd,
        env: terminalEnv(options.env),
        terminal: {
          cols: options.cols,
          rows: options.rows,
          name: 'xterm-256color',
          data: (_terminal, bytes) => emit(decoder.decode(bytes, { stream: true })),
          exit: () => {
            streamClosed = true
            finish()
          },
        },
      }),
    catch: error =>
      new PtyUnavailable({ message: messageOf(error), hint: 'Check that the shell and the working folder exist, then open the terminal again.' }),
  })
  const terminal = spawned.terminal
  if (terminal === undefined) {
    spawned.kill('SIGKILL')
    return yield* new PtyUnavailable({
      message: 'this Bun has no pseudo-terminal (Bun.spawn ignored the terminal option)',
      hint: 'Update notre (`notre upgrade`): its binary needs Bun 1.3.5 or newer to open a terminal.',
    })
  }
  closeTerminal = () => terminal.close()
  yield* Effect.promise(() => spawned.exited).pipe(
    Effect.tap(code =>
      Effect.sync(() => {
        processExit = typeof spawned.signalCode === 'string' ? null : code
        finish()
      }),
    ),
    Effect.andThen(Effect.sleep(Duration.millis(eofGraceMs))),
    Effect.andThen(
      Effect.sync(() => {
        streamClosed = true
        finish()
      }),
    ),
    Effect.forkScoped,
  )

  const opened: Pty = {
    pid: spawned.pid,
    write: data => void terminal.write(data),
    resize: size => terminal.resize(size.cols, size.rows),
    hangUp: () => spawned.kill('SIGHUP'),
    onData: listener => {
      dataListener = listener
      for (const text of pending.splice(0)) listener(text)
    },
    onExit: listener => {
      exitListener = listener
      if (reported !== undefined) listener({ exitCode: reported })
    },
  }
  return opened
})

const nodePty = Effect.fn('pty spawn node')(function* (options: PtyOptions) {
  const program = yield* LaunchPriority.shellCommand({ priority: options.priority, script: options.command })
  const binding = yield* Effect.tryPromise({
    try: () => import('@lydell/node-pty'),
    catch: error =>
      new PtyUnavailable({
        message: `no terminal binding for this machine: ${firstLine(messageOf(error))}`,
        hint: 'Reinstall notre from its checkout (`pnpm install`, then `node apps/cli/build.ts --no-binaries`) so the terminal binding for this platform ships beside it, then open the terminal again.',
      }),
  })
  const pty = yield* Effect.try({
    try: () =>
      binding.spawn(program[0], [...program[1]], {
        name: 'xterm-256color',
        cols: options.cols,
        rows: options.rows,
        cwd: options.cwd,
        env: terminalEnv(options.env),
      }),
    catch: error =>
      new PtyUnavailable({ message: messageOf(error), hint: 'Check that the shell and the working folder exist, then open the terminal again.' }),
  })

  const opened: Pty = {
    pid: pty.pid,
    write: data => pty.write(data),
    resize: size => pty.resize(size.cols, size.rows),
    hangUp: () => pty.kill('SIGHUP'),
    onData: listener => void pty.onData(listener),
    onExit: listener => void pty.onExit(exit => listener({ exitCode: exit.signal === undefined || exit.signal === 0 ? exit.exitCode : null })),
  }
  return opened
})

/**
 * A terminal from the runtime this process runs in: Bun's own PTY under Bun, `@lydell/node-pty` under Node. The scope
 * owns the Bun session's exit watch; close it once the terminal is done with (the supervisor's session scope does).
 */
export const spawnPty = (options: PtyOptions) => {
  const bun = bunRuntime()
  return bun === undefined ? nodePty(options) : bunPty(bun, options)
}
