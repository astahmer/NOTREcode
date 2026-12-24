import { Kernel } from '@notrecode/kernel/kernel-service'
import { runsKinds, runsList } from '@notrecode/runs/contracts'
import { Array, Effect } from 'effect'
import { agentRun } from './contracts.ts'

const externalPrefix = 'agent.external.'

/** The id prefix of a wake run (agent-runtimes `wake-<keeper>-<line>`). */
const wakeRunPrefix = 'wake-'

/**
 * The run kinds that are a thread's turns: every kind `agent.run` starts, the native loop's and each external runtime's
 * (Claude Code, Codex…), read from the registry so a runtime loaded later counts without this plugin naming it.
 */
const turnKinds = Effect.gen(function* () {
  const kernel = yield* Kernel
  const kinds = yield* kernel.invoke(runsKinds, {})

  return kinds.filter(kind => kind.startOperation === agentRun.id).map(kind => kind.kind)
})

export const LastTurn = {
  kinds: turnKinds,
  /**
   * The thread's most recent turn of any runtime, or none. A wake run (`wake-…`: a warm session reading its background
   * output) is not a turn the person's messages wait on: one that hung `running` held the queue for 20 hours (owner
   * 2026-12-14), so it never stands in for the thread's turn.
   */
  of: (threadId: string) =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      // One list over every kind, newest first: a read per kind asked nine times for a thread that runs one CLI.
      const latest = yield* kernel.invoke(runsList, { kinds: yield* turnKinds, threadId, limit: 20 })

      return Array.findFirst(latest, run => !run.runId.startsWith(wakeRunPrefix))
    }),
}

/**
 * The next turn of a thread whose last turn was `last`, on the agent `named` for it, else on the runtime that served the
 * thread: a CLI's turns are not the loop's, so no `agent-loop.agent` names it, and a start that names nobody is refused.
 */
export const nextTurnOf = (threadId: string, last: { readonly kind: string } | undefined, named?: string | null): typeof agentRun.input.Type => {
  const agent = named ?? (last?.kind.startsWith(externalPrefix) === true ? last.kind.slice(externalPrefix.length) : undefined)

  return agent === undefined ? { threadId } : { threadId, agent }
}
