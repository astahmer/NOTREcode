import { DecisionCallers } from '@notrecode/runtime-contracts/decision-advice'
import { contributeUi, type ToolView } from '@notrecode/runtime-contracts/ui'
import { uiContributions } from '@notrecode/runtime-contracts/ui-contribution'
import { childrenBrief } from './children-brief.ts'
import { ChildState } from './child-state.ts'
import { entries as catalogRows } from './exposures.ts'
import { SubagentFacts } from './thread-facts.ts'
import { firstModelResponse, makeStagger, type StaggerOptions, UndoneWorkspace } from '@notrecode/fanout'
import { contribute } from '@notrecode/kernel/contribution'
import { InvalidInput } from '@notrecode/kernel/errors'
import { CurrentInvocation, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel, KernelHandle } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { repeatWhileCurrent } from '@notrecode/kernel/repeat-while-current'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { runsPool } from '@notrecode/runs/pool'
import { type Migration, migrate } from '@notrecode/storage'
import {
  type Message,
  messagesList,
  messagesSend,
  ModelChanges,
  threadsArchive,
  threadsCreate,
  threadsGet,
  threadsLink,
  threadsWatch,
  ThreadTitles,
} from '@notrecode/threads/contracts'
import { MessagePages } from '@notrecode/threads/message-pages'
import { type PlacementFacts, threadsPlacementFacts, threadsReadable } from '@notrecode/threads/facts'
import { shellThreadJobs } from '@notrecode/tools-core/contracts'
import { triggersCreate, triggersDisable, triggersGet, triggersUpdate } from '@notrecode/triggers/contracts'
import { Cache, Cause, Clock, Duration, Effect, Option, RcMap, Result, Schedule, Schema, Semaphore, Stream } from 'effect'
import { SqlClient, type Statement } from 'effect/sql'
import { BackgroundJobs } from './background-jobs.ts'
import { childSettled } from './child-settled.ts'
import { CliSubagentCheck } from './cli-subagent-check.ts'
import { keepFollowing } from './follow-loop.ts'
import { keyedLock } from './lock.ts'
import { SweepOwner } from './sweep-owner.ts'
import { type FollowedChild, settledSteps } from './settled.ts'
import { openFailures, openFailuresText, TurnRuns } from './open-failures.ts'
import { SpentSweep } from './spent-sweep.ts'
import { ownCleanup } from '@notrecode/runtime-contracts/force-stop'
import { QuotaWait } from '@notrecode/runtime-contracts/quota-wait'
import { SpentChildren } from './spent-children.ts'
import { type AccountLimit, limitResumeOf, resumeText, SettledTurn } from './limit-resume.ts'
import { HandbackAdvice, type HandbackAdviceMode } from './handback-advice.ts'
import {
  agentChildren,
  agentDelegate,
  type Child,
  delegationCallSubagents,
  type ChildActivity,
  type ChildStatus,
  delegationActivity,
  delegationChildCounts,
  delegationChildThreads,
  delegationLineage,
  delegationFill,
  DelegationFailure,
  DelegationRefused,
  delegationReport,
  delegationResolve,
  type DelegationResults,
  delegationRunning,
  delegationThreadSubagents,
  delegationSubagentsWatch,
  delegationThreadBackgroundJobs,
  delegationSettled,
  delegationTurnChildren,
  delegationPageTurnChildren,
  delegationUnresolved,
  operations,
  type TurnChild,
} from './contracts.ts'
import { ChildOutcome, cliTurnChildren, maxTurnChildDepth, oneLine } from './turn-children.ts'
import { resolveSetting } from '@notrecode/runtime-contracts/config-resolve'
import { CallSubagents } from './call-subagents.ts'
import { KeptPlacements, type KeptPlacementsShape } from './kept-placements.ts'
import { type Followed, SharedSubagents } from './shared-subagents.ts'
import { Redos } from './redos.ts'
import {
  callSubagentItems,
  resultsNoticeItem,
  rowSubagentsItem,
  subagentsBand,
  subagentsCard,
  subagentsCardBody,
  backgroundJobsCard,
  stopBackgroundCommand,
  turnSubagentsItem,
  threadSubagentsItem,
} from './ui-metadata.ts'
import { SubagentLabels } from './ui/subagent-labels.ts'
import { type RunDetail, runsChildren, runsGet, runsKinds, runsList, RunStates, type RunSummary, runsWatch } from '@notrecode/runs/contracts'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'
import { HostLifetime } from '@notrecode/runtime-contracts/services'

export interface DelegationOptions {
  /** How deep delegation may nest: a coordinator's children are depth 1, their children depth 2. Default 2. */
  readonly maxDepth?: number
  /** Children one thread may have working or queued at once. Default 8, so a full call of `maxTasksPerCall` fits. */
  readonly maxChildren?: number
  /** Children of one thread whose result it never collected. Default 32: a bound on the pile, not on concurrency. */
  readonly maxUncollected?: number
  /**
   * Refuse `agent.delegate` while this machine's 1-minute load average is at or above this number, so a lead dispatching
   * by hand obeys the same load gate as `delegation.fill`. Unset (default) is off; an unreadable load never refuses.
   */
  readonly loadBelow?: number
  /** Tasks one `agent.delegate` call may start. Default 8; spend is bounded by the budgets plugin, not by this count. */
  readonly maxTasksPerCall?: number
  /**
   * How the children of one `agent.delegate` call are spaced: the first starts at once and each next one as soon as the
   * previous one's first model response arrived, so the provider has cached the batch's prefix by then and every later
   * sibling reads it warm. Bounded by `maxWaitMs`, and on by default (it saves tokens and spends none). Only a batch of
   * two or more is spaced; a singleton never waits. The wait is interruptible: a cancelled `agent.delegate` stops it,
   * forgets the children it never started (they no longer count against `maxChildren`), and the children already started
   * keep their trigger and report.
   */
  readonly stagger?: StaggerOptions
  /**
   * Describe every child that settled to its coordinator as a `child-settled` entry on `agent.context.inject`, so the
   * coordinator's next model step reads that the child finished without polling `agent.children`. Default false: it adds
   * bytes to the prompt at the moment the coordinator wakes, and the cache measurement must pay for them first
   * (plugins/agent-loop/README.md). `delegation.report` already carries the same results, so this is a second copy.
   */
  readonly injectSettled?: boolean
  /**
   * When delegation starts a finished child again, once. `stopped` (default) asks no model: only a child whose turn ended
   * on a tool call, with no answer and nothing to wake it. `decide` reads the final answer: one that hands the task back,
   * by a fixed rule or the `decide.ask` seam, is resumed with the task restated, for one judge call per completed child
   * the rule does not name. `off` starts none again.
   */
  readonly handbackAdvice?: HandbackAdviceMode
  /**
   * After how many minutes a child with no live run and nothing due to wake it (its turn parked on an event nobody sends,
   * a report that never fired) is reported to its coordinator as stalled. Default 30; 0 turns it off.
   */
  readonly stalledMinutes?: number
  /**
   * A child whose turn stopped on a spend or a rate limit is started again once the limit resets, by a new message on its
   * own thread (owner, 2026-12-20). `afterMinutes` is the wait when neither the failure nor the account names a reset
   * (default 30) and `checkEveryMillis` how often the sweep looks (default 60 000). One resume per failed child, never
   * on a cancelled turn or an account a person turned off; `enabled: false` leaves every failed child to the report.
   */
  readonly limitResume?: {
    readonly enabled?: boolean
    readonly afterMinutes?: number
    readonly checkEveryMillis?: number
  }
  /**
   * What a child of an agent CLI goes on with once no account of its CLI has room, in order, as `<program>/<model>`
   * (`claude-code/claude-opus-5-6`): the first with proven room inside its plan takes the thread over. Default empty:
   * the child waits for the reset, and its coordinator is told the command that moves it.
   */
  readonly goesOnWith?: ReadonlyArray<string>
}

const migrations: ReadonlyArray<Migration> = [
  {
    id: '001-delegations',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.andThen(
        sql`CREATE TABLE delegations (
          child_thread TEXT PRIMARY KEY,
          parent_thread TEXT NOT NULL,
          run_id TEXT NOT NULL,
          agent TEXT,
          title TEXT NOT NULL,
          task TEXT NOT NULL,
          depth INTEGER NOT NULL,
          trigger_id TEXT,
          created_at INTEGER NOT NULL,
          reported_at INTEGER
        )`,
        sql`CREATE INDEX delegations_parent ON delegations (parent_thread, created_at)`,
      ),
    ),
  },
  {
    // When a child was resumed because it handed its task back: one resume per child, and the count survives a restart.
    id: '002-delegations-resumed',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql => sql`ALTER TABLE delegations ADD COLUMN resumed_at INTEGER`),
  },
  {
    // The coordinator turn that delegated: a turn lists its own subagents (`delegation.turnChildren`).
    id: '003-delegations-parent-run',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.andThen(sql`ALTER TABLE delegations ADD COLUMN parent_run TEXT`, sql`CREATE INDEX delegations_parent_run ON delegations (parent_run)`),
    ),
  },
  {
    // When the coordinator was told a child's turn ended with its work still running: told once, its result follows.
    id: '004-delegations-waiting',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql => sql`ALTER TABLE delegations ADD COLUMN waiting_at INTEGER`),
  },
  {
    // When the coordinator was told a child sat idle with nothing to wake it: told once, its later end still reports.
    id: '005-delegations-stalled',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql => sql`ALTER TABLE delegations ADD COLUMN stalled_at INTEGER`),
  },
  {
    // A reported child's later run that failed or was cancelled, told once; and where the follower of those runs resumes.
    id: '006-delegations-late-run',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.andThen(
        sql`ALTER TABLE delegations ADD COLUMN late_run TEXT`,
        sql`CREATE TABLE delegation_follow (id INTEGER PRIMARY KEY CHECK (id = 1), after INTEGER NOT NULL)`,
      ),
    ),
  },
  {
    // A failed or cancelled child closed without a retry, and why: until then every later report repeats it.
    id: '007-delegations-resolved',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.andThen(sql`ALTER TABLE delegations ADD COLUMN resolved_at INTEGER`, sql`ALTER TABLE delegations ADD COLUMN resolution TEXT`),
    ),
  },
  {
    // The failure a child was started again from after a limit reset, and when: one resume per failed child until its
    // own work succeeds, and the record survives the restart that would otherwise repeat it.
    id: '008-delegations-limit-resume',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.andThen(sql`ALTER TABLE delegations ADD COLUMN limit_resumed_run TEXT`, sql`ALTER TABLE delegations ADD COLUMN limit_resumed_at INTEGER`),
    ),
  },
  {
    // When the step that wakes the coordinator for a child's report was over, whatever came of it: until then
    // `delegation.settled` keeps following, since the wake turn is still to come.
    id: '009-delegations-woken',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql => sql`ALTER TABLE delegations ADD COLUMN woken_at INTEGER`),
  },
  {
    // Kept as 007 after upstream's 007/008: applied migrations are recorded by id, and serves already ran this one.
    // A delegation found by its run (`delegation.lineage`, a child's step, a resume): presence asks the lineage of each
    // run a follower sees (M38), which scanned every delegation without it (M43). Additive: no row changes.
    id: '007-delegations-run-m43',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql => sql`CREATE INDEX IF NOT EXISTS delegations_run ON delegations (run_id)`),
  },
  {
    // The place in the run events of the last late failure told for a child. Every server follows the same events, so the
    // one whose write moves this forward tells it, and a server that comes later tells nothing again.
    id: '010-delegations-late-after',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql => sql`ALTER TABLE delegations ADD COLUMN late_after INTEGER`),
  },
  {
    // The short fields of every delegation, without its task text: that text sits in the middle of the row, so a read of
    // any later field walks through all of it (5.5 s for 140 reads by parent in 33 minutes, live, 2026-12-24).
    // migration-guard-allow: a small table (about 650 rows when written), and the dropped index is a prefix of the new one
    id: '011-delegations-facts',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.andThen(
        sql`CREATE INDEX delegations_facts ON delegations (parent_thread, created_at, child_thread, run_id, agent, title, depth, trigger_id,
          reported_at, woken_at, resumed_at, parent_run, waiting_at, stalled_at, late_run, resolved_at, limit_resumed_run)`,
        sql`DROP INDEX delegations_parent`,
      ),
    ),
  },
  {
    // The spent limit a CLI child was last moved or reported for, and the turn it was moved to: one move per stop. The
    // index takes both along, or the read of unresolved children, every minute, walks through each task text again.
    // migration-guard-allow: a small table (about 650 rows on 2026-12-24), and the dropped index is a prefix of the new one
    id: '012-delegations-spent',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.gen(function* () {
        yield* sql`ALTER TABLE delegations ADD COLUMN spent_stop TEXT`
        yield* sql`ALTER TABLE delegations ADD COLUMN spent_moved_run TEXT`
        yield* sql`DROP INDEX delegations_facts`
        yield* sql`CREATE INDEX delegations_facts ON delegations (parent_thread, created_at, child_thread, run_id, agent, title, depth, trigger_id,
          reported_at, woken_at, resumed_at, parent_run, waiting_at, stalled_at, late_run, resolved_at, limit_resumed_run, spent_stop,
          spent_moved_run)`
      }),
    ),
  },
]

/** A delegation without its task text: every field `delegations_facts` holds, so a read of these alone never opens a row. */
const Facts = Schema.Struct({
  child_thread: Schema.String,
  parent_thread: Schema.String,
  run_id: Schema.String,
  agent: Schema.NullOr(Schema.String),
  title: Schema.String,
  depth: Schema.Number,
  trigger_id: Schema.NullOr(Schema.String),
  created_at: Schema.Number,
  reported_at: Schema.NullOr(Schema.Number),
  woken_at: Schema.NullOr(Schema.Number),
  resumed_at: Schema.NullOr(Schema.Number),
  parent_run: Schema.NullOr(Schema.String),
  waiting_at: Schema.NullOr(Schema.Number),
  stalled_at: Schema.NullOr(Schema.Number),
  late_run: Schema.NullOr(Schema.String),
})
type Facts = typeof Facts.Type
const factColumns = Object.keys(Facts.fields).join(', ')

/** The questions a thread waits on: only how many matters. */
const decodeOpen = Schema.decodeUnknownOption(Schema.Array(Schema.Unknown))

const Row = Schema.Struct({ ...Facts.fields, task: Schema.String })
type Row = typeof Row.Type

const followedChild = (row: Facts): FollowedChild => ({
  threadId: row.child_thread,
  runId: row.run_id,
  reportedAt: row.reported_at,
  wakeOver: row.woken_at !== null,
  lateRun: row.late_run,
})

/** How many workspaces of one isolated batch are checked out at once. */
const workspaceCreatesAtOnce = 4

/** What one agent.delegate call made so far, so a call that fails part-way can undo all of it. */
interface DelegateBatch {
  readonly threads: Array<string>
  readonly workspaces: Array<string>
  readonly started: Array<Child>
  trigger: { readonly id: string; readonly parentId: string; readonly each: boolean } | undefined
}
const decodeRows = Schema.decodeUnknownEffect(Schema.Array(Row))
const decodeFacts = Schema.decodeUnknownEffect(Schema.Array(Facts))
const decodeTasks = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ child_thread: Schema.String, task: Schema.String })))

/** What `agent.delegate` reads of `host.metrics`: the 1-minute load, when the probe answered. */
const HostLoad = Schema.Struct({ load: Schema.NullOr(Schema.Struct({ one: Schema.Number })) })
const decodeHostLoad = Schema.decodeUnknownOption(HostLoad)
const hostLoadOf = (answer: Schema.Json) => Option.flatMap(decodeHostLoad(answer), decoded => Option.fromUndefinedOr(decoded.load?.one))

const TurnInput = Schema.Struct({ agent: Schema.String, profile: Schema.optionalKey(Schema.String), model: Schema.optionalKey(Schema.String) })
const decodeTurnInput = Schema.decodeUnknownOption(TurnInput)
const AgentRunOutput = Schema.Struct({ runId: Schema.String, started: Schema.Boolean })
const decodeAgentRun = Schema.decodeUnknownEffect(AgentRunOutput)
/** What `agent.delegate` reads of `agents.list`: the CLI that runs each agent, and the model it names. */
const ListedAgent = Schema.Struct({
  id: Schema.String,
  harness: Schema.optionalKey(Schema.NullOr(Schema.String)),
  model: Schema.optionalKey(Schema.NullOr(Schema.String)),
})
const decodeAgents = Schema.decodeUnknownEffect(Schema.Array(ListedAgent))
/** An external CLI turn's account: its result's, else its input's (a picked account, else the session's). */
const decodeTurnAccount = Schema.decodeUnknownOption(
  Schema.Struct({ account: Schema.optionalKey(Schema.NullOr(Schema.String)), sessionAccount: Schema.optionalKey(Schema.NullOr(Schema.String)) }),
)
/** `accounts.list`, read only for each account's display name, so this plugin holds no contract of ai-accounts. */
const decodeAccountNames = Schema.decodeUnknownOption(
  Schema.Array(Schema.Struct({ account: Schema.Struct({ id: Schema.String, displayName: Schema.String }) })),
)
/** `accounts.list` again, for the two things a resume needs: an account a person turned off, and a spent one's reset. */
const decodeAccountLimits = Schema.decodeUnknownOption(
  Schema.Array(
    Schema.Struct({
      account: Schema.Struct({ id: Schema.String, enabled: Schema.optionalKey(Schema.Boolean) }),
      quota: Schema.optionalKey(Schema.NullOr(Schema.Struct({ exhaustedUntil: Schema.optionalKey(Schema.NullOr(Schema.Number)) }))),
    }),
  ),
)
/** Who a failed turn ran as, from its run input: the agent, and its account (a CLI turn's own, a pinned route, else an execution binding). */
const decodeRunAccount = Schema.decodeUnknownOption(
  Schema.Struct({
    agent: Schema.optionalKey(Schema.NullOr(Schema.String)),
    account: Schema.optionalKey(Schema.NullOr(Schema.String)),
    route: Schema.optionalKey(Schema.NullOr(Schema.Struct({ account: Schema.optionalKey(Schema.NullOr(Schema.String)) }))),
    execution: Schema.optionalKey(Schema.NullOr(Schema.Struct({ account: Schema.optionalKey(Schema.NullOr(Schema.String)) }))),
  }),
)
/** The rows the limit sweep reads: whose child it is and the failure it was started again from. */
const LimitRow = Schema.Struct({
  child_thread: Schema.String,
  parent_thread: Schema.String,
  agent: Schema.NullOr(Schema.String),
  limit_resumed_run: Schema.NullOr(Schema.String),
  title: Schema.String,
  trigger_id: Schema.NullOr(Schema.String),
  run_id: Schema.String,
  reported_at: Schema.NullOr(Schema.Number),
  spent_stop: Schema.NullOr(Schema.String),
  spent_moved_run: Schema.NullOr(Schema.String),
})
const decodeLimitRows = Schema.decodeUnknownEffect(Schema.Array(LimitRow))

const failure = (what: string) => (error: { readonly _tag: string; readonly message?: string }) =>
  new DelegationFailure({
    message: `${what} failed: ${error._tag}${error.message === undefined ? '' : `: ${error.message}`}`,
    hint: 'Check the plugin that provides it (threads, runs, agent-loop, triggers), then delegate again.',
  })

/** The states a turn has ended in: its result waits for whoever asked for it. */
const endedStates: ReadonlySet<string> = new Set(['completed', 'failed', 'cancelled'])

/**
 * A count `agent.delegate` could not read refuses the call, and says so. Read as "nothing works" it would start a batch
 * beside a full one; read as "everything works" it would refuse work the thread can do. Either way nothing was started.
 */
const countUnreadable = (what: string) => (error: { readonly _tag: string; readonly message?: string }) =>
  new DelegationRefused({
    message: `agent.delegate started none of them: ${what} could not be read (${error._tag}${error.message === undefined ? '' : `: ${error.message}`})`,
    hint: 'Retry agent.delegate; until the runs journal answers, neither limit can be counted. agent.children lists the subagents this thread has.',
  })

const InnerFailure = Schema.Struct({ _tag: Schema.String, message: Schema.optionalKey(Schema.String), hint: Schema.optionalKey(Schema.String) })
const decodeInner = Schema.decodeUnknownOption(InnerFailure)

const isInvalidInput = Schema.is(InvalidInput)

/** Names the field, never the kernel's message: that one quotes the value, which can be a key or private text. */
const refusedInput = (error: InvalidInput) =>
  `InvalidInput: ${error.path === undefined ? 'the input as a whole' : `the field \`${error.path.join('.')}\``} is not what ${error.operationId} accepts`

/**
 * A by-id call fails with `OperationFailed` wrapping the operation's own error: name that one, with its message and
 * hint, so the coordinator (and the person reading its thread) sees why the child did not start.
 */
const describeFailure = (what: string, error: { readonly _tag: string; readonly error?: unknown; readonly hint?: unknown }, fallbackHint: string) => {
  const inner = decodeInner(error.error)
  const detail =
    inner._tag === 'Some'
      ? `${inner.value._tag}${inner.value.message === undefined ? '' : `: ${inner.value.message}`}`
      : isInvalidInput(error)
        ? refusedInput(error)
        : error._tag
  const hint = inner._tag === 'Some' && inner.value.hint !== undefined ? inner.value.hint : typeof error.hint === 'string' ? error.hint : fallbackHint
  return new DelegationFailure({ message: `${what} failed: ${detail}`, hint })
}

/** The model a run names in its input (an agent turn's `model`). */
const decodeRunModel = Schema.decodeUnknownOption(Schema.Struct({ model: Schema.String }))

const FillRun = Schema.Struct({
  threadId: Schema.optionalKey(Schema.NullOr(Schema.String)),
  pendingWait: Schema.optionalKey(Schema.Unknown),
  pendingApproval: Schema.optionalKey(Schema.Unknown),
})
const decodeFillRuns = Schema.decodeUnknownEffect(Schema.Array(FillRun))
const decodeFillLoad = Schema.decodeUnknownOption(Schema.Struct({ load: Schema.optionalKey(Schema.NullOr(Schema.Struct({ one: Schema.Number }))) }))
const FillItem = Schema.Struct({ id: Schema.String, createdBy: Schema.Struct({ id: Schema.String, kind: Schema.String }) })
const decodeFillItems = Schema.decodeUnknownEffect(Schema.Struct({ items: Schema.Array(FillItem) }))
const decodeFillStart = Schema.decodeUnknownOption(Schema.Struct({ threadId: Schema.String }))

/** The run states a run never leaves: a child in one of them is done working. */

/** Pages of a child thread `delegation.activity` reads for its tool calls: 20 × 500 messages, a bound on one read. */
const activityPages = 20
/** agent.children's answer: the newest children it lists by default, and how much of each task it keeps (the UI shows one line). */
const defaultChildrenLimit = 20
/** A child's runs read to find its latest agent turn's route: a steer or a wake may follow the delegated turn. */
const childRecentRuns = 5
const childTaskChars = 500
/** How far back a resume looks for the child's last order: past it, the task of the delegation is restated. */
const orderLookback = 500

const textOf = (message: Message) =>
  message.parts
    .flatMap(part => (part._tag === 'Text' ? [part.text] : []))
    .join('\n')
    .trim()

/**
 * Coordinator and subagents on the trigger primitive: `agent.delegate` starts one child thread + turn per task and creates
 * one `run` trigger whose action (`delegation.report`) posts the children's results to the coordinator and runs it again.
 * The coordinator's turn ends after delegating; nothing polls.
 */
export const delegationPlugin = (options: DelegationOptions = {}) =>
  definePlugin({
    id: 'delegation',
    version: '0.1.0',
    operations,
    setup: Effect.gen(function* () {
      yield* migrate({ plugin: 'delegation', migrations })
      const sql = yield* SqlClient.SqlClient
      const maxDepth = options.maxDepth ?? 2
      const loadBelow = options.loadBelow
      const maxTasksPerCall = options.maxTasksPerCall ?? 8
      const stagger = yield* makeStagger(options.stagger)
      /** The threads of batches still being started: each is made before its run exists, seconds before for a staggered one. */
      const starting = new Set<string>()
      const injectSettled = options.injectSettled ?? false
      const handbackAdvice = options.handbackAdvice ?? 'stopped'
      const stalledMillis = (options.stalledMinutes ?? 30) * 60_000
      const limitResume = options.limitResume ?? {}
      const limitResumeAfterMillis = (limitResume.afterMinutes ?? 30) * 60_000
      const limitResumeEveryMillis = limitResume.checkEveryMillis ?? 60_000
      const tellsSpent = limitResume.enabled ?? true
      const fillLock = yield* Semaphore.make(1)
      /** One `agent.delegate` at a time per coordinator: what a call counts and the children it starts are one step. */
      const delegateLock = keyedLock()
      const storage = (what: string) => (cause: unknown) =>
        new DelegationFailure({ message: `${what}: ${String(cause)}`, hint: 'Check the installation database, then retry.' })

      const byParent = (parent: string) =>
        Effect.flatMap(sql`SELECT ${sql.literal(factColumns)} FROM delegations WHERE parent_thread = ${parent} ORDER BY created_at, rowid`, decodeFacts).pipe(
          Effect.mapError(storage('read delegations')),
        )
      /** The task texts of these children by thread: long, so read only for the ones an answer shows or restates. */
      const tasksOf = (children: ReadonlyArray<string>) =>
        children.length === 0
          ? Effect.succeed<ReadonlyMap<string, string>>(new Map())
          : Effect.flatMap(sql`SELECT child_thread, task FROM delegations WHERE ${sql.in('child_thread', children)}`, decodeTasks).pipe(
              Effect.mapError(storage('read delegations')),
              Effect.map((rows): ReadonlyMap<string, string> => new Map(rows.map(row => [row.child_thread, row.task] as const))),
            )
      /**
       * What the child was last asked: the newest message somebody else wrote, once it answered its first task. The
       * messages of a delegation (the task itself, an earlier resume) and what a service adds to a turn are no order.
       */
      const lastOrder = Effect.fn('delegation last order')(function* (child: { readonly thread: string; readonly agent: string | undefined }) {
        const kernel = yield* Kernel
        const { found } = yield* MessagePages.upTo(page => kernel.invoke(messagesList, page), {
          query: {
            thread: child.thread,
            order: 'desc',
            view: 'text',
            limit: 20,
            within: orderLookback,
            ...(child.agent === undefined ? {} : { notBy: `agent:${child.agent}` }),
          },
          atMost: orderLookback,
          until: message =>
            message.author.kind !== 'service' &&
            // With no agent known, an agent's message may be the child's own answer.
            (child.agent !== undefined || message.author.kind !== 'agent') &&
            !message.author.id.startsWith('delegation:') &&
            textOf(message) !== '',
        })

        return Option.map(found, textOf)
      })
      /** The newest `limit` children, oldest first: the end of `byParent` without reading the hundreds before it. */
      const newestByParent = (input: { readonly parent: string; readonly limit: number }) =>
        Effect.flatMap(
          sql`SELECT ${sql.literal(factColumns)} FROM delegations WHERE parent_thread = ${input.parent} ORDER BY created_at DESC, rowid DESC LIMIT ${input.limit}`,
          decodeFacts,
        ).pipe(
          Effect.mapError(storage('read delegations')),
          Effect.map(rows => rows.toReversed()),
        )
      const byChild = (child: string) =>
        Effect.map(
          Effect.flatMap(sql`SELECT * FROM delegations WHERE child_thread = ${child}`, decodeRows).pipe(Effect.mapError(storage('read delegations'))),
          rows => Option.fromUndefinedOr(rows[0]),
        )
      const byRuns = (runIds: ReadonlyArray<string>) =>
        runIds.length === 0
          ? Effect.succeed<ReadonlyArray<Row>>([])
          : Effect.flatMap(sql`SELECT * FROM delegations WHERE ${sql.in('run_id', runIds)}`, decodeRows).pipe(Effect.mapError(storage('read delegations')))

      const byParentRun = (runId: string) =>
        Effect.flatMap(sql`SELECT * FROM delegations WHERE parent_run = ${runId} ORDER BY created_at, rowid`, decodeRows).pipe(
          Effect.mapError(storage('read delegations')),
        )

      /** How many children the caller may read each of these threads delegated to, in one read. */
      const childCounts = (parents: ReadonlyArray<string>) =>
        Effect.gen(function* () {
          const counts = new Map<string, number>()
          if (parents.length === 0) return counts
          const rows = yield* sql<{ readonly parent_thread: string; readonly child_thread: string }>`
            SELECT parent_thread, child_thread FROM delegations WHERE ${sql.in('parent_thread', parents)}`.pipe(Effect.mapError(storage('read delegations')))
          if (rows.length === 0) return counts
          const kernel = yield* Kernel
          const { threads } = yield* kernel
            .invoke(threadsReadable, { threads: [...new Set(rows.map(row => row.child_thread))] })
            .pipe(Effect.mapError(storage('read which subagents the caller may read')))
          const readable = new Set(threads)
          for (const row of rows) if (readable.has(row.child_thread)) counts.set(row.parent_thread, (counts.get(row.parent_thread) ?? 0) + 1)

          return counts
        })

      /** The newest `limit` threads this thread delegated to, oldest first, as `agent.children` orders them. */
      const childThreads = (input: typeof delegationChildThreads.input.Type) =>
        sql<{ readonly child_thread: string }>`
          SELECT child_thread FROM delegations WHERE parent_thread = ${input.threadId}
            ORDER BY created_at DESC, rowid DESC LIMIT ${input.limit}`.pipe(
          Effect.mapError(storage('read delegations')),
          Effect.map(rows => ({ threads: rows.map(row => row.child_thread).toReversed() })),
        )

      /**
       * One turn's delegations: the rows its run recorded (`parent_run`), plus rows of a delegation whose parent run was never
       * recorded (a CLI runtime turn was refused by the old kind check) that were created while this turn ran.
       */
      const rowsOfTurn = (input: { readonly threadId: string; readonly runId: string; readonly started: number | null; readonly until: number | null }) => {
        if (input.started === null) return byParentRun(input.runId)
        const legacy =
          input.until === null
            ? sql`(parent_run IS NULL AND parent_thread = ${input.threadId} AND created_at >= ${input.started})`
            : sql`(parent_run IS NULL AND parent_thread = ${input.threadId} AND created_at >= ${input.started} AND created_at < ${input.until})`
        return Effect.flatMap(sql`SELECT * FROM delegations WHERE parent_run = ${input.runId} OR ${legacy} ORDER BY created_at, rowid`, decodeRows).pipe(
          Effect.mapError(storage('read delegations')),
        )
      }

      /**
       * The calling agent turn: an agent's tool call carries its run id as the correlation id. The kinds `agent.run` starts
       * cover the native loop (`agent.turn`) and every CLI runtime (`agent.external.<agent>`), never a background run.
       * A CLI runtime's MCP gateway names only its thread under a warm session (its run id would be stale on the next
       * turn), so such a call is the thread's running turn: without it the child had no model and refused to start.
       */
      const callerRun = Effect.gen(function* () {
        const kernel = yield* Kernel
        const invocation = yield* CurrentInvocation
        const turnKinds = yield* kernel.invoke(runsKinds, {}).pipe(
          Effect.map(kinds => new Set(kinds.filter(kind => kind.startOperation === 'agent.run').map(kind => kind.kind))),
          Effect.orElseSucceed(() => new Set<string>(['agent.turn'])),
        )
        if (turnKinds.size === 0) turnKinds.add('agent.turn')
        const run = yield* Effect.option(kernel.invoke(runsGet, { runId: invocation.correlationId }))
        if (Option.isSome(run)) return turnKinds.has(run.value.kind) ? run : Option.none()
        const thread = invocation.scope.thread
        if (invocation.participant.kind !== 'mcp' || thread === undefined) return Option.none()
        const running = (yield* kernel.invoke(runsList, { threadId: thread }).pipe(Effect.orElseSucceed(() => []))).find(
          summary => turnKinds.has(summary.kind) && !RunStates.isTerminal(summary.state),
        )
        if (running === undefined) return Option.none()

        return yield* Effect.option(kernel.invoke(runsGet, { runId: running.runId }))
      })

      /**
       * A child's newest messages, newest first: 20 of them, and up to 100 only while `enough` finds something missing.
       * Nearly every child names its model, its step and its answer in the first 20 (115 of 120 children, 2026-12-24),
       * which weigh a fifth of the 100. A coordinator's card reads this for each child it lists, on every refresh.
       */
      const recentMessages = (threadId: string, enough: (messages: ReadonlyArray<Message>) => boolean) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const first = yield* kernel.invoke(messagesList, { thread: threadId, order: 'desc', limit: 20 })
          if (first.next === null || enough(first.messages)) return first.messages
          const rest = yield* kernel.invoke(messagesList, { thread: threadId, order: 'desc', limit: 80, cursor: first.next })

          return [...first.messages, ...rest.messages]
        }).pipe(Effect.orElseSucceed((): ReadonlyArray<Message> => []))

      /** A child's messages after `seq`, newest first; null when they are more than one short page, or cannot be read. */
      const messagesSince = (threadId: string, seq: number) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const page = yield* kernel.invoke(messagesList, { thread: threadId, order: 'asc', cursor: seq, limit: 20 })

          return page.next === null && page.messages.length > 0 ? page.messages.toReversed() : null
        }).pipe(Effect.orElseSucceed(() => null))

      const answerIn = (messages: ReadonlyArray<Message>) => {
        const answer = messages.find(message => message.author.kind === 'agent' && textOf(message) !== '')
        return answer === undefined ? null : { text: textOf(answer), at: answer.at }
      }

      const lastAnswer = (threadId: string) =>
        Effect.map(
          recentMessages(threadId, messages => answerIn(messages) !== null),
          answerIn,
        )

      const lastResult = (threadId: string) => lastAnswer(threadId).pipe(Effect.map(answer => answer?.text ?? null))

      /**
       * The model a child answers on: every step stamps it. Not `threads.model`, which reads the child's whole history and
       * the parent's (up to 10k messages each): a coordinator's panel paid that per child on every refresh and pushed serve
       * past its heap.
       */
      /** When the newest step among the messages was: mail and a person's words carry no step stamp. */
      const stepIn = (messages: ReadonlyArray<Message>) =>
        messages.reduce<number | null>(
          (newest, message) =>
            message.parts.some(part => part._tag === 'Extension' && part.kind === 'agent.step') ? Math.max(newest ?? 0, message.at) : newest,
          null,
        )

      const modelIn = (messages: ReadonlyArray<Message>) => ModelChanges.currentOf(messages.toReversed())?.model ?? null

      /**
       * The tool rows the plugins declare (`ToolView` in `ui.contributions`), by tool: a running row names its step as the
       * timeline's row of that call does. A kernel without the layout plugin has none, and every step reads generic.
       */
      const toolViews = Effect.gen(function* () {
        const kernel = yield* Kernel
        const entries = yield* kernel.invoke(uiContributions, {})

        return new Map(entries.flatMap(entry => (entry._tag === 'ToolView' ? [[entry.tool, entry] as const] : [])))
      }).pipe(Effect.orElseSucceed((): ReadonlyMap<string, ToolView> => new Map()))

      /**
       * The one wake trigger of a coordinator: it watches the runs named, and its action reports them to the coordinator.
       * `each` reports per child, `all` when every watched run settled. A hand-back resume re-arms the same trigger with
       * the run it started, batched, so the coordinator is woken by the resumed answers and not once per child.
       */
      const reportTrigger = (input: { readonly parentId: string; readonly watched: ReadonlyArray<string>; readonly each: boolean }) => ({
        name: `subagents of ${input.parentId} report back (${input.each ? 'each' : 'all'})`.slice(0, 120),
        source: { type: 'run' as const, config: { runIds: input.watched, all: !input.each } },
        action: {
          _tag: 'Invoke' as const,
          operation: delegationReport.id,
          input: { parentThreadId: input.parentId, runIds: input.each ? ['{{event.data.runId}}'] : input.watched },
        },
        // One report per child (each) or per batch (all), whatever the rate of other triggers.
        rateLimit: { max: Math.max(1, input.watched.length), perSeconds: 60 },
      })

      /**
       * Undoes what a failed agent.delegate made: its caller sees an error and delegates again, so a child left running (or a
       * row whose run never started) would do the same work twice. A cancel keeps the children already running, as they were
       * asked for, and undoes only the rows whose run never started. Best effort, step by step. Children are archived
       * before their workspaces go: removing a checkout takes minutes on a large repository, and they would sit live meanwhile.
       */
      const undoBatch = ({ made, keepStarted }: { readonly made: DelegateBatch; readonly keepStarted: boolean }) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const startedThreads = new Set(made.started.map(child => child.threadId))
          const threads = keepStarted ? made.threads.filter(thread => !startedThreads.has(thread)) : made.threads
          const workspaces = keepStarted ? made.workspaces.filter(thread => !startedThreads.has(thread)) : made.workspaces
          const trigger = made.trigger
          if (trigger !== undefined && keepStarted && made.started.length > 0)
            yield* Effect.ignore(
              kernel.invoke(triggersUpdate, {
                id: trigger.id,
                ...reportTrigger({ parentId: trigger.parentId, watched: made.started.map(child => child.runId), each: trigger.each }),
              }),
            )
          if (trigger !== undefined && (!keepStarted || made.started.length === 0)) yield* Effect.ignore(kernel.invoke(triggersDisable, { id: trigger.id }))
          if (threads.length > 0) yield* Effect.ignore(sql`DELETE FROM delegations WHERE ${sql.in('child_thread', threads)}`)
          yield* Effect.forEach(
            keepStarted ? [] : made.started,
            child =>
              kernel
                .invokeEncoded('agent.interrupt', { runId: child.runId, reason: 'agent.delegate failed: its batch was undone', force: true })
                .pipe(ownCleanup, Effect.ignore),
            { discard: true },
          )
          yield* Effect.forEach(threads, thread => Effect.ignore(kernel.invoke(threadsArchive, { thread })), { discard: true })
          yield* Effect.forEach(workspaces, thread => UndoneWorkspace.remove(kernel, thread), {
            concurrency: workspaceCreatesAtOnce,
            discard: true,
          })
        }).pipe(
          Effect.uninterruptible,
          Effect.withSpan('agent delegate undo', { attributes: { threads: made.threads.length, started: made.started.length, keepStarted } }),
        )

      /** One call's worth of work, from its counts to its starts: what `delegate` holds the coordinator's lock around. */
      const delegateBatch = (input: typeof agentDelegate.input.Type, parentId: string) => {
        const made: DelegateBatch = { threads: [], workspaces: [], started: [], trigger: undefined }
        return Effect.gen(function* () {
          const kernel = yield* Kernel
          const invocation = yield* CurrentInvocation
          if (input.tasks.length > maxTasksPerCall)
            return yield* new DelegationRefused({
              message: `${input.tasks.length} tasks in one call exceed the limit of ${maxTasksPerCall}`,
              hint: 'Split the work into several agent.delegate calls, or raise plugins.builtin.delegation.config.maxTasksPerCall.',
            })
          const parent = yield* kernel.invoke(threadsGet, { thread: parentId }).pipe(Effect.mapError(failure(`threads.get ${parentId}`)))
          const depth = Option.match(yield* byChild(parentId), { onNone: () => 0, onSome: row => row.depth }) + 1
          if (depth > maxDepth)
            return yield* new DelegationRefused({
              message: `delegation depth ${depth} exceeds the limit ${maxDepth}`,
              hint: 'Do this task yourself, or raise plugins.builtin.delegation.config.maxDepth.',
            })
          const maxChildren = Option.getOrElse(yield* resolveSetting({ key: 'delegation.maxChildren', schema: Schema.Int }), () => options.maxChildren ?? 8)
          const maxUncollected = Option.getOrElse(
            yield* resolveSetting({ key: 'delegation.maxUncollected', schema: Schema.Int }),
            () => options.maxUncollected ?? 32,
          )
          const childRows = yield* byParent(parentId)
          const childThreads = [...new Set(childRows.map(row => row.child_thread))]
          /**
           * The children whose turn is live now, asked by state: a page of the batch's newest runs says nothing about a
           * child woken long ago, and a row left out of such a page reads as one asked for a moment ago (below), which
           * holds a place for ever.
           */
          const liveRuns =
            childThreads.length === 0
              ? []
              : yield* kernel
                  .invoke(runsList, { threadIds: childThreads, states: ['queued', 'running'], limit: 1000 })
                  .pipe(Effect.mapError(countUnreadable('the live turns of its subagents')))
          /**
           * The children that hold a place: those whose turn works or waits for a slot now. A child that ended with its
           * result still unread, or that waits for a person, a timer or a landing, holds none — the coordinator cannot
           * collect a result before its own turn ends, so counting those made it wait for something it could not cause.
           */
          const working = new Set(
            liveRuns.filter(run => run.pendingWait === null && run.pendingApproval === null).flatMap(run => (run.threadId === null ? [] : [run.threadId])),
          )
          // A child no run ever started for, once the stalled sweep took it out of its batch, holds no slot (#63).
          const stalled = (row: (typeof childRows)[number]) => row.stalled_at !== null && row.trigger_id === null
          /** The rows nobody collected yet: each one's own run says whether it works, ended, or was only asked for. */
          const open = childRows.filter(row => row.reported_at === null && !stalled(row))
          const journal = yield* runsByIds(open.map(row => row.run_id)).pipe(Effect.mapError(countUnreadable('the runs of its subagents')))
          for (const row of open) {
            // A child whose run is not journaled yet was asked for a moment ago: it holds a place until its turn appears.
            if (!journal.has(row.run_id)) working.add(row.child_thread)
          }
          /** The results of children that ended and nobody collected: the pile `maxUncollected` bounds, never a turn's place. */
          const uncollected = open.filter(row => {
            const run = journal.get(row.run_id)

            return run !== undefined && endedStates.has(run.state)
          }).length
          if (working.size + input.tasks.length > maxChildren)
            return yield* new DelegationRefused({
              message: `${TextKit.plural({ count: working.size, one: 'subagent' })} working or queued (of ${maxChildren} allowed) and ${input.tasks.length} more would exceed maxChildren`,
              hint: 'Wait for them to finish, or raise plugins.builtin.delegation.config.maxChildren.',
            })
          if (uncollected + input.tasks.length > maxUncollected)
            return yield* new DelegationRefused({
              message: `${TextKit.plural({ count: uncollected, one: 'subagent result' })} uncollected (of ${maxUncollected} allowed) and ${input.tasks.length} more would exceed maxUncollected`,
              // `delegation.report` is not a tool an agent may call: their batch's report posts them here when its last
              // child ends, and `agent.children` shows one without taking it.
              hint: 'Their report posts them in this thread once their batch ends (wake: "each" posts each as it ends); agent.children reads one now without collecting it. Otherwise raise plugins.builtin.delegation.config.maxUncollected, or delegate fewer at once.',
            })
          if (loadBelow !== undefined) {
            const metrics = yield* kernel.invokeEncoded('host.metrics', {}).pipe(Effect.option)
            const load = Option.flatMap(metrics, hostLoadOf)
            if (Option.isSome(load) && load.value >= loadBelow)
              return yield* new DelegationRefused({
                message: `host load ${load.value} is at or above ${loadBelow}: no subagent was started`,
                hint: 'Wait for running children to finish, or raise plugins.builtin.delegation.config.loadBelow.',
              })
          }
          const caller = yield* callerRun
          const turn = Option.flatMap(caller, detail => decodeTurnInput(detail.input))
          const parentRun = Option.getOrNull(Option.map(caller, detail => detail.runId))
          // A model id names its runtime (`claude-code/claude-opus-5-5`): such a task runs there, not on the coordinator's
          // agent, and a task whose explicit agent is another runtime refuses the whole batch before any child exists.
          const agents = yield* kernel.invokeEncoded('agents.list', {}).pipe(
            Effect.flatMap(decodeAgents),
            Effect.map(listed => new Map(listed.map(each => [each.id, each]))),
            Effect.orElseSucceed(() => new Map<string, typeof ListedAgent.Type>()),
          )
          const runtimeOf = (model: string | undefined) => {
            const namespace = model?.split('/', 1)[0]
            return namespace !== undefined && namespace !== model && agents.has(namespace) ? namespace : undefined
          }
          /** The CLI an agent profile runs on: its harness, else the one its own model names. */
          const harnessOf = (agent: string) => agents.get(agent)?.harness ?? runtimeOf(agents.get(agent)?.model ?? undefined)
          // A CLI's turn is journaled under the CLI, with the profile it carries beside it. A child of that turn is the same
          // profile, so it keeps the accounts that profile may use: started as the bare CLI it took any account of it.
          const callerAgent = Option.getOrUndefined(
            Option.map(turn, ({ agent, profile }) => (profile !== undefined && harnessOf(profile) === agent ? profile : agent)),
          )
          /** What a task runs as: the agent it names, the CLI its model names, else the caller's agent and, for it, its model. */
          const runOf = (task: (typeof input.tasks)[number]) => {
            const agent = task.agent ?? runtimeOf(task.model) ?? callerAgent
            // The calling turn's model goes only to a child of that same agent: another agent runs its own configured model,
            // and a Claude Code turn's `claude-code/…` id handed to a codex agent was refused before the child started.
            const inherited = agent === callerAgent ? Option.getOrUndefined(turn)?.model : undefined
            return { agent, model: task.model ?? inherited }
          }
          /**
           * How `agent.run` starts it. An account travels as the child's route, which its thread keeps, so a resume runs as it
           * too; a bare CLI is left to the route's model, which names it.
           */
          const startOf = (child: { readonly agent: string | undefined; readonly model: string | undefined; readonly account: string | undefined }) => {
            const model = child.model ?? (child.account === undefined ? undefined : (agents.get(child.agent ?? '')?.model ?? undefined))
            const named = child.agent === undefined || (child.account !== undefined && runtimeOf(model) === child.agent) ? {} : { agent: child.agent }
            if (model === undefined) return named
            return child.account === undefined ? { ...named, model } : { ...named, route: { model, account: child.account, effort: null } }
          }
          for (const [index, task] of input.tasks.entries()) {
            const named = runtimeOf(task.model)
            if (task.agent !== undefined && named !== undefined && named !== task.agent && named !== harnessOf(task.agent))
              return yield* new DelegationRefused({
                message: `task ${index + 1} names agent ${task.agent} and model ${task.model ?? ''}, which the ${named} runtime runs: no subagent was started`,
                hint: `Leave out agent (the model picks ${named}), or name agent: "${named}", then delegate again.`,
              })
            // An account is chosen for one model: with none known, the child would start on another account or not at all.
            const run = runOf(task)
            if (task.account !== undefined && run.model === undefined && (agents.get(run.agent ?? '')?.model ?? null) === null)
              return yield* new DelegationRefused({
                message: `task ${index + 1} names account ${task.account} and no model is known for it: no subagent was started`,
                hint: 'Name the model too (`model: "claude-code/<model>"`, see models.list), or an agent that has its own, then delegate again.',
              })
          }
          if (input.workspace === 'isolated' && parent.project === null)
            return yield* new DelegationRefused({
              message: 'isolated workspaces need a project on the coordinator thread',
              hint: 'Use workspace: "shared".',
            })
          const project = parent.project
          const at = yield* Clock.currentTimeMillis
          const children = made.started
          const pending: Array<{ readonly child: Child; readonly start: { readonly agent?: string; readonly model?: string; readonly route?: Schema.Json } }> =
            []
          const created: Array<{ readonly task: (typeof input.tasks)[number]; readonly child: { readonly id: string }; readonly title: string }> = []
          // Threads in task order, so titles keep it; a failure stops before more are created.
          // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- ordered, fail-fast creation
          for (const task of input.tasks) {
            const title = task.title ?? ThreadTitles.fromMessage(task.task)
            // Delegation reports its children itself (`delegation.report`), so the generic creator notice opts out here.
            // The parent is named at the create, whoever delegates: a list draws the child under it from its first row, not
            // as a root until the `threads.link` below (which records the kind, delegation).
            const create = {
              title,
              notifyCreator: false,
              parent: parent.id,
              ...(project === null ? {} : { project }),
            }
            const child = yield* kernel
              .invoke(threadsCreate, create)
              .pipe(
                Effect.mapError(error =>
                  error._tag === 'ThreadParentRefused'
                    ? new DelegationRefused({ message: error.message, hint: 'Leave out `threadId` to delegate from your own thread.' })
                    : failure('threads.create')(error),
                ),
              )
            made.threads.push(child.id)
            starting.add(child.id)
            created.push({ task, child, title })
          }
          // A checkout is mostly filesystem latency, not throughput: the batch's workspaces are created side by side, a few
          // at a time so a large batch on a loaded host does not run every checkout at once. Each is recorded before it is
          // asked for, so a sibling's failure that interrupts it mid-checkout still removes it.
          if (input.workspace === 'isolated' && project !== null)
            yield* Effect.forEach(
              created,
              entry =>
                Effect.suspend(() => {
                  made.workspaces.push(entry.child.id)
                  return kernel
                    .invokeEncoded('workspaces.create', { thread: entry.child.id, project })
                    .pipe(
                      Effect.mapError(error =>
                        describeFailure(
                          'workspaces.create',
                          error,
                          error._tag === 'ResolutionError'
                            ? 'Enable the workspace plugin, or use workspace: "shared".'
                            : 'Use workspace: "shared", or delegate again.',
                        ),
                      ),
                    )
                }),
              { concurrency: workspaceCreatesAtOnce, discard: true },
            )
          // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- ordered, fail-fast posts
          for (const { task, child, title } of created) {
            const { agent, model } = runOf(task)
            // An agent's own messages are never input to it: a task the coordinator posts to a child running the same
            // agent (the default one, typically) would leave the child with nothing to run. That task is posted by the
            // delegation instead, on the coordinator's behalf. A profile a CLI runs answers as that CLI.
            const answersAs = agent === undefined ? undefined : (harnessOf(agent) ?? agent)
            const sameAgent =
              invocation.participant.kind === 'agent' && [agent, answersAs].some(id => id === undefined || `agent:${id}` === invocation.participant.id)
            const post = kernel
              .invoke(messagesSend, { thread: child.id, parts: [{ _tag: 'Text', text: task.task }] })
              .pipe(Effect.mapError(failure('messages.send')))
            yield* sameAgent
              ? post.pipe(
                  withInvocation({ ...invocation, participant: { id: `delegation:${parentId}`, kind: 'automation', onBehalfOf: invocation.participant } }),
                )
              : post
            // The run id is chosen here, so the wake trigger can watch it before the child starts (agent.run takes it).
            const runId = WallClock.randomId()
            yield* sql`INSERT INTO delegations (child_thread, parent_thread, run_id, agent, title, task, depth, created_at, parent_run)
              VALUES (${child.id}, ${parentId}, ${runId}, ${agent ?? null}, ${title}, ${task.task}, ${depth}, ${at}, ${parentRun})`.pipe(
              Effect.mapError(storage('record delegation')),
            )
            pending.push({ child: { threadId: child.id, runId, agent: agent ?? null, title, depth }, start: startOf({ agent, model, account: task.account }) })
          }
          const runIds = pending.map(entry => entry.child.runId)
          const each = input.wake === 'each'
          const triggerSpec = (watched: ReadonlyArray<string>) => reportTrigger({ parentId, watched, each })
          // The trigger exists (and its rows name it) before any child starts: a child that finishes at once still wakes
          // the coordinator, and its report can disable the trigger once every sibling reported.
          const trigger = yield* kernel.invoke(triggersCreate, triggerSpec(runIds)).pipe(Effect.mapError(failure('triggers.create')))
          made.trigger = { id: trigger.id, parentId, each }
          yield* sql`UPDATE delegations SET trigger_id = ${trigger.id} WHERE ${sql.in('run_id', runIds)}`.pipe(Effect.mapError(storage('record delegation')))
          const starts = Effect.gen(function* () {
            // The child whose first model response the batch is waiting for before it starts the next one.
            let previous: string | undefined
            // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- ordered, fail-fast starts with a stagger
            for (const entry of pending) {
              // Children start in task order: the first pays the cold prefix, and every later sibling starts once the
              // previous child's first model response is in, so it reads that same cache entry warm. A singleton never
              // waits; `maxWaitMs` releases a sibling when the response is slower than the window.
              if (previous !== undefined) {
                yield* stagger.waitFor(previous)
                yield* stagger.forget(previous)
              }
              const child = entry.child
              yield* stagger.track(child.runId)
              yield* kernel
                .invokeEncoded('agent.run', {
                  threadId: child.threadId,
                  runId: child.runId,
                  ...entry.start,
                })
                .pipe(
                  Effect.flatMap(decodeAgentRun),
                  Effect.mapError(error => describeFailure('agent.run', error, 'Check agents.list and the agent-loop plugin, then delegate again.')),
                  Effect.flatMap(started =>
                    started.runId === child.runId
                      ? Effect.sync(() => children.push(child))
                      : // An agent.run implementation that does not honor runId: record the id it chose and watch that one instead.
                        sql`UPDATE delegations SET run_id = ${started.runId} WHERE run_id = ${child.runId}`.pipe(
                          Effect.mapError(storage('record delegation')),
                          Effect.andThen(Effect.sync(() => children.push({ ...child, runId: started.runId }))),
                        ),
                  ),
                  // A cancel lands between starts, never inside one: a run is either recorded as started or never asked for.
                  Effect.uninterruptible,
                )
              const started = children.at(-1)
              if (started === undefined) continue
              // An `agent.run` that chose its own run id is tracked under that one: the batch reads the response it sends.
              if (started.runId !== child.runId) {
                yield* stagger.forget(child.runId)
                yield* stagger.track(started.runId)
              }
              previous = started.runId
            }
            if (previous !== undefined) yield* stagger.forget(previous)
          })
          yield* starts
          if (children.some((child, index) => child.runId !== runIds[index]))
            yield* kernel
              .invoke(triggersUpdate, { id: trigger.id, ...triggerSpec(children.map(child => child.runId)) })
              .pipe(Effect.mapError(failure('triggers.update')))
          // Each child hangs under its coordinator in `threads.tree`. Linked after the trigger exists, so the children's runs
          // and the trigger creation are not spread further apart; a threads plugin without lineage links skips it.
          if (Option.isSome(yield* Effect.option(kernel.operation(threadsLink.id))))
            yield* Effect.forEach(children, child => kernel.invoke(threadsLink, { threadId: child.threadId, parentId, kind: 'delegation' }), {
              discard: true,
            }).pipe(Effect.mapError(failure('threads.link')))

          return {
            children,
            triggerId: trigger.id,
            note: `${TextKit.plural({ count: children.length, one: 'subagent' })} started. End your turn now: you will be woken with ${each ? 'each result as it arrives' : 'all results once every child finished'}.`,
          }
        }).pipe(
          Effect.onError(cause => undoBatch({ made, keepStarted: Cause.hasInterruptsOnly(cause) })),
          Effect.ensuring(
            Effect.sync(() => {
              for (const thread of made.threads) starting.delete(thread)
            }),
          ),
          Effect.withSpan('agent delegate', { attributes: { tasks: input.tasks.length } }),
        )
      }

      const delegate = (input: typeof agentDelegate.input.Type) =>
        Effect.gen(function* () {
          const invocation = yield* CurrentInvocation
          const parentId = input.threadId ?? invocation.scope.thread
          if (parentId === undefined)
            return yield* new DelegationRefused({ message: 'agent.delegate needs a coordinator thread', hint: 'Pass threadId, or call it from an agent turn.' })

          // The counts this call reads and the children they admit are one step: the lock is taken and released by the
          // coordinator's own semaphore, so an interrupted wait leaves no permit behind.
          return yield* delegateLock.hold(parentId, delegateBatch(input, parentId))
        })

      /** Wakes the coordinator with the agent and model of its latest turn (any runtime): the run it delegated from, `null` when it was left asleep. */
      const wakeCoordinator = (parentThreadId: string) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          // A CLI runtime's turn runs as `agent.external.<agent>`, not `agent.turn`: reading only the native kind left an
          // idle Claude Code coordinator looking agentless, and the wake fell to the native loop which cannot run it.
          const turnKinds = (yield* kernel.invoke(runsKinds, {}).pipe(Effect.orElseSucceed(() => [])))
            .filter(entry => entry.startOperation === 'agent.run')
            .map(entry => entry.kind)
          const kinds = turnKinds.length === 0 ? ['agent.turn'] : turnKinds
          // Its latest wakes come first in this list, so it reaches past them.
          const recent = yield* kernel.invoke(runsList, { kinds, threadId: parentThreadId, limit: 50 }).pipe(Effect.orElseSucceed(() => []))
          const latest = recent.find(run => !run.runId.startsWith('wake-'))
          // A coordinator parked on a person (an approval card, a pause) is never woken: the results message already sits
          // in its thread for when the wait resolves, and starting or joining a turn beside the decision it owes steals it.
          if (latest !== undefined && (latest.state === 'waitingApproval' || latest.state === 'paused')) return null
          const coordinator = latest === undefined ? Option.none() : yield* Effect.option(kernel.invoke(runsGet, { runId: latest.runId }))
          const remembered = Option.flatMap(coordinator, detail => decodeTurnInput(detail.input))
          const woken = yield* kernel
            .invokeEncoded('agent.run', {
              threadId: parentThreadId,
              ...Option.match(remembered, {
                onNone: () => ({}),
                onSome: value => ({
                  agent: value.agent,
                  // The profile its turn carried, so the woken turn keeps its brief and its accounts.
                  ...(value.profile === undefined ? {} : { profile: value.profile }),
                  ...(value.model === undefined ? {} : { model: value.model }),
                }),
              }),
            })
            .pipe(
              Effect.flatMap(decodeAgentRun),
              Effect.mapError(
                error =>
                  new DelegationFailure({
                    message: `agent.run on the coordinator failed: ${error._tag}`,
                    hint: 'Run the coordinator with agent.run; the results are in its thread.',
                  }),
              ),
            )

          return woken.runId
        })

      /**
       * The thread a notice for `thread` reaches: itself, or, while it is archived, the thread that delegated it, up the
       * tree. `via` names each archived thread passed, nearest first. A grandchild's end posted to its archived parent
       * failed and woke nobody (2026-12-20).
       */
      const readerOf = (
        thread: string,
        via: ReadonlyArray<string>,
      ): Effect.Effect<{ readonly thread: string; readonly via: ReadonlyArray<string> }, DelegationFailure, Kernel> =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const target = yield* Effect.option(kernel.invoke(threadsGet, { thread }))
          if (Option.isNone(target) || target.value.archivedAt === null || via.length > maxDepth) return { thread, via }
          const above = yield* byChild(thread)
          if (Option.isNone(above)) return { thread, via }
          return yield* readerOf(above.value.parent_thread, [...via, above.value.title])
        })

      /** Posts a delegation notice to the coordinator, or to the nearest live thread above an archived one. */
      const deliver = (input: { readonly thread: string; readonly text: string; readonly results: DelegationResults }) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const reader = yield* readerOf(input.thread, [])
          const relayed = reader.via.length === 0 ? '' : `Relayed because ${reader.via.map(title => `"${title}"`).join(' and ')} is archived.\n\n`
          const message = yield* kernel
            .invoke(messagesSend, {
              thread: reader.thread,
              parts: [
                { _tag: 'Text', text: `${relayed}${input.text}` },
                { _tag: 'Extension', kind: 'delegation.results', data: input.results },
              ],
            })
            .pipe(Effect.mapError(failure('messages.send')))

          return { messageId: message.id, thread: reader.thread }
        })

      /**
       * Wakes the thread a notice reached. A coordinator that cannot be woken (its agent refuses to run) is a dead end:
       * the notice goes one level up with the reason, so a failure always reaches a turn that runs.
       */
      const wakeReader = (input: {
        readonly thread: string
        readonly text: string
        readonly results: DelegationResults
      }): Effect.Effect<string | null, DelegationFailure, Kernel> =>
        wakeCoordinator(input.thread).pipe(
          Effect.catch(error =>
            Effect.gen(function* () {
              const above = yield* byChild(input.thread)
              if (Option.isNone(above)) return yield* error
              const text = `Could not wake "${above.value.title}" (${error.message}); the notice it was given:\n\n${input.text}`
              const posted = yield* deliver({ thread: above.value.parent_thread, text, results: input.results })
              return yield* wakeReader({ thread: posted.thread, text, results: input.results })
            }),
          ),
        )

      /** The wake owed for the matched children was tried: its turn exists by now, or none will come (`delegation.settled` stops waiting). */
      const wakeTried = (matched: Statement.Fragment) =>
        Effect.gen(function* () {
          yield* sql`UPDATE delegations SET woken_at = ${yield* Clock.currentTimeMillis} WHERE ${matched}`
        }).pipe(Effect.catchCause(cause => Effect.logWarning('delegation could not record that a wake was over', cause)))

      /**
       * Whether nothing will start this child again: its thread is idle (no run, armed wake, background command or approval),
       * its own subagents all reported, and it waits on no answer. Anything that cannot be read counts as "something will".
       */
      const nothingWakes = (threadId: string) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          if ((yield* placementsOf([threadId])).get(threadId)?.state !== 'idle') return false
          if ((yield* byParent(threadId)).some(row => row.reported_at === null && row.stalled_at === null)) return false
          // By id: a kernel without the questions plugin has nobody to ask.
          if (Option.isNone(yield* Effect.option(kernel.operation('questions.list')))) return true

          // Every open one, also those the agent above holds: `questions.pending` lists only what the person was asked.
          return Option.exists(decodeOpen(yield* kernel.invokeEncoded('questions.list', { threadId, status: 'open' })), open => open.length === 0)
        }).pipe(Effect.orElseSucceed(() => false))

      /** What a settled child reads when it is started again, or null when its result stands. */
      const resumeNudge = (child: {
        readonly live: Option.Option<unknown>
        readonly threadId: string
        readonly task: string
        readonly text: string | null
        readonly state: string
        readonly alreadyResumed: boolean
      }) =>
        Effect.gen(function* () {
          if (Option.isSome(child.live)) return null
          if (handbackAdvice === 'stopped') {
            if (child.state !== 'completed' || child.alreadyResumed) return null
            if (!HandbackAdvice.brokeOff(yield* recentMessages(child.threadId, () => true))) return null
            return (yield* nothingWakes(child.threadId)) ? HandbackAdvice.goOnText({ task: child.task }) : null
          }
          if (!HandbackAdvice.due({ advice: handbackAdvice, state: child.state, answer: child.text, resumed: child.alreadyResumed })) return null
          const advice = yield* HandbackAdvice.advise(yield* Kernel, { task: child.task, answer: child.text ?? '' })

          return Option.isSome(advice) && advice.value.verdict === 'handback'
            ? HandbackAdvice.resumeText({ task: child.task, reason: advice.value.reason })
            : null
        })
      /** Why a child was started again, as its coordinator reads it. */
      const resumedWords = handbackAdvice === 'stopped' ? 'stopped without an answer; resumed once' : 'handed the task back; resumed once'

      const report = (input: typeof delegationReport.input.Type) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const invocation = yield* CurrentInvocation
          const found = (yield* byRuns(input.runIds)).filter(row => row.parent_thread === input.parentThreadId)
          if (found.length === 0)
            return yield* new DelegationRefused({
              message: `no child of ${input.parentThreadId} has run ${input.runIds.join(', ')}`,
              hint: 'List children with agent.children.',
            })
          // A child reports once: a trigger delivery replayed after a crash, or a retry of a failed wake, reports no
          // message and wakes nobody for a child whose results the coordinator already read.
          const rows = found.filter(row => row.reported_at === null)
          if (rows.length === 0) return { messageId: '', runId: null, reported: [] }
          const settled = yield* Effect.forEach(rows, row =>
            Effect.gen(function* () {
              const run = yield* Effect.option(kernel.invoke(runsGet, { runId: row.run_id }))
              // A turn that ended while its work still runs (a CLI's background task, the wake turn it starts) is not a result.
              const live = yield* kernel
                .invoke(runsList, { threadId: row.child_thread, states: ['queued', 'running', 'waiting', 'waitingApproval'], limit: 20 })
                .pipe(
                  Effect.map(runs => Option.fromUndefinedOr(runs.find(each => each.runId !== row.run_id))),
                  Effect.orElseSucceed(() => Option.none()),
                )

              return {
                live,
                waitingAt: row.waiting_at,
                threadId: row.child_thread,
                runId: row.run_id,
                title: row.title,
                task: row.task,
                agent: row.agent,
                triggerId: row.trigger_id,
                alreadyResumed: row.resumed_at !== null,
                state: Option.match(run, { onNone: () => 'unknown', onSome: detail => detail.state }),
                reason: Option.getOrNull(Option.flatMap(run, detail => Option.fromNullishOr(detail.reason))),
                stoppedByCoordinator: Option.exists(run, detail => detail.stoppedBy?.thread === row.parent_thread),
                text: yield* lastResult(row.child_thread),
              }
            }),
          )
          const at = yield* Clock.currentTimeMillis
          /**
           * A child that handed its task back is started again once: the task is restated in its own thread, and its row
           * names the run that replaces the settled one, so the resumed answer is the one reported and the coordinator's
           * trigger watches that run. Every entry is the run that settled and was resumed — the old one, which is what
           * the report compares — and that is all the report asks of it. A child resumed before is never resumed again:
           * the answer it hands back stands.
           */
          const resumedRuns = new Set<string>(
            (yield* Effect.forEach(
              settled,
              child =>
                Effect.gen(function* () {
                  const nudge = yield* resumeNudge(child)
                  if (nudge === null) return []
                  const runId = WallClock.randomId()
                  // Posted as the delegation, not as the coordinator's agent: a task the coordinator's own agent wrote in
                  // the child thread would never be input to that agent.
                  yield* kernel
                    .invoke(messagesSend, {
                      thread: child.threadId,
                      parts: [{ _tag: 'Text', text: nudge }],
                    })
                    .pipe(
                      Effect.mapError(failure('messages.send')),
                      withInvocation({
                        ...invocation,
                        participant: { id: `delegation:${input.parentThreadId}`, kind: 'automation', onBehalfOf: invocation.participant },
                      }),
                    )
                  yield* sql`UPDATE delegations SET run_id = ${runId}, resumed_at = ${at} WHERE run_id = ${child.runId}`.pipe(
                    Effect.mapError(storage('record resume')),
                  )
                  const resumeRun = child.agent === null ? { threadId: child.threadId, runId } : { threadId: child.threadId, runId, agent: child.agent }
                  yield* kernel.invokeEncoded('agent.run', resumeRun).pipe(
                    Effect.flatMap(decodeAgentRun),
                    Effect.mapError(
                      error =>
                        new DelegationFailure({
                          message: `agent.run on the resumed child failed: ${error._tag}`,
                          hint: 'The child did not finish its task; run it again with agent.run, or disable delegation.handbackAdvice.',
                        }),
                    ),
                    // The row already names the new run: a resume that could not start is the child's last answer.
                    Effect.ignore,
                  )

                  return [child.runId]
                }),
              // One nudge at a time: a resumed child reads the task restated after its own answer, in thread order.
              { concurrency: 1 },
            )).flat(),
          )
          const working = settled.flatMap(child => (Option.isSome(child.live) ? [{ ...child, live: child.live.value }] : []))
          const finished = settled.filter(child => !resumedRuns.has(child.runId) && Option.isNone(child.live))
          // The coordinator hears once that a child still works; the row follows the run that works now, so its end reports.
          yield* Effect.forEach(
            working,
            child =>
              Effect.gen(function* () {
                const armed = yield* kernel
                  .invoke(triggersCreate, reportTrigger({ parentId: input.parentThreadId, watched: [child.live.runId], each: false }))
                  .pipe(Effect.mapError(failure('triggers.create')))
                yield* sql`UPDATE delegations SET run_id = ${child.live.runId}, trigger_id = ${armed.id}, waiting_at = COALESCE(waiting_at, ${at})
                  WHERE run_id = ${child.runId}`.pipe(Effect.mapError(storage('record waiting child')))
              }),
            { discard: true },
          )
          // A child parked on a spent limit is told by the spent sweep, in one message for all of them, with what to do.
          const parkedOnLimit = (live: (typeof working)[number]['live']) =>
            tellsSpent && live.kind.startsWith(SpentChildren.externalKind) && QuotaWait.holds(live)
          const announced = working.filter(child => child.waitingAt === null && !parkedOnLimit(child.live))
          const waitingOn = (live: (typeof working)[number]['live']) => live.pendingWait?.reason?.label ?? `${live.kind} ${live.state}`
          /**
           * Only a child that finished is reported as a result. A child resumed by this wave hands its task back, so the
           * answer it left is not a result: its entry names the resume and says where the answer comes from. A child whose
           * run replaced a settled one reports the result of that resume, labelled so the coordinator reads where it came
           * from (a child that hands back again after its resume reports that answer as it stands, also labelled).
           */
          const entry = (child: (typeof settled)[number]) =>
            Option.isSome(child.live)
              ? `\n### ${child.title} — waiting (${waitingOn(child.live.value)})\nthread ${child.threadId}\n\nIts turn ended while its work still runs; its result is reported when that ends.\n\n${(child.text ?? '(no answer)').slice(0, 2_000)}`
              : resumedRuns.has(child.runId)
                ? `\n### ${child.title} — ${resumedWords}\nthread ${child.threadId}\n\nIt was started again with the task restated; the answer of that run is its result.`
                : `\n### ${child.title} — ${child.state}${child.reason === null ? '' : ` (${child.reason})`}${child.alreadyResumed ? ` (${resumedWords})` : ''}\nthread ${child.threadId}\n\n${(child.text ?? '(no answer)').slice(0, 6_000)}`
          const turnRunId = rows.find(row => row.parent_run !== null)?.parent_run ?? undefined
          const reported = {
            children: [
              ...finished.map(child => ({
                threadId: child.threadId,
                runId: child.runId,
                title: child.title,
                state: child.state,
                text: (child.text ?? '').slice(0, 2_000),
                ...(child.reason === null ? {} : { reason: child.reason }),
              })),
              ...announced.map(child => ({
                threadId: child.threadId,
                runId: child.live.runId,
                title: child.title,
                state: 'waiting',
                text: (child.text ?? '').slice(0, 2_000),
                reason: waitingOn(child.live),
              })),
            ],
            resumed: settled.filter(child => resumedRuns.has(child.runId)).map(child => ({ threadId: child.threadId, title: child.title })),
          } satisfies DelegationResults
          const results: DelegationResults = turnRunId === undefined ? reported : { ...reported, turnRunId }
          const told = settled.filter(child => Option.isNone(child.live) || (child.waitingAt === null && !parkedOnLimit(child.live.value)))
          const toldThreads = new Set(told.map(child => child.threadId))
          const stillOpen = yield* openFailures({ sql, parentThreadId: input.parentThreadId }).pipe(
            Effect.map(open => open.filter(child => !toldThreads.has(child.threadId))),
            Effect.catchCause(cause => Effect.as(Effect.logWarning('delegation could not list the open failures for a report', cause), [])),
          )
          const text = [
            `Subagent result${finished.length === 1 ? '' : 's'} (${finished.length} reported):`,
            ...told.map(entry),
            ...(stillOpen.length === 0 ? [] : [openFailuresText(stillOpen)]),
          ].join('\n')
          // A child whose work still runs, already announced, is followed silently: its own end reports.
          const posted = told.length === 0 ? { messageId: '', thread: input.parentThreadId } : yield* deliver({ thread: input.parentThreadId, text, results })
          const reportedIds = finished.map(child => child.runId)
          if (reportedIds.length > 0)
            yield* sql`UPDATE delegations SET reported_at = ${yield* Clock.currentTimeMillis}, woken_at = NULL WHERE ${sql.in('run_id', reportedIds)}`.pipe(
              Effect.mapError(storage('record report')),
            )

          return yield* Effect.gen(function* () {
            // Once every child of a trigger reported, the trigger has nothing left to watch; a resumed child still running
            // needs a trigger watching the run it was started with.
            const triggerIds = [...new Set(settled.flatMap(child => (child.triggerId === null ? [] : [child.triggerId])))]
            for (const triggerId of triggerIds) {
              const waiting = (yield* byParent(input.parentThreadId)).filter(row => row.trigger_id === triggerId && row.reported_at === null)
              if (waiting.length === 0) yield* Effect.ignore(kernel.invoke(triggersDisable, { id: triggerId }))
              else if (resumedRuns.size > 0) {
                // The trigger that just fired is spent: a batch trigger fires once and is disabled after it, and the rows it
                // watched now name the runs that replaced the resumed ones. A trigger of its own watches those, so their
                // answers wake the coordinator — updating the spent one would leave it disabled and their runs unreported.
                const armed = yield* kernel
                  .invoke(triggersCreate, reportTrigger({ parentId: input.parentThreadId, watched: waiting.map(row => row.run_id), each: false }))
                  .pipe(Effect.mapError(failure('triggers.create')))
                yield* sql`UPDATE delegations SET trigger_id = ${armed.id} WHERE trigger_id = ${triggerId} AND reported_at IS NULL`.pipe(
                  Effect.mapError(storage('record resume trigger')),
                )
                yield* Effect.ignore(kernel.invoke(triggersDisable, { id: triggerId }))
              }
            }
            // A wave that only handed its tasks back wakes nobody: the resumed children wake the coordinator with their
            // results, and the message above already says what was started again. A coordinator that stopped every child
            // that finished already knows: their results are posted, nobody is woken.
            if (finished.every(child => child.stoppedByCoordinator)) return { messageId: posted.messageId, runId: null, reported: reportedIds }

            return { messageId: posted.messageId, runId: yield* wakeReader({ thread: posted.thread, text, results }), reported: reportedIds }
          }).pipe(Effect.ensuring(reportedIds.length === 0 ? Effect.void : wakeTried(sql.in('run_id', reportedIds))))
        }).pipe(Effect.withSpan('delegation report', { attributes: { parent: input.parentThreadId, children: input.runIds.length } }))

      const children = (input: typeof agentChildren.input.Type) =>
        Effect.gen(function* () {
          const invocation = yield* CurrentInvocation
          const parentId = input.threadId ?? invocation.scope.thread
          if (parentId === undefined) return yield* new DelegationRefused({ message: 'agent.children needs a thread', hint: 'Pass threadId.' })
          // A coordinator delegates hundreds of children over its life: their full tasks and results ran to 374K characters
          // in one answer (ae2be877, 87 children), past what an agent's tool result may hold.
          const limit = input.limit ?? defaultChildrenLimit
          // The live ones are looked for among all of them: a child started long ago may be the one that is stuck.
          const read = input.live === true ? yield* byParent(parentId) : yield* newestByParent({ parent: parentId, limit })
          const watched = yield* summariesOf(read.map(row => row.run_id))
          const placements = yield* placementsOf(read.map(row => row.child_thread))
          const now = yield* Clock.currentTimeMillis
          const readings = new Map(
            read.map(row => [
              row.child_thread,
              ChildState.of({
                run: Option.fromUndefinedOr(watched.get(row.run_id)),
                placed: placements.get(row.child_thread),
                now,
              }),
            ]),
          )
          const rows = input.live === true ? read.filter(row => readings.get(row.child_thread)?.state === 'running') : read
          const recentRuns = yield* TurnRuns.recentOf({ threads: rows.map(row => row.child_thread), perThread: childRecentRuns }).pipe(
            Effect.orElseSucceed((): ReadonlyMap<string, ReadonlyArray<RunSummary>> => new Map()),
          )
          const tasks = yield* tasksOf(rows.map(row => row.child_thread))
          const statuses = yield* Effect.forEach(rows, row =>
            Effect.gen(function* () {
              const recent = recentRuns.get(row.child_thread) ?? []
              const reading = readings.get(row.child_thread)
              const steps = recent.flatMap(run => (run.lastActivityAt === undefined ? [] : [run.lastActivityAt]))
              const routed = recent.find(summary => summary.agent !== undefined)?.agent
              const answer = yield* lastAnswer(row.child_thread)
              const status: ChildStatus = {
                threadId: row.child_thread,
                runId: row.run_id,
                agent: row.agent,
                title: row.title,
                depth: row.depth,
                parentThreadId: row.parent_thread,
                task: TextKit.clip({ text: tasks.get(row.child_thread) ?? '', max: childTaskChars }),
                state: watched.get(row.run_id)?.state ?? 'unknown',
                reported: row.reported_at !== null,
                result: answer === null ? null : answer.text.slice(0, 2_000),
                triggerId: row.trigger_id,
                runState: recent[0]?.state ?? null,
                account: routed?.account ?? null,
                model: routed?.model ?? null,
                lastMessageAt: answer?.at ?? null,
                current: ChildState.current(reading),
                waitingOn: reading?.waitingOn ?? null,
                lastStepAt: steps.length === 0 ? null : Math.max(...steps),
              }

              return status
            }),
          )

          return input.live === true ? statuses.toSorted((left, right) => (left.lastStepAt ?? 0) - (right.lastStepAt ?? 0)).slice(0, limit) : statuses
        })

      const unresolved = (input: typeof delegationUnresolved.input.Type) =>
        Effect.gen(function* () {
          const parentThreadId = input.threadId ?? (yield* CurrentInvocation).scope.thread
          if (parentThreadId === undefined) return yield* new DelegationRefused({ message: 'delegation.unresolved needs a thread', hint: 'Pass threadId.' })
          return yield* openFailures({ sql, parentThreadId }).pipe(Effect.mapError(failure('listing the open failures')))
        })

      const resolve = (input: typeof delegationResolve.input.Type) =>
        Effect.gen(function* () {
          if (Option.isNone(yield* byChild(input.childThreadId)))
            return yield* new DelegationRefused({ message: `${input.childThreadId} is no subagent`, hint: 'List the open ones with delegation.unresolved.' })
          const resolvedAt = yield* Clock.currentTimeMillis
          yield* sql`UPDATE delegations SET resolved_at = ${resolvedAt}, resolution = ${input.note} WHERE child_thread = ${input.childThreadId}`.pipe(
            Effect.mapError(storage('record resolution')),
          )

          return { childThreadId: input.childThreadId, resolvedAt }
        })

      /** A child thread's tool calls so far and its latest message with text, read in pages from its start. */
      const reading = (threadId: string) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          let toolCalls = 0
          let lastMessage: string | null = null
          const { messages } = yield* MessagePages.upTo(page => kernel.invoke(messagesList, page), {
            query: { thread: threadId },
            atMost: activityPages * 500,
          })
          for (const message of messages) {
            toolCalls += message.parts.filter(part => part._tag === 'ToolCall').length
            const text = message.author.kind === 'agent' ? textOf(message) : ''
            if (text !== '') lastMessage = text.slice(0, 2_000)
          }

          return { toolCalls, lastMessage }
        }).pipe(Effect.orElseSucceed(() => ({ toolCalls: 0, lastMessage: null })))

      const activity = (input: typeof delegationActivity.input.Type) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const invocation = yield* CurrentInvocation
          const parentId = input.threadId ?? invocation.scope.thread
          if (parentId === undefined) return yield* new DelegationRefused({ message: 'delegation.activity needs a thread', hint: 'Pass threadId.' })
          const rows = yield* byParent(parentId)
          // Most children ended long ago: one read says which runs still go, and only those are opened.
          const states = yield* summariesOf(rows.map(row => row.run_id))
          const going = rows.filter(row => {
            const run = states.get(row.run_id)
            return run !== undefined && !RunStates.isTerminal(run.state)
          })
          const working = yield* Effect.forEach(
            going,
            row =>
              Effect.gen(function* () {
                const run = yield* Effect.option(kernel.invoke(runsGet, { runId: row.run_id }))
                if (Option.isNone(run) || RunStates.isTerminal(run.value.state)) return []
                const read = yield* reading(row.child_thread)
                const task = (yield* tasksOf([row.child_thread])).get(row.child_thread) ?? ''

                const child: ChildActivity = {
                  threadId: row.child_thread,
                  runId: row.run_id,
                  parentRunId: row.parent_run,
                  title: row.title,
                  task,
                  agent: row.agent,
                  model: Option.getOrNull(Option.map(decodeRunModel(run.value.input), turn => turn.model)),
                  state: run.value.state,
                  startedAt: run.value.createdAt,
                  toolCalls: read.toolCalls,
                  lastMessage: read.lastMessage,
                }
                return [child]
              }),
            { concurrency: 4 },
          )

          return working.flat()
        }).pipe(Effect.withSpan('delegation activity', { attributes: { thread: input.threadId ?? null } }))

      const cliSubagents = CliSubagentCheck.make()
      const backgroundJobs = BackgroundJobs.make()
      /**
       * The turn's messages, newest first in pages, until the pages reach back before the turn started. A turn's start
       * is usually a few dozen messages back on a long thread, so the pages start small and grow: the facts poll reads
       * this for every parent of a mirrored row, and a full first page cost each one ~0.8 MB on a coordinator thread.
       */
      const turnMessages = (threadId: string, startedAt: number, pages = activityPages) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const { messages } = yield* MessagePages.upTo(page => kernel.invoke(messagesList, page), {
            query: { thread: threadId, order: 'desc', limit: startedAt > 0 ? 25 : 500 },
            atMost: pages * 500,
            enough: read => (read.at(-1)?.at ?? 0) < startedAt,
          })

          return messages
        }).pipe(Effect.orElseSucceed((): ReadonlyArray<Message> => []))

      /**
       * The runs these ids name, by run id, a thousand at a time. A row's own run says whether the child it records works,
       * ended or was only asked for; a page of its thread's newest runs says none of that, since a child woken many times
       * pushes a sibling's run past any page. A batch that cannot be read is an error here, never an empty answer.
       */
      const runsByIds = (runIds: ReadonlyArray<string>) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const unique = [...new Set(runIds)]
          const batches = Array.from({ length: Math.ceil(unique.length / 1000) }, (_, index) => unique.slice(index * 1000, (index + 1) * 1000))
          const found = yield* Effect.forEach(batches, batch => kernel.invoke(runsList, { runIds: batch, limit: batch.length }))

          return new Map(found.flat().map(run => [run.runId, run] as const))
        })

      /** Many known runs' summaries in one `runs.list` per thousand ids, keyed by run id; an unreadable batch reads as none. */
      const summariesOf = (runIds: ReadonlyArray<string>) => runsByIds(runIds).pipe(Effect.orElseSucceed((): ReadonlyMap<string, RunSummary> => new Map()))

      /** Each child thread's current state, read once for a batch of rows; without the threads' facts a row falls back to its run. */
      const placementsOf = (threads: ReadonlyArray<string>) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          /** None when a batch cannot be read: its rows fall back to their runs, and nothing of it is kept. */
          const read = (unique: ReadonlyArray<string>) =>
            Effect.forEach(
              Array.from({ length: Math.ceil(unique.length / 1000) }, (_, index) => unique.slice(index * 1000, (index + 1) * 1000)),
              batch => Effect.map(kernel.invoke(threadsPlacementFacts, { threads: batch }), found => found.facts),
            ).pipe(
              Effect.map(found => found.flat()),
              Effect.option,
            )
          const kept = yield* KeptPlacements.Current
          if (kept !== undefined) return yield* kept.of(threads, read)
          const found = yield* read([...new Set(threads)])

          return new Map(Option.getOrElse(found, (): ReadonlyArray<PlacementFacts> => []).map(facts => [facts.thread, facts] as const))
        })

      /** What a child's row takes from its messages: its model, the step it is on, and its last answer as one line and as text. */
      type Spoken = {
        readonly model: string | null
        readonly current: string | null
        readonly answer: { readonly line: string; readonly text: string } | null
        /** When its newest step was, null when the messages read name none. */
        readonly stepAt: number | null
      }
      const readSpoken = (asked: { readonly threadId: string; readonly settled: boolean; readonly since: number | null }) =>
        Effect.gen(function* () {
          const later = asked.since === null ? null : yield* messagesSince(asked.threadId, asked.since)
          if (later !== null) return { messages: later, complete: false }
          const messages = yield* recentMessages(asked.threadId, newest => modelIn(newest) !== null && (!asked.settled || answerIn(newest) !== null))

          return { messages, complete: true }
        })
      /**
       * What each child last said, by viewer and thread, with the newest message it was read at: messages are only added, so
       * it holds until the thread has a newer one, and a working child's next look reads only what came since. A page's watch
       * asks for every child again each time one of them moves.
       */
      const spokenOf = new Map<string, Spoken & { readonly seq: number; readonly settled: boolean }>()
      /**
       * The messages `spoken` takes that from: those since `since`, or the newest ones. Views that ask at once, with the same
       * rights and at the same newest message, share one read: a page that opens asks through its cards and its watch
       * together, before either has an answer to keep. A read that ends is not kept.
       */
      const spokenMessages = yield* Cache.make({
        lookup: (asked: {
          readonly viewer: string
          readonly threadId: string
          readonly settled: boolean
          readonly newestSeq: number
          readonly since: number | null
        }) => readSpoken(asked),
        capacity: 4096,
        timeToLive: Duration.zero,
        requireServicesAt: 'lookup',
      })
      const spoken = (input: {
        readonly threadId: string
        readonly settled: boolean
        readonly newestSeq: number | undefined
        readonly views: Effect.Effect<ReadonlyMap<string, ToolView>, never, Kernel>
      }) =>
        Effect.gen(function* () {
          const viewer = yield* SharedSubagents.viewerKey
          const key = `${viewer}\u0000${input.threadId}`
          const known = spokenOf.get(key)
          if (known !== undefined && known.seq === input.newestSeq && known.settled === input.settled) return known
          const working = known !== undefined && !known.settled && !input.settled && input.newestSeq !== undefined && known.seq < input.newestSeq
          const asked = { threadId: input.threadId, settled: input.settled, since: working ? known.seq : null }
          const { messages, complete } =
            input.newestSeq === undefined ? yield* readSpoken(asked) : yield* Cache.get(spokenMessages, { ...asked, newestSeq: input.newestSeq, viewer })
          const before = complete ? undefined : known
          const answer = input.settled ? (answerIn(messages)?.text ?? null) : null
          const read: Spoken = {
            model: modelIn(messages) ?? before?.model ?? null,
            current: input.settled ? null : (ChildOutcome.currentStep({ messages, views: yield* input.views }) ?? before?.current ?? null),
            answer: answer === null ? null : { line: oneLine(answer), text: TextKit.clip({ text: answer.trim(), max: 4_000 }) },
            stepAt: stepIn(messages) ?? before?.stepAt ?? null,
          }
          // An unreadable thread answers no message: that is asked again, never kept.
          if (input.newestSeq !== undefined && messages.length > 0) {
            spokenOf.delete(key)
            spokenOf.set(key, { ...read, seq: input.newestSeq, settled: input.settled })
            const oldest = spokenOf.size > 4096 ? spokenOf.keys().next() : undefined
            if (oldest?.done === false) spokenOf.delete(oldest.value)
          }

          return read
        })

      /** One delegation row under `parent` (null for the turn's own): the row a view draws, and nothing about its own children. */
      const childRow = (input: {
        /** A delegation row, or the same few fields a run-tree child reads from its run and thread. */
        readonly row: Pick<Row, 'run_id' | 'child_thread' | 'title' | 'task' | 'created_at'>
        readonly parent: string | null
        readonly depth: number
        readonly views: Effect.Effect<ReadonlyMap<string, ToolView>, never, Kernel>
        /** The threads' current states (`placementsOf`), read once by the caller for all its rows. */
        readonly placements: ReadonlyMap<string, PlacementFacts>
        /** The run read already, when the caller classified this row first. */
        readonly run?: Option.Option<RunSummary>
      }) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const run = input.run ?? (yield* Effect.option(kernel.invoke(runsGet, { runId: input.row.run_id })))
          const reading = ChildState.of({
            run,
            placed: input.placements.get(input.row.child_thread),
            now: yield* Clock.currentTimeMillis,
          })
          const state = reading.state
          const settled = state !== 'running'
          // `runs.retry` takes a failed run back to running; a cancelled one is final.
          const retryBlockedBy =
            state !== 'failed'
              ? null
              : reading.laterFailed
                ? 'A later turn failed: open its thread to retry it.'
                : Option.match(run, {
                    onNone: () => 'It never started, or its record was removed: ask the agent of this thread to delegate the task again.',
                    onSome: found =>
                      found.state === 'failed' ? null : 'A cancelled run cannot be retried: ask the agent of this thread to delegate the task again.',
                  })
          const { answer, current, model, stepAt } = yield* spoken({
            threadId: input.row.child_thread,
            settled,
            newestSeq: input.placements.get(input.row.child_thread)?.newestSeq,
            views: input.views,
          })

          const reason = reading.laterFailed ? 'A later turn failed' : Option.getOrNull(Option.flatMap(run, found => Option.fromNullishOr(found.reason)))
          const result =
            state === 'failed'
              ? ChildOutcome.verdict({ cancelled: !reading.laterFailed && Option.exists(run, found => found.state === 'cancelled'), error: reason })
              : answer === null
                ? null
                : answer.line
          const detail = state === 'failed' ? (reason ?? answer?.text ?? null) : (answer?.text ?? null)
          return {
            source: 'notrecode' as const,
            id: input.row.run_id,
            name: input.row.title,
            task: oneLine(input.row.task),
            state,
            result: result === '' ? null : result,
            detail: detail === null || detail.trim() === '' ? null : TextKit.clip({ text: detail.trim(), max: 4_000 }),
            // When it was delegated, whatever turn its thread runs now: rows keep their order, and its own delegations their window.
            startedAt: Option.match(run, { onNone: () => input.row.created_at, onSome: found => found.createdAt }),
            ...(reading.since === undefined ? {} : { stateSince: reading.since }),
            ...(settled || stepAt === null ? {} : { lastStepAt: stepAt }),
            finishedAt: reading.finishedAt,
            current,
            ...(reading.waitingOn === undefined ? {} : { waitingOn: reading.waitingOn }),
            ...(reading.waitDetail === undefined ? {} : { waitDetail: reading.waitDetail }),
            ...(reading.resumesItself === true ? { resumesItself: true } : {}),
            steps: [],
            model,
            threadId: input.row.child_thread,
            callId: null,
            retryBlockedBy,
            parent: input.parent,
            depth: input.depth,
          } satisfies TurnChild
        })

      /** A failed delegation its coordinator delegated again names the redo; read only when one of the rows failed. */
      const withRedos = (rows: ReadonlyArray<TurnChild>, delegated: Effect.Effect<ReadonlyArray<Facts>>) =>
        Effect.gen(function* () {
          if (!rows.some(row => row.state === 'failed' && row.source === 'notrecode')) return rows
          const redos = Redos.of(yield* delegated)

          return rows.map(row => {
            const redo = row.state === 'failed' ? redos.get(row.id) : undefined
            return redo === undefined ? row : { ...row, redoneBy: redo }
          })
        })

      /** `listed`: the turn as a run list just answered it, so it is not read again on its own. */
      type TurnAsked = Omit<typeof delegationTurnChildren.input.Type, 'threadId'> & {
        readonly until?: number | null
        readonly listed?: RunSummary
        /** Leaves out the delegations that settled, before their messages are read. */
        readonly runningOnly?: boolean
      }
      /** A turn's run, and its whole record for the few answers a list does not hold. */
      type TurnRun = { readonly turn: Option.Option<RunSummary>; readonly detail: Effect.Effect<Option.Option<typeof runsGet.output.Type>, never, Kernel> }
      /**
       * What the turns of one answer share: the thread's transcript back to the oldest of them, the tool views, their
       * delegations' runs and threads, and all the thread delegated.
       */
      type TurnsRead = {
        readonly messages: ReadonlyArray<Message>
        readonly views: typeof toolViews
        readonly runs: ReadonlyMap<string, RunSummary>
        readonly placements: ReadonlyMap<string, PlacementFacts>
        readonly siblings: Effect.Effect<ReadonlyArray<Facts>>
      }
      /** When a turn started and settled, and the delegations of that time. */
      const delegatedIn = (threadId: string, asked: TurnAsked, turn: Option.Option<RunSummary>) => {
        const started = Option.getOrNull(Option.map(turn, found => found.createdAt))
        const settled = Option.match(turn, { onNone: () => true, onSome: found => RunStates.isTerminal(found.state) })
        const until = asked.until === undefined ? (settled ? Option.getOrNull(Option.map(turn, found => found.updatedAt)) : null) : asked.until

        return rowsOfTurn({ threadId, runId: asked.runId, started, until })
      }
      const turnRows = (input: TurnAsked & TurnRun & { readonly threadId: string; readonly delegated: ReadonlyArray<Row> } & TurnsRead) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const { delegated, messages, placements: ownPlacements, runs, turn, views } = input
          const settled = Option.match(turn, { onNone: () => true, onSome: found => RunStates.isTerminal(found.state) })
          const now = yield* Clock.currentTimeMillis
          const ownRows = delegated
            .map(row => ({ row, run: Option.fromUndefinedOr(runs.get(row.run_id)) }))
            .filter(
              ({ row, run }) => input.runningOnly !== true || ChildState.of({ run, placed: ownPlacements.get(row.child_thread), now }).state === 'running',
            )
          const own = yield* Effect.forEach(ownRows, ({ row, run }) => childRow({ row, parent: null, depth: 0, views, placements: ownPlacements, run }), {
            concurrency: 4,
          }).pipe(Effect.flatMap(rows => withRedos(rows, input.siblings)))
          // One read per opened row: a row a view opened (`expand`) lists its own delegations one level in, and the ones
          // it opened list theirs, recursively. The same thread-read check runs on that child's thread, so a viewer who
          // may not read it gets no nested rows — never an error and never a row they could not open anyway.
          const drawn = new Map<string, TurnChild>(own.map(row => [row.id, row] as const))
          const nested: Array<TurnChild> = []
          const opened = new Set(input.expand ?? [])
          // A row's id is the run its child works on now, and a woken or resumed child moves it to the next run: the id a
          // view opened a moment ago still names that child, through the thread of the run it was.
          const moved = [...opened].filter(id => !drawn.has(id))
          const openedThreads = new Set(moved.length === 0 ? [] : [...(yield* summariesOf(moved)).values()].map(run => run.threadId))
          const isOpened = (row: TurnChild) => opened.has(row.id) || (row.threadId !== null && openedThreads.has(row.threadId))
          const waiting = own.filter(isOpened)
          while (waiting.length > 0) {
            const parent = waiting.shift()
            if (parent === undefined || parent.threadId === null) continue
            const parentThread = parent.threadId
            const readable = yield* kernel.invoke(threadsGet, { thread: parentThread }).pipe(
              Effect.as(true),
              Effect.orElseSucceed(() => false),
            )
            if (!readable) continue
            // All its thread delegated, whichever of its turns did: the row's run is only its latest.
            const childRows = yield* byParent(parentThread)
            const placements = yield* placementsOf(childRows.map(row => row.child_thread))
            const tasks = yield* tasksOf(childRows.map(row => row.child_thread))
            const children = yield* Effect.forEach(
              childRows,
              row =>
                childRow({
                  row: { ...row, task: tasks.get(row.child_thread) ?? '' },
                  parent: parent.id,
                  depth: Math.min(parent.depth + 1, maxTurnChildDepth),
                  views,
                  placements,
                }),
              { concurrency: 4 },
            ).pipe(Effect.flatMap(rows => withRedos(rows, Effect.succeed(childRows))))
            for (const child of children) {
              if (drawn.has(child.id)) continue
              drawn.set(child.id, child)
              nested.push(child)
              if (isOpened(child)) waiting.push(child)
            }
          }
          const cli = cliTurnChildren({
            messages,
            runId: input.runId,
            turnSettled: settled,
            turnStopped: Option.match(turn, { onNone: () => false, onSome: found => found.state === 'cancelled' || found.state === 'failed' }),
            // A CLI subagent's steps read through the tool views, read only when the turn has one.
            views: messages.some(message => message.parts.some(part => part._tag === 'Extension' && part.kind === 'agent.subagent')) ? yield* views : new Map(),
            now: yield* Clock.currentTimeMillis,
          })
          const account = cli.length === 0 ? null : yield* accountOfTurn(input)

          const named = account === null ? cli : cli.map(child => ({ ...child, account }))
          // An opened row's delegations stand right under it: its start is its latest run's, which can be after theirs.
          const under = Map.groupBy(nested, child => child.parent)
          const branch = (child: TurnChild): ReadonlyArray<TurnChild> => [child, ...inOrder(under.get(child.id) ?? [])]
          const inOrder = (rows: ReadonlyArray<TurnChild>) => rows.toSorted((a, b) => a.startedAt - b.startedAt).flatMap(branch)

          return inOrder([...own, ...named]).map(child => ({ ...child, turnRunId: input.runId }))
        }).pipe(Effect.withSpan('turn subagents list', { attributes: { thread: input.threadId, run: input.runId } }))
      /**
       * Several turns of one thread, each with its subagents, from one transcript read back to the oldest turn: read per
       * turn, a page of 50 walked a long thread 50 times over (2026-12-23), and asked 50 times each for its runs, their
       * delegations' runs and their threads (2026-12-26). The runs are read before the messages, so a
       * turn that settles in between reads as still running and never as one whose subagent got no answer.
       */
      const childrenOfTurns = (threadId: string, asked: ReadonlyArray<TurnAsked>) =>
        Effect.gen(function* () {
          if (asked.length === 0) return []
          const kernel = yield* Kernel
          const unlisted = asked.filter(each => each.listed === undefined).map(each => each.runId)
          const summaries = yield* summariesOf(unlisted)
          const turns = yield* Effect.forEach(
            asked,
            each => {
              const turn = Option.fromUndefinedOr(each.listed ?? summaries.get(each.runId))
              return Effect.map(delegatedIn(threadId, each, turn), delegated => ({
                ...each,
                turn,
                delegated,
                detail: Effect.option(kernel.invoke(runsGet, { runId: each.runId })),
              }))
            },
            { concurrency: 4 },
          )
          const rows = turns.flatMap(each => each.delegated)
          const runs = yield* summariesOf(rows.map(row => row.run_id))
          const placements = yield* placementsOf(rows.map(row => row.child_thread))
          const siblings = yield* Effect.cached(byParent(threadId).pipe(Effect.orElseSucceed((): ReadonlyArray<Facts> => [])))
          // A run the journal no longer holds has no start, so its messages may sit anywhere back.
          const oldest = Math.min(...turns.map(each => Option.match(each.turn, { onNone: () => 0, onSome: run => run.createdAt })))
          // The messages only tell the turns' CLI subagents; delegations have their own table.
          const messages = (yield* cliSubagents.none(threadId, oldest)) ? [] : yield* turnMessages(threadId, oldest)
          const views = yield* Effect.cached(toolViews)

          // Newest first: a turn takes the messages back to its own start, never the older turns' ones.
          const since = (at: number) => messages.slice(0, messages.findLastIndex(message => message.at >= at) + 1)

          return yield* Effect.forEach(
            turns,
            each =>
              turnRows({
                ...each,
                threadId,
                messages: since(Option.match(each.turn, { onNone: () => 0, onSome: run => run.createdAt })),
                views,
                runs,
                placements,
                siblings,
              }),
            { concurrency: 4 },
          )
        })
      const turnChildren = ({ threadId, ...asked }: typeof delegationTurnChildren.input.Type) =>
        Effect.map(childrenOfTurns(threadId, [asked]), turns => turns.flat())

      /**
       * The account a CLI turn ran as, by display name: its result names it once settled, its input before (a picked
       * account, else the session's); the name comes from the accounts plugin when one is loaded, else the id stays.
       */
      const accountOfTurn = (run: TurnRun) =>
        Effect.gen(function* () {
          const summarized = Option.getOrUndefined(run.turn)?.agent?.account
          const id =
            summarized ??
            Option.getOrNull(
              Option.flatMap(yield* run.detail, detail =>
                Option.orElse(
                  Option.flatMap(decodeTurnAccount(detail.output), each => Option.fromNullishOr(each.account)),
                  () => Option.flatMap(decodeTurnAccount(detail.input), each => Option.fromNullishOr(each.account ?? each.sessionAccount)),
                ),
              ),
            )
          if (id === null) return null
          const kernel = yield* Kernel
          const listed = yield* kernel.invokeEncoded('accounts.list', {}).pipe(
            Effect.map(decodeAccountNames),
            Effect.orElseSucceed(() => Option.none()),
          )

          return Option.match(listed, { onNone: () => id, onSome: views => views.find(view => view.account.id === id)?.account.displayName ?? id })
        })

      /**
       * Each thread's latest turn while it runs, with its subagents (`turnChildren`): the thread list's child rows. A
       * turn is any run `agent.run` starts, the native loop's or an external runtime's, read from the run kinds so a
       * runtime loaded later counts without this plugin naming it.
       */
      /** How many of a thread's latest turns are read for subagents still running: a background one outlives its turn. */
      const recentTurns = 6
      /** The kinds of a turn: any run `agent.run` starts, so a runtime loaded later counts. */
      const turnKinds = Effect.gen(function* () {
        const kernel = yield* Kernel

        return (yield* kernel.invoke(runsKinds, {})).filter(kind => kind.startOperation === 'agent.run').map(kind => kind.kind)
      })
      /** A thread's latest turns, newest first. */
      const recentTurnsOf = (threadId: string) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel

          return yield* kernel.invoke(runsList, { kinds: yield* turnKinds, threadId, limit: recentTurns })
        })
      /** The newest `recentTurns` runs of each of these threads that the filter keeps, in one list for all of them. */
      const newestOfThreads = (threadIds: ReadonlyArray<string>, filter: Pick<typeof runsList.input.Type, 'kinds' | 'states'>) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const runs = yield* kernel.invoke(runsList, { ...filter, threadIds, perThread: recentTurns, limit: threadIds.length * recentTurns })

          return Map.groupBy(runs, run => run.threadId)
        })
      /** The CLI subagents a thread's recent turns started, running and settled, each with the thread it is mirrored into. */
      // The page's facts poll reads this for every mirrored row: one transcript read back to the oldest recent turn serves
      // every turn, and each turn's state comes from the list, never a runs.get or a delegation row's own reads.
      const mirroredSubagents = (threadId: string) =>
        Effect.gen(function* () {
          const lastStarted = yield* cliSubagents.last(threadId)
          if (lastStarted === -Infinity) return []
          const turns = yield* recentTurnsOf(threadId)
          const oldest = turns.at(-1)
          if (oldest === undefined || lastStarted < oldest.createdAt) return []
          const messages = yield* turnMessages(threadId, oldest.createdAt)
          const views = messages.some(message => message.parts.some(part => part._tag === 'Extension' && part.kind === 'agent.subagent'))
            ? yield* toolViews
            : new Map<string, ToolView>()
          const now = yield* Clock.currentTimeMillis

          return turns
            .flatMap(turn =>
              cliTurnChildren({
                messages,
                runId: turn.runId,
                turnSettled: RunStates.isTerminal(turn.state),
                turnStopped: turn.state === 'cancelled' || turn.state === 'failed',
                views,
                now,
              }),
            )
            .filter(child => child.threadId !== null)
        })
      /** The run states a parent is still at work in: a fan-out parks (`waiting`) on its children's settles. */
      const unsettled = ['queued', 'running', 'waitingApproval', 'waiting', 'paused'] as const
      /**
       * The run tree's children of a thread's unsettled runs that live on another thread, whoever started them (a swarm's
       * tasks under its `swarm.run`, a fan-out's children under its turn): every one while its parent works, as the latest
       * turn's own rows are. One `runs.children` per unsettled run (`parents`); `skip` names the runs the delegation table
       * already drew, so their rows are not read twice.
       */
      const runTreeChildren = (threadId: string, parents: ReadonlyArray<RunSummary>, skip: ReadonlySet<string>) =>
        Effect.gen(function* () {
          if (parents.length === 0) return { parent: null, rows: [] }
          const kernel = yield* Kernel
          const trees = yield* Effect.forEach(
            parents,
            parent =>
              Effect.map(kernel.invoke(runsChildren, { runId: parent.runId }), children =>
                children.flatMap(child =>
                  child.depth !== 1 || child.threadId === null || child.threadId === threadId || skip.has(child.runId)
                    ? []
                    : [{ parent: parent.runId, child, childThread: child.threadId }],
                ),
              ),
            { concurrency: 2 },
          )
          const views = yield* Effect.cached(toolViews)
          const placements = yield* placementsOf(trees.flat().map(tree => tree.childThread))
          const rows = yield* Effect.forEach(
            trees.flat(),
            ({ parent, child, childThread }) =>
              Effect.gen(function* () {
                // The child's own thread names it: a fan-out titles each child's thread with its task.
                const title = yield* kernel.invoke(threadsGet, { thread: childThread }).pipe(
                  Effect.map(thread => thread.title),
                  Effect.orElseSucceed(() => child.runId),
                )
                const row = { run_id: child.runId, child_thread: childThread, title, task: title, created_at: child.createdAt }
                const drawn = yield* childRow({ row, parent: null, depth: 0, views, placements, run: Option.some(child) })

                return { ...drawn, model: drawn.model ?? child.agent?.model ?? null, turnRunId: parent }
              }),
            { concurrency: 4 },
          )

          return { parent: parents[0]?.runId ?? null, rows }
        })
      const running = (input: typeof delegationRunning.input.Type) =>
        Effect.gen(function* () {
          const threads = [...new Set(input.threads)]
          if (threads.length === 0) return []
          // Two lists for all the threads: the branch map asks for every resting workspace at once, and read one by one its
          // 60 threads cost some 160 `runs.get` and 120 `runs.list`, a stopped server for 0.7 s on average (2026-12-26).
          const recentTurnsByThread = yield* newestOfThreads(threads, { kinds: yield* turnKinds })
          const unsettledByThread = yield* newestOfThreads(threads, { states: [...unsettled] })
          const rows = yield* Effect.forEach(
            threads,
            threadId =>
              Effect.gen(function* () {
                const recent = recentTurnsByThread.get(threadId) ?? []
                const parents = unsettledByThread.get(threadId) ?? []
                const turn = recent[0]
                if (turn === undefined) {
                  const tree = yield* runTreeChildren(threadId, parents, new Set())
                  return tree.parent === null || tree.rows.length === 0 ? [] : [{ threadId, runId: tree.parent, children: tree.rows }]
                }
                // A CLI's background subagent outlives the turn that started it (owner 2026-12-12: the row listed none while
                // three ran, started by earlier turns): every recent turn's still-running children count, and the latest
                // turn's settled ones too while it runs.
                const read = yield* childrenOfTurns(
                  threadId,
                  recent.map((each, index) => ({
                    runId: each.runId,
                    listed: each,
                    until: index === 0 ? null : (recent[index - 1]?.createdAt ?? null),
                    runningOnly: index > 0 || RunStates.isTerminal(turn.state),
                  })),
                )
                const perTurn = read.map((children, index) =>
                  index === 0 && !RunStates.isTerminal(turn.state) ? children : children.filter(child => child.state === 'running'),
                )

                // Children the run tree holds that no delegation row names: a swarm's tasks, any fan-out's children.
                const tree = yield* runTreeChildren(
                  threadId,
                  parents,
                  new Set(perTurn.flat().flatMap(child => (child.source === 'notrecode' ? [child.id] : []))),
                )
                // A warm CLI session replays an earlier Agent call stamped with a later run, so the same subagent call sits
                // in several recent turns: each child is listed once, as the newest turn that read it.
                const seen = new Set<string>()
                const children = [...perTurn.flat(), ...tree.rows]
                  .filter(child => {
                    const key = `${child.source}:${child.id}`
                    if (seen.has(key)) return false
                    seen.add(key)
                    return true
                  })
                  .toSorted((a, b) => Number(b.state === 'running') - Number(a.state === 'running') || a.startedAt - b.startedAt)

                return children.length === 0 ? [] : [{ threadId, runId: turn.runId, children }]
              }),
            { concurrency: 4 },
          )

          return rows.flat()
        }).pipe(
          Effect.mapError(error => (error._tag === 'DelegationFailure' ? error : failure('reading the running turns')(error))),
          Effect.withSpan('running subagents read', { attributes: { threads: input.threads.length } }),
        )

      /** How many settled subagents a thread's card and expanded list keep: the recent ones, never a whole history. */
      const recentSettled = 25
      /** Finished children's rows by viewer and run, oldest first; bounded so a long-lived serve cannot grow it forever. */
      const finishedChildren = new Map<string, TurnChild>()
      const rememberFinished = (key: string, child: TurnChild) => {
        finishedChildren.set(key, child)
        if (finishedChildren.size <= 4096) return
        const oldest = finishedChildren.keys().next()
        if (!oldest.done) finishedChildren.delete(oldest.value)
      }
      /**
       * The children's runs that ended for good, by viewer and coordinator: a completed or cancelled run never goes on, so
       * a look reads only the runs that still can (525 children, 416 of them ended for good, 2026-12-25). A failed run can
       * be retried and is read each time. Whether the child works again is its thread's to say, read on every look. Gone
       * once nobody looked at the coordinator for ten minutes.
       */
      const endedRuns = yield* RcMap.make({
        lookup: (_viewerAndCoordinator: string) => Effect.sync(() => new Map<string, RunSummary>()),
        idleTimeToLive: '10 minutes',
      })
      /**
       * One thread's subagents for its card and its expanded list: the ones still working first (in start order), then
       * the recent settled ones, newest end first. Every delegation its coordinator recorded — whether it ran inside a
       * turn or outside one — plus a CLI's own Agent calls from the thread's newest 1 000 messages, deduplicated by id.
       * Bounded so a long CLI thread cannot make the card's read slow enough to drop it: the card stays there while the
       * thread has children.
       */
      const readThreadSubagents = (threadId: string) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const viewer = yield* SharedSubagents.viewerKey
          const finishedKey = (runId: string) => `${viewer}\u0000${runId}`
          const views = yield* Effect.cached(toolViews)
          // Delegations: classified once by their threads' current state, every live one kept and the recent settled ones
          // capped. A finished child's row is read once per viewer and kept until its thread moves again.
          const rows = yield* byParent(threadId)
          const placements = yield* placementsOf(rows.map(row => row.child_thread))
          const now = yield* Clock.currentTimeMillis
          const knownOf = (row: Facts) => {
            const known = finishedChildren.get(finishedKey(row.run_id))
            return known !== undefined && ChildState.settledSince({ finishedAt: known.finishedAt, placed: placements.get(row.child_thread) }) ? known : null
          }
          const ended = yield* RcMap.get(endedRuns, `${viewer}\u0000${threadId}`)
          const read = yield* summariesOf(rows.flatMap(row => (knownOf(row) === null && !ended.has(row.run_id) ? [row.run_id] : [])))
          for (const run of read.values()) if (run.state === 'completed' || run.state === 'cancelled') ended.set(run.runId, run)
          const states = rows.map(row => {
            const known = knownOf(row)
            const run = known === null ? Option.fromUndefinedOr(read.get(row.run_id) ?? ended.get(row.run_id)) : Option.none<RunSummary>()
            return { row, run, known, reading: ChildState.of({ run, placed: placements.get(row.child_thread), now }) }
          })
          const isActive = (state: (typeof states)[number]) => state.known === null && state.reading.state === 'running'
          const endedAt = (state: (typeof states)[number]) => state.known?.finishedAt ?? state.reading.finishedAt ?? 0
          const activeRows = states.filter(isActive)
          const allSettledRows = states.filter(state => !isActive(state))
          const settledRows = allSettledRows.toSorted((a, b) => endedAt(b) - endedAt(a) || a.row.created_at - b.row.created_at).slice(0, recentSettled)
          const tasks = yield* tasksOf([...activeRows, ...settledRows].flatMap(({ row, known }) => (known === null ? [row.child_thread] : [])))
          const withTask = (row: Facts) => ({ ...row, task: tasks.get(row.child_thread) ?? '' })
          const delegatedActive = yield* Effect.forEach(
            activeRows,
            ({ row, run }) => childRow({ row: withTask(row), parent: null, depth: 0, views, placements, run }),
            {
              concurrency: 6,
            },
          )
          const delegatedSettled = yield* Effect.forEach(
            settledRows,
            ({ row, run, known }): Effect.Effect<TurnChild, never, Kernel> =>
              known !== null
                ? Effect.succeed(known)
                : childRow({ row: withTask(row), parent: null, depth: 0, views, placements, run }).pipe(
                    Effect.tap(child =>
                      Effect.sync(() => {
                        if (child.state === 'finished' || Option.exists(run, detail => detail.state === 'cancelled'))
                          rememberFinished(finishedKey(row.run_id), child)
                      }),
                    ),
                  ),
            { concurrency: 6 },
          )
          // CLI subagents: the newest messages only, never a long thread's whole transcript, and none of them when no
          // message there started one: most threads never do, and the 1,000 messages weigh 1.4 MB on average (2026-12-24).
          const started = (yield* cliSubagents.none(threadId))
            ? { messages: [] }
            : yield* kernel
                .invoke(messagesList, { thread: threadId, extension: 'agent.subagent', within: 1_000, order: 'desc', limit: 1 })
                .pipe(Effect.orElseSucceed(() => ({ messages: [] })))
          const messages = started.messages.length === 0 ? [] : yield* turnMessages(threadId, 0, 2)
          const launching = CallSubagents.launchingRuns(messages).slice(0, 8)
          const cli = yield* Effect.gen(function* () {
            if (launching.length === 0) return []
            const map = yield* views
            const turns = yield* summariesOf(launching)

            return launching.flatMap(runId => {
              const run = Option.fromUndefinedOr(turns.get(runId))
              return cliTurnChildren({
                messages,
                runId,
                turnSettled: Option.match(run, { onNone: () => true, onSome: detail => RunStates.isTerminal(detail.state) }),
                turnStopped: Option.exists(run, detail => detail.state === 'cancelled' || detail.state === 'failed'),
                views: map,
                now,
              }).filter(child => child.parent === null)
            })
          })
          const byId = new Map<string, TurnChild>()
          for (const child of [...delegatedActive, ...delegatedSettled, ...cli]) if (!byId.has(child.id)) byId.set(child.id, child)
          const all = [...byId.values()]
          const active = all.filter(child => child.state === 'running').toSorted((a, b) => a.startedAt - b.startedAt)
          const settledAll = all.filter(child => child.state !== 'running').toSorted((a, b) => (b.finishedAt ?? b.startedAt) - (a.finishedAt ?? a.startedAt))
          // Every settled child is counted, though only the recent ones are listed (owner 2026-12-20: 51 read "25 finished").
          const listed = new Set(delegatedSettled.map(child => child.id))
          const settledCount = allSettledRows.length + settledAll.filter(child => !listed.has(child.id)).length

          return { active, settled: settledAll.slice(0, recentSettled), settledCount }
        }).pipe(Effect.scoped)
      /**
       * Concurrent reads of one thread by callers with the same rights share a single read (the card, its expanded list and
       * `ui.contextCards` all ask at once on every change); a read that ends is not kept, so the next call is fresh.
       */
      const inFlight = yield* Cache.make({
        lookup: (key: string) => readThreadSubagents(key.slice(key.indexOf('\u0000') + 1)),
        capacity: 256,
        timeToLive: Duration.zero,
        requireServicesAt: 'lookup',
      })
      const threadSubagents = (threadId: string) =>
        Effect.gen(function* () {
          const reader = (yield* KeptPlacements.Current) === undefined ? 'fresh' : 'watch'

          return yield* Cache.get(inFlight, `${reader} ${yield* SharedSubagents.viewerKey}\u0000${threadId}`)
        })

      /** One thread's answer for its card, its expanded list and its row's running lines. */
      const threadSubagentsAnswer = (threadId: string) =>
        threadSubagents(threadId).pipe(
          Effect.mapError(error => (error._tag === 'DelegationFailure' ? error : failure('reading the running turns')(error))),
          Effect.map(({ active, settled, settledCount }) => {
            const listed = (child: TurnChild) => ({
              ...child,
              openKind: 'thread' as const,
              openThreadId: child.threadId ?? threadId,
              mark: child.state === 'running' ? ('running' as const) : child.state === 'failed' ? ('failed' as const) : ('passed' as const),
              modelName: child.model === null ? null : child.model.slice(child.model.lastIndexOf('/') + 1),
              since: child.state === 'running' ? SubagentLabels.since(child) : null,
            })
            const rows = [...active, ...settled].map(listed)
            // A child parked on a wake, a person or its background jobs is live but does not work.
            const waitingCount = active.filter(child => child.waitingOn !== undefined).length
            const runningCount = active.length - waitingCount
            const finished = Math.max(settled.length, settledCount)
            return {
              rows,
              count: rows.length,
              running: runningCount,
              waiting: waitingCount,
              finished,
              runningText: [runningCount === 0 ? '' : `${runningCount} running`, waitingCount === 0 ? '' : `${waitingCount} waiting`]
                .filter(Boolean)
                .join(' · '),
              finishedText: finished === 0 ? '' : `${String(finished)} finished`,
            }
          }),
        )

      /**
       * Several threads' answers, live, for a page's whole thread list (S9: one subscription instead of a read, a run
       * watch, a message watch and a poll per row). A thread reads again when it or one of its children changes (a message
       * republishes its thread) or a run of a child starts, parks or ends, listed or not (a child past the recent settled
       * ones that a message woke), when any run does while it has live subagents, and every 30 s while one is live (a CLI
       * subagent that settles quietly). An answer goes out only when it differs from the last one sent. The pages of one
       * viewer share the reads (`SharedSubagents`); a feed that ends is followed again, as the reader outlives a page.
       */
      const subagentsMoves = (followed: Followed<typeof delegationThreadSubagents.output.Type>, placements: KeptPlacementsShape) =>
        Stream.unwrap(
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const touched = (changed: ReadonlySet<string>) =>
              followed
                .threads()
                .filter(threadId => changed.has(threadId) || (followed.answer(threadId)?.rows.some(row => changed.has(row.openThreadId)) ?? false))
            const busy = () => followed.threads().filter(threadId => followed.answer(threadId)?.rows.some(row => row.state === 'running') ?? false)
            const upserted = kernel.stream(threadsWatch, { limit: 0 }).pipe(
              // The feed fell behind and lists again, without a word on what moved meanwhile.
              Stream.tap(event => Effect.sync(() => (event._tag === 'Gone' ? placements.forgetAll() : undefined))),
              Stream.filterMap(event => (event._tag === 'Upserted' ? Result.succeed(event.thread.id) : Result.failVoid)),
              Stream.catchCause(() => Stream.empty),
              Stream.repeat(Schedule.spaced('30 seconds')),
            )
            const settling = kernel.stream(runsWatch, { fromNow: true }).pipe(
              Stream.filter(entry => entry.event._tag === 'Lifecycle'),
              Stream.tap(entry => Effect.sync(() => movedRuns.add(entry.runId))),
              Stream.as(null),
              Stream.catchCause(() => Stream.empty),
              Stream.repeat(Schedule.spaced('30 seconds')),
            )
            /** The followed threads whose own child moved: by the threads that changed and those of the runs that did. */
            const parentsOf = (ids: ReadonlySet<string>, runIds: ReadonlyArray<string>) =>
              Effect.gen(function* () {
                const moved = yield* summariesOf(runIds)
                // A run nobody can name may be any child's.
                if (runIds.some(runId => !moved.has(runId))) placements.forgetAll()
                const children = [...new Set([...ids, ...[...moved.values()].flatMap(run => (run.threadId === null ? [] : [run.threadId]))])]
                placements.forget(children)
                if (children.length === 0) return []
                const parents = yield* sql<{ readonly parent_thread: string }>`
                  SELECT DISTINCT parent_thread FROM delegations WHERE ${sql.in('child_thread', children)}`

                return parents.map(row => row.parent_thread).filter(parent => followed.threads().includes(parent))
              }).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))
            const movedRuns = new Set<string>()
            const changed = new Set<string>()
            const settled = { since: false }
            // The first tick comes at once, when everything was just read.
            const every30Seconds = Stream.tick('30 seconds').pipe(Stream.drop(1), Stream.as(null))
            const noted = Stream.mergeAll([upserted, settling, every30Seconds], { concurrency: 'unbounded' }).pipe(
              Stream.tap(id =>
                Effect.sync(() => {
                  if (id === null) settled.since = true
                  else changed.add(id)
                }),
              ),
              Stream.drain,
            )
            // A flush on its own clock: a group that waits for the next change to close would hold a child's end until then.
            const flushes = Stream.tick('2 seconds').pipe(
              Stream.mapEffect(() => {
                const due = new Set(touched(changed))
                if (settled.since) {
                  placements.forgetAll()
                  for (const threadId of busy()) due.add(threadId)
                }
                const ids = new Set(changed)
                const runIds = [...movedRuns]
                changed.clear()
                movedRuns.clear()
                settled.since = false

                return Effect.map(parentsOf(ids, runIds), parents => [...new Set([...due, ...parents])])
              }),
            )

            return Stream.merge(flushes, noted)
          }),
          // Once nobody follows, nothing says what moves.
        ).pipe(Stream.ensuring(Effect.sync(placements.forgetAll)))
      const subagents = yield* SharedSubagents.make({
        memory: KeptPlacements.make,
        read: (threadId: string, placements) => threadSubagentsAnswer(threadId).pipe(Effect.option, Effect.provideService(KeptPlacements.Current, placements)),
        moves: subagentsMoves,
      })

      /**
       * The subagent calls of a thread's newest 1 000 messages, as their timeline rows read them: an older call's row keeps
       * its title and reads no state, as a page that loaded that far back is rare and a read of the whole history is not.
       */
      const callSubagents = (input: typeof delegationCallSubagents.input.Type) =>
        Effect.gen(function* () {
          const messages = yield* turnMessages(input.threadId, 0, 2)
          const states = yield* summariesOf(CallSubagents.launchingRuns(messages))
          const stateOf = (runId: string) => Option.map(Option.fromNullishOr(states.get(runId)), run => run.state)
          const now = yield* Clock.currentTimeMillis

          return {
            calls: CallSubagents.of({
              messages,
              settled: runId => Option.match(stateOf(runId), { onNone: () => true, onSome: RunStates.isTerminal }),
              stopped: runId => Option.exists(stateOf(runId), state => state === 'cancelled' || state === 'failed'),
              now,
            }),
          }
        }).pipe(Effect.withSpan('subagent calls read', { attributes: { thread: input.threadId } }))

      /**
       * Takes a child no run ever started for out of its batch's report trigger: the trigger watched a run that will never
       * settle, so its started siblings never reported together (#63). Siblings that all settled report now, in one
       * message; otherwise the trigger watches only theirs. Its row keeps `reported_at` null with no trigger, which
       * `agent.delegate` does not count as open.
       */
      const leaveBatch = (row: Facts) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const triggerId = row.trigger_id
          yield* sql`UPDATE delegations SET trigger_id = NULL WHERE child_thread = ${row.child_thread}`.pipe(Effect.mapError(storage('record stalled')))
          if (triggerId === null) return
          const siblings = (yield* byParent(row.parent_thread)).filter(each => each.trigger_id === triggerId && each.reported_at === null)
          if (siblings.length === 0) return yield* Effect.ignore(kernel.invoke(triggersDisable, { id: triggerId }))
          const states = yield* Effect.forEach(siblings, each => Effect.option(kernel.invoke(runsGet, { runId: each.run_id })))
          if (states.every(state => Option.isSome(state) && RunStates.isTerminal(state.value.state)))
            return yield* report({ parentThreadId: row.parent_thread, runIds: siblings.map(each => each.run_id) })
          const trigger = yield* kernel.invoke(triggersGet, { id: triggerId })
          const all =
            typeof trigger.source.config === 'object' &&
            trigger.source.config !== null &&
            'all' in trigger.source.config &&
            trigger.source.config['all'] === true
          if (all)
            yield* kernel
              .invoke(triggersUpdate, {
                id: triggerId,
                ...reportTrigger({ parentId: row.parent_thread, watched: siblings.map(each => each.run_id), each: false }),
              })
              .pipe(Effect.mapError(failure('triggers.update')))
        })

      /**
       * A child no run works for and nothing is due to wake (a turn parked on an event nobody sends, a report trigger that
       * never fired) for `stalledMinutes`: a settled child is reported as usual, any other is reported once as stalled and
       * its coordinator woken, so a coordinator never sleeps on a child that will not report (2026-12-17).
       */
      const sweepStalled = Effect.gen(function* () {
        const kernel = yield* Kernel
        const now = yield* Clock.currentTimeMillis
        const open = yield* Effect.flatMap(
          sql`SELECT ${sql.literal(factColumns)} FROM delegations WHERE reported_at IS NULL AND stalled_at IS NULL ORDER BY created_at, child_thread`,
          decodeFacts,
        ).pipe(Effect.mapError(storage('read delegations')))
        // A child no run ever started for goes first: dropping it from its batch's trigger reports its settled siblings
        // together, before this sweep would report each of them on its own (#63).
        const listed = yield* Effect.forEach(open, row =>
          kernel.invoke(runsList, { threadId: row.child_thread, limit: 20 }).pipe(
            Effect.map(runs => ({ row, runs })),
            Effect.catchCause(cause =>
              Effect.as(Effect.logWarning('delegation: a stalled child was not reported', { child: row.child_thread, cause }), undefined),
            ),
          ),
        )
        yield* Effect.forEach(
          listed.filter(entry => entry !== undefined).toSorted((a, b) => Number(a.runs.length > 0) - Number(b.runs.length > 0)),
          ({ row, runs }) =>
            Effect.gen(function* () {
              const due = runs.some(
                run =>
                  run.state === 'queued' ||
                  run.state === 'running' ||
                  run.state === 'waitingApproval' ||
                  (run.state === 'waiting' && run.pendingWait !== null && run.pendingWait.until !== null),
              )
              const idleSince = Math.max(row.created_at, ...runs.map(run => run.updatedAt))
              if (due || now - idleSince < stalledMillis) return
              // Nobody waits on an archived child (2026-12-19): closed for good, silently.
              const child = yield* kernel.invoke(threadsGet, { thread: row.child_thread })
              if (child.archivedAt !== null) {
                yield* sql`UPDATE delegations SET stalled_at = ${now} WHERE child_thread = ${row.child_thread}`.pipe(Effect.mapError(storage('record stalled')))
                return
              }
              const own = runs.find(run => run.runId === row.run_id)
              if (own !== undefined && RunStates.isTerminal(own.state)) {
                yield* report({ parentThreadId: row.parent_thread, runIds: [row.run_id] })
                return
              }
              const latest = own ?? runs[0]
              const minutes = Math.round((now - idleSince) / 60_000)
              // A child no run ever started for (a delegate that failed part-way, a process that exited mid-stagger, a
              // runtime that accepted the task and never ran it) is told once as such: its coordinator waited on it with
              // nothing to come (2026-12-20). It leaves its batch's trigger and no longer holds a `maxChildren` slot (#63).
              const state = latest === undefined ? 'never started' : 'stalled'
              const why = latest === undefined ? `no run in ${minutes} min` : (latest.pendingWait?.reason?.label ?? `${latest.kind} ${latest.state}`)
              const text = `Subagent ${state}:\n\n### ${row.title} — ${state} (${latest === undefined ? why : `${why}, idle ${minutes} min`})\nthread ${row.child_thread}\n\n${((yield* lastResult(row.child_thread)) ?? '(no answer)').slice(0, 2_000)}`
              const results: DelegationResults = {
                children: [{ threadId: row.child_thread, runId: row.run_id, title: row.title, state, text: '', reason: why }],
                resumed: [],
                ...(row.parent_run === null ? {} : { turnRunId: row.parent_run }),
              }
              // Claimed before it is posted: every server on this database sweeps the same rows.
              const claimed = yield* sql`UPDATE delegations SET stalled_at = ${now}
                WHERE child_thread = ${row.child_thread} AND stalled_at IS NULL AND reported_at IS NULL RETURNING child_thread`.pipe(
                Effect.mapError(storage('record stalled')),
              )
              if (claimed.length === 0) return
              const posted = yield* deliver({ thread: row.parent_thread, text, results }).pipe(
                // Nothing was posted, so the next sweep may try again.
                Effect.onError(() =>
                  Effect.ignore(sql`UPDATE delegations SET stalled_at = NULL WHERE child_thread = ${row.child_thread} AND stalled_at = ${now}`),
                ),
              )
              if (latest === undefined) yield* leaveBatch(row)
              yield* wakeReader({ thread: posted.thread, text, results })
            }).pipe(Effect.catchCause(cause => Effect.logWarning('delegation: a stalled child was not reported', { child: row.child_thread, cause }))),
          { discard: true },
        )
      }).pipe(Effect.withSpan('delegation stalled sweep'))
      const lifetime = yield* HostLifetime
      const spent = new SpentSweep({
        sql,
        stagger,
        handedOver: SweepOwner.handedOver(lifetime),
        reportTrigger,
        deliver,
        wakeReader,
        goesOnWith: options.goesOnWith ?? [],
      })
      /**
       * A child whose turn stopped on a spend or a rate limit is started again once the limit resets, or at once when its
       * agent has a CLI account with room (owner, 2026-12-20):
       * the 14-day audit found five threads whose work never landed, one of them failed on a weekly plan that reset with
       * nobody looking again. `runs.retry` replays the message the failed turn already holds, which an external CLI
       * refuses, so the way back is a new message on the child's own thread and a fresh turn that reports as any child's
       * does. The row keeps the failure it answered: a child is started again once, never over a cancelled turn, never on
       * an account a person turned off.
       */
      const resumeLimited = Effect.gen(function* () {
        const kernel = yield* Kernel
        const invocation = yield* CurrentInvocation
        const now = yield* Clock.currentTimeMillis
        const rows = yield* Effect.flatMap(
          sql`SELECT child_thread, parent_thread, agent, limit_resumed_run, title, trigger_id, run_id, reported_at, spent_stop, spent_moved_run FROM delegations
            WHERE resolved_at IS NULL ORDER BY created_at, child_thread`,
          decodeLimitRows,
        ).pipe(Effect.mapError(storage('read delegations')))
        if (rows.length === 0) return
        const turnKinds = yield* TurnRuns.kindsOf(kernel)
        const turns = yield* TurnRuns.latestOfFailed({
          threads: rows.map(row => row.child_thread),
          turnKinds,
          always: rows.flatMap(row => (row.limit_resumed_run === null ? [] : [row.child_thread])),
          // Most children that ever failed did so on something no wait fixes: their turns are not read every minute.
          worth: SettledTurn.stoppedOnLimit,
        })
        const moved = yield* spent
          .sweep({ rows, turns, turnKinds })
          .pipe(
            Effect.catchCause(cause =>
              Effect.as(Effect.logWarning('delegation: children stopped by a spent limit were not looked at', { cause }), new Set<string>()),
            ),
          )
        const waitsForLimit = (row: (typeof rows)[number]) => {
          const latest = turns.get(row.child_thread)
          return latest !== undefined && row.limit_resumed_run === null && SettledTurn.stoppedOnLimit(latest)
        }
        // A turn a person or the fleet routed reads its account here; a kernel without ai-accounts skips neither. Nearly every
        // sweep finds no child that waits for a limit, so the accounts are read for one that does, not every minute.
        const accounts: ReadonlyArray<AccountLimit> = !rows.some(waitsForLimit)
          ? []
          : yield* kernel.invokeEncoded('accounts.list', {}).pipe(
              Effect.map(views =>
                Option.match(decodeAccountLimits(views), {
                  onNone: (): ReadonlyArray<AccountLimit> => [],
                  onSome: listed =>
                    listed.map(view => ({ id: view.account.id, enabled: view.account.enabled ?? true, exhaustedUntil: view.quota?.exhaustedUntil ?? null })),
                }),
              ),
              Effect.orElseSucceed((): ReadonlyArray<AccountLimit> => []),
            )
        yield* Effect.forEach(
          rows,
          row =>
            Effect.gen(function* () {
              const latest = turns.get(row.child_thread)
              if (latest === undefined || moved.has(row.child_thread)) return
              // Its own work succeeded since the resume, so a later limit failure may be started again.
              if (latest.state === 'completed') {
                if (row.limit_resumed_run === null) return
                yield* sql`UPDATE delegations SET limit_resumed_run = NULL WHERE child_thread = ${row.child_thread}`.pipe(
                  Effect.mapError(storage('clear limit resume')),
                )
                return
              }
              // Settled without the run's own record: not a limit, or a failure a resume already answered.
              if (!waitsForLimit(row)) return
              const detail = yield* Effect.option(kernel.invoke(runsGet, { runId: latest.runId }))
              const ran = Option.getOrUndefined(Option.flatMap(detail, found => decodeRunAccount(found.input)))
              const runAccount = ran?.account ?? ran?.route?.account ?? ran?.execution?.account ?? null
              const verdict = limitResumeOf({
                failedRun: latest.runId,
                state: latest.state,
                reason: latest.reason,
                failedAt: latest.updatedAt,
                afterMillis: limitResumeAfterMillis,
                runAccount,
                accounts,
                answeredRun: row.limit_resumed_run,
              })
              if (verdict._tag === 'skip') return
              // Before the reset, only an agent whose next turn moves to a CLI with room starts now (work item v7k3h8mq).
              const elsewhere = now < verdict.resumeAt
              // A child moved to another CLI since it was delegated goes on with the one that ran last.
              const external = latest.kind.startsWith(SpentChildren.externalKind) ? latest.kind.slice(SpentChildren.externalKind.length) : null
              const agent = external !== null && row.agent !== null && turnKinds.has(`${SpentChildren.externalKind}${row.agent}`) ? external : row.agent
              if (elsewhere) {
                const move = yield* kernel
                  .invokeEncoded('agent.cliFallback', { threadId: row.child_thread, ...(agent === null ? {} : { agent }) })
                  .pipe(Effect.orElseSucceed(() => null))
                if (move === null) return
              }
              // Nobody waits on an archived child, as for a stalled one: closed for good.
              const child = yield* kernel.invoke(threadsGet, { thread: row.child_thread })
              if (child.archivedAt !== null) return
              // Read before the claim, so a read that fails leaves the row for the next sweep.
              const first = (yield* tasksOf([row.child_thread])).get(row.child_thread)
              if (first === undefined) return
              const order = yield* lastOrder({ thread: row.child_thread, agent: ran?.agent ?? agent ?? undefined })
              const task = Option.getOrElse(order, () => first)
              // A server that handed its port over starts no run: its claim would hide the child from the next one.
              if (yield* SweepOwner.handedOver(lifetime)) return
              // Claimed before anything starts: every server on this database sweeps the same rows, and only the one whose
              // write still finds the row as it read it starts the child.
              const claimed = yield* sql`UPDATE delegations SET limit_resumed_run = ${latest.runId}
                WHERE child_thread = ${row.child_thread} AND limit_resumed_run IS ${row.limit_resumed_run} RETURNING child_thread`.pipe(
                Effect.mapError(storage('claim limit resume')),
              )
              if (claimed.length === 0) return
              const release = sql`UPDATE delegations SET limit_resumed_run = ${row.limit_resumed_run}
                WHERE child_thread = ${row.child_thread} AND limit_resumed_run = ${latest.runId}`
              const runId = WallClock.randomId()
              // Armed before the child starts, as a delegation's trigger is: a resumed child that answers at once reports.
              const armed = yield* kernel.invoke(triggersCreate, reportTrigger({ parentId: row.parent_thread, watched: [runId], each: false })).pipe(
                Effect.mapError(failure('triggers.create')),
                // Nothing started, so the next sweep may try again.
                Effect.onError(() => Effect.ignore(release)),
              )
              yield* sql`UPDATE delegations SET run_id = ${runId}, trigger_id = ${armed.id}, limit_resumed_run = ${latest.runId},
                limit_resumed_at = ${now}, reported_at = NULL, waiting_at = NULL, stalled_at = NULL, late_run = NULL
                WHERE child_thread = ${row.child_thread}`.pipe(Effect.mapError(storage('record limit resume')))
              yield* kernel
                .invoke(messagesSend, {
                  thread: row.child_thread,
                  parts: [{ _tag: 'Text', text: resumeText({ task, reason: latest.reason, elsewhere }) }],
                })
                .pipe(
                  Effect.mapError(failure('messages.send')),
                  withInvocation({
                    ...invocation,
                    participant: { id: `delegation:${row.parent_thread}`, kind: 'automation', onBehalfOf: invocation.participant },
                  }),
                )
              yield* kernel.invokeEncoded('agent.run', { threadId: row.child_thread, runId, ...(agent === null ? {} : { agent }) }).pipe(
                Effect.flatMap(decodeAgentRun),
                // The row already names the new run: a resume that could not start leaves the child's failure as it was.
                Effect.ignore,
              )
            }).pipe(
              Effect.catchCause(cause => Effect.logWarning('delegation: a limit-failed child was not started again', { child: row.child_thread, cause })),
            ),
          { discard: true, concurrency: 4 },
        )
      }).pipe(Effect.withSpan('delegation limit resume'))
      /** Tells and wakes the coordinator of a late end, unless it stopped the child itself or archived it (closed for good). */
      const tellLate = ({ run, row }: { readonly run: RunDetail; readonly row: Row }) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          if (run.stoppedBy?.thread === row.parent_thread) return
          const child = yield* kernel.invoke(threadsGet, { thread: row.child_thread })
          if (child.archivedAt !== null) return
          const answer = ((yield* lastResult(row.child_thread)) ?? '(no answer)').slice(0, 2_000)
          const text = `Subagent ended again:\n\n### ${row.title} — ${run.state}${run.reason === null ? '' : ` (${run.reason})`}\nthread ${row.child_thread}\nrun ${run.runId} (${run.kind}), after its result was reported\n\n${answer}`
          const results: DelegationResults = {
            children: [{ threadId: row.child_thread, runId: run.runId, title: row.title, state: run.state, text: answer, reason: run.reason }],
            resumed: [],
            ...(row.parent_run === null ? {} : { turnRunId: row.parent_run }),
          }
          const posted = yield* deliver({ thread: row.parent_thread, text, results })
          yield* wakeReader({ thread: posted.thread, text, results })
        })
      /**
       * A child's run that failed or was cancelled after its delegated run already reported: its coordinator is told and
       * woken once per run. S1b's child (919494fe) reported `completed`, kept working in later turns, and its last turn
       * failed with nobody told: the report trigger watches only the delegated run (2026-12-20).
       */
      const reportLate = ({ runId, cursor }: { readonly runId: string; readonly cursor: number }) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const run = yield* kernel.invoke(runsGet, { runId })
          if (run.threadId === null) return
          const found = yield* byChild(run.threadId)
          if (Option.isNone(found)) return
          const row = found.value
          // An unreported row is the report trigger's (or the stalled sweep's) to tell; an archived child is closed for good.
          if (row.reported_at === null || row.run_id === runId || row.late_run === runId) return
          // Another turn of the child took its place (a move to another CLI ends the one that waited): nothing ended.
          if (run.state === 'cancelled') {
            const live = yield* kernel.invoke(runsList, { threadId: run.threadId, states: ['queued', 'running', 'waiting', 'waitingApproval'], limit: 1 })
            if (live.length > 0) return
          }
          // `late_run` alone cannot claim it: once a later failure took its place, a slower server would tell this one again.
          const claimed = yield* sql`UPDATE delegations SET late_run = ${runId}, late_after = ${cursor}, woken_at = NULL
            WHERE child_thread = ${row.child_thread} AND (late_after IS NULL OR late_after < ${cursor}) RETURNING child_thread`.pipe(
            Effect.mapError(storage('record late run')),
          )
          if (claimed.length === 0) return
          yield* Effect.ensuring(tellLate({ run, row }), wakeTried(sql`child_thread = ${row.child_thread}`))
        }).pipe(
          Effect.catchCause(cause => Effect.logWarning('delegation: a late child failure was not reported', { runId, cause: String(cause) })),
          Effect.withSpan('delegation late run', { attributes: { runId } }),
        )
      const handle = yield* KernelHandle
      /** Follows every run's end from where it stopped, so a restart misses none. */
      const followLate = Effect.gen(function* () {
        const kernel = yield* Kernel
        const saved = yield* sql<{ readonly after: number }>`SELECT after FROM delegation_follow WHERE id = 1`.pipe(
          Effect.mapError(storage('read follow cursor')),
        )
        const from = saved[0] === undefined ? { fromNow: true } : { after: saved[0].after }
        yield* kernel.stream(runsWatch, from).pipe(
          Stream.filter(event => event.event._tag === 'Lifecycle' && (event.event.state === 'failed' || event.event.state === 'cancelled')),
          // The report under way finishes; the next generation's follower goes on from the cursor it saved.
          Stream.haltWhen(handle.retired),
          Stream.runForEach(event =>
            Effect.andThen(
              reportLate({ runId: event.runId, cursor: event.cursor }),
              sql`INSERT INTO delegation_follow (id, after) VALUES (1, ${event.cursor}) ON CONFLICT (id) DO UPDATE SET after = MAX(after, excluded.after)`.pipe(
                Effect.mapError(storage('record follow cursor')),
              ),
            ),
          ),
        )
      })
      /** Which of the pool's three creators a backlog principal is: a person, an agent of this board, or an imported service. */
      const creatorOf = (kind: string): 'human' | 'agent' | 'service' => (kind === 'human' ? 'human' : kind === 'service' ? 'service' : 'agent')
      /**
       * Serialized process-wide: two fills never see the same deficit, and active turns are read again after the lock
       * is held. A load reading that failed or answered no load is unknown and starts nothing.
       */
      const fill = (input: typeof delegationFill.input.Type) =>
        Semaphore.withPermit(fillLock)(
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const excluded = new Set(input.exclude ?? [])
            const active = yield* kernel.invokeEncoded('runs.list', { states: ['running'], kind: 'agent.turn', limit: 1000 }).pipe(
              Effect.flatMap(decodeFillRuns),
              Effect.mapError(failure('reading active turns')),
              Effect.map(
                runs =>
                  runs.filter(run => {
                    const thread = run.threadId ?? null
                    return (run.pendingWait ?? null) === null && (run.pendingApproval ?? null) === null && (thread === null || !excluded.has(thread))
                  }).length,
              ),
            )
            const load = yield* kernel.invokeEncoded('host.metrics', {}).pipe(
              Effect.map(encoded => Option.getOrNull(Option.map(decodeFillLoad(encoded), view => view.load?.one ?? null))),
              Effect.orElseSucceed(() => null),
            )
            const items = yield* kernel.invokeEncoded('backlog.list', { ready: true, ...(input.tag === undefined ? {} : { tag: input.tag }) }).pipe(
              Effect.flatMap(decodeFillItems),
              Effect.map(list => list.items),
              Effect.mapError(failure('reading the ready queue')),
            )
            const ready = items.filter(item => item.createdBy.kind !== 'service')
            // The band's arithmetic and its words are `runs.pool`'s, here and on every other surface: a request keeps
            // `target` turns working, is capped by `max`, and has no ceiling of its own. The pool decides; this starts
            // what it answers.
            const plan = yield* kernel
              .invoke(runsPool, {
                trigger: 'request',
                minimum: input.target,
                maximum: null,
                occupied: active,
                working: active,
                cap: input.max,
                load,
                loadBelow: input.loadBelow,
                items: ready.map(item => ({ id: item.id, createdBy: creatorOf(item.createdBy.kind), ask: null })),
              })
              .pipe(Effect.mapError(failure('reading the pool decision')))
            // The three words a request cannot answer — a minimum it always has, a ceiling it never has, and a queue it
            // filtered to this board — read as the closed end each means; `blocked` means no item may start.
            const refused: 'none' | 'atTarget' | 'load' | 'loadUnknown' | 'emptyQueue' =
              plan.idle === 'atMinimum' || plan.idle === 'off' || plan.idle === 'atMaximum' ? 'atTarget' : plan.idle === 'blocked' ? 'emptyQueue' : plan.idle
            // Exactly the ids the pool answered, in the queue's order: no caller slices a list any more, so the items a
            // minimum may start are the items that start.
            const wanted = new Set(plan.start)
            const outcomes = yield* Effect.forEach(
              ready.filter(item => wanted.has(item.id)),
              item =>
                kernel
                  .invokeEncoded('backlog.start', {
                    id: item.id,
                    agent: input.agent,
                    ...(input.project === undefined ? {} : { project: input.project }),
                  })
                  .pipe(
                    Effect.result,
                    Effect.map(outcome => ({ item, outcome })),
                  ),
              { concurrency: 1 },
            )
            const started: Array<{ readonly itemId: string; readonly threadId: string }> = []
            const failed: Array<{ readonly itemId: string; readonly message: string }> = []
            for (const { item, outcome } of outcomes) {
              if (Result.isFailure(outcome)) {
                failed.push({
                  itemId: item.id,
                  message: describeFailure('backlog.start', outcome.failure, 'Check the item and the backlog plugin, then retry.').message,
                })
                continue
              }
              const read = decodeFillStart(outcome.success)
              if (Option.isNone(read)) {
                failed.push({ itemId: item.id, message: 'backlog.start answered without a thread id' })
                continue
              }
              started.push({ itemId: item.id, threadId: read.value.threadId })
            }

            return { active, load, ready: ready.length, started, refused, failed }
          }),
        )
      yield* Effect.forkScoped(
        Effect.flatMap(handle.ready, kernel =>
          followLate.pipe(
            Effect.provideService(Kernel, kernel),
            withInvocation({ participant: { id: 'automation:delegation-late', kind: 'automation' }, scope: {}, correlationId: 'delegation-late' }),
          ),
        ).pipe(
          keepFollowing({
            stopped: 'delegation: following child runs stopped',
            resumed: 'delegation: following child runs resumed',
            silent: "a child's late failure is not reported",
            every: Duration.seconds(5),
            handle,
          }),
        ),
      )
      const sweeps = SweepOwner.sweeps(lifetime)
      const unlessServed = SweepOwner.unlessServed(lifetime)
      if (sweeps && stalledMillis > 0) {
        yield* Effect.forkScoped(
          Effect.flatMap(handle.ready, kernel =>
            unlessServed(sweepStalled).pipe(
              Effect.provideService(Kernel, kernel),
              withInvocation({ participant: { id: 'automation:delegation-stalled', kind: 'automation' }, scope: {}, correlationId: 'delegation-stalled' }),
            ),
          ).pipe(
            keepFollowing({
              stopped: 'delegation: the stalled sweep stopped',
              resumed: 'delegation: the stalled sweep resumed',
              silent: 'a child that sat idle is not reported',
              every: Duration.millis(Math.min(stalledMillis, 60_000)),
              handle,
            }),
          ),
        )
      }
      if (sweeps && (limitResume.enabled ?? true)) {
        yield* Effect.forkScoped(
          Effect.flatMap(handle.ready, kernel =>
            unlessServed(resumeLimited).pipe(
              Effect.provideService(Kernel, kernel),
              withInvocation({
                participant: { id: 'automation:delegation-limit-resume', kind: 'automation' },
                scope: {},
                correlationId: 'delegation-limit-resume',
              }),
            ),
          ).pipe(
            Effect.catchCause(cause => Effect.logWarning('delegation: the limit resume sweep failed; the next one retries', { cause: String(cause) })),
            repeatWhileCurrent(handle, Duration.millis(limitResumeEveryMillis)),
          ),
        )
      }

      return [
        whenLoaded(exposeTools({ name: 'delegation-catalog', defaults: true, entries: catalogRows })),
        contribute(delegationCallSubagents).impl({ name: 'threads', run: callSubagents }),
        contribute(agentDelegate).impl({ name: 'threads', run: delegate }),
        contribute(delegationFill).impl({ name: 'threads', run: fill }),
        contribute(delegationRunning).impl({ name: 'threads', run: running }),
        contribute(delegationThreadSubagents).impl({ name: 'threads', run: input => threadSubagentsAnswer(input.threadId) }),
        contribute(delegationSubagentsWatch).impl({ name: 'threads', run: input => subagents.watch(input.threads) }),
        contribute(delegationThreadBackgroundJobs).impl({
          name: 'threads',
          run: input =>
            Effect.gen(function* () {
              const kernel = yield* Kernel
              const rowsAt = yield* backgroundJobs.read(input.threadId)
              const now = yield* Clock.currentTimeMillis

              // A warm session's `*.background` run waits in `waiting` while it follows tasks, so any run still active
              // on the thread can report a job's end. A failed read counts as not followed: a job whose end nobody can
              // report reads `No end reported` rather than showing a timer forever.
              const active = yield* kernel
                .invoke(runsList, { threadId: input.threadId, states: ['queued', 'running', 'waiting', 'waitingApproval'], limit: 20 })
                .pipe(Effect.orElseSucceed(() => []))
              // Without the shell tools NOTREcode's own agent starts no command.
              const shell = yield* kernel
                .invoke(shellThreadJobs, { threadId: input.threadId })
                .pipe(
                  Effect.catchTag('ResolutionError', error =>
                    error.kind === 'UnknownOperation' ? Effect.succeed({ own: [], ended: [] }) : Effect.fail(error),
                  ),
                )
              const rows = BackgroundJobs.sorted([...rowsAt(now, active.length > 0), ...BackgroundJobs.ofShell(shell, now)])

              return { rows, ...BackgroundJobs.counted(rows) }
            }).pipe(Effect.mapError(failure("reading the thread's background commands"))),
        }),
        contribute(delegationTurnChildren).impl({ name: 'threads', run: turnChildren }),
        contribute(delegationPageTurnChildren).impl({
          name: 'threads',
          run: input =>
            childrenOfTurns(
              input.threadId,
              input.runIds.map(runId => ({ runId })),
            ).pipe(
              Effect.map(turns => turns.flat()),
              Effect.withSpan('page turn subagents list', { attributes: { thread: input.threadId, turns: input.runIds.length } }),
            ),
        }),
        DecisionCallers.declare({
          plugin: 'delegation',
          callers: [
            {
              id: 'handback',
              question: 'Did the subagent finish its task, or hand it back?',
              setting: 'delegation.handbackAdvice',
              active: handbackAdvice === 'decide',
            },
          ],
        }),
        contribute(delegationActivity).impl({ name: 'threads', run: activity }),
        contribute(delegationReport).impl({ name: 'threads', run: report }),
        contribute(agentChildren).impl({ name: 'threads', run: children }),
        contribute(delegationUnresolved).impl({ name: 'threads', run: unresolved }),
        contribute(delegationResolve).impl({ name: 'threads', run: resolve }),
        contribute(delegationChildCounts).impl({
          name: 'threads',
          run: input => Effect.map(childCounts(input.threads), counts => ({ counts: [...counts].map(([thread, count]) => ({ thread, count })) })),
        }),
        contribute(delegationChildThreads).impl({ name: 'threads', run: childThreads }),
        contribute(delegationLineage).impl({
          name: 'threads',
          run: input =>
            Effect.map(byRuns(input.runIds), rows => ({
              lineage: rows.flatMap(row => (row.parent_run === null ? [] : [{ runId: row.run_id, parentRunId: row.parent_run }])),
              children: rows.map(row => ({ runId: row.run_id, threadId: row.child_thread })),
            })),
        }),
        contribute(delegationSettled).impl({
          name: 'threads',
          run: settledSteps({
            children: threadId => Effect.map(newestByParent({ parent: threadId, limit: defaultChildrenLimit }), rows => rows.map(followedChild)),
            pollEvery: '500 millis',
          }),
        }),
        SubagentFacts.contribution({ subagentsOf: mirroredSubagents }),
        SubagentFacts.startingRows({ starting }),
        SubagentFacts.placements({ subagentsOf: mirroredSubagents, starting }),
        // The delegate tool's timeline row: how many tasks it handed out, and to how many children.
        contributeUi({
          plugin: 'delegation',
          entries: [
            {
              _tag: 'ToolView',
              plugin: 'delegation',
              id: 'delegation.view.agent.delegate',
              tool: 'agent.delegate',
              label: 'Delegate',
              summary: ['{input.tasks.length} tasks'],
            },
          ],
        }),
        // Releases a batch: a child's first model response is what makes its prefix a warm cache entry for its siblings.
        firstModelResponse(stagger),
        // Off by default: it adds prompt bytes where `delegation.report` already carries the same results.
        ...(injectSettled ? [childSettled({ sql, result: lastResult })] : []),
        // Its panel: one coordinator thread's children, with Open (that child's thread) and Stop (its run, behind a
        // confirm); its rows of the composer stack, the children still working; its cards and band beside the thread.
        contributeUi({
          plugin: 'delegation',
          part: 'subagents',
          entries: [
            subagentsCard,
            subagentsBand,
            backgroundJobsCard,
            stopBackgroundCommand,
            resultsNoticeItem,
            turnSubagentsItem,
            threadSubagentsItem,
            rowSubagentsItem,
            subagentsCardBody,
            ...callSubagentItems,
          ],
        }),
        ...[
          exposeTools({
            name: 'delegation',
            entries: [
              { _tag: 'Tool', operation: agentDelegate.id },
              {
                _tag: 'Tool',
                operation: agentChildren.id,
                cli: { positional: [{ field: 'threadId', env: 'NOTRE_THREAD_ID' }] },
                brief: childrenBrief,
              },
              { _tag: 'Tool', operation: delegationUnresolved.id },
              { _tag: 'Tool', operation: delegationResolve.id },
              { _tag: 'Tool', operation: delegationActivity.id },
              { _tag: 'Tool', operation: delegationTurnChildren.id },
              { _tag: 'Tool', operation: delegationRunning.id },
              { _tag: 'Tool', operation: delegationThreadSubagents.id },
              { _tag: 'Tool', operation: delegationThreadBackgroundJobs.id },
            ],
          }),
        ].map(whenLoaded),
      ]
    }),
  })
