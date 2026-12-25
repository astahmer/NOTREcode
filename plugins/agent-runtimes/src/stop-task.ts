import { AgentLoopFailure } from '@notrecode/agent-loop/contracts'
import { Deferred, Effect, Option, Stream } from 'effect'
import { ClaudeSessions, unknownRequest } from './claude-session.ts'
import { KeeperClient } from './keeper/client.ts'
import { decodeKeeperFrame, encodeClientFrame, type KeeperRecord, socketLines } from './keeper/wire.ts'
import { SessionLines } from './session-lines.ts'

/**
 * What a request to stop one background command did: it `stopped`, it had `ended` by itself, its CLI is too old to know
 * the request (`unsupported`), or nothing said that it ended (`unanswered`), so it may still run.
 */
interface StopOutcome {
  readonly did: 'stopped' | 'ended' | 'unsupported' | 'unanswered'
  /** What Claude Code calls the command. */
  readonly name: string
}

/** What the lines said so far: the task the call started, the stop sent for it, and how it ended. */
interface Seen {
  task?: { readonly id: string; readonly name: string }
  end?: StopOutcome['did']
  asked?: string
}

/** Claude Code ends a command about 5 ms after the request (2.1.354, recorded); a long session is read to its end first. */
const answersWithin = '5 seconds'

/** Reads one session's lines for the task the call `callId` started, asks for its stop, and waits for that task's own end line. */
const inSession = Effect.fn('background task stop')(function* (input: {
  readonly record: KeeperRecord
  readonly callId: string
  /** Writes through the turn that holds the session's stdin; the keeper takes no line from another connection meanwhile. */
  readonly write: ((text: string) => Effect.Effect<void>) | undefined
}) {
  const seen: Seen = {}
  /** The lines printed before this connection; past them, the session is read to now. */
  let printed: number | undefined
  const { dialKeeper } = yield* Effect.promise(() => import('./keeper/node.ts'))
  const read = Effect.scoped(
    Effect.gen(function* () {
      const conn = yield* socketLines(yield* dialKeeper(input.record.port))
      const over = yield* Deferred.make<void>()
      const observe = (text: string) => {
        const line = SessionLines.decode(text)
        if (Option.isNone(line)) return
        if (line.value.type === 'control_response') {
          const { request_id, error } = line.value.response
          if (request_id === seen.asked && error?.startsWith(unknownRequest) === true) seen.end = 'unsupported'
          return
        }
        if (line.value.type !== 'system' || line.value.task_id === undefined) return
        const { subtype, task_id, tool_use_id, description, status } = line.value
        if (subtype === 'task_started' && tool_use_id === input.callId) seen.task = { id: task_id, name: description ?? '' }
        if (subtype === 'task_notification' && task_id === seen.task?.id) seen.end = seen.asked !== undefined && status === 'stopped' ? 'stopped' : 'ended'
      }
      const ask = Effect.suspend(() => {
        if (seen.asked !== undefined || seen.end !== undefined || seen.task === undefined) return Effect.void
        seen.asked = ClaudeSessions.newRequestId()
        const text = ClaudeSessions.stopTaskInput({ requestId: seen.asked, taskId: seen.task.id })

        return Effect.andThen(conn.write(encodeClientFrame({ _tag: 'Write', text })), input.write?.(text) ?? Effect.void)
      })
      // Reading opens the connection: it starts before the first write.
      yield* conn.lines.pipe(
        Stream.map(line => decodeKeeperFrame(line)),
        Stream.runForEach(frame =>
          Effect.gen(function* () {
            if (Option.isNone(frame)) return
            if (frame.value._tag === 'Welcome') printed = frame.value.printed
            if (frame.value._tag === 'Line') observe(frame.value.text)
            if (frame.value._tag === 'Exit') seen.end ??= 'ended'
            const readAll = printed !== undefined && (printed === 0 || (frame.value._tag === 'Line' && frame.value.seq >= printed))
            if (readAll) yield* Effect.forkScoped(ask)
            if (seen.end !== undefined || (readAll && seen.task === undefined)) yield* Deferred.succeed(over, undefined)
          }),
        ),
        Effect.ensuring(Deferred.succeed(over, undefined)),
        Effect.forkScoped,
      )
      yield* conn.write(encodeClientFrame({ _tag: 'Hello', token: input.record.token, after: 0, control: false, pid: process.pid }))
      yield* Deferred.await(over)
    }),
  )
  yield* read.pipe(
    Effect.timeout(answersWithin),
    Effect.catchCause(cause => Effect.logDebug('a session did not say whether its background command stopped', { cause })),
  )

  return Option.map(Option.fromUndefinedOr(seen.task), (task): StopOutcome => ({ did: seen.end ?? 'unanswered', name: task.name }))
})

/** Stops the background command a call of this thread started in Claude Code; none when no live session of the thread knows that call. */
const stop = Effect.fn('claude background command stop')(function* (input: { readonly home: string; readonly threadId: string; readonly callId: string }) {
  const records = yield* Effect.forEach(yield* ClaudeSessions.sessionIds(input.home), runId => KeeperClient.find({ home: input.home, runId }))
  const write = ClaudeSessions.liveTurnOf(input.threadId, '')?.turn.write
  const outcomes = yield* Effect.forEach(
    records.flatMap(record => (Option.isSome(record) && record.value.threadId === input.threadId ? [record.value] : [])),
    record => inSession({ record, callId: input.callId, write }),
  )

  return Option.flatten(Option.fromUndefinedOr(outcomes.find(Option.isSome)))
})

/** The outcome in the words the page shows; a command that still runs, or may, is a failure, which the page says out loud. */
const said = (outcome: StopOutcome): Effect.Effect<{ readonly stopped: boolean; readonly text: string }, AgentLoopFailure> => {
  const name = outcome.name === '' ? 'The background command' : outcome.name
  if (outcome.did === 'stopped') return Effect.succeed({ stopped: true, text: `Stopped ${outcome.name === '' ? 'the background command' : outcome.name}.` })
  if (outcome.did === 'ended') return Effect.succeed({ stopped: false, text: `${name} had already ended.` })
  if (outcome.did === 'unsupported')
    return Effect.fail(
      new AgentLoopFailure({
        message: `${name} still runs: the installed Claude Code is too old to stop one command.`,
        hint: 'Run `notre harness update`, or press Force stop during a turn to end them all.',
      }),
    )
  return Effect.fail(
    new AgentLoopFailure({
      message: `${name} may still run: Claude Code did not say that it ended.`,
      hint: 'Press Stop again, or press Force stop during a turn to end them all.',
    }),
  )
}

export const StopTask = { stop, said }
