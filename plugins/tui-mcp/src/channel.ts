import { CallerSession, type CallerSessionShape, CurrentInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { makeRelay, type Relay } from '@notrecode/ui-control/relay'
import { Clock, Effect, Schema, Stream } from 'effect'
import type { TuiAnswer, TuiCallOp, TuiDispatch, TuiOffersOp, TuiPairOp, TuiToolsOp } from './contracts.ts'
import { TuiUnavailable, tuiCallOp, tuiOffersOp, tuiPairOp, tuiToolsOp } from './contracts.ts'
import { Policies } from './policy.ts'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

/**
 * One lease per running terminal. A terminal pairs on the connection that runs it (`notre tui` in-process, or a TUI
 * connected to a server), gets a random id and five minutes to live, and only that exact connection can follow, answer or
 * revoke it. The lease is stamped with the kernel generation it was opened in, so a plugin reload ends it, and every call
 * re-checks the live session: a credential that narrowed, a different person or a dropped connection is refused, never
 * renewed. `tui.tools` and `tui.call` reach the paired terminal from *another* session with the same principal and grant,
 * which is how a CLI or an agent outside the terminal asks it to look at or change what it shows.
 */

const ttlMillis = 5 * 60_000
const maxTerminals = 8

const hint =
  'Run `notre tui` (or `notre tui --url <server>` for one on a server) and use the pairing id its status line shows. A terminal pairs only while it runs.'

const unavailable = (message: string) => new TuiUnavailable({ message, hint })

/** What an authenticated transport says about a caller now: the kernel refuses the call before this shape is stale. */
type Checked = Effect.Success<ReturnType<CallerSessionShape['check']>>

const sameScope = (left: Checked['scope'], right: Checked['scope']) =>
  Object.entries(left).length === Object.entries(right).length &&
  Object.entries(left).every(([key, value]) => Object.entries(right).some(([other, id]) => other === key && id === value))

const sameParticipant = (left: Checked['participant'] | undefined, right: Checked['participant'] | undefined): boolean => {
  if (left === undefined || right === undefined) return left === right
  return left.id === right.id && left.kind === right.kind && left.installation === right.installation && sameParticipant(left.onBehalfOf, right.onBehalfOf)
}

const sameGrant = (left: Checked['grant'], right: Checked['grant']) =>
  left === undefined || right === undefined ? left === right : left.size === right.size && [...left].every(id => right.has(id))

/** The same caller: principal, scope, owner flag and grant — the caller × terminal intersection. */
const sameAuthority = (left: Checked, right: Checked): boolean =>
  left.owner === right.owner && sameParticipant(left.participant, right.participant) && sameScope(left.scope, right.scope) && sameGrant(left.grant, right.grant)

interface Caller {
  readonly session: CallerSessionShape | undefined
  readonly authority: Checked
}

/** A paired terminal: what it is, how long it lives, and the connection that alone may follow, answer or revoke it. */
interface Terminal {
  readonly id: string
  readonly participant: string
  readonly generation: number
  readonly expiresAt: number
  readonly session: CallerSessionShape | undefined
  readonly authority: Checked
  /** The one request in flight, pushed to the terminal's `tui.offers` follow. */
  readonly relay: Relay<TuiDispatch, TuiAnswer, TuiUnavailable>
}

/**
 * The person at this terminal. A live authenticated session is checked for every call; the terminal's own process
 * (`notre tui`, `sdk.localConnection`) has no transport to authenticate against, so its invocation is the authority, and an
 * agent participant is refused either way: an agent asks to drive a terminal, it never becomes one.
 */
const caller = Effect.fn('tui-mcp caller')(function* (operation: string): Effect.fn.Return<Caller, TuiUnavailable> {
  const session = yield* CallerSession
  const invocation = yield* CurrentInvocation
  const person = invocation.participant.kind === 'human' && invocation.participant.onBehalfOf === undefined
  if (session === undefined) {
    if (!person) return yield* unavailable('Only a person’s own terminal pairs: an agent cannot open one, or keep it open.')
    return { session: undefined, authority: { participant: invocation.participant, scope: invocation.scope, owner: true, grant: undefined } }
  }
  const authority = yield* session
    .check(operation)
    .pipe(Effect.mapError(() => unavailable('This connection no longer grants the terminal channel. Reconnect and pair again.')))
  if (!sameParticipant(invocation.participant, authority.participant) || !sameScope(invocation.scope, authority.scope))
    return yield* unavailable('The caller is not the principal authenticated on this session.')

  return { session, authority }
})

/** The person's own terminal: a human principal, never an agent speaking for one. */
const openable = (who: Caller) =>
  who.authority.participant.kind === 'human' && who.authority.participant.onBehalfOf === undefined
    ? Effect.void
    : Effect.fail(unavailable('Only a person’s own terminal pairs: an agent cannot open one, or keep it open.'))

/** The same connection: the very session object, or the same transport source and connection when a transport has both. */
const sameConnection = (terminal: Terminal, who: Caller): boolean => {
  const left = terminal.session
  const right = who.session
  if (left === undefined || right === undefined) return left === right
  return left === right || (left.source === right.source && left.connection === right.connection)
}

/** The operations the current generation declares as decisions (the kernel's `approval` flag). */
const approvals = Effect.gen(function* () {
  const kernel = yield* Kernel
  const operations = yield* kernel.operations

  return new Set(operations.filter(operation => operation.approval === true).map(operation => operation.id))
})

const checkCall = Schema.decodeUnknownEffect(Schema.Struct({ action: Schema.String, input: Schema.optionalKey(Schema.Json) }))

export const makeTuiChannel = () => {
  const terminals = new Map<string, Terminal>()

  /** The lease `id` names: the exact id, or the prefix the status line shows while exactly one lease carries it. */
  const resolve = (id: string): ReadonlyArray<Terminal> => {
    const exact = terminals.get(id)
    if (exact !== undefined) return [exact]
    return [...terminals.values()].filter(terminal => terminal.id.startsWith(id))
  }

  /** The lease `id`, or the reason there is none: revoked, expired, from an earlier generation, or another connection's. */
  const lookup = (id: string): Effect.Effect<Terminal, TuiUnavailable, Kernel> =>
    Effect.gen(function* () {
      const matches = resolve(id)
      const now = yield* Clock.currentTimeMillis
      const kernel = yield* Kernel
      const generation = yield* kernel.generation
      if (matches.length !== 1)
        return yield* unavailable(
          'This terminal pairing is missing, revoked, expired, from an earlier plugin generation, or names more than one running terminal.',
        )
      const terminal = matches[0]
      if (terminal === undefined || terminal.expiresAt <= now || terminal.generation !== generation.id || terminals.get(terminal.id) !== terminal)
        return yield* unavailable('This terminal pairing is missing, revoked, expired or from an earlier plugin generation.')

      return terminal
    })

  /** Re-checks the caller, the lease and the caller's grant after a terminal answered: nothing is trusted mid-flight. */
  const checked = (options: { readonly terminal: Terminal; readonly who: Caller; readonly channel: string }) =>
    Effect.gen(function* () {
      const current = yield* caller(options.channel)
      if (!sameAuthority(options.terminal.authority, current.authority))
        return yield* unavailable('The caller and the terminal do not have the same current principal and grant.')
      yield* lookup(options.terminal.id)
    })

  /** Hands one request to the paired terminal and waits for its answer. */
  const send = (options: { readonly terminal: Terminal; readonly dispatch: TuiDispatch }) =>
    options.terminal.relay.send({
      ticket: WallClock.randomId(),
      request: options.dispatch,
      within: '10 seconds',
      busy: unavailable('The paired terminal already has a call in flight. Retry when it finishes.'),
      late: unavailable('The paired terminal did not answer in time. Check that it is still running.'),
    })

  const pair = (input: TuiPairOp['input']['Type']): Effect.Effect<TuiPairOp['output']['Type'], TuiUnavailable, Kernel> =>
    Effect.gen(function* () {
      const who = yield* caller(tuiPairOp.id)
      if (input._tag === 'Open') {
        yield* openable(who)
        const kernel = yield* Kernel
        const generation = yield* kernel.generation
        const now = yield* Clock.currentTimeMillis
        for (const [id, terminal] of terminals) {
          if (terminal.generation !== generation.id || terminal.expiresAt <= now || sameConnection(terminal, who)) terminals.delete(id)
        }
        if (terminals.size >= maxTerminals) return yield* unavailable('Too many paired terminals. Revoke one of them, or wait for it to expire.')
        const id = WallClock.randomId()
        terminals.set(id, {
          id,
          participant: who.authority.participant.id,
          generation: generation.id,
          expiresAt: now + ttlMillis,
          session: who.session,
          authority: who.authority,
          relay: makeRelay(),
        })
        return { _tag: 'Opened', pairing: id, expiresAt: now + ttlMillis, participant: who.authority.participant.id }
      }
      const terminal = yield* lookup(input.pairing)
      if (!sameConnection(terminal, who)) return yield* unavailable('That pairing belongs to a different terminal connection.')
      if (input._tag === 'Close') {
        terminals.delete(terminal.id)
        yield* terminal.relay.end(unavailable('The person revoked the terminal pairing.'))
        return { _tag: 'Done' }
      }
      const parked = terminal.relay.request(input.ticket)
      if (parked === undefined) return yield* unavailable('The request ticket is missing, expired or belongs to another terminal.')
      yield* lookup(terminal.id)
      if (terminal.relay.request(input.ticket) !== parked) return yield* unavailable('The caller cancelled this request.')
      if (input._tag === 'Claim') {
        if (!terminal.relay.claim(parked)) return yield* unavailable('This request ticket was already claimed.')
        return { _tag: 'Claimed', dispatch: parked.request }
      }
      if (!(yield* terminal.relay.finish({ request: parked, answer: input.answer })))
        return yield* unavailable('This request ticket cannot be completed twice or without claiming it.')

      return { _tag: 'Done' }
    })

  /** `tui.offers`: each request ticket once, as `send` parks it; it ends with the lease's revocation or expiry. */
  const offers = (input: TuiOffersOp['input']['Type']): Stream.Stream<TuiOffersOp['output']['Type'], TuiUnavailable, Kernel> =>
    Stream.unwrap(
      Effect.gen(function* () {
        const who = yield* caller(tuiOffersOp.id)
        const terminal = yield* lookup(input.pairing)
        if (!sameConnection(terminal, who)) return yield* unavailable('That pairing belongs to a different terminal connection.')
        const left = terminal.expiresAt - (yield* Clock.currentTimeMillis)

        return terminal.relay.offers(Effect.asVoid(lookup(terminal.id))).pipe(
          Stream.map(ticket => ({ ticket })),
          Stream.interruptWhen(Effect.sleep(left)),
        )
      }),
    )

  const tools = (input: TuiToolsOp['input']['Type']): Effect.Effect<TuiToolsOp['output']['Type'], TuiUnavailable, Kernel> =>
    Effect.gen(function* () {
      const who = yield* caller(tuiToolsOp.id)
      const terminal = yield* lookup(input.pairing)
      yield* checked({ terminal, who, channel: tuiToolsOp.id })
      const answer = yield* send({ terminal, dispatch: { _tag: 'List' } })
      yield* checked({ terminal, who, channel: tuiToolsOp.id })
      if (answer._tag !== 'Listed') return yield* unavailable('The paired terminal did not provide an action list.')
      const declared = yield* approvals

      const offered = answer.tools.filter(tool => !Policies.control({ action: tool.name, approvals: declared }))
      return { terminal: { pairing: terminal.id, participant: terminal.participant }, tools: offered }
    })

  const call = (input: TuiCallOp['input']['Type']): Effect.Effect<TuiCallOp['output']['Type'], TuiUnavailable, Kernel> =>
    Effect.gen(function* () {
      const who = yield* caller(tuiCallOp.id)
      const terminal = yield* lookup(input.pairing)
      yield* checked({ terminal, who, channel: tuiCallOp.id })
      const declared = yield* approvals
      if (Policies.decision({ action: input.action, approvals: declared }))
        return yield* unavailable('A person must decide what happens in their terminal: approve, reject, send, interrupt and quit are refused here.')
      if (Policies.internal(input.action)) return yield* unavailable('This channel cannot call its own control plane.')
      const target = yield* checkCall({ action: input.action, input: input.input ?? {} }).pipe(
        Effect.mapError(() => unavailable('tui.call needs the action name and its JSON input.')),
      )
      const offered = yield* send({ terminal, dispatch: { _tag: 'Call', action: target.action, input: target.input ?? {} } })
      yield* checked({ terminal, who, channel: tuiCallOp.id })
      if (offered._tag === 'Refused') return yield* unavailable(offered.message)
      if (offered._tag !== 'Called') return yield* unavailable('The paired terminal did not complete the action.')
      if (offered.text.length > 65_536) return yield* unavailable('The action output exceeds the terminal channel’s response limit.')

      const answered = {
        terminal: { pairing: terminal.id, participant: terminal.participant },
        action: target.action,
        text: offered.text,
      }
      return offered.structuredContent === undefined ? answered : { ...answered, structuredContent: offered.structuredContent }
    })

  return { pair, offers, tools, call }
}
