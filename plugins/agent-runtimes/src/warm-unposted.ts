import { defineOperation } from '@notrecode/kernel/operation'
import { Option, Schema } from 'effect'
import type { Spooled } from './keeper/client.ts'
import { SessionLines } from './session-lines.ts'

/**
 * Recovery for incident 2026-12-12-warm-unposted: a warm Claude Code session answered turns of its own (a background task
 * ended) that no run read, so they never reached the thread. Its keeper's spool still holds them, past the last line a
 * server acknowledged. A live keeper is woken; a spool whose keeper is gone (or a copy of one) is posted as it stands.
 */
const UnpostedResult = Schema.Struct({ seq: Schema.Int, preview: Schema.String })

const SessionUnposted = Schema.Struct({
  keeperId: Schema.String,
  /** The last session line a server acknowledged: a wake run started there reads what follows. */
  acked: Schema.Int,
  /** The session's CLI has ended (its spool holds the exit). */
  ended: Schema.Boolean,
  unposted: Schema.Array(UnpostedResult),
})

const spoolField = Schema.optionalKey(Schema.String).annotate({
  description: "A spool file (`session-….spool.jsonl`) to read instead of this server's keepers: a session whose keeper is gone, or a copy of its spool.",
})

export const agentExternalSessionsUnposted = defineOperation({
  id: 'agent.external.sessions.unposted',
  kind: 'query',
  exposure: ['admin'],
  description:
    "The answers each warm Claude Code session printed after the last line a server read: turns the CLI started on its own (a background task ended) that never reached the thread. Reads the keepers' spools, or the one `spool` file named; changes nothing. `agent.external.sessions.wake` posts them.",
  input: Schema.Struct({
    keeperId: Schema.optionalKey(Schema.String).annotate({ description: 'One session keeper (`session-…`); all of them when absent.' }),
    spool: spoolField,
  }),
  output: Schema.Array(SessionUnposted),
})

export const agentExternalSessionsWake = defineOperation({
  id: 'agent.external.sessions.wake',
  kind: 'mutation',
  exposure: ['admin'],
  description:
    "Posts a warm Claude Code session's unposted answers on its thread. A session whose keeper still runs gets a wake run from the last line a server read, which posts the next answer and follows the later ones; a keeper that is gone, an ended session or a `spool` file has each unposted answer posted as the agent's message, once, with no new model turn. Runs only when the person asked; without `confirm: true` it answers what it would do and changes nothing.",
  input: Schema.Struct({
    threadId: Schema.String,
    keeperId: Schema.optionalKey(Schema.String).annotate({ description: 'The session keeper (`session-…`); or name its `spool` file instead.' }),
    spool: spoolField,
    confirm: Schema.Boolean.annotate({ description: 'true posts (or starts the wake run); false previews it.' }),
  }),
  output: Schema.Struct({
    /** `wake` starts a run on a live keeper; `recover` posts the spool's answers as they stand. */
    mode: Schema.Literals(['wake', 'recover']),
    /** The wake run's id; null when recovering. */
    runId: Schema.NullOr(Schema.String),
    after: Schema.Int,
    unposted: Schema.Int,
    started: Schema.Boolean,
    /** Answers posted by this call when recovering (a repeat posts none twice). */
    recovered: Schema.Int,
    /** Why nothing was done, or what was left out, with the next step; null when all of it ran or would run. */
    reason: Schema.NullOr(Schema.String),
  }),
})

/** The operations `notre ops` lists for this plugin (`tooling/plugin-contracts`). */
export const warmUnpostedOperations = [agentExternalSessionsUnposted, agentExternalSessionsWake] as const

const decodeResult = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ type: Schema.Literal('result'), result: Schema.optionalKey(Schema.String), uuid: Schema.optionalKey(Schema.String) })),
)

const decodeAssistant = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      type: Schema.Literal('assistant'),
      uuid: Schema.optionalKey(Schema.String),
      parent_tool_use_id: Schema.optionalKey(Schema.NullOr(Schema.String)),
      message: Schema.Struct({
        model: Schema.optionalKey(Schema.String),
        content: Schema.Array(Schema.Struct({ type: Schema.String, text: Schema.optionalKey(Schema.String) })),
      }),
    }),
  ),
)

/** The results a spool holds past its last acknowledged line. */
const unpostedOf = (spool: Spooled): ReadonlyArray<typeof UnpostedResult.Type> =>
  spool.lines.flatMap(line => {
    if (line.seq <= spool.acked) return []
    const result = decodeResult(line.text)
    return Option.isSome(result) ? [{ seq: line.seq, preview: (result.value.result ?? '').slice(0, 160) }] : []
  })

interface RecoveredText {
  readonly seq: number
  readonly text: string
  readonly uuid?: string
  /** The call that started the subagent whose text this is: it belongs in that subagent's thread, never in the main one. */
  readonly parent?: string
}

/**
 * The texts recovery posts, one per line the CLI printed after the acknowledged one, as a turn that reads the session
 * posts them; the result's own text when its turn printed none. Text the CLI ended behind counts too. `seq` is the text's
 * own line, so two readers that leave out different lines still name each text alike and post it once, and `uuid` the id
 * the CLI gave that line: the next CLI of the session counts its lines from 1 again.
 *
 * The lines up to the mark are read too, though never posted: a result is left out when its answer was stored before the
 * mark. The keeper only ever adds to its file or removes it whole, so those lines are there.
 */
const recoveredOf = (spool: Spooled): ReadonlyArray<RecoveredText> => {
  const turns: Array<RecoveredText> = []
  let said = false
  const add = (text: RecoveredText) => {
    if (text.seq > spool.acked) turns.push(text)
  }
  for (const line of spool.lines) {
    const assistant = decodeAssistant(line.text)
    const named = (uuid: string | undefined) => (uuid === undefined ? {} : { uuid })
    const texts = Option.isNone(assistant)
      ? []
      : assistant.value.message.content.flatMap(block => (block.type === 'text' && block.text !== undefined && block.text.trim() !== '' ? [block.text] : []))
    if (texts.length > 0) {
      const { uuid, parent_tool_use_id: parent = null, message } = Option.getOrThrow(assistant)
      // The CLI's own notice (a spent plan, a refused account) is no answer: a turn that reads it posts nothing either.
      if (message.model !== '<synthetic>') add({ seq: line.seq, text: texts.join('\n\n'), ...named(uuid), ...(parent === null ? {} : { parent }) })
      // What a subagent said does not answer for the session.
      if (parent === null) said = true
    }
    const result = decodeResult(line.text)
    if (Option.isNone(result)) continue
    const text = result.value.result ?? ''
    if (!said && text.trim() !== '') add({ seq: line.seq, text, ...named(result.value.uuid) })
    said = false
  }
  return turns
}

const decodeTaskEnd = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      type: Schema.Literal('system'),
      subtype: Schema.Literal('task_notification'),
      task_id: Schema.String,
      status: Schema.String,
      summary: Schema.optionalKey(Schema.String),
    }),
  ),
)

/**
 * What woke the session past `after`, as a live wake turn reads it: the tasks the session saw end (a subagent's own
 * command ends inside that subagent and wakes nothing) and the first one's report, the turn's trigger.
 */
const wokenOf = (spool: Spooled, after: number) => {
  const subagentOwned = new Set<string>()
  const ended: Array<{ readonly taskId: string; readonly text: string }> = []
  for (const line of spool.lines) {
    const session = SessionLines.decode(line.text)
    if (
      Option.isSome(session) &&
      session.value.type === 'system' &&
      session.value.subtype === 'task_started' &&
      session.value.task_id !== undefined &&
      session.value.owned_by_subagent === true
    )
      subagentOwned.add(session.value.task_id)
    if (line.seq <= after) continue
    const end = decodeTaskEnd(line.text)
    if (Option.isSome(end) && !subagentOwned.has(end.value.task_id)) ended.push({ taskId: end.value.task_id, text: end.value.summary ?? end.value.status })
  }
  return { taskIds: ended.map(each => each.taskId), trigger: ended[0]?.text ?? null }
}

const spoolSuffix = '.spool.jsonl'

/** The keeper a spool file belongs to, from its name (`session-<id>.spool.jsonl`); None for any other file. */
const keeperIdOfSpool = (fileName: string): Option.Option<string> =>
  fileName.startsWith('session-') && fileName.endsWith(spoolSuffix) ? Option.some(fileName.slice(0, -spoolSuffix.length)) : Option.none()

/**
 * The place of a wake and of the run that shows its wait: the session, the keeper process of its CLI (`cli`) and the line
 * it starts after. The next CLI of the session counts from line 1 again, so without the process both would pass for ones
 * that already ran.
 */
export interface WakePlace {
  readonly keeperId: string
  /** Absent on a wake or a run left by a build that kept none. */
  readonly cli?: number | undefined
  readonly after: number
}
const placeOf = (wake: WakePlace, mark: string) => [wake.keeperId, ...(wake.cli === undefined ? [] : [wake.cli]), wake.after].join(mark)

/** A wake run's id: fixed by its place, so it never starts twice. */
const wakeRunIdOf = (wake: WakePlace) => `wake-${placeOf(wake, '-')}`

const wakeFileSuffix = '.wake.json'
/** The file a pending wake is written down in, and the place its name holds (None for another session's file). */
const wakeFileOf = (wake: WakePlace) => `${placeOf(wake, '.')}${wakeFileSuffix}`
const wakePlaceOf = (keeperId: string, name: string): Option.Option<WakePlace> => {
  if (!name.startsWith(`${keeperId}.`) || !name.endsWith(wakeFileSuffix)) return Option.none()
  const numbers = name
    .slice(keeperId.length + 1, -wakeFileSuffix.length)
    .split('.')
    .map(Number)
  const [first, second] = numbers
  if (first === undefined || numbers.length > 2 || !numbers.every(Number.isInteger)) return Option.none()

  return Option.some(second === undefined ? { keeperId, after: first } : { keeperId, cli: first, after: second })
}

/** The key a recovered answer is posted under, so a repeated recovery finds it instead of posting it twice. */
const recoveredKeyOf = (keeperId: string, answer: RecoveredText) =>
  ['recover', keeperId, answer.seq, ...(answer.uuid === undefined ? [] : [answer.uuid])].join(':')

/**
 * How a text posted from the spool is named. `once` is the name a turn reading the same line gives its message
 * (`process.ts` `position`), so whichever comes second stores nothing; absent when the keeper did not write its token.
 */
const postedAs = (keeperId: string, spool: Spooled, answer: RecoveredText) => ({
  key: recoveredKeyOf(keeperId, answer),
  once: spool.token === null ? undefined : `${keeperId}:${spool.token}:${String(answer.seq)}.0/${answer.parent === undefined ? 'parts' : 'subagent'}`,
})

/** Whether a run is one of this session's wakes, whichever line it reads from. */
const isWakeOf = (keeperId: string, runId: string) => runId.startsWith(`wake-${keeperId}-`)

/** Reading a warm session's spool for what no run read, and the ids its wake or recovery is keyed by. */
export const WarmSpool = { unpostedOf, recoveredOf, wokenOf, keeperIdOfSpool, placeOf, wakeRunIdOf, wakeFileOf, wakePlaceOf, isWakeOf, postedAs } as const
