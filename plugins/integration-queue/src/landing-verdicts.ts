import { Array, Effect, Option } from 'effect'
import type { makeLandingGuard } from './landing-guard.ts'
import { HostRedRules } from './landing-host-reds.ts'
import type { HostLedger } from './landing-ledger.ts'
import { RowNotes } from './landing-row-notes.ts'

/**
 * Verdict recording (integration-queue-step2 S6a): what one lander output means for each line of its batch, decision for
 * decision as `landq.sh record_verdicts`, `host_failed` and `timed_out`. The last `VERDICT agent-imp-<branch>` line of
 * the output decides: PUSHED is pushed, NO_TIP is already on main, READY is requeued when the push failed (the reason is
 * known) and an infrastructure refusal through the guard when it did not, HOST_FAILED and a missing verdict after a
 * budget kill are host failures (requeued twice, then refused; once after a host short of memory), a missing verdict otherwise is infrastructure, and any
 * other kind is a refusal unless the guard excuses it as main's red. A gate past its budget is slow, not red (plan item
 * 51, after bors-ng and Zuul's window halving): every line of a batch requeues with half the batch as its next cap and
 * the same selection, and a lone line is refused on its first timeout with the step it ran out of time at (owner, 2026-12-17:
 * a line that cannot pass its selected gate in the budget is refused, never given a longer gate; 2026-12-18, PR #36: the
 * lone re-gate ran the same selection on the same budget and timed out again, one wasted gate per chunk). WITHDRAWN is a
 * line the lander left out because `cancel` withdrew it while it ran: the ledger ends it as cancelled (`LedgerFormat.settled`).
 * HANDED_BACK is a line a slower lander leaves to a faster one: queued again, no failure counted (`LedgerFormat.waitsFor`).
 */

type Ledger = HostLedger
type Guard = Effect.Success<ReturnType<typeof makeLandingGuard>>

const capPattern = /the next batch takes at most (\d+)$/u

const peerRequeue = 'requeued after a conflict with its batch peer'
/** land-git.sh's FAILLINE when a static step red only on main's record stopped the tests: main's red, never the line's or the host's. */
const mainRed = 'main red: '
/** Why a gate that its host killed for lack of memory has no verdict. It says nothing about the lines. */
export const outOfMemory = 'the gate was killed on its machine, most likely because memory was short there'

export class TimeoutRules {
  /** The cap the last timeout left on a line: half the batch it timed out in, none when it never timed out in one. */
  static cap(details: ReadonlyArray<string>) {
    return Option.map(
      Array.findLast(details, detail => capPattern.test(detail)),
      detail => Number(capPattern.exec(detail)?.[1] ?? '1'),
    )
  }

  /** The requeue detail after a timeout in a batch of `size` (more than one) lines. */
  static requeue(size: number) {
    return `requeued after a timeout in a batch of ${String(size)}: the next batch takes at most ${String(Math.ceil(size / 2))}`
  }
}

interface Verdict {
  readonly kind: string
  readonly detail: string
  /** What the cut took from the detail and the row still says (`RowNotes`). */
  readonly notes: ReadonlyArray<string>
}

interface BatchLine {
  readonly seq: number
  readonly branch: string
}

export class VerdictRules {
  /** The last `VERDICT agent-imp-<branch> ` line: awk's third field, and cut's fourth onwards cut to 300 characters. */
  static of(output: string, branch: string): Verdict {
    const prefix = `VERDICT agent-imp-${branch} `
    const line = Array.findLast(output.split('\n'), text => text.startsWith(prefix))
    if (Option.isNone(line)) return { kind: '', detail: '', notes: [] }

    const text = line.value.split(' ').slice(3).join(' ')

    return { kind: line.value.trim().split(/\s+/u)[2] ?? '', detail: text.slice(0, 300), notes: RowNotes.of(text) }
  }

  /** A refusal row: a gate's reds are cut to 300 characters (`RowNotes` follow them), so it names where the full output is. */
  static refusal(input: { readonly seq: number; readonly kind: string; readonly detail: string }) {
    if (!/(?:^|\s)gate=/u.test(input.detail)) return `${input.kind} ${input.detail}`
    return `${input.kind} (full reds: landq.sh log ${String(input.seq)}) ${input.detail}`
  }
}

export const makeLandingVerdicts = (input: {
  readonly ledger: Ledger
  /** None when the guard is off (`GUARD_ON=0`): infrastructure refuses at once, nothing is excused. */
  readonly guard: Option.Option<Guard>
  /** The main the guard keys its requeues on (`guard_main_sha`). */
  readonly main: string
  /** The lander of this batch is a spare (`SpareRules`): its host failures and timeouts requeue, never refuse or count. */
  readonly spare: boolean
}) => {
  const { ledger } = input

  /** `host_failed`: a host failure requeues twice, then refuses; a gate past its budget splits its batch (`TimeoutRules`) or refuses a lone line. */
  const hostFailed = Effect.fn('landing verdicts host failed')(function* (seq: number, branch: string, why: string, batchSize = 1) {
    if (input.spare) {
      yield* ledger.append(seq, branch, 'host-failed', `spare lander: ${why}`)
      return yield* ledger.append(
        seq,
        branch,
        'queued',
        why.startsWith('gate over its') && batchSize > 1 ? TimeoutRules.requeue(batchSize) : 'requeued after a spare lander failed',
      )
    }
    if (why.startsWith(mainRed)) {
      yield* ledger.append(seq, branch, 'host-failed', why)
      return yield* ledger.append(seq, branch, 'queued', 'requeued while main is red: no retry used')
    }
    const rows = yield* ledger.rows
    if (why.startsWith('gate over its')) {
      yield* ledger.append(seq, branch, 'host-failed', why)
      if (batchSize <= 1) {
        return yield* ledger.append(
          seq,
          branch,
          'refused',
          `gate over its budget alone: split the line or speed up the step it ran out of time at, then requeue (${why.replace(/^gate over its /u, '')})`,
        )
      }
      return yield* ledger.append(seq, branch, 'queued', TimeoutRules.requeue(batchSize))
    }
    // The same lines would fill the same memory again and again, so they go back by themselves once.
    if (why.startsWith(outOfMemory)) {
      const before = Array.some(rows, row => row.seq === seq && row.state === 'host-failed' && row.detail.startsWith(outOfMemory))
      yield* ledger.append(seq, branch, 'host-failed', why)
      if (!before) return yield* ledger.append(seq, branch, 'queued', 'requeued after its machine was short of memory')
      return yield* ledger.append(
        seq,
        branch,
        'refused',
        `stopped, and not for a red: ${why}, for the second time. The line may be fine: enqueue it again when fewer runs use that machine`,
      )
    }
    const hostFailures = Array.filter(
      rows,
      row =>
        row.seq === seq &&
        row.state === 'host-failed' &&
        !row.detail.startsWith('gate over its') &&
        !row.detail.startsWith('spare lander: ') &&
        !row.detail.startsWith(mainRed) &&
        !row.detail.startsWith(outOfMemory),
    )
    if (hostFailures.length < 2) {
      yield* ledger.append(seq, branch, 'host-failed', why)
      return yield* ledger.append(seq, branch, 'queued', 'requeued after a machine failure')
    }

    return yield* ledger.append(
      seq,
      branch,
      'refused',
      `machine failed three times: ${why}. Check the lander connection and requeue when the host is ready. No code failure was confirmed.`,
    )
  })

  /**
   * A line whose every conflict is with a line staged before it in the same batch rebases onto main cleanly: it waits
   * for that peer to land and is staged again on the new main, twice at most, then refused like any conflict (5 of 21
   * conflict refusals on 2026-12-20 were peers).
   */
  const peerConflict = Effect.fn('landing verdicts peer conflict')(function* (seq: number, branch: string, detail: string) {
    const requeued = Array.filter(yield* ledger.rows, row => row.seq === seq && row.state === 'queued' && row.detail.startsWith(peerRequeue))
    if (requeued.length >= 2) return yield* ledger.append(seq, branch, 'refused', `CONFLICTS ${detail}`)

    return yield* ledger.append(seq, branch, 'queued', `${peerRequeue}: ${detail}`)
  })

  /** `guard_infra`, with the shell's fallback: a guard that fails or is off records the refusal. */
  const infra = (seq: number, branch: string, why: string, host: string) =>
    Option.match(input.guard, {
      onNone: () => ledger.append(seq, branch, 'refused', why),
      onSome: guard => guard.infra(seq, branch, why, host, input.main).pipe(Effect.catch(() => ledger.append(seq, branch, 'refused', why))),
    })

  /** `guard_excuse`: true when the guard excused the refusal; an off or failing guard excuses nothing. */
  const excuse = (seq: number, branch: string, detail: string) =>
    Option.match(input.guard, {
      onNone: () => Effect.succeed(false),
      onSome: guard => guard.excuse(seq, branch, detail, input.main).pipe(Effect.orElseSucceed(() => false)),
    })

  /** `record_verdicts`: one ledger decision per line of the batch, in batch order. */
  const record = Effect.fn('landing verdicts record')(function* (batch: {
    readonly output: string
    readonly lines: ReadonlyArray<BatchLine>
    /** Why the verified commit was not pushed (`PUSH_WHY`), empty when nothing failed. */
    readonly pushWhy: string
    /** Why the gate was ended before it could answer: the budget kill (`OVER`) or `outOfMemory`. Empty when it ended on its own. */
    readonly over: string
    readonly lander: string
  }) {
    const hostReds = HostRedRules.of(batch.output)
    // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- ledger order is batch order, and each decision reads the rows the previous one wrote
    for (const { seq, branch } of batch.lines) {
      const { kind, detail, notes } = VerdictRules.of(batch.output, branch)
      if (kind === 'PUSHED') yield* ledger.append(seq, branch, 'pushed', RowNotes.add(HostRedRules.detail(detail, hostReds), notes))
      else if (kind === 'READY') {
        if (batch.pushWhy !== '') yield* ledger.append(seq, branch, 'queued', `verified commit not pushed: ${batch.pushWhy}; re-gating`)
        else yield* infra(seq, branch, 'READY from the lander with no push', batch.lander)
      } else if (kind === 'HOST_FAILED') yield* hostFailed(seq, branch, detail, batch.lines.length)
      else if (kind === 'PEER_CONFLICT') yield* peerConflict(seq, branch, detail)
      else if (kind === 'WITHDRAWN' || kind === 'HANDED_BACK') yield* ledger.append(seq, branch, 'queued', detail)
      else if (kind === 'NO_TIP') yield* ledger.append(seq, branch, 'pushed', 'already on main')
      else if (kind === '') {
        if (batch.over !== '') yield* hostFailed(seq, branch, batch.over, batch.lines.length)
        else yield* infra(seq, branch, 'no verdict from the lander', batch.lander)
      } else if (!(yield* excuse(seq, branch, `${kind} ${detail}`)))
        yield* ledger.append(seq, branch, 'refused', RowNotes.add(VerdictRules.refusal({ seq, kind, detail }), notes))
    }
  })

  return { record, hostFailed }
}
