import { turnRunKind } from '@notrecode/agent-loop/contracts'
import { externalTurnKind, unreadNoticeKind } from '@notrecode/agent-runtime-contracts/ids'
import type { ExternalTurnInput } from '@notrecode/agent-runtime-contracts/turn'
import { CurrentInvocation, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { runsList, RunStates } from '@notrecode/runs/contracts'
import { type Message, messagesList, messagesSend } from '@notrecode/threads/contracts'
import { Effect } from 'effect'
import type { BackgroundTask } from './process.ts'

const isTurn = (kind: string) => kind === turnRunKind || (kind.startsWith(`${externalTurnKind}.`) && !kind.endsWith('.background'))

/**
 * A recovery pass met input its runtime cannot read, because the thread is set to a model of another runtime. That stays
 * so until a person sends a message or changes the model, so the thread says it once instead of every pass asking for a
 * turn that is refused (2026-12-23: 12 threads, refused at every pass).
 */
export class UnreadNotice {
  /**
   * Whether another agent's turn is the one to read this input: the thread's latest turn is a CLI runtime's, whose own
   * pass looks after it, still runs, or started after the input arrived. A notice of this runtime would then be wrong.
   */
  static readonly readElsewhere = Effect.fn('unread input read elsewhere')(function* (input: {
    readonly threadId: string
    readonly kind: string
    readonly unread: ReadonlyArray<Message>
  }) {
    const kernel = yield* Kernel
    const latest = (yield* kernel.invoke(runsList, { threadId: input.threadId, limit: 20 })).find(run => isTurn(run.kind))
    if (latest === undefined || latest.kind === input.kind) return false

    return latest.kind !== turnRunKind || !RunStates.isTerminal(latest.state) || latest.createdAt >= (input.unread.at(-1)?.at ?? 0)
  })

  /**
   * Posts the notice and logs its reason, once per model and per latest unread message of a person: a trigger that posts
   * every hour does not repeat it, a message the owner sends later gets its own. The caller holds the thread's lock.
   */
  static readonly post = Effect.fn('unread input notice')(function* (input: {
    readonly turn: ExternalTurnInput
    readonly agent: string
    readonly model: string
    readonly unread: ReadonlyArray<Message>
  }) {
    const kernel = yield* Kernel
    const { threadId: thread, user } = input.turn
    const asked = input.unread.findLast(message => message.author.kind === 'human')?.seq ?? 0
    const key = `unread-notice:${input.agent}:${input.model}:${asked}`
    const said = yield* kernel.invoke(messagesList, { thread, correlationId: key, order: 'desc', limit: 1 })
    if (said.messages.length > 0) return
    const text = `The latest messages in this thread have not been read. The thread is set to ${input.model}, which ${input.agent}, the agent that worked here before, cannot run, so no turn was started. Send a message to continue on ${input.model}: it reads the waiting messages too. To continue on ${input.agent}, pick one of its models in the composer first.`
    yield* kernel
      .invoke(messagesSend, {
        thread,
        parts: [
          { _tag: 'Text', text },
          { _tag: 'Extension', kind: unreadNoticeKind, data: { model: input.model } },
        ],
      })
      .pipe(withInvocation({ participant: { id: `agent:${input.agent}`, kind: 'agent', onBehalfOf: user }, scope: { thread }, correlationId: key }))
    yield* Effect.logWarning('input a turn never read waits for a person: its thread is set to a model of another runtime', {
      threadId: thread,
      agent: input.agent,
      model: input.model,
    })
  })

  /**
   * Says, once per thread, that a person's message waits for the command to end because the installed CLI is too old to
   * move one to the background (`ClaudeSessions.makeWay`). Called as the person who sent it.
   */
  static readonly tooOldToMove = Effect.fn('old cli notice')(function* (input: { readonly threadId: string; readonly agent: string }) {
    const kernel = yield* Kernel
    const { participant } = yield* CurrentInvocation
    const thread = input.threadId
    const key = `too-old-to-move:${input.agent}:${thread}`
    const said = yield* kernel.invoke(messagesList, { thread, correlationId: key, order: 'desc', limit: 1 })
    if (said.messages.length > 0) return
    const text =
      'Your message waits until the running command ends: the installed Claude Code is too old to move a command to the background. Press Send now to stop the command and have the message read at once. To let commands go on beside your messages, run `notre harness update`.'
    yield* kernel
      .invoke(messagesSend, {
        thread,
        parts: [
          { _tag: 'Text', text },
          { _tag: 'Extension', kind: unreadNoticeKind, data: { reason: 'cli-too-old' } },
        ],
      })
      .pipe(withInvocation({ participant: { id: `agent:${input.agent}`, kind: 'agent', onBehalfOf: participant }, scope: { thread }, correlationId: key }))
    yield* Effect.logWarning('a message waits behind a command: the installed CLI is too old to move one to the background', {
      threadId: thread,
      agent: input.agent,
    })
  })

  /** Names, once per run, the background commands a Force stop ended with its CLI. Called as the person who pressed it. */
  static readonly forceStopEnded = Effect.fn('force stop notice')(function* (input: {
    readonly threadId: string
    readonly agent: string
    readonly runId: string
    readonly ended: ReadonlyArray<BackgroundTask>
  }) {
    const kernel = yield* Kernel
    const { participant } = yield* CurrentInvocation
    const thread = input.threadId
    const key = `force-stop-ended:${input.runId}`
    const said = yield* kernel.invoke(messagesList, { thread, correlationId: key, order: 'desc', limit: 1 })
    if (said.messages.length > 0) return
    const what = input.ended.every(task => task.command) ? 'command' : 'task'
    const count = `${String(input.ended.length)} background ${what}${input.ended.length === 1 ? '' : 's'}`
    yield* kernel
      .invoke(messagesSend, {
        thread,
        parts: [
          { _tag: 'Text', text: `Force stop ended ${count}: ${input.ended.map(task => task.name).join(', ')}.` },
          { _tag: 'Extension', kind: unreadNoticeKind, data: { reason: 'force-stop-ended' } },
        ],
      })
      .pipe(withInvocation({ participant: { id: `agent:${input.agent}`, kind: 'agent', onBehalfOf: participant }, scope: { thread }, correlationId: key }))
  })
}
