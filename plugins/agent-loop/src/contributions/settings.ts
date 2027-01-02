import { Participants, callerIsPerson, CurrentInvocation } from '@notrecode/kernel/invocation'
import { contribute } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { resolveSetting } from '@notrecode/runtime-contracts/config-resolve'
import { ApprovalMode } from '@notrecode/runtime-contracts/approvals'
import { messagesList, messagesSend, type ThreadArchived, threadsGet, type ThreadNotFound, type ThreadsStorageFailure } from '@notrecode/threads/contracts'
import { MessagePages } from '@notrecode/threads/message-pages'
import { approvalsGetMode, approvalsSetMode } from '@notrecode/tools-core/contracts'
import { Effect, Option, Path, Schema } from 'effect'
import { AgentLoopFailure, agentRun } from '../contracts.ts'
import { Conversation } from '../history.ts'
import { LastTurn, nextTurnOf } from '../last-turn.ts'
import { agentMode, agentPlanApprove, PlanNotFound, TurnActive } from '../mode-contracts.ts'
import { ThreadSettings } from '../thread-settings.ts'
import { activeStates, runErrorTags, runsFailure } from './run-common.ts'
import type { AgentLoopSources, ContributionDomain } from './sources.ts'
import { Turns } from './turns.ts'

/** How an approved plan reaches the agent: the person's instruction, so the build turn treats it as the task. */
const planApprovedPreface = 'The plan below is approved. Switch to building: implement it now, step by step, and verify it.'

const threadErrorTags: ReadonlyArray<string> = ['ThreadNotFound', 'ThreadArchived', 'ThreadsStorageFailure']
/** Thread errors pass through as the contract declares them; anything else a dependency adds becomes an `AgentLoopFailure`. */
const isThreadError = <E extends { readonly _tag: string }>(error: E): error is Extract<E, ThreadNotFound | ThreadArchived | ThreadsStorageFailure> =>
  threadErrorTags.includes(error._tag)

/** The modes a folder remembers: Plan and Bypass permissions (full-access, full-auto) are never remembered. */
const rememberableMode = (mode: string): mode is ApprovalMode => mode === 'ask' || mode === 'auto-edit'

/** The absolute folder a thread records as its project, when it has one. */
const folderOf = Effect.fnUntraced(function* (thread: string) {
  const kernel = yield* Kernel
  const project = yield* kernel.invoke(threadsGet, { thread }).pipe(
    Effect.map(record => record.project),
    Effect.orElseSucceed(() => null),
  )
  if (project === null || project === '') return undefined
  const path = Option.getOrUndefined(yield* Effect.serviceOption(Path.Path))

  return path === undefined ? (project.startsWith('/') ? project : undefined) : path.isAbsolute(project) ? project : undefined
})

/** `agent-loop.modeByFolder` read at call time: the setting when a layer sets it, else the plugin's own config. */
const modeByFolderOf = Effect.fnUntraced(function* (fallback: Readonly<Record<string, ApprovalMode>>) {
  const found = yield* resolveSetting({ key: 'agent-loop.modeByFolder', schema: Schema.Record(Schema.String, ApprovalMode) })

  return Option.getOrElse(found, () => fallback)
})

/** Writes a folder's mode through `config.set`; a write that fails does not undo the mode the person already chose. */
const rememberFolderMode = Effect.fnUntraced(function* (sources: AgentLoopSources, input: { readonly thread: string; readonly mode: ApprovalMode }) {
  const on = Option.getOrElse(
    yield* resolveSetting({ key: 'agent-loop.rememberModePerFolder', schema: Schema.Boolean }),
    () => sources.settings.rememberModePerFolder,
  )
  if (!on) return
  const folder = yield* folderOf(input.thread)
  if (folder === undefined) return
  const current = yield* modeByFolderOf(sources.settings.modeByFolder)
  if (current[folder] === input.mode) return
  const kernel = yield* Kernel
  if (Option.isNone(yield* Effect.option(kernel.operation('config.set')))) return
  yield* Participants.asPartOf('agent-loop')(
    kernel.invokeEncoded('config.set', { key: 'agent-loop.modeByFolder', value: { ...current, [folder]: input.mode } }),
  ).pipe(Effect.catchCause(cause => Effect.logWarning('the permission mode of the folder was not saved', { folder, cause: String(cause) })))
})

/** A thread's mode is its `agent-loop.mode` setting, written like `notre config set --thread` does. */
const setThreadMode = Effect.fnUntraced(function* (threadId: string, mode: 'build' | 'plan') {
  const kernel = yield* Kernel
  const hint = 'Load the config built-in (it serves config.set), or run `notre config set agent-loop.mode <build|plan> --thread <id>`.'
  if (Option.isNone(yield* Effect.option(kernel.operation('config.set'))))
    return yield* new AgentLoopFailure({ message: 'config.set is not loaded, so the only reads setting of the thread cannot be saved', hint })
  yield* Participants.asPartOf('agent-loop')(
    kernel.invokeEncoded('config.set', { key: 'agent-loop.mode', value: mode, scope: 'thread', thread: threadId }),
  ).pipe(Effect.mapError(error => new AgentLoopFailure({ message: `saving the thread's only reads setting failed: ${error._tag}`, hint })))
})

/**
 * Whose plan is approved: the agent named, else the one that ran the thread's last turn. A runtime that wraps a CLI
 * (Claude Code, Codex) writes under its own name and builds the plan itself, unless the thread's model moved to another.
 */
const plannerOf = Effect.fn('planner of')(function* (
  sources: AgentLoopSources,
  input: { readonly threadId: string; readonly agent?: string | undefined; readonly model?: string | undefined },
) {
  const overrides = yield* ThreadSettings.overrides(input.threadId, ['agent', 'model', 'route'])
  const last = Option.getOrUndefined(yield* LastTurn.of(input.threadId))
  const running = last !== undefined && activeStates.some(state => state === last.state) ? last.runId : undefined
  const isRuntime = input.agent !== undefined && (yield* LastTurn.kinds).includes(`agent.external.${input.agent}`)
  const runtime = isRuntime || input.agent === undefined ? nextTurnOf(input.threadId, last, isRuntime ? input.agent : null).agent : undefined
  if (runtime === undefined) {
    const agent = yield* sources.settings.agent(input.agent ?? Option.getOrUndefined(overrides.agent))

    return { id: agent.id, participantId: agent.participantId, builder: agent.id, running }
  }
  const model =
    input.model ?? Option.match(overrides.route, { onNone: () => Option.getOrUndefined(overrides.model), onSome: (route): string | undefined => route.model })
  const moved = !isRuntime && model !== undefined && !model.startsWith(`${runtime}/`)

  return { id: runtime, participantId: `agent:${runtime}`, builder: moved ? undefined : runtime, running }
})

/**
 * A thread's mode (`agent.mode`) and its plan's approval (`agent.plan.approve`): both write the same `agent-loop.mode`
 * setting, and the approval posts the plan as the person's instruction to build.
 */
export const settingsDomain: ContributionDomain = {
  file: 'settings.ts',
  order: 16,
  build: sources =>
    Effect.succeed([
      contribute(agentMode).impl({
        name: 'thread-setting',
        strength: 'default',
        run: input =>
          Effect.gen(function* () {
            const kernel = yield* Kernel
            yield* kernel.invoke(threadsGet, { thread: input.threadId })
            const previous = ThreadSettings.modeFor(sources.settings, yield* ThreadSettings.overrides(input.threadId, ['mode']))
            const mode = input.mode === 'toggle' ? (previous === 'plan' ? 'build' : 'plan') : input.mode
            if (mode === undefined || mode === previous) return { threadId: input.threadId, mode: previous, previous }
            yield* setThreadMode(input.threadId, mode)

            return { threadId: input.threadId, mode, previous }
          }),
      }),
      // A person's mode change remembers the folder's mode for new threads there; Plan (agent.mode) and Bypass
      // permissions (full-access, full-auto) are never written, and an agent's change never is either. Both wraps bind
      // only when the approvals plugin is loaded: a boot without it (tools off) must not be rejected for them.
      whenLoaded(
        contribute(approvalsSetMode).around({
          name: 'remember-folder-mode',
          wrap: next => input =>
            Effect.gen(function* () {
              const result = yield* next(input)
              const { level, id, mode } = input
              if (level !== 'thread' || mode === null || !rememberableMode(mode)) return result
              if (!(yield* callerIsPerson)) return result
              yield* rememberFolderMode(sources, { thread: id, mode })

              return result
            }),
        }),
      ),
      // A thread or project without a mode of its own starts from what its folder remembers.
      whenLoaded(
        contribute(approvalsGetMode).around({
          name: 'remembered-folder-mode',
          wrap: next => input =>
            Effect.gen(function* () {
              const answer = yield* next(input)
              if (answer.source !== 'default') return answer
              const scope =
                input.project === undefined && input.thread === undefined ? yield* Effect.map(CurrentInvocation, invocation => invocation.scope) : input
              const folder =
                scope.project !== undefined && scope.project !== null && scope.project !== ''
                  ? scope.project
                  : scope.thread === undefined
                    ? undefined
                    : yield* folderOf(scope.thread)
              if (folder === undefined) return answer
              const remembered = (yield* modeByFolderOf(sources.settings.modeByFolder))[folder]
              if (remembered === undefined || !rememberableMode(remembered)) return answer
              if (scope.thread !== undefined) {
                const named = Option.getOrUndefined(
                  yield* resolveSetting({ key: 'agent-loop.agent', threadId: scope.thread, schema: Schema.String, threadOnly: true }),
                )
                const agent = yield* sources.settings.agent(named).pipe(
                  Effect.catch(() => sources.settings.agent(undefined)),
                  Effect.option,
                )
                // A thread whose agent asks before every change, or whose agent is unknown, is never loosened by a
                // remembered folder mode.
                if (Option.isNone(agent) || agent.value.approvalMode === 'ask') return answer
              }

              return { mode: remembered, source: 'project' as const }
            }),
        }),
      ),
      contribute(agentPlanApprove).impl({
        name: 'native',
        strength: 'default',
        run: input =>
          Effect.gen(function* () {
            const kernel = yield* Kernel
            yield* kernel.invoke(threadsGet, { thread: input.threadId })
            const overrides = yield* ThreadSettings.overrides(input.threadId, ['mode'])
            const agent = yield* plannerOf(sources, input)
            const native = Option.getOrUndefined(yield* Turns.runningTurn(sources, input.threadId))
            const running = native?.runId ?? agent.running
            if (running !== undefined)
              return yield* new TurnActive({
                thread: input.threadId,
                runId: running,
                hint: 'The planning turn is still running: wait for its plan (agent.events), or stop it with agent.interrupt, then approve.',
              })
            const newest = yield* MessagePages.upTo(page => kernel.invoke(messagesList, page), {
              query: { thread: input.threadId, order: 'desc', limit: 4 },
              atMost: Number.POSITIVE_INFINITY,
              until: message => Conversation.latestText([message], agent.participantId) !== undefined,
            })
            const plan = Conversation.latestText(newest.messages.toReversed(), agent.participantId)
            if (plan === undefined)
              return yield* new PlanNotFound({
                thread: input.threadId,
                hint: `Agent ${agent.id} has not answered on this thread yet: ask for a plan while the thread only reads (agent.mode { mode: "plan" }, then agent.run).`,
              })
            if (ThreadSettings.modeFor(sources.settings, overrides) !== 'build') yield* setThreadMode(input.threadId, 'build')
            const message = yield* kernel
              .invoke(messagesSend, { thread: input.threadId, parts: [{ _tag: 'Text', text: `${planApprovedPreface}\n\n${plan.text}` }] })
              .pipe(
                Effect.mapError(error =>
                  isThreadError(error)
                    ? error
                    : new AgentLoopFailure({
                        message: `messages.send failed: ${error._tag}: ${error.message}`,
                        hint: 'Check the plugin that provides messages.send, then retry.',
                      }),
                ),
              )
            if (input.run === false) return { threadId: input.threadId, mode: 'build' as const, planSeq: plan.seq, messageSeq: message.seq, runId: null }
            const started = yield* kernel.invoke(agentRun, {
              threadId: input.threadId,
              ...(agent.builder === undefined ? {} : { agent: agent.builder }),
              ...(input.model === undefined ? {} : { model: input.model }),
            })

            return { threadId: input.threadId, mode: 'build' as const, planSeq: plan.seq, messageSeq: message.seq, runId: started.runId }
          }).pipe(Effect.catchTag(runErrorTags, runsFailure)),
      }),
    ]),
}
