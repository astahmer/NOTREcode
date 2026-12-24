import { Array, Deferred, Effect, Option, Ref } from 'effect'

/** A batch whose staged commit the other lane may gate on: its gate runs, and it stands on main itself. */
export interface LaneCandidate {
  readonly lane: number
  /** The commit its gate's steps read, which is the one it pushes when they are green. */
  readonly sha: string
  readonly seqs: ReadonlyArray<number>
  /** Where that commit is fetched from: its lander's clone. */
  readonly remote: string
  /** `pushed`: main is that commit. `gone`: refused, split, withdrawn or gated again, so nothing may stand on it. */
  readonly outcome: Deferred.Deferred<'pushed' | 'gone'>
}

/** What a gate's output says about the commits it stands on and leaves (`land-git.sh`: STAGED, STACKED, UNSTACKED). */
export class StackText {
  /** The other lane's commit this gate stands on; none on main, or once the gate dropped it. */
  static base(output: string) {
    const last = Array.findLast(output.split('\n'), line => /^(?:UN)?STACKED \S+ /u.test(line))

    return Option.flatMap(last, line => Option.fromNullishOr(/^STACKED \S+ (\S+)$/u.exec(line)?.[1]))
  }

  /** Why the gate dropped the commit it stood on, when that was its last word on it. */
  static dropped(output: string) {
    const last = Array.findLast(output.split('\n'), line => /^(?:UN)?STACKED \S+ /u.test(line))

    return Option.flatMap(last, line => Option.fromNullishOr(/^UNSTACKED \S+ (.+)$/u.exec(line)?.[1]))
  }

  /**
   * The commit this gate will push when it is green, with the branches in it; none before it staged one and none once it
   * cannot be pushed as it is: the batch split, a line in it was refused, or the gate landed another commit.
   */
  static staged(output: string) {
    const lines = output.split('\n')
    const at = lines.findLastIndex(line => /^STAGED \S+ \S+ \S/u.test(line))
    const [, , sha, ...branches] = (lines[at] ?? '').split(' ')
    if (sha === undefined || lines.some(line => line.startsWith('BATCH_FAILED'))) return Option.none()
    const after = lines.slice(at + 1)
    const refused = after.some(line => line.startsWith('UNSTACKED ') || (line.startsWith('VERDICT ') && !line.includes(' READY ')))
    const other = after.some(line => /^LANDED \S+ \S/u.test(line) && line.split(' ')[2] !== sha)

    return refused || other ? Option.none() : Option.some({ sha, branches })
  }

  /** What the ledger says of a line that gates on top of the other lane's lines: its row, and what it stands on. */
  static onTop(detail: string, seqs: ReadonlyArray<number>) {
    return `${StackText.plain(detail)}; on top of ${seqs.join(', ')}`
  }

  /** The row of a line that stands on main again, and why; none when its row does not say it stood on other lines. */
  static again(detail: string, why: string) {
    return Option.fromNullishOr(/; on top of ([\d, ]+)$/u.exec(detail)?.[1]).pipe(
      Option.map(seqs => `${StackText.plain(detail)}; on main again without ${seqs}: ${why}`),
    )
  }

  private static plain(detail: string) {
    return detail.replace(/; on (?:top of|main again without) .*$/u, '')
  }
}

/** How a candidate ended; none while its gate still decides. */
export const candidateOutcome = (candidate: LaneCandidate) => Effect.flatMap(Deferred.poll(candidate.outcome), Effect.transposeOption)

/**
 * The batches the lanes gate right now, for the other lane to gate on top of. Two lanes that both gate on main lose one
 * gate of each pair: whoever pushes second finds that main moved and gates again (2026-12-24: 110 minutes in nine hours).
 * On top of the other batch, main is exactly what the later lane gated on once that batch is pushed.
 *
 * Held in memory, as the next push is: both lanes are fibers of one consumer. A consumer that restarts finds what a gate
 * stands on in the gate's own output, and `landing-push.ts` compares that with main before every push.
 */
export const makeLaneCandidates = Effect.fnUntraced(function* () {
  const live = yield* Ref.make<ReadonlyArray<LaneCandidate>>([])

  /** Ends the candidate of `lane`: `pushed` when main now holds its commit, else nothing may stand on it any more. */
  const close = Effect.fnUntraced(function* (lane: number, pushed: ReadonlyArray<string> = []) {
    const own = yield* Ref.modify(live, now => [now.filter(one => one.lane === lane), now.filter(one => one.lane !== lane)] as const)
    yield* Effect.forEach(own, one => Deferred.succeed(one.outcome, pushed.includes(one.sha) ? 'pushed' : 'gone'), { discard: true })
  })

  /** Names the commit `lane` will push when its gate is green; the one it named before is gone. */
  const offer = Effect.fnUntraced(function* (candidate: Omit<LaneCandidate, 'outcome'>) {
    if ((yield* Ref.get(live)).some(one => one.lane === candidate.lane && one.sha === candidate.sha)) return
    yield* close(candidate.lane)
    const outcome = yield* Deferred.make<'pushed' | 'gone'>()
    yield* Ref.update(live, now => [...now, { ...candidate, outcome }])
  })

  return {
    offer,
    close,
    /** What another lane than `lane` names, when its batch has `most` lines or fewer. */
    under: (lane: number, most: number) => Effect.map(Ref.get(live), now => Array.findFirst(now, one => one.lane !== lane && one.seqs.length <= most)),
    /** The candidate with this commit: how a re-attached gate finds what it stands on. */
    named: (sha: string) => Effect.map(Ref.get(live), now => Array.findFirst(now, one => one.sha === sha)),
  }
})

export type LaneCandidates = Effect.Success<ReturnType<typeof makeLaneCandidates>>
