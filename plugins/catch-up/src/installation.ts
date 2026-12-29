import { Schema } from 'effect'

/**
 * The regular check of an installation as facts, one per thing worth knowing. Each fact has a `value` that decides
 * whether it changed, apart from its words: a load that moves from 3.1 to 3.4 is not news, a machine that becomes
 * overloaded is.
 */
export interface Fact {
  /** What the fact is about, the same from one check to the next. */
  readonly key: string
  readonly source: string
  readonly value: string
  readonly text: string
  /** Something that happened once (a landing): news the first time it is seen, and never "gone". */
  readonly event?: true
}

/** What each peer answers, decoded to the fields a fact needs. The peers are optional, so nothing is imported from them. */
export const LandingQueueRows = Schema.Struct({
  entries: Schema.Array(Schema.Struct({ bookmark: Schema.String, status: Schema.String, lander: Schema.NullOr(Schema.String) })),
})
export const LandingRows = Schema.Struct({
  rows: Schema.Array(
    Schema.Struct({
      n: Schema.NullOr(Schema.Int),
      at: Schema.String,
      bookmark: Schema.String,
      verdict: Schema.String,
      sha: Schema.NullOr(Schema.String),
      firstRed: Schema.NullOr(Schema.String),
    }),
  ),
})
export const MainStatus = Schema.Struct({ sha: Schema.NullOr(Schema.String), status: Schema.String, reds: Schema.Array(Schema.String) })
export const MachineTargets = Schema.Struct({
  targets: Schema.Array(
    Schema.Struct({
      _tag: Schema.Literals(['Local', 'Paired', 'Worker']),
      name: Schema.String,
      host: Schema.optionalKey(Schema.String),
      id: Schema.optionalKey(Schema.String),
      connected: Schema.optionalKey(Schema.Boolean),
    }),
  ),
})
export const MachineReading = Schema.Struct({
  host: Schema.Struct({ cores: Schema.Int }),
  load: Schema.NullOr(Schema.Struct({ five: Schema.Number })),
  disk: Schema.NullOr(Schema.Struct({ availableBytes: Schema.Number })),
})
const WindowLeft = Schema.NullOr(Schema.Struct({ percent: Schema.Number }))
export const AccountRows = Schema.Array(
  Schema.Struct({
    account: Schema.Struct({ id: Schema.String }),
    quota: Schema.NullOr(Schema.Struct({ state: Schema.String, exhausted: Schema.Boolean })),
    left: Schema.optionalKey(Schema.Struct({ session: WindowLeft, week: WindowLeft })),
  }),
)
export const AgentRows = Schema.Array(
  Schema.Struct({
    threadId: Schema.String,
    title: Schema.String,
    current: Schema.String,
    waitingOn: Schema.NullOr(Schema.String),
    unreadMail: Schema.optionalKey(Schema.Int),
  }),
)
export const AskRows = Schema.Struct({
  rows: Schema.Array(
    Schema.Struct({
      key: Schema.String,
      title: Schema.String,
      stage: Schema.String,
      attention: Schema.NullOr(Schema.Struct({ action: Schema.String })),
    }),
  ),
  /** The projects whose commits the answer read at the time (`current` once the stages are the repository's own). */
  projects: Schema.Array(Schema.Struct({ name: Schema.String, commits: Schema.String })),
})

const gigabyte = 1_000_000_000
const short = (text: string, most: number) => (text.length <= most ? text : `${text.slice(0, most - 1)}…`)
const plural = (count: number, one: string) => `${String(count)} ${one}${count === 1 ? '' : 's'}`

/** Above every core busy a machine is `busy`, above twice that `overloaded`. */
const loadLevel = (perCore: number) => (perCore > 2 ? 'overloaded' : perCore > 1 ? 'busy' : 'fine')
/** Under 50 GB a build may not fit; under 10 GB the machine is about to stop. */
const diskLevel = (bytes: number) => (bytes < 10 * gigabyte ? 'almost full' : bytes < 50 * gigabyte ? 'low' : 'fine')
const quotaLevel = (percent: number) => (percent <= 0 ? 'spent' : percent < 20 ? 'low' : 'fine')

/** The facts of each source, from what it answered. */
export class InstallationFacts {
  static queue(rows: (typeof LandingQueueRows.Type)['entries']): ReadonlyArray<Fact> {
    // Settled lines can stay in the file for days: only the ones still to come count.
    const waiting = rows.filter(row => row.status === 'queued').length
    const held = rows.filter(row => row.status === 'held').length
    const running = rows.filter(row => row.status === 'running')
    const names = running.map(row => (row.lander === null ? row.bookmark : `${row.bookmark} on ${row.lander}`))
    const parts = [
      names.length === 0 ? 'nothing landing' : `landing ${names.join(', ')}`,
      `${String(waiting)} waiting`,
      ...(held === 0 ? [] : [`${String(held)} held`]),
    ]
    const text = parts.join(', ')

    return [{ key: 'queue', source: 'landing', value: text, text }]
  }

  static landings(rows: (typeof LandingRows.Type)['rows']): ReadonlyArray<Fact> {
    return rows.map(row => {
      const sha = row.sha === null ? '' : ` as ${row.sha.slice(0, 12)}`
      const why = row.firstRed === null ? '' : `: ${short(row.firstRed, 140)}`
      const text = row.verdict === 'pushed' ? `${row.bookmark} landed${sha}` : `${row.bookmark} ${row.verdict}${why}`

      return { key: `landing:${String(row.n ?? '')}:${row.at}:${row.bookmark}`, source: 'landing', value: row.verdict, text, event: true }
    })
  }

  static main(main: typeof MainStatus.Type): ReadonlyArray<Fact> {
    if (main.sha === null) return []
    const name = `main ${main.sha.slice(0, 12)}`
    const first = main.reds[0]
    const text =
      main.status === 'red'
        ? `${name} is red: ${plural(main.reds.length, 'failure')}${first === undefined ? '' : `, first ${short(first, 140)}`}`
        : main.status === 'green'
          ? `${name} is green`
          : `${name} is not fully checked yet: red or green is unknown`

    return [{ key: 'main', source: 'main', value: [main.sha, main.status, ...main.reds.toSorted()].join('\n'), text }]
  }

  static machine(key: string, name: string, reading: typeof MachineReading.Type): Fact {
    const load = reading.load === null ? 'unknown' : loadLevel(reading.load.five / Math.max(1, reading.host.cores))
    const disk = reading.disk === null ? 'unknown' : diskLevel(reading.disk.availableBytes)
    const loadText = reading.load === null ? 'load unknown' : `load ${load} (${reading.load.five.toFixed(1)} on ${plural(reading.host.cores, 'core')})`
    const diskText = reading.disk === null ? 'free disk unknown' : `free disk ${disk} (${String(Math.floor(reading.disk.availableBytes / gigabyte))} GB)`

    return { key: `machine:${key}`, source: 'machines', value: `${load} ${disk}`, text: `${name}: ${loadText}, ${diskText}` }
  }

  static offline(key: string, name: string): Fact {
    return { key: `machine:${key}`, source: 'machines', value: 'offline', text: `${name}: not connected` }
  }

  static accounts(rows: typeof AccountRows.Type): ReadonlyArray<Fact> {
    return rows.map(({ account, quota, left }) => {
      const windows = [
        ...(left?.session == null ? [] : [{ name: 'session', percent: left.session.percent }]),
        ...(left?.week == null ? [] : [{ name: 'week', percent: left.week.percent }]),
      ]
      const base = { key: `account:${account.id}`, source: 'accounts' }
      if (quota?.exhausted === true) return { ...base, value: 'spent', text: `${account.id}: quota spent` }
      if (quota === null || quota.state !== 'known' || windows.length === 0) return { ...base, value: 'unknown', text: `${account.id}: quota unknown` }

      return {
        ...base,
        value: windows.map(window => `${window.name} ${quotaLevel(window.percent)}`).join(' '),
        text: `${account.id}: ${windows.map(window => `${window.name} ${String(Math.round(window.percent))}% left`).join(', ')}`,
      }
    })
  }

  static agents(rows: typeof AgentRows.Type): ReadonlyArray<Fact> {
    return rows.map(row => {
      const unread = row.unreadMail ?? 0
      const state = row.waitingOn === null ? row.current : `${row.current} on ${row.waitingOn}`

      return {
        key: `agent:${row.threadId}`,
        source: 'agents',
        value: `${state} ${unread > 0 ? 'unread' : ''}`,
        text: `${short(row.title, 80)}: ${state}${unread === 0 ? '' : `, ${plural(unread, 'unread message')}`}`,
      }
    })
  }

  /** The asks that wait for the owner, then the ones nobody started; an ask somebody works on is not news here. */
  static asks(rows: (typeof AskRows.Type)['rows']): ReadonlyArray<Fact> {
    const waiting = rows.filter(row => row.attention !== null)
    const untouched = rows.filter(row => row.attention === null && row.stage === 'queued')

    return [...waiting, ...untouched].map(row => ({
      key: `ask:${row.key}`,
      source: 'asks',
      value: row.attention === null ? 'open' : 'decide',
      text: `${short(row.title, 120)}: ${row.attention === null ? 'nobody started it' : 'waits for the owner’s decision'}`,
    }))
  }
}

export interface Change {
  readonly source: string
  readonly text: string
  /** What the last check said about the same thing; null when it is new. */
  readonly before: string | null
}

/**
 * What differs from the last check. A source that did not answer this time (`silent`) changes nothing: its facts are
 * unknown, not gone.
 */
export const changesOf = (before: ReadonlyArray<Fact>, now: ReadonlyArray<Fact>, silent: (fact: Fact) => boolean): ReadonlyArray<Change> => {
  const old = new Map(before.map(fact => [fact.key, fact]))
  const present = new Set(now.map(fact => fact.key))
  const changed = now.flatMap(fact => {
    const last = old.get(fact.key)
    return last !== undefined && last.value === fact.value ? [] : [{ source: fact.source, text: fact.text, before: last?.text ?? null }]
  })
  const gone = before.flatMap(fact =>
    present.has(fact.key) || fact.event === true || silent(fact) ? [] : [{ source: fact.source, text: 'no longer listed', before: fact.text }],
  )

  return [...changed, ...gone]
}
