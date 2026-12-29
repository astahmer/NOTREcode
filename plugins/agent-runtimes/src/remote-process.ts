import { type WireError } from '@notrecode/kernel/errors'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { makeOscScanner } from '@notrecode/inbox/osc'
import { Cause, Clock, Duration, Effect, Exit, Fiber, Option, Ref, Schema, Stream } from 'effect'
import { type ExternalProcessResult, ExternalAgentFailure } from '@notrecode/agent-runtime-contracts/turn'
import { ApprovalModes } from '@notrecode/runtime-contracts/approvals'
import type { ProcessRequest } from './process.ts'
import { readableEvents } from './readable-events.ts'
import { TextKit } from '@notrecode/runtime-contracts/text'

/** stderr kept for the run's reason line: enough for the CLI's own error, never the whole transcript. */
const stderrLines = 20

/**
 * A local copy of fleet's `fleet.exec` output, frame for frame: this package streams a turn through that operation by id
 * (like ai-accounts calls `fleet.run`), so the fleet plugin stays optional and no import order binds the two.
 */
const FleetExecEvent = Schema.Union([
  Schema.TaggedStruct('Stdout', { text: Schema.String }),
  Schema.TaggedStruct('Stderr', { text: Schema.String }),
  /** The `collect` paths read on the worker after the CLI exited: this turn's report file, or null when it wrote none. */
  Schema.TaggedStruct('Collected', { files: Schema.Array(Schema.Struct({ path: Schema.String, content: Schema.NullOr(Schema.String) })) }),
  /**
   * The files the turn changed, applied into this workspace by `fleet.exec` before the exit. `conflicts` names the paths
   * left as they were because this side had changed them during the turn, and `truncated` says the patch was cut at the
   * worker's cap: either one means the turn's edits are only partly here, which no turn may report as a success.
   */
  Schema.TaggedStruct('Applied', { changed: Schema.Number, conflicts: Schema.Array(Schema.String), truncated: Schema.Boolean }),
  Schema.TaggedStruct('Exited', {
    exitCode: Schema.NullOr(Schema.Number),
    signal: Schema.NullOr(Schema.String),
    timedOut: Schema.Boolean,
    ranOn: Schema.String,
  }),
])
type FleetExecEvent = typeof FleetExecEvent.Type

export interface RemoteProcessRequest<E> extends ProcessRequest<E> {
  /** The connected fleet worker whose profile holds the leased account. */
  readonly workerId: string
  /** The workspace root to snapshot and run the CLI in, on the worker. */
  readonly workspace: string
  /**
   * A program run once in that snapshot before the CLI (`ExternalRuntimeOptions.remoteSetup`): the turn's dependencies.
   * Absent by default.
   */
  readonly setup?: ReadonlyArray<string> | undefined
  /** Kill the turn's process group on the worker after this long; the outcome then names the limit it hit. */
  readonly timeoutMs: number
  /** After this long with no frame from the worker, `onStall` gets the silence once; output resets it. */
  readonly stallMs: number
  /** Reports a silent stream (the thread's stall line); the turn keeps running. */
  readonly onStall: (silentForMs: number) => Effect.Effect<void>
  /**
   * The report file the CLI writes inside its working directory on the worker (`protocol.report`): `path` is relative to
   * that directory and sent back through `fleet.exec`'s `collect`, and `save` stores its text here, where the turn reads
   * it exactly as it reads a local turn's report. Absent for a protocol that reports everything on its stream.
   */
  readonly report?: { readonly path: string; readonly save: (text: string) => Effect.Effect<void> } | undefined
}

const tail = (lines: ReadonlyArray<string>) => lines.slice(-stderrLines).join('\n')

/** An operation's own error, as far as its recovery path needs to be readable: its tag, message and hint. */
const InnerFailure = Schema.Struct({ _tag: Schema.String, message: Schema.optionalKey(Schema.String), hint: Schema.optionalKey(Schema.String) })
const decodeInner = Schema.decodeUnknownOption(InnerFailure)

/**
 * `fleet.exec` refused because no worker with that id is connected. `fleet.exec` emits it before it snapshots the
 * workspace or dispatches anything, so a turn that hits it started nothing on the worker and may run as another account.
 * Nothing else carries that proof: a lost connection after dispatch, a timeout or a refused frame says nothing about what
 * already ran, so those stay failures. Private to this package: the turn is the only caller that can act on it.
 */
export class RemoteTurnNotDispatched extends Schema.TaggedError<RemoteTurnNotDispatched>()('RemoteTurnNotDispatched', {
  workerId: Schema.String,
  /** The workers connected when the call was refused, so the reason can name what is. */
  live: Schema.Array(Schema.String),
  message: Schema.String,
  hint: Schema.String,
}) {}

/** fleet's own `NoSuchWorker`, as it crosses the wire: the worker asked for and the ones connected instead. */
const NotDispatched = Schema.Struct({ _tag: Schema.Literal('NoSuchWorker'), workerId: Schema.String, live: Schema.Array(Schema.String) })
const decodeNotDispatched = Schema.decodeUnknownOption(NotDispatched)

/**
 * A by-id call fails with `OperationFailed` wrapping the operation's own error (`FleetFailure`, …): its message and hint
 * are the ones a user can act on, so the run's reason carries them instead of the wire wrapper.
 */
const failureOf = (wire: WireError): ExternalAgentFailure | RemoteTurnNotDispatched => {
  if (wire._tag === 'ResolutionError')
    return new ExternalAgentFailure({
      message: 'fleet.exec is not registered in this installation',
      hint: 'Load the fleet plugin (fleet.enabled) so turns can run on the worker that holds the account, or move the account to this machine.',
    })
  if (wire._tag === 'OperationFailed') {
    const absent = decodeNotDispatched(wire.error)
    if (Option.isSome(absent))
      return new RemoteTurnNotDispatched({
        workerId: absent.value.workerId,
        live: [...absent.value.live],
        message: `the account this turn runs as lives on worker ${absent.value.workerId}, which is not connected: the turn never started there`,
        hint: `Connect that worker (\`notre worker join <url> --token <token>\` on the machine; fleet.workers lists the ones connected${absent.value.live.length === 0 ? ', and none is now' : `: ${absent.value.live.join(', ')}`}), or let the turn run as an account that lives elsewhere (accounts.list shows where each profile is). The turn started nothing, so retrying it repeats no work.`,
      })
    const inner = decodeInner(wire.error)
    if (inner._tag === 'Some')
      return new ExternalAgentFailure({
        message: `the worker running this turn failed: ${inner.value.message ?? inner.value._tag}`,
        hint: inner.value.hint ?? 'Check that the worker is connected (fleet.workers) and has the CLI installed, then retry the turn.',
      })
  }
  return new ExternalAgentFailure({
    message: `the worker running this turn failed: ${wire._tag}`,
    hint: 'Check that the worker is connected (fleet.workers) and has the CLI installed, then retry the turn.',
  })
}

const frameUnderstood = new ExternalAgentFailure({
  message: 'the worker streamed a frame this runtime does not understand',
  hint: 'Upgrade NOTREcode on this machine and on the worker (`notre upgrade`) so both speak the same fleet protocol, then retry agent.run.',
})

const decodeEvent = Schema.decodeUnknownEffect(Schema.toCodecJson(FleetExecEvent))

/** What this workspace has to work with once a partial hand-back is refused: its own bytes, and nothing to recover from. */
const handBackHint =
  "Read what did land here first (`git status` and `git diff` in the workspace): the paths named above hold this side's content, and the worker's run directory went with the turn, so it is not a copy to fetch back. Re-run the turn on a workspace where those paths are untouched, or apply the worker's version of them by hand."

/**
 * A turn whose edits did not all land here is not a completed turn. An executor reads the workspace it is handed, so a
 * path this side kept — or a patch the worker cut at its cap — leaves the turn's work half applied while every file says
 * it succeeded. The refusal is final: the apply already wrote the safe paths, and re-running it here would overwrite what
 * this side kept, so the run stops before review instead.
 */
const partialHandBack = (input: {
  readonly workerId: string
  readonly edits: { readonly changed: number; readonly conflicts: ReadonlyArray<string>; readonly truncated: boolean }
}): ExternalAgentFailure | null => {
  const { conflicts, truncated, changed } = input.edits
  if (conflicts.length > 0) {
    const named = conflicts.slice(0, 10).join(', ')
    const rest = conflicts.length > 10 ? `, and ${conflicts.length - 10} more` : ''
    return new ExternalAgentFailure({
      message: `the turn changed ${conflicts.length === 1 ? 'a path' : `${conflicts.length} paths`} on ${input.workerId} that changed here while it ran, so this workspace kept its own content for ${named}${rest}: its edits are only partly here`,
      hint: handBackHint,
    })
  }
  if (truncated)
    return new ExternalAgentFailure({
      message: `${input.workerId} cut the turn's edit manifest at its size cap: ${TextKit.plural({ count: changed, one: 'path' })} arrived here and the rest stayed on the worker, so its edits are only partly here`,
      hint: handBackHint,
    })
  return null
}

/**
 * Runs one CLI turn on the fleet worker that holds the leased account: `fleet.exec` streams the worker's stdout and
 * stderr here, so event parsing, messages, usage and the OSC escapes are the same code as a local turn. Interrupting the
 * fiber sends the op's cancel, which kills the CLI's process group on the worker.
 */
export const runRemoteExternalProcess = <E>(
  request: RemoteProcessRequest<E>,
): Effect.Effect<ExternalProcessResult, E | ExternalAgentFailure | RemoteTurnNotDispatched, Kernel> =>
  Effect.scoped(
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const stdin = request.protocol.stdin(request.prompt)
      const report = request.report
      // A report file is written in the CLI's own working directory, which is the worker's snapshot: it is asked for by
      // a relative path and travels back through `collect`, so a remote turn keeps the session and usage it names.
      const reportDirectory = report === undefined ? null : report.path.split('/').slice(0, -1).join('/') || null
      const args = [
        ...request.extraArgs,
        ...request.protocol.args({
          prompt: request.prompt,
          sessionId: request.sessionId,
          forkAt: request.forkAt,
          fullAccess: ApprovalModes.allowsUnasked(request.approvalMode),
          model: request.model,
          effort: request.effort ?? null,
          instructions: request.instructions ?? null,
          exportDir: reportDirectory,
          // The run directory on the worker is a folder no trust list here knows, so a CLI that reads project
          // instructions only in trusted folders reads this project's AGENTS.md anyway.
          trustWorkspace: true,
          ...(request.summaryWords === undefined ? {} : { summaryWords: request.summaryWords }),
          ...(request.skillNamesOnly === undefined ? {} : { skillNamesOnly: request.skillNamesOnly }),
          projectDocBytes: request.projectDocBytes,
        }),
      ]
      const scanner = makeOscScanner()
      const stderr = yield* Ref.make<ReadonlyArray<string>>([])
      const stderrPending = yield* Ref.make('')
      const unhandled = yield* Ref.make(0)
      const seen = yield* Ref.make(0)
      const stopped = yield* Ref.make<{ readonly exitCode: number | null; readonly signal: string | null; readonly timedOut: boolean } | null>(null)
      const applied = yield* Ref.make<{ readonly changed: number; readonly conflicts: ReadonlyArray<string>; readonly truncated: boolean } | null>(null)
      const remainder = yield* Ref.make('')

      /** Text without notification escapes; a sequence split across chunks is held until it completes. */
      const scan = (text: string) =>
        Effect.gen(function* () {
          const scanned = scanner.push(text)
          const notify = request.onNotifications
          if (scanned.notifications.length > 0 && notify !== undefined) yield* notify(scanned.notifications)

          return scanned.text
        })

      const handleLine = (line: string) =>
        Effect.gen(function* () {
          const parsed = request.protocol.parseLine(line)
          if (parsed._tag === 'None') {
            yield* Ref.update(unhandled, count => count + 1)
            return
          }
          const { readable, unhandled: partly } = readableEvents(parsed.value)
          if (partly) yield* Ref.update(unhandled, count => count + 1)
          if (partly && readable.length === 0) return
          yield* Ref.update(seen, count => count + 1)
          yield* request.onEvents(readable)
        })

      /** Complete lines only, holding the cut last line for the next chunk; `end` reads it as the final line. */
      const feed = (text: string, end: boolean) =>
        Effect.gen(function* () {
          const combined = (yield* Ref.get(remainder)) + text
          const lines = combined.split('\n')
          const cut = lines.pop() ?? ''
          yield* Ref.set(remainder, end ? '' : cut)
          if (end && cut !== '') lines.push(cut)
          // In order: the CLI's lines are applied as produced (a session marker before the parts on the same line).
          // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop
          for (const line of lines) yield* handleLine(line)
        })

      const handle = (frame: FleetExecEvent): Effect.Effect<void, E> =>
        Effect.gen(function* () {
          if (frame._tag === 'Exited') {
            yield* Ref.set(stopped, { exitCode: frame.exitCode, signal: frame.signal, timedOut: frame.timedOut })
            return
          }
          if (frame._tag === 'Collected') {
            // The report the CLI wrote on the worker: saved where this turn reads a local one, so the session it names
            // resumes and the tokens it spent are counted. A worker that could not read it sends null, and the turn
            // reports the missing report itself.
            const file = frame.files.find(candidate => candidate.path === report?.path)
            if (report !== undefined && file?.content != null) yield* report.save(file.content)
            return
          }
          if (frame._tag === 'Applied') {
            // The turn's edits are already in the workspace here; a conflict is one this side changed meanwhile. What the
            // frame says about them decides the turn's outcome once the stream is drained, not here.
            yield* Ref.set(applied, { changed: frame.changed, conflicts: [...frame.conflicts], truncated: frame.truncated })
            return
          }
          const text = yield* scan(frame.text)
          if (frame._tag === 'Stderr') {
            const combined = (yield* Ref.get(stderrPending)) + text
            const lines = combined.split('\n')
            const cut = lines.pop() ?? ''
            yield* Ref.set(stderrPending, cut)
            yield* Ref.update(stderr, kept => [...kept, ...lines.filter(line => line !== '')].slice(-stderrLines))
            return
          }
          yield* feed(text, false)
        })

      const exec = {
        workerId: request.workerId,
        binary: request.binary,
        args,
        // The protocol's own defaults first (a CLI's behaviour switches), then the account profile and turn scope over
        // them, as a local spawn merges them; a null value clears the protocol default just as it clears an inherited one.
        env: { ...request.protocol.environment, ...request.environment },
        workspace: request.workspace,
        // The worker kills the CLI's process group at this limit and ends the stream with `Exited { timedOut: true }`.
        timeoutMs: request.timeoutMs,
      }
      // Absent, not null: a turn with no `remoteSetup` sends no setup at all, and a worker from before it ignores the key.
      const withSetup = request.setup === undefined ? exec : { ...exec, setup: [...request.setup] }
      // Only a protocol that reports in a file asks for one, and the worker then reads it back as `Collected`.
      const withReport = report === undefined ? withSetup : { ...withSetup, collect: [report.path] }
      // Absent, not null: no stdin at all, as for a local spawn with stdin: 'ignore'.
      const asked = stdin === null ? withReport : { ...withReport, stdin }
      const lastFrameAt = yield* Ref.make(yield* Clock.currentTimeMillis)
      /** One stall report per silence: a stream that stays quiet for `stallMs` says so once, and the next frame starts a new window. */
      const watchStall = Effect.gen(function* () {
        let reportedFor = -1
        while (true) {
          const last = yield* Ref.get(lastFrameAt)
          const due = last + request.stallMs - (yield* Clock.currentTimeMillis)
          if (due > 0) {
            yield* Effect.sleep(Duration.millis(due))
            continue
          }
          if (reportedFor !== last) {
            reportedFor = last
            yield* request.onStall((yield* Clock.currentTimeMillis) - last)
          }
          yield* Effect.sleep(Duration.millis(request.stallMs))
        }
      })
      const collect = kernel.streamEncoded('fleet.exec', asked).pipe(
        Stream.tap(() => Effect.flatMap(Clock.currentTimeMillis, at => Ref.set(lastFrameAt, at))),
        Stream.mapError(failureOf),
        Stream.mapEffect(frame => decodeEvent(frame).pipe(Effect.mapError(() => frameUnderstood))),
        Stream.runForEach(handle),
        // A sequence or line cut by the stream's end is still text the CLI produced.
        Effect.andThen(Effect.suspend(() => feed(scanner.flush(), true))),
      )

      const fiber = yield* Effect.forkScoped(collect)
      yield* Effect.forkScoped(watchStall)
      request.register({ kill: Effect.ignore(Fiber.interrupt(fiber)), pid: null })
      yield* Effect.addFinalizer(() => Effect.sync(request.unregister))
      const exit = yield* Effect.exit(Fiber.join(fiber))
      const outcome = yield* Ref.get(stopped)
      const pendingStderr = yield* Ref.get(stderrPending)
      const edits = yield* Ref.get(applied)
      const collected = {
        // A last stderr line without its newline is still the CLI's error.
        stderr: tail([...(yield* Ref.get(stderr)), ...(pendingStderr === '' ? [] : [pendingStderr])]),
        unhandledLines: yield* Ref.get(unhandled),
        events: yield* Ref.get(seen),
        ranOn: request.workerId,
      }
      // Absent when the worker sent no patch: an older worker, or a turn that changed nothing.
      const withEdits = edits === null ? collected : { ...collected, edits }
      if (!Exit.isSuccess(exit)) {
        // The interrupt path: interrupting the fiber closed the stream, which sent `fleet.exec`'s cancel and killed the
        // worker's process group. That is an outcome, not a crash: the run decides what it means.
        if (Cause.hasInterrupts(exit.cause)) return { exitCode: null, signal: 'interrupted', ...withEdits }
        return yield* Effect.failCause(exit.cause)
      }
      const ended = { exitCode: outcome?.exitCode ?? null, signal: outcome?.signal ?? null, ...withEdits }
      // A timed-out turn is an outcome the run reports as such: it names the limit its process group hit.
      if (outcome?.timedOut === true) return { ...ended, timedOutAfterMs: request.timeoutMs }
      // A worker sends `Applied` only when its snapshot comparison found changed files, so an absent frame is a turn that
      // changed nothing here — the same silence a worker too old to report its patch leaves, which no field tells apart.
      // A turn that only read therefore still completes; a turn that edited anything arrives with a frame to judge.
      const incomplete = edits === null ? null : partialHandBack({ workerId: request.workerId, edits })
      // A partial hand-back ends the run here, before review: the safe paths it already applied stay, and nothing spawns a
      // second turn over them.
      if (incomplete !== null) return yield* Effect.fail(incomplete)

      return ended
    }),
  ).pipe(Effect.withSpan('agent remote turn', { attributes: { binary: request.binary, worker: request.workerId } }))
