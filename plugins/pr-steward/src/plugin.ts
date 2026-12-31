import { makeGithubGh } from '@notrecode/host/github-cli'
import { contribute } from '@notrecode/kernel/contribution'
import { CurrentInvocation, Participants } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { migrate } from '@notrecode/storage'
import { messagesSend } from '@notrecode/threads/contracts'
import { triggersCreate, triggersDisable, triggersEnable } from '@notrecode/triggers/contracts'
import { Effect, Option, Semaphore } from 'effect'
import {
  MergeRefused,
  prStewardCheck,
  type PrTarget,
  prStewardList,
  prStewardMerge,
  prStewardStatus,
  prStewardStop,
  prStewardWatch,
  type StewardConfig,
  StewardNotFound,
  type StewardStatus,
} from './contracts.ts'
import { decide, summarize } from './decide.ts'
import { prStewardExposures } from './exposures.ts'
import { makeGh } from './gh.ts'
import { makeStore, migrations, type StewardRow } from './store.ts'
import { pullRequestSection } from './ui-metadata.ts'

export interface PrStewardOptions {
  /** The gh executable when a steward names none. Default `gh`. */
  readonly gh?: string
  /** The github.pr trigger's poll interval when a steward names none. Default `2m`. */
  readonly every?: string
}

/** `owner/name#12`: one steward per PR. */
const stewardId = (config: Pick<StewardConfig, 'repo' | 'number'>) => `${config.repo}#${config.number}`

/** Trigger ids end up in webhook URLs (`/hooks/<id>`), so they keep to URL-safe characters. */
const triggerBase = (config: Pick<StewardConfig, 'repo' | 'number'>) => `pr-steward-${config.repo.replace(/[^\w.-]/g, '-')}-${config.number}`

const prEvents = ['review', 'checks', 'comment', 'push', 'merged', 'closed'] as const
const webhookEvents = ['pull_request', 'pull_request_review', 'pull_request_review_comment', 'issue_comment', 'check_suite', 'check_run', 'status']

const describeError = (error: unknown) =>
  error instanceof Error ? `${error.name}: ${error.message !== '' ? error.message : 'reason' in error ? String(error.reason) : ''}` : String(error)

/**
 * The PR steward: watches one GitHub PR per steward through the triggers plugin (a `github.pr` source and optionally a
 * GitHub webhook), and on each change wakes the thread's agent with review feedback or failing checks, keeps the branch
 * updated and keeps a one-line status. It never merges on its own: `prSteward.merge` refuses every caller but a person.
 */
export const prStewardPlugin = (options: PrStewardOptions = {}) =>
  definePlugin({
    id: 'pr-steward',
    version: '0.1.0',
    operations: [prStewardWatch, prStewardCheck, prStewardStatus, prStewardList, prStewardStop, prStewardMerge],
    setup: Effect.gen(function* () {
      yield* migrate({ plugin: 'pr-steward', migrations })
      const store = yield* makeStore
      const gh = yield* makeGithubGh()
      // One check at a time per process: a trigger fire and a manual check must not act on the same change twice.
      const checking = yield* Semaphore.make(1)
      const ghOf = (config: StewardConfig) => makeGh(gh, { gh: config.gh ?? options.gh ?? 'gh', repo: config.repo, number: config.number })

      const load = (id: string) =>
        Effect.flatMap(
          store.get(id),
          Option.match({
            onNone: () => Effect.fail(new StewardNotFound({ id, message: `no PR steward ${id}; start one with prSteward.watch` })),
            onSome: Effect.succeed,
          }),
        )

      const statusOf = (row: StewardRow) =>
        Effect.map(store.actions(row.id), actions => {
          const pr = row.seen?.pr ?? null
          const status: StewardStatus = {
            id: row.id,
            config: row.config,
            phase: row.phase,
            pr,
            summary: summarize(row.config, row.phase, pr),
            triggerIds: row.trigger_ids,
            lastCheckedAt: row.last_checked_at,
            actions,
          }
          return status
        })

      const reload = (id: string) => Effect.flatMap(load(id), statusOf)

      /** Posts the context to the thread, then runs its agent; a missing agent loop leaves the message for the next turn. */
      const wake = (row: StewardRow, text: string) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const posted = yield* Effect.result(kernel.invoke(messagesSend, { thread: row.config.threadId, parts: [{ _tag: 'Text', text }] }))
          if (posted._tag === 'Failure') {
            yield* store.record(
              row.id,
              'error',
              `could not post to thread ${row.config.threadId}: ${describeError(posted.failure)}; fix the steward's threadId with prSteward.watch`,
            )
            return
          }
          const agent = row.config.agent
          const started = yield* Effect.result(
            kernel.invokeEncoded('agent.run', agent === undefined ? { threadId: row.config.threadId } : { threadId: row.config.threadId, agent }),
          )
          yield* started._tag === 'Success'
            ? store.record(row.id, 'woke-agent', text.split('\n').slice(1).join(' | ').slice(0, 300))
            : store.record(
                row.id,
                'error',
                `posted the context to ${row.config.threadId} but agent.run failed (${describeError(started.failure)}); enable the agent loop or run the thread's agent yourself`,
              )
        }).pipe(Effect.withSpan('pr-steward wake', { attributes: { steward: row.id, threadId: row.config.threadId } }))

      /** Disables (or, `on`, enables) the steward's triggers; without the triggers plugin there is nothing to switch. */
      const switchTriggers = (row: StewardRow, on: boolean) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          yield* Effect.forEach(
            row.trigger_ids,
            id =>
              (on ? kernel.invoke(triggersEnable, { id }) : kernel.invoke(triggersDisable, { id })).pipe(
                Effect.ignore({ log: 'Warn', message: `steward ${row.id} could not ${on ? 'enable' : 'disable'} the trigger ${id}` }),
              ),
            { discard: true },
          )
        })

      const check = (id: string) =>
        checking
          .withPermit(
            Effect.gen(function* () {
              const row = yield* load(id)
              if (row.phase !== 'watching') return yield* statusOf(row)
              const gh = ghOf(row.config)
              const view = yield* gh.view.pipe(Effect.tapError(error => store.record(id, 'error', error.message)))
              const decision = decide({ previous: row.seen, view, config: row.config })
              yield* store.saveSeen(id, decision.seen)
              if (decision.plan._tag === 'Stop') {
                yield* store.setPhase(id, decision.plan.phase)
                yield* switchTriggers(row, false)
                yield* store.record(id, 'stopped', `the pull request was ${decision.plan.phase}; the steward stopped watching it`)
                return yield* reload(id)
              }
              if (decision.plan.updateBranch) {
                const updated = yield* Effect.result(gh.updateBranch)
                yield* updated._tag === 'Success'
                  ? store.record(id, 'updated-branch', `merged the base into ${row.config.repo}#${row.config.number} (gh pr update-branch)`)
                  : store.record(id, 'error', `${updated.failure.message}; update the branch by hand or resolve its conflicts`)
              }
              if (decision.plan.wake !== null) yield* wake(row, decision.plan.wake)
              return yield* reload(id)
            }),
          )
          .pipe(Effect.withSpan('pr-steward check', { attributes: { steward: id } }))

      const watch = (config: StewardConfig) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const id = stewardId(config)
          yield* store.upsert({ id, config })
          const base = triggerBase(config)
          const every = config.every ?? options.every ?? '2m'
          const gh = config.gh ?? options.gh
          const github = { repo: config.repo, number: config.number, every, events: [...prEvents] }
          const specs = [
            {
              id: base,
              name: `pr-steward ${id}`,
              source: {
                type: 'github.pr',
                // `gh` is the executable the trigger shell out to: it is set only when a steward or the plugin names one.
                config: gh === undefined ? github : { ...github, gh },
              },
              action: { _tag: 'Invoke' as const, operation: prStewardCheck.id, input: { id, threadId: config.threadId } },
            },
            ...(config.webhookSecret === undefined
              ? []
              : [
                  {
                    id: `${base}-webhook`,
                    name: `pr-steward ${id} webhook`,
                    source: { type: 'webhook', config: { preset: 'github', secret: config.webhookSecret, events: webhookEvents } },
                    action: { _tag: 'Invoke' as const, operation: prStewardCheck.id, input: { id, threadId: config.threadId } },
                  },
                ]),
          ]
          const created = yield* Effect.forEach(specs, spec =>
            kernel.invoke(triggersCreate, spec).pipe(
              Effect.andThen(kernel.invoke(triggersEnable, { id: spec.id })),
              Effect.as(Option.some(spec.id)),
              Effect.catch(error =>
                Effect.as(
                  store.record(id, 'error', `no trigger ${spec.id} (${describeError(error)}): enable the triggers plugin, or call prSteward.check yourself`),
                  Option.none<string>(),
                ),
              ),
            ),
          )
          const triggerIds = created.flatMap(entry => Option.toArray(entry))
          yield* store.setTriggers(id, triggerIds)
          yield* store.record(id, 'watched', `watching ${id} for ${config.threadId}${triggerIds.length === 0 ? '' : ` (triggers ${triggerIds.join(', ')})`}`)
          return yield* check(id)
        }).pipe(Effect.withSpan('pr-steward watch', { attributes: { repo: config.repo, number: config.number } }))

      const stop = (id: string) =>
        Effect.gen(function* () {
          const row = yield* load(id)
          if (row.phase === 'watching') {
            yield* store.setPhase(id, 'stopped')
            yield* switchTriggers(row, false)
            yield* store.record(id, 'stopped', 'stopped by request; prSteward.watch resumes it')
          }
          return yield* reload(id)
        })

      const merge = (input: typeof prStewardMerge.input.Type) =>
        Effect.gen(function* () {
          const invocation = yield* CurrentInvocation
          const row = yield* load(input.id)
          const refuse = (message: string, hint?: string) =>
            Effect.andThen(
              store.record(input.id, 'merge-refused', message),
              Effect.fail(new MergeRefused({ id: input.id, message, ...(hint === undefined ? {} : { hint }) })),
            )
          if (!Participants.actsAsPerson(invocation.participant))
            return yield* refuse(
              `${invocation.participant.kind} ${invocation.participant.id} may not merge ${input.id}: only a person merges a stewarded pull request`,
            )
          const gh = ghOf(row.config)
          const view = yield* gh.view
          if (view.state !== 'OPEN') return yield* refuse(`${input.id} is ${view.state}, not open`)
          if (view.isDraft)
            return yield* refuse(
              `Pull request #${String(row.config.number)} is still a draft, so it was not merged.`,
              `Wait until its author marks it ready for review, then merge it again.`,
            )
          const method = input.method ?? 'merge'
          yield* gh.merge(method)
          yield* store.record(input.id, 'merged', `${invocation.participant.id} merged ${input.id} (${method})`)
          return yield* check(input.id)
        }).pipe(Effect.withSpan('pr-steward merge', { attributes: { steward: input.id } }))

      return [
        contribute(prStewardWatch).impl({
          name: 'steward',
          run: input =>
            Effect.gen(function* () {
              const { also, ...config } = input
              // The rest of a watch input is exactly a StewardConfig: `also` is the only key the call adds.
              const primary = yield* watch(config)
              if (also === undefined || also.length === 0) return primary
              // One action for a project that spans repositories: each more PR becomes its own steward on the same thread.
              const summaries = yield* Effect.forEach(
                also,
                (target: PrTarget) =>
                  Effect.map(watch({ ...config, repo: target.repo, number: target.number }), (status: StewardStatus) => ({
                    id: status.id,
                    repo: status.config.repo,
                    number: status.config.number,
                    phase: status.phase,
                    summary: status.summary,
                  })),
                { concurrency: 1 },
              )

              return { ...primary, also: summaries }
            }),
        }),
        contribute(prStewardCheck).impl({
          name: 'steward',
          run: ({ id, threadId }) =>
            Effect.gen(function* () {
              const { config } = yield* load(id)
              if (threadId !== undefined && threadId !== config.threadId)
                return yield* new StewardNotFound({ id, message: `no PR steward ${id} wakes thread ${threadId}; read it with prSteward.status` })

              return yield* check(id)
            }),
        }),
        contribute(prStewardStatus).impl({ name: 'steward', run: input => reload(input.id) }),
        contribute(prStewardList).impl({ name: 'steward', run: () => Effect.flatMap(store.list, rows => Effect.forEach(rows, statusOf)) }),
        contribute(prStewardStop).impl({ name: 'steward', run: input => stop(input.id) }),
        contribute(prStewardMerge).impl({ name: 'steward', run: merge }),
        // The pull request detail section: a kernel without the UI host skips the declaration and still loads.
        contributeUi({ plugin: 'pr-steward', entries: [pullRequestSection] }),
        // Exposure marks apply only when the mcp plugin (tools.exposed) is loaded.
        ...[exposeTools({ name: 'pr-steward', entries: prStewardExposures })].map(whenLoaded),
      ]
    }),
  })
