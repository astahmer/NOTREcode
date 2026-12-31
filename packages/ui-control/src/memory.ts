import { Deferred, Effect, Schema } from 'effect'
import { decodeUiInput, type UiCaller, UiCommandRefused, type UiCommand, type UiRefusalCode } from './command.ts'
import type { UiCommandRecord } from './command-log.ts'
import type { UiController, UiRunResult } from './controller.ts'
import { uiSnapshotFindings, type UiSnapshot } from './snapshot.ts'

/**
 * The in-memory reference controller: a real controller over plain state, which the conformance kit runs so the kit
 * itself is proven before a web or TUI adapter is held to it. It also serves a Playwright test or a scene viewer that needs
 * a surface without a browser, and it shows what an adapter has to do -- decode, check `when`, check authority, publish the
 * frame, run the work, settle -- in the order every adapter must use.
 */

/** What a command's work is handed: the frame it changed, the command and its decoded input. */
export interface MemoryUiWork {
  readonly snapshot: UiSnapshot
  readonly command: UiCommand
  readonly input: Schema.Json
}

interface MemoryUiControllerOptions {
  readonly commands: ReadonlyArray<UiCommand>
  /** The frame the surface boots on, before any command. */
  readonly snapshot: UiSnapshot
  /** Where a command leaves the frame. The default raises the revision and changes nothing else. */
  readonly apply?: (work: MemoryUiWork) => UiSnapshot
  /**
   * The work a command starts after its state change: in a real adapter, the kernel call a click makes. `settled()` waits
   * for it. It cannot fail here -- an adapter records a failed call in its own state (a notice, an error island) -- so a
   * caller never confuses a failed effect with a refused command.
   */
  readonly effect?: (work: MemoryUiWork) => Effect.Effect<void>
}

/**
 * A defect, not a refusal: the controller was handed commands, or produced a frame, that no correct controller could. It
 * stops the fiber with the edit that fixes it, because a driver cannot recover from a broken surface.
 */
class MemoryUiControllerDefect extends Schema.TaggedError<MemoryUiControllerDefect>()('MemoryUiControllerDefect', {
  message: Schema.String,
  hint: Schema.String,
}) {}

const broken = (message: string, hint: string) => new MemoryUiControllerDefect({ message, hint })

export const makeMemoryUiController = Effect.fn('memory ui controller make')(function* (options: MemoryUiControllerOptions): Effect.fn.Return<UiController> {
  const byId = new Map(options.commands.map(command => [command.id, command]))
  if (byId.size !== options.commands.length)
    return yield* Effect.die(broken('two commands share one id, and a controller looks a command up by id alone', 'Give every command its own `area.verb` id.'))
  let frame = options.snapshot
  const log: Array<UiCommandRecord> = []
  /** Calls in flight: from the moment a `run` effect starts until its work is done. */
  let pending = 0
  let idle = yield* Deferred.make<void>()
  yield* Deferred.succeed(idle, undefined)

  const begin = Effect.gen(function* () {
    pending += 1
    if (pending === 1) idle = yield* Deferred.make<void>()
  })
  const end = Effect.gen(function* () {
    pending -= 1
    if (pending === 0) yield* Deferred.succeed(idle, undefined)
  })

  const body = (id: string, input: Schema.Json, caller: UiCaller): Effect.Effect<UiRunResult, UiCommandRefused> =>
    Effect.gen(function* () {
      const revisionBefore = frame.revision
      const refuse = (code: UiRefusalCode, message: string, hint: string) =>
        Effect.gen(function* () {
          log.push({ seq: log.length, id, caller, input, outcome: 'refused', refused: code, revisionBefore, revisionAfter: revisionBefore })
          return yield* new UiCommandRefused({ code, command: id, caller, message, hint })
        })
      const command = byId.get(id)
      if (command === undefined)
        return yield* refuse('unknown-command', `\`${id}\` is not a command on this ${frame.surface} surface.`, `Use one of: ${[...byId.keys()].join(', ')}.`)
      const decoded = yield* decodeUiInput(command, input, caller).pipe(
        Effect.catchTag('UiCommandRefused', refusal => refuse(refusal.code, refusal.message, refusal.hint)),
      )
      if (!command.permits(caller))
        return yield* refuse(
          'authority',
          `\`${id}\` is a human command, and its caller is an agent.`,
          `Ask the person to run \`${command.label}\` in the ${frame.surface} surface, or use a command whose authority is \`any\`.`,
        )
      if (!command.allows(frame))
        return yield* refuse(
          'precondition',
          `\`${id}\` does not apply to this frame (revision ${frame.revision}).`,
          `Bring the surface to the state \`${id}\` declares first: \`commands()\` reports what the current frame permits.`,
        )
      const next = options.apply === undefined ? { ...frame, revision: frame.revision + 1 } : options.apply({ snapshot: frame, command, input: decoded })
      const findings = uiSnapshotFindings(next)
      if (findings.length > 0)
        return yield* Effect.die(
          broken(
            `\`${id}\` published an invalid frame: ${findings.join('; ')}`,
            'Build the frame from `UiSnapshot` and check it with `uiSnapshotFindings` before publishing it.',
          ),
        )
      if (next.revision < revisionBefore || (command.affects.length > 0 && next.revision === revisionBefore))
        return yield* Effect.die(
          broken(
            `\`${id}\` affects ${command.affects.join(', ')} but left revision ${revisionBefore} at ${next.revision}`,
            'Raise the revision once per applied call, in the `apply` this controller was given.',
          ),
        )
      const record: UiCommandRecord = {
        seq: log.length,
        id,
        caller,
        input: decoded,
        outcome: 'applied',
        revisionBefore,
        revisionAfter: next.revision,
      }
      log.push(record)
      // The frame is published before the work runs: `settled()` is what says the work behind it is done.
      frame = next
      if (options.effect !== undefined) yield* options.effect({ snapshot: next, command, input: decoded })

      return { record, snapshot: frame }
    })

  const run = (id: string, input: Schema.Json, caller: UiCaller) => Effect.andThen(begin, body(id, input, caller)).pipe(Effect.ensuring(end))

  return {
    commands: () => options.commands,
    snapshot: () => Effect.sync(() => frame),
    run,
    settled: () => Deferred.await(idle),
    records: () => Effect.sync(() => log),
  }
})
