import { Effect, Schema, type Scope, type Stream } from 'effect'

/** The signals notrecode sends or listens to. */
export type HostSignal = 'SIGINT' | 'SIGTERM' | 'SIGKILL' | 'SIGHUP' | 'SIGUSR2'

/**
 * One address a local interface holds: what a server bound to a wildcard address is reachable at. `internal` marks
 * loopback and other host-only interfaces.
 */
export interface HostAddress {
  readonly address: string
  readonly family: 'IPv4' | 'IPv6'
  readonly internal: boolean
}

export class HostSignalFailed extends Schema.TaggedError<HostSignalFailed>()('HostSignalFailed', {
  pid: Schema.Number,
  signal: Schema.String,
  message: Schema.String,
  hint: Schema.String.pipe(
    Schema.withConstructorDefault(Effect.succeed('Check that the process still runs (it may have exited already) and that you may signal it.')),
  ),
}) {}

/** What this process used since it started; two readings give what happened between them. */
export interface ProcessUse {
  /** Processor time of the thread that asks, in milliseconds; other threads of the process are not in it. */
  readonly cpuMs: number
  /** The part of `cpuMs` spent in the operating system. */
  readonly systemMs: number
  /** Times a thread of this process gave up its processor to wait for something, such as a read of the disk. */
  readonly waits: number
  /** Times the system took the processor from a thread of this process. */
  readonly takenOff: number
  /** Reads that went to the disk. `null` where the system does not count them: macOS answers 0 whatever was read. */
  readonly diskReads: number | null
  /** Memory pages that had to come from the disk. An ordinary file read is not one. */
  readonly pageFaults: number
}

/**
 * What the running host offers that Effect has no service for. Command-line arguments and terminal checks are
 * `Stdio`, single variables are `Config`, spawning is `effect/process`: this covers only the rest.
 */
export interface HostShape {
  /** A snapshot of every environment variable, for a child that must inherit the whole environment. */
  readonly env: Effect.Effect<Readonly<Record<string, string | undefined>>>
  readonly pid: number
  /** The executable running this module, so a child can be started on the same runtime. */
  readonly execPath: string
  /** The script the runtime was started with (`argv[1]`), absent for a compiled binary or off Node. `Stdio.args` holds the arguments after it. */
  readonly script: string | undefined
  /** `darwin`, `linux`, `win32`, … or `unknown` off Node. */
  readonly platform: string
  /** `arm64`, `x64`, … or `unknown` off Node. */
  readonly arch: string
  /** The Node version (`24.1.0`), absent off Node. */
  readonly nodeVersion: string | undefined
  /** This process's memory in bytes (resident set, used heap, memory outside the heap); zeros off Node. */
  readonly memory: Effect.Effect<{ readonly rss: number; readonly heapUsed: number; readonly external: number }>
  /** Physical memory of the machine in bytes; 0 off Node (unknown). */
  readonly totalMemory: Effect.Effect<number>
  /** Physical memory the OS could hand a new process now, in bytes; 0 off Node (unknown). */
  readonly freeMemory: Effect.Effect<number>
  /** CPU time every core spent since boot, summed, and the part not idle: two reads give the share in use. Zeros off Node (unknown). */
  readonly cpuTimes: Effect.Effect<{ readonly cores: number; readonly busyMs: number; readonly totalMs: number }>
  /** The load averages over 1, 5 and 15 minutes; `undefined` where the OS keeps none (off Node, Windows). */
  readonly loadAverage: Effect.Effect<readonly [number, number, number] | undefined>
  /** What this process used so far, in about a microsecond; `undefined` where the runtime does not say (off Node). */
  readonly processUse: Effect.Effect<ProcessUse | undefined>
  /** Calls `heard` after each collection of memory, with its start on the clock of `performance.now`, until the scope closes. Silent off Node. */
  readonly onCollection: (heard: (collection: { readonly startMs: number; readonly ms: number }) => void) => Effect.Effect<void, never, Scope.Scope>
  /**
   * What is open in this process and can keep it alive, by the runtime's own name for each kind, one entry per resource
   * (`['Timeout', 'Timeout', 'TCPSocketWrap']`): kinds only, never an address or a path. Unreferenced timers are not
   * listed. `undefined` where the runtime cannot say (off Node).
   */
  readonly activeResources: Effect.Effect<ReadonlyArray<string> | undefined>
  /**
   * How far a running process gives way to the others: 0 is normal, 1 to 19 (20 on macOS) lowered. `undefined` when no
   * process has that pid, and off Node.
   */
  readonly niceness: (pid: number) => Effect.Effect<number | undefined>
  /**
   * Every address a local network interface holds, in interface order. A server bound to `0.0.0.0` or `::` is reachable
   * at each of them; a page a browser opens from one of them is served by this machine. Empty off Node.
   */
  readonly networkAddresses: Effect.Effect<ReadonlyArray<HostAddress>>
  /**
   * The machine's name as the OS reports it (`my-mac.local`, `build-box`); `undefined` off Node or when empty. In a test
   * run it is `my-machine`: a test that needs the true name sets `NOTRECODE_TEST_MACHINE_NAME` empty.
   */
  readonly hostname: Effect.Effect<string | undefined>
  /** Only a positive ESRCH proves absence. Permission errors prove nothing. */
  readonly isGone?: (pid: number) => Effect.Effect<boolean>
  /** `true` when the pid exists and this user may signal it. */
  readonly isAlive: (pid: number) => Effect.Effect<boolean>
  /** `true` while any member of the process group `pid` exists. */
  readonly isGroupAlive: (pid: number) => Effect.Effect<boolean>
  /** Signals the one process `pid`, not its group: a `notre serve` a test spawned shares its launcher's group. */
  readonly signal: (input: { readonly pid: number; readonly signal: HostSignal }) => Effect.Effect<void, HostSignalFailed>
  /** Signals the whole process group led by `pid`: a detached child's pid is its group id. */
  readonly signalGroup: (input: { readonly pid: number; readonly signal: HostSignal }) => Effect.Effect<void, HostSignalFailed>
  /** Emits each time this process receives `signal`; the handler is registered while the stream runs, and removed after. */
  readonly onSignal: (signal: HostSignal) => Stream.Stream<HostSignal>
  /** The code this process exits with once its work drains, without cutting pending output short. */
  readonly setExitCode: (code: number) => Effect.Effect<void>
}
