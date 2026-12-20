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
    "Posts a warm Claude Code session's unposted answers on its thread. A session whose keeper still runs gets a wake run from the last line a server read, which posts the next answer and follows the later ones; a keeper that is gone, an ended session or a `spool` file has each unposted answer posted as the agent's message, once, with no new model turn. Runs only when the user asked; without `confirm: true` it answers what it would do and changes nothing.",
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
    /** Why nothing was done, with the next step; null when it ran or would run. */
    reason: Schema.NullOr(Schema.String),
  }),
})

/** The operations `notre ops` lists for this plugin (`tooling/plugin-contracts`). */
export const warmUnpostedOperations = [agentExternalSessionsUnposted, agentExternalSessionsWake] as const

const decodeResult = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ type: Schema.Literal('result'), result: Schema.optionalKey(Schema.String) })),
)

const decodeAssistant = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      type: Schema.Literal('assistant'),
      message: Schema.Struct({ content: Schema.Array(Schema.Struct({ type: Schema.String, text: Schema.optionalKey(Schema.String) })) }),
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

/**
 * Each unposted turn as the message recovery posts: the assistant text the CLI printed after the acknowledged line, up to
 * and including its result, or the result's own text when the turn printed none. `seq` is the result's line.
 */
const recoveredOf = (spool: Spooled): ReadonlyArray<{ readonly seq: number; readonly text: string }> => {
  const turns: Array<{ readonly seq: number; readonly text: string }> = []
  let texts: Array<string> = []
  for (const line of spool.lines) {
    if (line.seq <= spool.acked) continue
    const assistant = decodeAssistant(line.text)
    if (Option.isSome(assistant))
      texts.push(
        ...assistant.value.message.content.flatMap(block =>
          block.type === 'text' && block.text !== undefined && block.text.trim() !== '' ? [block.text] : [],
        ),
      )
    const result = decodeResult(line.text)
    if (Option.isNone(result)) continue
    const text = texts.length > 0 ? texts.join('\n\n') : (result.value.result ?? '')
    if (text.trim() !== '') turns.push({ seq: line.seq, text })
    texts = []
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

/** A wake run's id: fixed by the session line it starts after, so it never starts twice. */
const wakeRunIdOf = (wake: { readonly keeperId: string; readonly after: number }) => `wake-${wake.keeperId}-${String(wake.after)}`

/** The key a recovered answer is posted under, so a repeated recovery finds it instead of posting it twice. */
const recoveredKeyOf = (answer: { readonly keeperId: string; readonly seq: number }) => `recover:${answer.keeperId}:${String(answer.seq)}`

/** Reading a warm session's spool for what no run read, and the ids its wake or recovery is keyed by. */
export const WarmSpool = { unpostedOf, recoveredOf, wokenOf, keeperIdOfSpool, wakeRunIdOf, recoveredKeyOf } as const
