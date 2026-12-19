import { type TuiActionTool, type TuiAnswer, type TuiDispatch, tuiOffersOp, tuiPairOp } from './contracts.ts'
import type { OperationDef, StreamKind, UnaryKind } from '@notrecode/kernel/operation'
import type { UiCaller, UiController } from '@notrecode/ui-control'
import { Effect, type Schema, Stream } from 'effect'

/**
 * The terminal's half of the channel: while a lease is live, one fiber follows it for what an agent asked, claims one
 * request at a time and answers it through the terminal's `UiController`, the same one the palette, the keys and the chip
 * run through. A command therefore decodes its input, passes the authority check and the frame's `when`, and lands in the
 * log a replay reads -- and the refusal an agent gets is the controller's own code, not a policy string guessed from the
 * action's name. What no command covers yet (the frame read, the three row tools) runs in the loop, as a key press does.
 * This file owns only the connection side, and it ends quietly the moment the lease is gone.
 *
 * The terminal imports this module by its own subpath (`@notrecode/tui-mcp/terminal`) until the TUI has a plugin-module
 * hook to load it from the manifest instead.
 */

/**
 * What the terminal's half needs of its connection: one typed unary call and one typed follow. The TUI's SDK `Connection`
 * is one; naming the methods here keeps this plugin off the SDK, which boots the runtime that loads this plugin.
 */
interface PairingConnection {
  readonly invoke: <I, O, E>(operation: OperationDef<I, O, E, UnaryKind>, input: NoInfer<I>) => Effect.Effect<O, unknown>
  readonly stream: <I, O, E>(operation: OperationDef<I, O, E, StreamKind>, input: NoInfer<I>) => Stream.Stream<O, unknown>
}

/** Who a paired call travels as: one name in the controller's log for the channel that answers it. */
const pairedCaller: UiCaller = { _tag: 'agent', name: 'tui-mcp' }

/** One action's outcome, from the loop: the frame it drew, or the reason the action refused it. */
export type ActionOutcome = { readonly text: string } | { readonly reason: string }

interface PairingLoopOptions {
  readonly connection: PairingConnection
  readonly pairing: string
  /**
   * The terminal as a controller: the commands a key press, the palette and a paired agent share, with the authority each
   * one declares and the log of what ran.
   */
  readonly control: UiController
  /** What the terminal's registry declares, for a list request. */
  readonly describe: () => ReadonlyArray<TuiActionTool>
  /** Runs one action against the model the loop holds, and answers with what the terminal shows afterwards. */
  readonly invoke: (request: { readonly action: string; readonly input: Schema.Json }) => Effect.Effect<ActionOutcome>
  /** The frame the terminal shows last, as text. */
  readonly drawn: () => Effect.Effect<string>
}

/** What one action answers, as the channel's own union: a refusal is text, never a fabricated success. */
const answerOf = (asked: ActionOutcome): TuiAnswer => {
  if ('reason' in asked) {
    const refused: TuiAnswer = { _tag: 'Refused', message: asked.reason }
    return refused
  }
  const called: TuiAnswer = { _tag: 'Called', text: asked.text }
  return called
}

/**
 * What a list offers: the terminal's catalogue, minus any command the controller would refuse this caller as `authority`.
 * An agent is never told about an action whose only answer is a refusal, and the terminal's own declaration decides it.
 */
const offered = (options: PairingLoopOptions): ReadonlyArray<TuiActionTool> => {
  const closed = new Set(
    options.control
      .commands()
      .filter(command => !command.permits(pairedCaller))
      .map(command => command.id),
  )
  return options.describe().filter(tool => !closed.has(tool.name))
}

/** One claimed request, answered through the terminal's controller: a list, a readiness check, or the call itself. */
const answerFor = Effect.fn('answer for')(function* (dispatch: TuiDispatch, options: PairingLoopOptions): Effect.fn.Return<TuiAnswer> {
  if (dispatch._tag === 'List') {
    const listed: TuiAnswer = { _tag: 'Listed', tools: [...offered(options)] }
    return listed
  }
  if (dispatch._tag === 'Check') {
    const ready: TuiAnswer = { _tag: 'Checked' }
    return ready
  }
  // A command: the controller decodes the input, checks this caller and the frame, applies the Messages the key press
  // sends and records it. Its refusal names the code and the step that works instead, which is the whole answer.
  if (options.control.commands().some(command => command.id === dispatch.action)) {
    const ran = yield* options.control.run(dispatch.action, dispatch.input, pairedCaller).pipe(Effect.result)
    if (ran._tag === 'Failure') {
      const refused: TuiAnswer = { _tag: 'Refused', message: `${ran.failure.code}: ${ran.failure.message} ${ran.failure.hint}` }
      return refused
    }
    const called: TuiAnswer = { _tag: 'Called', text: yield* options.drawn() }
    return called
  }

  // Every other action of the catalogue -- the frame read and the three row tools, until each one is a command -- runs
  // in the loop as the person's own key does, and answers with the frame it drew.
  const listed = offered(options)
  if (!listed.some(tool => tool.name === dispatch.action)) {
    const refused: TuiAnswer = {
      _tag: 'Refused',
      message: `unknown action ${dispatch.action}: this terminal offers ${listed.map(tool => tool.name).join(', ')}`,
    }
    return refused
  }
  return answerOf(yield* options.invoke({ action: dispatch.action, input: dispatch.input }))
})

/**
 * Follows one lease's `tui.offers` until it ends: an idle terminal sends nothing. Every answer is claimed first and finished once, the way the channel insists: a ticket
 * is not reusable, and a terminal that answered without claiming is refused.
 *
 * A revoked, expired or replaced lease is the ordinary end of this fiber, and each call answers it in its `Effect.result`
 * so the loop returns rather than fails. Anything else — a defect in the channel, an interrupt — is not a lease ending
 * and is left to surface: the fiber above decides what to do with it.
 */
const pairingLoop = Effect.fn('pairing loop')(function* (options: PairingLoopOptions): Effect.fn.Return<void> {
  const answered = (ticket: string) =>
    Effect.gen(function* () {
      const claimed = yield* options.connection.invoke(tuiPairOp, { _tag: 'Claim', pairing: options.pairing, ticket })
      if (claimed._tag !== 'Claimed') return
      const answer: TuiAnswer = yield* answerFor(claimed.dispatch, options)
      yield* options.connection.invoke(tuiPairOp, { _tag: 'Finish', pairing: options.pairing, ticket, answer }).pipe(Effect.ignore)
    })
  // A revoked, expired or replaced lease is the normal end of this fiber: the status line already says so.
  yield* options.connection.stream(tuiOffersOp, { pairing: options.pairing }).pipe(
    Stream.runForEach(offer => answered(offer.ticket)),
    Effect.ignore,
  )
})

/** A lease the terminal now holds, or the channel's answer that it gave none. */
type LeaseOpened = { readonly _tag: 'Opened'; readonly pairing: string; readonly expiresAt: number } | { readonly _tag: 'NoLease' }

/** Asks the channel for a lease: a random id, five minutes, revocable from the status line. */
const openLease = (connection: PairingConnection) =>
  connection
    .invoke(tuiPairOp, { _tag: 'Open' })
    .pipe(
      Effect.map((opened): LeaseOpened =>
        opened._tag === 'Opened' ? { _tag: 'Opened', pairing: opened.pairing, expiresAt: opened.expiresAt } : { _tag: 'NoLease' },
      ),
    )

/** Revokes the terminal's own lease; the caller says it is gone once this answers, never before. */
const closeLease = (options: { readonly connection: PairingConnection; readonly pairing: string }) =>
  Effect.asVoid(options.connection.invoke(tuiPairOp, { _tag: 'Close', pairing: options.pairing }))

/** The terminal's side of a tui-mcp pairing: open and close its lease, and run the loop that answers paired agents. */
export class TerminalPairing {
  static readonly loop = pairingLoop
  static readonly openLease = openLease
  static readonly closeLease = closeLease
}
