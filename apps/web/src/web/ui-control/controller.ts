import { pageCommand } from '../page-recorder.ts'
import {
  decodeUiInput,
  type UiCaller,
  type UiCommand,
  type UiCommandRecord,
  type UiController,
  UiCommandRefused,
  type UiRefusalCode,
  type UiRunResult,
  type UiSnapshot,
  uiSnapshotFindings,
} from '@notrecode/ui-control'
import { Deferred, Effect, Schema } from 'effect'
import type { ShellMessage, ShellMessages, ShellModel } from '../shell/shell-model.ts'
import type { ShellAction } from '../shell-actions.ts'
import { webPlaceOf, webUiSnapshot } from './snapshot.ts'

/**
 * The page as a controller (golden rule 12): `commands()`, `snapshot()`, `run()`, `settled()` and `records()` over the
 * running shell. The palette, a key, a click, a `page.*` WebMCP call and a test all call `run` with a command id, so the
 * four of them take one path -- decoded input, authority, precondition, the Messages the click sends, one revision -- and
 * a driver that is refused learns the same thing a person would.
 *
 * The frame is read from the shell after every call rather than kept here: the update is the page's own, and a snapshot
 * the controller invented would disagree with what is on screen.
 */

export interface WebUiControllerOptions {
  /** The shell as it stands. Read after every call, never before: the frame is what the update reached. */
  readonly model: () => ShellModel
  /** The URL the page shows, as `window.location` spells it. */
  readonly url: () => string
  /**
   * The commands the page declares (`WebCommands.of`), once the actions' chunk has loaded. Read at every call: a plugin
   * turned on or off adds or drops its page commands while the controller lives.
   */
  readonly commands: () => ReadonlyArray<UiCommand>
  /** The action behind a command id, so `run` sends the Messages a click sends. */
  readonly action: (name: string) => ShellAction | undefined
  /** The shell's Messages, the way a view builds them. */
  readonly messages: ShellMessages
  /** Hands Messages to the shell's update and resolves once it ran: what a click does. */
  readonly dispatch: (messages: ReadonlyArray<ShellMessage>) => Effect.Effect<void>
}

/** A defect a driver cannot recover from: a command whose action is missing, a frame the contract refuses. */
class WebUiControllerDefect extends Error {
  override readonly name = 'WebUiControllerDefect'
}

/** The command id of an action name: `page.<name>`. */
const commandPrefix = 'page.'

/** The commands by id, or the defect of two sharing one: a controller looks a command up by id alone. */
const catalog = (commands: ReadonlyArray<UiCommand>): Effect.Effect<ReadonlyMap<string, UiCommand>> => {
  const byId = new Map(commands.map(command => [command.id, command]))
  return byId.size === commands.length
    ? Effect.succeed(byId)
    : Effect.die(new WebUiControllerDefect('two commands share one id, and a controller looks a command up by id alone. Give every action its own name.'))
}

export const makeWebUiController = Effect.fn('web ui controller make')(function* (options: WebUiControllerOptions): Effect.fn.Return<UiController> {
  yield* catalog(options.commands())
  let frame: UiSnapshot = webUiSnapshot(options.model(), webPlaceOf(options.url()), 0)
  const log: Array<UiCommandRecord> = []
  // Calls in flight, from the moment `run` starts until the shell has drawn what it asked for.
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

  const refuse = (id: string, caller: UiCaller, input: Schema.Json, code: UiRefusalCode, message: string, hint: string) =>
    Effect.gen(function* () {
      log.push({ seq: log.length, id, caller, input, outcome: 'refused', refused: code, revisionBefore: frame.revision, revisionAfter: frame.revision })
      return yield* new UiCommandRefused({ code, command: id, caller, message, hint })
    })

  const body = (id: string, input: Schema.Json, caller: UiCaller): Effect.Effect<UiRunResult, UiCommandRefused> =>
    Effect.gen(function* () {
      const revisionBefore = frame.revision
      const byId = yield* catalog(options.commands())
      const command = byId.get(id)
      if (command === undefined)
        return yield* refuse(
          id,
          caller,
          input,
          'unknown-command',
          `\`${id}\` is not a command on this web surface.`,
          `Use one of: ${[...byId.keys()].join(', ')}.`,
        )
      const decoded = yield* decodeUiInput(command, input, caller).pipe(
        Effect.catchTag('UiCommandRefused', refusal => refuse(id, caller, input, refusal.code, refusal.message, refusal.hint)),
      )
      if (!command.permits(caller))
        return yield* refuse(
          id,
          caller,
          input,
          'authority',
          `\`${id}\` is a human command, and its caller is an agent.`,
          `Ask the person to run \`${command.label}\` on the page, or use a command whose authority is \`any\`.`,
        )
      if (!command.allows(frame))
        return yield* refuse(
          id,
          caller,
          input,
          'precondition',
          `\`${id}\` does not apply to this frame (revision ${frame.revision}).`,
          `Bring the page to the state \`${id}\` declares first: \`commands()\` reports what the current frame permits.`,
        )
      const action = options.action(id.startsWith(commandPrefix) ? id.slice(commandPrefix.length) : id)
      if (action === undefined)
        return yield* refuse(
          id,
          caller,
          input,
          'unknown-command',
          `\`${id}\` has no action on this page: its chunk has not loaded, or the view left.`,
          'Reopen the palette to list the actions this page offers now.',
        )
      pageCommand(action.name)
      const messages = action.run({
        m: options.messages,
        model: options.model(),
        input: decoded,
        // The channel the call came from travels with the kernel call it makes: a trace says whether a person clicked.
        correlationId: caller._tag === 'agent' ? `webmcp:${id}:${log.length + 1}` : '',
      })
      // The action's own refusal is a precondition: the page is not in a state it can act in, and it just said why.
      if (typeof messages === 'string')
        return yield* refuse(
          id,
          caller,
          input,
          'precondition',
          messages,
          `\`commands()\` reports what revision ${frame.revision} permits; the page names the first step in its message.`,
        )
      yield* options.dispatch(messages)
      const next = webUiSnapshot(options.model(), webPlaceOf(options.url()), revisionBefore + 1)
      const findings = uiSnapshotFindings(next)
      if (findings.length > 0)
        return yield* Effect.die(
          new WebUiControllerDefect(
            `\`${id}\` published an invalid frame: ${findings.join('; ')}. Check the frame with \`uiSnapshotFindings\` before publishing it.`,
          ),
        )

      const record: UiCommandRecord = { seq: log.length, id, caller, input: decoded, outcome: 'applied', revisionBefore, revisionAfter: next.revision }
      log.push(record)
      frame = next
      return { record, snapshot: frame }
    })

  return {
    commands: () => options.commands(),
    snapshot: () => Effect.sync(() => frame),
    run: (id, input, caller) => Effect.andThen(begin, body(id, input, caller)).pipe(Effect.ensuring(end)),
    settled: () => Deferred.await(idle),
    records: () => Effect.sync(() => log),
  }
})
