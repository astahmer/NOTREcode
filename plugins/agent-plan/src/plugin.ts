import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { contribute } from '@notrecode/kernel/contribution'
import { CurrentInvocation } from '@notrecode/kernel/invocation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { approvalCycleSteps, type ApprovalCycleStep } from '@notrecode/runtime-contracts/approvals'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { migrate } from '@notrecode/storage'
import { Clock, Effect, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import { AgentPlanOptions, NoThread, operations, type PlanView, todosGet, todosWrite } from './contracts.ts'
import { PlanProgress, type PlanWrite } from './progress.ts'
import { makePlanStore, migrations } from './store.ts'
import { planBand, planCallCard, planCard, planProgressChip, planStepChip } from './ui-metadata.ts'

/** The plan step of the approval cycle (`approvals.cycleMode`): entering plan mode, leaving back to build. */
const planCycleStep: ApprovalCycleStep = {
  id: 'plan',
  title: 'Plan',
  description: 'Read-only: the agent reads and writes a plan, changing nothing until the plan is approved.',
  enter: { operation: 'agent.mode', input: { threadId: '{threadId}', mode: 'plan' } },
  leave: { operation: 'agent.mode', input: { threadId: '{threadId}', mode: 'build' } },
}

const exposures = exposeTools({
  name: 'agent-plan',
  entries: [
    {
      _tag: 'Tool',
      operation: todosGet.id,
      cli: { flags: { threadId: 'thread' } },
      render: {
        _tag: 'Text',
        lines: [
          '{label}[[ · updated {updatedAt|time}]]',
          {
            each: 'steps',
            lines: ['{status|map:completed=[x],in_progress=[>],pending=[ ]} {content}[[ ({elapsedMs} ms)]]'],
            empty: 'no plan yet for this thread.',
          },
        ],
      },
    },
    {
      _tag: 'Tool',
      operation: todosWrite.id,
      cli: { flags: { threadId: 'thread' } },
      render: { _tag: 'Text', lines: ['{label} ({total} steps, {completed} done)'] },
    },
  ],
})

/**
 * Plans per thread over SQLite, plus the pinned-step chip in the thread header (an Effect UI island from
 * `./ui-metadata.ts`). Setup needs the entry point's `SqlClient`.
 */
export const agentPlanPlugin = (options: AgentPlanOptions = {}) =>
  definePlugin({
    id: 'agent-plan',
    version: '0.1.0',
    operations,
    setup: Effect.gen(function* () {
      const settings = yield* Schema.decodeUnknownEffect(AgentPlanOptions)(options)
      const sql = yield* SqlClient.SqlClient
      yield* migrate({ plugin: 'agent-plan', migrations })
      const store = makePlanStore(sql, settings.historyLimit ?? 200)
      const timing = settings.stepTiming ?? true

      const threadOf = (input: { readonly threadId?: string }) =>
        Effect.gen(function* () {
          if (input.threadId !== undefined) return input.threadId
          const thread = (yield* CurrentInvocation).scope.thread
          if (thread !== undefined) return thread
          return yield* new NoThread({ message: 'no thread given', hint: 'Pass --thread <id> (threadId); only a call made inside a thread defaults to it.' })
        })

      const viewOf = (threadId: string, writes: ReadonlyArray<PlanWrite>, count: number, now: number): PlanView => {
        const latest = writes.at(-1)
        const plan = PlanProgress.progress(latest?.todos ?? [], timing ? PlanProgress.lineage(writes, writes.length - 1) : [])
        return {
          threadId,
          writes: count,
          updatedAt: latest?.time ?? null,
          label: PlanProgress.label(plan),
          total: plan.total,
          completed: plan.completed,
          current: plan.current,
          done: plan.done,
          steps: plan.steps.map(step => ({ ...step, elapsedMs: timing ? PlanProgress.elapsed(step, now) : null })),
        }
      }
      const read = (threadId: string) =>
        Effect.gen(function* () {
          const writes = yield* store.recent(threadId)

          return viewOf(threadId, writes, yield* store.count(threadId), yield* Clock.currentTimeMillis)
        })

      // The pinned step is off by this installation's setting, and a kernel without the layout plugin skips it
      // (`contributeUi` is guarded): the plans and their tools still load.
      // The plan tool's timeline row is the card's own header (owner round 3: one row, no band, no separate "Plan"
      // line): the ToolView keeps the tool's name for the TUI and the picker, and the timeline draws only the card.
      const planView = {
        _tag: 'ToolView',
        plugin: 'agent-plan',
        id: 'agent-plan.view.todos.write',
        tool: 'todos.write',
        label: 'Plan',
        row: 'hidden',
      } as const
      const chips = [...(settings.pinnedStep === false ? [] : [planStepChip, planBand]), ...(settings.progressChip === true ? [planProgressChip] : [])]
      // The transcript card is not a setting: a plan the turn wrote is the plan the conversation shows.
      const ui = [contributeUi({ plugin: 'agent-plan', entries: [...chips, planView, planCallCard, planCard] })]

      return [
        contribute(todosWrite).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const threadId = yield* threadOf(input)
              yield* store.append(threadId, { time: yield* Clock.currentTimeMillis, todos: input.todos })
              return yield* read(threadId)
            }).pipe(Effect.withSpan('plan write', { attributes: { steps: input.todos.length } })),
        }),
        contribute(todosGet).impl({ name: 'sqlite', strength: 'default', run: input => Effect.flatMap(threadOf(input), read) }),
        whenLoaded(exposures),
        whenLoaded(
          contribute(approvalCycleSteps).finalize({
            name: 'plan-step',
            map: steps => Effect.succeed([...steps, planCycleStep]),
          }),
        ),
        ...ui,
      ]
    }),
  })
