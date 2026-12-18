import { agentStopCheck } from '@notrecode/agent-loop/seams'
import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { contribute, contributeEach, Verdict } from '@notrecode/kernel/contribution'
import { minIdPrefix, resolveIdPrefix } from '@notrecode/kernel/id-prefix'
import { CurrentInvocation, type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { migrate } from '@notrecode/storage'
import { messagesList } from '@notrecode/threads/contracts'
import { Clock, Effect, FileSystem, Option, Path, Ref, Schema } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import { SqlClient } from 'effect/sql'
import {
  type AfterTurn,
  type CheckDefinition,
  type CheckRun,
  CheckIsolationUnavailable,
  ChecksBusy,
  CheckRunIdInvalid,
  CheckRunNotFound,
  checksDone,
  checksGet,
  checksList,
  checksRun,
  checksRuns,
  checksSelect,
  CheckWorkspaceUnavailable,
  type DoneVerdict,
  NoChecksDeclared,
  operations,
  ProjectChecksOptions,
} from './contracts.ts'
import { ChecksModel } from './model.ts'
import { selectChecks } from './paths.ts'
import { defaultTimeoutMs, runCheck } from './runner.ts'
import { select } from './test-select.ts'
import { makeRunStore, migrations } from './store.ts'
import { checksCard, checksResultsCard } from './ui-metadata.ts'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

const resultLine =
  '  {status|map:passed=✓,failed=✗,timed-out=⏱,error=!} {label}[[ (exit {exitCode|unless:0})]] {durationMs}ms[[ · tests {tests.tests.passed}/{tests.tests.total} passed]]'

const exposures = exposeTools({
  name: 'project-checks',
  entries: [
    {
      _tag: 'Tool',
      operation: checksList.id,
      cli: { flags: { threadId: 'thread' } },
      render: {
        _tag: 'Text',
        lines: [
          'after turn: {afterTurn}',
          {
            each: 'checks',
            lines: [
              '{id}\t{command} {args|join: |firstLine|head:60}\t{required|map:true=required,false=optional}[[\tlast {last.status} {last.startedAt|time}]]',
            ],
            empty: 'no checks declared; add them with notre config set project-checks.checks \'[{"id":"test","command":"pnpm","args":["test"]}]\'',
          },
        ],
      },
    },
    {
      _tag: 'Tool',
      operation: checksRun.id,
      cli: { flags: { threadId: 'thread' } },
      render: { _tag: 'Text', lines: ['{status} · {summary} · receipt {id|head:8}', { each: 'results', lines: [resultLine] }] },
    },
    {
      _tag: 'Tool',
      operation: checksRuns.id,
      cli: { flags: { threadId: 'thread' } },
      render: {
        _tag: 'Text',
        lines: [{ each: '', lines: ['{id|head:8}\t{startedAt|time}\t{status}\t{trigger}\t{summary}'], empty: 'no receipts yet; run `notre checks run`.' }],
      },
    },
    {
      _tag: 'Tool',
      operation: checksGet.id,
      cli: { positional: ['runId'], flags: { threadId: 'thread' } },
      render: {
        _tag: 'Text',
        lines: [
          '{status} · {summary} · {trigger} by {by} · {startedAt|time}[[ · revision {revision|head:12}]]',
          {
            each: 'results',
            lines: [
              resultLine,
              {
                each: 'tests.byFile',
                lines: ['    {status|map:passed=✓,failed=✗,skipped=↓} {file} ({tests} tests[[ · {failed|unless:0} failed]])[[ {durationMs}ms]]'],
              },
              {
                each: 'tests.failures',
                lines: [
                  '    ✗ {file} > {name}: {message|firstLine|head:120}[[ ({location})]]',
                  { each: 'diff', lines: ['      {kind|map:expected=-,actual=+,context=·} {text}'] },
                  { each: 'excerpt', lines: ['      {failing|map:true=❯,false=·} {line}| {text}'] },
                ],
              },
            ],
          },
        ],
      },
    },
    {
      _tag: 'Tool',
      operation: checksDone.id,
      cli: { flags: { threadId: 'thread' } },
      render: { _tag: 'Text', lines: ['{done|map:true=done,false=not done} ({freshness}): {reason}'] },
    },
    {
      _tag: 'Tool',
      operation: checksSelect.id,
      cli: { flags: { threadId: 'thread' } },
      render: {
        _tag: 'Text',
        lines: [
          '{selection._tag|map:Selected=run these unit test files,Full=run the whole unit project} (base {base}, {root})',
          { when: '{selection.reason}', lines: ['reason: {selection.reason} {selection.paths|join:, }'] },
          { each: 'selection.files', lines: ['{.}'] },
        ],
      },
    },
  ],
})

const Revision = Schema.Struct({ commitId: Schema.String })
const decodeRevision = Schema.decodeUnknownOption(Revision)
const Root = Schema.Struct({ root: Schema.String })
const decodeRoot = Schema.decodeUnknownEffect(Root)
const ReceiptRef = Schema.Struct({ id: Schema.String })
const decodeReceiptRef = Schema.decodeUnknownOption(ReceiptRef)
const ThreadField = Schema.Struct({ threadId: Schema.optionalKey(Schema.String), thread: Schema.optionalKey(Schema.String) })
const decodeThreadField = Schema.decodeUnknownOption(ThreadField)

/**
 * Who the integration queue is when its gate calls `checks.run` itself: the participant and correlation prefix its
 * service invocation carries. A receipt is labelled `integration-queue` for exactly that in-process caller — the id, the
 * participant kind and a correlation id the queue minted, all read from `CurrentInvocation`, never from input, so a
 * person, another service or a JSON payload cannot choose the label.
 */
const integrationQueueId = 'service:integrations'
const integrationCorrelationPrefix = 'integration:'

/**
 * Declared project checks with receipts over SQLite. Setup needs the entry point's `SqlClient`, `Path` and
 * `ChildProcessSpawner`; it uses `workspace.root` (tools-core) for where checks run and `workspaces.revision`
 * (workspace) when loaded, to say whether a receipt is still current.
 */
export const projectChecksPlugin = (options: ProjectChecksOptions = {}) =>
  definePlugin({
    id: 'project-checks',
    version: '0.1.0',
    operations,
    setup: Effect.gen(function* () {
      const settings = yield* Schema.decodeUnknownEffect(ProjectChecksOptions)(options)
      const sql = yield* SqlClient.SqlClient
      const path = yield* Path.Path
      const fs = yield* FileSystem.FileSystem
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      yield* migrate({ plugin: 'project-checks', migrations })
      const store = makeRunStore(sql, settings.historyLimit ?? 200)
      const declared: ReadonlyArray<CheckDefinition> = settings.checks ?? []
      const afterTurn: AfterTurn = settings.afterTurn ?? 'off'
      const outputTail = settings.outputTail ?? 4_000
      const maxConcurrentRuns = settings.maxConcurrentRuns ?? 2
      const runningNow = yield* Ref.make(0)
      /** Holds one of `maxConcurrentRuns` slots for the run, or refuses at once: more parallel checks overload the host. */
      const slotted = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        Effect.acquireUseRelease(
          Ref.modify(runningNow, running => (running >= maxConcurrentRuns ? [running, running] : [-1, running + 1])).pipe(
            Effect.flatMap(running =>
              running < 0
                ? Effect.void
                : Effect.fail(
                    new ChecksBusy({
                      running,
                      max: maxConcurrentRuns,
                      message: `${running} check runs are already running here (maxConcurrentRuns ${maxConcurrentRuns})`,
                      hint: 'Run the checks on the fleet with `node --run test:remote -- unit --changed --typecheck`, or wait for a running check to finish.',
                    }),
                  ),
            ),
          ),
          () => effect,
          () => Ref.update(runningNow, running => running - 1),
        )

      const threadOf = (input: { readonly threadId?: string | undefined }) =>
        Effect.map(CurrentInvocation, invocation => input.threadId ?? invocation.scope.thread ?? null)

      /** Calls another plugin's operation as the caller, inside `threadId`'s scope (`workspace.root` resolves by it). */
      const inThread = (threadId: string | null) =>
        Effect.map(CurrentInvocation, invocation => (threadId === null ? invocation : { ...invocation, scope: { ...invocation.scope, thread: threadId } }))

      const rootOf = (threadId: string | null) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const as = yield* inThread(threadId)
          return yield* kernel.invokeEncoded('workspace.root', {}).pipe(
            withInvocation(as),
            Effect.flatMap(decodeRoot),
            Effect.map(output => output.root),
          )
        }).pipe(
          Effect.mapError(
            () =>
              new CheckWorkspaceUnavailable({
                message: `no workspace to run checks in${threadId === null ? '' : ` for thread ${threadId}`}`,
                hint: 'Enable the file and shell tools (tools-core) or a workspace plugin, which say where a thread works.',
              }),
          ),
        )

      /**
       * The one answer `checks.select` gives: any folder inside the checkout (the thread's workspace root by default),
       * resolved to the checkout and read against `base`. Read-only — it spawns `jj`, `git` and `vitest list` only.
       */
      const selectIn = (input: typeof checksSelect.input.Type) =>
        Effect.gen(function* () {
          const directory = input.directory ?? (yield* rootOf(yield* threadOf(input)))
          return yield* select({ base: input.base, directory }).pipe(
            Effect.provideService(FileSystem.FileSystem, fs),
            Effect.provideService(Path.Path, path),
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
          )
        }).pipe(Effect.withSpan('checks select'))

      const revisionOf = (threadId: string | null) =>
        Effect.gen(function* () {
          if (threadId === null) return null
          const kernel = yield* Kernel
          const output = yield* kernel.invokeEncoded('workspaces.revision', { thread: threadId })

          return Option.getOrNull(Option.map(decodeRevision(output), revision => revision.commitId))
        }).pipe(Effect.orElseSucceed(() => null))

      const noChecks = () =>
        new NoChecksDeclared({
          message: 'this project declares no checks',
          hint: 'Declare them, e.g. `notre config set project-checks.checks \'[{"id":"test","command":"pnpm","args":["test"]}]\'` (a trusted project declares its own with `notre config set project-checks.checks … --scope project`).',
        })

      /**
       * The trigger a receipt records: `integration-queue` when the trusted queue service is the caller, `requested`
       * (what the path that called `run` is) otherwise. A queue landing, a refusal and a bisection all reach here the
       * same way, so every gate attempt is labelled, and a cache-only pass never gets a receipt to label.
       */
      const triggerOf = (invocation: Invocation, requested: CheckRun['trigger']): CheckRun['trigger'] =>
        invocation.participant.kind === 'service' &&
        invocation.participant.id === integrationQueueId &&
        invocation.correlationId.startsWith(integrationCorrelationPrefix)
          ? 'integration-queue'
          : requested

      const run = (
        input: {
          readonly threadId?: string | undefined
          readonly checks?: ReadonlyArray<string> | undefined
          readonly changedPaths?: ReadonlyArray<string> | undefined
          readonly isolatedTimeoutChecks?: ReadonlyArray<string> | undefined
        },
        trigger: CheckRun['trigger'],
      ) =>
        Effect.gen(function* () {
          if (declared.length === 0) return yield* noChecks()
          const unknown = (input.checks ?? []).filter(id => !declared.some(check => check.id === id))
          if (unknown.length > 0)
            return yield* new NoChecksDeclared({
              message: `no declared check named ${unknown.join(', ')}`,
              hint: `Declared: ${declared.map(check => check.id).join(', ')}. List them with \`notre checks list\`.`,
            })
          const named = input.checks === undefined ? declared : declared.filter(check => input.checks?.includes(check.id))
          // A changed-path set narrows the run; the checks it leaves out are recorded as skipped, never dropped silently.
          const selection = selectChecks({ changedPaths: input.changedPaths, declared: named })
          const selected = selection.selected
          // An isolated rerun is the project's argv, chosen by id: a caller never passes argv, and a check the config
          // cannot rerun that way is refused before anything runs.
          const isolated = new Set(input.isolatedTimeoutChecks ?? [])
          const rerunnable = selected.filter(check => check.timeoutRerunArgs !== undefined).map(check => check.id)
          const unsupported = [...isolated].filter(id => !rerunnable.includes(id))
          if (unsupported.length > 0)
            return yield* new CheckIsolationUnavailable({
              message: `${unsupported.join(', ')} cannot be rerun in isolation here`,
              hint:
                rerunnable.length === 0
                  ? 'Give the check `timeoutRerunArgs`, the same command with one test file at a time (e.g. `notre config set project-checks.checks …`), or run it without `isolatedTimeoutChecks`.'
                  : `Not declared, skipped by these changedPaths, or without \`timeoutRerunArgs\`. Checks that can rerun in isolation: ${rerunnable.join(', ')}.`,
            })
          const threadId = yield* threadOf(input)
          const root = yield* rootOf(threadId)
          const revision = yield* revisionOf(threadId)
          const invocation = yield* CurrentInvocation
          const recorded = triggerOf(invocation, trigger)
          const startedAt = yield* Clock.currentTimeMillis
          const results = yield* Effect.forEach(selected, check => {
            const cwd = path.resolve(root, check.cwd ?? '.')
            const inside = path.relative(root, cwd)
            if (inside.startsWith('..') || path.isAbsolute(inside)) return Effect.succeed(ChecksModel.refusedCwd({ check, startedAt }))
            if (!isolated.has(check.id) || check.timeoutRerunArgs === undefined)
              return runCheck({ check, cwd, outputTail }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner))
            return runCheck({ check: { ...check, args: check.timeoutRerunArgs }, cwd, outputTail, isolation: 'isolated' }).pipe(
              Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
            )
          })
          const receipt: CheckRun = {
            id: WallClock.randomId(),
            threadId,
            root,
            revision,
            trigger: recorded,
            by: invocation.participant.id,
            startedAt,
            durationMs: Math.max(0, (yield* Clock.currentTimeMillis) - startedAt),
            status: ChecksModel.passed(results) ? 'passed' : 'failed',
            skipped: selection.skipped.map(check => ({ checkId: check.id, reason: 'path' as const })),
            summary: ChecksModel.summary(results),
            results,
          }
          yield* store.save(receipt)
          yield* Effect.annotateCurrentSpan({ trigger: recorded })

          return receipt
        }).pipe(Effect.withSpan('checks run', { attributes: { checks: input.checks?.length ?? declared.length } }))

      const latest = (threadId: string | null) => Effect.map(store.list(threadId, 1), runs => Option.fromUndefinedOr(runs[0]))

      const done = (input: { readonly threadId?: string | undefined }) =>
        Effect.gen(function* () {
          const threadId = yield* threadOf(input)
          const newest = yield* latest(threadId)
          const current = Option.isSome(newest) ? yield* revisionOf(threadId) : null

          return ChecksModel.done({ declared, run: Option.getOrNull(newest), currentRevision: current, threadId })
        })

      const byCall = (threadId: string | null, callId: string) =>
        Effect.gen(function* () {
          if (threadId === null) return Option.none<string>()
          const kernel = yield* Kernel
          const page = yield* kernel.invoke(messagesList, { thread: threadId, order: 'desc', limit: 200 })

          for (const message of page.messages)
            for (const part of message.parts)
              if (part._tag === 'ToolResult' && part.callId === callId) return Option.map(decodeReceiptRef(part.output), ref => ref.id)
          return Option.none<string>()
        }).pipe(Effect.orElseSucceed(() => Option.none<string>()))

      /** The receipt a copied id names: the full id, or any unique prefix of at least `minIdPrefix` characters. */
      const runIdOf = (raw: string) =>
        Effect.gen(function* () {
          const resolution = yield* resolveIdPrefix({ raw, candidates: store.matching })
          if (resolution._tag === 'TooShort')
            return yield* new CheckRunIdInvalid({
              id: resolution.prefix,
              reason: 'too-short',
              matches: [],
              message: `check receipt id ${resolution.prefix} is too short to name one receipt`,
              hint: `Pass at least the first ${minIdPrefix} characters \`notre checks runs\` prints, or the full id.`,
            })
          if (resolution._tag === 'Ambiguous')
            return yield* new CheckRunIdInvalid({
              id: resolution.prefix,
              reason: 'ambiguous',
              matches: resolution.candidates,
              message: `check receipt id ${resolution.prefix} matches ${resolution.candidates.length} receipts`,
              hint: `Pass a longer prefix or the full id: ${resolution.candidates.join(', ')}.`,
            })
          if (resolution._tag === 'None')
            return yield* new CheckRunNotFound({
              message: `no check receipt ${resolution.prefix}`,
              hint: 'List receipts with `notre checks runs --thread <id>`; a pruned receipt is gone (historyLimit).',
            })

          return resolution.id
        })

      const get = (input: typeof checksGet.input.Type) =>
        Effect.gen(function* () {
          const threadId = yield* threadOf(input)
          const byRunId = input.runId === undefined ? undefined : yield* runIdOf(input.runId)
          const id = byRunId ?? (input.callId === undefined ? undefined : Option.getOrUndefined(yield* byCall(threadId, input.callId)))
          const found = id === undefined ? Option.none<CheckRun>() : yield* store.get(id)
          if (Option.isSome(found)) return found.value
          return yield* new CheckRunNotFound({
            message: input.runId === undefined ? 'no check receipt for that call' : `no check receipt ${input.runId}`,
            hint: 'List receipts with `notre checks runs --thread <id>`; a pruned receipt is gone (historyLimit).',
          })
        })

      const list = (input: typeof checksList.input.Type) =>
        Effect.gen(function* () {
          const threadId = yield* threadOf(input)
          const newest = Option.getOrNull(yield* latest(threadId))

          return {
            afterTurn,
            checks: declared.map(check => {
              const last = newest?.results.find(result => result.checkId === check.id)
              return {
                id: check.id,
                label: check.label ?? check.id,
                command: check.command,
                args: [...(check.args ?? [])],
                cwd: check.cwd ?? '.',
                timeoutMs: check.timeoutMs ?? defaultTimeoutMs,
                required: check.required ?? true,
                paths: [...(check.paths ?? [])],
                last:
                  newest === null || last === undefined
                    ? null
                    : { runId: newest.id, status: last.status, startedAt: last.startedAt, durationMs: last.durationMs },
              }
            }),
          }
        })

      /** Before an agent's turn stops: run the checks, and in `verify` keep the turn going once when a required one failed. */
      const afterTurnCheck =
        afterTurn === 'off' || declared.length === 0
          ? []
          : [
              contribute(agentStopCheck).finalize({
                name: 'project-checks-after-turn',
                map: (output, input) =>
                  Effect.gen(function* () {
                    if (output.continue) return output
                    const receipt = yield* run({ threadId: input.threadId }, 'after-turn')
                    if (afterTurn === 'verify' && receipt.status === 'failed' && !input.stopHookActive)
                      return { continue: true, reason: ChecksModel.verificationPrompt(receipt) }
                    // A project whose Auto is on lands this thread's workspace now: only on a passed run, and only for the
                    // commit the run covered (`workspaces.landReady` refuses a newer one, and everything not ready).
                    if (receipt.status === 'passed' && receipt.revision !== null)
                      yield* Effect.ignore(
                        Effect.flatMap(Kernel, kernel =>
                          kernel.invokeEncoded('workspaces.landReady', { thread: input.threadId, checkedCommit: receipt.revision }),
                        ),
                      )

                    return output
                  }).pipe(
                    Effect.catchCause(cause =>
                      Effect.as(Effect.logWarning('project checks could not run after the turn; run `notre checks run` to see why', cause), output),
                    ),
                  ),
              }),
            ]

      const required = new Set(settings.requireFor ?? [])
      const requireGuard =
        required.size === 0
          ? []
          : [
              contributeEach({
                select: operation => required.has(operation.id),
                build: operation => ({
                  phase: 'admit',
                  name: `require-checks:${operation.id}`,
                  guard: input =>
                    Effect.gen(function* () {
                      const invocation = yield* CurrentInvocation
                      // A person decides for themselves; the gate holds agents and automations to the receipt.
                      if (invocation.participant.kind === 'human') return Verdict.allow
                      const field = Option.getOrUndefined(decodeThreadField(input))
                      const threadId = field?.threadId ?? field?.thread ?? invocation.scope.thread
                      if (threadId === undefined) return Verdict.allow
                      const verdict: DoneVerdict = yield* done({ threadId })

                      return verdict.done ? Verdict.allow : Verdict.deny(`${operation.id} needs passing project checks: ${verdict.reason}`)
                    }).pipe(
                      Effect.orElseSucceed(() =>
                        Verdict.deny(`${operation.id} needs passing project checks, and they could not be read; run \`notre checks done\``),
                      ),
                    ),
                }),
              }),
            ]

      // An island from this package's own `./ui/results-card` export: the page loads the card's code when it draws the
      // row, and the v1 module (`ui/results-card.js`) and its served folder are gone with it.
      const ui = [contributeUi({ plugin: 'project-checks', entries: [checksResultsCard, checksCard] })]

      return [
        contribute(checksRun).impl({ name: 'process', strength: 'default', run: input => slotted(run(input, 'manual')) }),
        contribute(checksList).impl({ name: 'config', strength: 'default', run: list }),
        contribute(checksRuns).impl({
          name: 'sqlite',
          strength: 'default',
          run: input => Effect.flatMap(threadOf(input), threadId => store.list(threadId, input.limit ?? 20)),
        }),
        contribute(checksGet).impl({ name: 'sqlite', strength: 'default', run: get }),
        contribute(checksDone).impl({ name: 'sqlite', strength: 'default', run: done }),
        contribute(checksSelect).impl({ name: 'vitest-record', strength: 'default', run: selectIn }),
        ...afterTurnCheck.map(whenLoaded),
        ...requireGuard,
        whenLoaded(exposures),
        ...ui,
      ]
    }),
  })
