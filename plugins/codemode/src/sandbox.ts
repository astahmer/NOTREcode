import { Host } from '@notrecode/host'
import type { ApprovalRequired } from '@notrecode/kernel/errors'
import { ApprovalWait } from '@notrecode/runtime-contracts/caller-tools'
import { RuntimeLocations } from '@notrecode/runtime-contracts/profile'
import { Clock, Deferred, Duration, Effect, Exit, FileSystem, Option, Path, Queue, Ref, Schema, Scope, Semaphore, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import type { ChildProcessHandle } from 'effect/process/ChildProcessSpawner'
import { type CodemodeBackend, ProgramError, SandboxUnavailable } from './contracts.ts'
import { type IdleChild, makePrestart } from './prestart.ts'
import { resolveSandboxRunner } from './runner-file.ts'

export interface ResolvedLimits {
  readonly timeoutMs: number
  readonly maxCalls: number
  readonly maxLogBytes: number
  readonly maxResultBytes: number
  readonly maxMemoryMb: number
  readonly maxTransferBytes: number
}

export const defaultLimits: ResolvedLimits = {
  timeoutMs: 60_000,
  maxCalls: 200,
  maxLogBytes: 16_384,
  maxResultBytes: 32_768,
  maxMemoryMb: 128,
  maxTransferBytes: 16 * 1024 * 1024,
}

type Json = typeof Schema.Json.Type

/** What the program sees for one call: the encoded output, or an error it can catch as `OperationError`. */
export type CallReply =
  | { readonly ok: true; readonly value: Json }
  | { readonly ok: false; readonly error: { readonly tag: string; readonly operationId: string; readonly message: string; readonly data: Json } }

export interface ProgramOutcome {
  readonly ok: boolean
  readonly value: Json
  readonly error: ProgramError | null
  readonly logs: ReadonlyArray<string>
  readonly truncated: boolean
}

export interface ProgramRequest {
  readonly code: string
  /** Operation ids the program's `api` exposes. Calls to anything else are refused here, whatever the child sends. */
  readonly operations: ReadonlyArray<string>
  readonly limits: ResolvedLimits
  /** Runs one call. Failing with `ApprovalRequired` stops the program (the child is killed) and fails `execute`. */
  readonly call: (operationId: string, input: Json) => Effect.Effect<CallReply, ApprovalRequired>
}

const CallMessage = Schema.Struct({ t: Schema.Literal('call'), id: Schema.Int, operationId: Schema.String, input: Schema.Json })
const LogMessage = Schema.Struct({ t: Schema.Literal('log'), line: Schema.String })
const DoneOk = Schema.Struct({
  t: Schema.Literal('done'),
  ok: Schema.Literal(true),
  value: Schema.Json,
  truncated: Schema.Boolean,
})
const DoneFailed = Schema.Struct({
  t: Schema.Literal('done'),
  ok: Schema.Literal(false),
  error: ProgramError,
  truncated: Schema.Boolean,
})
const ChildMessage = Schema.Union([CallMessage, LogMessage, DoneOk, DoneFailed])
const decodeMessage = Schema.decodeUnknownEffect(Schema.fromJsonString(ChildMessage))

const failed = (name: string, message: string, logs: ReadonlyArray<string> = []): ProgramOutcome => ({
  ok: false,
  value: null,
  error: { name, message, line: null, tag: null },
  logs,
  truncated: false,
})

const refuse = (operationId: string, tag: string, message: string): CallReply => ({ ok: false, error: { tag, operationId, message, data: null } })

/** What an interpreter child may read, and the runner arguments that name it and its entries. */
interface InterpreterFiles {
  readonly args: ReadonlyArray<string>
  readonly reads: ReadonlyArray<string>
}

const notInstalled = (backend: string) => (error: { readonly message: string }) =>
  new SandboxUnavailable({
    message: `the ${backend} backend is not installed next to the codemode plugin: ${error.message}`,
    hint: 'Run `pnpm install` in the NOTREcode checkout, or set codemode.backend to process.',
  })

/**
 * psychoscript and its one dependency, acorn, as real paths: the permission model checks the link a resolution walks
 * through and the file it lands on, so the child gets read access to both and nothing else of `node_modules`.
 */
const resolvePsychoscript = (options: { readonly fs: FileSystem.FileSystem; readonly path: Path.Path; readonly runner: string }) =>
  Effect.gen(function* () {
    const link = options.path.join(options.path.dirname(options.runner), '..', 'node_modules', 'psychoscript')
    const root = yield* options.fs.realPath(link)
    const acornLink = options.path.join(options.path.dirname(root), 'acorn')
    const acorn = yield* options.fs.realPath(acornLink)
    const entry = yield* options.path.toFileUrl(options.path.join(root, 'dist', 'index.js'))

    return { args: ['psychoscript', entry.href], reads: [root, acornLink, acorn] } satisfies InterpreterFiles
  }).pipe(Effect.mapError(notInstalled('psychoscript')))

/**
 * quickjs-emscripten's core and its WebAssembly variant, each with the link to the FFI types package it resolves
 * through, as real paths: the child reads these packages (the `.wasm` file included) and nothing else of `node_modules`.
 */
const resolveQuickjs = (options: { readonly fs: FileSystem.FileSystem; readonly path: Path.Path; readonly runner: string }) =>
  Effect.gen(function* () {
    const modules = options.path.join(options.path.dirname(options.runner), '..', 'node_modules')
    const core = yield* options.fs.realPath(options.path.join(modules, 'quickjs-emscripten-core'))
    const variant = yield* options.fs.realPath(options.path.join(modules, '@jitl', 'quickjs-wasmfile-release-sync'))
    const coreTypes = options.path.join(options.path.dirname(core), '@jitl', 'quickjs-ffi-types')
    const variantTypes = options.path.join(options.path.dirname(variant), 'quickjs-ffi-types')
    const types = yield* options.fs.realPath(coreTypes)
    const coreEntry = yield* options.path.toFileUrl(options.path.join(core, 'dist', 'index.mjs'))
    const variantEntry = yield* options.path.toFileUrl(options.path.join(variant, 'dist', 'index.mjs'))

    return { args: ['quickjs', coreEntry.href, variantEntry.href], reads: [core, variant, coreTypes, variantTypes, types] } satisfies InterpreterFiles
  }).pipe(Effect.mapError(notInstalled('quickjs')))

const keepTail = (limit: number) => {
  let text = ''
  return {
    push: (chunk: string) => {
      text = (text + chunk).slice(-limit)
    },
    text: () => text.trim(),
  }
}

export interface SandboxOptions {
  /** Node binary for the sandbox process. Defaults to the one running notrecode. */
  readonly nodePath?: string
  /** Command prefix for OS-level isolation (`sandbox-exec -p …`, `unshare -rn`). */
  readonly wrapper?: ReadonlyArray<string>
  /** Keep one child started and idle, so the next program skips the process start. Off by default. */
  readonly prestart?: boolean
  /**
   * What runs the program inside the child: `process` a V8 context with TypeScript stripped (the default), `psychoscript`
   * the psychoscript interpreter, plain JavaScript only, `quickjs` QuickJS in WebAssembly with TypeScript stripped. All
   * answer the same `ProgramRequest` with the same outcome.
   */
  readonly backend?: CodemodeBackend
  /** Limits the pre-started child is spawned with: the command line (heap) is fixed there. `execute` still applies each request's own limits. */
  readonly limits?: ResolvedLimits
}

/**
 * Runs programs in a fresh `node --permission` process each: no file reads beyond the runner, no writes, no child
 * processes, workers, addons or code generation from strings, an empty environment, a heap cap and a wall-time limit.
 * The program talks to the host only through `{t:'call'}` lines, each checked against the allowlist and the call cap.
 */
export const makeSandbox = Effect.fn('sandbox make')(function* (options: SandboxOptions = {}) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const path = yield* Path.Path
  const fs = yield* FileSystem.FileSystem
  const node = options.nodePath ?? (yield* Host).execPath
  const wrapper = options.wrapper ?? []
  const backend = options.backend ?? 'process'
  const locations = Option.getOrNull(Option.flatMap(yield* Effect.serviceOption(RuntimeLocations), Option.fromNullishOr))
  const directory = locations === null ? undefined : path.join(locations.dataDir, 'codemode-child')
  // Resolved on the first program, so a boot that runs none reads no file and writes none out.
  const runner = yield* Effect.cached(resolveSandboxRunner({ fs, path, directory }))
  const interpreterFiles =
    backend === 'psychoscript'
      ? yield* Effect.cached(Effect.flatMap(runner, file => resolvePsychoscript({ fs, path, runner: file })))
      : backend === 'quickjs'
        ? yield* Effect.cached(Effect.flatMap(runner, file => resolveQuickjs({ fs, path, runner: file })))
        : undefined

  const commandFor = (limits: ResolvedLimits, interpreter: InterpreterFiles | undefined, file: string) => {
    const reads = interpreter === undefined ? [file] : [file, ...interpreter.reads]
    const nodeArgs = [
      '--permission',
      ...reads.map(read => `--allow-fs-read=${read}`),
      '--disallow-code-generation-from-strings',
      '--no-warnings',
      `--max-old-space-size=${limits.maxMemoryMb}`,
      file,
      ...(interpreter === undefined ? [] : [...interpreter.args, String(limits.maxMemoryMb)]),
    ]
    const [program, ...prefix] = wrapper
    return program === undefined ? { command: node, args: nodeArgs } : { command: program, args: [...prefix, node, ...nodeArgs] }
  }

  /** One sandbox child, started but not yet given a program: the same command `execute` would spawn. */
  const spawnChild = (limits: ResolvedLimits) =>
    Effect.gen(function* () {
      const file = yield* runner
      const { command, args } = commandFor(limits, interpreterFiles === undefined ? undefined : yield* interpreterFiles, file)
      return yield* spawner.spawn(ChildProcess.make(command, args, { env: {}, extendEnv: false, forceKillAfter: '1 second' })).pipe(
        Effect.mapError(
          error =>
            new SandboxUnavailable({
              message: `the sandbox process (${command}) could not start: ${error.message}`,
              hint: 'Check that Node 24 is installed at that path, or set the codemode plugin option nodePath; remove `wrapper` if its command is missing.',
            }),
        ),
      )
    })

  const prestart = options.prestart === true ? yield* makePrestart({ spawn: spawnChild(options.limits ?? defaultLimits) }) : undefined

  /** Runs one program on a child that is already running: start line, calls, logs, output cap, wall-time limit. */
  const runOn = (handle: ChildProcessHandle, request: ProgramRequest) =>
    Effect.gen(function* () {
      const allowed = new Set(request.operations)
      // Replies waiting for the sandbox's stdin; a full queue makes the next reply wait for the child to read.
      const outbox = yield* Queue.bounded<string>(256)
      yield* Stream.fromQueue(outbox).pipe(
        Stream.map(line => `${line}\n`),
        Stream.encodeText,
        Stream.run(handle.stdin),
        Effect.ignore,
        Effect.forkScoped,
      )
      const stderr = keepTail(2_000)
      yield* handle.stderr.pipe(
        Stream.decodeText,
        Stream.runForEach(chunk => Effect.sync(() => stderr.push(chunk))),
        Effect.ignore,
        Effect.forkScoped,
      )

      const done = yield* Deferred.make<ProgramOutcome, ApprovalRequired>()
      // Every line the child streams as it is written, so a kill at the time limit keeps what came before it.
      const logs: Array<string> = []
      const permits = yield* Semaphore.make(8)
      let calls = 0
      let transferred = 0
      // Waiting for a person's approval pauses the time limit; everything else counts.
      const pendingApprovals = yield* Ref.make(0)
      const approvalsChanged = yield* Queue.sliding<void>(1)
      const markApproval = (delta: number) =>
        Effect.gen(function* () {
          yield* Ref.update(pendingApprovals, count => count + delta)
          yield* Queue.offer(approvalsChanged, undefined)
        })
      const approvalWait = {
        wait: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
          Effect.acquireUseRelease(
            markApproval(1),
            () => effect,
            () => markApproval(-1),
          ),
      }

      const answer = (id: number, reply: CallReply) => Effect.asVoid(Queue.offer(outbox, JSON.stringify({ t: 'reply', id, ...reply })))

      const onCall = (message: typeof CallMessage.Type): Effect.Effect<void, never, Scope.Scope> => {
        calls++
        if (!allowed.has(message.operationId))
          return answer(message.id, refuse(message.operationId, 'NotAllowed', `${message.operationId} is not in this program's api`))
        if (calls > request.limits.maxCalls)
          return answer(
            message.id,
            refuse(message.operationId, 'CallLimit', `the program made more than ${request.limits.maxCalls} operation calls; do less per program`),
          )
        return request.call(message.operationId, message.input).pipe(
          Effect.provideService(ApprovalWait, approvalWait),
          permits.withPermit,
          Effect.flatMap(reply => answer(message.id, reply)),
          Effect.catch(approval => Deferred.fail(done, approval)),
          Effect.forkScoped,
          Effect.asVoid,
        )
      }

      const finished = (message: typeof DoneOk.Type | typeof DoneFailed.Type): ProgramOutcome =>
        message.ok
          ? { ok: true, value: message.value, error: null, logs: [...logs], truncated: message.truncated }
          : { ok: false, value: null, error: message.error, logs: [...logs], truncated: message.truncated }

      const reader = handle.stdout.pipe(
        Stream.tap(chunk =>
          Effect.suspend(() => {
            transferred += chunk.length
            if (transferred <= request.limits.maxTransferBytes) return Effect.void
            return Deferred.succeed(
              done,
              failed('OutputLimit', `the program sent more than ${request.limits.maxTransferBytes} bytes to the host and was stopped`, [...logs]),
            )
          }),
        ),
        Stream.decodeText,
        Stream.splitLines,
        Stream.runForEach(line =>
          decodeMessage(line).pipe(
            Effect.flatMap(message => {
              if (message.t === 'log') return Effect.sync(() => logs.push(message.line))
              if (message.t === 'call') return onCall(message)
              return Effect.asVoid(Deferred.succeed(done, finished(message)))
            }),
            Effect.catch(error => Deferred.succeed(done, failed('ProtocolError', `the sandbox sent an invalid message: ${error.message}`, [...logs]))),
          ),
        ),
      )
      yield* reader.pipe(
        Effect.andThen(
          Effect.suspend(() => Deferred.succeed(done, failed('SandboxCrashed', `the sandbox exited early: ${stderr.text() || 'no output'}`, [...logs]))),
        ),
        Effect.catch(error => Deferred.succeed(done, failed('SandboxCrashed', error.message, [...logs]))),
        Effect.forkScoped,
      )

      yield* Queue.offer(
        outbox,
        JSON.stringify({
          t: 'start',
          code: request.code,
          operations: request.operations,
          limits: { maxLogBytes: request.limits.maxLogBytes, maxResultBytes: request.limits.maxResultBytes },
        }),
      )
      const timeoutAfter = Effect.gen(function* () {
        let remaining = request.limits.timeoutMs
        let activeSince: number | undefined = yield* Clock.currentTimeMillis
        for (;;) {
          const pending = yield* Ref.get(pendingApprovals)
          const now = yield* Clock.currentTimeMillis
          if (activeSince !== undefined) {
            remaining -= now - activeSince
            activeSince = undefined
          }
          if (remaining <= 0) return 'timeout' as const
          if (pending > 0) {
            yield* Queue.take(approvalsChanged)
            continue
          }
          activeSince = now
          const woke = yield* Effect.raceFirst(
            Effect.sleep(Duration.millis(remaining)).pipe(Effect.as('timeout' as const)),
            Queue.take(approvalsChanged).pipe(Effect.as('changed' as const)),
          )
          if (woke === 'timeout') return 'timeout' as const
        }
      })
      const outcome = yield* Effect.raceFirst(
        Deferred.await(done).pipe(Effect.map(Option.some)),
        timeoutAfter.pipe(Effect.map(() => Option.none<ProgramOutcome>())),
      )
      yield* Effect.annotateCurrentSpan({ 'codemode.calls': calls })

      return Option.getOrElse(outcome, () =>
        failed('Timeout', `the program ran longer than ${request.limits.timeoutMs} ms and was stopped; do less per program or raise limits.timeoutMs`, [
          ...logs,
        ]),
      )
    })

  const execute = (request: ProgramRequest) =>
    Effect.scoped(
      Effect.gen(function* () {
        const idle = prestart === undefined ? Option.none<IdleChild>() : yield* prestart.claim
        const handle = yield* Option.match(idle, {
          onNone: () => spawnChild(request.limits),
          onSome: child => Effect.succeed(child.handle),
        })
        // A claimed child belongs to this program now: its scope is closed (and the child killed) when the program ends.
        if (Option.isSome(idle)) {
          const scope = idle.value.scope
          yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
        }
        yield* Effect.annotateCurrentSpan({ 'codemode.prestarted': Option.isSome(idle), 'codemode.backend': backend })
        return yield* runOn(handle, request)
      }),
    ).pipe(Effect.withSpan('sandbox run'))

  const prestarted = prestart === undefined ? Effect.succeed(Option.none<number>()) : prestart.pid

  return { execute, prestarted }
})

export type Sandbox = Effect.Success<ReturnType<typeof makeSandbox>>
