import { Array, Option } from 'effect'

/**
 * `<queue>/fleet-versions.tsv`: the notre each lander runs, written by the fleet push once the queue host's serve kept
 * its probation. A row is `<host>\t<sha>\t<time>\t<ok | failed <step>>`; the host `probated` names the sha every lander
 * should run. With no `probated` row nothing is behind: the check starts with the first push.
 */
export class FleetVersionRules {
  static readonly file = 'fleet-versions.tsv'

  private static rows(text: string) {
    return Array.flatMap(text.split('\n'), line => {
      const [host = '', sha = '', , status = ''] = line.split('\t')
      return host === '' || sha === '' ? [] : [{ host, sha, status }]
    })
  }

  private static short(sha: string) {
    return sha.slice(0, 12)
  }

  /** Each lander not on the probated sha, with the reason a skip row and the status line give. */
  static behind(text: string, landers: ReadonlyArray<string>): ReadonlyMap<string, string> {
    const rows = FleetVersionRules.rows(text)
    const probated = Array.findLast(rows, row => row.host === 'probated')
    const out = new Map<string, string>()
    if (Option.isNone(probated)) return out
    // `local` is the last-resort host: it never lands, so it is never behind.
    for (const host of Array.filter(landers, name => name !== 'local')) {
      const own = Array.filter(rows, row => row.host === host)
      const running = Array.findLast(own, row => row.status === 'ok')
      if (Option.exists(running, row => row.sha === probated.value.sha)) continue
      const at = Option.match(running, { onNone: () => 'none', onSome: row => FleetVersionRules.short(row.sha) })
      const failed = Array.last(own).pipe(Option.filter(row => row.status.startsWith('failed')))
      const why = Option.match(failed, { onNone: () => '', onSome: row => `; last push ${row.status}` })
      out.set(host, `notre ${at} behind ${FleetVersionRules.short(probated.value.sha)}${why}`)
    }

    return out
  }

  /** The `fleet:` status line; none before the first push. */
  static line(text: string, landers: ReadonlyArray<string>): Option.Option<string> {
    const probated = Array.findLast(FleetVersionRules.rows(text), row => row.host === 'probated')
    if (Option.isNone(probated)) return Option.none()
    const sha = FleetVersionRules.short(probated.value.sha)
    const behind = [...FleetVersionRules.behind(text, landers)].map(([host, why]) => `${host} (${why})`)

    return Option.some(
      Array.isReadonlyArrayEmpty(behind) ? `fleet: every lander on notre ${sha}` : `fleet: notre ${sha} probated; behind: ${behind.join(', ')}`,
    )
  }
}
