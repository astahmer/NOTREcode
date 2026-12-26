import type { RunSummary } from '@notrecode/runs/contracts'
import { QuotaWait } from '@notrecode/runtime-contracts/quota-wait'
import { DateTime } from 'effect'
import { SettledTurn } from './limit-resume.ts'
import { oneLine } from './turn-children.ts'

/**
 * A child whose agent CLI has no account with room left (owner, 2026-12-25: seven Codex children sat waiting for their
 * reset for hours while Claude accounts had room). It goes on with the first entry of `delegation.goesOnWith` that has
 * room; with none, the thread that delegated it is told until when it waits and the command that moves it. What a person
 * picked stays. Everything here is a decision or a text over what was read; `plugin.ts` reads and acts.
 */

/** The kinds the turns of the agent CLIs run as, `agent.external.<program>`. */
const externalKind = 'agent.external.'

/** The turn a limit refused starts its follow-up a moment later; until then the thread does not say which of the two it is on. */
const settleMillis = 5_000

const isoOf = (millis: number) => DateTime.formatIso(DateTime.makeUnsafe(millis))

/** What the thread that delegated the child reads about it. */
export type SpentOutcome =
  | { readonly _tag: 'moved'; readonly to: string }
  | { readonly _tag: 'failed'; readonly to: string; readonly why: string }
  | { readonly _tag: 'picked' }
  | { readonly _tag: 'waits' }

/** An agent CLI and, where one is named, the model it runs. */
export interface SpentTarget {
  readonly agent: string
  readonly model: string | null
}

export interface SpentStop {
  readonly runId: string
  /** The stop, whichever of its turns shows it: the refused turn, or the follow-up that waits for the reset. */
  readonly id: string
  readonly ran: SpentTarget
  readonly resetAt: number | null
}

export class SpentChildren {
  static readonly externalKind = externalKind

  /** `claude-code/claude-opus-5-6` as an agent and its model. */
  static targetOf(this: void, entry: string): SpentTarget {
    const slash = entry.indexOf('/')
    return slash === -1 ? { agent: entry, model: null } : { agent: entry.slice(0, slash), model: entry.slice(slash + 1) }
  }

  static nameOf(this: void, target: SpentTarget): string {
    return target.model === null ? target.agent : `${target.agent}/${target.model}`
  }

  /** The stop a turn shows, when it is a CLI turn that a spent limit holds or ended. */
  static stopOf(run: RunSummary, now: number): SpentStop | null {
    if (!run.kind.startsWith(externalKind)) return null
    const agent = run.kind.slice(externalKind.length)
    const named = run.agent?.model ?? null
    const model = named?.startsWith(`${agent}/`) === true ? named.slice(agent.length + 1) : named
    const ran = { agent, model }
    const until = QuotaWait.until(run)
    if (run.state === 'waiting' && run.pendingWait?.key.startsWith(QuotaWait.resetKey) === true)
      return { runId: run.runId, id: run.runId.replace(/^quota-resume-\d+-/u, ''), ran, resetAt: until }
    if (!SettledTurn.stoppedOnLimit(run) || run.reason === null || now - run.updatedAt < settleMillis) return null
    return { runId: run.runId, id: run.runId, ran, resetAt: SettledTurn.statedReset({ reason: run.reason, failedAt: run.updatedAt }) }
  }

  static resetsSoon(resetAt: number | null, now: number): boolean {
    return resetAt !== null && resetAt - now < QuotaWait.shortWaitMillis
  }

  /** What to try, in order: another account of the child's own program first, then the list. */
  static targets(input: { readonly ran: SpentTarget; readonly list: ReadonlyArray<string> }): ReadonlyArray<SpentTarget> {
    const own = SpentChildren.nameOf(input.ran)
    return [input.ran, ...input.list.filter(entry => entry !== own).map(SpentChildren.targetOf)]
  }

  /** What the new program reads first: the order itself is in the thread it takes over. */
  static note(input: { readonly from: SpentTarget; readonly resetAt: number | null }): string {
    return `The plan limit of ${input.from.agent} is spent${input.resetAt === null ? '' : ` until ${isoOf(input.resetAt)}`}, so this thread goes on with you. Its last turn was cut off by that limit, not by the task: go on with the last order where it stopped, do not start over.`
  }

  /** The command that moves a child, as a terminal and an agent run it. */
  static command(input: { readonly threadId: string; readonly to: SpentTarget }): string {
    const { agent, model } = input.to
    const tool = JSON.stringify({ threadId: input.threadId, to: { agent, ...(model === null ? {} : { model }) }, mode: 'continue' })
    return [
      `Terminal: \`notre threads handoff ${input.threadId} --agent ${agent}${model === null ? '' : ` --model ${model}`} --mode continue\``,
      `Agent: \`threads.handoff\` with \`${tool}\``,
    ].join('\n')
  }

  /** One message for every child of one thread that stopped, moved or not. */
  static report(
    children: ReadonlyArray<{
      readonly title: string
      readonly threadId: string
      readonly stop: SpentStop
      readonly outcome: SpentOutcome
      /** Where the command moves it: null when nothing has room now, or nothing can move a thread. */
      readonly to: SpentTarget | null
    }>,
  ): string {
    const moved = children.filter(child => child.outcome._tag === 'moved').length
    const head = [
      ...(moved === 0 ? [] : [`${moved} went on elsewhere`]),
      ...(moved === children.length ? [] : [`${children.length - moved} ${children.length - moved === 1 ? 'waits' : 'wait'}`]),
    ].join(', ')
    const entries = children.map(({ title, threadId, stop, outcome, to }) => {
      const until = stop.resetAt === null ? 'its limit resets; no reset time is known' : isoOf(stop.resetAt)
      const from = SpentChildren.nameOf(stop.ran)
      const move = to === null ? 'No other program is known to have room now.' : `Move it now:\n${SpentChildren.command({ threadId, to })}`
      const said = {
        moved: () => `${from} is spent; it goes on with ${outcome._tag === 'moved' ? outcome.to : ''}. Its result is reported when it ends.`,
        failed: () =>
          `${from} is spent and the move to ${outcome._tag === 'failed' ? `${outcome.to} failed: ${oneLine(outcome.why, 300)}` : ''}\nIt waits as before, until ${until}.\n${move}`,
        picked: () => `${from} is spent. A person picked its account or model, so it was not moved: it waits until ${until}.`,
        waits: () => `${from} is spent; it waits until ${until}.\n${move}`,
      }[outcome._tag]()
      return `### ${title}\nthread ${threadId}\n\n${said}`
    })
    return [`Subagents stopped by a spent limit (${head}):`, ...entries].join('\n\n')
  }
}
