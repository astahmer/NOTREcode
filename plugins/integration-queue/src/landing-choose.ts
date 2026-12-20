import { Effect, Option } from 'effect'

/**
 * Dispatch, lander choice (integration-queue-step2 S8b): one ordered pass over the candidates, decision for decision as
 * `landq.sh choose_pass`, minus the `local` last resort (owner, 2026-12-13: it has no lander.conf and can never land, so
 * its branch is deleted, not ported). The lander that last refused the line goes first (affinity, R5b); a candidate is
 * skipped when it never lands, holds the other lane, is down after a failed batch, runs an older land-git.sh (unless the
 * caller allows drift), is gating already (second lane), failed its canary probe, or fails its probe. The first one left
 * takes the batch; every skip is named, and written to the ledger unless the pass is quiet.
 */

interface ChooseChecks {
  readonly down: (host: string) => Effect.Effect<boolean>
  /** True when a spare lander crashed too often and disabled itself (`<queue>/disabled/<host>`). */
  readonly disabled: (host: string) => Effect.Effect<boolean>
  /** The drift check's reason for a host on an older land-git.sh, none when it runs main's copy. */
  readonly drift: (host: string) => Option.Option<string>
  readonly busy: (host: string) => Effect.Effect<boolean>
  /** False when the host carries a canary and its forced probe fails now. */
  readonly canary: (host: string) => Effect.Effect<boolean>
  /** None when the host can land, else the probe's reason. */
  readonly probe: (host: string) => Effect.Effect<Option.Option<string>>
  readonly skipped: (host: string, why: string) => Effect.Effect<void>
}

interface ChooseInput {
  readonly landers: ReadonlyArray<string>
  readonly never: ReadonlyArray<string>
  /** The first lane's lander, which the second lane never takes. */
  readonly exclude: ReadonlyArray<string>
  readonly affinity: Option.Option<string>
  readonly allowDrift: boolean
  readonly requireIdle: boolean
  readonly quiet: boolean
}

/**
 * A down mark (`<queue>/down/<host>`: `<epoch seconds> ssh <code>`) holds a lander out only for `ttlSeconds`; past it the
 * mark is stale and the host goes back to its probe, so one batch that lost its ssh no longer idles a lane for hours.
 * An unreadable mark is stale: the probe decides.
 */
export class DownRules {
  static holds(mark: string, nowSeconds: number, ttlSeconds: number) {
    const since = Number(mark.trim().split(/\s+/u)[0])
    return Number.isFinite(since) && since > 0 && nowSeconds - since < ttlSeconds
  }
}

/**
 * A spare lander (`spare=` in landq.conf) never refuses a line for its own failure: its gate requeues. Each failure
 * appends `<epoch seconds> <why>` to `<queue>/crashes/<host>`; `limit` failures inside `windowSeconds` disable it until an
 * operator removes `<queue>/disabled/<host>` (owner, 2026-12-20: emi crashing twice in 24 h disables its lane).
 */
export class SpareRules {
  static readonly limit = 2
  static readonly windowSeconds = 86_400

  static recent(marks: string, nowSeconds: number) {
    return marks
      .split('\n')
      .map(line => Number(line.split(' ')[0]))
      .filter(since => Number.isFinite(since) && since > 0 && nowSeconds - since < SpareRules.windowSeconds).length
  }
}

/** The candidate order: affinity first when it is a candidate, `local` never. */
export class ChooseRules {
  static order(landers: ReadonlyArray<string>, affinity: Option.Option<string>) {
    const hosts = landers.filter(host => host !== 'local')
    return Option.match(affinity, {
      onNone: () => hosts,
      onSome: first => (hosts.includes(first) ? [first, ...hosts.filter(host => host !== first)] : hosts),
    })
  }
}

/** `choose_pass`: the chosen lander (none when no candidate can land) and the skip list the shell keeps in `skip`. */
export const choosePass = Effect.fn('landing choose pass')(function* (input: ChooseInput, checks: ChooseChecks) {
  const skips: Array<string> = []
  // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- ordered candidates: the first that can land takes the batch, later ones are never probed
  for (const host of ChooseRules.order(input.landers, input.affinity)) {
    let why: string
    const drift = checks.drift(host)
    if (input.never.includes(host)) why = 'never-lands'
    else if (input.exclude.includes(host)) why = 'holds the other lane'
    else if (yield* checks.down(host)) why = 'down after a failed batch'
    else if (yield* checks.disabled(host)) why = `disabled: spare lander failed ${String(SpareRules.limit)} times in 24 h`
    else if (!input.allowDrift && Option.isSome(drift)) why = drift.value
    else if (input.requireIdle && (yield* checks.busy(host))) why = 'busy with a gate'
    else if (!(yield* checks.canary(host))) why = 'canary: its forced probe failed after it left a batch without verdicts'
    else {
      const probe = yield* checks.probe(host)
      if (Option.isNone(probe)) return { lander: Option.some(host), skips }
      why = probe.value
    }
    skips.push(`${host} (${why})`)
    if (!input.quiet) yield* checks.skipped(host, why)
  }

  return { lander: Option.none<string>(), skips }
})
