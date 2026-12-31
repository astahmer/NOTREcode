import { Option, Schema } from 'effect'
import type { LandingEntry, LandingHistoryRow, LandingQueueEntry, LandingStatus, LandingVerdict } from './contracts.ts'
import { RowNotes } from './landing-row-notes.ts'

/**
 * The fleet landing queue's two files as data, decoded once: `land-queue.txt` (one `<id12> <bookmark>` line, top first)
 * and `ledger.tsv` (one event per line: `<n>\t<time>\t<bookmark>\t<state>\t<detail>`). The shell consumer
 * (`tooling/land-queue/landq.sh`) owns both; this module only reads their shapes and never rewrites one, except through
 * the writes below that serialize what `landing.reorder` and `landing.drop` edit.
 *
 * A malformed line is skipped, not fatal: the ledger is written by several hosts and a line nobody can read must not hide
 * the queue behind it.
 */

/** One line of `land-queue.txt`. */
interface FleetLine {
  readonly id: string
  readonly bookmark: string
}

/** One event of `ledger.tsv`. */
export interface FleetEvent {
  readonly n: number | null
  readonly at: string
  readonly bookmark: string
  readonly state: LandingStatus
  readonly detail: string
}

const idPattern = /^[0-9a-f]{12}$/u
const timePattern = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/u
const statuses = new Set<string>(['queued', 'held', 'running', 'pushed', 'refused', 'host-failed', 'cancelled'])
const verdicts = new Set<string>(['pushed', 'refused', 'host-failed', 'cancelled'])

/** A state a reader answers: the ones a landing moves through, never `note`. */
export const isStatus = (value: string): value is LandingStatus => statuses.has(value)
const isVerdict = (value: string): value is LandingVerdict => verdicts.has(value)

/** The states the ledger writes. `note` is a remark about a line (a consumer hand-over), not a state of it. */
const ledgerStates = new Set<string>([...statuses, 'note'])

/** The queue file's lines, in order, skipping blank lines and lines that do not name a 12-hex id and a bookmark. */
const parseQueue = (text: string): ReadonlyArray<FleetLine> =>
  text.split('\n').flatMap(line => {
    const fields = line.trim().split(/\s+/u)
    const [id, bookmark] = fields
    if (id === undefined || bookmark === undefined || !idPattern.test(id)) return []
    return [{ id, bookmark }]
  })

/**
 * One well-formed line of `ledger.tsv`, before any reader's filter: the `note` remarks the consumer writes are lines the
 * ledger holds too, and the ledger's own line number is the ordinal (1 for the first line).
 */
export interface LedgerLine {
  readonly ordinal: number
  readonly n: number
  readonly at: string
  readonly bookmark: string
  readonly state: string
  /** The detail as the file wrote it: trimmed only when a reader asks for that. */
  readonly detail: string
}

/** A ledger line nobody can read, named by its ordinal and why: skipped, and never in the way of the lines after it. */
export interface DamagedLedgerLine {
  readonly ordinal: number
  readonly reason: string
}

/** Every line of a ledger, in file order: what decodes, and what does not. */
interface LedgerReport {
  readonly lines: ReadonlyArray<LedgerLine>
  readonly damaged: ReadonlyArray<DamagedLedgerLine>
}

/**
 * The ledger as data, line by line. Only a newline ends a line, so the text after the last one is a line still being
 * appended: it waits for its newline instead of being read half-written. A blank line takes its ordinal and holds no
 * event.
 */
const parseLedgerReport = (text: string, options?: { readonly firstOrdinal?: number }): LedgerReport => {
  const lines: Array<LedgerLine> = []
  const damaged: Array<DamagedLedgerLine> = []
  const parts = text.split('\n')
  const count = parts.length - 1
  const first = options?.firstOrdinal ?? 1
  for (let index = 0; index < count; index += 1) {
    const line = parts[index] ?? ''
    if (line.trim() === '') continue
    const ordinal = first + index
    const fields = line.split('\t')
    const [n, at, bookmark, state] = fields
    if (n === undefined || at === undefined || bookmark === undefined || state === undefined) {
      damaged.push({ ordinal, reason: 'missing fields' })
      continue
    }
    if (!/^\d+$/u.test(n)) {
      damaged.push({ ordinal, reason: `seq ${n} is not a number` })
      continue
    }
    if (!timePattern.test(at)) {
      damaged.push({ ordinal, reason: `time ${at} is not YYYY-MM-DD HH:MM:SS` })
      continue
    }
    if (bookmark === '') {
      damaged.push({ ordinal, reason: 'no bookmark' })
      continue
    }
    if (!ledgerStates.has(state)) {
      damaged.push({ ordinal, reason: `state ${state} is not one the ledger writes` })
      continue
    }
    lines.push({ ordinal, n: Number.parseInt(n, 10), at, bookmark, state, detail: fields.slice(4).join('\t') })
  }

  return { lines, damaged }
}

/** Every well-formed event the ledger holds, in the order it was appended. `raw` keeps each detail byte for byte. */
const parseLedger = (text: string, options?: { readonly raw?: boolean }): ReadonlyArray<FleetEvent> =>
  parseLedgerReport(text).lines.flatMap(line =>
    isStatus(line.state)
      ? [{ n: line.n, at: line.at, bookmark: line.bookmark, state: line.state, detail: options?.raw === true ? line.detail : line.detail.trim() }]
      : [],
  )

/** The notes alone, as rows: a note is no state, so no reader of events sees one. */
const notes = (text: string) =>
  parseLedgerReport(
    `${text
      .split('\n')
      .filter(line => line.includes('\tnote\t'))
      .join('\n')}\n`,
  ).lines.flatMap(line => (line.state === 'note' ? [{ seq: line.n, at: line.at, branch: line.bookmark, state: 'note', detail: line.detail }] : []))

/** What a ledger detail carries beside its verdict, or null where it carries none. */
interface DefinedVerdict {
  readonly lane: number | null
  readonly lander: string | null
  /** The `gate 3m00s` a pushed row carries, in seconds. */
  readonly gateSeconds: number | null
  /** The `gate=tests` a refusal names, without its `gate=` prefix. */
  readonly gate: string | null
  /** The first failing test a refusal names (`first new: …`), not the conflicts a conflict row lists. */
  readonly firstRed: string | null
  /** The commit a pushed event names (`(git batch of 1) 8f3a2c1`). */
  readonly sha: string | null
  /** Every gate a refusal names red (`reds=lint,tests`), in the ledger's order; empty on any other row. */
  readonly reds: ReadonlyArray<string>
}

/** The word the ledger uses for a gate time: `3m00s` for 180 seconds, `42s` under a minute. */
const gateTextOf = (seconds: number | null): string | null =>
  seconds === null ? null : seconds < 60 ? `${String(seconds)}s` : `${String(Math.floor(seconds / 60))}m${String(seconds % 60).padStart(2, '0')}s`

const laneOf = (detail: string): number | null => {
  const match = /\(lane (\d+)\)/u.exec(detail)
  return match?.[1] === undefined ? null : Number.parseInt(match[1], 10)
}

/** The lander a batch event names (`batch of 2 on build-box (lane 2)`). */
const landerOf = (detail: string): string | null => /batch of \d+ on ([A-Za-z0-9._-]+)/u.exec(detail)?.[1] ?? null

const gateSecondsOf = (detail: string): number | null => {
  const match = /gate (?:(\d+)m)?(\d+)s\b/u.exec(detail)
  if (match?.[2] === undefined) return null
  const minutes = match[1] === undefined ? 0 : Number.parseInt(match[1], 10)
  return minutes * 60 + Number.parseInt(match[2], 10)
}

/** The `gate=tests` a refusal names, up to the fields that follow it. */
const gateOf = (detail: string): string | null => /(?:^|\s)gate=([A-Za-z][A-Za-z0-9_-]*)/u.exec(detail)?.[1] ?? null

/** The `first={...}` a gate refusal names: one task record, or a fragment the ledger cut short. */
const FirstRecord = Schema.Struct({
  task: Schema.optionalKey(Schema.String),
  key: Schema.optionalKey(Schema.String),
  ok: Schema.optionalKey(Schema.Boolean),
  millis: Schema.optionalKey(Schema.Number),
  detail: Schema.optionalKey(Schema.String),
})
const decodeFirstRecord = Schema.decodeUnknownOption(Schema.fromJsonString(FirstRecord))

const escapeCode = String.fromCharCode(27)
const plainText = (text: string): string =>
  text
    .split(escapeCode)
    .map((part, index) => (index === 0 ? part : part.replace(/^\[[0-9;]*m/u, '')))
    .join('')

const decodeJsonString = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.String))

/** A JSON string body as text, whether or not the ledger kept its closing quote. */
const unescapeFragment = (raw: string): string => {
  const decoded = decodeJsonString(`"${raw}"`)
  if (Option.isSome(decoded)) return decoded.value

  return raw.replace(/\\n/gu, '\n').replace(/\\t/gu, '\t').replace(/\\r/gu, '\r').replace(/\\"/gu, '"').replace(/\\\\/gu, '\\')
}

/** The one line of a check's output a person reads: the rule or error, never the code frame above it. */
const firstFailureLine = (text: string): string | null => {
  const lines = plainText(text)
    .split('\n')
    .map(line => line.trim())
    .filter(
      line =>
        line !== '' &&
        !/^[`|,;:\-\s]+$/u.test(line) &&
        !/^\d+\s*\|/u.test(line) &&
        !/^Found \d+ warnings?/u.test(line) &&
        !line.startsWith('Finished in ') &&
        !line.startsWith('Checking formatting'),
    )
  const rule = lines.find(line => /^(?:x|✗|error)\b/u.test(line))
  const format = lines.find(line => /format issues found|code style issues|not formatted/iu.test(line))
  const chosen = rule ?? format ?? lines[0]
  if (chosen === undefined) return null
  const cleaned = chosen
    .replace(/^[x✗]\s+/u, '')
    .replace(/\s*\(;.*$/u, '')
    .replace(/[\s(;,]+$/u, '')
    .trim()
  if (cleaned === '') return null

  return cleaned.length > 200 ? `${cleaned.slice(0, 199)}…` : cleaned
}

/** The first failure named by a refusal's `first={...}` record or its cut-short fragment. */
const firstRedFromRecord = (detail: string): string | null => {
  const match = /(?:^|\s)first=(\{.*)$/u.exec(detail)
  if (match === null) return null
  const raw = match[1] ?? ''
  const decoded = decodeFirstRecord(raw)
  if (Option.isSome(decoded)) {
    const inner = decoded.value.detail
    return inner === undefined ? null : firstFailureLine(inner)
  }
  const fragment = /"detail":"((?:\\.|[^"\\])*)/u.exec(raw)?.[1]
  return fragment === undefined ? null : firstFailureLine(unescapeFragment(fragment))
}

/** The `first new:` test a refusal names, up to the status fields that follow it; else the `first={...}` record. */
const firstRedOf = (detail: string): string | null => {
  const match = /first new: ([^;]+)/u.exec(detail)
  if (match?.[1] !== undefined) return match[1].trim()

  return firstRedFromRecord(detail)
}

/** The commit a pushed event names, `(git batch of 2) 8f3a2c1`, up to the gate time that follows it. */
const shaOf = (detail: string): string | null => /\(git batch of \d+\) ([0-9a-f]{7,40})\b/u.exec(detail)?.[1] ?? null

const redsOf = (detail: string): ReadonlyArray<string> => (/(?:^|\s)reds=([A-Za-z0-9_,-]+)/u.exec(detail)?.[1] ?? '').split(',').filter(gate => gate !== '')

const definedVerdict = (detail: string): DefinedVerdict => ({
  lane: laneOf(detail),
  lander: landerOf(detail),
  gateSeconds: gateSecondsOf(detail),
  gate: gateOf(detail),
  firstRed: firstRedOf(RowNotes.cut(detail)),
  sha: shaOf(detail),
  reds: redsOf(detail),
})

/** Who a `queued` event says queued the line (`by=thread-6d23…`), or null on any other event. */
const byOf = (event: FleetEvent): string | null => (event.state === 'queued' ? (/^by=(\S+)/u.exec(event.detail)?.[1] ?? null) : null)

const open = new Set<LandingStatus>(['queued', 'held', 'running'])

/** The ledger's last event for each bookmark, the one that says where that line stands now. */
const lastEvents = (events: ReadonlyArray<FleetEvent>): ReadonlyMap<string, FleetEvent> => {
  const byBookmark = new Map<string, FleetEvent>()
  for (const event of events) byBookmark.set(event.bookmark, event)
  return byBookmark
}

const movedPattern = /^moved order=(-?\d+(?:\.\d+)?)/u

/**
 * Where each sequence stands in the queue: the order its last `moved order=<x>` event set (`landing.reorder`), else its
 * own sequence number. A later event of the line (a lane's wait note, a requeue after a push race) keeps the move.
 */
const places = (events: ReadonlyArray<{ readonly n: number | null; readonly detail: string }>): ReadonlyMap<number, number> => {
  const bySeq = new Map<number, number>()
  for (const event of events) {
    if (event.n === null) continue
    const moved = movedPattern.exec(event.detail)?.[1]
    if (moved !== undefined) bySeq.set(event.n, Number(moved))
    else if (!bySeq.has(event.n)) bySeq.set(event.n, event.n)
  }
  return bySeq
}

/** The ledger detail `landing.reorder` writes to put a line at `place`. */
const movedDetail = (place: number, by: string) => `moved order=${String(place)} by ${by}`

/** The seq of each bookmark's newest `queued` event. */
const queuedSeqs = (events: ReadonlyArray<FleetEvent>): ReadonlyMap<string, number> => {
  const byBookmark = new Map<string, number>()
  for (const event of events) if (event.state === 'queued' && event.n !== null) byBookmark.set(event.bookmark, event.n)
  return byBookmark
}

/** A ledger time (`YYYY-MM-DD HH:MM:SS`, `date '+%F %T'` on the queue machine) as local epoch milliseconds. */
const ledgerMillis = (at: string) => {
  const millis = new Date(at.replace(' ', 'T')).getTime()
  return Number.isFinite(millis) ? millis : null
}

/** The last `by=` each bookmark was queued with: the agent thread or person that owns the line. */
const owners = (events: ReadonlyArray<FleetEvent>): ReadonlyMap<string, string> => {
  const byBookmark = new Map<string, string>()
  for (const event of events) {
    const by = byOf(event)
    if (by !== null) byBookmark.set(event.bookmark, by)
  }
  return byBookmark
}

/**
 * `landing.queue`: the file's order, each line answered with its last event, then every line the ledger alone holds
 * open (queued, held or running), oldest first unless `landing.reorder` moved one. The consumer drains the ledger (`landq.sh enqueue` writes no file line),
 * so a queue read from the file only missed what was landing now and what was next. `attention` is the refusal rule's
 * answer, stamped by the caller that can reach git (`landing-refusals.ts`).
 */
const queueEntries = (input: { readonly queue: string; readonly events: ReadonlyArray<FleetEvent> }): ReadonlyArray<LandingQueueEntry> => {
  const events = input.events
  const last = lastEvents(events)
  const by = owners(events)
  const seqs = queuedSeqs(events)
  const filed = parseQueue(input.queue)
  const inFile = new Set(filed.map(line => line.bookmark))
  const place = places(events)
  const placeOf = (event: FleetEvent) => place.get(event.n ?? 0) ?? event.n ?? 0
  const ledgerOnly = [...last.values()]
    .filter(event => open.has(event.state) && !inFile.has(event.bookmark))
    .toSorted((left, right) => placeOf(left) - placeOf(right))
    .map(event => ({ id: '', bookmark: event.bookmark }))
  return [...filed, ...ledgerOnly].map((line, index) => {
    const event = last.get(line.bookmark)
    const defined = event === undefined ? null : definedVerdict(event.detail)
    const running = event?.state === 'running' ? defined : null
    return {
      position: index + 1,
      id: line.id,
      bookmark: line.bookmark,
      status: event?.state ?? 'queued',
      since: event?.at ?? null,
      sinceAt: event === undefined ? null : ledgerMillis(event.at),
      seq: seqs.get(line.bookmark) ?? null,
      detail: event?.detail ?? null,
      lane: running?.lane ?? null,
      lander: running?.lander ?? null,
      gate: defined?.gate ?? null,
      firstRed: defined?.firstRed ?? null,
      sha: defined?.sha ?? null,
      reds: [...(defined?.reds ?? [])],
      by: by.get(line.bookmark) ?? null,
      attention: null,
    }
  })
}

/**
 * `landing.history`: the settled events, newest first. A settled row inherits the lane and the lander of the batch that
 * ran it (its own detail carries neither), and a pushed row adds the gate time; `total` is every verdict the ledger
 * holds for that bookmark (or for every bookmark), not only the page asked for.
 */
interface HistoryPage {
  readonly rows: ReadonlyArray<LandingHistoryRow>
  readonly total: number
}

const historyRows = (input: { readonly events: ReadonlyArray<FleetEvent>; readonly limit: number; readonly bookmark?: string | undefined }): HistoryPage => {
  const running = new Map<string, FleetEvent>()
  const queuedBy = new Map<string, string>()
  const settled: Array<{
    readonly event: FleetEvent
    readonly verdict: LandingHistoryRow['verdict']
    readonly batch: FleetEvent | undefined
    readonly by: string | null
  }> = []
  for (const event of input.events) {
    if (input.bookmark !== undefined && event.bookmark !== input.bookmark) continue
    const by = byOf(event)
    if (by !== null) queuedBy.set(event.bookmark, by)
    if (event.state === 'running') running.set(event.bookmark, event)
    if (!isVerdict(event.state)) continue
    settled.push({ event, verdict: event.state, batch: running.get(event.bookmark), by: queuedBy.get(event.bookmark) ?? null })
  }
  // Reading a detail costs far more than finding the verdicts (24 ms for 4,000 of them), so only the page asked for is read.
  const rows = settled
    .toReversed()
    .slice(0, input.limit)
    .map(({ event, verdict, batch, by }): LandingHistoryRow => {
      const defined = definedVerdict(event.detail)
      const ran = batch === undefined ? undefined : definedVerdict(batch.detail)

      return {
        n: event.n,
        at: event.at,
        bookmark: event.bookmark,
        verdict,
        lane: ran?.lane ?? null,
        lander: ran?.lander ?? null,
        gateSeconds: defined.gateSeconds,
        gateText: gateTextOf(defined.gateSeconds),
        gate: defined.gate,
        sha: defined.sha,
        firstRed: defined.firstRed,
        reds: [...defined.reds],
        by,
        detail: event.detail,
        attention: null,
      }
    })

  return { rows, total: settled.length }
}

/** The commit the newest pushed line that names one put on main, or null when the ledger holds none. */
const newestPushedSha = (events: ReadonlyArray<FleetEvent>): string | null => {
  const pushed = events.findLast(event => event.state === 'pushed' && shaOf(event.detail) !== null)

  return pushed === undefined ? null : shaOf(pushed.detail)
}

/**
 * `landing.entry`: what became of the attempt ledger event `n` belongs to, the number `landq.sh enqueue` prints and an
 * agent writes as `land:1702`. The attempt is that bookmark's events from `n` on, up to its first verdict; still open,
 * it stands at its last event. Null when the ledger holds no event `n`.
 */
const entryOf = (input: { readonly events: ReadonlyArray<FleetEvent>; readonly n: number }): LandingEntry | null => {
  const { events } = input
  const named = events.find(event => event.n === input.n)
  if (named === undefined) return null
  const attempt = events.filter(event => event.bookmark === named.bookmark && (event.n ?? -1) >= input.n)
  const settled = attempt.find(event => isVerdict(event.state))
  const now = settled ?? attempt.at(-1) ?? named
  const verdict =
    settled === undefined
      ? null
      : (historyRows({ events, limit: Number.MAX_SAFE_INTEGER, bookmark: named.bookmark }).rows.find(row => row.n === settled.n) ?? null)
  return {
    n: input.n,
    bookmark: named.bookmark,
    status: now.state,
    at: now.at,
    by: owners(events.filter(event => (event.n ?? -1) <= input.n)).get(named.bookmark) ?? null,
    verdict,
  }
}

/** The file one write leaves: the same lines, no trailing spaces, one newline after the last. */
const serializeQueue = (lines: ReadonlyArray<FleetLine>): string =>
  lines.length === 0 ? '' : `${lines.map(line => `${line.id} ${line.bookmark}`).join('\n')}\n`

/** The fleet queue's files as one boundary: the shell scripts own their shape, and this is the only reader of it. */
export const LandingQueueFiles = {
  parseQueue,
  parseLedger,
  parseLedgerReport,
  notes,
  queueEntries,
  historyRows,
  newestPushedSha,
  entryOf,
  serializeQueue,
  places,
  movedDetail,
}
