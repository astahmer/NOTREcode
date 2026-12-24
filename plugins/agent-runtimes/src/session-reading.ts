import { Effect, Option } from 'effect'
import { KeeperClient, type SpooledLine } from './keeper/client.ts'
import { type SessionLine, SessionLines } from './session-lines.ts'

interface SessionSpool {
  readonly home: string
  /** The session's keeper. */
  readonly runId: string
}

/** What the lines a warm session printed before a turn say to that turn. */
export interface SessionReading {
  /** The lines that say which background tasks run. */
  readonly tasks: ReadonlyArray<{ readonly seq: number; readonly line: SessionLine }>
  /** The lines from the first one that names a message of the turn: the session took it already. */
  readonly own: ReadonlyArray<SpooledLine>
  /** Every message `own` names. */
  readonly taken: ReadonlySet<string>
  /** The last line a server acknowledged. */
  readonly acked: number
}

/**
 * Reads a warm session's spool once and decodes each line once, for all a turn that joins it asks; none without a spool.
 * `through` is the last line printed before the turn (all of them when absent). `onLine` also sees the ones after it.
 */
const read = Effect.fnUntraced(function* (
  input: SessionSpool & {
    /** The turn's messages. */
    readonly uuids: ReadonlyArray<string>
    readonly through?: number | undefined
    readonly onLine?: (line: SpooledLine, decoded: SessionLine | undefined) => void
  },
) {
  const through = input.through ?? Number.POSITIVE_INFINITY
  const tasks: Array<{ readonly seq: number; readonly line: SessionLine }> = []
  const own: Array<SpooledLine> = []
  const taken = new Set<string>()
  const end = yield* KeeperClient.scanSpool(input, line => {
    const decoded = Option.getOrUndefined(SessionLines.decode(line.text))
    input.onLine?.(line, decoded)
    if (line.seq > through) return
    // Thousands of system lines only say the CLI thinks: none of those is kept.
    if (decoded?.type === 'system' && (decoded.task_id !== undefined || decoded.tasks !== undefined)) tasks.push({ seq: line.seq, line: decoded })
    const named = decoded === undefined ? [] : SessionLines.named(decoded)
    if (own.length === 0 && !named.some(uuid => input.uuids.includes(uuid))) return
    own.push(line)
    for (const uuid of named) taken.add(uuid)
  })

  return Option.map(end, ({ acked }): SessionReading => ({ tasks, own, taken, acked }))
})

/**
 * Finds the messages the CLI gave back (`cancel_async_message`) and never got again: a server that ended in between left
 * them in no queue. One it got again is named on some line under its second name (`SessionLines.takenNow`).
 */
const withdrawals = () => {
  const open = new Set<string>()
  const settle = (text: string) => {
    for (const uuid of open) if (text.includes(SessionLines.takenNow(uuid))) open.delete(uuid)
  }

  return {
    see: (line: SpooledLine, decoded: SessionLine | undefined) => {
      const given = decoded === undefined ? undefined : SessionLines.givenBack(decoded)
      if (given !== undefined) open.add(given)
      settle(line.text)
    },
    /** The second name may also stand before the line that gave the message back: only then is the spool read again. */
    left: Effect.fnUntraced(function* (spool: SessionSpool) {
      if (open.size > 0) yield* KeeperClient.scanSpool(spool, line => settle(line.text))

      return [...open]
    }),
  }
}

/**
 * Finds, of the messages a turn is about to send, the ones this session had and did not answer because a person stopped
 * it. It sees each line `read` passes on, so the session's file is read once.
 */
const resends = (uuids: ReadonlyArray<string>) => {
  const last = new Map<string, 'sent' | 'given' | 'aborted' | 'answered'>()
  /** The names of these messages some line carries already. */
  const used = new Set<string>()
  const mark = (uuid: string, state: 'sent' | 'given' | 'aborted' | 'answered') => {
    if (uuids.includes(uuid)) last.set(uuid, state)
  }

  return {
    see: (line: SpooledLine, decoded: SessionLine | undefined) => {
      for (const uuid of uuids)
        if (line.text.includes(SessionLines.nameEnd(uuid))) for (const name of SessionLines.names(uuid)) if (line.text.includes(name)) used.add(name)
      if (decoded === undefined) return
      const given = SessionLines.givenBack(decoded)
      if (given !== undefined) mark(SessionLines.ownId(given), 'given')
      if (decoded.type === 'command_lifecycle' && (decoded.state === 'queued' || decoded.state === 'started')) mark(decoded.command_uuid, 'sent')
      if (decoded.type === 'result') for (const uuid of SessionLines.named(decoded)) mark(uuid, SessionLines.aborted(decoded) ? 'aborted' : 'answered')
    },
    /**
     * `renamed` go out again, each under the first name the CLI did not read yet: the CLI gave them back, or they are all
     * this turn has to ask. `over` do not: the turn they were in was stopped, and this turn brings another message.
     * Neither is waited for, so the turn's own lines start at the first one that names another of its messages.
     */
    settle: (reading: SessionReading) => {
      const are = (state: 'given' | 'aborted') => uuids.filter(uuid => last.get(uuid) === state)
      const others = uuids.some(uuid => !['aborted', 'answered'].includes(last.get(uuid) ?? 'new'))
      const again = others ? are('given') : are('aborted')
      const over = others ? are('aborted') : []
      const renamed = new Map(again.map(uuid => [uuid, SessionLines.names(uuid).find(name => !used.has(name)) ?? uuid]))
      if (again.length === 0 && over.length === 0) return { reading, renamed, over }
      const awaited = uuids.filter(uuid => !renamed.has(uuid) && !over.includes(uuid))
      const first = reading.own.findIndex(line => SessionLines.uuidsNamed(line.text).some(uuid => awaited.includes(uuid)))
      const own = first < 0 ? [] : reading.own.slice(first)
      const taken = new Set(own.flatMap(line => SessionLines.uuidsNamed(line.text)).filter(uuid => !renamed.has(uuid)))

      return { reading: { ...reading, own, taken }, renamed, over }
    },
  }
}

export const SessionReadings = { read, withdrawals, resends } as const
