import type { Exposure } from '@notrecode/runtime-contracts/exposure'

/**
 * The drain controls on every channel: preview a move (`fleet.drainPlan`), move or finish (`fleet.drain`), follow it
 * (`fleet.drainStatus`), call it off (`fleet.drainCancel`), resume a blocked item (`fleet.drainRetry`), let new work in
 * (`fleet.uncordon`) and say the owner is busy (`fleet.setBusy`). The operations belong to the cordon, placement,
 * workspace and recovery orders; this module is the channel half the plan keeps separate from the state machine: what may
 * be exposed, who may ask, and what a status answer is allowed to carry.
 *
 * Nothing here exposes a worker or maintenance call. `fleet.drain` on the pinned base is a seam `{workerId, timeoutMs}`
 * that restarts a machine, so an exposure is only ready once its input carries the fields a move needs; until then
 * `planMoveExposures` names the gap instead of exposing it.
 */
export type MoveControlId =
  | 'fleet.drainPlan'
  | 'fleet.drain'
  | 'fleet.drainStatus'
  | 'fleet.drainCancel'
  | 'fleet.drainRetry'
  | 'fleet.uncordon'
  | 'fleet.setBusy'

/** The input fields a control needs before it may reach a channel. A preview needs none of them. */
type MoveField = 'to' | 'confirm' | 'requestId'

export interface MoveControl {
  readonly id: MoveControlId
  /** Owner-scoped wording, the same on the CLI, the MCP tool and the palette row: only the home owner moves work. */
  readonly title: string
  /** Fields the operation must carry: a move that cannot name its confirmation is not exposed. */
  readonly requires: ReadonlyArray<MoveField>
  /** Changes where work runs, so a client shows it with a warning. */
  readonly destructive: boolean
  /** Needs a confirmation from a person (or an explicit user-authorized policy) before it runs. */
  readonly needsConfirm: boolean
  readonly cli: {
    readonly path: readonly [string, ...Array<string>]
    readonly positional: ReadonlyArray<string>
    readonly flags: Readonly<Record<string, string>>
  }
}

const confirmFlags = { confirm: 'confirm', requestId: 'request-id', json: 'json' } as const

export const moveControls: ReadonlyArray<MoveControl> = [
  {
    id: 'fleet.drainPlan',
    title: 'Preview moving the owner work off a worker (owner only)',
    requires: [],
    destructive: false,
    needsConfirm: false,
    cli: { path: ['fleet', 'drain'], positional: ['worker'], flags: { json: 'json' } },
  },
  {
    id: 'fleet.drain',
    title: 'Move the owner work to another worker, or finish what a worker holds (owner only)',
    requires: ['to', 'confirm', 'requestId'],
    destructive: true,
    needsConfirm: true,
    cli: { path: ['fleet', 'drain'], positional: ['worker'], flags: { to: 'to', ...confirmFlags } },
  },
  {
    id: 'fleet.drainStatus',
    title: 'One drain of the owner work: its phase, why it stopped and the next step (owner only)',
    requires: [],
    destructive: false,
    needsConfirm: false,
    cli: { path: ['fleet', 'drain', 'status'], positional: [], flags: { json: 'json' } },
  },
  {
    id: 'fleet.drainCancel',
    title: 'Call off a drain before it commits (owner only)',
    requires: ['confirm', 'requestId'],
    destructive: true,
    needsConfirm: true,
    cli: { path: ['fleet', 'drain', 'cancel'], positional: ['worker'], flags: confirmFlags },
  },
  {
    id: 'fleet.drainRetry',
    title: 'Retry one blocked item of a drain, never a committed placement (owner only)',
    requires: ['confirm', 'requestId'],
    destructive: true,
    needsConfirm: true,
    cli: { path: ['fleet', 'drain', 'retry'], positional: ['drain'], flags: confirmFlags },
  },
  {
    id: 'fleet.uncordon',
    title: 'Let new work start on a worker again (owner only)',
    requires: ['confirm', 'requestId'],
    destructive: false,
    needsConfirm: true,
    cli: { path: ['fleet', 'uncordon'], positional: ['worker'], flags: confirmFlags },
  },
  {
    id: 'fleet.setBusy',
    title: 'Tell the fleet that the owner is busy on this machine (owner only)',
    requires: ['confirm'],
    destructive: false,
    needsConfirm: false,
    cli: { path: ['fleet', 'busy'], positional: ['worker'], flags: { busy: 'busy', requestId: 'request-id', json: 'json' } },
  },
]

/** What the registry holds for one operation: its id and the fields of its decoded input. */
export interface RegisteredOperation {
  readonly id: string
  readonly input: ReadonlyArray<string>
}

interface PendingMoveControl {
  readonly id: MoveControlId
  /** Fields and, when the operation itself is absent, the operation: what the next order has to add. */
  readonly missing: ReadonlyArray<string>
  readonly hint: string
}

export interface MoveExposureReadiness {
  /** Tool entries ready to register: the operation exists and carries every field the control needs. */
  readonly wireable: ReadonlyArray<Exposure>
  /** Controls with no honest exposure yet, each naming what it waits for. */
  readonly pending: ReadonlyArray<PendingMoveControl>
}

const exposureOf = (control: MoveControl): Exposure => ({
  _tag: 'Tool',
  operation: control.id,
  destructive: control.destructive,
  title: control.title,
  cli: { path: control.cli.path, positional: control.cli.positional, flags: control.cli.flags },
})

/**
 * The channel registration for the drain controls, derived from the operations the installation actually provides. An
 * incomplete `fleet.drain` (the maintenance seam, `{workerId, timeoutMs}`) is not exposed: it would be an owner mutation
 * with no confirmation. The caller registers `wireable` and, when `pending` is not empty, has the honest answer to
 * "where is the rest".
 */
export const planMoveExposures = (registered: ReadonlyArray<RegisteredOperation>): MoveExposureReadiness => {
  const byId = new Map(registered.map(operation => [operation.id, operation]))
  const wireable: Array<Exposure> = []
  const pending: Array<PendingMoveControl> = []
  for (const control of moveControls) {
    const operation = byId.get(control.id)
    const missing: ReadonlyArray<string> = operation === undefined ? control.requires : control.requires.filter(field => !operation.input.includes(field))
    if (operation !== undefined && missing.length === 0) {
      wireable.push(exposureOf(control))
      continue
    }
    pending.push({
      id: control.id,
      missing,
      hint:
        operation === undefined
          ? `\`${control.id}\` is not provided by this installation yet (${control.cli.path.join(' ')} arrives with the cordon and placement operations).`
          : `\`${control.id}\` needs ${missing.join(', ')} on its input before it may be exposed: a move without a confirmation is a maintenance API.`,
    })
  }
  return { wireable, pending }
}

/** Who asks: the owner, an admin role with data placement, a paired device, an agent, or a thread participant. */
export type MoveActor =
  | { readonly _tag: 'Owner' }
  | { readonly _tag: 'HomeAdmin'; readonly dataPlacement: boolean }
  | { readonly _tag: 'Device'; readonly owner: boolean }
  | { readonly _tag: 'Agent'; readonly userAsked: boolean }
  | { readonly _tag: 'Participant'; readonly threadId: string }

/** `human`: the person confirmed; `policy`: a standing policy the user stated; `none`: nobody confirmed. */
export type MoveConfirmation = 'human' | 'policy' | 'none'

type MoveRefusal = 'needs-confirm' | 'not-your-work' | 'needs-user-request' | 'needs-data-placement' | 'unknown-control'

export interface MoveAsk {
  readonly control: string
  readonly actor: MoveActor
  readonly confirm: MoveConfirmation
  /** The caller's idempotency key: the same key is the same move, on a retry as on the first try. */
  readonly requestId?: string | undefined
  /** The drain a retry resumes, when the caller names one. */
  readonly drainId?: string | undefined
}

export type MoveDecision =
  | { readonly _tag: 'Refused'; readonly code: MoveRefusal; readonly message: string; readonly hint: string }
  | { readonly _tag: 'Accepted'; readonly requestId: string; readonly drainId: string }

const refused = (code: MoveRefusal, message: string, hint: string): MoveDecision => ({ _tag: 'Refused', code, message, hint })

const asksFirst =
  'Ask the person to confirm, then retry with `--confirm` (or set a standing policy in `notre config set fleet.move.confirm policy`); nothing was staged.'

/**
 * Whether one drain control may run for this actor, with the confirmation it carries. The rules are the plan's: only the
 * home owner (or an admin role holding data placement) lists or acts on affected work; a paired device may set the owner's
 * busy flag; an agent needs an explicit user request; a participant steers their thread and never a placement.
 */
export const decideMove = (ask: MoveAsk): MoveDecision => {
  const control = moveControls.find(candidate => candidate.id === ask.control)
  if (control === undefined) {
    return refused('unknown-control', `\`${ask.control}\` is not a drain control`, `Use one of ${moveControls.map(candidate => candidate.id).join(', ')}.`)
  }
  const actor = ask.actor
  if (actor._tag === 'Participant') {
    return refused(
      'not-your-work',
      `thread ${actor.threadId} follows its own move; a participant does not move an installation's work`,
      'Read the thread: its move event shows the phase and the next step. Ask the machine owner to run `notre fleet drain --help`.',
    )
  }
  if (actor._tag === 'HomeAdmin' && !actor.dataPlacement) {
    return refused(
      'needs-data-placement',
      'this role administers the installation without data placement authority',
      'Ask the owner to grant data placement, or to run the drain: moving work decides where the project files live.',
    )
  }
  if (actor._tag === 'Device' && !actor.owner) {
    return refused(
      'not-your-work',
      'a paired device without owner authority does not move the owner work',
      'Ask the owner to run it, or to pair this device as an owner device.',
    )
  }
  if (actor._tag === 'Agent' && !actor.userAsked) {
    return refused(
      'needs-user-request',
      'an agent moves work only when the person asked for this instance',
      'Ask the person to confirm the move; then call it again with the person request recorded.',
    )
  }
  const confirmed = ask.confirm === 'human' || (ask.confirm === 'policy' && (actor._tag === 'Owner' || (actor._tag === 'Agent' && actor.userAsked)))
  const requestId = ask.requestId ?? ''
  if (control.needsConfirm && !confirmed) {
    const target = ask.drainId ?? (requestId === '' ? `\`${control.cli.path.join(' ')}\`` : `\`drain:${requestId}\``)
    return refused('needs-confirm', `${control.id} moves work; it runs only after a confirmation`, `${target}: ${asksFirst}`)
  }
  return { _tag: 'Accepted', requestId, drainId: `drain:${requestId}` }
}

/** One drain as the home holds it: the record carries machine internals a client never sees. */
export interface MoveRecord {
  readonly drainId: string
  readonly phase: string
  readonly reason: string
  readonly next: string
  readonly sourceWorkerId: string
  readonly targetWorkerId: string
  readonly spoolPath: string
  readonly token: string
  readonly threads: ReadonlyArray<{ readonly threadId: string; readonly stage: string }>
}

/** What a status answer carries: the owner's own words and thread ids, never a path, a token or a worker. */
export interface MoveStatusPayload {
  readonly drainId: string
  readonly phase: string
  readonly reason: string
  readonly next: string
  readonly threads: ReadonlyArray<{ readonly threadId: string; readonly stage: string }>
}

/**
 * What a status answer is, in one place: the CLI's lines, the MCP tool's JSON and a participant's redacted event are all
 * built here, so the same principal reads the same facts on every channel. Worker ids, spool paths and secret references
 * stay home-side.
 */
export class MoveStatus {
  /** The sanitized target: the owner's own words and thread ids, nothing about the machines. */
  static payload(record: MoveRecord): MoveStatusPayload {
    return {
      drainId: record.drainId,
      phase: record.phase,
      reason: record.reason,
      next: record.next,
      threads: record.threads.map(thread => ({ threadId: thread.threadId, stage: thread.stage })),
    }
  }

  /** The same payload as text: `notre fleet drain status` and the palette row render this, never a second wording. */
  static lines(payload: MoveStatusPayload): ReadonlyArray<string> {
    return [
      `${payload.drainId}\t${payload.phase}`,
      `${payload.reason}`,
      ...payload.threads.map(thread => `thread ${thread.threadId}\t${thread.stage}`),
      `next: ${payload.next}`,
    ]
  }

  /** A participant's view of a move: their own thread's stage, and nothing when their thread is not part of it. */
  static forParticipant(record: MoveRecord, threadId: string): { readonly phase: string; readonly stage: string; readonly next: string } | null {
    const thread = record.threads.find(candidate => candidate.threadId === threadId)
    return thread === undefined ? null : { phase: record.phase, stage: thread.stage, next: record.next }
  }
}
