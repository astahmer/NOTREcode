import { CurrentInvocation, Participants, withInvocation } from '@notrecode/kernel/invocation'
import type { KernelShape } from '@notrecode/kernel/kernel-service'
import { ownCleanup } from '@notrecode/runtime-contracts/force-stop'
import type { ReasoningEffort } from '@notrecode/runtime-contracts/reasoning-effort'
import type { TurnIsolation } from '@notrecode/runtime-contracts/turn-isolation'
import { usageReport } from '@notrecode/runtime-contracts/usage'
import { runsGet } from '@notrecode/runs/contracts'
import { messagesList, messagesSend, threadsArchive, threadsCreateTemporary, threadsDelete } from '@notrecode/threads/contracts'
import { Clock, Data, Duration, Effect, Fiber, type FileSystem, Option, type Path } from 'effect'
import { agentInterrupt, agentRun } from './contracts.ts'

/** The agent that runs each subscription account kind through its official CLI. */
export const agentOfKind = { claude: 'claude-code', codex: 'codex', opencode: 'opencode' } as const
export type CliKind = keyof typeof agentOfKind
export const isCliKind = (kind: string): kind is CliKind => Object.hasOwn(agentOfKind, kind)

/** A subscription account, as the account plugin knows it. */
export interface CliSeat {
  readonly id: string
  readonly kind: CliKind
  /** The login it signs in with, by its profile's real path: two ids on one profile are one login. */
  readonly login: string
}

/** The turn did not start, or could not be read back; the message says why in one line. */
class AccountTurnFailed extends Data.TaggedError('AccountTurnFailed')<{ readonly message: string }> {}

const noUsage = { costMicros: 0, inputTokens: 0, outputTokens: 0, cachedTokens: 0, reasoningTokens: 0 }

/** Every refusal of the thread and turn operations carries what to do next, and most say what went wrong too. */
const said = (error: { readonly _tag: string; readonly message?: string | undefined; readonly hint?: string | undefined }) =>
  new AccountTurnFailed({ message: [error.message, error.hint].filter(part => part !== undefined && part !== '').join(' ') || error._tag })

/** How long a stopped turn gets to end on its own, so what it spent is recorded, before it is cancelled. */
const stopGrace = Duration.seconds(10)

/**
 * A folder of its own for one turn, outside every repository: a CLI that finds a repository above its folder reads that
 * project's instructions and may work in all of it. Removed with the caller's scope, whatever happened.
 */
export const throwawayFolder = Effect.fn('throwaway folder')(function* (input: {
  readonly fs: FileSystem.FileSystem
  readonly path: Path.Path
  readonly scratchRoot: string | undefined
  readonly prefix: string
  /** What to do about a folder that would sit inside a repository, when the caller has its own setting. */
  readonly hint?: string | undefined
}) {
  const { fs, path } = input
  // The real path: a CLI sandbox compares real paths, and macOS links its temporary directory.
  const folder = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: input.prefix, directory: input.scratchRoot }))
  for (let at = folder; at !== path.dirname(at); at = path.dirname(at))
    for (const marker of ['.git', '.jj'])
      if (yield* fs.exists(path.join(at, marker)))
        return yield* new AccountTurnFailed({
          message: `a turn would start inside the repository ${at}${input.hint === undefined ? '' : `: ${input.hint}`}`,
        })

  return folder
})

/**
 * One turn on a subscription account, as every other agent turn of this installation runs: `agent.run` on a temporary
 * thread of its own, routed to exactly that account, so the account's lease, its plan guard and the check while the turn
 * runs all apply and the CLI signs in from its own profile. Nothing here reads, copies or links a login. The turn is
 * stopped and its thread deleted when the caller's scope closes.
 */
export const accountTurn = Effect.fn('account turn')(function* (input: {
  readonly kernel: KernelShape
  readonly agent: string
  readonly account: string | null
  readonly model: string
  readonly effort: ReasoningEffort | null
  readonly isolation: TurnIsolation
  readonly folder: string
  readonly title: string
  readonly prompt: string
  readonly timeoutSeconds: number
}) {
  const { kernel } = input
  if (Option.isNone(yield* Effect.option(kernel.operation(agentRun.id))))
    return yield* new AccountTurnFailed({ message: 'the agent-loop plugin is off, so no account can run a turn: `notre plugins enable agent-loop`' })
  const thread = yield* Effect.acquireRelease(
    kernel.invoke(threadsCreateTemporary, { title: input.title, project: input.folder }).pipe(Effect.mapError(said)),
    created =>
      kernel.invoke(threadsArchive, { thread: created.id }).pipe(
        Effect.andThen(Participants.asPartOf('agent-loop')(kernel.invoke(threadsDelete, { threads: [created.id], confirm: true }))),
        Effect.catchCause(cause =>
          Effect.logWarning('a temporary thread could not be deleted; `notre threads archive` hides it', { thread: created.id, cause }),
        ),
      ),
  )
  const runId = `turn-${globalThis.crypto.randomUUID()}`
  const startedAt = yield* Clock.currentTimeMillis
  const interrupt = (force: boolean) => kernel.invoke(agentInterrupt, { runId, reason: 'the caller stopped this turn', force }).pipe(ownCleanup, Effect.ignore)
  yield* Effect.addFinalizer(() => interrupt(true))
  const caller = yield* CurrentInvocation
  const prompt = { parts: [{ _tag: 'Text' as const, text: input.prompt }] }
  // An agent's own message is no input to its turn, so another name signs the prompt it writes for itself. The start
  // stays the agent's: what is decided per agent before a turn, a spent budget for one, still sees who asks.
  const asksItself = caller.participant.kind === 'agent' && caller.participant.id === `agent:${input.agent}`
  if (asksItself)
    yield* kernel
      .invoke(messagesSend, { thread: thread.id, ...prompt })
      .pipe(
        withInvocation({ ...caller, participant: { id: `account-turn:${input.agent}`, kind: 'automation', onBehalfOf: caller.participant } }),
        Effect.mapError(said),
      )
  const turn = yield* Effect.forkScoped(
    kernel
      .invoke(agentRun, {
        threadId: thread.id,
        runId,
        agent: input.agent,
        route: { model: input.model, account: input.account, effort: input.effort },
        isolation: input.isolation,
        ...(asksItself ? {} : { message: prompt }),
        wait: true,
      })
      .pipe(Effect.mapError(said)),
  )
  const settled = yield* Fiber.join(turn).pipe(Effect.timeoutOption(Duration.seconds(input.timeoutSeconds)))
  if (Option.isNone(settled)) {
    yield* interrupt(false)
    yield* Fiber.await(turn).pipe(Effect.timeoutOption(stopGrace))
    yield* interrupt(true)
  }
  const run = yield* kernel.invoke(runsGet, { runId }).pipe(Effect.mapError(said))
  const endedAt = yield* Clock.currentTimeMillis
  const report = yield* kernel
    .invoke(usageReport, { groupBy: 'run', run: runId, from: startedAt, to: endedAt + 1 })
    .pipe(Effect.orElseSucceed(() => ({ groups: [] })))
  const spent = report.groups
    .filter(group => group.key === runId)
    .reduce(
      (sum, group) => ({
        costMicros: sum.costMicros + group.costMicros,
        inputTokens: sum.inputTokens + group.inputTokens,
        outputTokens: sum.outputTokens + group.outputTokens,
        cachedTokens: sum.cachedTokens + group.cachedTokens,
        reasoningTokens: sum.reasoningTokens + group.reasoningTokens,
      }),
      noUsage,
    )
  const page = yield* kernel.invoke(messagesList, { thread: thread.id, order: 'desc', limit: 500 }).pipe(Effect.mapError(said))
  const written = page.messages.filter(message => message.author.kind === 'agent')

  return {
    stopped: Option.isNone(settled) ? ('timeout' as const) : null,
    state: run.state,
    reason: run.reason,
    pendingWait: run.pendingWait,
    /** The text of the newest message that has any. */
    reply: written.map(message => message.parts.flatMap(part => (part._tag === 'Text' ? [part.text] : [])).join('\n')).find(text => text !== '') ?? '',
    toolCalls: written.reduce((sum, message) => sum + message.parts.filter(part => part._tag === 'ToolCall').length, 0),
    usage: spent,
  }
})
