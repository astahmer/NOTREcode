import * as SqliteClient from '@effect/sql-sqlite-node/SqliteClient'
import { agentInterrupt, agentRun } from '@notrecode/agent-loop/contracts'
import { accountsList, type AccountView, type Quota } from '@notrecode/ai-accounts/contracts'
import { evalsPlugin } from '@notrecode/evals'
import type { EvalsOptions } from '@notrecode/evals/builtin'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { definePlugin } from '@notrecode/kernel/plugin'
import { modelsList } from '@notrecode/models/contracts'
import { runsGet } from '@notrecode/runs/contracts'
import { SecretNotFound, Secrets } from '@notrecode/runtime-contracts/secrets'
import { usageReport } from '@notrecode/runtime-contracts/usage'
import { type Message, messagesList, type Thread, threadsArchive, threadsCreateTemporary, threadsDelete } from '@notrecode/threads/contracts'
import { Deferred, Effect, FileSystem, Layer, Path, Redacted } from 'effect'

/** One `agent.run` the installation was asked for, and the folder its thread works in. */
export interface TurnAsked {
  readonly input: typeof agentRun.input.Type
  readonly folder: string
}

const agent = { id: 'agent', kind: 'agent', installation: null } as const

/** A stored account with a made-up identity; its profile is a folder of the test. */
export const accountView = (
  id: string,
  over: Partial<AccountView['account']> & Pick<AccountView['account'], 'kind'>,
  quota: Quota | null = null,
): AccountView => ({
  account: {
    id,
    displayName: id,
    host: 'local',
    profileDir: null,
    secret: null,
    provider: null,
    enabled: true,
    priority: 0,
    labels: [],
    allowExtraUsage: false,
    createdAt: 0,
    ...over,
  },
  auth: null,
  quota,
  readDueAt: null,
})

/** A made-up reading of a plan whose session window is this full. */
export const quotaAt = (account: string, usedPercent: number): Quota => ({
  account,
  state: 'known',
  windows: [{ id: 'five_hour', label: 'Session', kind: 'session', usedPercent, resetsAt: Date.UTC(2100, 0, 1), windowMinutes: 300 }],
  extraUsage: null,
  exhausted: usedPercent >= 100,
  exhaustedUntil: usedPercent >= 100 ? Date.UTC(2100, 0, 1) : null,
  remainingPercent: 100 - usedPercent,
  reason: null,
  checkedAt: 0,
})

/**
 * An installation with accounts and an agent that is a function of the test: the evals plugin over real files and a real
 * database, and the thread, turn and usage operations an account turn goes through, recorded. No CLI and no model runs.
 */
export const accountInstallation = Effect.fnUntraced(function* (input: {
  readonly accounts: ReadonlyArray<AccountView>
  readonly evals: EvalsOptions
  /** The installation's secrets, by reference (`secret:ALIAS`); made-up values only. */
  readonly secrets?: Readonly<Record<string, string>>
  /** The providers `models.list` answers for, one callable model `<provider>/m` each: what a key in the environment makes available. */
  readonly providers?: ReadonlyArray<string>
  /** What the agent does in its folder, and the reply it ends with. Default: says it is done. */
  readonly act?: (turn: TurnAsked) => Effect.Effect<string>
}) {
  const threads = new Map<string, Thread & { readonly project: string }>()
  const replies = new Map<string, Message>()
  const asked: Array<TurnAsked> = []
  const purged: Array<string> = []
  const threadOf = (id: string) => {
    const thread = threads.get(id)
    return thread === undefined ? Effect.die(`no thread ${id}`) : Effect.succeed(thread)
  }
  const installation = definePlugin({
    id: 'test-installation',
    version: '0.0.0',
    operations: [accountsList, threadsCreateTemporary, threadsArchive, threadsDelete, messagesList, agentRun, agentInterrupt, runsGet, usageReport, modelsList],
    setup: Effect.succeed([
      contribute(accountsList).impl({ name: 'test', run: () => Effect.succeed(input.accounts) }),
      contribute(threadsCreateTemporary).impl({
        name: 'test',
        run: ({ title, project }) =>
          Effect.sync(() => {
            const thread = {
              id: `t${threads.size + 1}`,
              title,
              project: project ?? '',
              createdBy: agent,
              createdAt: 0,
              updatedAt: 0,
              archivedAt: null,
              forkedFrom: null,
              importedFrom: null,
            }
            threads.set(thread.id, thread)
            return thread
          }),
      }),
      contribute(threadsArchive).impl({ name: 'test', run: ({ thread }) => threadOf(thread) }),
      contribute(threadsDelete).impl({
        name: 'test',
        run: ({ threads: ids }) => Effect.sync(() => ({ purged: ids.slice(0, purged.push(...ids)), skipped: [] })),
      }),
      contribute(agentRun).impl({
        name: 'test',
        run: request =>
          Effect.gen(function* () {
            const turn: TurnAsked = { input: request, folder: (yield* threadOf(request.threadId)).project }
            asked.push(turn)
            const text = input.act === undefined ? 'Done.' : yield* input.act(turn)
            replies.set(request.threadId, {
              id: `m-${request.threadId}`,
              thread: request.threadId,
              seq: 1,
              parts: [{ _tag: 'Text', text }],
              author: agent,
              onBehalfOf: null,
              correlationId: 'test',
              at: 0,
            })

            return { runId: request.runId ?? '', started: true, state: 'completed' as const }
          }),
      }),
      contribute(agentInterrupt).impl({ name: 'test', run: ({ runId }) => Effect.succeed({ runId: runId ?? '', state: 'completed' as const }) }),
      contribute(runsGet).impl({
        name: 'test',
        run: ({ runId }) =>
          Effect.succeed({
            runId,
            kind: 'agent.turn',
            threadId: null,
            state: 'completed' as const,
            reason: null,
            pendingApproval: null,
            pendingWait: null,
            createdAt: 0,
            updatedAt: 0,
            input: null,
            output: null,
            pin: { identity: 'test', plugins: [] },
            activities: [],
            redrives: 0,
          }),
      }),
      contribute(messagesList).impl({
        name: 'test',
        run: ({ thread }) =>
          Effect.sync(() => {
            const reply = replies.get(thread)
            return { messages: reply === undefined ? [] : [reply], next: null }
          }),
      }),
      contribute(modelsList).impl({
        name: 'test',
        run: () => Effect.succeed((input.providers ?? []).map(provider => ({ id: `${provider}/m`, provider, available: true, price: null }))),
      }),
      contribute(usageReport).impl({ name: 'test', run: () => Effect.succeed({ groups: [] }) }),
    ]),
  })
  // Built into the test's scope: the results are written after the kernel is made.
  const database = yield* Layer.build(SqliteClient.layer({ filename: ':memory:' }))
  const kernel = yield* makeKernel([installation, evalsPlugin(input.evals)]).pipe(
    Effect.provideContext(database),
    Effect.provideService(Secrets, {
      resolve: ref => {
        const value = input.secrets?.[ref]
        return value === undefined
          ? Effect.fail(new SecretNotFound({ ref, variable: 'NONE', message: `${ref} is not set`, hint: 'Set it.' }))
          : Effect.succeed(Redacted.make(value))
      },
    }),
  )

  return { kernel, asked, purged }
})

/** A root for runs, and a signed-in profile beside it whose login is a marker the test can look for. */
export const loginMarker = 'made-up-login-7f3a'
export const profileAndRuns = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: 'evals-accounts-' }))
  const runs = path.join(root, 'runs')
  const profile = path.join(root, 'profile')
  yield* fs.makeDirectory(runs)
  yield* fs.makeDirectory(profile)
  for (const file of ['auth.json', '.credentials.json']) yield* fs.writeFileString(path.join(profile, file), loginMarker)
  /** Every file or link under the runs' root that is, or holds, the login. */
  const loginsUnderRuns = Effect.gen(function* () {
    const found: Array<string> = []
    for (const name of yield* fs.readDirectory(runs, { recursive: true })) {
      const file = path.join(runs, name)
      const real = yield* fs.realPath(file)
      if (real.startsWith(profile)) found.push(name)
      else if ((yield* fs.stat(file)).type === 'File' && (yield* fs.readFileString(file)).includes(loginMarker)) found.push(name)
    }

    return found
  }).pipe(Effect.orDie)

  return { fs, path, runs, profile, left: fs.readDirectory(runs), loginsUnderRuns }
})

/** Two turns that each wait for the other to start: both end only when they overlap. */
export const meeting = Effect.gen(function* () {
  const both = yield* Deferred.make<void>()
  let here = 0

  return Effect.suspend(() => {
    here += 1
    return here === 2 ? Deferred.succeed(both, undefined) : Deferred.await(both)
  })
})
