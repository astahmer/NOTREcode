import { holdTranscript } from './transcript-files.ts'
import { ChildProcessSpawner } from 'effect/process'
import { deliveryUncertain } from '@notrecode/agent-loop/delivery-uncertain'
import { type InvokeError } from '@notrecode/kernel/errors'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { makeOscScanner, type TerminalNotification } from '@notrecode/inbox/osc'
import { shellEnvironment } from '@notrecode/tools-core/contracts'
import { ApprovalModes, type ApprovalMode } from '@notrecode/runtime-contracts/approvals'
import { CommandText } from '@notrecode/runtime-contracts/command-text'
import { Secrets } from '@notrecode/runtime-contracts/secrets'
import { Host, LaunchPriority } from '@notrecode/host'
import {
  Cause,
  Clock,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  type FileSystem,
  Option,
  type Path,
  PlatformError,
  Queue,
  Record,
  Redacted,
  Ref,
  Schema,
  type Scope,
  Stream,
} from 'effect'
import type { ExternalEvent } from '@notrecode/agent-runtime-contracts/events'
import {
  type ExternalImage,
  type ExternalPermissionAsk,
  type ExternalPermissionPrompt,
  type ExternalProtocol,
  type ExternalProtocolArgs,
  type ExternalToolList,
  type McpGatewayServer,
  PermissionAnswers,
} from '@notrecode/agent-runtime-contracts/protocol'
import { ExternalAgentFailure } from '@notrecode/agent-runtime-contracts/turn'
import type { ReasoningEffort } from '@notrecode/runtime-contracts/reasoning-effort'
import { vibeProtocolId } from '@notrecode/agent-runtime-contracts/ids'
import { makeToolGroups } from './keeper/tool-groups.ts'
import { KeeperClient, type Spooled } from './keeper/client.ts'
import { LogNotice } from './keeper/log-notice.ts'
import { LeftoverWork } from './leftover-work.ts'
import { type SessionLine, SessionLines } from './session-lines.ts'
import { type SessionReading, SessionReadings } from './session-reading.ts'
import { ClaudeSessions, type CommandMovement, type StartLock, unknownRequest } from './claude-session.ts'
import { KeeperTurns } from './keeper/turns.ts'
import { type HeldBy, readingHold } from './reading-hold.ts'
import type { KeeperRecord } from './keeper/wire.ts'
import type { OpenAsk } from './keeper/open-asks.ts'
import { terminalEvents } from './protocol-commandcode.ts'
import { readableEvents } from './readable-events.ts'
import { vcsStoreDirs } from './vcs-store.ts'

/** stderr kept for the run's reason line: enough for the CLI's own error, never the whole transcript. */
const stderrLines = 20

/** How long a wake turn waits for the CLI to start its own turn, with no new line from it, before it settles without an answer. */
const defaultWakeIdleMs = 10 * 60_000
/** How long a wake turn that answered a message waits for the CLI's own turn: a report held behind that answer starts at once. */
const answeredWakeIdleMs = 5_000

const tail = (lines: ReadonlyArray<string>) => lines.slice(-stderrLines).join('\n')

/** A CLI this runtime started: how to stop it, and its process id on this machine. */
export interface StartedCli {
  readonly kill: Effect.Effect<void>
  readonly pid: number | null
  /** A keeper owns the CLI: it outlives this server, so no ledger may stop it at the next boot. */
  readonly kept?: boolean | undefined
  /**
   * Ends the turn and leaves the CLI up: it ends the command of its running step itself, and its background commands go
   * on. Absent for a CLI that reads no such request, which only `kill` stops.
   */
  readonly interrupt?: Effect.Effect<void> | undefined
  /** What the CLI says runs in the background now: `kill` ends these too. */
  readonly background?: (() => ReadonlyArray<BackgroundTask>) | undefined
}

/** A background task as its CLI names it. `command`: a shell command, not a subagent or another kind of work. */
export interface BackgroundTask {
  readonly name: string
  readonly command: boolean
}

/** Runs the CLI under a keeper (`keeper/`): a server handing its port over then detaches from the turn instead of ending it. */
export interface KeeperOptions {
  readonly home: string
  readonly runId: string
  readonly account: string | null
  /** Directories made for this CLI that the keeper removes once it ended (pictures, an instructions scope). */
  readonly cleanup: ReadonlyArray<string>
  readonly attachTimeoutMs: number
  /** The longest this turn takes to notice that its keeper died. */
  readonly lostMs?: number | undefined
  /** How long the CLI may wait for a command its agent left running before the keeper stops it; 0 or absent has no limit. */
  readonly leftoverWaitMs?: number | undefined
  /** The native keeper to start for this turn; the built-in one starts without it, or when it does not start. */
  readonly program?: string | undefined
  /** The keeper a previous server left for this run: re-attach to it instead of starting a CLI. */
  readonly existing?: KeeperRecord | undefined
  /** The spool a keeper that is gone left for this run: settle the turn from it instead of starting a CLI. */
  readonly spooled?: Spooled | undefined
  /**
   * Commits that this turn's CLI may start, before the keeper is told to start it: a turn whose record holds no launch
   * never ran a CLI. Absent: the CLI starts without a record.
   */
  readonly authorize?: Effect.Effect<void, ExternalAgentFailure> | undefined
  /**
   * Whether another process drives this run now: a turn cut for that reason leaves its CLI running for the new drive.
   * Absent: nobody else can.
   */
  readonly takenOver?: Effect.Effect<boolean> | undefined
  /** The thread of a one-turn CLI whose own server runs beside it (`ExternalProtocol.steerServer`): messages join its turn. */
  readonly steers?:
    | {
        readonly threadId: string
        readonly posted?: ReadonlyArray<string> | undefined
        /** The messages that joined the turn and that its CLI ended without reading. */
        readonly onUnread: (uuids: ReadonlyArray<string>) => Effect.Effect<void>
      }
    | undefined
  /**
   * Asked once this turn is known to start a CLI of its own, never when it joins one that runs: brings the session it
   * resumes to the account it starts on. False when that failed: nothing starts, and the result says `notCarried`.
   */
  readonly beforeStart?: Effect.Effect<boolean> | undefined
  /** Run the turn on the thread's warm session (`agent-runtimes.claudeSessions`) instead of a CLI of its own. */
  readonly session?: WarmSession | undefined
}

/**
 * A turn on a warm session: the thread it belongs to (with the CLI's arguments, its identity), each
 * pending message as its own line named by its id, and the session's limits.
 */
interface WarmSession {
  readonly threadId: string
  readonly messages: ReadonlyArray<{ readonly uuid: string; readonly text: string; readonly images: ReadonlyArray<ExternalImage> }>
  readonly idleMs: number
  readonly backgroundPinMs: number
  readonly unansweredMs: number
  /** Idle sessions kept warm under this home at most: over it, the least recently used idle one stops first. */
  readonly maxWarmIdle: number
  /** A wake turn: no message, it reads the session `keeperId` printed after line `after`, up to its next result. */
  readonly wake?: { readonly keeperId: string; readonly after: number; readonly armedBy?: string | undefined } | undefined
  /**
   * The turn leaves a session that may still print: what it says from line `after` on is read by a wake. `taskIds` are the
   * background tasks of its CLI that still run, none when it only idles.
   */
  readonly onBackground?:
    | ((at: {
        readonly keeperId: string
        /** The keeper process of its CLI. */
        readonly cli: number
        readonly after: number
        readonly taskIds: ReadonlyArray<string>
        readonly names: ReadonlyArray<string>
        /** The file each task's output goes to, by task id, where the CLI said it. */
        readonly outputs: Readonly<Record<string, string>>
      }) => Effect.Effect<void>)
    | undefined
  /** Hears each line that may start, name or end a background command, a subagent's included. */
  readonly onTaskLine?: ((line: SessionLine) => void) | undefined
  /** Stores what the session's last keeper, which is gone, printed and no turn stored: its file is about to be removed. False when it could not. */
  readonly storeLeft?: ((at: { readonly keeperId: string; readonly through?: number | undefined }) => Effect.Effect<boolean>) | undefined
  /** The messages that joined the turn and that a Stop took back before the CLI read them. */
  readonly onUnread?: ((uuids: ReadonlyArray<string>) => Effect.Effect<void>) | undefined
  /** The background tasks a wake turn saw end (`task_notification`), by task id. */
  readonly onTasks?: ((taskIds: ReadonlyArray<string>) => Effect.Effect<void>) | undefined
  /**
   * Records where this turn starts in the session's lines, before its messages are written (S11): a drive that resumes
   * the run reads it from there.
   */
  readonly onStart?: ((at: WarmStart) => Effect.Effect<void>) | undefined
  /** How long a wake turn waits, with nothing new from a CLI that started no turn of its own. Default 10 min. */
  readonly wakeIdleMs?: number | undefined
  /**
   * The keeper of the session whose CLI ended by itself under this turn (`CutTurn`): this attempt resumes that session on
   * a new keeper of the same name, once. `wake` when the cut turn was a wake: a live turn of the session takes its place.
   */
  readonly cut?: (CutTurn['keeper'] & { readonly wake?: { readonly armedBy?: string | undefined } | undefined }) | undefined
  /** The turn sends an earlier turn's input again: a message the resumed session already holds gets one continuation. */
  readonly asksAgain?: boolean | undefined
  /** A drive resuming this run after its server died: read the turn from where `onStart` recorded, write nothing. */
  readonly resume?: WarmStart | undefined
  /**
   * With `resume`: everything this run did for the lines before this one is stored (`lastStoredLine`). They only rebuild
   * the turn's state. Absent when that is not certain: every line from the start is applied again.
   */
  readonly finishedBefore?: number | undefined
  /**
   * The thread's start lock, for a drive that read the session before this turn looks for it: held since before that
   * read, so no other turn of the thread runs between the two. Absent: this turn takes its own.
   */
  readonly starting?: StartLock | undefined
  /** With `resume`: what the drive already read of the session `token` printed. Taken once, so the turn does not keep it. */
  readonly takeReading?: (() => { readonly token: string; readonly reading: SessionReading } | undefined) | undefined
  /** The messages the CLI gave back to the server before this one, which ended before it sent them again. */
  readonly withdrawn?: ReadonlyArray<{ readonly uuid: string; readonly text: string }> | undefined
  /** This turn settled from the spool of a session whose keeper is gone: removes it once no other turn needs it. */
  readonly releaseSpool?: Effect.Effect<void> | undefined
  /**
   * The live session runs on `account`, not the one this turn leased: true when that account may still take the turn
   * (it then runs there, and its usage is counted there), false when the session must make way for a fresh one.
   */
  readonly adopt?: ((account: string | null) => Effect.Effect<boolean>) | undefined
}

/**
 * A warm session's turn whose CLI ended by itself before its result line: the CLI session to resume, and the messages it
 * did not answer. A wake turn has none: it asks the session to go on with the turn the CLI had started.
 */
export interface CutTurn {
  /** The session's keeper whose CLI ended: another turn may have started a new one under its name since. */
  readonly keeper: { readonly runId: string; readonly token: string }
  readonly sessionId: string
  readonly uuids: ReadonlyArray<string>
}

interface WarmStart {
  readonly keeperId: string
  readonly after: number
  readonly uuids: ReadonlyArray<string>
  /** The turn already resumed its session once, after its keeper died unanswered: a second loss leaves it uncertain. */
  readonly retry?: boolean | undefined
}

/** How long a person who takes a message now waits for the CLI's answer before the page says it is slow; it answers in 10 ms. */
const takeAnswerWithin = '3 seconds'

/**
 * Where each message a warm turn wrote is: started by the CLI (`delivered`) and answered by a result (`applied`). The
 * turn settles once every message it wrote, its own and the steers that joined it, is answered.
 */
/**
 * What a recovered turn writes when its resumed session already holds the turn's message: the CLI read it before it
 * died, so sending it again would be dropped, and a fresh copy would ask twice.
 */
export const heldContinuation =
  'You were stopped before you finished. Your last tool call may already have run: check its effect before you do it again. Then continue from where you stopped.'

export const makeTracker = Effect.fn('claude session tracker')(function* (
  uuids: ReadonlyArray<string>,
  wake: boolean,
  onTaskLine?: (line: SessionLine) => void,
) {
  const tracked = new Map<string, { readonly delivered: Deferred.Deferred<void>; readonly applied: Deferred.Deferred<void> }>()
  /**
   * The session's background tasks still running, wherever they started, and the ones this turn saw end. A turn that
   * counted only the tasks it saw start armed no wake for an earlier turn's tasks, and the CLI's own turns for them went
   * unposted (incident 2026-12-12-warm-unposted).
   */
  /** Each with what its start line says it is; the line that lists them all may leave that out. */
  const running = new Map<string, { readonly name: string | undefined; readonly command: boolean }>()
  /** The file each command's output goes to, as the answer to its call says. */
  const outputs = new Map<string, string>()
  const noteOutputs = (line: SessionLine) => {
    for (const { taskId, file } of SessionLines.outputsNamed(line)) outputs.set(taskId, file)
  }
  const ended: Array<string> = []
  /** Messages the CLI completed without starting a turn: its resumed session already held them, so no result answers them. */
  const held: Array<string> = []
  /**
   * A recovered turn answers a held message with one continuation instead of failing: the CLI read the message before it
   * died, so the turn asks it to go on, and waits for that answer.
   */
  let continueHeld: ((uuid: string) => Effect.Effect<void>) | undefined
  let continued = false
  /**
   * Tasks a subagent started for itself (its own commands, `owned_by_subagent`): the subagent reads their end, so they
   * neither keep the session's turn waiting nor wake it (owner 2026-12-14: a subagent's Bash woke the parent, whose wake
   * turn then read "Working" for minutes with nothing to answer).
   */
  const subagentOwned = new Set<string>()
  /** Applies a line's effect on the running tasks; `background_tasks_changed` lists them all (claude 2.1.332, recorded). */
  const countTasks = (line: {
    readonly subtype: string
    readonly task_id?: string
    readonly description?: string
    readonly task_type?: string
    readonly tasks?: ReadonlyArray<{ readonly task_id: string; readonly description?: string; readonly task_type?: string }>
    readonly owned_by_subagent?: boolean
  }) => {
    const known = new Map(running)
    const named = (task: { readonly task_id: string; readonly description?: string; readonly task_type?: string }) => ({
      name: task.description ?? known.get(task.task_id)?.name,
      command: task.task_type === undefined ? known.get(task.task_id)?.command === true : task.task_type === 'local_bash',
    })
    if (line.subtype === 'background_tasks_changed' && line.tasks !== undefined) {
      running.clear()
      for (const task of line.tasks) if (!subagentOwned.has(task.task_id)) running.set(task.task_id, named(task))
    }
    if (line.task_id !== undefined && line.subtype === 'task_started' && line.owned_by_subagent === true) subagentOwned.add(line.task_id)
    if (line.task_id !== undefined && line.subtype === 'task_started' && line.owned_by_subagent !== true)
      running.set(line.task_id, named({ ...line, task_id: line.task_id }))
    if (line.task_id !== undefined && line.subtype === 'task_notification') running.delete(line.task_id)
  }
  /** The session's lines before this turn read any: they say which tasks already run. */
  const seed = (lines: ReadonlyArray<SessionLine>) => {
    for (const line of lines) {
      if (line.type === 'system') countTasks(line)
      noteOutputs(line)
      onTaskLine?.(line)
    }
  }
  /** Adds a message synchronously, so no line can settle the turn between the check and the add. */
  const expectNow = (uuid: string) => {
    const known = tracked.get(uuid)
    if (known !== undefined) return known
    const entry = { delivered: Deferred.makeUnsafe<void>(), applied: Deferred.makeUnsafe<void>() }

    tracked.set(uuid, entry)
    return entry
  }
  yield* Effect.sync(() => {
    for (const uuid of uuids) expectNow(uuid)
  })
  /** The messages the CLI started, and those it completed, since its last result. */
  const startedNow = new Set<string>()
  const completed = new Set<string>()
  /** The messages the CLI started before a result that ended its turn normally without naming them. */
  const leftOut = new Set<string>()
  /** The messages the turn itself sends; a steer is known as sent by the line it keeps. */
  const written = new Set(uuids)
  /** The line that sends each unread message again, should a person take it now. */
  const lines = new Map<string, string>()
  /** The withdrawals the CLI has not answered yet, by request: true once it gave the message back. */
  const withdrawals = new Map<string, { readonly uuid: string; readonly answer: Deferred.Deferred<'withdrawn' | 'read' | 'unsupported'> }>()
  /** The messages the CLI gave back and did not get again yet. */
  const withdrawn = new Set<string>()
  /** The name each message was last sent under, when it is not its own. */
  const names = new Map<string, string>()
  /** The interrupt of the Stop a person pressed, once it is asked. */
  let stopId: string | undefined
  /** Whether the CLI answered that interrupt. */
  let stopAnswered = false
  /** The messages the Stop asked the CLI to give back, by request. */
  const takeBacks = new Map<string, string>()
  /** The messages a Stop took out of this turn before the CLI read them. */
  const givenBack: Array<string> = []
  const giveBack = (uuid: string) => {
    if (tracked.delete(uuid)) givenBack.push(uuid)
    lines.delete(uuid)
    withdrawn.delete(uuid)
  }
  /** The asks to move the running command the CLI has not answered yet, by request, and whether one moved since. */
  const moves = new Map<string, { moved: boolean; readonly answer: Deferred.Deferred<CommandMovement> }>()
  /** Whether a wake turn read the result of the CLI's own turn. */
  let woken = false
  /** Whether the CLI is in a turn: it started one, or printed an answer of its own, and its result did not come yet. */
  let working = false
  /** Whether the CLI answers a message of another turn under this wake turn (`observe`). */
  let foreign = false
  /** The message of another turn the CLI started and did not answer yet, as far as this wake turn read. */
  let othersMessage: string | undefined
  /** Whether lines printed before this turn attached are still to come. */
  let behind = false
  /** Set once a line settled the turn: nothing it reads afterwards answers a message, so no steer may join it. */
  let closed = false
  /** Steers that joined but whose message is not posted yet: the turn does not settle while one is pending. */
  let reserving = 0
  let reserved = Deferred.makeUnsafe<void>()
  /**
   * A steer joins the turn before it posts its message: the turn then waits for that message's answer, or the steer is
   * refused (none) because the turn already settled and reads no more lines (incident 2026-12-14: a steer posted while
   * the turn settled was written to a CLI nobody followed). `expect` adds the posted message; `release` leaves it
   * unposted. Both end the reservation, once.
   */
  const reserve = Effect.sync(() => {
    if (closed || stopId !== undefined) return Option.none()
    if (reserving === 0) reserved = Deferred.makeUnsafe<void>()
    reserving += 1
    let ended = false
    const end = () => {
      if (ended) return
      ended = true
      reserving -= 1
      if (reserving === 0) Deferred.doneUnsafe(reserved, Effect.void)
    }
    return Option.some({
      expect: (uuid: string) =>
        Effect.sync(() => {
          const entry = expectNow(uuid)
          // Posted while the person stopped the turn: it is never written, and waits for the next one.
          if (stopId !== undefined) giveBack(uuid)
          end()
          return entry
        }),
      release: Effect.sync(end),
    })
  })
  /** Whether every message is answered and no steer is still posting; waits for those before it settles the turn. */
  const settles: Effect.Effect<boolean> = Effect.suspend(() => {
    if (![...tracked.values()].every(entry => Deferred.isDoneUnsafe(entry.applied))) return Effect.succeed(false)
    if (reserving > 0) return Effect.andThen(Deferred.await(reserved), settles)
    closed = true
    return Effect.succeed(true)
  })

  /** Counts the messages the CLI read as answered, where no result will name them. */
  const applyRead = (over: (uuid: string) => boolean) =>
    Effect.sync(() => {
      for (const [uuid, entry] of tracked) if (Deferred.isDoneUnsafe(entry.delivered) && over(uuid)) Deferred.doneUnsafe(entry.applied, Effect.void)
    })

  /** Moves the messages a line names; true once every tracked message has its result. */
  const readLine = (text: string) =>
    Effect.gen(function* () {
      const line = SessionLines.decode(text)
      if (Option.isNone(line)) return false
      if (line.value.type === 'system') {
        countTasks(line.value)
        onTaskLine?.(line.value)
        if (line.value.subtype === 'init') working = true
        const task = line.value.task_id
        // Printed before the answer to the ask that moved it (claude 2.1.354, recorded).
        if (task !== undefined && line.value.patch?.is_backgrounded === true && !subagentOwned.has(task)) for (const move of moves.values()) move.moved = true
        if (task !== undefined && line.value.subtype === 'task_notification' && !subagentOwned.has(task)) ended.push(task)
        return false
      }
      if (line.value.type === 'user') {
        noteOutputs(line.value)
        onTaskLine?.(line.value)
        return false
      }
      if (line.value.type === 'control_response') {
        const { request_id, subtype, response, error } = line.value.response
        const move = moves.get(request_id)
        moves.delete(request_id)
        if (move !== undefined)
          yield* Deferred.succeed(
            move.answer,
            subtype === 'success' && move.moved ? 'moved' : error?.startsWith(unknownRequest) === true ? 'unsupported' : 'nothing',
          )
        const asked = withdrawals.get(request_id)
        withdrawals.delete(request_id)
        const cancelled = subtype === 'success' && response?.cancelled === true
        if (asked !== undefined) {
          if (cancelled) withdrawn.add(asked.uuid)
          if (cancelled && stopId !== undefined) giveBack(asked.uuid)
          yield* Deferred.succeed(asked.answer, subtype !== 'success' ? 'unsupported' : cancelled ? 'withdrawn' : 'read')
        }
        const takenBack = takeBacks.get(request_id)
        takeBacks.delete(request_id)
        if (takenBack !== undefined && cancelled) giveBack(takenBack)
        if (request_id === stopId) stopAnswered = true
        // Answered with no turn running: no result follows, so the answer itself ends this turn. A message may also be given
        // back only after the interrupted turn's result, and is then the last thing this turn waits for.
        if (!stopAnswered || working) return false
        // Nor does a result follow for a message read before the last one: that result left it out.
        yield* applyRead(uuid => !startedNow.has(uuid))
        return yield* settles
      }
      if (line.value.type === 'command_lifecycle') {
        // A steer still posting is about to name its message: this may be it.
        if (wake && line.value.state === 'started' && !tracked.has(line.value.command_uuid) && reserving > 0) yield* Deferred.await(reserved)
        const entry = tracked.get(line.value.command_uuid)
        // The CLI answers a message no steer of this wake turn sent: the turn that sent it, in this server or another,
        // reads the session from here on and arms the wake for the tasks still running. A wake that stayed recorded that
        // turn's calls as its own, and stayed open for as long as messages came (runs …-10144 and …-10151, 2026-12-24).
        if (wake && entry === undefined && line.value.state === 'started') othersMessage = line.value.command_uuid
        if (line.value.state === 'completed' && line.value.command_uuid === othersMessage) othersMessage = undefined
        if (line.value.state === 'started') {
          lines.delete(line.value.command_uuid)
          startedNow.add(line.value.command_uuid)
        }
        if (entry !== undefined && line.value.state === 'completed' && Deferred.isDoneUnsafe(entry.delivered)) {
          completed.add(line.value.command_uuid)
          // Completed only after the result that left it out: no other one names it.
          if (leftOut.has(line.value.command_uuid) && !Deferred.isDoneUnsafe(entry.applied)) {
            yield* Deferred.succeed(entry.applied, undefined)
            return yield* settles
          }
        }
        if (entry !== undefined && line.value.state === 'started') yield* Deferred.succeed(entry.delivered, undefined)
        // A resumed claude completes a message its session already holds without a turn (resume-same-uuid.ndjson, claude
        // 2.1.332): twelve retried turns waited on it for hours (2026-12-19 18:17), their sessions held answering.
        if (entry === undefined || line.value.state !== 'completed' || Deferred.isDoneUnsafe(entry.delivered)) return false
        if (continueHeld === undefined) held.push(line.value.command_uuid)
        else if (!continued) {
          continued = true
          const continuation = globalThis.crypto.randomUUID()
          written.add(continuation)
          expectNow(continuation)
          yield* continueHeld(continuation)
        }
        yield* Deferred.succeed(entry.delivered, undefined)
        yield* Deferred.succeed(entry.applied, undefined)
        return yield* settles
      }
      if (line.value.type === 'assistant') {
        // A subagent works on between the session's turns.
        if (line.value.parent_tool_use_id == null) working = true
        return false
      }
      working = false
      // A wake turn ends at the result of the CLI's own next turn, which answers no message (claude 2.1.332, recorded).
      if (wake && line.value.user_message_uuids === undefined) woken = true
      // Claude names at most 64 messages in one result (73 sent: fe91b992; 82 and 88: 345c2386, 65df8281). Whatever the
      // count, a message it started and completed before the result was answered by it.
      const named = line.value.user_message_uuids ?? []
      const finished = named.length > 0 && line.value.terminal_reason === 'completed'
      const answered = new Set([...named, ...(finished ? completed : [])])
      if (finished) for (const uuid of startedNow) if (!answered.has(uuid)) leftOut.add(uuid)
      startedNow.clear()
      completed.clear()
      for (const uuid of answered) {
        if (uuid === othersMessage) othersMessage = undefined
        const entry = tracked.get(uuid)
        if (entry === undefined) continue
        yield* Deferred.succeed(entry.delivered, undefined)
        yield* Deferred.succeed(entry.applied, undefined)
      }
      // The interrupted turn's result may name only the message that started it: one that joined it is over with it.
      if (stopId !== undefined && SessionLines.aborted(line.value)) yield* applyRead(() => true)
      if (wake && !woken && !foreign) return false

      return yield* settles
    })
  /**
   * `readLine`, and the end of a wake turn beside another turn. A wake starts reading where its watch was armed: a message
   * answered since then is over, so only one still open at the end of those lines, or started later, is another turn's.
   */
  const observe = (text: string) =>
    Effect.gen(function* () {
      if (yield* readLine(text)) return true
      if (behind || othersMessage === undefined) return false
      foreign = true

      return yield* settles
    })
  /** Whether a message this turn knows is still unread and unanswered: read means the CLI took it, so no interrupt. */
  const holds = (uuid: string) =>
    Effect.sync(() => {
      const known = tracked.get(uuid)

      return known !== undefined && !Deferred.isDoneUnsafe(known.delivered) && !Deferred.isDoneUnsafe(known.applied)
    })
  const taken = (uuid: string) =>
    Effect.suspend(() => {
      const known = tracked.get(uuid)

      return known === undefined ? Effect.void : Effect.raceFirst(Deferred.await(known.delivered), Deferred.await(known.applied))
    })
  return {
    reserve,
    holds,
    keepLine: (uuid: string, line: string) => Effect.sync(() => void lines.set(uuid, line)),
    keptLine: (uuid: string) => Effect.sync(() => lines.get(uuid)),
    /** The CLI's answer to the withdrawal `requestId`, registered before it is written. */
    withdrawal: (requestId: string, uuid: string) =>
      Effect.sync(() => {
        const answer = Deferred.makeUnsafe<'withdrawn' | 'read' | 'unsupported'>()
        withdrawals.set(requestId, { uuid, answer })
        return answer
      }),
    /** Says that `uuid` goes to the CLI again, under `name`. */
    sentAs: (uuid: string, name: string) => {
      names.set(uuid, name)
      withdrawn.delete(uuid)
    },
    /** Takes a message out of the turn: it is neither sent nor waited for. */
    forget: (uuid: string) => void tracked.delete(uuid),
    /**
     * The person's Stop: the messages the CLI must give back, and the request that then interrupts its turn. None when the
     * turn is stopped or settled already. A message not written yet is given back at once.
     */
    stop: (newId: () => string) => {
      if (closed || stopId !== undefined) return undefined
      stopId = newId()
      const asks: Array<{ readonly requestId: string; readonly uuid: string }> = []
      for (const [uuid, entry] of tracked) {
        if (Deferred.isDoneUnsafe(entry.delivered) || Deferred.isDoneUnsafe(entry.applied)) continue
        if (withdrawn.has(uuid) || (!written.has(uuid) && !lines.has(uuid))) {
          giveBack(uuid)
          continue
        }
        const requestId = newId()
        takeBacks.set(requestId, uuid)
        asks.push({ requestId, uuid: names.get(uuid) ?? uuid })
      }

      return { requestId: stopId, asks }
    },
    /** Whether a person stopped this turn: nothing more is written to its CLI. */
    stopping: () => stopId !== undefined,
    /** The messages the Stop took out of the turn. */
    givenBack: () => [...givenBack],
    /** What the ask `requestId` to move a command did, once the CLI answers it; registered before it is written. */
    movement: (requestId: string) =>
      Effect.sync(() => {
        const answer = Deferred.makeUnsafe<CommandMovement>()
        moves.set(requestId, { moved: false, answer })
        return answer
      }),
    taken,
    observe,
    /** Says whether lines printed before this turn attached follow the next one it observes. */
    catchUp: (more: boolean) => {
      behind = more
    },
    seed,
    running: () => [...running.keys()],
    /** The names of the running tasks that have one, oldest first. */
    runningNames: () => [...running.values()].flatMap(task => task.name ?? []),
    /** The background tasks still running, as the CLI names them. */
    runningTasks: (): ReadonlyArray<BackgroundTask> =>
      [...running.values()].map(task => ({
        ...task,
        name: task.name === undefined ? 'a background task' : CommandText.name(task.name),
      })),
    /** The file each running task's output goes to, by task id, for the ones the CLI said it of. */
    runningOutputs: () =>
      Object.fromEntries(
        [...running.keys()].flatMap(id => {
          const file = outputs.get(id)

          return file === undefined ? [] : [[id, file] as const]
        }),
      ),
    ended: () => [...ended],
    held: () => [...held],
    working: () => working,
    /** Whether another turn of the session has it from here on: this wake turn leaves it to that one. */
    foreign: () => foreign,
    /** Whether messages joined this turn, each has its answer, and no steer is still posting one. */
    answeredSteers: () => tracked.size > 0 && reserving === 0 && [...tracked.values()].every(entry => Deferred.isDoneUnsafe(entry.applied)),
    /** The turn leaves its session: a steer from here on is refused, and goes out as the next turn. */
    leave: () => {
      closed = true
    },
    /** The CLI is gone: no steer joins from here on, and one still posting is waited for, so the resumed CLI gets it too. */
    close: Effect.suspend(() => {
      closed = true
      return reserving > 0 ? Deferred.await(reserved) : Effect.void
    }),
    /** The messages the CLI never read. */
    unread: () => [...tracked].flatMap(([uuid, entry]) => (Deferred.isDoneUnsafe(entry.delivered) || Deferred.isDoneUnsafe(entry.applied) ? [] : [uuid])),
    /** The messages no result answered yet. */
    unanswered: () => [...tracked].flatMap(([uuid, entry]) => (Deferred.isDoneUnsafe(entry.applied) ? [] : [uuid])),
    continueHeld: (write: (uuid: string) => Effect.Effect<void>) => {
      continueHeld = write
    },
    /** Whether a line reports the end of a task a subagent started for itself: never the session's own turn trigger. */
    endsSubagentTask: (text: string) => {
      const line = SessionLines.decode(text)
      return (
        Option.isSome(line) &&
        line.value.type === 'system' &&
        line.value.subtype === 'task_notification' &&
        line.value.task_id !== undefined &&
        subagentOwned.has(line.value.task_id)
      )
    },
  }
})

/** The messages a warm-session line names: the one a `command_lifecycle` moves, or the ones a result answered. */ export interface ProcessRequest<E> {
  readonly binary: string
  /** Extra arguments from the runtime settings, before the protocol's own flags. */
  readonly extraArgs: ReadonlyArray<string>
  /**
   * The niceness this CLI starts at, and every command it starts with it (`LaunchPriority`): one `nice` in front of the
   * program, which execs it, so the pid stays the CLI's own. Absent or null starts it at this server's priority.
   */
  readonly launchPriority?: number | null | undefined
  readonly cwd: string
  /** Selects the account's CLI profile: a string sets a variable, null removes an inherited one. */
  readonly environment: Record.ReadonlyRecord<string, string | null>
  /** The lease's `ownsHome`: notrecode made the profile, so a launch may write the CLI's config there. */
  readonly ownsHome?: boolean
  readonly protocol: ExternalProtocol
  /**
   * Defaults that name a file of this machine (`ClaudeShellEnvironment`), laid over the protocol's own and under the
   * terminal's and the profile's. Only a local launch reads it: the path does not exist on a worker.
   */
  readonly localEnvironment?: Record.ReadonlyRecord<string, string> | undefined
  readonly prompt: string
  readonly sessionId: string | null
  /** Continue in a copy of `sessionId` cut after this message (`ExternalProtocolArgs.forkAt`). */
  readonly forkAt?: string | undefined
  /** The model the runtime asks for; the CLI's own default when null. */
  readonly model: string | null
  /** The directory the CLI writes its report to (`protocol.report.flag`), or null when it reports nothing. */
  readonly exportDir: string | null
  /**
   * The thread's permission mode, as this turn read it, and the one thing that decides what a permission ask nobody
   * answers gets. `null` when nothing named one (the approvals plugin is not loaded): an unknown mode asks nobody and
   * refuses, never allows.
   */
  readonly approvalMode: ApprovalMode | null
  /** notrecode's MCP server for this CLI (`ExternalProtocolArgs.mcpGateway`); only a turn on this machine is handed one. */
  readonly mcpGateway?: McpGatewayServer | undefined
  /**
   * The names this CLI's own shell inherits (its thread, its agent, the installation's home), so a `notre` command it runs
   * is that agent's and not the person's. No run, because a warm CLI outlives one; only a turn on this machine is handed any.
   */
  readonly turnEnvironment?: Readonly<Record<string, string>> | undefined
  /** The pictures a protocol with `images` receives; only a turn on this machine has them written to its workspace. */
  readonly images?: ReadonlyArray<ExternalImage> | undefined
  /** The projects a person added, which this CLI may reach beside its working folder (`ExternalProtocolArgs.directories`). */
  readonly directories?: ReadonlyArray<string> | undefined
  /**
   * Asks the person about one call the CLI wants to make, on the run's permission request card, and answers whether it may run.
   * Absent on a full-access thread, and for a CLI with no way to ask mid-turn.
   */
  readonly askPermission?: ((request: PermissionRequest) => Effect.Effect<boolean>) | undefined
  /**
   * Asks the person about a call a warm CLI asked for before this turn joined it, and nobody answered: the same card, on
   * a full-access thread too. Absent when no permission request card can ask.
   */
  readonly askMissed?: ((request: PermissionRequest) => Effect.Effect<boolean>) | undefined
  /** The person answers the questions the CLI asks mid-turn (Codex's app-server, Claude's AskUserQuestion); absent when no questions plugin is loaded. */
  readonly askQuestion?:
    | ((questions: ReadonlyArray<CliQuestion>, callId?: string, gone?: Effect.Effect<void>) => Effect.Effect<ReadonlyArray<CliAnswer>>)
    | undefined
  /**
   * Asks the person about a NOTREcode call this turn's CLI made over MCP, on the run's permission request card: `listen` for as long
   * as the turn runs, `ask` by the id the call waits under (`gone`: the CLI ended, so the card is withdrawn). Read by the
   * CLIs that pass an MCP server's form on: Codex's app-server and Claude Code.
   */
  readonly askCall?:
    | {
        readonly listen: Effect.Effect<void, never, Scope.Scope>
        readonly ask: (id: string, gone?: Effect.Effect<void>) => Effect.Effect<boolean | undefined>
      }
    | undefined
  /** With `askPermission`: the thread's mode lets file edits run unasked (`auto-edit`), so only commands ask. */
  readonly editsAllowed?: boolean
  /** What the turn is kept away from (`ExternalProtocolArgs.isolation`); nothing when null or absent. */
  readonly isolation?: ExternalProtocolArgs['isolation']
  /** The thread only reads: the CLI starts held to it (`readingHold`), or not at all. */
  readonly onlyReads?: { readonly threadId: string; readonly held: HeldBy } | undefined
  /** The preset's tool list this turn is held to (`ExternalProtocolArgs.toolList`), or nothing when it names none. */
  readonly toolList?: ExternalToolList | undefined
  /** The words the Claude Code compaction summary is held to this turn (`ExternalProtocolArgs.summaryWords`); absent holds nothing. */
  readonly summaryWords?: number | undefined
  /** Whether the claude.ai skills are listed by name this turn (`ExternalProtocolArgs.skillNamesOnly`); absent is off. */
  readonly skillNamesOnly?: boolean | undefined
  /** Codex only: the bytes of the project AGENTS.md this turn reads (`ExternalProtocolArgs.projectDocBytes`); absent takes the default. */
  readonly projectDocBytes?: number | undefined
  /** The output cap of this turn and the folder of its full texts (`ExternalProtocolArgs.outputCap`); absent when off. */
  readonly outputCap?: { readonly cap: number; readonly folder: string } | undefined
  /** What a live warm session is matched on (`warmSessionSignature`): the agent preset its gateway carries and its list. */
  readonly presetSignature?: string | undefined
  /** The way out a turn names when its CLI died while it waited on an answer: the fresh turn on this thread and agent. */
  readonly freshTurnHint?: string | undefined
  /** The reasoning effort the turn asks for (`ExternalProtocolArgs.effort`); the CLI's own default when null or absent. */
  readonly effort?: ReasoningEffort | null
  /** The brief of the agent profile the turn carries (`ExternalProtocolArgs.instructions`); nothing when null or absent. */
  readonly instructions?: string | null
  /** Registers the way to stop the CLI and its process id (null when it runs on another machine), before it can produce output. */
  readonly register: (started: StartedCli) => void
  /** Drops the registration when the process scope closes, however it ended. */
  readonly unregister: () => void
  /**
   * The events of one CLI line. `key` names that line for good under a keeper (`<seq>.<part>`): a line applied again after
   * a crash, before its acknowledgement reached the keeper, carries the same key, so its effects can be made once.
   * `position` names it for every reader: the keeper that printed it and its place there, whichever turn, wake or process
   * reads it. Absent when the keeper that printed the line is not known.
   */
  readonly onEvents: (events: ReadonlyArray<ExternalEvent>, key?: string, position?: string) => Effect.Effect<void, E>
  /** Events of lines an earlier server already handled (a re-attached keeper): rebuild the turn's state, repeat no effect. */
  readonly onReplayed?: ((events: ReadonlyArray<ExternalEvent>) => Effect.Effect<void, E>) | undefined
  readonly keeper?: KeeperOptions | undefined
  /** What the keeper says about its own log, in words for the person: named by the line it stands on, as `onEvents`. */
  readonly onKeeperNotice?: ((text: string, key?: string, position?: string) => Effect.Effect<void, E>) | undefined
  /** Terminal notification escapes (OSC 9/99/777) the CLI printed; they are removed from the lines it parses. */
  readonly onNotifications?: (found: ReadonlyArray<TerminalNotification>) => Effect.Effect<void>
}

/**
 * A runtime whose shell environment cannot be read must not run the CLI with an environment nobody described. The hint
 * names the plugin that answers it, so the caller can fix the profile instead of guessing.
 */
const environmentUnresolved = (error: InvokeError) =>
  new ExternalAgentFailure({
    message: `the environment for the CLI could not be read from shell.environment (${error._tag})`,
    hint: 'Load the tools-core plugin: it provides shell.environment, which names the environment a CLI turn starts from.',
  })

const secretPrefix = 'secret:'

/**
 * The account's profile variables, with every `secret:ALIAS` reference resolved here, at spawn: the value exists in this
 * child's environment only, never in the lease, the run's journal, a span, a thread message or a worker's copy of the
 * request (which carries the reference). A reference that cannot be resolved fails the turn instead of starting a CLI
 * with no credential.
 */
const resolveProfile = Effect.fn('profile resolve')(function* (environment: Record.ReadonlyRecord<string, string | null>) {
  const resolved: { [name: string]: string | undefined } = {}
  const secrets = yield* Effect.serviceOption(Secrets)
  for (const [name, value] of Object.entries(environment)) {
    if (value === null || !value.startsWith(secretPrefix)) {
      resolved[name] = value ?? undefined
      continue
    }
    if (Option.isNone(secrets))
      return yield* new ExternalAgentFailure({
        message: `${name} names ${value}, and no Secrets service is loaded to resolve it`,
        hint: 'Load a profile that provides Secrets (one is provided at boot): a variable holding a reference cannot be passed to a CLI as it is.',
      })
    const found = yield* secrets.value.resolve(value).pipe(Effect.mapError(error => new ExternalAgentFailure({ message: error.message, hint: error.hint })))
    resolved[name] = Redacted.value(found)
  }

  return resolved
})

/** This process's environment without the unset entries a snapshot may hold. */
const inherited = (env: Record.ReadonlyRecord<string, string | undefined>) => Record.getSomes(Record.map(env, value => Option.fromUndefinedOr(value)))

/**
 * The environment a CLI child gets: the protocol's own defaults first (`ExternalProtocol.environment`), the caller's
 * terminal variables over them, the account profile over those, and the MCP gateway's last. A profile variable set to `null` **clears** the caller's copy of it (the Claude profile drops an inherited API key
 * that would bill the API instead of the subscription), so the cleared name leaves the map: the child's environment Schema
 * takes strings, and an `undefined` value fails the spawn instead of clearing the variable (an adopted Claude profile made
 * every turn a SchemaError, measured 2026-12-08).
 */
export const spawnEnvironment = (input: {
  readonly protocol?: Record.ReadonlyRecord<string, string>
  readonly environment: Record.ReadonlyRecord<string, string | null>
  readonly profile: Record.ReadonlyRecord<string, string | undefined>
  readonly terminal: Record.ReadonlyRecord<string, string | undefined> | undefined
  readonly gateway: Record.ReadonlyRecord<string, string>
}): { [name: string]: string } => {
  const layers = [input.protocol ?? {}, input.terminal ?? {}, input.profile, input.gateway]
  const cleared = new Set(Object.entries(input.environment).flatMap(([name, value]) => (value === null ? [name] : [])))
  return Object.fromEntries(
    layers.flatMap(layer => Object.entries(layer)).flatMap(([name, value]) => (value === undefined || cleared.has(name) ? [] : [[name, value] as const])),
  )
}

/** Something a CLI asks the person mid-turn that is not a call: the question, its choices and whether a typed answer fits. */
export interface CliQuestion {
  readonly question: string
  readonly header?: string
  readonly options: ReadonlyArray<{ readonly label: string; readonly description?: string; readonly preview?: string }>
  readonly multiSelect?: boolean
  readonly allowCustom: boolean
  readonly preview?: string
}

/** The person's answer: the chosen labels and a typed answer; both empty when they skipped it or nobody answered. */
export interface CliAnswer {
  readonly selected: ReadonlyArray<string>
  readonly custom: string | null
  /** The question was withdrawn while its batch waited: the tool result names it `withdrawn` instead of an empty answer. */
  readonly withdrawn?: boolean
}

/** One call a CLI asks permission for mid-turn: the row's call id, tool name and what the call would do. */
export interface PermissionRequest {
  readonly callId: string
  readonly tool: string
  readonly input: Schema.Json
  /** Completes once the CLI that asked can no longer read the answer (it or its keeper ended): the ask is withdrawn. */
  readonly gone?: Effect.Effect<void> | undefined
}

/**
 * Spawns one CLI turn in the workspace and reads its newline-delimited JSON stdout. The process is spawned detached
 * (Effect's default on non-Windows), so `kill` takes the whole group down with it.
 */
export const runExternalProcess = <E>(
  spawner: ChildProcessSpawner.ChildProcessSpawner['Service'],
  request: ProcessRequest<E>,
): Effect.Effect<
  {
    readonly exitCode: number | null
    readonly signal: string | null
    readonly stderr: string
    readonly unhandledLines: number
    readonly events: number
    /** The CLI ended by itself in the middle of this warm turn: the caller may resume its session once. */
    readonly cut?: CutTurn | undefined
    /** No CLI started: the session this turn resumes could not be brought to its account (`KeeperOptions.beforeStart`). */
    readonly notCarried?: true | undefined
    /** The turn attached to a live CLI of its thread that another launch started: that CLI's launch is not this turn's. */
    readonly otherLaunch?: true | undefined
  },
  E | ExternalAgentFailure,
  FileSystem.FileSystem | Path.Path
> =>
  Effect.scoped(
    Effect.gen(function* () {
      const images = request.images ?? []
      const readSession = request.protocol.stdioTurn?.(request)
      const stdin = request.protocol.stdin(request.prompt, images)
      // A CLI that asks on its stdin (permission, or a question), on a turn someone can answer: its stdin stays open for the answers.
      const ask = request.askPermission
      const askQuestion = request.askQuestion
      // Read from the mode, never inferred from a missing asker: a full-access thread is the only turn that lets a call
      // run unasked, and a mode nobody named is not one.
      const fullAccess = ApprovalModes.allowsUnasked(request.approvalMode)
      const askCall = request.askCall
      const nobodyAnswers = ask === undefined && askQuestion === undefined && askCall === undefined
      const prompt = stdin === null || nobodyAnswers ? undefined : request.protocol.permissionPrompt
      if (askCall !== undefined && prompt?.waitingCall !== undefined) yield* askCall.listen
      // A sandboxed CLI writes only inside its working folder: the store a workspace keeps beside it (a jj secondary
      // workspace, a git worktree) needs `--add-dir`, or the turn cannot take the lock that commits it (owner r119).
      const writableDirs = request.editsAllowed === true && !fullAccess && request.isolation == null ? yield* vcsStoreDirs(request.cwd) : []
      // The account's profile variables select its CLI session; the base is the calling thread's terminal environment, so
      // a shared server runs this CLI with the terminal that started the turn, not with its own allowlist alone. The lease
      // is applied last, so a credential in that terminal (or in this process's own environment) can never outrank the one
      // the account names.
      const terminal = yield* Effect.gen(function* () {
        const kernel = yield* Effect.serviceOption(Kernel)
        if (Option.isNone(kernel)) return undefined
        if (Option.isNone(yield* Effect.option(kernel.value.operation(shellEnvironment.id)))) return undefined

        return (yield* kernel.value.invoke(shellEnvironment, {}).pipe(Effect.mapError(environmentUnresolved))).env
      })
      // With no terminal environment the base is this process's own, spelled out rather than extended at spawn: a profile's
      // cleared variable (an inherited API key) must leave the child's environment, and `extendEnv` would hand it back.
      const base = terminal ?? inherited(yield* (yield* Host).env)
      const profile = yield* resolveProfile(request.environment)
      const gateway =
        request.mcpGateway == null || request.protocol.gatewayEnvironment === undefined ? {} : request.protocol.gatewayEnvironment(request.mcpGateway)
      const environment = spawnEnvironment({
        protocol: { ...request.protocol.environment, ...request.localEnvironment },
        environment: request.environment,
        profile,
        terminal: base,
        gateway: { ...request.turnEnvironment, ...gateway },
      })
      const hold = request.onlyReads === undefined ? null : yield* readingHold({ ...request.onlyReads, protocol: request.protocol, environment })
      const args = request.protocol.args({
        prompt: request.prompt,
        sessionId: request.sessionId,
        forkAt: request.forkAt,
        fullAccess,
        model: request.model,
        exportDir: request.exportDir,
        mcpGateway: request.mcpGateway ?? null,
        images,
        directories: request.directories,
        effort: request.effort ?? null,
        instructions: request.instructions ?? null,
        asks: ask === undefined ? null : request.editsAllowed === true ? 'commands' : 'all',
        editsAllowed: request.editsAllowed === true,
        readInput: prompt !== undefined,
        writableDirs,
        isolation: request.isolation ?? null,
        onlyReads: hold,
        toolList: request.toolList ?? null,
        ...(request.summaryWords === undefined ? {} : { summaryWords: request.summaryWords }),
        ...(request.skillNamesOnly === undefined ? {} : { skillNamesOnly: request.skillNamesOnly }),
        projectDocBytes: request.projectDocBytes,
        ...(request.outputCap === undefined ? {} : { outputCap: request.outputCap }),
      })
      const encoder = new TextEncoder()
      const answers = yield* Queue.unbounded<string, Cause.Done>()
      const turnEnded = prompt?.turnEnds()
      const stderr = yield* Ref.make<ReadonlyArray<string>>([])
      const unhandled = yield* Ref.make(0)
      const seen = yield* Ref.make(0)
      /** The CLI session this process named, and the turn it left unfinished (`CutTurn`). */
      let cliSession: string | undefined
      let cut: CutTurn | undefined
      let notCarried = false
      let joinedOther = false
      /** The event that closes this protocol's turn (`terminalEvents`), or undefined for one whose stream has no such line. */
      const closing = terminalEvents.get(request.protocol.id)
      const answered = yield* Ref.make(false)
      /** The warm session's tracker, once a kept turn made one: it knows which tasks a subagent owns. */
      let subagentTaskEnd: (text: string) => boolean = () => false
      /** The line that reports a turn's answer, for a protocol whose CLI can exit cleanly without printing one. */
      const resultLine = request.protocol.resultLine
      const sawResult = yield* Ref.make(false)
      /** Done once the CLI can no longer read its stdin: it exited, or its keeper's connection closed. */
      const cliGone = yield* Deferred.make<void>()
      /** Done once a person stopped this turn and its CLI was told: nobody has to answer what it asked. */
      const stopAsked = yield* Deferred.make<void>()
      const nobodyWaits = Effect.raceFirst(Deferred.await(cliGone), Deferred.await(stopAsked))
      /** The warm session whose CLI asks, once this turn has its keeper: another turn of the thread may find the same request. */
      let askSession: string | undefined
      /** Tells the live turn that takes this wake's session over whether a person is asked here. */
      let foldAsking: ((asking: boolean) => void) | undefined
      /** A wait for a person, which a server handing over or a live turn taking over may end. */
      const waitForPerson = <A, E, R>(answer: Effect.Effect<A, E, R>) =>
        Effect.suspend(() => {
          foldAsking?.(true)
          return Effect.interruptible(answer)
        }).pipe(Effect.ensuring(Effect.sync(() => foldAsking?.(false))))
      /** The requests this turn's own lines brought. */
      const handledAsks = new Set<string>()
      /**
       * Answers one request of the CLI. `missed`: it was printed before this turn joined the session and no turn answered
       * it. A person decides that one in every mode, full access included (orchestrator, 2026-12-23): what it was asked for
       * may be long past, so it is shown and never allowed unasked.
       */
      const answerAsk = (prompt: Omit<ExternalPermissionPrompt, 'request' | 'turnEnds'>, asked: ExternalPermissionAsk, missed = false) =>
        Effect.gen(function* () {
          const person = missed ? request.askMissed : ask
          const cut = () =>
            new ExternalAgentFailure({
              message: `${deliveryUncertain}: the ${request.binary} that asked about ${asked.tool} ended before the answer reached it, so the turn was cut short`,
              hint:
                request.freshTurnHint ??
                'Read what already happened (`notre runs show <runId>`), then start the turn again in a new CLI session: agent.run with `freshSession: true` sends the last message of the thread again.',
            })
          // NOTREcode's own call that needs a person: asked on the run's card, with the call as the server keeps it. The
          // form's answer only ends the wait. It is never a question: an answer to one would approve nothing.
          const waiting = prompt.waitingCall?.(asked)
          if (waiting !== undefined) {
            const approved = askCall === undefined ? undefined : yield* waitForPerson(askCall.ask(waiting, Deferred.await(cliGone)))
            if (yield* Deferred.isDone(cliGone)) return yield* cut()
            const answered =
              approved === true && prompt.answerQuestion !== undefined
                ? prompt.answerQuestion(asked, [{ selected: [waiting], custom: null }])
                : prompt.answer(asked, { behavior: 'deny', message: PermissionAnswers.declinedByPerson })
            yield* Queue.offer(answers, answered)
            return
          }
          // A question on the permission channel (Claude Code's AskUserQuestion) is a notrecode question, answered as
          // the tool's own result: the request's permission reply carries the answers map. The questions are stored under
          // the CLI's call id, so its timeline row finds them whether it was posted before or after this ask.
          const questionAsk = prompt.question === undefined ? Option.none() : prompt.question(asked)
          if (Option.isSome(questionAsk) && askQuestion !== undefined && prompt.answerQuestion !== undefined) {
            const decided = yield* waitForPerson(askQuestion(questionAsk.value.questions, asked.callId, nobodyWaits))
            if (yield* Deferred.isDone(cliGone)) return yield* cut()
            // An interrupted CLI ends its question itself: it reads no answer to it.
            if (yield* Deferred.isDone(stopAsked)) return
            yield* Queue.offer(answers, prompt.answerQuestion(asked, decided))
            return
          }
          if (asked.form === true) {
            // No surface can fill it, or nobody can be asked: declined at once, so the CLI does not wait on it.
            yield* Queue.offer(answers, prompt.answer(asked, { behavior: 'deny', message: PermissionAnswers.nobodyAsked(request.approvalMode) }))
            return
          }
          if (person === undefined) {
            // Nobody puts this ask to a person, except the questions answered above. A full-access thread runs the
            // call unasked (its CLI still asks for a command its own parser cannot analyse); every other mode, an
            // unknown one included, refuses it and says who was not asked instead of claiming a person refused.
            yield* Queue.offer(answers, prompt.answer(asked, PermissionAnswers.unasked(missed ? null : request.approvalMode)))
            return
          }
          // The CLI waits on this answer: the person decides on the run's permission request card. A keeper line is handled
          // uninterruptibly, but this wait is on a person: a server handing over leaves it unacknowledged, and its
          // successor asks on the same card.
          const allowed = yield* waitForPerson(person({ callId: asked.callId, tool: asked.tool, input: asked.input, gone: nobodyWaits }))
          // The CLI died while it waited (its keeper was killed): nothing reads an answer, and a write to that
          // connection never returns, so the turn ends here instead of driving a run nobody can finish.
          if (yield* Deferred.isDone(cliGone)) return yield* cut()
          if (yield* Deferred.isDone(stopAsked)) return
          yield* Queue.offer(answers, prompt.answer(asked, allowed ? { behavior: 'allow' } : { behavior: 'deny', message: PermissionAnswers.declinedByPerson }))
        })
      /**
       * `backfill`: a warm session's line no turn read (printed between two of its turns). What the CLI said and did in it is
       * stored as the turn reading it would have, under the line's own name, so a wake that read it too stores it once. It
       * says nothing about this turn: its result, its failure or its notifications do not end, fail or announce it.
       * `finished`: this run stored all it did for the line before its server ended, so its events only rebuild the turn's
       * state. A request to the person is still handled as new: its answer reaches the CLI after it is stored, and may not have.
       */
      const handleLine = (line: string, replay = false, key?: string, backfill = false, position?: string, finished = false) =>
        Effect.gen(function* () {
          if (readSession !== undefined) {
            if (yield* Ref.get(sawResult)) return
            const frame = readSession(line)
            if (frame.permission !== undefined) yield* answerAsk(frame.permission, frame.permission.ask)
            if (frame.events !== undefined && frame.events.length > 0) {
              yield* Ref.update(seen, count => count + 1)
              yield* request.onEvents(frame.events)
            }
            if (frame.reply !== undefined) yield* Queue.offer(answers, frame.reply)
            if (frame.done) {
              yield* Ref.set(sawResult, true)
              yield* Queue.end(answers)
            }
            return
          }
          const notice = LogNotice.read(line)
          if (Option.isSome(notice)) {
            if (!replay && request.onKeeperNotice !== undefined) yield* request.onKeeperNotice(notice.value, key, position)
            return
          }
          if (backfill) {
            const said = Option.match(request.protocol.parseLine(line), {
              onNone: () => [],
              onSome: events => readableEvents(events).readable.filter(event => event._tag !== 'Failure' && event._tag !== 'Trigger'),
            })
            if (said.length > 0) yield* request.onEvents(said, key, position)
            return
          }
          if (prompt !== undefined) {
            const asked = prompt.request(line)
            if (Option.isSome(asked)) {
              // An ask an earlier server acknowledged was answered by it: the CLI does not wait on it twice.
              if (replay) return
              handledAsks.add(asked.value.id)
              const answer = answerAsk(prompt, asked.value)
              return yield* askSession === undefined ? answer : ClaudeSessions.answerOnce(`${askSession}:${asked.value.id}`, answer)
            }
            // Ending the answers closes a one-turn CLI's stdin. A warm session's stays open, and its turn may go on after a
            // result (its next message): an answer offered to an ended queue is dropped, and the CLI waits for it forever.
            if (turnEnded?.(line) === true && request.keeper?.session === undefined) yield* Queue.end(answers)
          }
          // What the server beside a one-turn CLI says about a joined message: the turn's tracker reads it, the turn does not.
          if (request.keeper?.steers !== undefined && Option.isSome(SessionLines.decode(line))) return
          if (resultLine?.(line) === true) yield* Ref.set(sawResult, true)
          const parsed = request.protocol.parseLine(line)
          if (parsed._tag === 'None') {
            yield* Ref.update(unhandled, count => count + 1)
            return
          }
          // A subagent's own command ending is the subagent's activity, not what starts this session's next turn.
          const events = subagentTaskEnd(line) ? parsed.value.filter(event => event._tag !== 'Trigger') : parsed.value
          const { readable, unhandled: partly } = readableEvents(events)
          if (partly) yield* Ref.update(unhandled, count => count + 1)
          if (partly && readable.length === 0) return
          yield* Ref.update(seen, count => count + 1)
          cliSession = readable.findLast(event => event._tag === 'Session')?.sessionId ?? cliSession
          if (closing !== undefined && readable.some(event => event._tag === closing)) yield* Ref.set(answered, true)
          if (!replay && !finished) return yield* request.onEvents(readable, key, position)
          if (request.onReplayed !== undefined) yield* request.onReplayed(readable)
        })
      /** Text without notification escapes; a sequence split across chunks is held until it completes. */
      const withoutEscapes = (text: Stream.Stream<string, PlatformError.PlatformError>) => {
        const scanner = makeOscScanner()
        return text.pipe(
          Stream.mapEffect(chunk => {
            const result = scanner.push(chunk)
            const notify = request.onNotifications
            return result.notifications.length === 0 || notify === undefined
              ? Effect.succeed(result.text)
              : Effect.as(notify(result.notifications), result.text)
          }),
          Stream.concat(Stream.suspend(() => Stream.make(scanner.flush()))),
        )
      }
      const drain = (stream: Stream.Stream<Uint8Array, PlatformError.PlatformError>) =>
        stream.pipe(
          Stream.decodeText(),
          withoutEscapes,
          Stream.splitLines,
          Stream.runForEach(handleLine),
          Effect.catchIf(PlatformError.isPlatformError, error =>
            Effect.logWarning('the external agent output could not be read; continuing with the exit code', { error: error.message }),
          ),
        )
      const direct = Effect.gen(function* () {
        const couldNotStart = (error: { readonly message: string }) =>
          new ExternalAgentFailure({
            message: `could not start ${request.binary}: ${error.message}`,
            hint: `Install it and make sure "${request.binary}" is on PATH, or point the agent CLI at it with { binary: "/absolute/path" }.`,
          })
        // The launch looks the program up before anything is spawned (`LaunchPriority.launch`): a missing one is the same
        // "could not start" as a spawn that failed, with the same next step.
        const command = yield* LaunchPriority.launch({
          priority: request.launchPriority,
          binary: request.binary,
          args: [...request.extraArgs, ...args],
          options: {
            cwd: request.cwd,
            // PWD too: a CLI that reads PWD instead of its own cwd (opencode does) would otherwise start in the terminal's
            // directory. No account profile names it: a profile selects a login, never a directory.
            env: { ...environment, PWD: request.cwd },
            stdin: stdin === null ? 'ignore' : 'pipe',
            stdout: 'pipe',
            stderr: 'pipe',
            extendEnv: false,
            forceKillAfter: '1 second',
          },
        }).pipe(Effect.mapError(couldNotStart))
        yield* holdTranscript(request.turnEnvironment?.NOTRE_HOME ?? null, environment.CLAUDE_CONFIG_DIR, args).pipe(Effect.mapError(couldNotStart))
        const handle = yield* spawner.spawn(command).pipe(Effect.mapError(couldNotStart))
        // Vibe starts its shell in a new session. Without a keeper, take the same ancestry snapshot
        // before the CLI dies, whether Stop reaches the registered handle or interrupts its scope first.
        let kill = Effect.ignore(handle.kill())
        if (request.protocol.id === vibeProtocolId) {
          const tools = yield* makeToolGroups.pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner))
          kill = yield* Effect.cached(
            tools
              .lookBeforeKill(handle.pid)
              .pipe(Effect.andThen(kill), Effect.andThen(tools.end({ cli: handle.pid, grace: Duration.seconds(1) })), Effect.uninterruptible),
          )
          yield* Effect.addFinalizer(exit => (Exit.hasInterrupts(exit) ? kill : Effect.void))
        }
        request.register({ kill, pid: handle.pid })
        yield* Effect.addFinalizer(() => Effect.sync(request.unregister))
        if (stdin !== null && (prompt !== undefined || readSession !== undefined)) {
          yield* Queue.offer(answers, stdin)
          yield* Effect.forkScoped(
            Stream.run(Stream.fromQueue(answers).pipe(Stream.map(line => encoder.encode(line))), handle.stdin).pipe(
              Effect.catchIf(PlatformError.isPlatformError, error =>
                Effect.logWarning('the external agent closed its input while it could still ask; reading what it produced', { error: error.message }),
              ),
            ),
          )
        }
        if (stdin !== null && prompt === undefined && readSession === undefined) {
          yield* Stream.run(Stream.make(encoder.encode(stdin)), handle.stdin).pipe(
            Effect.catchIf(PlatformError.isPlatformError, error =>
              Effect.logWarning('the external agent closed its input before the prompt was written; reading what it produced', {
                error: error.message,
              }),
            ),
          )
        }
        const leftoverNotice = request.protocol.leftoverNotice
        const collectStderr = handle.stderr.pipe(
          Stream.decodeText(),
          withoutEscapes,
          Stream.splitLines,
          Stream.runForEach(line =>
            Effect.andThen(
              Ref.update(stderr, lines => [...lines, line].slice(-stderrLines)),
              leftoverNotice !== undefined && line.includes(leftoverNotice) ? handleLine(LeftoverWork.waiting) : Effect.void,
            ),
          ),
          Effect.catchIf(PlatformError.isPlatformError, error =>
            Effect.logDebug('the external agent stderr could not be drained; the exit code still decides the outcome', { error: error.message }),
          ),
        )
        const exited = handle.exitCode.pipe(
          Effect.map(exitCode => ({ exitCode: Number(exitCode), signal: null })),
          // A signal death (agent.interrupt killed the group) is an outcome, not a crash: the run decides what it means.
          Effect.catchIf(PlatformError.isPlatformError, error => Effect.succeed({ exitCode: null, signal: error.message })),
          Effect.tap(Deferred.succeed(cliGone, undefined)),
        )
        const [exit] = yield* Effect.all([exited, drain(handle.stdout), collectStderr], { concurrency: 'unbounded' })

        return exit
      })
      /**
       * The keeper path: start one for this turn (or re-attach to the one a previous server left), follow its lines in
       * order, and on leaving the scope stop the CLI unless this server handed the turn over.
       */
      /** One keeper line, from a live keeper or its spool: notifications, then each of its CLI lines under its key. */
      const scanner = makeOscScanner()
      /** A session resumed after its keeper died numbers its lines from 1 again: its keys must not meet the dead keeper's. */
      let linePrefix = ''
      /** The keeper whose lines this turn reads, by its id and its own token: one started again under the same id is another. */
      let printedBy: string | undefined
      const keptLine = (line: { readonly seq: number; readonly text: string; readonly replay: boolean }, backfill = false) =>
        Effect.gen(function* () {
          const before = request.keeper?.session?.finishedBefore
          const finished = before !== undefined && line.seq < before
          const scanned = scanner.push(`${line.text}\n`)
          // Also for a finished line: a notification's key is its place among the run's, so each is counted (and kept once).
          const notify = request.onNotifications
          if (!line.replay && !backfill && scanned.notifications.length > 0 && notify !== undefined) yield* notify(scanned.notifications)
          const parts = scanned.text.split('\n').slice(0, -1)
          // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- lines are applied in stream order
          for (const [index, part] of parts.entries()) {
            const at = `${String(line.seq)}.${String(index)}`
            yield* handleLine(part, line.replay, `${linePrefix}${at}`, backfill, printedBy === undefined ? undefined : `${printedBy}:${at}`, finished)
          }
        })
      /**
       * A keeper that is gone left its spool: apply what no server acknowledged (each line once, by its key) and settle on
       * the CLI's recorded end. Without one the CLI's outcome is unknown: the turn settles as delivery uncertain.
       */
      const spooled = (spool: Spooled) =>
        Effect.gen(function* () {
          // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- lines are applied in stream order
          for (const line of spool.lines) yield* keptLine({ ...line, replay: line.seq <= spool.acked })
          const steers = request.keeper?.steers
          if (steers !== undefined) {
            const named = new Set(spool.lines.flatMap(line => line.text.split('\n').flatMap(SessionLines.uuidsNamed)))
            yield* steers.onUnread((steers.posted ?? []).filter(uuid => !named.has(uuid)))
          }
          // A turn whose result line is spooled is whole: its CLI only still waited for the input a dead server never closed.
          if (spool.exit === null && resultLine !== undefined && (yield* Ref.get(sawResult))) return { exitCode: 0, signal: null }
          if (spool.exit === null) return { exitCode: null, signal: `${deliveryUncertain}: the keeper ended before its CLI did, so the turn may be cut short` }
          yield* Ref.update(stderr, lines => [...lines, ...(spool.exit?.stderr ?? '').split('\n').filter(each => each !== '')].slice(-stderrLines))

          return { exitCode: spool.exit.exitCode, signal: spool.exit.signal }
        })
      /** The warm session this turn found closing, before it wrote or recorded anything there. */
      let leavingKeeper: KeeperRecord | undefined
      const kept = (keeper: KeeperOptions) =>
        Effect.gen(function* () {
          if (keeper.spooled !== undefined) return yield* spooled(keeper.spooled)
          const host = yield* Host
          const session = keeper.session
          const wake = session?.wake
          const steers = session === undefined ? keeper.steers : undefined
          const steerServer = request.protocol.steerServer
          /** Where a person's message joins this turn: its warm session, or the server beside its one-turn CLI. */
          const joinedThread = session?.threadId ?? steers?.threadId
          const tracker =
            session !== undefined
              ? yield* makeTracker(session.resume?.uuids ?? session.messages.map(message => message.uuid), wake !== undefined, session.onTaskLine)
              : steers === undefined
                ? undefined
                : // The run's own prompt is tracked and never answered: this turn ends with its CLI, not with a result.
                  yield* makeTracker([keeper.runId, ...(steers.posted ?? [])], false)
          if (tracker !== undefined) subagentTaskEnd = tracker.endsSubagentTask
          /**
           * A settled turn whose messages the session all held already was not answered: it fails with the way to ask again.
           * One new message among them was answered, by a CLI that knows the others.
           */
          const answeredOr = (exit: { readonly exitCode: number | null; readonly signal: string | null }) => {
            const held = tracker?.held() ?? []
            const asked = session?.resume?.uuids ?? session?.messages.map(message => message.uuid) ?? []
            if (held.length === 0 || exit.exitCode !== 0 || asked.some(uuid => !held.includes(uuid))) return exit
            return {
              exitCode: null,
              signal: `the resumed session already holds message ${held.join(', ')} from an earlier turn, so ${request.binary} completed it without answering it again: send it again as a new message to ask anew`,
            }
          }
          // One turn of the thread at a time looks for its keeper, ends it and starts the next: a turn between another
          // one's end and start found none, started a second CLI on the session and removed the first one's files.
          const starting = session === undefined ? undefined : (session.starting ?? (yield* ClaudeSessions.startLock(session.threadId)))
          yield* starting?.take ?? Effect.void
          const started = starting?.release ?? Effect.void
          // Also a lock the caller took: a turn that waits for a closing session to leave holds up no other one.
          yield* Effect.addFinalizer(() => started)
          // A warm session's keeper is the thread's, named by its identity, and outlives this turn; any other is this run's.
          const keeperId =
            session === undefined
              ? keeper.runId
              : (session.resume?.keeperId ??
                wake?.keeperId ??
                session.cut?.runId ??
                (yield* ClaudeSessions.keeperIdFor({
                  home: keeper.home,
                  threadId: session.threadId,
                  own: ClaudeSessions.keeperIdOf({ threadId: session.threadId, args: [...request.extraArgs, ...args] }),
                })))
          const wakes = wake ?? session?.cut?.wake
          if (wakes !== undefined && ClaudeSessions.liveBusy(keeperId, wakes.armedBy)) {
            // A live turn of the thread already reads this session: the wake folds into it instead of attaching beside it.
            yield* Ref.set(sawResult, true)
            yield* Ref.set(answered, true)
            return { exitCode: 0, signal: null }
          }
          const fold = wake === undefined ? undefined : ClaudeSessions.wakeFold(keeperId, wake.after)
          if (fold !== undefined) yield* Effect.addFinalizer(() => Effect.sync(fold.end))
          foldAsking = fold?.asking
          const running = session === undefined ? Option.none<KeeperRecord>() : yield* KeeperClient.find({ home: keeper.home, runId: keeperId })
          // The keeper whose CLI ended leaves first: this turn read every line it had, and the new one takes its name.
          // Another turn of the session may have resumed it already: this one then joins that CLI.
          const resumesCut = session?.cut !== undefined && !Option.exists(running, each => each.token !== session.cut?.token)
          if (resumesCut) yield* KeeperClient.finish({ home: keeper.home, runId: keeperId })
          const found = resumesCut ? Option.none<KeeperRecord>() : running
          // A CLI started before the thread was held can still write. A turn already in it ends there; no other joins it.
          const readsFromNow = request.onlyReads?.held.why === 'plan' ? 'this thread only reads from now on' : 'this thread only reads from now on'
          const wantedSignature = request.presetSignature
          const writes = hold !== null && session?.resume === undefined && Option.exists(found, each => each.onlyReads !== true)
          // A live session started under another preset or another tool list never takes this turn. A turn already in it
          // (a restart cut its drive) ends there, under the list it started with; a wake is a turn of its own.
          const relisted = (session?.resume === undefined || wake !== undefined) && Option.exists(found, each => each.presetSignature !== wantedSignature)
          const working = Option.exists(found, each => each.answering === true || (each.background?.tasks ?? 0) > 0)
          if (writes && wake === undefined && working)
            return yield* new ExternalAgentFailure({
              message: `${readsFromNow}, but a command started before that still runs and can write, so this turn was not started`,
              hint: 'Send the message again once the command has ended.',
            })
          if (relisted && wake === undefined && working)
            return yield* new ExternalAgentFailure({
              message: "this thread's agent or tool list changed, but a command started before that still runs, so this turn was not started",
              hint: 'Send the message again once the command has ended.',
            })
          // The live session runs on another account than this turn leased: it takes the turn while that account still
          // may; a refused, spent or disabled one is stopped, so the fresh session on the leased account is the only one.
          const otherAccount =
            Option.isSome(found) &&
            wake === undefined &&
            session?.resume === undefined &&
            session?.adopt !== undefined &&
            found.value.account !== keeper.account &&
            !(yield* session.adopt(found.value.account))
          const replaced = writes || relisted || otherAccount
          // A turn that joins a running CLI says how far the wakes read once it is connected; any other takes over at once.
          if (
            session !== undefined &&
            wake === undefined &&
            (replaced || session.resume !== undefined || !Option.exists(found, each => each.childPid !== null))
          )
            ClaudeSessions.foldWakes(keeperId, 0)
          if (replaced && Option.isSome(found)) {
            yield* KeeperClient.stop(found.value).pipe(Effect.timeout('15 seconds'), Effect.ignore)
            yield* session?.storeLeft?.({ keeperId }) ?? Effect.void
            yield* KeeperClient.finish({ home: keeper.home, runId: keeperId })
          }
          const warm = replaced ? Option.none<KeeperRecord>() : found
          // The turn joined a live CLI of the thread that another launch started (other arguments, such as an older tool list):
          // its launch is not this turn's. A resumed, woken or cut session is the thread's own, whatever its arguments.
          // Only a turn that really attaches (`warm` is set) joined; one that starts its own CLI did not.
          joinedOther =
            session !== undefined &&
            session.resume === undefined &&
            wake === undefined &&
            session.cut === undefined &&
            Option.isSome(warm) &&
            keeperId !== ClaudeSessions.keeperIdOf({ threadId: session.threadId, args: [...request.extraArgs, ...args] })
          if (Option.isSome(warm)) printedBy = `${keeperId}:${warm.value.token}`
          /** The keeper process of the session's CLI, once known. */
          let cli = Option.getOrUndefined(warm)?.pid
          if (session !== undefined) askSession = Option.getOrUndefined(warm)?.token
          // A wake turn reads a session that still runs: one that ended took its late output with it (S11 keeps it).
          if (wake !== undefined && (writes || relisted))
            return {
              exitCode: null,
              signal: `${
                writes ? readsFromNow : "this thread's agent or tool list changed"
              }, so the session its background command reported to was stopped: send a message to go on`,
            }
          if (wake !== undefined && Option.isNone(warm))
            return { exitCode: null, signal: `${deliveryUncertain}: the warm session ended before its background work reported` }
          /** The keeper line this turn read last: where a background task's late output starts. */
          let lastSeq = wake?.after ?? session?.resume?.after ?? 0
          const resume = session?.resume
          if (resume?.retry === true) linePrefix = 'retry:'
          /** The session's CLI died before it answered: this turn goes on in the resumed session, once. */
          const recovering = session?.cut !== undefined
          if (recovering) linePrefix = 'retry:'
          // Resuming a turn whose session keeper is gone too: settle it from the keeper's spool, from where it started up
          // to the result that answers its messages. A spool without that result leaves the turn cut: the caller resumes
          // the CLI's session once, if the spool named one; else the turn is uncertain.
          if (resume !== undefined && tracker !== undefined && Option.isNone(warm)) {
            const mark = yield* KeeperClient.openMark({ home: keeper.home, runId: resume.keeperId }).pipe(Effect.orElseSucceed(() => Option.none()))
            // A line may ask the person: no other turn of the thread waits for that.
            yield* started
            // What the session said by itself before this turn started, and no turn stored.
            const stored = yield* session?.storeLeft?.({ keeperId: resume.keeperId, through: resume.after }) ?? Effect.succeed(true)
            const spool = yield* KeeperClient.readSpool({ home: keeper.home, runId: resume.keeperId })
            const left = yield* KeeperClient.recorded({ home: keeper.home, runId: resume.keeperId })
            if (Option.isSome(left)) printedBy = `${resume.keeperId}:${left.value.token}`
            const spooledLines = Option.match(spool, { onNone: () => [], onSome: each => each.lines.filter(line => line.seq > resume.after) })
            let answeredAll = false
            yield* Effect.gen(function* () {
              // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- lines are applied in stream order
              for (const line of spooledLines) {
                yield* keptLine({ ...line, replay: false })
                lastSeq = line.seq
                tracker.catchUp(line !== spooledLines.at(-1))
                answeredAll = yield* tracker.observe(line.text)
                if (answeredAll) break
              }
            }).pipe(
              // Also for a turn that fails or is stopped here: the next one of the session would store the same lines again.
              Effect.ensuring(
                Effect.suspend(() => (stored && Option.isSome(mark) && lastSeq > resume.after ? mark.value(lastSeq) : Effect.void)).pipe(
                  Effect.catchCause(cause => Effect.logWarning('the mark of an ended session could not be written', { keeperId: resume.keeperId, cause })),
                ),
              ),
            )
            // The session is gone: this turn is done with its spool, which another turn of the session may still settle from.
            if (answeredAll) {
              yield* session?.releaseSpool ?? KeeperClient.finish({ home: keeper.home, runId: resume.keeperId })
              return answeredOr({ exitCode: 0, signal: null })
            }
            if (resume.retry !== true && request.sessionId !== null)
              // No keeper is left to name: one found under this name later is another turn's, and the resumed turn joins it.
              cut = { keeper: { runId: resume.keeperId, token: '' }, sessionId: request.sessionId, uuids: tracker.unanswered() }
            return { exitCode: null, signal: `${deliveryUncertain}: the warm session and its keeper ended before this turn was answered` }
          }
          /** Where the last drive of this run started reading; a recovery reads another keeper, whose lines count from 1. */
          const resumedAt = recovering ? undefined : resume
          // Claude drops a user line whose uuid it already read (claude 2.1.314, incident 2026-12-12-stuck-warm): a turn
          // started again on a live session after another drive read its answer waited for a result that never came. The
          // session's spool names the messages it already took: they are not written again, and the lines that answered
          // them settle the turn (posting only what no server acknowledged).
          const tracked = session === undefined ? [] : (session.resume?.uuids ?? session.messages.map(message => message.uuid))
          // In use before it is read: the read pauses, and a session nobody uses may be stopped meanwhile.
          if (session !== undefined) {
            ClaudeSessions.begin(keeperId)
            yield* Effect.addFinalizer(() => Clock.currentTimeMillis.pipe(Effect.map(at => ClaudeSessions.end(keeperId, at))))
          }
          // Its own generator: this turn's frame lives as long as the turn, and would keep what the session printed alive
          // with it (heap of serve 16131, 2026-12-18: 394 lines, 8.6 MB, under one warm turn).
          const spoolRead = yield* Effect.gen(function* () {
            const handed = session?.takeReading?.()
            // A message a Stop left unanswered was read by this CLI too, and nothing it printed answers it.
            const resends = SessionReadings.resends(resumedAt === undefined && wake === undefined ? tracked : [])
            const found =
              session === undefined || tracker === undefined || Option.isNone(warm)
                ? undefined
                : resumedAt !== undefined && handed?.token === warm.value.token
                  ? handed.reading
                  : Option.getOrUndefined(
                      yield* SessionReadings.read({ home: keeper.home, runId: keeperId, uuids: tracked, through: resumedAt?.after, onLine: resends.see }),
                    )
            if (found === undefined || tracker === undefined)
              return {
                taken: new Set<string>(),
                renamed: new Map<string, string>(),
                over: new Array<string>(),
                acked: null,
                ownFrom: null,
                readThrough: null,
                answered: false,
              }
            const { reading, renamed, over } = resends.settle(found)
            for (const uuid of over) tracker.forget(uuid)
            for (const [uuid, name] of renamed) tracker.sentAs(uuid, name)
            const read = { taken: reading.taken, renamed, over, acked: reading.acked, ownFrom: reading.own[0]?.seq ?? null }
            // The lines this turn does not read itself: up to its wake line, or up to the first one that took its messages.
            const before = wake?.after ?? (reading.own[0]?.seq ?? Number.POSITIVE_INFINITY) - 1
            tracker.seed(reading.tasks.flatMap(task => (task.seq <= before ? [task.line] : [])))
            let readThrough: number | null = null
            // A line may ask the person, and this keeper runs already: no other turn of the thread waits for that.
            if (reading.own.length > 0) yield* started
            // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- lines are applied in stream order
            for (const line of reading.own) {
              yield* keptLine({ ...line, replay: line.seq <= reading.acked })
              readThrough = line.seq
              if (yield* tracker.observe(line.text)) return { ...read, readThrough, answered: true }
            }

            return { ...read, readThrough, answered: false }
          })
          const taken = spoolRead.taken
          /** The last spool line this turn already read: a live attach goes on from it, so no line falls in between. */
          const readThrough = spoolRead.readThrough
          if (readThrough !== null) lastSeq = readThrough
          /** From here the session prints with no turn reading it: what it says goes to a wake. */
          const watched = Effect.suspend(() =>
            session?.onBackground === undefined || tracker === undefined || cli === undefined
              ? Effect.void
              : session.onBackground({
                  keeperId,
                  cli,
                  after: lastSeq,
                  taskIds: tracker.running(),
                  names: tracker.runningNames(),
                  outputs: tracker.runningOutputs(),
                }),
          )
          if (spoolRead.answered) {
            yield* watched
            return answeredOr({ exitCode: 0, signal: null })
          }
          // A warm CLI already running takes this turn's lines on its stdin; a new one gets them with its launch.
          const reused = Option.exists(warm, each => each.childPid !== null)
          const unsent = session === undefined ? [] : session.messages.filter(message => !taken.has(message.uuid) && !spoolRead.over.includes(message.uuid))
          const lines =
            session === undefined
              ? null
              : unsent.map(message => request.protocol.stdin(message.text, message.images, spoolRead.renamed.get(message.uuid) ?? message.uuid) ?? '').join('')
          // Joining and starting part here, under the thread's start lock: a session that closed since it was found comes
          // back through `keptUntilRead` and gets its copy then.
          if (keeper.existing === undefined && Option.isNone(warm) && keeper.beforeStart !== undefined && !(yield* keeper.beforeStart)) {
            notCarried = true
            return { exitCode: null, signal: 'the earlier session could not be brought to the account of this turn' }
          }
          if (session !== undefined && resumedAt === undefined && Option.isNone(warm))
            yield* ClaudeSessions.makeRoom({ home: keeper.home, cap: session.maxWarmIdle })
          if (session !== undefined) {
            // Again: the turn before this one may have ended since, and marked the session unused.
            ClaudeSessions.begin(keeperId)
            if (wake === undefined) {
              ClaudeSessions.liveBegin(keeperId, keeper.runId)
              yield* Effect.addFinalizer(() => Effect.sync(() => ClaudeSessions.liveEnd(keeperId, keeper.runId)))
            }
          }
          // Held before the keeper starts: a hand-over marked while it starts must reach this turn, or leaving it stops the
          // CLI the next server re-attaches to (#58).
          KeeperTurns.hold({ keeperId, runId: keeper.runId, session: session !== undefined, live: wake === undefined })
          yield* Effect.addFinalizer(() => Effect.sync(() => KeeperTurns.release({ keeperId, runId: keeper.runId })))
          // The new keeper takes the name, and the file, of the thread's last one.
          if (session !== undefined && Option.isNone(warm)) yield* session.storeLeft?.({ keeperId }) ?? Effect.void
          const record =
            keeper.existing ??
            Option.getOrUndefined(warm) ??
            (yield* KeeperClient.start(spawner, {
              home: keeper.home,
              runId: keeperId,
              session:
                session === undefined
                  ? null
                  : {
                      idleMs: session.idleMs,
                      backgroundPinMs: session.backgroundPinMs,
                      unansweredMs: session.unansweredMs,
                      threadId: session.threadId,
                      ...(hold === null ? {} : { onlyReads: true }),
                      ...(wantedSignature === undefined ? {} : { presetSignature: wantedSignature }),
                    },
              binary: request.binary,
              args: [...request.extraArgs, ...args],
              launchPriority: request.launchPriority ?? null,
              cwd: request.cwd,
              env: { ...environment, PWD: request.cwd },
              owner: { home: keeper.home, pid: host.pid },
              ...(request.mcpGateway?.http === undefined ? {} : { mcp: request.mcpGateway.http.url }),
              ...(steers === undefined || steerServer === undefined
                ? {}
                : { steerServer: { ...steerServer, args: [...request.extraArgs, ...steerServer.args], sessionId: request.sessionId } }),
              attachTimeoutMs: keeper.attachTimeoutMs,
              listenTimeoutMs: keeper.attachTimeoutMs,
              program: keeper.program,
              cleanup: [...keeper.cleanup],
              account: keeper.account,
              ...(request.protocol.leftoverNotice === undefined
                ? {}
                : { leftover: { notice: request.protocol.leftoverNotice, waitMs: keeper.leftoverWaitMs ?? 0 } }),
            }))
          printedBy = `${keeperId}:${record.token}`
          cli = record.pid
          if (session !== undefined) askSession = record.token
          /** Where this turn's own lines start: null when that is the line the session printed last, known once connected. */
          let ownAfter = wake?.after ?? resumedAt?.after ?? (reused ? readThrough : 0)
          // Every reader of a running session starts at the mark, never past it: what the session said before this turn and
          // no turn stored (a report after its wake left, a subagent's text: incidents 2026-12-14 and 2026-12-25) is stored now.
          const after = session === undefined || spoolRead.acked === null ? ownAfter : Math.min(ownAfter ?? spoolRead.acked, spoolRead.acked)
          /** A line before this turn's own: its text is stored, it starts, asks and ends nothing here. */
          const isEarlier = (seq: number) => session !== undefined && ownAfter !== null && seq <= ownAfter
          /** One of them this turn already applied from the session's file. */
          const isApplied = (seq: number) =>
            resumedAt === undefined && readThrough !== null && spoolRead.ownFrom !== null && seq >= spoolRead.ownFrom && seq <= readThrough
          /** The last line that says something: a CLI with nothing to do still prints a keep-alive every half minute. */
          let saidSeq = lastSeq
          /** The last line printed before this turn: a line up to it is one no turn read. */
          let printedBefore = 0
          const readLine = (seq: number) => {
            lastSeq = seq
            if (session !== undefined) ClaudeSessions.read({ keeperId, token: record.token, seq })
          }
          const kill = yield* Ref.make<Effect.Effect<void>>(Effect.void)
          // `onAttached` registers the CLI's kill, which closes over these options and, through `authorize`, over the
          // turn's whole history: kept past the turn, every turn's history stayed alive.
          yield* Effect.addFinalizer(() => Effect.sync(request.unregister))
          // Leaving before the CLI ended stops it unless this server handed the turn over or another process took its run. It runs inside the
          // connection's own scope, before that scope closes the socket: a Kill written after it is never delivered.
          /** Set when a wake turn leaves its CLI unanswered on purpose: the warm session keeps running for the next turn. */
          let leftQuietly = false
          /** This wake left for a live turn, which reads on and leaves a watch of its own. */
          let joinedAnother = false
          let stoppedHere = false
          const stopUnlessHandedOver = Effect.gen(function* () {
            if (KeeperTurns.keepAlive(keeperId, keeper.runId) || leftQuietly) return
            // The new drive reads this same CLI: a Kill from here would end its turn.
            if (keeper.takenOver !== undefined && (yield* keeper.takenOver)) return
            stoppedHere = true
            yield* Effect.flatten(Ref.get(kill))
          }).pipe(
            // A keeper that died with its socket never answers the write: leaving the turn must not wait on it.
            Effect.timeout('5 seconds'),
            Effect.ignore,
          )
          const turnUuids = (session?.messages.map(message => message.uuid) ?? []).filter(uuid => !spoolRead.over.includes(uuid))
          const writer = yield* Deferred.make<(text: string) => Effect.Effect<void>>()
          /** Done once a person pressed Stop. */
          const stopPressed = yield* Deferred.make<void>()
          if ((resumesCut || session?.asksAgain === true) && tracker !== undefined && session !== undefined)
            tracker.continueHeld(uuid =>
              Effect.gen(function* () {
                if (session.onStart !== undefined) yield* session.onStart({ keeperId, after: lastSeq, uuids: [uuid], retry: recovering })
                const write = yield* Deferred.await(writer)
                yield* write(request.protocol.stdin(heldContinuation, [], uuid) ?? '')
              }).pipe(Effect.orDie),
            )
          // A new session's CLI gets this turn's lines with its launch: they start at line 0.
          if (session?.onStart !== undefined && resumedAt === undefined && wake === undefined && !reused)
            yield* session.onStart({ keeperId, after: 0, uuids: turnUuids, retry: recovering })
          /**
           * The requests this turn's own lines will not bring: the CLI asked while no turn read it, or a wake turn that
           * folded into this one had asked. Until each is answered the CLI reads nothing more, this turn's message included
           * (run 3614fdc7, 2026-12-23: 25 minutes).
           */
          const missedAsks = (controls: { readonly printed: number; readonly asks: ReadonlyArray<OpenAsk> }) => {
            if (prompt === undefined || wake !== undefined) return []
            return controls.asks
              .filter(each => each.seq <= (ownAfter ?? controls.printed))
              .flatMap(each => Option.toArray(prompt.request(each.text)))
              .filter(asked => !handledAsks.has(asked.id))
              .map(asked => ClaudeSessions.answerOnce(`${record.token}:${asked.id}`, answerAsk(prompt, asked, true)))
          }
          const attached = KeeperClient.attach({
            reader: session === undefined ? undefined : keeper.runId,
            record,
            authorize: keeper.authorize ?? Effect.void,
            lostMs: keeper.lostMs,
            // The prompt goes with the launch, so a server that dies right after it cannot leave the CLI without one. A CLI
            // that asks keeps its stdin open: each answer is written through the keeper, and the turn's end closes it.
            // A warm session keeps its stdin open across turns: only the session's idle reap closes it.
            launch: lines === null ? { input: stdin, end: prompt === undefined } : { input: lines, end: false },
            after,
            // The session's file told no mark (somebody removed it): the keeper knows it too.
            unstored: session !== undefined && spoolRead.acked === null,
            // A wake turn only reads the session; it never takes write control from a live turn on the same keeper.
            control: wake === undefined,
            answersOwed: () => session !== undefined && (tracker?.unanswered().length ?? 0) > 0,
            until:
              tracker === undefined
                ? undefined
                : text => {
                    // Its tasks are known from the session's file (`seed`), and an old answer must not end this turn.
                    if (isEarlier(lastSeq) && (wake !== undefined || resumedAt !== undefined || readThrough !== null)) return Effect.succeed(false)
                    tracker.catchUp(lastSeq < printedBefore)
                    return Effect.tap(tracker.observe(text), () => Effect.sync(() => fold?.applied(lastSeq)))
                  },
            mayLeave: session !== undefined && keeper.existing === undefined && Option.isSome(warm),
            onConnected: controls =>
              Effect.gen(function* () {
                yield* Ref.set(kill, controls.kill)
                yield* Effect.forkScoped(Effect.andThen(controls.ended, Deferred.succeed(cliGone, undefined)))
                printedBefore = controls.printed
                ownAfter ??= controls.printed
                yield* Deferred.succeed(writer, controls.write)
                if (lines !== null && reused && wake === undefined && resumedAt === undefined) {
                  // What the CLI said by itself before this turn is a wake's to store: this turn passes over those lines, and
                  // its message goes out after them. A wake that needs longer still reads them, only later.
                  yield* ClaudeSessions.foldWakes(keeperId, controls.printed).pipe(Effect.timeout('5 seconds'), Effect.ignore)
                  // A warm CLI's turn starts after the lines it printed so far: recorded before its messages go out.
                  if (session?.onStart !== undefined) yield* session.onStart({ keeperId, after: controls.printed, uuids: turnUuids, retry: recovering })
                  if (lines !== '') yield* controls.write(lines)
                }
                // While this turn runs, a steer may write to its CLI and join it (plans/work/claude-runtime.md S9).
                if (joinedThread !== undefined && tracker !== undefined) {
                  // A connection whose keeper is gone never takes the line: the turn's resumed CLI gets the message instead.
                  const write = (text: string) => Effect.raceFirst(controls.write(text), controls.ended)
                  const turnScope = yield* Effect.scope
                  /** One take per message: a second press waits for the first one's end. */
                  const takes = new Map<string, Fiber.Fiber<void>>()
                  const takeNow = Effect.fnUntraced(function* (uuid: string, line: string) {
                    const requestId = ClaudeSessions.newRequestId()
                    const answer = yield* tracker.withdrawal(requestId, uuid)
                    yield* write(ClaudeSessions.withdrawInput({ requestId, uuid }))
                    const given = yield* Effect.raceFirst(Deferred.await(answer), Effect.as(controls.ended, 'read' as const))
                    // Read in the meantime: stopping the command now would cut the answer to this very message.
                    if (given === 'read') return
                    // Stopped meanwhile: the message went back to the queue, and the Stop interrupts the turn itself.
                    if (tracker.stopping()) return
                    if (given === 'withdrawn') tracker.sentAs(uuid, SessionLines.takenNow(uuid))
                    const interrupt = ClaudeSessions.interruptInput(`${requestId}_stop`)
                    // A CLI that cannot give a message back keeps it: the stop alone lets it go, in its own order.
                    yield* write(given === 'withdrawn' ? `${interrupt}${line}` : interrupt)
                  })
                  ClaudeSessions.follow(keeper.runId, {
                    threadId: joinedThread,
                    write,
                    reserve: tracker.reserve,
                    holds: tracker.holds,
                    keepLine: tracker.keepLine,
                    keptLine: tracker.keptLine,
                    // On the turn's scope: a page that leaves after the withdrawal must not leave the message in no queue.
                    take: (uuid, line) =>
                      Effect.gen(function* () {
                        const running = takes.get(uuid) ?? (yield* Effect.forkIn(takeNow(uuid, line), turnScope, { startImmediately: true }))
                        takes.set(uuid, running)
                        const ended = yield* Effect.timeoutOption(Fiber.await(running), takeAnswerWithin)

                        return Option.isSome(ended) ? ('taken' as const) : ('waiting' as const)
                      }),
                    movement: tracker.movement,
                    taken: tracker.taken,
                    stopping: tracker.stopping,
                  })
                  // The server before this one ended between a withdrawal and the message's return: no CLI holds it. One it
                  // did get is dropped by its name, and nothing is stopped for it here.
                  yield* Effect.forEach(
                    session?.resume === undefined ? [] : (session.withdrawn ?? []),
                    line => {
                      tracker.sentAs(line.uuid, SessionLines.takenNow(line.uuid))
                      return write(ClaudeSessions.takenInput({ ...line, images: [] }))
                    },
                    {
                      discard: true,
                    },
                  )
                  yield* Effect.addFinalizer(() => Effect.sync(() => ClaudeSessions.unfollow(keeper.runId)))
                }
                /**
                 * A person's Stop, once this turn's own lines went out: the CLI gives back the messages it did not read, then
                 * ends its turn. It ends the command of its running step itself; no process is signalled here, so its
                 * background commands go on (claude 2.1.354, recorded: `interrupt-beside-background-commands`).
                 */
                if (session !== undefined && tracker !== undefined)
                  yield* Effect.gen(function* () {
                    yield* Deferred.await(stopPressed)
                    const stop = tracker.stop(ClaudeSessions.newRequestId)
                    if (stop === undefined) return
                    yield* Effect.raceFirst(
                      controls.write(`${stop.asks.map(ClaudeSessions.withdrawInput).join('')}${ClaudeSessions.interruptInput(stop.requestId)}`),
                      controls.ended,
                    )
                    yield* Deferred.succeed(stopAsked, undefined)
                  }).pipe(Effect.forkScoped)
                if (prompt === undefined) return
                yield* Stream.fromQueue(answers).pipe(
                  Stream.runForEach(controls.write),
                  Effect.andThen(session === undefined ? controls.endInput : Effect.void),
                  Effect.forkScoped,
                )
                // Beside the turn's own lines: the person may take hours, and a CLI that dies meanwhile ends the turn itself.
                yield* Effect.forEach(missedAsks(controls), each => Effect.ignore(each), { concurrency: 'unbounded', discard: true }).pipe(Effect.forkScoped)
              }),
            onAttached: attached =>
              Effect.gen(function* () {
                yield* Ref.set(kill, attached.kill)
                const own = { kill: attached.kill, pid: attached.childPid, kept: true }
                request.register(
                  session === undefined || tracker === undefined
                    ? own
                    : { ...own, interrupt: Effect.asVoid(Deferred.succeed(stopPressed, undefined)), background: tracker.runningTasks },
                )
                // The CLI runs and its record names it: the thread's next turn joins it.
                yield* started
              }),
            // A warm session's lines are this turn's from `after` on, except, for a wake turn, the ones a turn of this server
            // read since its watcher was armed: that turn posted them and recorded their usage (thread ae2be877, 2026-12-17).
            onLine:
              session === undefined
                ? keptLine
                : line =>
                    Effect.suspend(() => {
                      const readByAnother = wake === undefined ? undefined : ClaudeSessions.lastRead({ keeperId, token: record.token })
                      readLine(line.seq)
                      if (!SessionLines.keepsAlive(line.text)) saidSeq = line.seq
                      if (isApplied(line.seq)) return Effect.void
                      const earlier = isEarlier(line.seq)

                      return keptLine({ ...line, replay: !earlier && readByAnother !== undefined && line.seq <= readByAnother }, earlier)
                    }),
          }).pipe(
            // Stopped by a person: what the CLI still printed while it ended has no turn to store it.
            Effect.onExit(exit =>
              Exit.isSuccess(exit) ? Effect.void : Effect.andThen(stopUnlessHandedOver, stoppedHere && Exit.hasInterrupts(exit) ? watched : Effect.void),
            ),
            Effect.scoped,
          )
          /**
           * A wake turn waits for the CLI's own next turn. One the CLI never starts (a report it reads without answering)
           * left the thread "Working" for as long as the session lived: after `wakeIdleMs` without a line but keep-alives, the
           * wake settles quietly and the session stays up. A turn the CLI did start is waited for, however long its tool stays silent:
           * leaving it failed the run and left its answer unread (run wake-session-20c976df2534c5e3-1861, 2026-12-22).
           * A message steered into the wait is answered without that turn, so the wake then leaves after `answeredWakeIdleMs`.
           */
          const idleWake = Effect.gen(function* () {
            const idleMs = session?.wakeIdleMs ?? defaultWakeIdleMs
            const stepMs = Math.min(idleMs, answeredWakeIdleMs)
            let seenAt = saidSeq
            let quietMs = 0
            while (true) {
              yield* Effect.sleep(Duration.millis(stepMs))
              quietMs = saidSeq === seenAt ? quietMs + stepMs : 0
              seenAt = saidSeq
              if (quietMs === 0 || tracker?.working() === true) continue
              if (quietMs >= idleMs || tracker?.answeredSteers() === true) break
            }
            tracker?.leave()
            leftQuietly = true
            yield* Ref.set(sawResult, true)
            yield* Ref.set(answered, true)

            return { exitCode: 0, signal: null, stderr: '', endedItself: false, left: false }
          })
          const folded = Effect.gen(function* () {
            if (fold === undefined) return yield* Effect.never
            yield* fold.folded
            leftQuietly = true
            joinedAnother = true
            yield* Ref.set(sawResult, true)
            yield* Ref.set(answered, true)

            return { exitCode: 0, signal: null, stderr: '', endedItself: false, left: false }
          })
          const result = yield* wake === undefined ? attached : Effect.raceFirst(attached, Effect.raceFirst(idleWake, folded))
          if (result.left) {
            leavingKeeper = record
            return { exitCode: null, signal: result.signal }
          }
          yield* Ref.update(stderr, lines => [...lines, ...result.stderr.split('\n').filter(each => each !== '')].slice(-stderrLines))
          if (session !== undefined && tracker !== undefined && wake !== undefined && session.onTasks !== undefined) yield* session.onTasks(tracker.ended())
          if (session !== undefined && tracker !== undefined && tracker.stopping()) {
            // A person stopped the turn: it has no answer, and that is no failure.
            if (result.exitCode === 0) {
              yield* Ref.set(sawResult, true)
              yield* Ref.set(answered, true)
            }
            yield* session.onUnread?.(tracker.givenBack().filter(uuid => !turnUuids.includes(uuid))) ?? Effect.void
          }
          // A CLI nobody stopped ended in the middle of the turn: its session holds the work, so the caller resumes it once.
          // A turn that joined a CLI already gone read no line of it: its session is the one the thread recorded. A CLI this
          // turn started names it itself, or it never got that far (a refused launch, a lost session).
          const cutSession = cliSession ?? (reused ? request.sessionId : null)
          if (steers !== undefined && tracker !== undefined) {
            yield* tracker.close
            yield* steers.onUnread(tracker.unread().filter(uuid => uuid !== keeper.runId))
          }
          if (
            session !== undefined &&
            tracker !== undefined &&
            result.endedItself &&
            !tracker.stopping() &&
            // Pressed, and the CLI died before it was asked.
            !(yield* Deferred.isDone(stopPressed)) &&
            cutSession !== null &&
            !recovering &&
            resume?.retry !== true
          ) {
            yield* tracker.close
            const uuids = tracker.unanswered()
            if (uuids.length > 0 || (wake !== undefined && tracker.working())) {
              cut = { keeper: { runId: keeperId, token: record.token }, sessionId: cutSession, uuids }
              return {
                exitCode: null,
                signal: result.signal ?? `${request.binary} exited with code ${String(result.exitCode)} before it printed the result line of its turn`,
              }
            }
          }
          if (tracker?.foreign() === true && result.exitCode === 0) {
            yield* Ref.set(sawResult, true)
            yield* Ref.set(answered, true)
            yield* watched
            return { exitCode: 0, signal: null }
          }
          // The CLI outlives the turn, and its background tasks too: what it says later is read by a wake turn (S10).
          if (result.exitCode === 0 && !joinedAnother) yield* watched

          return answeredOr({ exitCode: result.exitCode, signal: result.signal })
        })
      /**
       * A turn that found its warm session closing goes on in a fresh one, once the old keeper left. Each look has its own
       * scope: what it held (the thread's start lock, the session) is let go before the next.
       */
      const keptUntilRead = (keeper: KeeperOptions) =>
        Effect.gen(function* () {
          while (true) {
            leavingKeeper = undefined
            const exit = yield* Effect.scoped(kept(keeper))
            if (leavingKeeper === undefined) return exit
            yield* KeeperClient.waitLeft(leavingKeeper)
          }
        })
      if (request.protocol.prepareLaunch !== undefined && request.keeper?.spooled === undefined)
        yield* request.protocol.prepareLaunch({
          spawner,
          binary: request.binary,
          extraArgs: request.extraArgs,
          gateway: request.mcpGateway,
          onlyReads: hold !== null,
          cwd: request.cwd,
          environment,
          extendEnv: false,
          ownsHome: request.ownsHome === true,
        })
      const exit = request.keeper === undefined ? yield* direct : yield* keptUntilRead(request.keeper)
      const unhandledLines = yield* Ref.get(unhandled)
      const events = yield* Ref.get(seen)
      // A CLI that reports its whole turn on one final line produces no answer when that line never arrives: a run that
      // exits cleanly after only frames (or after text this protocol cannot read) is a failure with the way out, not a
      // turn that completed with nothing.
      if ((resultLine !== undefined || readSession !== undefined) && exit.signal === null && exit.exitCode === 0 && !(yield* Ref.get(sawResult)))
        return yield* new ExternalAgentFailure({
          message: `${request.binary} exited before it printed the result line of its turn, so this turn has no answer: ${unhandledLines} line(s) were not in the ${request.protocol.id} shape and ${events} were`,
          hint: 'Retry agent.run: the CLI session keeps what it did. If it keeps happening, run the same prompt in the CLI itself to see why it stops early.',
        })
      if (closing !== undefined && exit.signal === null && exit.exitCode === 0 && !(yield* Ref.get(answered)))
        return yield* new ExternalAgentFailure({
          message: `the ${request.protocol.id} stream ended without its ${closing} line, so this turn has no answer: ${unhandledLines} line(s) were not in this protocol's shape and ${events} were (${request.binary} -p <prompt> --output-format json)`,
          hint: `Check that the installed ${request.binary} supports \`-p --output-format json\` (npm i -g command-code@latest installs the release this agent CLI was written against), then retry agent.run.`,
        })

      return {
        exitCode: exit.exitCode,
        signal: exit.signal,
        stderr: tail(yield* Ref.get(stderr)),
        unhandledLines,
        events,
        ...(cut === undefined ? {} : { cut }),
        ...(notCarried ? { notCarried: true as const } : {}),
        ...(joinedOther ? { otherLaunch: true as const } : {}),
      }
    }),
  ).pipe(
    Effect.withSpan('agent external process', { attributes: { binary: request.binary } }),
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
  )
