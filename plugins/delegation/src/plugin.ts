import { AskedAddress } from '@notrecode/runtime-contracts/asked-address'
import { DecisionCallers } from '@notrecode/runtime-contracts/decision-advice'
import { contributeUi, type ToolView } from '@notrecode/runtime-contracts/ui'
import { uiContributions } from '@notrecode/runtime-contracts/ui-contribution'
import { childrenBrief } from './children-brief.ts'
import { ChildState } from './child-state.ts'
import { entries as catalogRows } from './exposures.ts'
import { SubagentFacts } from './thread-facts.ts'
import { firstModelResponse, makeStagger, type StaggerOptions, UndoneWorkspace } from '@notrecode/fanout'
import { contribute, Verdict } from '@notrecode/kernel/contribution'
import { InvalidInput } from '@notrecode/kernel/errors'
import { callerIsPerson, CurrentInvocation, withInvocation } from '@notrecode/kernel/invocation'
import { isLoaded, Kernel, KernelHandle } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { repeatWhileCurrent } from '@notrecode/kernel/repeat-while-current'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { runsPool } from '@notrecode/runs/pool'
import { actingForTurn } from '@notrecode/runs/turn-user'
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
import { triggersCreate, triggersDisable, triggersGet, triggersList, triggersUpdate } from '@notrecode/triggers/contracts'
import { Cache, Cause, Clock, Duration, Effect, Exit, Option, Queue, RcMap, Result, Schedule, Schema, Semaphore, Stream } from 'effect'
import { SqlClient, type Statement } from 'effect/sql'
import { BackgroundJobs } from './background-jobs.ts'
import { childSettled } from './child-settled.ts'
import { CliSubagentCheck } from './cli-subagent-check.ts'
import { keepFollowing } from './follow-loop.ts'
import { makeLaterBriefs, toldByMail, wakesItself } from './later-briefs.ts'
import { keyedLock } from './lock.ts'
import { SweepOwner } from './sweep-owner.ts'
import { type FollowedChild, settledSteps } from './settled.ts'
import { openFailures, openFailuresText, TurnRuns } from './open-failures.ts'
import { SpentSweep } from './spent-sweep.ts'
import { runAnswer } from './run-answer.ts'
import { stepStampOf } from './step-stamp.ts'
import { TimeLimits } from './time-limit.ts'
import { ownCleanup } from '@notrecode/runtime-contracts/force-stop'
import { QuotaWait } from '@notrecode/runtime-contracts/quota-wait'
import { SpentChildren } from './spent-children.ts'
import {
  type AccountLimit,
  type LimitResumeMove,
  type LimitResumeOtherChild,
  type LimitResumePlan,
  type LimitResumeQuestion,
  LimitResume,
  SettledTurn,
} from './limit-resume.ts'
import { HandbackAdvice, type HandbackAdviceMode } from './handback-advice.ts'
import {
  agentChildren,
  agentDelegate,
  agentTimeLimit,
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
  delegationSuggestTasks,
  SuggestedTasks,
  delegationStartSuggested,
  delegationSuggestedState,
  suggestedTasksPartKind,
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
import { SharedFolder } from './shared-folder.ts'
import { type Followed, SharedSubagents } from './shared-subagents.ts'
import { Redos } from './redos.ts'
import {
  callSubagentItems,
  resultsNoticeItem,
  suggestedTasksItem,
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
import { type RunDetail, runsChildren, runsGet, runsKinds, runsList, type RunState, RunStates, type RunSummary, runsWatch } from '@notrecode/runs/contracts'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'
import { HostLifetime, LiveConfig } from '@notrecode/runtime-contracts/services'

export interface DelegationOptions {
  /** Draw the turn footer's subagent list and the results notice among the messages. Default true. */
  readonly inMessages?: boolean
  /** Offer `delegation.suggestTasks` as a tool. Default true: posting a suggested task card starts nothing and spends nothing. */
  readonly suggestedTasks?: { readonly enabled?: boolean }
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
  {
    // Whose folder a child started with `workspace: "shared"` works in. A table of its own: every file tool of every
    // thread asks it, and a `delegations` row is read past its whole task text.
    id: '013-delegation-folders',
    run: Effect.flatMap(
      Effect.service(SqlClient.SqlClient),
      sql => sql`CREATE TABLE delegation_folders (child_thread TEXT PRIMARY KEY, coordinator TEXT NOT NULL, had_workspace INTEGER NOT NULL)`,
    ),
  },
  {
    // The time limit of one subagent: its length, when it ends, when that was noticed and whose limit it was. The index
    // takes them along, or every list of subagents walks through each task text again; the second one is what the sweep
    // reads, empty for nearly every installation.
    // migration-guard-allow: a small table (about 650 rows on 2026-12-24), and the dropped index is a prefix of the new one
    id: '014-delegations-time-limit',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.gen(function* () {
        yield* sql`ALTER TABLE delegations ADD COLUMN time_limit_minutes INTEGER`
        yield* sql`ALTER TABLE delegations ADD COLUMN time_limit_ends_at INTEGER`
        yield* sql`ALTER TABLE delegations ADD COLUMN time_limit_hit_at INTEGER`
        yield* sql`ALTER TABLE delegations ADD COLUMN time_limit_by TEXT`
        yield* sql`DROP INDEX delegations_facts`
        yield* sql`CREATE INDEX delegations_facts ON delegations (parent_thread, created_at, child_thread, run_id, agent, title, depth, trigger_id,
          reported_at, woken_at, resumed_at, parent_run, waiting_at, stalled_at, late_run, resolved_at, limit_resumed_run, spent_stop,
          spent_moved_run, time_limit_minutes, time_limit_ends_at, time_limit_hit_at, time_limit_by)`
        yield* sql`CREATE INDEX delegations_time_limit ON delegations (time_limit_ends_at, child_thread) WHERE time_limit_ends_at IS NOT NULL`
      }),
    ),
  },
  {
    // When the coordinator last sent this child more work after a report, and its messages that still wait in the
    // child's queue: the turn such a message starts carries its id and no longer the thread that wrote it.
    id: '015-delegation-later-briefs',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.gen(function* () {
        yield* sql`ALTER TABLE delegations ADD COLUMN later_brief_at INTEGER`
        yield* sql`CREATE TABLE delegation_briefs (id TEXT PRIMARY KEY, child_thread TEXT NOT NULL)`
        yield* sql`CREATE INDEX delegation_briefs_child ON delegation_briefs (child_thread)`
      }),
    ),
  },
  {
    // The two small tables the pool keeps: one row per item whose start failed, and the one pause a fault left behind.
    // migration-guard-allow: two new tables of a handful of rows each; nothing existing is rewritten
    id: '016-delegation-pool',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.andThen(
        sql`CREATE TABLE delegation_pool_items (item_id TEXT PRIMARY KEY, failures INTEGER NOT NULL, last_kind TEXT NOT NULL, last_at INTEGER NOT NULL)`,
        sql`CREATE TABLE delegation_pool_pause (id INTEGER PRIMARY KEY CHECK (id = 1), reason TEXT NOT NULL, at INTEGER NOT NULL)`,
      ),
    ),
  },
  {
    // migration-guard-allow: this table holds at most one row
    id: '017-pool-pause-minimum',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql => sql`ALTER TABLE delegation_pool_pause ADD COLUMN minimum INTEGER`.pipe(Effect.asVoid)),
  },
  {
    // A coordinator's message handed to a running turn: that turn, when it put the message back in the queue unread, and
    // the turn that read it then.
    id: '018-delegation-steered-briefs',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.gen(function* () {
        yield* sql`ALTER TABLE delegation_briefs ADD COLUMN steered_into TEXT`
        yield* sql`ALTER TABLE delegation_briefs ADD COLUMN returned_at INTEGER`
        yield* sql`ALTER TABLE delegation_briefs ADD COLUMN read_by TEXT`
      }),
    ),
  },
  {
    // The failed turn whose report promised a resume, and the turn whose limit notice was already posted to the
    // coordinator. Both survive the restart that would otherwise lose the promise or tell the notice twice.
    id: '019-delegation-limit-notices',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.gen(function* () {
        yield* sql`ALTER TABLE delegations ADD COLUMN limit_promised_run TEXT`
        yield* sql`ALTER TABLE delegations ADD COLUMN limit_noted_run TEXT`
        yield* sql`ALTER TABLE delegations ADD COLUMN limit_resumed_to TEXT`
      }),
    ),
  },
  {
    // The limit notice columns of every delegation in the covering index, or the sweep's read walks each task text.
    // migration-guard-allow: a small table (about 650 rows), and the dropped index is a prefix of the new one
    id: '020-delegation-limit-facts',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.gen(function* () {
        yield* sql`DROP INDEX delegations_facts`
        yield* sql`CREATE INDEX delegations_facts ON delegations (parent_thread, created_at, child_thread, run_id, agent, title, depth, trigger_id,
          reported_at, woken_at, resumed_at, parent_run, waiting_at, stalled_at, late_run, resolved_at, limit_resumed_run, spent_stop,
          spent_moved_run, time_limit_minutes, time_limit_ends_at, time_limit_hit_at, time_limit_by, limit_resumed_at, limit_promised_run,
          limit_noted_run, limit_resumed_to)`
      }),
    ),
  },
  {
    // Keep only the stalled sweep's candidates, in sweep order, without opening their task text.
    // migration-guard-allow: building it over 20,000 made-up delegations takes 7 ms in memory (2026-12-31), once
    id: '021-delegations-open',
    run: Effect.flatMap(
      Effect.service(SqlClient.SqlClient),
      sql =>
        sql`CREATE INDEX delegations_open ON delegations (created_at, child_thread, parent_thread, run_id, agent, title, depth,
        trigger_id, reported_at, woken_at, resumed_at, parent_run, waiting_at, stalled_at, late_run,
        time_limit_minutes, time_limit_ends_at, time_limit_hit_at, time_limit_by)
        WHERE reported_at IS NULL AND stalled_at IS NULL`,
    ),
  },
  {
    id: '022-delegation-turn-waits',
    run: Effect.flatMap(
      Effect.service(SqlClient.SqlClient),
      sql =>
        sql`CREATE TABLE delegation_turn_waits (
        run_id TEXT PRIMARY KEY, child_thread TEXT NOT NULL, ended_at INTEGER NOT NULL,
        wakes TEXT, jobs TEXT, dead TEXT, ending TEXT
      )`,
    ),
  },
  {
    // Which suggested tasks of one card message a person already started, and the thread each started in.
    id: '023-delegation-suggested-starts',
    run: Effect.flatMap(
      Effect.service(SqlClient.SqlClient),
      sql =>
        sql`CREATE TABLE delegation_suggested_starts (
        card_thread TEXT NOT NULL, message TEXT NOT NULL, task TEXT NOT NULL, thread TEXT NOT NULL, started_at INTEGER NOT NULL,
        PRIMARY KEY (card_thread, message, task)
      )`,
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
  time_limit_minutes: Schema.NullOr(Schema.Number),
  time_limit_ends_at: Schema.NullOr(Schema.Number),
  time_limit_hit_at: Schema.NullOr(Schema.Number),
  time_limit_by: Schema.NullOr(Schema.String),
})
type Facts = typeof Facts.Type
const factColumns = Object.keys(Facts.fields).join(', ')

/** The questions a thread waits on: only how many matters. */
const decodeOpen = Schema.decodeUnknownOption(Schema.Array(Schema.Unknown))

const Row = Schema.Struct({
  ...Facts.fields,
  later_brief_at: Schema.NullOr(Schema.Number),
  task: Schema.String,
  limit_resumed_run: Schema.NullOr(Schema.String),
  limit_promised_run: Schema.NullOr(Schema.String),
  limit_noted_run: Schema.NullOr(Schema.String),
  limit_resumed_to: Schema.NullOr(Schema.String),
  resolved_at: Schema.NullOr(Schema.Number),
})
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
  readonly started: Array<Child>
  trigger: { readonly id: string; readonly parentId: string; readonly each: boolean } | undefined
}
const decodeRows = Schema.decodeUnknownEffect(Schema.Array(Row))
const decodeFacts = Schema.decodeUnknownEffect(Schema.Array(Facts))
const decodeTasks = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ child_thread: Schema.String, task: Schema.String })))
const decodeSuggestedTasks = Schema.decodeUnknownOption(SuggestedTasks)
const decodeStartedRows = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ task: Schema.String, thread: Schema.String })))
const decodeStartedThread = Schema.decodeUnknownEffect(Schema.Struct({ thread: Schema.Struct({ id: Schema.String }) }))

/** What `agent.delegate` reads of `machine.metrics`: the 1-minute load, when the probe answered. */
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
/** `agent.cliFallback`'s answer: the CLI route a turn would move to before the reset. */
const decodeFallbackMove = Schema.decodeUnknownOption(Schema.Struct({ harness: Schema.String, model: Schema.String }))
/** The rows the limit sweep reads: whose child it is and the failure it was started again from. */
const LimitRow = Schema.Struct({
  child_thread: Schema.String,
  parent_thread: Schema.String,
  agent: Schema.NullOr(Schema.String),
  limit_resumed_run: Schema.NullOr(Schema.String),
  limit_resumed_at: Schema.NullOr(Schema.Number),
  limit_resumed_to: Schema.NullOr(Schema.String),
  limit_promised_run: Schema.NullOr(Schema.String),
  limit_noted_run: Schema.NullOr(Schema.String),
  resolved_at: Schema.NullOr(Schema.Number),
  parent_run: Schema.NullOr(Schema.String),
  title: Schema.String,
  trigger_id: Schema.NullOr(Schema.String),
  run_id: Schema.String,
  reported_at: Schema.NullOr(Schema.Number),
  spent_stop: Schema.NullOr(Schema.String),
  spent_moved_run: Schema.NullOr(Schema.String),
  time_limit_hit_at: Schema.NullOr(Schema.Number),
})
type LimitRow = typeof LimitRow.Type
const decodeLimitRows = Schema.decodeUnknownEffect(Schema.Array(LimitRow))

const failure = (what: string) => (error: { readonly _tag: string; readonly message?: string }) =>
  new DelegationFailure({
    message: `${what} failed: ${error._tag}${error.message === undefined ? '' : `: ${error.message}`}`,
    hint: 'Check the plugin that provides it (threads, runs, agent-loop, triggers), then delegate again.',
  })

const suggestedFailure = (what: string, hint: string) => (error: { readonly _tag: string; readonly message?: string }) =>
  new DelegationFailure({
    message: `${what}: ${error._tag}${error.message === undefined || error.message === '' ? '' : `: ${error.message}`}`,
    hint,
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
  state: Schema.optionalKey(Schema.String),
  kind: Schema.optionalKey(Schema.String),
  pendingWait: Schema.optionalKey(Schema.Unknown),
  pendingApproval: Schema.optionalKey(Schema.Unknown),
})
const decodeFillRuns = Schema.decodeUnknownEffect(Schema.Array(FillRun))
const decodeFillLoad = Schema.decodeUnknownOption(
  Schema.Struct({
    load: Schema.optionalKey(Schema.NullOr(Schema.Struct({ one: Schema.Number }))),
    disk: Schema.optionalKey(Schema.NullOr(Schema.Struct({ availableBytes: Schema.Number }))),
  }),
)
const FillItem = Schema.Struct({
  id: Schema.String,
  createdBy: Schema.Struct({ id: Schema.String, kind: Schema.String }),
  links: Schema.Array(Schema.Struct({ type: Schema.String, target: Schema.String })),
})
const decodeFillItems = Schema.decodeUnknownEffect(Schema.Struct({ items: Schema.Array(FillItem) }))
const decodeFillStart = Schema.decodeUnknownOption(Schema.Struct({ threadId: Schema.String }))
/** The `runs.pool` settings one decision reads: the disk floor, the wait after a failed start, and the pause. */
const FillPoolSettings = Schema.Struct({
  /** The agent an automatic start runs as; left out, the agent a new thread gets by default, read when the start runs. */
  agent: Schema.optionalKey(Schema.NonEmptyString),
  lowDiskBytes: Schema.optionalKey(Schema.Int),
  retryAfterMinutes: Schema.optionalKey(Schema.Int),
  maxFailures: Schema.optionalKey(Schema.Int),
  paused: Schema.optionalKey(Schema.Boolean),
  /** Seconds between the automatic pool's safety decisions; 0 leaves it off. Read by the loop, not by a decision. */
  every: Schema.optionalKey(Schema.Int),
})
/** The ask nodes one thread works on (`workstream.thread`): the ids a person's ask has in the work files. */
const decodeFillThreadNodes = Schema.decodeUnknownEffect(Schema.Struct({ nodes: Schema.Array(Schema.Struct({ id: Schema.String, kind: Schema.String })) }))
/** One ask read back (`workstream.asks.get`): its state, who owes it, and the threads that work on it. */
const decodeFillAsk = Schema.decodeUnknownEffect(
  Schema.Struct({ id: Schema.String, state: Schema.String, owner: Schema.NullOr(Schema.String), threads: Schema.Array(Schema.String) }),
)
/** Why the open asks behind the queue could not be read: `read` when they were, so nothing is said about them. */
/** The open ask behind each thread, and how the read went. */
interface AskAnswer {
  readonly byThread: Map<string, string>
  readonly read: AskRead
}
type AskRead = 'read' | 'off' | 'failed'
/** The backlog errors that blame one item; a tracker, a budget or routing failing hits every start and charges none. */
const itemFaultTags: ReadonlyArray<string> = ['BacklogFailure', 'ClaimConflict', 'ItemInvalid', 'ItemNotFound', 'RevisionConflict', 'TransitionRefused']
/** One run event as the watcher carries it: its tag, and on a life the state it reached. */
const RunLifecycle = Schema.Struct({ event: Schema.Struct({ _tag: Schema.String, state: Schema.optionalKey(Schema.String) }) })
const decodeRunLifecycle = Schema.decodeUnknownOption(RunLifecycle)
type RunEvent = typeof RunLifecycle.Type
/** One item change as the board's watcher carries it. */
const BacklogChanged = Schema.Struct({ _tag: Schema.String, removed: Schema.optionalKey(Schema.Boolean) })
const decodeBacklogChanged = Schema.decodeUnknownOption(BacklogChanged)
type BoardChange = typeof BacklogChanged.Type

/**
 * The loop's own rules, in one place the loop and its tests read: which run event can open a place, which item change can
 * make one ready, and which failed start blames the item rather than everything at once. Each takes an event the watch
 * already decoded (`decodeRunLifecycle`, `decodeBacklogChanged`), so nothing here parses a payload twice.
 */
export class PoolRules {
  /**
   * A run event that can open a place for the pool: a life that ends or parks. A turn's own steps (an activity, a progress)
   * open none, and the event names no run kind, so a settled life of any kind counts — one decision per event that can leave
   * a gap, never one per step of a busy installation.
   */
  static opensGap(event: RunEvent) {
    const { _tag, state } = event.event

    return _tag === 'Lifecycle' && state !== undefined && RunStates.isResting(state)
  }
  /** An item change that can make one ready: a removal takes a ready item away, and the watch's own ping is no change. */
  static readiesItem(change: BoardChange) {
    return change._tag === 'Changed' && change.removed !== true
  }
  /** Whether a failed start blames the item itself rather than everything at once: anything else (a tracker, a budget, routing) hit every start. */
  static itemFault(error: { readonly _tag: string; readonly error?: unknown }) {
    const inner = decodeInner(error.error)

    return inner._tag === 'Some' && itemFaultTags.includes(inner.value._tag)
  }
}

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
      const inMessages = options.inMessages !== false
      const suggestedTasksEnabled = options.suggestedTasks?.enabled !== false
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
      const limitResumeEnabled = limitResume.enabled ?? true
      const fillLock = yield* Semaphore.make(1)
      /** One `agent.delegate` at a time per coordinator: what a call counts and the children it starts are one step. */
      const delegateLock = keyedLock()
      /** One press at a time per suggested-task message: starting and recording it are one step. */
      const suggestedLock = keyedLock()
      const storage = (what: string) => (cause: unknown) =>
        new DelegationFailure({ message: `${what}: ${String(cause)}`, hint: 'Check the installation database, then retry.' })

      const sharedFolder = SharedFolder.make(sql)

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
        return answer === undefined
          ? null
          : { text: textOf(answer), at: answer.at, run: Option.getOrNull(Option.map(stepStampOf(answer), stamp => stamp.runId)) }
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
      const laterBriefs = makeLaterBriefs({
        sql,
        byChild,
        watch: ({ parentId, runId }) =>
          Effect.gen(function* () {
            const kernel = yield* Kernel

            return (yield* kernel.invoke(triggersCreate, reportTrigger({ parentId, watched: [runId], each: false }))).id
          }),
      })

      const readAccountLimits = Effect.gen(function* () {
        const kernel = yield* Kernel
        return yield* kernel.invokeEncoded('accounts.list', {}).pipe(
          Effect.map(views =>
            Option.match(decodeAccountLimits(views), {
              onNone: (): ReadonlyArray<AccountLimit> => [],
              onSome: listed =>
                listed.map(view => ({ id: view.account.id, enabled: view.account.enabled ?? true, exhaustedUntil: view.quota?.exhaustedUntil ?? null })),
            }),
          ),
          Effect.orElseSucceed((): ReadonlyArray<AccountLimit> => []),
        )
      })

      /** Another child the coordinator delegated since the stop whose title or task took the stopped child's work. */
      const otherChildSince = Effect.fnUntraced(function* (input: {
        readonly parent: string
        readonly child: string
        readonly title: string
        readonly since: number
      }) {
        const candidates = (yield* byParent(input.parent)).filter(row => row.child_thread !== input.child && row.created_at >= input.since)
        if (candidates.length === 0) return null
        const titled = candidates.find(
          row => SettledTurn.sameWorkAs({ title: input.title, childThread: input.child, other: { title: row.title, task: '' } }) === 'same-title',
        )
        if (titled !== undefined) return { title: titled.title, threadId: titled.child_thread, why: 'same-title' } satisfies LimitResumeOtherChild
        const tasks = yield* tasksOf(candidates.map(row => row.child_thread))
        for (const row of candidates) {
          const why = SettledTurn.sameWorkAs({
            title: input.title,
            childThread: input.child,
            other: { title: row.title, task: tasks.get(row.child_thread) ?? '' },
          })
          if (why !== null) return { title: row.title, threadId: row.child_thread, why } satisfies LimitResumeOtherChild
        }

        return null
      })

      /** The one decision the report and the sweep share over a turn that stopped on a limit. */
      const limitResumePlanFor = Effect.fn('delegation limit resume plan')(function* (input: {
        readonly row: {
          readonly child_thread: string
          readonly parent_thread: string
          readonly title: string
          readonly agent: string | null
          readonly limit_resumed_run: string | null
          readonly time_limit_hit_at: number | null
          readonly resolved_at: number | null
        }
        readonly run: {
          readonly runId: string
          readonly kind: string
          readonly state: RunState
          readonly reason: string | null
          readonly updatedAt: number
          readonly createdAt: number
        }
        readonly runAccount: string | null
        readonly turnKinds: ReadonlySet<string>
        readonly accounts: ReadonlyArray<AccountLimit>
        readonly now: number
      }) {
        const question: LimitResumeQuestion = {
          failedRun: input.run.runId,
          state: input.run.state,
          reason: input.run.reason,
          failedAt: input.run.updatedAt,
          afterMillis: limitResumeAfterMillis,
          runAccount: input.runAccount,
          accounts: input.accounts,
          answeredRun: input.row.limit_resumed_run,
        }
        if (!limitResumeEnabled)
          return LimitResume.planOf({ enabled: false, now: input.now, question, otherChild: null, closed: false, timeLimitPassed: false, move: null })
        const base = LimitResume.of(question)
        if (base._tag === 'skip')
          return LimitResume.planOf({ enabled: true, now: input.now, question, otherChild: null, closed: false, timeLimitPassed: false, move: null })
        const kernel = yield* Kernel
        const timeLimitPassed = TimeLimits.covers(input.row, input.run)
        const child = yield* Effect.option(kernel.invoke(threadsGet, { thread: input.row.child_thread }))
        const closed = input.row.resolved_at !== null || Option.exists(child, found => found.archivedAt !== null)
        let move: LimitResumeMove | null = null
        if (!closed && input.now < base.resumeAt) {
          const external = input.run.kind.startsWith(SpentChildren.externalKind) ? input.run.kind.slice(SpentChildren.externalKind.length) : null
          const agent =
            external !== null && input.row.agent !== null && input.turnKinds.has(`${SpentChildren.externalKind}${input.row.agent}`) ? external : input.row.agent
          const answer = yield* kernel
            .invokeEncoded('agent.cliFallback', { threadId: input.row.child_thread, ...(agent === null ? {} : { agent }) })
            .pipe(Effect.orElseSucceed(() => null))
          move = answer === null ? null : Option.getOrNull(decodeFallbackMove(answer))
        }
        const otherChild = closed
          ? null
          : yield* otherChildSince({ parent: input.row.parent_thread, child: input.row.child_thread, title: input.row.title, since: input.run.updatedAt })

        return LimitResume.planOf({ enabled: true, now: input.now, question, otherChild, closed, timeLimitPassed, move })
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
          const trigger = made.trigger
          if (trigger !== undefined && keepStarted && made.started.length > 0)
            yield* Effect.ignore(
              kernel.invoke(triggersUpdate, {
                id: trigger.id,
                ...reportTrigger({ parentId: trigger.parentId, watched: made.started.map(child => child.runId), each: trigger.each }),
              }),
            )
          if (trigger !== undefined && (!keepStarted || made.started.length === 0)) yield* Effect.ignore(kernel.invoke(triggersDisable, { id: trigger.id }))
          // Whose folder it works in stays recorded: a child still at work, or opened again later, would else write in the
          // project's own checkout.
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
          // Every child is asked, a shared one too: the installation may have made it a folder when its turn started.
          yield* Effect.forEach(threads, thread => UndoneWorkspace.remove(kernel, thread), {
            concurrency: workspaceCreatesAtOnce,
            discard: true,
          })
        }).pipe(
          Effect.uninterruptible,
          Effect.withSpan('agent delegate undo', { attributes: { threads: made.threads.length, started: made.started.length, keepStarted } }),
        )

      /** One call's worth of work, from its counts to its starts: what `delegate` holds the coordinator's lock around. */
      const delegateBatch = (input: typeof agentDelegate.input.Type, parentId: string) => {
        const made: DelegateBatch = { threads: [], started: [], trigger: undefined }
        return Effect.gen(function* () {
          const kernel = yield* Kernel
          const invocation = yield* CurrentInvocation
          if (input.tasks.length > maxTasksPerCall)
            return yield* new DelegationRefused({
              message: `${input.tasks.length} tasks in one call exceed the limit of ${maxTasksPerCall}`,
              hint: 'Split the work into several agent.delegate calls, or raise the cap: notre config set delegation.maxTasksPerCall <n> --scope installation (at most 64).',
            })
          const parent = yield* kernel.invoke(threadsGet, { thread: parentId }).pipe(Effect.mapError(failure(`threads.get ${parentId}`)))
          const above = yield* byChild(parentId)
          const caller = yield* callerRun
          // A turn being stopped at its time limit starts nothing that would outlive it.
          if (Option.exists(above, row => row.time_limit_by !== null && Option.exists(caller, run => TimeLimits.covers(row, run))))
            return yield* new DelegationRefused({
              message: 'the time limit of this subagent was reached: no subagent was started',
              hint: 'End your turn now; your work is kept, and your coordinator is told.',
            })
          const depth = Option.match(above, { onNone: () => 0, onSome: row => row.depth }) + 1
          if (depth > maxDepth)
            return yield* new DelegationRefused({
              message: `delegation depth ${depth} exceeds the limit ${maxDepth}`,
              hint: 'Do this task yourself, or raise the cap: notre config set delegation.maxDepth <n> --scope installation (at most 5).',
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
              message: `${TextKit.plural({ count: working.size, one: 'subagent' })} working or in line (of ${maxChildren} allowed) and ${input.tasks.length} more would exceed maxChildren`,
              hint: 'Wait for them to finish, or raise the cap: notre config set delegation.maxChildren <n> --scope installation (at most 32).',
            })
          if (uncollected + input.tasks.length > maxUncollected)
            return yield* new DelegationRefused({
              message: `${TextKit.plural({ count: uncollected, one: 'subagent result' })} uncollected (of ${maxUncollected} allowed) and ${input.tasks.length} more would exceed maxUncollected`,
              // `delegation.report` is not a tool an agent may call: their batch's report posts them here when its last
              // child ends, and `agent.children` shows one without taking it.
              hint: 'Their report posts them in this thread once their batch ends (wake: "each" posts each as it ends); agent.children reads one now without collecting it. Otherwise raise the cap: notre config set delegation.maxUncollected <n> --scope installation (at most 200), or delegate fewer at once.',
            })
          if (loadBelow !== undefined) {
            const metrics = yield* kernel.invokeEncoded('machine.metrics', {}).pipe(Effect.option)
            const load = Option.flatMap(metrics, hostLoadOf)
            if (Option.isSome(load) && load.value >= loadBelow)
              return yield* new DelegationRefused({
                message: `machine load ${load.value} is at or above ${loadBelow}: no subagent was started`,
                hint: 'Wait for running subagents to finish, or raise the cap: notre config set delegation.loadBelow <n> --scope installation.',
              })
          }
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
                message: `task ${index + 1} names agent ${task.agent} and model ${task.model ?? ''}, which the ${named} agent CLI runs: no subagent was started`,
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
          // at a time so a large batch on a loaded host does not run every checkout at once. An undo asks
          // for every child's folder, so one a sibling's failure interrupts mid-checkout is removed too.
          if (input.workspace === 'isolated' && project !== null)
            yield* Effect.forEach(
              created,
              entry =>
                kernel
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
                  ),
              { concurrency: workspaceCreatesAtOnce, discard: true },
            )
          if (input.workspace !== 'isolated') {
            const { owner } = yield* sharedFolder.ownerOf(parentId).pipe(Effect.mapError(storage('read whose folder the coordinator works in')))
            const hadWorkspace = yield* SharedFolder.hasWorkspace(owner).pipe(Effect.mapError(storage('read the workspace of the coordinator')))
            // A coordinator at work is in its folder already, whichever that is. One that never ran and has no workspace
            // has no folder to share yet: its children then follow the installation's setting, as before.
            const atWork = Option.exists(caller, detail => detail.threadId === parentId)
            if (hadWorkspace || atWork)
              yield* Effect.forEach(created, ({ child }) => sharedFolder.share({ child: child.id, coordinator: parentId, hadWorkspace }), {
                discard: true,
              }).pipe(Effect.mapError(storage('record whose folder the subagent works in')))
          }
          // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- ordered, fail-fast posts
          for (const { task, child, title } of created) {
            const { agent, model } = runOf(task)
            // An agent's own messages are never input to it: a task the coordinator posts to a child running the same
            // agent (the default one, typically) would leave the child with nothing to run. That task is posted by the
            // delegation instead, on the coordinator's behalf. A profile a CLI runs answers as that CLI.
            const answersAs = agent === undefined ? undefined : (harnessOf(agent) ?? agent)
            const sameAgent =
              invocation.participant.kind === 'agent' && [agent, answersAs].some(id => id === undefined || `agent:${id}` === invocation.participant.id)
            const minutes = task.timeLimitMinutes ?? null
            const endsAt = minutes === null ? null : TimeLimits.endsAt({ from: at, minutes })
            const text = minutes === null || endsAt === null ? task.task : `${task.task}\n\n${TimeLimits.note({ minutes, endsAt })}`
            const post = kernel.invoke(messagesSend, { thread: child.id, parts: [{ _tag: 'Text', text }] }).pipe(Effect.mapError(failure('messages.send')))
            yield* sameAgent
              ? post.pipe(
                  withInvocation({ ...invocation, participant: { id: `delegation:${parentId}`, kind: 'automation', onBehalfOf: invocation.participant } }),
                )
              : post
            // The run id is chosen here, so the wake trigger can watch it before the child starts (agent.run takes it).
            const runId = WallClock.randomId()
            yield* sql`INSERT INTO delegations (child_thread, parent_thread, run_id, agent, title, task, depth, created_at, parent_run, time_limit_minutes,
              time_limit_ends_at) VALUES (${child.id}, ${parentId}, ${runId}, ${agent ?? null}, ${title}, ${task.task}, ${depth}, ${at}, ${parentRun}, ${minutes},
              ${endsAt})`.pipe(Effect.mapError(storage('record delegation')))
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
            note: `${TextKit.plural({ count: children.length, one: 'subagent' })} started. End your turn now: you will be woken with ${each ? 'each result as it arrives' : 'all results once every subagent finished'}.`,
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
          // One stopped at a time limit stays stopped until somebody goes on with it: the results wait in its thread.
          if (Option.exists(yield* byChild(parentThreadId), row => TimeLimits.holds(row, latest))) return null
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
            .pipe(AskedAddress.ownRow(messagesSend.id, reader.thread), Effect.mapError(failure('messages.send')))

          return { messageId: message.id, thread: reader.thread }
        })

      /**
       * Wakes the thread a notice reached. A coordinator that cannot be woken (its agent refuses to run) is a dead end:
       * the notice goes one level up with the reason, so a failure always reaches a turn that runs. Woken by a sweep, it
       * acts for the person of the turn that delegated the children (`delegatedBy`).
       */
      const wakeReader = (input: {
        readonly thread: string
        readonly delegatedBy: ReadonlyArray<string | null>
        readonly text: string
        readonly results: DelegationResults
      }): Effect.Effect<string | null, DelegationFailure, Kernel> =>
        wakeCoordinator(input.thread).pipe(
          actingForTurn(input.delegatedBy),
          Effect.catch(error =>
            Effect.gen(function* () {
              const above = yield* byChild(input.thread)
              if (Option.isNone(above)) return yield* error
              const text = `Could not wake "${above.value.title}" (${error.message}); the notification it was given:\n\n${input.text}`
              const posted = yield* deliver({ thread: above.value.parent_thread, text, results: input.results })
              return yield* wakeReader({
                thread: posted.thread,
                text,
                results: input.results,
                delegatedBy: [above.value.parent_run, above.value.run_id],
              })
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
        readonly laterBrief: boolean
      }) =>
        Effect.gen(function* () {
          if (Option.isSome(child.live)) return null
          // `task` is the first one: restating it would have the child do that again instead of what it was sent since.
          if (child.laterBrief) return null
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

      // The report and the lifecycle follower can see the same end. Keep the first observation,
      // including when a later turn has already consumed the wake by the time the report fires.
      const recordWait = (run: { runId: string; kind: string; updatedAt: number }, threadId: string, result: ReturnType<typeof lastResult>) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const kinds = yield* TurnRuns.kindsOf(kernel)
          if (!kinds.has(run.kind)) return
          const text = yield* result
          const wakes = yield* kernel.invoke(triggersList, { threadId, enabled: true }).pipe(
            Effect.map(list => JSON.stringify(list.map(t => ({ id: t.id, type: t.source.type, at: t.nextAt })))),
            Effect.orElseSucceed(() => null),
          )
          const jobs = yield* kernel.invoke(runsList, { threadId, states: ['queued', 'running', 'waiting', 'waitingApproval'], limit: 1000 }).pipe(
            Effect.map(list => JSON.stringify(list.filter(job => !kinds.has(job.kind)).map(job => ({ id: job.runId, kind: job.kind })))),
            Effect.orElseSucceed(() => null),
          )
          const dead = (yield* placementsOf([threadId])).get(threadId)?.wake?.dead ?? null
          yield* sql`INSERT INTO delegation_turn_waits (run_id, child_thread, ended_at, wakes, jobs, dead, ending)
            VALUES (${run.runId}, ${threadId}, ${run.updatedAt}, ${wakes}, ${jobs}, ${dead}, ${text?.slice(-256) ?? null})
            ON CONFLICT (run_id) DO NOTHING`
        }).pipe(Effect.catchCause(cause => Effect.logWarning('Could not record subagent waits', { runId: run.runId, cause })))

      const report = (input: typeof delegationReport.input.Type) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const found = (yield* byRuns(input.runIds)).filter(row => row.parent_thread === input.parentThreadId)
          if (found.length === 0)
            return yield* new DelegationRefused({
              message: `no subagent of ${input.parentThreadId} has run ${input.runIds.join(', ')}`,
              hint: 'List subagents with agent.children.',
            })
          // A child reports once: a trigger delivery replayed after a crash, or a retry of a failed wake, reports no
          // message and wakes nobody for a child whose results the coordinator already read.
          const rows = found.filter(row => row.reported_at === null)
          if (rows.length === 0) return { messageId: '', runId: null, reported: [] }
          const delegatedBy = [...rows.map(row => row.parent_run), ...rows.map(row => row.run_id)]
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
              const ran = Option.getOrUndefined(Option.flatMap(run, detail => decodeRunAccount(detail.input)))
              const startedAt = Option.getOrNull(Option.map(run, detail => detail.createdAt))
              const state = Option.match(run, { onNone: () => 'unknown', onSome: detail => detail.state })
              const answer = yield* lastAnswer(row.child_thread)

              const text = runAnswer({ answer, run: Option.getOrNull(run) })
              if (Option.isSome(run) && RunStates.isTerminal(run.value.state)) yield* recordWait(run.value, row.child_thread, Effect.succeed(text))
              const wake =
                Option.isNone(live) && Option.exists(run, detail => detail.state === 'completed')
                  ? (yield* placementsOf([row.child_thread])).get(row.child_thread)?.wake
                  : null
              const waiting =
                wake == null
                  ? null
                  : (wake.dead ?? (wake.at === null ? wake.on : `Wakes ${TextKit.until({ now: yield* Clock.currentTimeMillis, at: wake.at })}`))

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
                laterBrief: row.later_brief_at !== null,
                limitResumedRun: row.limit_resumed_run,
                resumedTo: row.limit_resumed_to,
                limitPromisedRun: row.limit_promised_run,
                resolvedAt: row.resolved_at,
                timeLimitHitAt: row.time_limit_hit_at,
                startedAt,
                failedAt: Option.match(run, { onNone: () => row.created_at, onSome: detail => detail.updatedAt }),
                kind: Option.match(run, { onNone: () => '', onSome: detail => detail.kind }),
                state: waiting === null ? state : ('waiting' as const),
                reason: waiting ?? Option.getOrNull(Option.flatMap(run, detail => Option.fromNullishOr(detail.reason))),
                runAccount: ran?.account ?? ran?.route?.account ?? ran?.execution?.account ?? null,
                atLimit: Option.getOrNull(Option.flatMap(run, detail => Option.fromNullishOr(TimeLimits.ended(row, detail)))),
                stoppedByCoordinator: Option.exists(run, detail => detail.stoppedBy?.thread === row.parent_thread),
                text,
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
                  const invocation = yield* CurrentInvocation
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
                          message: `agent.run on the resumed subagent failed: ${error._tag}`,
                          hint: 'The subagent did not finish its task; run it again with agent.run, or disable delegation.handbackAdvice.',
                        }),
                    ),
                    // The row already names the new run: a resume that could not start is the child's last answer.
                    Effect.ignore,
                  )

                  return [child.runId]
                }).pipe(actingForTurn([child.runId])),
              // One nudge at a time: a resumed child reads the task restated after its own answer, in thread order.
              { concurrency: 1 },
            )).flat(),
          )
          const working = settled.flatMap(child => (Option.isSome(child.live) ? [{ ...child, live: child.live.value }] : []))
          const finished = settled.filter(child => !resumedRuns.has(child.runId) && Option.isNone(child.live))
          const limitCandidates = limitResumeEnabled
            ? finished.filter(
                child => child.state === 'failed' && child.reason !== null && SettledTurn.stoppedOnLimit({ state: 'failed', reason: child.reason }),
              )
            : []
          const limitPlans = new Map<string, Extract<LimitResumePlan, { readonly _tag: 'resume' }>>()
          if (limitCandidates.length > 0) {
            const accounts = yield* readAccountLimits
            const turnKinds = yield* TurnRuns.kindsOf(kernel).pipe(Effect.orElseSucceed(() => new Set<string>()))
            yield* Effect.forEach(
              limitCandidates,
              child =>
                Effect.gen(function* () {
                  const plan = yield* limitResumePlanFor({
                    row: {
                      child_thread: child.threadId,
                      parent_thread: input.parentThreadId,
                      title: child.title,
                      agent: child.agent,
                      limit_resumed_run: child.limitResumedRun,
                      time_limit_hit_at: child.timeLimitHitAt,
                      resolved_at: child.resolvedAt,
                    },
                    run: {
                      runId: child.runId,
                      kind: child.kind,
                      state: 'failed',
                      reason: child.reason,
                      updatedAt: child.failedAt,
                      createdAt: child.startedAt ?? child.failedAt,
                    },
                    runAccount: child.runAccount,
                    turnKinds,
                    accounts,
                    now: at,
                  }).pipe(
                    Effect.catchCause(cause =>
                      Effect.as(
                        Effect.logWarning('delegation: a limit stop was not read for the report', { child: child.threadId, cause: String(cause) }),
                        null,
                      ),
                    ),
                  )
                  if (plan?._tag === 'resume') limitPlans.set(child.threadId, plan)
                }),
              { discard: true },
            )
          }
          // A child that ended a later brief on a mail to its coordinator has told it already: the row is closed silently.
          const mailed = new Set(
            (yield* Effect.filter(finished, child =>
              child.laterBrief && child.state === 'completed' && child.startedAt !== null
                ? Effect.gen(function* () {
                    const messages = yield* recentMessages(child.threadId, () => true)
                    const anywhere = yield* laterBriefs.readReturned(child.threadId, child.runId).pipe(Effect.mapError(storage('read returned briefs')))

                    return yield* toldByMail({ parentId: input.parentThreadId, childId: child.threadId, since: child.startedAt ?? 0, messages, anywhere })
                  })
                : Effect.succeed(false),
            )).map(child => child.threadId),
          )
          const shown = finished.filter(child => !mailed.has(child.threadId))
          // The coordinator hears once that a child still works; the row follows the run that works now, so its end reports.
          yield* Effect.forEach(
            working,
            child =>
              Effect.gen(function* () {
                const armed = yield* kernel
                  .invoke(triggersCreate, reportTrigger({ parentId: input.parentThreadId, watched: [child.live.runId], each: false }))
                  .pipe(Effect.mapError(failure('triggers.create')), actingForTurn(delegatedBy))
                yield* sql`UPDATE delegations SET run_id = ${child.live.runId}, trigger_id = ${armed.id}, waiting_at = COALESCE(waiting_at, ${at})
                  WHERE run_id = ${child.runId}`.pipe(Effect.mapError(storage('record waiting child')))
              }),
            { discard: true },
          )
          // A child parked on a spent limit is told by the spent sweep, in one message for all of them, with what to do.
          const parkedOnLimit = (live: (typeof working)[number]['live']) =>
            limitResumeEnabled && live.kind.startsWith(SpentChildren.externalKind) && QuotaWait.holds(live)
          const announced = working.filter(child => child.waitingAt === null && !parkedOnLimit(child.live))
          const waitingOn = (live: (typeof working)[number]['live']) => live.pendingWait?.reason?.label ?? `${live.kind} ${live.state}`
          /**
           * Only a child that finished is reported as a result. A child resumed by this wave hands its task back, so the
           * answer it left is not a result: its entry names the resume and says where the answer comes from. A child whose
           * run replaced a settled one reports the result of that resume, labelled so the coordinator reads where it came
           * from (a child that hands back again after its resume reports that answer as it stands, also labelled).
           */
          const entry = (child: (typeof settled)[number]) => {
            const plan = limitPlans.get(child.threadId)
            if (Option.isSome(child.live))
              return `\n### ${child.title} — waiting (${waitingOn(child.live.value)})\nthread ${child.threadId}\n\nIts turn ended while its work still runs; its result is reported when that ends.\n\n${(child.text ?? '(no answer)').slice(0, 2_000)}`
            if (resumedRuns.has(child.runId))
              return `\n### ${child.title} — ${resumedWords}\nthread ${child.threadId}\n\nIt was started again with the task restated; the answer of that run is its result.`
            if (plan !== undefined)
              return `\n### ${child.title} — ${plan.words}\nthread ${child.threadId}\n\nGiving the work to another subagent that way (the same title, or a task naming this thread) cancels the resume.\n\n${(child.text ?? '(no answer)').slice(0, 6_000)}`
            if (child.state === 'completed' && child.resumedTo === child.runId)
              return `\n### ${child.title} — went on by itself and finished\nthread ${child.threadId}\n\nIts earlier turn stopped on a limit; this result follows that earlier report.\n\n${(child.text ?? '(no answer)').slice(0, 6_000)}`

            return `\n### ${child.title} — ${child.atLimit ?? `${child.state}${child.reason === null ? '' : ` (${child.reason})`}`}${child.alreadyResumed ? ` (${resumedWords})` : ''}\nthread ${child.threadId}\n\n${child.atLimit === null ? '' : `${TimeLimits.goOn}\n\n`}${(child.text ?? '(no answer)').slice(0, 6_000)}`
          }
          const turnRunId = rows.find(row => row.parent_run !== null)?.parent_run ?? undefined
          const reported = {
            children: [
              ...shown.map(child => ({
                threadId: child.threadId,
                runId: child.runId,
                title: child.title,
                state: limitPlans.has(child.threadId) ? 'waiting' : child.state,
                text: (child.text ?? '').slice(0, 2_000),
                ...(limitPlans.has(child.threadId)
                  ? { reason: limitPlans.get(child.threadId)?.words ?? '' }
                  : child.reason === null
                    ? {}
                    : { reason: child.reason }),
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
          const told = settled.filter(child =>
            Option.isNone(child.live) ? !mailed.has(child.threadId) : child.waitingAt === null && !parkedOnLimit(child.live.value),
          )
          const toldThreads = new Set(told.map(child => child.threadId))
          const stillOpen = yield* openFailures({ sql, parentThreadId: input.parentThreadId }).pipe(
            Effect.map(open => open.filter(child => !toldThreads.has(child.threadId))),
            Effect.catchCause(cause => Effect.as(Effect.logWarning('delegation could not list the open failures for a report', cause), [])),
          )
          const text = [
            `Subagent result${shown.length === 1 ? '' : 's'} (${shown.length} reported):`,
            ...told.map(entry),
            ...(stillOpen.length === 0 ? [] : [openFailuresText(stillOpen)]),
          ].join('\n')
          const promised = finished.filter(child => limitPlans.has(child.threadId))
          if (promised.length > 0)
            yield* Effect.forEach(
              promised,
              child =>
                sql`UPDATE delegations SET limit_promised_run = ${child.runId} WHERE child_thread = ${child.threadId}`.pipe(
                  Effect.mapError(storage('record limit promise')),
                ),
              { discard: true },
            )
          // A child whose work still runs, already announced, is followed silently: its own end reports.
          const posted =
            told.length === 0
              ? { messageId: '', thread: input.parentThreadId }
              : yield* deliver({ thread: input.parentThreadId, text, results }).pipe(
                  Effect.onError(() =>
                    Effect.forEach(
                      promised,
                      child =>
                        Effect.ignore(
                          sql`UPDATE delegations SET limit_promised_run = NULL WHERE child_thread = ${child.threadId} AND limit_promised_run = ${child.runId}`,
                        ),
                      { discard: true },
                    ),
                  ),
                )
          const reportedIds = finished.map(child => child.runId)
          if (finished.length > 0)
            yield* Effect.forEach(
              finished.filter(child => !limitPlans.has(child.threadId)),
              child =>
                Effect.ignore(
                  sql`UPDATE delegations SET limit_promised_run = NULL, limit_resumed_to = NULL
                    WHERE child_thread = ${child.threadId} AND (limit_promised_run IS NOT NULL OR limit_resumed_to IS NOT NULL)`,
                ),
              { discard: true },
            )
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
                  .pipe(Effect.mapError(failure('triggers.create')), actingForTurn(delegatedBy))
                yield* sql`UPDATE delegations SET trigger_id = ${armed.id} WHERE trigger_id = ${triggerId} AND reported_at IS NULL`.pipe(
                  Effect.mapError(storage('record resume trigger')),
                )
                yield* Effect.ignore(kernel.invoke(triggersDisable, { id: triggerId }))
              }
            }
            // A wave that only handed its tasks back wakes nobody: the resumed children wake the coordinator with their
            // results, and the message above already says what was started again. A coordinator that stopped every child
            // that finished already knows: their results are posted, nobody is woken.
            // So does one that set its own wake on the run, or was mailed by the child.
            const knows = yield* Effect.forEach(finished, child =>
              child.stoppedByCoordinator || mailed.has(child.threadId)
                ? Effect.succeed(true)
                : wakesItself({ parentId: input.parentThreadId, runId: child.runId, state: child.state }),
            )
            if (knows.every(Boolean)) return { messageId: posted.messageId, runId: null, reported: reportedIds }

            return { messageId: posted.messageId, runId: yield* wakeReader({ thread: posted.thread, text, results, delegatedBy }), reported: reportedIds }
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
                // One that ended holds its limit until the next look closes it: nothing is left to stop.
                ...(row.time_limit_ends_at === null || reading?.state !== 'running' ? {} : { timeLimitAt: row.time_limit_ends_at }),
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

      const timeLimits = new TimeLimits({ sql, byChild, starting, storage, lastAnswer, deliver, wakeReader })

      const timeLimit = Effect.fn('agent time limit')(function* (input: typeof agentTimeLimit.input.Type) {
        const invocation = yield* CurrentInvocation
        const found = yield* byChild(input.childThreadId)
        if (Option.isNone(found))
          return yield* new DelegationRefused({ message: `${input.childThreadId} is no subagent`, hint: 'List them with agent.children.' })
        const { above, stopping } = yield* timeLimits.stoppingAbove(input.childThreadId)
        const caller = invocation.scope.thread
        if (!(yield* callerIsPerson) && (caller === undefined || !above.includes(caller)))
          return yield* new DelegationRefused({
            message: 'only a person, or a coordinator above a subagent, sets its time limit',
            hint: 'Tell your coordinator how much longer you need.',
          })
        if (stopping)
          return yield* new DelegationRefused({
            message: 'a subagent above this one is being stopped at its time limit, and this one with it',
            hint: 'Send it a message once it stopped: it goes on then.',
          })
        if (input.minutes !== null && !(yield* timeLimits.busy(input.childThreadId)))
          return yield* new DelegationRefused({
            message: 'this subagent has ended: there is nothing to limit',
            hint: 'Send it a message first, then set the limit.',
          })
        const changed = yield* timeLimits.set({ child: input.childThreadId, parent: found.value.parent_thread, minutes: input.minutes })
        if (changed === null)
          return yield* new DelegationRefused({
            message: 'this subagent is being stopped at its time limit',
            hint: 'Send it a message once it stopped: it goes on then.',
          })

        return { childThreadId: input.childThreadId, endsAt: changed.endsAt }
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
      // Only stamped steps can contribute a CLI child. Keep empty positions for the transcript limit,
      // and check the last message through messages.list on every refresh, including permission checks.
      const recentSteps = new Map<
        string,
        {
          readonly id: string
          readonly seq: number
          readonly steps: ReadonlyArray<Message | undefined>
        }
      >()
      /**
       * The turn's messages, newest first in pages, until the pages reach back before the turn started. A turn's start
       * is usually a few dozen messages back on a long thread, so the pages start small and grow: the facts poll reads
       * this for every parent of a mirrored row, and a full first page cost each one ~0.8 MB on a coordinator thread.
       */
      const turnMessages = (threadId: string, startedAt: number, pages = activityPages) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const key = pages === activityPages ? JSON.stringify([yield* SharedSubagents.viewerKey, threadId, startedAt]) : undefined
          const known = key === undefined ? undefined : recentSteps.get(key)
          const step = (message: Message) => (Option.isSome(stepStampOf(message)) ? message : undefined)
          const remember = (head: Message, steps: ReadonlyArray<Message | undefined>) => {
            if (key !== undefined) {
              recentSteps.delete(key)
              recentSteps.set(key, { id: head.id, seq: head.seq, steps })
              const oldest = recentSteps.keys().next()
              if (recentSteps.size > 16 && !oldest.done) recentSteps.delete(oldest.value)
            }

            return steps.filter(message => message !== undefined)
          }
          if (known !== undefined) {
            const page = yield* kernel.invoke(messagesList, { thread: threadId, order: 'asc', cursor: Math.max(0, known.seq - 1), limit: 100 })
            const head = page.messages.at(-1)
            if (head !== undefined && page.messages[0]?.id === known.id && page.next === null) {
              const added = page.messages.slice(1).reverse().map(step)

              return remember(head, [...added, ...known.steps].slice(0, pages * 500))
            }
          }
          const { messages } = yield* MessagePages.upTo(page => kernel.invoke(messagesList, page), {
            query: { thread: threadId, order: 'desc', limit: startedAt > 0 ? 25 : 500 },
            atMost: pages * 500,
            enough: read => (read.at(-1)?.at ?? 0) < startedAt,
          })

          return key === undefined || messages[0] === undefined ? messages : remember(messages[0], messages.map(step))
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
        readonly row: Pick<Row, 'run_id' | 'child_thread' | 'title' | 'task' | 'created_at'> & Partial<Pick<Row, 'time_limit_ends_at'>>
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
            ...(settled || typeof input.row.time_limit_ends_at !== 'number' ? {} : { timeLimitAt: input.row.time_limit_ends_at }),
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
      /** The run states a live child has: every state that still goes, the list `agent-loop` reads as working or waiting. */
      const goingStates = ['queued', 'running', 'waitingApproval', 'waiting', 'paused'] as const
      /**
       * The children of a parent that are live now: their delegated run still goes, a later turn of theirs does, or their
       * batch waits to start them. One going-run read (few ever run) finds them among hundreds without reading every child.
       */
      const liveRowsOf = (parent: string) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const going = yield* kernel
            .invoke(runsList, { states: [...goingStates], limit: 1000 })
            .pipe(Effect.mapError(failure('reading the running subagents')))
          const runIds = [...new Set(going.map(run => run.runId))]
          const threads = [...new Set([...going.flatMap(run => (run.threadId === null ? [] : [run.threadId])), ...starting])]
          const terms = [...(runIds.length === 0 ? [] : [sql.in('run_id', runIds)]), ...(threads.length === 0 ? [] : [sql.in('child_thread', threads)])]
          if (terms.length === 0) return []

          return yield* Effect.flatMap(
            sql`SELECT ${sql.literal(factColumns)} FROM delegations WHERE parent_thread = ${parent} AND ${sql.or(terms)} ORDER BY created_at, rowid`,
            decodeFacts,
          ).pipe(Effect.mapError(storage('read delegations')))
        })
      /**
       * The recent settled children of a coordinator, oldest first, chosen by when they ENDED: the newest `recentSettled`
       * by their runs' `updatedAt` (a child created long ago that finished today is shown). Only the children's ids and one
       * run per child are read; the rows of the chosen ones are read after. A child with no turn run falls back to the
       * newest by creation, and only when fewer than `recentSettled` ended children exist.
       */
      const settledRowsOf = (parent: string, liveIds: ReadonlySet<string>) =>
        Effect.gen(function* () {
          const ids = yield* sql<{ readonly child_thread: string }>`SELECT child_thread FROM delegations WHERE parent_thread = ${parent}`.pipe(
            Effect.mapError(storage('read delegations')),
          )
          const candidates = ids.map(row => row.child_thread).filter(id => !liveIds.has(id))
          // A thread without settled children asks nothing about runs.
          if (candidates.length === 0) return []
          const kernel = yield* Kernel
          const turnKinds = yield* TurnRuns.kindsOf(kernel).pipe(Effect.mapError(failure('reading the turn kinds')))
          const newest = yield* TurnRuns.newestOf({ threads: candidates, kinds: turnKinds, limit: recentSettled }).pipe(
            Effect.mapError(failure('reading the runs of the subagents')),
          )
          // `newestOf` gives one run per thread, newest first, cut at the limit: its threads are the ended ones, in that order.
          const chosen = newest.flatMap(run => (run.threadId === null ? [] : [run.threadId]))
          const fill = recentSettled - chosen.length
          if (fill > 0) {
            const chosenSet = new Set(chosen)
            const byCreated = yield* newestByParent({ parent, limit: recentSettled + liveIds.size + chosenSet.size })
            for (const row of byCreated.toReversed()) {
              if (chosen.length >= recentSettled) break
              if (liveIds.has(row.child_thread) || chosenSet.has(row.child_thread)) continue
              chosen.push(row.child_thread)
              chosenSet.add(row.child_thread)
            }
          }
          if (chosen.length === 0) return []
          // INDEXED BY: with one or a few ids SQLite would take the primary key and open each row with its task text; the
          // facts index covers every column read here.
          const picked =
            yield* sql`SELECT ${sql.literal(factColumns)} FROM delegations INDEXED BY delegations_facts WHERE parent_thread = ${parent} AND ${sql.in('child_thread', chosen)} ORDER BY created_at, rowid`.pipe(
              Effect.flatMap(decodeFacts),
              Effect.mapError(storage('read delegations')),
            )

          return picked
        })
      /** How many children a coordinator ever had, without reading a row of them: the count the card's finished line keeps. */
      const childCountOf = (parent: string) =>
        sql<{ readonly count: number }>`SELECT COUNT(*) AS count FROM delegations WHERE parent_thread = ${parent}`.pipe(
          Effect.map(rows => rows[0]?.count ?? 0),
          Effect.mapError(storage('count delegations')),
        )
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
          // Delegations: every live child is kept and the recent settled ones are capped. Only those rows are read, with
          // their placements and runs: a 600-child coordinator no longer reads all 600 for the first page the card shows.
          const live = yield* liveRowsOf(threadId)
          const liveIds = new Set(live.map(row => row.child_thread))
          const recent = yield* settledRowsOf(threadId, liveIds)
          const rows = [...live, ...recent]
          const total = yield* childCountOf(threadId)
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
          const settledRows = states
            .filter(state => !isActive(state))
            .toSorted((a, b) => endedAt(b) - endedAt(a) || a.row.created_at - b.row.created_at)
            .slice(0, recentSettled)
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
          const settledCount = total - activeRows.length + settledAll.filter(child => !listed.has(child.id)).length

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
       * Whether this child's turn ended and its report trigger went off without ever firing: the trigger of a batch ends
       * itself once no run of it can move, which a run whose record is gone never lets it count as finished. No report
       * comes by itself then, and a child kept busy by other turns is never idle long enough for the sweep below.
       */
      const lostItsReport = Effect.fnUntraced(function* (row: Facts) {
        if (row.trigger_id === null) return false
        const kernel = yield* Kernel
        const trigger = yield* Effect.option(kernel.invoke(triggersGet, { id: row.trigger_id }))
        if (Option.isNone(trigger) || trigger.value.enabled || trigger.value.fires > 0) return false
        const run = yield* Effect.option(kernel.invoke(runsGet, { runId: row.run_id }))
        if (Option.isNone(run) || !RunStates.isTerminal(run.value.state)) return false

        return (yield* kernel.invoke(threadsGet, { thread: row.child_thread })).archivedAt === null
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
              if (yield* lostItsReport(row)) {
                yield* report({ parentThreadId: row.parent_thread, runIds: [row.run_id] })
                return
              }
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
                // Nothing was posted, so the next sweep may retry.
                Effect.onError(() =>
                  Effect.ignore(sql`UPDATE delegations SET stalled_at = NULL WHERE child_thread = ${row.child_thread} AND stalled_at = ${now}`),
                ),
              )
              if (latest === undefined) yield* leaveBatch(row)
              yield* wakeReader({ thread: posted.thread, text, results, delegatedBy: [row.parent_run, row.run_id] })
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
      /** Tells the coordinator once that a turn promised to continue by itself failed after all. */
      const announceFailedAfterAll = ({ row, run }: { readonly row: LimitRow; readonly run: RunSummary }) =>
        Effect.gen(function* () {
          const claimed = yield* sql`UPDATE delegations SET limit_noted_run = ${run.runId}
            WHERE child_thread = ${row.child_thread} AND (limit_noted_run IS NULL OR limit_noted_run <> ${run.runId}) RETURNING child_thread`.pipe(
            Effect.mapError(storage('record limit notice')),
          )
          if (claimed.length === 0) return
          const answer = (runAnswer({ answer: yield* lastAnswer(row.child_thread), run }) ?? '(no answer)').slice(0, 2_000)
          const text = `Subagent failed after all:\n\n### ${row.title} — failed\nthread ${row.child_thread}\n\nIt stopped on a limit and the report said it would continue by itself, but the resume could not start, so it failed after all.\n\n${answer}`
          const results: DelegationResults = {
            children: [
              {
                threadId: row.child_thread,
                runId: run.runId,
                title: row.title,
                state: 'failed',
                text: answer,
                ...(run.reason === null ? {} : { reason: run.reason }),
              },
            ],
            resumed: [],
            ...(row.parent_run === null ? {} : { turnRunId: row.parent_run }),
          }
          const posted = yield* Effect.exit(
            Effect.flatMap(deliver({ thread: row.parent_thread, text, results }), posted =>
              Effect.as(wakeReader({ thread: posted.thread, text, results, delegatedBy: [row.parent_run, row.run_id] }), posted),
            ),
          )
          if (Exit.isFailure(posted)) {
            yield* Effect.ignore(
              sql`UPDATE delegations SET limit_noted_run = ${row.limit_noted_run} WHERE child_thread = ${row.child_thread} AND limit_noted_run = ${run.runId}`,
            )
            yield* Effect.logWarning('delegation: a coordinator was not told its limit resume failed after all', {
              child: row.child_thread,
              cause: String(posted.cause),
            })
            return
          }
          yield* sql`UPDATE delegations SET limit_promised_run = NULL
            WHERE child_thread = ${row.child_thread} AND limit_promised_run = ${run.runId}`.pipe(Effect.mapError(storage('clear limit promise')))
        })

      /** Tells the coordinator once that a stopped child was not started again because another subagent took its work. */
      const announceNotStarted = ({ row, run, otherChild }: { readonly row: LimitRow; readonly run: RunSummary; readonly otherChild: LimitResumeOtherChild }) =>
        Effect.gen(function* () {
          const claimed =
            yield* sql`UPDATE delegations SET limit_resumed_run = ${run.runId}, limit_resumed_at = NULL, limit_noted_run = ${run.runId}, limit_promised_run = NULL
            WHERE child_thread = ${row.child_thread} AND limit_resumed_run IS ${row.limit_resumed_run} AND resolved_at IS NULL RETURNING child_thread`.pipe(
              Effect.mapError(storage('claim limit notice')),
            )
          if (claimed.length === 0) return
          const why =
            otherChild.why === 'same-title'
              ? `another subagent "${otherChild.title}" (thread ${otherChild.threadId}) has the same title`
              : `another subagent "${otherChild.title}" (thread ${otherChild.threadId}) names its thread in its task`
          const text = `Subagent not started again:\n\n### ${row.title}\nthread ${row.child_thread}\n\nIt stopped on a limit and was not started again because you gave its work to another subagent: ${why}.\nSend it a message to start it yourself.`
          const results: DelegationResults = {
            children: [
              {
                threadId: row.child_thread,
                runId: run.runId,
                title: row.title,
                state: 'cancelled',
                text: '',
                reason: 'not started again: another subagent took the work',
              },
            ],
            resumed: [],
            ...(row.parent_run === null ? {} : { turnRunId: row.parent_run }),
          }
          const posted = yield* Effect.exit(
            Effect.flatMap(deliver({ thread: row.parent_thread, text, results }), posted =>
              Effect.as(wakeReader({ thread: posted.thread, text, results, delegatedBy: [row.parent_run, row.run_id] }), posted),
            ),
          )
          if (Exit.isFailure(posted)) {
            yield* Effect.ignore(
              sql`UPDATE delegations SET limit_resumed_run = ${row.limit_resumed_run}, limit_resumed_at = ${row.limit_resumed_at}, limit_noted_run = ${row.limit_noted_run},
                limit_promised_run = ${row.limit_promised_run} WHERE child_thread = ${row.child_thread} AND limit_noted_run = ${run.runId}`,
            )
            yield* Effect.logWarning('delegation: a coordinator was not told its stopped child was not started again', {
              child: row.child_thread,
              cause: String(posted.cause),
            })
          }
        })

      const resumeLimited = Effect.gen(function* () {
        const kernel = yield* Kernel
        const now = yield* Clock.currentTimeMillis
        const open = yield* Effect.flatMap(
          sql`SELECT child_thread, parent_thread, agent, limit_resumed_run, limit_resumed_at, limit_resumed_to, limit_promised_run, limit_noted_run,
            resolved_at, parent_run, title, trigger_id, run_id, reported_at, spent_stop, spent_moved_run, time_limit_hit_at FROM delegations
            WHERE resolved_at IS NULL ORDER BY created_at, child_thread`,
          decodeLimitRows,
        ).pipe(Effect.mapError(storage('read delegations')))
        if (open.length === 0) return
        const turnKinds = yield* TurnRuns.kindsOf(kernel)
        const turns = yield* TurnRuns.latestOfFailed({
          threads: open.map(row => row.child_thread),
          turnKinds,
          always: open.flatMap(row => (row.limit_resumed_run === null ? [] : [row.child_thread])),
          // Most children that ever failed did so on something no wait fixes: their turns are not read every minute.
          worth: SettledTurn.stoppedOnLimit,
        })
        // One whose own time limit passed since that turn started stays as it is.
        const rows = open.filter(row => {
          const latest = turns.get(row.child_thread)
          return latest === undefined || !TimeLimits.covers(row, latest)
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
          return latest !== undefined && LimitResume.answeredRun(row, latest.runId, now) === null && SettledTurn.stoppedOnLimit(latest)
        }
        // A turn a person or the fleet routed reads its account here; a kernel without ai-accounts skips neither. Nearly every
        // sweep finds no child that waits for a limit, so the accounts are read for one that does, not every minute.
        const accounts: ReadonlyArray<AccountLimit> = !rows.some(waitsForLimit) ? [] : yield* readAccountLimits
        yield* Effect.forEach(
          rows,
          row =>
            Effect.gen(function* () {
              const latest = turns.get(row.child_thread)
              if (latest === undefined || moved.has(row.child_thread)) return
              // Its own work succeeded since the resume, so a later limit failure may be started again.
              if (latest.state === 'completed') {
                if (row.limit_resumed_run === null && row.limit_promised_run === null) return
                if (row.reported_at === null) return
                yield* sql`UPDATE delegations SET limit_resumed_run = NULL, limit_promised_run = NULL, limit_resumed_to = NULL
                  WHERE child_thread = ${row.child_thread}`.pipe(Effect.mapError(storage('clear limit resume')))
                return
              }
              // Settled without the run's own record: not a limit, or a failure a resume already answered.
              if (!waitsForLimit(row)) return
              const detail = yield* Effect.option(kernel.invoke(runsGet, { runId: latest.runId }))
              const ran = Option.getOrUndefined(Option.flatMap(detail, found => decodeRunAccount(found.input)))
              const runAccount = ran?.account ?? ran?.route?.account ?? ran?.execution?.account ?? null
              const plan = yield* limitResumePlanFor({
                row: {
                  child_thread: row.child_thread,
                  parent_thread: row.parent_thread,
                  title: row.title,
                  agent: row.agent,
                  limit_resumed_run: LimitResume.answeredRun(row, latest.runId, now),
                  time_limit_hit_at: row.time_limit_hit_at,
                  resolved_at: row.resolved_at,
                },
                run: {
                  runId: latest.runId,
                  kind: latest.kind,
                  state: 'failed',
                  reason: latest.reason,
                  updatedAt: latest.updatedAt,
                  createdAt: latest.createdAt,
                },
                runAccount,
                turnKinds,
                accounts,
                now,
              })
              if (plan._tag === 'skip') {
                if (plan.why === 'given-away' && plan.otherChild !== undefined) yield* announceNotStarted({ row, run: latest, otherChild: plan.otherChild })
                else if (plan.why === 'closed' && row.limit_promised_run === latest.runId) yield* announceFailedAfterAll({ row, run: latest })
                return
              }
              if (plan.phase === 'wait') return
              // Before the reset, only an agent whose next turn moves to a CLI with room starts now (work item v7k3h8mq).
              const elsewhere = plan.phase === 'now'
              // A child moved to another CLI since it was delegated goes on with the one that ran last.
              const external = latest.kind.startsWith(SpentChildren.externalKind) ? latest.kind.slice(SpentChildren.externalKind.length) : null
              const agent = external !== null && row.agent !== null && turnKinds.has(`${SpentChildren.externalKind}${row.agent}`) ? external : row.agent
              // Read before the claim, so a read that fails leaves the row for the next sweep.
              const first = (yield* tasksOf([row.child_thread])).get(row.child_thread)
              if (first === undefined) return
              const order = yield* lastOrder({ thread: row.child_thread, agent: ran?.agent ?? agent ?? undefined })
              const task = Option.getOrElse(order, () => first)
              // A server that handed its port over starts no run: its claim would hide the child from the next one.
              if (yield* SweepOwner.handedOver(lifetime)) return
              // Claimed before anything starts: every server on this database sweeps the same rows, and only the one whose
              // write still finds the row as it read it starts the child.
              const claimed = yield* sql<{ readonly child_thread: string; readonly limit_promised_run: string | null }>`
                UPDATE delegations SET limit_resumed_run = ${latest.runId}, limit_resumed_at = ${now}
                WHERE child_thread = ${row.child_thread} AND limit_resumed_run IS ${row.limit_resumed_run}
                  AND limit_resumed_at IS ${row.limit_resumed_at} AND resolved_at IS NULL RETURNING child_thread, limit_promised_run`.pipe(
                Effect.mapError(storage('claim limit resume')),
              )
              if (claimed.length === 0) return
              const promised = claimed[0]?.limit_promised_run === latest.runId
              const release = sql`UPDATE delegations SET limit_resumed_run = ${row.limit_resumed_run}, limit_resumed_at = ${row.limit_resumed_at}
                WHERE child_thread = ${row.child_thread} AND limit_resumed_run = ${latest.runId} AND limit_resumed_at = ${now}`
              const runId = WallClock.randomId()
              // Armed before the child starts, as a delegation's trigger is: a resumed child that answers at once reports.
              const armed = yield* kernel.invoke(triggersCreate, reportTrigger({ parentId: row.parent_thread, watched: [runId], each: false })).pipe(
                Effect.mapError(failure('triggers.create')),
                actingForTurn([row.parent_run, row.run_id]),
                // Nothing started, so the next sweep may retry.
                Effect.onError(() => Effect.ignore(release)),
              )
              const recorded = yield* sql`UPDATE delegations SET run_id = ${runId}, trigger_id = ${armed.id}, limit_resumed_run = ${latest.runId},
                limit_resumed_at = ${now}, limit_resumed_to = ${runId}, reported_at = NULL, waiting_at = NULL, stalled_at = NULL, late_run = NULL
                WHERE child_thread = ${row.child_thread} AND limit_resumed_run = ${latest.runId}
                  AND limit_resumed_at = ${now} AND resolved_at IS NULL RETURNING child_thread`.pipe(Effect.mapError(storage('record limit resume')))
              if (recorded.length === 0) {
                yield* Effect.ignore(kernel.invoke(triggersDisable, { id: armed.id }))
                return
              }
              const failStart = (why: string) =>
                Effect.gen(function* () {
                  yield* Effect.ignore(kernel.invoke(triggersDisable, { id: armed.id }))
                  yield* sql`UPDATE delegations SET run_id = ${latest.runId}, trigger_id = ${row.trigger_id}, reported_at = ${row.reported_at},
                    limit_resumed_run = ${latest.runId}, limit_resumed_at = NULL, limit_resumed_to = ${row.limit_resumed_to},
                    limit_promised_run = COALESCE(limit_promised_run, ${row.limit_promised_run})
                    WHERE child_thread = ${row.child_thread} AND run_id = ${runId} AND limit_resumed_at = ${now}`.pipe(
                    Effect.catchCause(cause =>
                      Effect.as(
                        Effect.logWarning('delegation: a failed limit resume was not put back', { child: row.child_thread, cause: String(cause) }),
                        Effect.void,
                      ),
                    ),
                  )
                  if (promised) yield* announceFailedAfterAll({ row: { ...row, limit_resumed_run: latest.runId }, run: latest })
                  else yield* Effect.logWarning('delegation: a limit resume did not start', { child: row.child_thread, why })
                })
              const { sent, started, superseded } = yield* Effect.gen(function* () {
                const invocation = yield* CurrentInvocation
                const sent = yield* kernel
                  .invoke(messagesSend, {
                    thread: row.child_thread,
                    parts: [{ _tag: 'Text', text: LimitResume.text({ task, reason: latest.reason, elsewhere }) }],
                  })
                  .pipe(
                    Effect.mapError(failure('messages.send')),
                    withInvocation({
                      ...invocation,
                      participant: { id: `delegation:${row.parent_thread}`, kind: 'automation', onBehalfOf: invocation.participant },
                    }),
                    Effect.exit,
                  )
                if (Exit.isFailure(sent)) return { sent, started: null, superseded: false }
                const owned = yield* sql`SELECT child_thread FROM delegations WHERE child_thread = ${row.child_thread}
                  AND run_id = ${runId} AND limit_resumed_at = ${now} AND resolved_at IS NULL`.pipe(Effect.mapError(storage('check limit resume')))
                if (owned.length === 0) {
                  yield* Effect.ignore(kernel.invoke(triggersDisable, { id: armed.id }))
                  return { sent, started: null, superseded: true }
                }
                const started = yield* kernel
                  .invokeEncoded('agent.run', { threadId: row.child_thread, runId, ...(agent === null ? {} : { agent }) })
                  .pipe(Effect.flatMap(decodeAgentRun), Effect.exit)

                return { sent, started, superseded: false }
              }).pipe(actingForTurn([latest.runId]))
              if (superseded === true) return
              if (Exit.isFailure(sent) || started === null) {
                yield* failStart('its resume message could not be posted')
                return
              }
              if (Exit.isFailure(started)) {
                yield* failStart('agent.run did not start the turn')
                return
              }
              if (started.value.runId !== runId) {
                yield* kernel
                  .invoke(triggersUpdate, { id: armed.id, ...reportTrigger({ parentId: row.parent_thread, watched: [started.value.runId], each: false }) })
                  .pipe(Effect.mapError(failure('triggers.update')), actingForTurn([row.parent_run, row.run_id]))
                yield* sql`UPDATE delegations SET run_id = ${started.value.runId}, limit_resumed_to = ${started.value.runId}
                  WHERE child_thread = ${row.child_thread}`.pipe(Effect.mapError(storage('record resumed run')))
              }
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
          const answer = (runAnswer({ answer: yield* lastAnswer(row.child_thread), run }) ?? '(no answer)').slice(0, 2_000)
          const atLimit = TimeLimits.ended(row, run)
          const how = atLimit ?? `${run.state}${run.reason === null ? '' : ` (${run.reason})`}`
          const goOn = atLimit === null ? '' : `\n\n${TimeLimits.goOn}`
          const text = `Subagent ended again:\n\n### ${row.title} — ${how}\nthread ${row.child_thread}\nrun ${run.runId} (${run.kind}), after its result was reported${goOn}\n\n${answer}`
          const results: DelegationResults = {
            children: [{ threadId: row.child_thread, runId: run.runId, title: row.title, state: run.state, text: answer, reason: run.reason }],
            resumed: [],
            ...(row.parent_run === null ? {} : { turnRunId: row.parent_run }),
          }
          const posted = yield* deliver({ thread: row.parent_thread, text, results })
          yield* wakeReader({ thread: posted.thread, text, results, delegatedBy: [row.parent_run, row.run_id] })
        })
      /** Tells and wakes the coordinator of a turn that finished after a reported failure or cancellation, so it reads the result. */
      const tellLateCompleted = ({ run, row, earlier }: { readonly run: RunDetail; readonly row: Row; readonly earlier: 'failed' | 'cancelled' }) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          if (run.stoppedBy?.thread === row.parent_thread) return
          const child = yield* kernel.invoke(threadsGet, { thread: row.child_thread })
          if (child.archivedAt !== null) return
          const answer = ((yield* lastResult(row.child_thread)) ?? '(no answer)').slice(0, 2_000)
          const text = `Subagent went on by itself and finished:\n\n### ${row.title} — went on by itself and finished\nthread ${row.child_thread}\nrun ${run.runId} (${run.kind}), after its earlier turn ${earlier === 'failed' ? 'failed' : 'was cancelled'}\n\n${answer}`
          const results: DelegationResults = {
            children: [
              {
                threadId: row.child_thread,
                runId: run.runId,
                title: row.title,
                state: 'completed',
                text: answer,
                ...(run.reason === null ? {} : { reason: run.reason }),
              },
            ],
            resumed: [],
            ...(row.parent_run === null ? {} : { turnRunId: row.parent_run }),
          }
          const posted = yield* deliver({ thread: row.parent_thread, text, results })
          yield* wakeReader({ thread: posted.thread, text, results, delegatedBy: [row.parent_run, row.run_id] })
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
          yield* recordWait(run, run.threadId, lastAnswer(run.threadId).pipe(Effect.map(answer => runAnswer({ answer, run }))))
          // An unreported row is the report trigger's (or the stalled sweep's) to tell; an archived child is closed for good.
          if (row.reported_at === null || row.run_id === runId || row.late_run === runId) return
          if (run.state === 'completed') {
            const lastReported = row.late_run ?? row.run_id
            const last = yield* Effect.option(kernel.invoke(runsGet, { runId: lastReported }))
            if (Option.isNone(last) || (last.value.state !== 'failed' && last.value.state !== 'cancelled')) return
            const earlier = last.value.state
            const claimed = yield* sql`UPDATE delegations SET late_run = ${runId}, late_after = ${cursor}, woken_at = NULL
              WHERE child_thread = ${row.child_thread} AND (late_after IS NULL OR late_after < ${cursor}) RETURNING child_thread`.pipe(
              Effect.mapError(storage('record late run')),
            )
            if (claimed.length === 0) return
            const messages = yield* recentMessages(row.child_thread, () => true)
            const mailed = yield* toldByMail({
              parentId: row.parent_thread,
              childId: row.child_thread,
              since: run.createdAt,
              messages,
              anywhere: true,
            })
            if (mailed) {
              yield* Effect.ignore(sql`UPDATE delegations SET woken_at = ${row.woken_at} WHERE child_thread = ${row.child_thread} AND late_run = ${runId}`)
              return
            }
            yield* Effect.ensuring(tellLateCompleted({ run, row, earlier }), wakeTried(sql`child_thread = ${row.child_thread}`))
            return
          }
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
          Stream.filter(
            event =>
              event.event._tag === 'Lifecycle' && (event.event.state === 'failed' || event.event.state === 'cancelled' || event.event.state === 'completed'),
          ),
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
       * The open asks behind the ready items, by thread: an item's `thread` links lead to the ask nodes the workstream
       * holds for that thread (`workstream.thread`), and each ask is read for its own state and owner
       * (`workstream.asks.get`). An ask counts only while it is `open` and no agent owes it: an ask the fleet owes is
       * the agent's own plan, not a person's authorization. Nothing is read when no item needs one.
       */
      const openAsksOf = (ready: ReadonlyArray<typeof FillItem.Type>) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threads = [...new Set(ready.flatMap(item => item.links.filter(link => link.type === 'thread').map(link => link.target)))]
          /** Nothing stands behind the queue, and this is why: the answer carries the reason word, never a cast. */
          const noAsks = (read: AskRead): AskAnswer => ({ byThread: new Map<string, string>(), read })
          if (threads.length === 0) return noAsks('read')
          // No workstream plugin: no ask is known, and the line says so rather than reading as "nobody asked".
          if (!(yield* isLoaded(kernel, 'workstream.thread'))) return noAsks('off')
          const nodes = yield* Effect.forEach(
            threads,
            thread =>
              kernel.invokeEncoded('workstream.thread', { threadId: thread }).pipe(
                Effect.flatMap(decodeFillThreadNodes),
                Effect.map(view => view.nodes.filter(node => node.kind === 'ask').map(node => node.id)),
                Effect.orElseSucceed(() => null),
              ),
            { concurrency: 4 },
          )
          if (nodes.some(list => list === null)) return noAsks('failed')
          const asks = yield* Effect.forEach(
            [...new Set(nodes.flatMap(list => list ?? []))],
            id =>
              kernel.invokeEncoded('workstream.asks.get', { id }).pipe(
                Effect.flatMap(decodeFillAsk),
                Effect.orElseSucceed(() => null),
              ),
            { concurrency: 4 },
          )
          if (asks.some(ask => ask === null)) return noAsks('failed')
          const byThread = new Map<string, string>()
          for (const ask of asks)
            if (ask !== null && ask.state === 'open' && ask.owner !== 'agent')
              for (const thread of ask.threads) if (!byThread.has(thread)) byThread.set(thread, ask.id)
          const answered: AskAnswer = { byThread, read: 'read' }

          return answered
        })
      const clearPause = sql`DELETE FROM delegation_pool_pause WHERE id = 1`.pipe(Effect.mapError(storage('clear the pool pause')))
      // The persisted timestamp survives a restart. This deadline only shortens the loop's next safety tick.
      let retryAt: number | undefined
      const pauseWords = (reason: string, deadline: number) =>
        `Automatic starts paused because ${reason}. The pool will retry one task at ${new Date(deadline).toISOString()}.`
      // The permit covers backlog.start until its run is journaled. An event during a start therefore
      // waits for that reservation to appear in the next pass as a queued or working turn.
      const fill = (input: typeof delegationFill.input.Type) =>
        Semaphore.withPermit(fillLock)(
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const excluded = new Set(input.exclude ?? [])
            // One snapshot: working and queued turns cover the minimum. Parked turns only count against the ceiling.
            const turns = yield* kernel
              .invokeEncoded('runs.list', {
                states: ['running', 'queued', 'waitingApproval', 'paused'],
                limit: 1000,
              })
              .pipe(
                Effect.flatMap(decodeFillRuns),
                Effect.mapError(failure('reading active turns')),
                Effect.map(runs => runs.filter(run => (run.kind ?? '').startsWith('agent.'))),
              )
            const active = turns.filter(run => run.pendingWait == null && run.pendingApproval == null && (run.threadId == null || !excluded.has(run.threadId)))
            const working = active.filter(run => run.state === 'running').length
            const queued = active.filter(run => run.state === 'queued').length
            const occupied = turns.length
            // One machine read answers both guards: the load average a busy host crosses, and the free space a full one
            // leaves. A read nobody answered is no gate at all; the load gate still refuses its own unknown.
            const metrics = Option.getOrNull(Option.flatMap(yield* kernel.invokeEncoded('machine.metrics', {}).pipe(Effect.option), decodeFillLoad))
            const load = metrics?.load?.one ?? null
            const diskFreeBytes = metrics?.disk?.availableBytes ?? null
            const items = yield* kernel.invokeEncoded('backlog.list', { ready: true, ...(input.tag === undefined ? {} : { tag: input.tag }) }).pipe(
              Effect.flatMap(decodeFillItems),
              Effect.map(list => list.items),
              Effect.mapError(failure('reading the ready queue')),
            )
            const ready = items.filter(item => item.createdBy.kind !== 'service')
            // A target somebody named is a person's call, so it may start an agent's own item; a minimum that runs on its
            // own starts only what a person asked for.
            const trigger = input.target === undefined ? 'minimum' : 'request'
            const pool: typeof FillPoolSettings.Type = Option.getOrElse(yield* resolveSetting({ key: 'runs.pool', schema: FillPoolSettings }), () => ({}))
            // The call's own agent, else the pool's, else nothing: `backlog.start` then runs the agent a new thread gets by
            // default, and a start that cannot find one fails as any other fault does.
            const agent = input.agent ?? pool.agent
            const lowDiskBytes = pool.lowDiskBytes ?? 5_000_000_000
            const retryAfterMs = (pool.retryAfterMinutes ?? 10) * 60_000
            const maxFailures = pool.maxFailures ?? 2
            const now = yield* Clock.currentTimeMillis
            // whole-table-read: one row per item whose start failed, a handful on any installation, read once per decision.
            const failedBefore = yield* sql<{
              readonly item_id: string
              readonly failures: number
              readonly last_at: number
            }>`SELECT item_id, failures, last_at FROM delegation_pool_items`.pipe(Effect.mapError(storage('read failed starts')))
            // An item that left the ready queue forgets its failed starts: a start that worked, or a person's own, is the
            // whole of what clears the count. By key, so a decision never scans the table.
            const stillReady = new Set(ready.map(item => item.id))
            yield* Effect.forEach(
              failedBefore.filter(row => !stillReady.has(row.item_id)).map(row => row.item_id),
              itemId =>
                sql`DELETE FROM delegation_pool_items WHERE item_id = ${itemId}`.pipe(
                  Effect.mapError(storage('forget the failed starts of an item that left the queue')),
                ),
            )
            const held = new Map(failedBefore.filter(row => stillReady.has(row.item_id)).map(row => [row.item_id, row]))
            // An item waits while its last failure is inside the window, and for ever once it failed too often: a person's
            // own start is what takes it out of that.
            const waitingOf = (id: string) => {
              const row = held.get(id)
              if (row === undefined) return false

              return row.failures >= maxFailures || now - row.last_at < retryAfterMs
            }
            const configured = Option.getOrElse(yield* resolveSetting({ key: 'runs.minRunningTurns', schema: Schema.Int }), () => 0)
            const minimum = input.target ?? configured
            const [pause] = yield* sql<{ readonly reason: string; readonly at: number; readonly minimum: number | null }>`
              SELECT reason, at, minimum FROM delegation_pool_pause WHERE id = 1`.pipe(Effect.mapError(storage('read the pool pause')))
            const reset = trigger === 'request' || (pause?.minimum != null && pause.minimum !== configured)
            if (pause && reset) yield* clearPause
            const heldFault = reset ? undefined : pause
            const deadline = heldFault ? heldFault.at + retryAfterMs : 0
            const probing = heldFault !== undefined && now >= deadline
            const paused = pool.paused === true || (heldFault !== undefined && !probing)
            retryAt = !pool.paused && deadline > now ? deadline : undefined
            // Only an item no person made needs an ask read, and only through a thread it links: a queue of a person's own
            // items asks the workstream nothing.
            const needsAsk =
              trigger === 'minimum' && ready.some(item => creatorOf(item.createdBy.kind) !== 'human' && item.links.some(link => link.type === 'thread'))
            const asks: AskAnswer = needsAsk ? yield* openAsksOf(ready) : { byThread: new Map<string, string>(), read: 'read' }
            const askOf = (item: typeof FillItem.Type) =>
              item.links
                .filter(link => link.type === 'thread')
                .map(link => asks.byThread.get(link.target))
                .find(id => id !== undefined) ?? null
            // The band is the installation's own when nobody named a target: `runs.minRunningTurns` keeps that many turns
            // working, and `runs.maxRunningTurns` is the ceiling the runs journal already enforces where a turn starts.
            const maximum = Option.getOrElse(yield* resolveSetting({ key: 'runs.maxRunningTurns', schema: Schema.NullOr(Schema.Int) }), () => null)
            const plan = yield* kernel
              .invoke(runsPool, {
                trigger,
                minimum,
                maximum,
                occupied,
                working,
                queued,
                cap: probing ? 1 : input.max,
                load,
                loadBelow: input.loadBelow,
                paused,
                diskFreeBytes,
                lowDiskBytes,
                items: ready.map(item => ({
                  id: item.id,
                  createdBy: creatorOf(item.createdBy.kind),
                  ask: askOf(item),
                  waiting: waitingOf(item.id),
                })),
              })
              .pipe(Effect.mapError(failure('reading the pool decision')))
            const refused = plan.idle
            // Why nothing an agent made can start on its own, in the same line a person reads: a plugin that is off and a
            // read that failed both leave only the items a person made.
            /** Why nothing an agent made can start, when the open asks could not answer: one sentence per case. */
            const whyNotRead = (read: AskRead) => {
              if (read === 'off') return ' The workstream plugin is off, so no open ask could stand behind an item this board may start.'
              if (read === 'failed') return ' The open asks could not be read, so no item an agent made starts on its own this time.'

              return ''
            }
            const opening =
              heldFault && !pool.paused && plan.idle === 'paused' ? pauseWords(heldFault.reason, deadline) : `${plan.words}${whyNotRead(asks.read)}`
            // Exactly the ids the pool answered, in the queue's order: no caller slices a list any more, so the items a
            // minimum may start are the items that start.
            const wanted = new Set(plan.start)
            const queue = ready.filter(item => wanted.has(item.id))
            const started: Array<{ readonly itemId: string; readonly threadId: string }> = []
            const failed: Array<{ readonly itemId: string; readonly message: string }> = []
            /** The fault that hit everything, if one did: it pauses the pool instead of charging the items it touched. */
            let pausedBy: string | null = null
            /** Why the pass stopped with items still to try: a person turned the pool off or paused it, or a read failed. */
            let stoppedEarly: string | null = null
            /** The band as it stands now (`None` when it cannot be read), for a pass that began under another one. */
            const bandNow = () =>
              Effect.gen(function* () {
                const minimum = Option.getOrElse(yield* resolveSetting({ key: 'runs.minRunningTurns', schema: Schema.Int }), () => 0)
                const pool: typeof FillPoolSettings.Type = Option.getOrElse(yield* resolveSetting({ key: 'runs.pool', schema: FillPoolSettings }), () => ({}))

                return { minimum, paused: pool.paused ?? false, every: pool.every ?? 300 }
              }).pipe(Effect.option)
            for (const [position, item] of queue.entries()) {
              // A person who turns the pool off, or pauses it, during a pass stops the rest of it: the start already under
              // way finishes, and the decisions behind it wait for the next one. A call somebody made keeps its own course,
              // as do the starts of a minimum that still holds.
              if (trigger === 'minimum' && position > 0) {
                const current = yield* bandNow()
                if (Option.isNone(current)) {
                  stoppedEarly = 'Stopped early: the band could not be read again, so nobody knows what the pool keeps.'
                  break
                }
                if (current.value.minimum <= working + queued + started.length) {
                  stoppedEarly = 'The lower minimum needs no more starts.'
                  break
                }
                if (current.value.paused) {
                  stoppedEarly = 'Stopped early: the pool was paused during the pass.'
                  break
                }
                // A timer that was on when the pass began and is off now is a person turning the pool off: the starts left
                // wait for whoever turns it back on, as they do for a pause.
                if ((pool.every ?? 300) > 0 && current.value.every === 0) {
                  stoppedEarly = 'Stopped early: the pool was turned off during the pass.'
                  break
                }
              }
              const outcome = yield* kernel
                .invokeEncoded('backlog.start', {
                  id: item.id,
                  ...(agent === undefined ? {} : { agent }),
                  ...(input.project === undefined ? {} : { project: input.project }),
                })
                .pipe(Effect.result)
              if (Result.isFailure(outcome)) {
                const fault = describeFailure('backlog.start', outcome.failure, 'Check the item and the backlog plugin, then retry.')
                failed.push({ itemId: item.id, message: fault.message })
                if (PoolRules.itemFault(outcome.failure)) {
                  yield* sql`INSERT INTO delegation_pool_items (item_id, failures, last_kind, last_at) VALUES (${item.id}, 1, 'start', ${now})
                    ON CONFLICT (item_id) DO UPDATE SET failures = failures + 1, last_kind = 'start', last_at = ${now}`.pipe(
                    Effect.mapError(storage('record a failed start')),
                  )
                  continue
                }
                const at = yield* Clock.currentTimeMillis
                const next = at + retryAfterMs
                pausedBy = pauseWords(fault.message, next)
                yield* sql`INSERT INTO delegation_pool_pause (id, reason, at, minimum) VALUES (1, ${fault.message}, ${at}, ${configured})
                  ON CONFLICT (id) DO UPDATE SET reason = excluded.reason, at = excluded.at, minimum = excluded.minimum`.pipe(
                  Effect.mapError(storage('record the pool pause')),
                )
                retryAt = retryAfterMs > 0 ? next : undefined
                // A fault that is nobody's item's own is known to hit every start: a pool does not spend the rest of its pass
                // on them, while a call somebody made still tries each item it was asked for.
                if (trigger === 'minimum') break
                continue
              }
              const read = decodeFillStart(outcome.success)
              if (Option.isNone(read)) {
                failed.push({ itemId: item.id, message: 'backlog.start answered without a thread id' })
                continue
              }
              if (probing) yield* clearPause
              // A start that worked is the item's own answer: it forgets every failed one before it.
              yield* sql`DELETE FROM delegation_pool_items WHERE item_id = ${item.id}`.pipe(Effect.mapError(storage('clear a failed start')))
              started.push({ itemId: item.id, threadId: read.value.threadId })
            }

            // A fault that hit every start is said in the same line, after the reason the decision itself gave, and so is a
            // pass that stopped with items still to try: a person reads one line, not a count they have to explain.
            const pausedPart = pausedBy === null ? '' : ` ${pausedBy}`
            const words = `${opening}${stoppedEarly === null ? '' : ` ${stoppedEarly}`}${pausedPart}`

            return { active: working, load, ready: ready.length, started, refused, words, failed }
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
            stopped: 'delegation: following subagent runs stopped',
            resumed: 'delegation: following subagent runs resumed',
            silent: "a subagent's late failure is not reported",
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
              silent: 'a subagent that sat idle is not reported',
              every: Duration.millis(Math.min(stalledMillis, 60_000)),
              handle,
            }),
          ),
        )
      }
      if (sweeps) {
        yield* Effect.forkScoped(
          Effect.flatMap(handle.ready, kernel =>
            unlessServed(timeLimits.sweep).pipe(
              Effect.provideService(Kernel, kernel),
              withInvocation({
                participant: { id: 'automation:delegation-time-limit', kind: 'automation' },
                scope: {},
                correlationId: 'delegation-time-limit',
              }),
            ),
          ).pipe(
            keepFollowing({
              stopped: 'delegation: the time limit sweep stopped',
              resumed: 'delegation: the time limit sweep resumed',
              silent: 'a subagent past its time limit is not stopped',
              every: Duration.millis(TimeLimits.everyMillis),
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

      /**
       * The automatic pool (D5): one decision when a turn settles, one when an item becomes ready, and a safety tick every
       * `runs.pool.every` seconds. Armed by the settings themselves — a live change that turns the minimum on starts the
       * loop with no reload, a change back to 0 stops it — so while it is off nothing is subscribed and no timer runs.
       */
      yield* Effect.forkScoped(
        Effect.flatMap(handle.ready, kernel =>
          Effect.gen(function* () {
            // `serviceOption`: a bare kernel (a test's own, no runtime around it) has no live settings, and the loop must
            // still run with the values it reads, without dragging that service into every composition of this plugin.
            const live = Option.getOrNull(yield* Effect.serviceOption(LiveConfig))
            // One subscription for the whole life of the loop, taken before the first read: `LiveConfig.applied` is a
            // pub/sub source, so a change published while nothing listens is gone — including one published between a read
            // and the wait that follows it, which would leave the pool off, or starting, until some later change.
            const changes = yield* Queue.unbounded<void>()
            if (live !== null)
              // `startImmediately`: a fork returns before its fiber runs, and this subscription must be listening before the
              // first read, or a change published in between is lost by nobody having heard it.
              yield* Effect.forkScoped(
                Stream.runForEach(live.applied, () => Queue.offer(changes, undefined)).pipe(
                  Effect.catchCause(cause =>
                    Effect.logWarning('delegation: the settings changes could not be followed; the next read still counts', { cause: String(cause) }),
                  ),
                ),
                { startImmediately: true },
              )
            /** The tick while the pool is on, and none while it is off: read again after every settings change. */
            let lastMinimum: number | undefined
            const armed = Effect.gen(function* () {
              const minimum = Option.getOrElse(yield* resolveSetting({ key: 'runs.minRunningTurns', schema: Schema.Int }), () => 0)
              const pool: typeof FillPoolSettings.Type = Option.getOrElse(yield* resolveSetting({ key: 'runs.pool', schema: FillPoolSettings }), () => ({}))
              const every = pool.every ?? 300

              // Turning the minimum off disarms the loop, so no fill would see that change.
              if (lastMinimum !== undefined && lastMinimum !== minimum && (minimum === 0 || every === 0)) {
                yield* Semaphore.withPermit(fillLock)(clearPause)
                retryAt = undefined
              }

              lastMinimum = minimum

              return minimum > 0 && every > 0 ? Option.some(every) : Option.none<number>()
            }).pipe(
              // A settings read that failed arms nothing: the next change reads again rather than the loop dying here.
              Effect.catchCause(cause =>
                Effect.logWarning('delegation: the pool settings could not be read; the next change decides', { cause: String(cause) }).pipe(
                  Effect.as(Option.none<number>()),
                ),
              ),
            )
            /**
             * One event source, open for as long as the pool is armed and opened again after a gap: `runs.watchLifecycle`
             * has no `onGenerationChange: 'restart'`, so a source that stopped answering would otherwise leave the pool
             * with the timer alone for ever. The wait between two openings repeats while this generation is current.
             */
            const follow = <A>(name: string, every: number, source: Stream.Stream<A, unknown>, keep: (event: A) => boolean, wakes: Queue.Queue<void>) =>
              source
                .pipe(
                  Stream.filter(keep),
                  Stream.runForEach(() => Queue.offer(wakes, undefined)),
                )
                .pipe(
                  Effect.catchCause(cause =>
                    Effect.logWarning(`delegation: ${name} ended; the timer decides until the next tick opens it again`, {
                      cause: String(cause),
                    }),
                  ),
                  repeatWhileCurrent(handle, Duration.seconds(every)),
                )
            /** One pass, finished once begun: a settings change wakes the loop but never interrupts work already started. */
            const pass = unlessServed(fill({ loadBelow: options.loadBelow ?? Number.POSITIVE_INFINITY, max: 20 })).pipe(
              Effect.catchCause(cause => {
                // A failed read must not leave an expired deadline spinning the loop.
                retryAt = undefined
                return Effect.logWarning('delegation: a pool pass failed; the next one retries', { cause: String(cause) })
              }),
            )
            /** What a period waits on between two decisions: the next tick, one event, or the next settings change. */
            const reason = (every: number, wakes: Queue.Queue<void>) =>
              Effect.race(
                Effect.race(
                  Effect.flatMap(Clock.currentTimeMillis, now =>
                    Effect.sleep(Duration.millis(retryAt === undefined ? every * 1000 : Math.min(every * 1000, Math.max(0, retryAt - now)))),
                  ).pipe(Effect.as('tick' as const)),
                  Queue.take(wakes).pipe(Effect.as('event' as const)),
                ),
                Queue.take(changes).pipe(Effect.as('change' as const)),
              )
            /**
             * One decision, and at most one more for the events it caused: fifty runs settling and a fill's own claims
             * during one pass are one more pass, not fifty, which each would re-read the runs, the host, the queue and the asks.
             */
            const decide = (wakes: Queue.Queue<void>) =>
              Effect.gen(function* () {
                yield* Queue.clear(wakes)
                yield* pass
                if ((yield* Queue.size(wakes)) > 0) {
                  yield* Queue.clear(wakes)
                  yield* pass
                }
              })
            /** Armed: both sources open once, then one decision per wake, until a settings change ends the period. */
            const armedFor = (every: number) =>
              Effect.scoped(
                Effect.gen(function* () {
                  const wakes = yield* Queue.unbounded<void>()
                  yield* Effect.forkScoped(
                    follow(
                      'runs.watchLifecycle',
                      every,
                      kernel
                        .streamEncoded('runs.watchLifecycle', {})
                        .pipe(Stream.filterMap(raw => Option.match(decodeRunLifecycle(raw), { onNone: () => Result.failVoid, onSome: Result.succeed }))),
                      event => PoolRules.opensGap(event),
                      wakes,
                    ),
                  )
                  yield* Effect.forkScoped(
                    follow(
                      'backlog.watch',
                      every,
                      kernel
                        .streamEncoded('backlog.watch', {})
                        .pipe(Stream.filterMap(raw => Option.match(decodeBacklogChanged(raw), { onNone: () => Result.failVoid, onSome: Result.succeed }))),
                      change => PoolRules.readiesItem(change),
                      wakes,
                    ),
                  )
                  // One decision and the wait after it, again and again, until a settings change ends the period.
                  yield* Stream.fromEffectRepeat(Effect.andThen(decide(wakes), reason(every, wakes))).pipe(
                    Stream.takeWhile(why => why !== 'change'),
                    Stream.runDrain,
                  )
                }),
              )
            // Each round blocks on its own: a change (off reads again), or one armed period, which ends on a change. The
            // wait between two rounds repeats while this generation is current, so a replaced one stops here.
            yield* Effect.gen(function* () {
              const every = yield* armed
              // Off: nothing is subscribed and no timer is armed; only a settings change brings the loop back.
              if (Option.isNone(every)) return yield* Queue.take(changes)
              yield* armedFor(every.value)
            }).pipe(repeatWhileCurrent(handle, Effect.void))
          }).pipe(
            Effect.provideService(Kernel, kernel),
            // The pool is not the person at the keyboard: its starts, the claims they take and the threads they make are
            // an automation's, and every guard that reads the caller sees one — as the other loops of this plugin do.
            withInvocation({
              participant: { id: 'automation:delegation-pool', kind: 'automation' },
              scope: {},
              correlationId: 'delegation-pool',
            }),
          ),
        ).pipe(Effect.catchCause(cause => Effect.logWarning('delegation: the automatic pool stopped', { cause: String(cause) }))),
      )

      // Read and written with the card's thread, so a right on that thread is what reads it (members guards `thread`).
      const startedOf = (cardThread: string, message: string) =>
        Effect.flatMap(
          sql`SELECT task, thread FROM delegation_suggested_starts WHERE card_thread = ${cardThread} AND message = ${message}`,
          decodeStartedRows,
        ).pipe(
          Effect.mapError(storage('read started suggested tasks')),
          Effect.map(rows => Object.fromEntries(rows.map(row => [row.task, row.thread] as const))),
        )

      const recordStarted = (input: { readonly cardThread: string; readonly message: string; readonly task: string; readonly thread: string }) =>
        Effect.gen(function* () {
          const at = yield* Clock.currentTimeMillis
          yield* sql`INSERT INTO delegation_suggested_starts (card_thread, message, task, thread, started_at)
            VALUES (${input.cardThread}, ${input.message}, ${input.task}, ${input.thread}, ${at})`.pipe(Effect.mapError(storage('record a started suggested task')))
        })

      const suggestedTasksOf = (input: { readonly thread: string; readonly message: string }) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const page = yield* kernel
            .invoke(messagesList, { thread: input.thread, around: input.message, limit: 1 })
            .pipe(
              Effect.mapError(
                suggestedFailure(
                  'delegation.startSuggested could not read the suggested task card',
                  'Reload the thread, then press the button on the card again.',
                ),
              ),
            )
          const message = page.messages.find(each => each.id === input.message)
          if (message === undefined)
            return yield* new DelegationRefused({
              message: 'This suggested task card is not in this thread',
              hint: 'Reload the thread, then press the button on the card again.',
            })
          const part = message.parts.find(entry => entry._tag === 'Extension' && entry.kind === suggestedTasksPartKind)
          if (part?._tag !== 'Extension')
            return yield* new DelegationRefused({
              message: 'That message holds no suggested task card',
              hint: 'Reload the thread, then press the button on the card again.',
            })
          const tasks = decodeSuggestedTasks(part.data)
          if (Option.isNone(tasks))
            return yield* new DelegationRefused({
              message: 'This suggested task card could not be read',
              hint: 'Post the card again, then press the button on it.',
            })

          return tasks.value.tasks
        })

      const startSuggested = (input: typeof delegationStartSuggested.input.Type) =>
        suggestedLock.hold(
          input.message,
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const tasks = yield* suggestedTasksOf({ thread: input.thread, message: input.message })
            const byId = new Map(tasks.map(task => [task.id, task] as const))
            const wanted = [...new Set(input.taskIds)]
            const missing = wanted.filter(id => !byId.has(id))
            if (missing.length > 0)
              return yield* new DelegationRefused({
                message: `This suggested task card holds no task ${missing.map(id => `"${id}"`).join(', ')}`,
                hint: 'Reload the thread, then press the button on the card again.',
              })
            const before = yield* startedOf(input.thread, input.message)
            const pending = wanted.flatMap(id => (before[id] === undefined ? [byId.get(id)!] : []))
            if (pending.length === 0) return { started: before }
            const parent =
              input.where === 'workspace'
                ? yield* kernel
                    .invoke(threadsGet, { thread: input.thread })
                    .pipe(
                      Effect.mapError(
                        suggestedFailure(
                          'delegation.startSuggested could not read the thread',
                          'Check that the thread still exists, then press the button again.',
                        ),
                      ),
                    )
                : undefined
            const started = { ...before }
            for (const task of pending) {
              let thread: string
              if (input.where === 'here') {
                yield* kernel
                  .invoke(messagesSend, { thread: input.thread, parts: [{ _tag: 'Text', text: task.prompt }] })
                  .pipe(
                    Effect.mapError(
                      suggestedFailure(
                        'delegation.startSuggested could not post the task in this thread',
                        'Check that the thread is not archived, then press the button again.',
                      ),
                    ),
                  )
                thread = input.thread
              } else {
                const project = task.folder ?? parent?.project ?? undefined
                const created = yield* kernel
                  .invokeEncoded('workspaces.startThread', {
                    title: task.title,
                    ...(project === undefined ? {} : { project }),
                    parent: input.thread,
                    ...(input.base === undefined ? {} : { base: input.base }),
                  })
                  .pipe(
                    Effect.mapError(
                      suggestedFailure(
                        `delegation.startSuggested could not start a workspace for "${task.title}"`,
                        'Check that the workspaces plugin is loaded and its project is a git or jj repository, then press the button again.',
                      ),
                    ),
                    Effect.flatMap(encoded =>
                      decodeStartedThread(encoded).pipe(
                        Effect.mapError(
                          () =>
                            new DelegationFailure({
                              message: 'workspaces.startThread answered a thread this plugin could not read',
                              hint: 'Check the workspaces plugin version, then press the button again.',
                            }),
                        ),
                      ),
                    ),
                  )
                thread = created.thread.id
                yield* kernel
                  .invoke(messagesSend, { thread, parts: [{ _tag: 'Text', text: task.prompt }] })
                  .pipe(
                    Effect.mapError(
                      suggestedFailure(
                        `delegation.startSuggested created thread ${thread} but could not send its prompt`,
                        'Open that thread and send the task prompt there again.',
                      ),
                    ),
                  )
              }
              yield* recordStarted({ cardThread: input.thread, message: input.message, task: task.id, thread })
              started[task.id] = thread
            }

            return { started }
          }),
        )

      const suggestedState = (input: typeof delegationSuggestedState.input.Type) => Effect.map(startedOf(input.thread, input.message), started => ({ started }))

      const suggestTasks = (input: typeof delegationSuggestTasks.input.Type) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const tasks = input.tasks.map((task, index) => ({
            id: `task-${String(index + 1)}`,
            title: task.title,
            prompt: task.prompt,
            ...(task.folder === undefined ? {} : { folder: task.folder }),
          }))
          const message = yield* kernel
            .invoke(messagesSend, {
              thread: input.thread,
              parts: [{ _tag: 'Extension', kind: suggestedTasksPartKind, data: { tasks } }],
            })
            .pipe(
              Effect.mapError(
                (error): DelegationFailure =>
                  new DelegationFailure({
                    message: `delegation.suggestTasks could not post the suggested tasks: ${error._tag}${'message' in error && typeof error.message === 'string' ? `: ${error.message}` : ''}`,
                    hint: 'Check that the thread exists and is not archived, then try again.',
                  }),
              ),
            )

          return { messageId: message.id, tasks }
        })

      return [
        whenLoaded(exposeTools({ name: 'delegation-catalog', defaults: true, entries: catalogRows })),
        sharedFolder.root,
        contribute(delegationCallSubagents).impl({ name: 'threads', run: callSubagents }),
        contribute(agentDelegate).impl({ name: 'threads', run: delegate }),
        contribute(delegationSuggestTasks).impl({ name: 'threads', run: suggestTasks }),
        contribute(delegationStartSuggested).admit({
          name: 'person-only',
          guard: () =>
            Effect.map(callerIsPerson, person =>
              person ? Verdict.allow : Verdict.deny('Only a person can start a suggested task: press Start thread on the task card.'),
            ),
        }),
        contribute(delegationStartSuggested).impl({ name: 'threads', run: startSuggested }),
        contribute(delegationSuggestedState).impl({ name: 'threads', run: suggestedState }),
        contribute(delegationFill).impl({ name: 'threads', run: fill }),
        contribute(agentTimeLimit).impl({ name: 'threads', run: timeLimit }),
        contribute(delegationRunning).impl({ name: 'threads', run: running }),
        contribute(delegationThreadSubagents).impl({ name: 'threads', run: input => threadSubagentsAnswer(input.threadId) }),
        contribute(delegationSubagentsWatch).impl({ name: 'threads', run: input => subagents.watch(input.threads) }),
        contribute(delegationThreadBackgroundJobs).impl({
          name: 'threads',
          run: input =>
            Effect.gen(function* () {
              const kernel = yield* Kernel
              // A warm session's `*.background` run waits in `waiting` while it follows tasks, so any run still active
              // on the thread can report a job's end. A failed read counts as not followed: a job whose end nobody can
              // report reads `No end reported` rather than showing a timer forever.
              const active = yield* kernel
                .invoke(runsList, { threadId: input.threadId, states: ['queued', 'running', 'waiting', 'waitingApproval'], limit: 20 })
                .pipe(Effect.orElseSucceed(() => []))
              // Without the shell tools NOTREcode's own agent starts no command.
              const shell = yield* kernel
                .invoke(shellThreadJobs, { threadId: input.threadId, includeSessionCalls: true })
                .pipe(
                  Effect.catchTag('ResolutionError', error =>
                    error.kind === 'UnknownOperation' ? Effect.succeed({ own: [], ended: [], sessionCalls: [] }) : Effect.fail(error),
                  ),
                )
              const rowsAt = yield* backgroundJobs.read(input.threadId, shell.sessionCalls)
              const now = yield* Clock.currentTimeMillis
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
        ...(injectSettled ? [childSettled({ sql, lastAnswer })] : []),
        ...laterBriefs.contributions,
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
            threadSubagentsItem,
            rowSubagentsItem,
            // Among the messages only when asked: off, the results notice is a silent claim (so the message's text is
            // never drawn as raw prose) that draws no row, and the turn's list leaves the slot empty.
            suggestedTasksItem,
            inMessages ? resultsNoticeItem : { ...resultsNoticeItem, silent: true },
            ...(inMessages ? [turnSubagentsItem] : []),
            subagentsCardBody,
            ...callSubagentItems,
          ],
        }),
        ...[
          exposeTools({
            name: 'delegation',
            entries: [
              { _tag: 'Tool', operation: agentDelegate.id },
              ...(suggestedTasksEnabled ? [{ _tag: 'Tool' as const, operation: delegationSuggestTasks.id }] : []),
              {
                _tag: 'Tool',
                operation: agentChildren.id,
                cli: { positional: [{ field: 'threadId', env: 'NOTRE_THREAD_ID' }] },
                brief: childrenBrief,
              },
              { _tag: 'Tool', operation: delegationUnresolved.id },
              { _tag: 'Tool', operation: delegationResolve.id },
              { _tag: 'Tool', operation: agentTimeLimit.id },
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
