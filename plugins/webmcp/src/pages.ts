import { CallerGrant, CallerOwner, CallerSession, type CallerSessionShape, CurrentInvocation, Participants } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { toolsList } from '@notrecode/runtime-contracts/exposure'
import { makeRelay, type Relay } from '@notrecode/ui-control/relay'
import { Clock, type Duration, Effect, Schema, Stream } from 'effect'
import {
  type PagePairing,
  PageUnavailable,
  pageCallOp,
  pageReadTools,
  pageToolsOp,
  type TabDispatch,
  type TabResult,
  webmcpOffers,
  webmcpPage,
  webmcpPairings,
  webmcpTab,
  type Writable,
} from './contracts.ts'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

/**
 * A paired tab follows `webmcp.offers` while it is open, and an open follow holds its pairing (owner round 13): the
 * pairing lasts as long as the tab, with no countdown and no idle request. One nobody followed for this long was
 * abandoned (the tab closed, the machine slept) and expires on the server.
 */
const abandonedMillis = 5 * 60_000
const maxTabs = 32
/** A tab answers within 10 s, except a tool that waits on the person: `page.pick` waits for their click (≤110 s). */
const answerWithin = (tool: string): Duration.Input => (tool === 'page.pick' ? '2 minutes' : '10 seconds')
const unavailable = (message: string) =>
  new PageUnavailable({
    message,
    hint: 'In the intended browser tab, click Pair WebMCP and use its exact pairing id from a session with the same identity and grant.',
  })

/** Decisions on a parked gate the kernel does not flag `approval: true` yet: they still decide one. */
const consentDecisions: ReadonlySet<string> = new Set([
  'runs.reject',
  'reviews.reject',
  'reviews.requestChanges',
  'questions.answer',
  'questions.answerMany',
  'questions.mark',
  'questions.sendReview',
  'questions.markMockup',
  'questions.sendMockup',
])

/** A decision a person takes: the kernel's `approval` family, plus the decisions yet to declare it. */
const decision = (options: { readonly operation: string; readonly approvals: ReadonlySet<string> }) =>
  options.approvals.has(options.operation) || consentDecisions.has(options.operation)

const internal = (operation: string) => /^(?:page\.|webmcp\.)/u.test(operation)

/** What this bridge never offers: its own control plane, a person's decision, and the indirection tool that wraps both. */
const control = (options: { readonly operation: string; readonly approvals: ReadonlySet<string> }) =>
  internal(options.operation) || decision(options) || options.operation === 'tools.call'

/** The operations the current generation declares as decisions (the kernel's `approval` flag). */
const approvals = Effect.gen(function* () {
  const kernel = yield* Kernel
  const operations = yield* kernel.operations

  return new Set(operations.filter(operation => operation.approval === true).map(operation => operation.id))
})
const checkTool = Schema.decodeUnknownEffect(Schema.Struct({ operation: Schema.String, input: Schema.optionalKey(Schema.Json) }))

const targetOf = (options: { readonly tool: string; readonly input: Schema.Json }) =>
  options.tool === 'tools.call'
    ? checkTool(options.input).pipe(
        Effect.mapError(() => unavailable('tools.call needs the operation and its JSON input.')),
        Effect.map(call => ({ operation: call.operation, input: call.input ?? {} })),
      )
    : Effect.succeed({ operation: options.tool, input: options.input })

type Authority = Effect.Success<ReturnType<CallerSessionShape['check']>>
const sameScope = (left: Authority['scope'], right: Authority['scope']) =>
  Object.entries(left).length === Object.entries(right).length &&
  Object.entries(left).every(([key, value]) => Object.entries(right).some(([other, id]) => other === key && id === value))
const sameParticipant = (left: Authority['participant'] | undefined, right: Authority['participant'] | undefined): boolean => {
  if (left === undefined || right === undefined) return left === right
  return left.id === right.id && left.kind === right.kind && left.installation === right.installation && sameParticipant(left.onBehalfOf, right.onBehalfOf)
}
const sameGrant = (left: Authority['grant'], right: Authority['grant']) =>
  left === undefined || right === undefined ? left === right : left.size === right.size && [...left].every(id => right.has(id))
const samePrincipal = (left: Authority, right: Authority) =>
  left.owner === right.owner && sameParticipant(left.participant, right.participant) && sameScope(left.scope, right.scope)
const sameAuthority = (left: Authority, right: Authority) => samePrincipal(left, right) && sameGrant(left.grant, right.grant)

const currentSession = Effect.fn('current session')(function* (operation: string) {
  const session = yield* CallerSession
  const invocation = yield* CurrentInvocation
  if (session === undefined) return yield* unavailable('Pairing requires a live authenticated transport session.')
  const authority = yield* session.check(operation).pipe(Effect.mapError(() => unavailable('This credential no longer grants the requested operation.')))
  if (!sameParticipant(invocation.participant, authority.participant) || !sameScope(invocation.scope, authority.scope))
    return yield* unavailable('The caller is not the principal authenticated on this session.')

  return { session, authority }
})

/** What a caller asked the tab, and the session and operation its authority is checked against again at each step. */
interface TabRequest {
  readonly dispatch: TabDispatch
  readonly operation: string
  readonly caller: CallerSessionShape
}

interface Tab {
  readonly id: string
  readonly origin: string
  readonly generation: number
  readonly openedAt: number
  readonly auto: boolean
  /** Renewed by every request of the tab's own connection; past it, with no follow open, the pairing was abandoned. */
  expiresAt: number
  /** The `webmcp.offers` follows open on it: while one is, the pairing is held. */
  followers: number
  readonly session: CallerSessionShape
  readonly authority: Authority
  /** The one request in flight, pushed to the tab's `webmcp.offers` follow. */
  readonly relay: Relay<TabRequest, TabResult, PageUnavailable>
}

const lapsed = (tab: Tab, now: number) => tab.followers === 0 && tab.expiresAt <= now

export const makePageChannel = () => {
  const tabs = new Map<string, Tab>()
  const lookup = (id: string) =>
    Effect.gen(function* () {
      const tab = tabs.get(id)
      const now = yield* Clock.currentTimeMillis
      const kernel = yield* Kernel
      const generation = yield* kernel.generation
      if (tab === undefined || lapsed(tab, now) || tab.generation !== generation.id || tabs.get(id) !== tab)
        return yield* unavailable('This tab pairing is missing, revoked, expired or from an earlier kernel generation.')

      return tab
    })
  const configOf = (tab: Pick<Tab, 'origin'>) =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const config = yield* kernel
        .invoke(webmcpPage, { origin: tab.origin })
        .pipe(Effect.mapError(() => unavailable('The page policy is no longer available.')))
      if (!config.allowed) return yield* unavailable('The paired tab’s origin is no longer allowed by WebMCP policy.')

      return config
    })
  const checked = (options: { readonly tab: Tab; readonly caller: CallerSessionShape; readonly channel: string; readonly operation?: string }) =>
    Effect.gen(function* () {
      const tab = options.tab
      if (tab.session.source !== options.caller.source) return yield* unavailable('The tab and caller must use the same authenticated transport.')
      const page = yield* tab.session.check(webmcpTab.id).pipe(Effect.mapError(() => unavailable('The page session is no longer authenticated.')))
      const caller = yield* options.caller.check(options.channel).pipe(Effect.mapError(() => unavailable('The caller session is no longer authorized.')))
      if (!sameAuthority(tab.authority, page) || !sameAuthority(caller, page))
        return yield* unavailable('The caller and tab do not have the same current principal, scope, and credential ceiling.')
      if (options.operation !== undefined) {
        const pageTarget = yield* tab.session
          .check(options.operation)
          .pipe(Effect.mapError(() => unavailable('The page does not grant the requested operation.')))
        const callerTarget = yield* options.caller
          .check(options.operation)
          .pipe(Effect.mapError(() => unavailable('The caller does not grant the requested operation.')))
        if (!sameAuthority(page, pageTarget) || !sameAuthority(caller, callerTarget)) return yield* unavailable('Authority changed during this request.')
      }
      yield* lookup(tab.id)

      return caller
    })

  const send = (options: {
    readonly tab: Tab
    readonly caller: CallerSessionShape
    readonly operation: string
    readonly dispatch: TabDispatch
    readonly within?: Duration.Input
  }) =>
    options.tab.relay.send({
      ticket: WallClock.randomId(),
      request: { dispatch: options.dispatch, operation: options.operation, caller: options.caller },
      within: options.within ?? '10 seconds',
      busy: unavailable('The paired tab already has a call in flight. Retry when it finishes.'),
      late: unavailable('The paired tab did not answer in time. Check that it is open and not suspended.'),
    })

  const browserSession = (operation: string) =>
    Effect.gen(function* () {
      const caller = yield* currentSession(operation)
      if (caller.session.connection === undefined || !Participants.actsAsPerson(caller.authority.participant))
        return yield* unavailable('Only the browser’s authenticated human connection can manage its pairing.')

      return caller
    })

  /** The pairing the caller's own connection opened, renewed by this request. */
  const ownTab = (options: { readonly pairing: string; readonly caller: Effect.Success<ReturnType<typeof browserSession>> }) =>
    Effect.gen(function* () {
      const tab = yield* lookup(options.pairing)
      if (tab.session.connection !== options.caller.session.connection || !sameAuthority(tab.authority, options.caller.authority))
        return yield* unavailable('That pairing belongs to a different browser connection or its credential changed.')
      tab.expiresAt = (yield* Clock.currentTimeMillis) + abandonedMillis

      return tab
    })

  const tab = (input: typeof webmcpTab.input.Type): Effect.Effect<typeof webmcpTab.output.Type, PageUnavailable, Kernel> =>
    Effect.gen(function* () {
      const caller = yield* browserSession(webmcpTab.id)
      if (input._tag === 'Open') {
        const policy = yield* configOf(input)
        // A pairing nobody clicked for: only the owner's own tab on a loopback origin and bind, with `webmcp.autoPair` on.
        if (input.auto === true && !(policy.autoPair && caller.authority.owner))
          return yield* unavailable(
            'Automatic pairing is only for the owner’s tab on a loopback origin of a loopback-bound server, with webmcp.autoPair on. Click Pair WebMCP instead.',
          )
        const kernel = yield* Kernel
        const generation = yield* kernel.generation
        const now = yield* Clock.currentTimeMillis
        for (const [id, tab] of tabs) {
          if (tab.generation !== generation.id || lapsed(tab, now) || tab.session.connection === caller.session.connection) tabs.delete(id)
        }
        if (tabs.size >= maxTabs) return yield* unavailable('Too many paired tabs. Revoke one of the existing tab pairings or wait for it to expire.')
        const id = WallClock.randomId()
        tabs.set(id, {
          id,
          origin: input.origin,
          openedAt: now,
          auto: input.auto === true,
          expiresAt: now + abandonedMillis,
          followers: 0,
          generation: generation.id,
          session: caller.session,
          authority: caller.authority,
          relay: makeRelay(),
        })
        return { _tag: 'Opened', pairing: id, participant: caller.authority.participant.id }
      }
      const tab = yield* ownTab({ pairing: input.pairing, caller })
      if (input._tag === 'Close') {
        tabs.delete(tab.id)
        yield* tab.relay.end(unavailable('The user revoked the tab pairing.'))
        return { _tag: 'Done' }
      }
      yield* configOf(tab)
      const parked = tab.relay.request(input.ticket)
      if (parked === undefined) return yield* unavailable('The request ticket is missing, expired or belongs to another tab.')
      yield* checked({ tab, caller: parked.request.caller, channel: parked.request.operation })
      if (tab.relay.request(input.ticket) !== parked) return yield* unavailable('The caller cancelled this request.')
      if (input._tag === 'Claim') {
        if (!tab.relay.claim(parked)) return yield* unavailable('This request ticket was already claimed.')
        return { _tag: 'Claimed', dispatch: parked.request.dispatch }
      }
      if (!(yield* tab.relay.finish({ request: parked, answer: input.result })))
        return yield* unavailable('This request ticket cannot be completed twice or without claiming it.')

      return { _tag: 'Done' }
    })

  /**
   * `webmcp.offers`: each request ticket once, as `send` signals it, with no request while the tab is idle. A generation
   * swap does not end it here: the shell drops the follow when the new generation's plugins load and says why
   * (`pluginsLoaded` in `apps/web/src/web/shell/shell-update.ts`), and any call meanwhile fails the stale pairing's `lookup`.
   */
  const offers = (input: typeof webmcpOffers.input.Type): Stream.Stream<typeof webmcpOffers.output.Type, PageUnavailable, Kernel> =>
    Stream.unwrap(
      Effect.gen(function* () {
        const caller = yield* browserSession(webmcpOffers.id)
        const tab = yield* ownTab({ pairing: input.pairing, caller })
        yield* configOf(tab)
        tab.followers += 1
        yield* Effect.addFinalizer(() =>
          Effect.gen(function* () {
            tab.followers -= 1
            tab.expiresAt = (yield* Clock.currentTimeMillis) + abandonedMillis
          }),
        )

        return tab.relay.offers(Effect.asVoid(lookup(tab.id))).pipe(Stream.map(ticket => ({ ticket })))
      }),
    )

  /** The live tabs the caller's own principal paired, oldest first; never another person's. */
  const ownTabs = (authority: Authority) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis
      const generation = yield* (yield* Kernel).generation

      return [...tabs.values()]
        .filter(tab => tab.generation === generation.id && !lapsed(tab, now) && samePrincipal(tab.authority, authority))
        .toSorted((left, right) => left.openedAt - right.openedAt)
    })

  const pairings = () =>
    Effect.gen(function* () {
      const caller = yield* currentSession(webmcpPairings.id)
      const own = yield* ownTabs(caller.authority)

      return {
        pairings: own.map((tab): PagePairing => ({
          id: tab.id,
          origin: tab.origin,
          participant: tab.authority.participant.id,
          openedAt: tab.openedAt,
          auto: tab.auto,
        })),
      }
    })

  /** The named tab, or the caller's only one when none is named; none or several is refused with the list command. */
  const resolve = (options: { readonly pairing: string | undefined; readonly authority: Authority }) =>
    Effect.gen(function* () {
      if (options.pairing !== undefined) return yield* lookup(options.pairing)
      const own = yield* ownTabs(options.authority)
      const only = own[0]
      if (only !== undefined && own.length === 1) return only
      return yield* new PageUnavailable({
        message:
          own.length === 0
            ? 'No browser tab is paired for you. Open the web UI on this machine (the owner’s loopback tab pairs itself) or click Pair WebMCP.'
            : `${own.length} tabs are paired for you (${own.map(tab => `${tab.id} ${tab.origin}`).join(', ')}): name one with pairing.`,
        hint: 'Run `notre webmcp pairings` to list your paired tabs, then pass --pairing <id>.',
      })
    })

  const tools = (input: typeof pageToolsOp.input.Type) =>
    Effect.gen(function* () {
      const caller = yield* currentSession(pageToolsOp.id)
      const tab = yield* resolve({ pairing: input.pairing, authority: caller.authority })
      yield* checked({ tab, caller: caller.session, channel: pageToolsOp.id })
      const config = yield* configOf(tab)
      const answer = yield* send({ tab, caller: caller.session, operation: pageToolsOp.id, dispatch: { _tag: 'List' } })
      yield* checked({ tab, caller: caller.session, channel: pageToolsOp.id })
      if (answer._tag !== 'Listed') return yield* unavailable('The paired tab did not provide a tool list.')
      const declared = yield* approvals
      const tools = yield* Effect.filter(answer.tools, tool => {
        if (tool.name.startsWith('page.'))
          return Effect.succeed((pageReadTools.has(tool.name) ? config.reads : config.pageActions) && !/^page\.(?:approval|reviews?)\./u.test(tool.name))
        if (!config.operations || (control({ operation: tool.name, approvals: declared }) && tool.name !== 'tools.call')) return Effect.succeed(false)
        return checked({ tab, caller: caller.session, channel: pageToolsOp.id, operation: tool.name }).pipe(
          Effect.match({ onSuccess: () => true, onFailure: () => false }),
        )
      })
      yield* checked({ tab, caller: caller.session, channel: pageToolsOp.id })

      return { page: { id: tab.id, title: 'Paired notrecode tab', url: tab.origin }, tools }
    })

  const call = (input: typeof pageCallOp.input.Type) =>
    Effect.gen(function* () {
      const caller = yield* currentSession(pageCallOp.id)
      const tab = yield* resolve({ pairing: input.pairing, authority: caller.authority })
      yield* checked({ tab, caller: caller.session, channel: pageCallOp.id })
      const policy = yield* configOf(tab)
      const declared = yield* approvals
      const target = yield* targetOf({ tool: input.tool, input: input.input ?? {} })
      const page = { id: tab.id, title: 'Paired notrecode tab', url: tab.origin }
      if (input.tool === target.operation && input.tool.startsWith('page.') && !['page.tools', 'page.call'].includes(input.tool)) {
        if (pageReadTools.has(input.tool) && !policy.reads)
          return yield* unavailable('Page reads are off for this tab: set webmcp.reads (plugins.builtin.webmcp.config.reads) and pair again.')
        if (!pageReadTools.has(input.tool) && !policy.pageActions) return yield* unavailable('Page actions are disabled for this tab.')
        if (/^page\.(?:approval|reviews?)\./u.test(input.tool))
          return yield* unavailable('A person must decide the exact pending approval or review using its in-page controls.')
        const answer = yield* send({
          tab,
          caller: caller.session,
          operation: pageCallOp.id,
          dispatch: { _tag: 'Call', tool: input.tool, input: target.input },
          within: answerWithin(input.tool),
        })
        yield* checked({ tab, caller: caller.session, channel: pageCallOp.id })
        if (answer._tag === 'Refused') return yield* unavailable(answer.message)
        if (answer._tag !== 'Called') return yield* unavailable('The paired tab did not complete the action.')
        const optional: Writable<Pick<typeof pageCallOp.output.Type, 'structuredContent'>> = {}
        if (answer.structuredContent !== undefined) optional.structuredContent = answer.structuredContent
        return { page, tool: input.tool, text: answer.text, ...optional }
      }
      if (!policy.operations) return yield* unavailable('Kernel operations are disabled for this tab.')
      if (decision({ operation: target.operation, approvals: declared }))
        return yield* unavailable('A person must decide the exact pending action using its in-page controls.')
      if (control({ operation: target.operation, approvals: declared }))
        return yield* unavailable('This bridge cannot call its own control plane or other page actions indirectly.')
      if (input.tool !== target.operation) yield* checked({ tab, caller: caller.session, channel: pageCallOp.id, operation: input.tool })
      yield* checked({ tab, caller: caller.session, channel: pageCallOp.id, operation: target.operation })
      const answer = yield* send({ tab, caller: caller.session, operation: pageCallOp.id, dispatch: { _tag: 'Check' } })
      if (answer._tag !== 'Checked') return yield* unavailable('The paired tab is no longer ready to run tools.')
      const kernel = yield* Kernel
      const catalog = yield* kernel
        .invoke(toolsList, { operations: [target.operation] })
        .pipe(Effect.mapError(() => unavailable('The current tool catalog is not available.')))
      if (!catalog.tools.some(tool => tool.operation === target.operation)) return yield* unavailable('The requested operation is not exposed as a tool.')
      const authority = yield* checked({ tab, caller: caller.session, channel: pageCallOp.id, operation: target.operation })
      const grant = new Set<string>()
      for (const operation of authority.grant ?? [target.operation]) {
        if (!control({ operation, approvals: declared })) grant.add(operation)
      }
      const correlationId = `webmcp:${target.operation}:${WallClock.randomId()}`
      const raw = yield* kernel.invokeEncoded(target.operation, target.input).pipe(
        Effect.provideService(CallerSession, undefined),
        Effect.provideService(CallerGrant, grant),
        Effect.provideService(CallerOwner, false),
        Effect.provideService(CurrentInvocation, {
          participant: { kind: 'agent', id: `webmcp:${authority.participant.id}`, onBehalfOf: authority.participant },
          scope: authority.scope,
          correlationId,
        }),
        Effect.mapError(error =>
          unavailable(
            error._tag === 'InvalidInput' ? 'The operation refused its input. Recheck its schema.' : `The operation refused the request (${error._tag}).`,
          ),
        ),
      )
      const value = yield* Schema.decodeUnknownEffect(Schema.Json)(raw).pipe(Effect.mapError(() => unavailable('The operation did not return bounded JSON.')))
      const text = JSON.stringify(value)
      if (text.length > 65_536) return yield* unavailable('The operation output exceeds the WebMCP response limit.')

      return { page, tool: input.tool, text, structuredContent: value }
    })
  return { tab, offers, pairings, tools, call }
}
