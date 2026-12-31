import { assert, describe, it } from '@effect/vitest'
import {
  decideMove,
  type MoveActor,
  type MoveConfirmation,
  type MoveControlId,
  type MoveRecord,
  MoveStatus,
  moveControls,
  type RegisteredOperation,
  planMoveExposures,
} from '@notrecode/fleet/move-exposures'

const owner: MoveActor = { _tag: 'Owner' }
const entitledAdmin: MoveActor = { _tag: 'HomeAdmin', dataPlacement: true }
const observerAdmin: MoveActor = { _tag: 'HomeAdmin', dataPlacement: false }
const ownerDevice: MoveActor = { _tag: 'Device', owner: true }
const guestDevice: MoveActor = { _tag: 'Device', owner: false }
const askedAgent: MoveActor = { _tag: 'Agent', userAsked: true }
const idleAgent: MoveActor = { _tag: 'Agent', userAsked: false }
const participant: MoveActor = { _tag: 'Participant', threadId: 'th-2' }

const ask = (control: MoveControlId, actor: MoveActor, confirm: MoveConfirmation, requestId = 'req-1') => decideMove({ control, actor, confirm, requestId })

/**
 * The drain controls (H11) reach every channel from one declaration: `fleet.drainPlan`, the extended `fleet.drain
 * {workerId,to?,confirm?,requestId?}`, `fleet.drainStatus`, `fleet.drainCancel`, `fleet.drainRetry`, `fleet.uncordon`
 * and `fleet.setBusy`. The operations belong to the cordon, placement and recovery orders; this file is the channel
 * policy that decides when they may be exposed and who may move work.
 */
describe('the drain controls on every channel', () => {
  /**
   * The trap this pins: `fleet.drain` on the pinned base is a maintenance seam `{workerId, timeoutMs}` that restarts a
   * machine. Exposing it before its input carries `to`, `confirm` and `requestId` would turn a maintenance API into a
   * callable owner mutation with no confirmation.
   */
  it('exposes nothing while the operations are missing, and names what each one needs', () => {
    const readiness = planMoveExposures([
      { id: 'fleet.drain', input: ['workerId', 'timeoutMs'] },
      { id: 'fleet.workers', input: [] },
      { id: 'fleet.exec', input: ['workerId', 'binary', 'args'] },
    ])
    assert.deepStrictEqual(readiness.wireable, [], 'no move control is exposed over an operation that cannot confirm a move')
    assert.deepStrictEqual(
      readiness.pending.map(control => control.id),
      ['fleet.drainPlan', 'fleet.drain', 'fleet.drainStatus', 'fleet.drainCancel', 'fleet.drainRetry', 'fleet.uncordon', 'fleet.setBusy'],
    )
    const drain = readiness.pending.find(control => control.id === 'fleet.drain')
    assert.deepStrictEqual(drain?.missing, ['to', 'confirm', 'requestId'], 'the seam names the three fields a migration needs')
    assert.include(drain?.hint ?? '', 'fleet.drain', 'a blocked control names itself, not a schema error')
  })

  it('wires all seven as owner-only tools once the operations carry their fields, with --to only on a move', () => {
    const registry: ReadonlyArray<RegisteredOperation> = moveControls.map(control => ({
      id: control.id,
      input: ['workerId', 'to', 'confirm', 'requestId'],
    }))
    const readiness = planMoveExposures(registry)
    assert.deepStrictEqual(readiness.pending, [])
    assert.deepStrictEqual(
      readiness.wireable.map(entry => (entry._tag === 'Tool' ? entry.operation : entry._tag)),
      ['fleet.drainPlan', 'fleet.drain', 'fleet.drainStatus', 'fleet.drainCancel', 'fleet.drainRetry', 'fleet.uncordon', 'fleet.setBusy'],
    )
    const tools = readiness.wireable.flatMap(entry => (entry._tag === 'Tool' ? [entry] : []))
    assert.lengthOf(tools, 7)
    for (const tool of tools) {
      assert.include(tool.title ?? '', 'owner', `${tool.operation} says in its title who it is for`)
    }
    const drain = tools.find(tool => tool.operation === 'fleet.drain')
    assert.isTrue(drain?.destructive === true, 'a move changes where work runs: a client warns')
    assert.deepStrictEqual(
      drain?.cli?.flags,
      { to: 'to', confirm: 'confirm', requestId: 'request-id', json: 'json' },
      'the migrate command advertises --to and the confirmation it needs',
    )
    const status = tools.find(tool => tool.operation === 'fleet.drainStatus')
    assert.deepStrictEqual(status?.cli?.flags, { json: 'json' }, 'status takes no target')
  })

  it('never exposes a raw worker or maintenance call beside the controls', () => {
    const readiness = planMoveExposures(moveControls.map(control => ({ id: control.id, input: ['workerId', 'to', 'confirm', 'requestId'] })))
    const exposed = readiness.wireable.filter(entry => entry._tag === 'Tool').map(entry => (entry._tag === 'Tool' ? entry.operation : ''))
    for (const raw of ['fleet.exec', 'fleet.acquire', 'fleet.awaitWorker', 'fleet.workers', 'fleet.enroll']) {
      assert.notInclude(exposed, raw, `${raw} stays off every channel the controls ride`)
    }
  })
})

describe('who may move work', () => {
  it('refuses an unconfirmed drain and names the next step', () => {
    const decision = ask('fleet.drain', owner, 'none')
    assert.equal(decision._tag, 'Refused')
    assert.equal(decision._tag === 'Refused' ? decision.code : 'unexpected', 'needs-confirm')
    assert.include(decision._tag === 'Refused' ? decision.hint : '', '--confirm', 'the hint is the command, not a schema error')
  })

  it('lets a preview and a busy flag through without a confirmation', () => {
    for (const control of ['fleet.drainPlan', 'fleet.drainStatus', 'fleet.setBusy'] as const) {
      assert.equal(ask(control, owner, 'none')._tag, 'Accepted', `${control} changes no placement`)
    }
  })

  it('refuses a thread participant, an unentitled admin, a guest device and an agent nobody asked', () => {
    const refused = (actor: MoveActor) => {
      const decision = ask('fleet.drain', actor, 'human')
      assert.equal(decision._tag, 'Refused')
      return decision._tag === 'Refused' ? decision : { code: 'unexpected', hint: '', message: '' }
    }
    assert.equal(refused(participant).code, 'not-your-work', 'a participant steers a thread, not a placement')
    assert.equal(refused(observerAdmin).code, 'needs-data-placement', 'an admin role without data placement cannot move work')
    assert.equal(refused(guestDevice).code, 'not-your-work')
    assert.equal(refused(idleAgent).code, 'needs-user-request')
    assert.include(refused(idleAgent).hint, 'person', 'the agent tells its operator to ask the person first')
  })

  it('accepts the owner, the entitled admin, the owner device and an explicitly asked agent', () => {
    for (const actor of [owner, entitledAdmin, ownerDevice, askedAgent]) {
      assert.equal(ask('fleet.drain', actor, 'human')._tag, 'Accepted')
    }
  })

  it('takes a standing policy only from the owner or an agent the user asked', () => {
    assert.equal(ask('fleet.drain', owner, 'policy')._tag, 'Accepted', 'the owner may hold a policy')
    assert.equal(ask('fleet.drain', askedAgent, 'policy')._tag, 'Accepted', 'an agent may follow the policy the user stated')
    assert.equal(ask('fleet.drain', entitledAdmin, 'policy')._tag, 'Refused', 'an admin role is not the owner policy')
  })

  it('returns the same durable id on a retry with the same request id, and a different one otherwise', () => {
    const first = ask('fleet.drain', owner, 'human', 'req-42')
    const retried = ask('fleet.drain', owner, 'human', 'req-42')
    const other = ask('fleet.drain', owner, 'human', 'req-43')
    assert.equal(first._tag, 'Accepted')
    assert.deepStrictEqual(first, retried, 'a retry is the same move, not a second one')
    assert.include(first._tag === 'Accepted' ? first.drainId : '', 'req-42', 'the id carries the idempotency key the caller chose')
    assert.notEqual(first._tag === 'Accepted' ? first.drainId : '', other._tag === 'Accepted' ? other.drainId : '')
  })

  it('refuses an unconfirmed retry even when it names a drain', () => {
    const decision = decideMove({ control: 'fleet.drainRetry', actor: owner, confirm: 'none', requestId: 'req-7', drainId: 'drain:req-7' })
    assert.equal(decision._tag, 'Refused')
    assert.include(decision._tag === 'Refused' ? decision.hint : '', 'drain', 'the hint names the blocked move it would resume')
  })
})

const record: MoveRecord = {
  drainId: 'drain:req-42',
  phase: 'staged',
  reason: 'the owner is leaving this machine',
  next: 'resume on the target machine, then uncordon it',
  sourceWorkerId: 'worker-a',
  targetWorkerId: 'worker-b',
  spoolPath: '/home/owner/.notrecode/spool/drain-req-42.tar.zst',
  token: 'secret:COORDINATOR_TOKEN',
  threads: [
    { threadId: 'th-1', stage: 'parked' },
    { threadId: 'th-2', stage: 'staged' },
  ],
}

describe('what a status answer carries', () => {
  it('is one sanitized payload, so the CLI and the MCP tool say the same thing to the same principal', () => {
    const payload = MoveStatus.payload(record)
    const lines = MoveStatus.lines(payload)
    const joined = lines.join('\n')
    assert.include(joined, payload.drainId)
    assert.include(joined, payload.phase)
    assert.include(joined, payload.next)
    assert.deepStrictEqual(Object.keys(payload).sort(), ['drainId', 'next', 'phase', 'reason', 'threads'], 'a status answer is these five fields')
    for (const secret of ['/home/owner/.notrecode/spool', 'secret:COORDINATOR_TOKEN', 'worker-a', 'worker-b']) {
      assert.notInclude(JSON.stringify(payload), secret, `${secret} is machine internals`)
      assert.notInclude(joined, secret)
    }
  })

  it('gives a participant their own thread stage and nothing of the other work', () => {
    const event = MoveStatus.forParticipant(record, participant.threadId)
    assert.deepStrictEqual(event, { phase: 'staged', stage: 'staged', next: record.next })
    assert.isNull(MoveStatus.forParticipant(record, 'th-3'), 'a thread outside the move learns nothing')
    assert.notInclude(JSON.stringify(event), 'th-1', 'another thread of the same owner stays out of it')
  })
})
