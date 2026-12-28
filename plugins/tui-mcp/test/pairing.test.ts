import { assert, describe, it } from '@effect/vitest'
import { OperationDenied } from '@notrecode/kernel/errors'
import { CallerSession, type CallerSessionShape, CurrentInvocation, type Invocation, type Participant } from '@notrecode/kernel/invocation'
import { makeKernel as makeBareKernel } from '@notrecode/kernel/kernel'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Effect, Fiber, Option, Schema, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import { tuiCallOp, tuiOffersOp, tuiPairOp, tuiToolsOp } from '../src/contracts.ts'
import { Policies } from '../src/policy.ts'
import { makeTuiMcpPlugin } from '../src/plugin.ts'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

/**
 * The terminal channel's authority: what it never carries, and the lease a person's own terminal opens. Refusals come
 * first — a decision, an agent, a narrowed credential, another connection — because the lease is only worth anything if
 * nothing else can hold it.
 */

const owner: Participant = { id: 'owner', kind: 'human' }
const person = (id = owner.id, onBehalfOf?: Participant): Invocation => ({
  participant: onBehalfOf === undefined ? { id, kind: 'human' } : { id, kind: 'human', onBehalfOf },
  scope: {},
  correlationId: `corr-${id}`,
})
const agent = (id = 'agent:default'): Invocation => ({ participant: { id, kind: 'agent' }, scope: {}, correlationId: `corr-${id}` })

/** A plugin that declares a decision the way the kernel's own `runs.approve` does: `approval: true`. */
const decisionFixture = definePlugin({
  id: 'tui-decision-fixture',
  version: '1.0.0',
  operations: [defineOperation({ id: 'runs.approve', kind: 'mutation', approval: true, input: Schema.Struct({}), output: Schema.Struct({}) })],
  setup: Effect.succeed([]),
})

/** A kernel with only this plugin, plus a declared decision for the refusals that read the kernel's list. */
const makeKernelWithDecisions = (options: Parameters<typeof makeTuiMcpPlugin>[0] = {}) => makeBareKernel([makeTuiMcpPlugin(options), decisionFixture])

/** A kernel with only this plugin: pairing needs nothing else. */
const makeKernel = (options: Parameters<typeof makeTuiMcpPlugin>[0] = {}) => makeBareKernel([makeTuiMcpPlugin(options)])

type Authority = { readonly owner: boolean; readonly participant: Participant; readonly scope: Record<string, string>; readonly grant: ReadonlySet<string> }

/** One authenticated transport connection: its identity is all a lease compares, never its authority. */
const connection = (grant: ReadonlySet<string>) => {
  const source = {}
  const id = {}
  const authority: Authority = { owner: true, participant: owner, scope: {}, grant }
  const session: CallerSessionShape = {
    source,
    connection: id,
    check: operation =>
      Effect.suspend(() =>
        authority.grant.has(operation)
          ? Effect.succeed({ owner: authority.owner, participant: authority.participant, scope: {}, grant: authority.grant })
          : Effect.fail(new OperationDenied({ operationId: operation, by: 'transport', reason: 'outside the current credential ceiling' })),
      ),
  }
  return session
}
const exact = (): ReadonlySet<string> => new Set([tuiPairOp.id, tuiOffersOp.id])

const pair = (
  kernel: Effect.Success<ReturnType<typeof makeKernel>>,
  input: typeof tuiPairOp.input.Type,
  invocation: Invocation,
  session?: CallerSessionShape,
) => {
  const call = kernel.invoke(tuiPairOp, input).pipe(Effect.provideService(CurrentInvocation, invocation))
  return session === undefined ? call : call.pipe(Effect.provideService(CallerSession, session))
}

/** The first request ticket the terminal's `tui.offers` follow pushes. */
const firstOffer = (kernel: Effect.Success<ReturnType<typeof makeKernel>>, pairing: string, session: CallerSessionShape) =>
  kernel
    .stream(tuiOffersOp, { pairing })
    .pipe(
      Stream.provideService(CurrentInvocation, person()),
      Stream.provideService(CallerSession, session),
      Stream.runHead,
      Effect.flatMap(Option.match({ onNone: () => Effect.die('the follow ended before an offer'), onSome: Effect.succeed })),
    )

describe('what the terminal channel never carries', () => {
  const declared = new Set(['runs.approve', 'reviews.accept', 'agent.plan.approve', 'hooks.decide', 'compositions.approve'])

  it('refuses a decision whether the kernel declares it or its name decides', () => {
    for (const action of ['runs.approve', 'reviews.accept', 'agent.plan.approve', 'hooks.decide', 'compositions.approve'])
      assert.isTrue(Policies.decision({ action, approvals: declared }), `${action} decides a parked gate`)
    for (const action of ['runs.reject', 'reviews.reject', 'reviews.requestChanges', 'questions.answer'])
      assert.isTrue(Policies.decision({ action, approvals: new Set() }), `${action} is a consent decision`)
    assert.isTrue(Policies.consentDecisions.has('questions.answer'))
    assert.isTrue(Policies.consentDecisions.has('questions.mark'))
    assert.isTrue(Policies.consentDecisions.has('questions.sendReview'))
    assert.isTrue(Policies.consentDecisions.has('questions.markMockup'))
    assert.isTrue(Policies.consentDecisions.has('questions.sendMockup'))
    // A terminal that declares a decision as one of its own actions smuggles nothing: the name decides.
    for (const action of ['tui.approve', 'tui.send', 'tui.reject', 'tui.deny', 'tui.answer', 'tui.submit', 'page.approval.approve'])
      assert.isTrue(Policies.decision({ action, approvals: new Set() }), `${action} must be refused by shape too`)
  })

  it('refuses its own control plane and lets every terminal action through', () => {
    for (const action of ['tui.pair', 'tui.offers', 'tui.tools', 'tui.call'])
      assert.isTrue(Policies.internal(action), `${action} is the channel's own control plane`)
    for (const action of ['tui.screen.open', 'tui.thread.select', 'tui.frame.read', 'tui.composer.type', 'tui.palette.run'])
      assert.isFalse(Policies.control({ action, approvals: new Set() }), `${action} is an action an agent may take`)
    assert.isTrue(Policies.control({ action: 'tui.tools', approvals: new Set() }), 'an indirect call never reaches the channel itself')
    assert.isTrue(Policies.control({ action: 'runs.approve', approvals: declared }), 'nor a decision')
  })
})

describe('tui.pair', () => {
  it.effect('refuses an agent: an agent asks to drive a terminal, it never becomes one', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel()
      const refused = yield* Effect.flip(pair(kernel, { _tag: 'Open' }, agent()))
      assert.include(refused.message, 'Only a person’s own terminal pairs')
      // The same for a person-shaped invocation that runs an agent's turn.
      const delegated = yield* Effect.flip(pair(kernel, { _tag: 'Open' }, person('agent:default', owner)))
      assert.include(delegated.message, 'Only a person’s own terminal pairs')
    }).pipe(Effect.scoped),
  )

  it.effect('refuses a connection that no longer grants the channel, and one that is not the authenticated principal', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel()
      const narrowed = yield* Effect.flip(pair(kernel, { _tag: 'Open' }, person(), connection(new Set(['page.call']))))
      assert.include(narrowed.message, 'no longer grants the terminal channel')
      const other = yield* Effect.flip(pair(kernel, { _tag: 'Open' }, person('someone-else'), connection(exact())))
      assert.include(other.message, 'not the principal authenticated on this session')
    }).pipe(Effect.scoped),
  )

  it.effect('pairs a person’s own terminal with a random id, and only that connection can revoke it', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel()
      const mine = connection(exact())
      const opened = yield* pair(kernel, { _tag: 'Open' }, person(), mine)
      if (opened._tag !== 'Opened') return yield* Effect.die('fixture failed to pair')
      assert.match(opened.pairing, /^[a-f0-9-]{36}$/u, 'a random id, never a title, a pid, a tty or a port')
      assert.strictEqual(opened.participant, owner.id)

      const theirs = yield* Effect.flip(pair(kernel, { _tag: 'Close', pairing: opened.pairing }, person(), connection(exact())))
      assert.include(theirs.message, 'different terminal connection')
      const unknown = yield* Effect.flip(pair(kernel, { _tag: 'Close', pairing: WallClock.randomId() }, person(), mine))
      assert.include(unknown.message, 'missing, revoked, expired')

      yield* pair(kernel, { _tag: 'Close', pairing: opened.pairing }, person(), mine)
      const revoked = yield* Effect.flip(pair(kernel, { _tag: 'Close', pairing: opened.pairing }, person(), mine))
      assert.include(revoked.message, 'missing, revoked, expired')
    }).pipe(Effect.scoped),
  )

  it.effect('ends after five minutes and on a new plugin generation', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel()
      const mine = connection(exact())
      const first = yield* pair(kernel, { _tag: 'Open' }, person(), mine)
      if (first._tag !== 'Opened') return yield* Effect.die('fixture failed to pair')
      yield* TestClock.adjust('5 minutes')
      const expired = yield* Effect.flip(pair(kernel, { _tag: 'Close', pairing: first.pairing }, person(), mine))
      assert.include(expired.message, 'expired')

      const second = yield* pair(kernel, { _tag: 'Open' }, person(), mine)
      if (second._tag !== 'Opened') return yield* Effect.die('fixture failed to pair again')
      assert.notStrictEqual(second.pairing, first.pairing, 'every pairing is its own random id')
      yield* kernel.refresh()
      const reloaded = yield* Effect.flip(pair(kernel, { _tag: 'Close', pairing: second.pairing }, person(), mine))
      assert.include(reloaded.message, 'earlier plugin generation')
    }).pipe(Effect.scoped),
  )

  it.effect('keeps a bounded number of terminals, and reopening on one connection replaces its own lease', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel()
      const mine = connection(exact())
      const first = yield* pair(kernel, { _tag: 'Open' }, person(), mine)
      const second = yield* pair(kernel, { _tag: 'Open' }, person(), mine)
      if (first._tag !== 'Opened' || second._tag !== 'Opened') return yield* Effect.die('fixture failed to pair')
      const old = yield* Effect.flip(pair(kernel, { _tag: 'Close', pairing: first.pairing }, person(), mine))
      assert.include(old.message, 'missing, revoked, expired', 'a second open on one connection drops the first lease')
    }).pipe(Effect.scoped),
  )

  it.effect('names a lease by the eight characters its status line shows', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel()
      const mine = connection(exact())
      const opened = yield* pair(kernel, { _tag: 'Open' }, person(), mine)
      if (opened._tag !== 'Opened') return yield* Effect.die('fixture failed to pair')
      yield* pair(kernel, { _tag: 'Close', pairing: opened.pairing.slice(0, 8) }, person(), mine)
      const gone = yield* Effect.flip(pair(kernel, { _tag: 'Close', pairing: opened.pairing.slice(0, 8) }, person(), mine))
      assert.include(gone.message, 'missing, revoked, expired')
      // An eight-character prefix is what the chip shows; one that names no live lease is refused like a revoked id.
      const nothing = yield* Effect.flip(pair(kernel, { _tag: 'Close', pairing: '00000000' }, person(), mine))
      assert.include(nothing.message, 'missing, revoked, expired')
    }).pipe(Effect.scoped),
  )

  it.effect('refuses when pairing is off for this installation', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel({ pairing: false })
      const refused = yield* Effect.flip(pair(kernel, { _tag: 'Open' }, person()))
      assert.include(refused.message, 'off for this installation')
      assert.include(refused.hint, 'tui-mcp.pairing')
    }).pipe(Effect.scoped),
  )
})

describe('tui.tools and tui.call', () => {
  it.effect('lists the actions the terminal declares, minus every one that decides', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithDecisions()
      // One principal, one grant: the caller and the terminal are the same person, reached from two sessions.
      const grant = new Set([...exact(), tuiCallOp.id, tuiToolsOp.id])
      const terminal = connection(grant)
      const caller = connection(grant)
      const opened = yield* pair(kernel, { _tag: 'Open' }, person(), terminal)
      if (opened._tag !== 'Opened') return yield* Effect.die('fixture failed to pair')
      const listing = yield* kernel
        .invoke(tuiToolsOp, { pairing: opened.pairing.slice(0, 8) })
        .pipe(Effect.provideService(CurrentInvocation, person()), Effect.provideService(CallerSession, caller), Effect.forkScoped)
      const offered = yield* firstOffer(kernel, opened.pairing, terminal)
      const claimed = yield* pair(kernel, { _tag: 'Claim', pairing: opened.pairing, ticket: offered.ticket }, person(), terminal)
      assert.strictEqual(claimed._tag, 'Claimed')
      yield* pair(
        kernel,
        {
          _tag: 'Finish',
          pairing: opened.pairing,
          ticket: offered.ticket,
          answer: {
            _tag: 'Listed',
            tools: [
              { name: 'tui.frame.read', title: 'Read the frame', description: 'What the person sees.', readOnly: true, consequential: false },
              { name: 'tui.screen.open', title: 'Open a screen', description: 'Opens one.', readOnly: false, consequential: true },
              { name: 'tui.approve', title: 'Approve', description: 'Decides a gate.', readOnly: false, consequential: true },
              { name: 'runs.approve', title: 'Approve a run', description: 'Decides a gate.', readOnly: false, consequential: true },
            ],
          },
        },
        person(),
        terminal,
      )
      const answered = yield* Fiber.join(listing)
      assert.strictEqual(answered.terminal.pairing, opened.pairing, 'the prefix answers with the full id')
      assert.deepStrictEqual(
        answered.tools.map(tool => tool.name),
        ['tui.frame.read', 'tui.screen.open'],
        'a terminal that lists a decision smuggles nothing: the kernel flag and the name both filter',
      )
    }).pipe(Effect.scoped),
  )

  it.effect('runs one action and answers with what the terminal showed', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithDecisions()
      // One principal, one grant: the caller and the terminal are the same person, reached from two sessions.
      const grant = new Set([...exact(), tuiCallOp.id, tuiToolsOp.id])
      const terminal = connection(grant)
      const caller = connection(grant)
      const opened = yield* pair(kernel, { _tag: 'Open' }, person(), terminal)
      if (opened._tag !== 'Opened') return yield* Effect.die('fixture failed to pair')
      const calling = yield* kernel
        .invoke(tuiCallOp, { pairing: opened.pairing.slice(0, 8), action: 'tui.frame.read', input: {} })
        .pipe(Effect.provideService(CurrentInvocation, person()), Effect.provideService(CallerSession, caller), Effect.forkScoped)
      const offered = yield* firstOffer(kernel, opened.pairing, terminal)
      yield* pair(kernel, { _tag: 'Claim', pairing: opened.pairing, ticket: offered.ticket }, person(), terminal)
      yield* pair(
        kernel,
        { _tag: 'Finish', pairing: opened.pairing, ticket: offered.ticket, answer: { _tag: 'Called', text: ' local  ● idle ' } },
        person(),
        terminal,
      )
      const answered = yield* Fiber.join(calling)
      assert.strictEqual(answered.action, 'tui.frame.read')
      assert.include(answered.text, 'idle')
      assert.strictEqual(answered.terminal.pairing, opened.pairing)
    }).pipe(Effect.scoped),
  )

  it.effect('refuses a decision, its own control plane, and a caller whose principal differs', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithDecisions()
      const grant = new Set([...exact(), tuiCallOp.id])
      const terminal = connection(grant)
      const caller = connection(grant)
      const opened = yield* pair(kernel, { _tag: 'Open' }, person(), terminal)
      if (opened._tag !== 'Opened') return yield* Effect.die('fixture failed to pair')
      const refused = (action: string, session: CallerSessionShape = caller, who = person()) =>
        Effect.flip(
          kernel
            .invoke(tuiCallOp, { pairing: opened.pairing, action, input: {} })
            .pipe(Effect.provideService(CurrentInvocation, who), Effect.provideService(CallerSession, session)),
        )
      assert.include((yield* refused('runs.approve')).message, 'A person must decide')
      assert.include((yield* refused('tui.approve')).message, 'A person must decide')
      assert.include((yield* refused('tui.send')).message, 'A person must decide')
      assert.include((yield* refused('tui.pair')).message, 'control plane')
      // Another principal, and a credential that no longer grants the channel, are both refused before any terminal is asked.
      const stranger = connection(grant)
      assert.include((yield* refused('tui.frame.read', stranger, person('someone-else'))).message, 'not the principal authenticated')
      assert.include((yield* refused('tui.frame.read', connection(new Set(['page.call'])))).message, 'no longer grants the terminal channel')
      assert.include((yield* refuseAgainst(kernel, person(), connection(new Set([tuiCallOp.id])), WallClock.randomId())).message, 'missing, revoked, expired')
    }).pipe(Effect.scoped),
  )
})

/** A call against a lease that does not exist: the caller is never even offered a terminal. */
const refuseAgainst = (kernel: Effect.Success<ReturnType<typeof makeKernel>>, who: Invocation, session: CallerSessionShape, pairing: string) =>
  Effect.flip(
    kernel
      .invoke(tuiCallOp, { pairing, action: 'tui.frame.read', input: {} })
      .pipe(Effect.provideService(CurrentInvocation, who), Effect.provideService(CallerSession, session)),
  )
