import { contribute } from '@notrecode/kernel/contribution'
import { ContentHash } from '@notrecode/kernel/hash'
import { CurrentInvocation } from '@notrecode/kernel/invocation'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { makeSharedReads } from '@notrecode/kernel/shared-reads'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { activity, runKind, RunScope } from '@notrecode/runs/authoring'
import { runsFence, runsStart } from '@notrecode/runs/contracts'
import { Written } from '@notrecode/outside-sync/contracts'
import { SyncStore } from '@notrecode/outside-sync/store'
import { SyncReconcile } from '@notrecode/outside-sync/reconcile'
import { RuntimeLocations } from '@notrecode/runtime-contracts/profile'
import { settled } from '@notrecode/runtime-contracts/settled'
import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { migrate } from '@notrecode/storage'
import { Array, Clock, Deferred, Effect, FileSystem, Option, Path, PubSub, Result, Schedule, Schema, Scope, Semaphore, Stream } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import { SqlClient } from 'effect/sql'
import { StageAdvice } from './stage-advice.ts'
import { WorkstreamCheck } from './check.ts'
import {
  operations,
  type BoardRow,
  workstreamBoardChanges,
  workstreamAsksBuilt,
  workstreamAsksCapture,
  workstreamAsksExport,
  workstreamAsksClose,
  workstreamAsksDecide,
  workstreamItemsMove,
  workstreamAsksGet,
  workstreamAsksList,
  workstreamAsksMerge,
  workstreamAsksStale,
  workstreamAsksWatch,
  type ThreadWork,
  type WorkBackend,
  workstreamBackendPull,
  workstreamBackendWrite,
  workstreamBackends,
  workstreamBoard,
  workstreamChangelog,
  workstreamCheck,
  WorkstreamFailure,
  type HistoryEntry,
  workstreamHistory,
  workstreamIntake,
  workstreamProposals,
  workstreamSyncAfterLanding,
  workstreamRestore,
  workstreamLink,
  WorkstreamOptions,
  workstreamRecap,
  SyncPassInput,
  SyncPassResult,
  workstreamSync,
  workstreamThread,
  workstreamUnlink,
} from './contracts.ts'
import { projectionsOf } from './backend.ts'
import { internalNodesOf, localEntitiesOf, workstreamNormalizers, workstreamOwnership } from './sync-entities.ts'
import { migrationsWithSyncState, openSyncState } from './sync-state.ts'
import { workstreamInstructions } from './instructions.ts'
import { Intake } from './intake.ts'
import { questionBoardOf } from '@notrecode/agent-loop/question-board'
import { Question, questionsBoard } from '@notrecode/agent-loop/questions'
import { WorkstreamBoard } from './board.ts'
import { type BoardFilter, WorkstreamFilters } from './filters.ts'
import { type AskLine, AskState, claimedOf, type WorkFile, WorkstreamMarkdown } from './markdown.ts'
import { proposeCaptures } from './asks.ts'
import { type FieldChange, WorkstreamHistory } from './history.ts'
import { askRowsOf } from './question-rows.ts'
import { waitingQuestionsOf } from './waiting-questions.ts'
import { WorkstreamStale } from './stale.ts'
import { WorkstreamRecap } from './recap.ts'
import { WorkstreamRepo } from './repo.ts'
import { makeBoardCacheStore, readCachedBoardRevisions } from './board-cache.ts'
import { makeLinkStore, migrations } from './store.ts'
import { askChip, askCodeChip, askIdChip, threadWorkChip, threadWorkEntries, workOpenCommand, workPanel } from './ui-metadata.ts'

const itemLines = {
  each: 'items',
  lines: ['{state} {text} — {workstreamTitle}[[ › {planTitle}]]'],
  empty: 'nothing changed in this window.',
}

/**
 * The board's one screen, declared as data (golden rule 16): what the person owes first, then one group per stage, each
 * row a short id, the title and the next action, and the command under a row that waits on the person. The asks listing
 * draws the same screen.
 */
const boardLines = [
  {
    each: 'groups',
    lines: [
      '{title} · {rows|count}',
      {
        each: 'rows',
        lines: [
          '  {id}  {title|brief:56|pad:58}[[  {next}]]',
          { when: '{suggestion.reason}', lines: ['    Suggested {suggestion.stage} · {suggestion.reason|brief:46}'] },
          { when: '{command}', lines: ['              {command}'] },
          { each: 'questions', lines: ['              {question}'] },
          { each: 'questions', lines: [{ each: 'options', lines: ['                {label}: {text|brief:44}'] }] },
          { each: 'questions', lines: [{ when: 'recommended', lines: ['                recommended: {recommended}'] }] },
        ],
      },
    ],
    empty: 'nothing on the board: no work item or ask matches these filters.',
  },
  '',
  '{counts.needsYou} needs you · {counts.queued} queued · {counts.inProgress} in progress · {counts.built} built · {counts.landed} landed · {counts.closed} closed',
  'Checked {checkedAt|time}',
  'narrow: --stage <stage> --needs-you --kind ask|item --query <text> --limit N',
]

/** What the board and the asks listing read: the project selection, the thread's rows, and the filters every channel sets. */
type BoardInput = {
  readonly roots?: ReadonlyArray<string> | undefined
  readonly threadId?: string | undefined
  readonly since?: number | undefined
  readonly changelog?: boolean | undefined
  readonly now?: number | undefined
} & BoardFilter

const exposures = exposeTools({
  name: 'workstream',
  entries: [
    {
      _tag: 'Tool',
      operation: workstreamBoard.id,
      cli: { flags: { threadId: 'thread', roots: { name: 'root', aliases: ['roots'] } } },
      render: { _tag: 'Text', lines: boardLines },
    },
    {
      _tag: 'Tool',
      operation: workstreamAsksList.id,
      render: { _tag: 'Text', lines: boardLines },
    },
    {
      _tag: 'Tool',
      operation: workstreamRestore.id,
      cli: { flags: { change: 'change' } },
      render: {
        _tag: 'Text',
        lines: [
          '{item} {field}: {from|default:—} → {to|default:—}[[ {applied|yes:restored|no:(preview: --apply writes it)}]]',
          '  {path}:{line}',
          '  - {before}',
          '  + {after}',
        ],
      },
    },
    {
      _tag: 'Tool',
      operation: workstreamHistory.id,
      cli: { flags: { item: 'item', actor: 'actor' } },
      render: {
        _tag: 'Text',
        lines: [
          {
            each: 'entries',
            group: '{at|day}',
            lines: ['{at|ago|pad:9}{field|map:text=reworded,created=added,removed=dropped,status=state|pad:10}{title|brief:58|pad:60}{actor.name|brief:24}'],
            empty: 'no change in this window: --all reads the whole week, --since <ms> widens the time, or drop --item / --actor.',
          },
          { status: '[[{more|unless:0} more in the newest {commits} trunk commits — --all (7 days · up to 200) · --since <ms> · --json keeps every field]]' },
        ],
      },
    },
    {
      _tag: 'Tool',
      operation: workstreamRecap.id,
      render: { _tag: 'Text', lines: [itemLines] },
    },
    {
      _tag: 'Tool',
      operation: workstreamChangelog.id,
      render: {
        _tag: 'Text',
        lines: [
          { each: 'lines', lines: ['{area}: {text} ({source})'], empty: 'nothing for users in this window.' },
          { each: 'missing', lines: ['no Changelog: line in {.}'] },
        ],
      },
    },
    {
      _tag: 'Tool',
      operation: workstreamCheck.id,
      render: { _tag: 'Text', lines: [{ each: 'issues', lines: ['{path}:{line} {rule}: {message}'], empty: 'no workstream issue in {files} files.' }] },
    },
    {
      _tag: 'Tool',
      operation: workstreamBackends.id,
      render: {
        _tag: 'Text',
        lines: [
          {
            each: '',
            lines: ['{kind}  {id}'],
            empty: 'no tracker backend: enable one (`notre plugins list`); GitHub Issues comes first.',
          },
        ],
      },
    },
    {
      _tag: 'Tool',
      operation: workstreamSync.id,
      render: {
        _tag: 'Text',
        lines: [
          '{from|head:8}..{to|head:8}  {backends|count} backend(s) · {projections|count} changed node(s)[[ · {skipped|unless:0} skipped (audience: internal)]]',
          {
            each: 'passes',
            lines: [
              '  {backend.id}  {plan.creates|count} create(s) · {plan.updates|count} update(s) · {plan.archives|count} archive(s) · {plan.proposals|count} proposal(s)[[ · run {runId|head:8}]]',
            ],
            empty: 'no tracker backend is registered: enable one (`notre plugins list`).',
          },
          {
            each: 'projections',
            lines: ['  {nodeId}  {status|pad:8}{title|brief:52|pad:54}{checklist|count:checked}/{checklist|count} done'],
            empty: 'nothing changed in this window: widen it with --from <rev>.',
          },
          {
            when: '{dryRun|map:true=1,false=}',
            lines: ['[[preview: nothing was written. Run `notre workstream sync --from {from|head:8} --no-dry-run` to write.]]'],
          },
          { when: '{dryRun|map:true=,false=1}', lines: ['[[written: each pass ran as a durable run (`notre runs list`).]]'] },
        ],
      },
    },
    {
      _tag: 'Tool',
      operation: workstreamLink.id,
      cli: { flags: { threadId: 'thread' } },
      render: { _tag: 'Text', lines: [{ each: 'nodes', lines: ['{kind} {title}'] }] },
    },
    {
      _tag: 'Tool',
      operation: workstreamUnlink.id,
      cli: { flags: { threadId: 'thread' } },
      render: { _tag: 'Text', lines: [{ each: 'nodes', lines: ['{kind} {title}'], empty: 'no links left.' }] },
    },
    {
      _tag: 'Tool',
      operation: workstreamThread.id,
      cli: { flags: { threadId: 'thread' } },
      render: { _tag: 'Text', lines: [{ each: 'nodes', lines: ['{kind} {title} ({path})'], empty: 'this thread works on no workstream node.' }] },
    },
    {
      _tag: 'Tool',
      operation: workstreamAsksGet.id,
      cli: { flags: { id: 'id' } },
      render: {
        _tag: 'Text',
        lines: [
          '{state} {title} ({path}:{line}) owner:{owner} claimed:{claimed} canonical:{canonical}',
          { each: 'questions', lines: ['question: {question}'] },
          { each: 'questions', lines: [{ each: 'options', lines: ['  {label}: {text}'] }] },
          { each: 'questions', lines: [{ when: 'recommended', lines: ['  recommended: {recommended}'] }] },
          { each: 'questions', lines: [{ when: 'decision', lines: ['  decided: {decision.option} on {decision.date} by {decision.by}'] }] },
        ],
      },
    },
    {
      _tag: 'Tool',
      operation: workstreamAsksCapture.id,
      render: {
        _tag: 'Text',
        lines: [
          { each: 'proposed', lines: ['{state} {text} ({seen})[[ dupe {dupe}]]'], empty: 'no new ask.' },
          { each: 'read.messages', lines: ['#{seq} {answered|yes:answered}{answered|no:not answered yet}: {label}'] },
          '[[{read.more|unless:0} later messages not read]]',
        ],
      },
    },
    {
      _tag: 'Tool',
      operation: workstreamAsksExport.id,
      render: { _tag: 'Text', lines: [{ each: 'moved', lines: ['{id} {text} ({line})'], empty: 'no captured ask to move.' }] },
    },
    {
      _tag: 'Tool',
      operation: workstreamAsksStale.id,
      render: {
        _tag: 'Text',
        lines: [{ each: 'agentLines', lines: ['{kind} {text} ({ageMs}ms)'], empty: 'no ask to chase.' }],
      },
    },
    {
      _tag: 'Tool',
      operation: workstreamAsksClose.id,
      render: { _tag: 'Text', lines: ['{ask.state} {ask.text} — {ask.reason}'] },
    },
    {
      _tag: 'Tool',
      operation: workstreamAsksDecide.id,
      render: {
        _tag: 'Text',
        lines: [
          '{ask.state} {ask.title}[[ — {ask.reason}]]',
          { each: 'ask.questions', lines: ['question: {question}'] },
          { each: 'ask.questions', lines: [{ each: 'options', lines: ['  {label}: {text}'] }] },
          { each: 'ask.questions', lines: [{ when: 'decision', lines: ['  decided: {decision.option} on {decision.date} by {decision.by}'] }] },
        ],
      },
    },
    {
      _tag: 'Tool',
      operation: workstreamAsksBuilt.id,
      render: { _tag: 'Text', lines: ['{ask.state} {ask.title}[[ (preview: --apply writes it){applied|no:x|guard}]]'] },
    },
    {
      _tag: 'Tool',
      operation: workstreamItemsMove.id,
      render: { _tag: 'Text', lines: ['moved to {path}:{line}'] },
    },
    {
      _tag: 'Tool',
      operation: workstreamAsksMerge.id,
      render: { _tag: 'Text', lines: ['{merged.text} → {canonical.text}'] },
    },
    {
      _tag: 'Tool',
      operation: 'workstream.proposals',
      render: {
        _tag: 'Text',
        lines: [
          {
            each: '',
            lines: ['{backend}\t{id}\t{field}\t{state}\t{remoteVersion|default:-}'],
            empty: 'no tracker edit is waiting for a decision.',
          },
        ],
      },
    },
    {
      _tag: 'Internal',
      operation: workstreamBoardChanges.id,
      reason: 'subscription: open work panels refresh the board on changes',
    },
    {
      _tag: 'Internal',
      operation: 'workstream.asks.watch',
      reason: 'subscription: a page follows which ids are asks; workstream.asks.list is the exposed read',
    },
    {
      _tag: 'Internal',
      operation: 'workstream.backend.pull',
      reason: 'tracker backend seam: one registered backend reads a page of its objects for workstream.sync',
    },
    {
      _tag: 'Internal',
      operation: 'workstream.backend.write',
      reason: 'tracker backend seam: one registered backend sends one frozen write from workstream.sync',
    },
    {
      _tag: 'Internal',
      operation: 'workstream.intake',
      reason: 'tracker sync seam: workstream.sync writes the waiting tracker edits into work files as proposals',
    },
    {
      _tag: 'Internal',
      operation: 'workstream.syncAfterLanding',
      reason: 'landing hook seam: a landing asks the tracker sync to run for the window it pushed; a backend failure is only a warning',
    },
  ],
})

const unreadableAsks = (issue: string) =>
  new WorkstreamFailure({
    message: `the asks file cannot be read: ${issue}`,
    hint: 'Nothing was written. Correct the named line (or the text you are adding), then retry.',
  })

const noRoot = new WorkstreamFailure({
  message: 'no repository to read: notrecode runs outside a project and no root was given',
  hint: 'Pass --root <repository>, or run `notre` from inside the jj repository.',
})

/** The repository the caller named, else the project the runtime runs in (`runtime.info`). */
const RuntimeInfo = Schema.Struct({ project: Schema.NullOr(Schema.String) })
const decodeRuntimeInfo = Schema.decodeUnknownOption(RuntimeInfo)

const rootOf = Effect.fn('workstream root resolve')(function* (named: string | undefined) {
  if (named !== undefined) return named
  const kernel = yield* Kernel
  if (Option.isNone(yield* Effect.option(kernel.operation('runtime.info')))) return yield* noRoot
  const info = yield* Effect.option(kernel.invokeEncoded('runtime.info', {}))
  const project = Option.flatMap(info, decodeRuntimeInfo)
  if (Option.isNone(project) || project.value.project === null) return yield* noRoot

  return project.value.project
})

/** The answers of other plugins the board reads, decoded once; a plugin that is off reads as empty. */
const decodeFacts = Schema.decodeUnknownOption(
  Schema.Struct({
    facts: Schema.Array(
      Schema.Struct({
        thread: Schema.String,
        state: Schema.String,
        backgroundJobs: Schema.Int,
        wake: Schema.NullOr(Schema.Struct({ dead: Schema.optionalKey(Schema.String) })),
      }),
    ),
  }),
)
const decodeChildCounts = Schema.decodeUnknownOption(Schema.Struct({ counts: Schema.Array(Schema.Struct({ thread: Schema.String, count: Schema.Int })) }))
const decodeChildThreads = Schema.decodeUnknownOption(Schema.Struct({ threads: Schema.Array(Schema.String) }))
const decodeLandings = Schema.decodeUnknownOption(
  Schema.Struct({
    rows: Schema.Array(
      Schema.Struct({
        by: Schema.NullOr(Schema.String),
        sha: Schema.NullOr(Schema.String),
        verdict: Schema.String,
      }),
    ),
  }),
)
const ThreadPage = Schema.Struct({ threads: Schema.Array(Schema.Struct({ id: Schema.String, title: Schema.String, project: Schema.NullOr(Schema.String) })) })
const ThreadTitles = Schema.Struct({ threads: Schema.Array(Schema.Struct({ id: Schema.String, title: Schema.String })) })
const ProjectList = Schema.Struct({ projects: Schema.Array(Schema.Struct({ path: Schema.String })) })
const QueueList = Schema.Array(Schema.Struct({ thread: Schema.String, target: Schema.String, status: Schema.String }))
/** One line of the fleet's `land-queue.txt` with its place: what `landing.queue` answers when the fleet view is set. */
const FleetQueue = Schema.Array(Schema.Struct({ bookmark: Schema.String, position: Schema.Int, status: Schema.String }))
/** A thread workspace's current bookmark, from `workspaces.forgeInspection`, for a project that is no jj repository. */
const WorkspaceBranch = Schema.Struct({ branch: Schema.NullOr(Schema.String) })

const decodeThreadPage = Schema.decodeUnknownOption(ThreadPage)
const decodeThreadTitles = Schema.decodeUnknownOption(ThreadTitles)
const decodeProjectList = Schema.decodeUnknownOption(ProjectList)
const decodeQueueList = Schema.decodeUnknownOption(QueueList)
const decodeFleetQueue = Schema.decodeUnknownOption(FleetQueue)
const decodeWorkspaceBranch = Schema.decodeUnknownOption(WorkspaceBranch)
const decodeOpenQuestions = Schema.decodeUnknownOption(Schema.Array(Question))

/** Another plugin's query answer, or none when that plugin is off or the call fails: the board reads without it. */
const readOptional = Effect.fn('workstream board read')(function* (operation: string, payload: { readonly [key: string]: Schema.Json }) {
  const kernel = yield* Kernel
  if (Option.isNone(yield* Effect.option(kernel.operation(operation)))) return Option.none<unknown>()
  return yield* Effect.option(kernel.invokeEncoded(operation, payload))
})

const day = 24 * 3_600_000

const threadOf = Effect.fn('workstream thread resolve')(function* (input: { readonly threadId?: string | undefined }) {
  if (input.threadId !== undefined) return input.threadId
  const thread = (yield* CurrentInvocation).scope.thread
  if (thread !== undefined) return thread
  return yield* new WorkstreamFailure({ message: 'no thread given', hint: 'Pass --thread <id> (threadId); only a call made inside a thread defaults to it.' })
})

const TurnsAnswer = Schema.Struct({
  turns: Schema.Array(Schema.Struct({ id: Schema.String, seq: Schema.Int, at: Schema.Int, label: Schema.String, preview: Schema.String })),
  /** Turns before this place may still be missing. */
  missingBefore: Schema.optionalKey(Schema.Int),
})
const MessagesAnswer = Schema.Struct({ messages: Schema.Array(Schema.Struct({ id: Schema.String, seq: Schema.Int, parts: Schema.Array(Schema.Json) })) })
/** The words of a message its reader sees: text meant for the agent only is not the person's. */
const PersonText = Schema.Struct({ _tag: Schema.Literal('Text'), text: Schema.String, audience: Schema.optionalKey(Schema.Undefined) })
/** What the person said about a passage they quoted; the passage itself is not their request. */
const QuoteComment = Schema.Struct({ _tag: Schema.Literal('Extension'), kind: Schema.Literal('quote'), data: Schema.Struct({ comment: Schema.String }) })
const decodeTurnsAnswer = Schema.decodeUnknownEffect(TurnsAnswer)
const decodeMessagesAnswer = Schema.decodeUnknownEffect(MessagesAnswer)
const decodePersonText = Schema.decodeUnknownOption(PersonText)
const decodeQuoteComment = Schema.decodeUnknownOption(QuoteComment)

/** How many messages of a person one capture reads from a thread. */
const captureReads = 50

/** How often, and how many times, a capture asks again for a thread whose older turns the server still adds. */
const turnsAgain = { every: '500 millis', times: 20 } as const

const threadUnread = (thread: string) =>
  new WorkstreamFailure({
    message: `the messages of thread ${thread} could not be read`,
    hint: 'Check the id with `notre threads list` and that the threads plugin is on, or pass the messages yourself (`messages: [{ seq, text }]`).',
  })

/**
 * What a person wrote in a thread, for a capture that carries no messages: the turns name the messages a person opened
 * (an agent's mail opens none) and whether something answered them, then each body is read alone, so a long thread costs
 * its turn list and a few messages. Without a cursor, only the newest: older ones were read by the turns they opened.
 */
const personMessages = Effect.fn('workstream asks read thread')(function* (input: { readonly thread: string; readonly cursor?: number | undefined }) {
  const kernel = yield* Kernel
  const window = input.cursor === undefined ? { last: 1 } : { from: input.cursor + 1 }
  const read = kernel.invokeEncoded('threads.turns', { thread: input.thread, ...window }).pipe(
    Effect.flatMap(decodeTurnsAnswer),
    Effect.mapError(() => threadUnread(input.thread)),
  )
  // The turns asked for are all here once the answer is whole from the first of them on.
  const isWhole = ({ turns, missingBefore }: typeof TurnsAnswer.Type) =>
    missingBefore === undefined || missingBefore <= (input.cursor === undefined ? (turns.at(-1)?.seq ?? 0) : input.cursor + 1)
  let answer = yield* read
  for (let tries = 0; !isWhole(answer) && tries < turnsAgain.times; tries += 1) answer = yield* Effect.delay(read, turnsAgain.every)
  if (!isWhole(answer))
    return yield* new WorkstreamFailure({
      message: `older messages of thread ${input.thread} are still being added, so what a person wrote there is not known yet`,
      hint: 'Run the same call again in a minute, or pass the messages yourself (`messages: [{ seq, text }]`).',
    })
  const { turns } = answer
  const chosen = turns.slice(0, captureReads)
  const said = yield* Effect.forEach(
    chosen,
    turn =>
      kernel.invokeEncoded('messages.list', { thread: input.thread, cursor: turn.seq - 1, limit: 1, view: 'text' }).pipe(
        Effect.flatMap(decodeMessagesAnswer),
        Effect.mapError(() => threadUnread(input.thread)),
        Effect.map(page => {
          const parts = page.messages.filter(message => message.id === turn.id).flatMap(message => message.parts)
          return {
            seq: turn.seq,
            text: parts
              .flatMap(part => Option.toArray(decodePersonText(part)))
              .map(part => part.text)
              .join('\n'),
            comments: parts.flatMap(part => Option.toArray(decodeQuoteComment(part))).map(part => part.data.comment),
          }
        }),
      ),
    { concurrency: 4 },
  )

  return {
    messages: said.map(({ seq, text }) => ({ seq, text })),
    annotations: said.flatMap(({ seq, comments }) => comments.map(text => ({ seq, text, message: seq }))),
    read: {
      thread: input.thread,
      messages: chosen.map(turn => ({ seq: turn.seq, at: turn.at, label: turn.label, answered: turn.preview !== '' })),
      more: turns.length - chosen.length,
    },
  }
})

const workFiles = (sources: ReadonlyArray<{ readonly path: string; readonly text: string }>): ReadonlyArray<WorkFile> =>
  sources.flatMap(source => {
    const file = WorkstreamMarkdown.parse(source)
    return file === undefined ? [] : [file]
  })

/** An ask with one field the history keeps set back to `value`; undefined for a field it cannot write. */
const askWith = (ask: AskLine, field: string, value: string | null): AskLine | undefined => {
  if (field === 'state') return Option.getOrUndefined(Option.map(Schema.decodeUnknownOption(AskState)(value), state => ({ ...ask, state })))
  if (field === 'answer') return { ...ask, answer: value }
  if (field === 'reason') return { ...ask, reason: value }
  if (field === 'dupe') return { ...ask, dupe: value }
  if (field === 'revs') return { ...ask, revs: value === null ? [] : value.split(' ') }
  if (field === 'text' && value !== null) return { ...ask, text: value }
  return undefined
}

/**
 * The workstream plugin: recap and changelog from landed revisions, the shared check, and a thread's links to work nodes
 * with their context-column card. Reads the repository with jj, read-only; the links live in the entry point's SQLite.
 */
export const workstreamPlugin = (options: WorkstreamOptions = {}) =>
  definePlugin({
    id: 'workstream',
    version: '0.1.0',
    operations,
    setup: Effect.gen(function* () {
      const settings = yield* Schema.decodeUnknownEffect(WorkstreamOptions)(options)
      const roots = settings.roots ?? ['plans']
      const sql = yield* SqlClient.SqlClient
      yield* migrate({ plugin: 'workstream', migrations: migrationsWithSyncState(migrations) })
      const changes = yield* PubSub.sliding<void>(1)
      const changed = PubSub.publish(changes, undefined)
      const suggestions = new Map<string, BoardRow['suggestion']>()
      let adviceDay = -1
      const reviewing = yield* Semaphore.make(1)
      const store = makeLinkStore(sql)
      const history = WorkstreamHistory.makeStore(sql)
      const boardCache = makeBoardCacheStore(sql)
      const services = yield* Effect.context<ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path>()
      const locations = Option.getOrNull(Option.flatMap(yield* Effect.serviceOption(RuntimeLocations), Option.fromNullishOr))

      /**
       * Where captured asks live: the installation's data directory, one file per repository, never the checkout, which
       * `installation.update` refuses to move once it is dirty. A setup outside a runtime has none and captures into the
       * repository's asks file as before; `workstream.asks.export` copies captured asks into the plans on request.
       */
      const capturedPath = (root: string) =>
        Effect.gen(function* () {
          if (locations === null) return null
          const path = yield* Path.Path
          const canonical = yield* WorkstreamRepo.canonicalRoot(root)
          const name = `${path.basename(canonical.root).replace(/[^A-Za-z0-9._-]+/gu, '-')}-${ContentHash.long(canonical.root).slice(0, 12)}.md`

          return path.join(locations.dataDir, 'workstream', 'asks', name)
        })

      const capturedSeed = (root: string) =>
        ['---', 'work: workstream', `id: ${ContentHash.long(`captured asks ${root}`).slice(0, 8)}`, '---', '# Captured asks', ''].join('\n')

      /** The captured asks file, when it exists: asks kept outside the checkout, so no revision holds them. */
      const capturedSources = (root: string) =>
        Effect.gen(function* () {
          const captured = yield* capturedPath(root)
          const fs = yield* FileSystem.FileSystem
          if (captured === null || !(yield* fs.exists(captured).pipe(Effect.mapError(asksFileFailure)))) return []

          return [{ path: captured, text: yield* fs.readFileString(captured).pipe(Effect.mapError(asksFileFailure)) }]
        })

      /** Why the captured asks file cannot be read, naming its line; null when it reads, or does not exist. */
      const capturedIssue = (root: string) =>
        Effect.map(capturedSources(root), sources => sources.map(source => WorkstreamMarkdown.unreadable(source)).find(issue => issue !== null) ?? null)

      /** Refuses an edit that starts from a captured file nobody can read: taking it for missing would write over it. */
      const readableCaptures = (root: string) =>
        Effect.flatMap(capturedIssue(root), issue => (issue === null ? Effect.void : Effect.fail(unreadableAsks(issue))))

      /** The working copy's work files, then the captured asks file when it exists: what every ask read sees. */
      const askSources = (root: string) =>
        Effect.gen(function* () {
          const files = yield* WorkstreamRepo.workingFiles({ root, roots })

          return [...files, ...(yield* capturedSources(root))]
        })

      const askFiles = yield* makeSharedReads<ReadonlyArray<WorkFile>, WorkstreamFailure>()

      /** One annotate per work file and trunk head, reused while the file's text stays the same. */
      const annotated = new Map<string, { readonly key: string; readonly lines: ReadonlyMap<number, number> }>()

      /**
       * When each ask's line was last written, by path then line number: the trunk commit that last changed it, matched by
       * its text so a working-copy edit elsewhere in the file keeps the rest dated, and the captured file's write time for
       * asks captured outside the checkout. A file without asks costs nothing.
       */
      /** When the captured asks file was last written, in ms: the only history a backend outside the checkout keeps. */
      const capturedWriteTime = (file: string) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const info = yield* Effect.option(fs.stat(file))

          return Option.getOrNull(Option.flatMap(info, each => each.mtime))?.getTime() ?? null
        })

      const writtenTimes = (input: {
        readonly root: string
        readonly sources: ReadonlyArray<{ readonly path: string; readonly text: string }>
        readonly files: ReadonlyArray<WorkFile>
        /** The captured asks file and its last write, which dates every ask inside it. */
        readonly captured: { readonly path: string | null; readonly at: number | null }
      }) =>
        Effect.gen(function* () {
          const path = yield* Path.Path
          const fs = yield* FileSystem.FileSystem
          const withAsks = new Set(input.files.filter(file => file.asks.length > 0).map(file => file.path))
          const sources = input.sources.filter(source => withAsks.has(source.path))
          if (sources.length === 0) return new Map<string, ReadonlyMap<number, number>>()
          const head = yield* WorkstreamRepo.boardTrunkHead({ root: input.root })
          const linesOf = (source: { readonly path: string; readonly text: string }) =>
            Effect.gen(function* () {
              const lines = source.text.split('\n')
              if (path.isAbsolute(source.path)) {
                const modified = Option.getOrNull(Option.flatMap(yield* Effect.option(fs.stat(source.path)), info => info.mtime))
                const at = (input.captured.path === source.path ? input.captured.at : null) ?? modified?.getTime() ?? null
                return at === null ? new Map<number, number>() : new Map(lines.map((_, index) => [index + 1, at] as const))
              }
              const key = `${head}\u0000${source.text}`
              const cacheKey = `${input.root}\u0000${source.path}`
              const cached = annotated.get(cacheKey)
              if (cached !== undefined && cached.key === key) return cached.lines
              const times = yield* WorkstreamRepo.lineTimes({ root: input.root, revision: head, path: source.path })
              const dated = new Map(
                lines.flatMap((line, index) => {
                  const at = times.get(WorkstreamRepo.lineKeyOf(line))
                  return at === undefined ? [] : [[index + 1, at] as const]
                }),
              )
              annotated.set(cacheKey, { key, lines: dated })

              return dated
            })
          const dated = yield* Effect.forEach(sources, source => Effect.map(linesOf(source), lines => [source.path, lines] as const), { concurrency: 4 })

          return new Map<string, ReadonlyMap<number, number>>(dated)
        })

      const askWrites = yield* Semaphore.make(1)
      const staleLockMs = 30_000

      /**
       * Runs an ask edit alone: every agent session serves its own kernel, so two processes capturing at once each read
       * the file, append and write it back, and one loses the other's asks. A lock file in the data directory serializes
       * them across processes; one left by a process that died is taken over once it is stale.
       */
      const askWriting = <A, E, R>(edit: Effect.Effect<A, E, R>) => {
        if (locations === null) return askWrites.withPermits(1)(edit)
        const lock = `${locations.dataDir}/workstream/asks/.write.lock`
        const acquire = Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          yield* fs.makeDirectory(`${locations.dataDir}/workstream/asks`, { recursive: true })
          const claimed = yield* fs.writeFileString(lock, '', { flag: 'wx' }).pipe(
            Effect.as(true),
            Effect.orElseSucceed(() => false),
          )
          if (claimed) return
          const now = yield* Clock.currentTimeMillis
          const modified = yield* fs.stat(lock).pipe(
            Effect.map(info =>
              Option.getOrElse(
                Option.map(info.mtime, mtime => mtime.getTime()),
                () => now,
              ),
            ),
            Effect.orElseSucceed(() => now),
          )
          if (now - modified > staleLockMs) yield* fs.remove(lock, { force: true })
          return yield* Effect.fail(new WorkstreamFailure({ message: `${lock} is held by another ask edit`, hint: 'Retry the call.' }))
        }).pipe(
          Effect.mapError(error => (error instanceof WorkstreamFailure ? error : asksFileFailure(error))),
          Effect.retry({ schedule: Schedule.spaced('20 millis'), times: 500 }),
        )
        const release = Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          yield* fs.remove(lock, { force: true })
        }).pipe(Effect.ignore)

        return askWrites.withPermits(1)(
          Effect.acquireUseRelease(
            acquire,
            () => edit,
            () => release,
          ),
        )
      }

      /**
       * Replaces a work file in one rename, so a reader in another process never sees it half written. A text that would
       * not read back is refused: one bad line hides every ask of its file.
       */
      const writeAskFile = (target: string, text: string) =>
        Effect.gen(function* () {
          const issue = WorkstreamMarkdown.unreadable({ path: target, text })
          if (issue !== null) return yield* unreadableAsks(issue)
          const fs = yield* FileSystem.FileSystem
          const next = `${target}.${globalThis.crypto.randomUUID()}.tmp`
          yield* fs.writeFileString(next, text)
          yield* fs.rename(next, target)
          yield* changed
        }).pipe(Effect.mapError(error => (error instanceof WorkstreamFailure ? error : asksFileFailure(error))))

      const readWindow = (input: { readonly root?: string | undefined; readonly from: string; readonly to?: string | undefined }) =>
        Effect.gen(function* () {
          const root = yield* rootOf(input.root)
          const tips = yield* WorkstreamRepo.tipsOf({ root, from: input.from, to: input.to ?? 'trunk()' })
          const history = yield* WorkstreamRepo.history({ root, from: tips.from, to: tips.to })
          const before = workFiles(yield* WorkstreamRepo.filesAt({ root, revision: tips.from, roots }))
          const after = workFiles(yield* WorkstreamRepo.filesAt({ root, revision: tips.to, roots }))
          // A linked ask is stamped on the revisions that land it, but lives in no revision: read it as it reads now at
          // both tips, so its trailers place it instead of naming an unknown id.
          const captured = workFiles(yield* capturedSources(root))

          return {
            from: tips.from,
            to: tips.to,
            before,
            after,
            ...WorkstreamRecap.compute({ history, before: [...before, ...captured], after: [...after, ...captured] }),
          }
        }).pipe(Effect.provideContext(services), Effect.withSpan('workstream recap'))

      /** Every failure a sync can raise, as the one typed failure the operation declares. */
      const failureOf = (error: { readonly message?: string | undefined; readonly hint?: string | undefined; readonly _tag?: string | undefined }) =>
        error instanceof WorkstreamFailure
          ? error
          : new WorkstreamFailure({
              message: error.message ?? `${error._tag ?? 'the sync'} failed`,
              hint: error.hint ?? 'Run the sync again; if it repeats, `notre runs list` shows the pass it started.',
            })

      /**
       * One pass's read: the work files at the scanned tip, the tracker's first page, and the plan the engine makes of
       * them. A preview stops here; a real pass records the plan and sends it, each write fenced on the drive that holds
       * the run.
       */
      const passOf = (input: { readonly root: string; readonly backend: WorkBackend; readonly from: string; readonly to: string }) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const state = openSyncState({ sql, backend: input.backend.id })
          const window = yield* readWindow({ root: input.root, from: input.from, to: input.to })
          const local = localEntitiesOf({ files: window.after, states: new Map(window.items.map(item => [item.id, item.state])) })
          const page = yield* kernel.invoke(workstreamBackendPull, {
            backend: input.backend.id,
            kind: input.backend.kind,
            cursor: Option.getOrNull(yield* state.cursor),
          })
          const plan = SyncReconcile.plan({
            ownership: workstreamOwnership,
            local,
            links: yield* state.links,
            remote: page.items,
            blocked: yield* state.blocked,
            normalizers: workstreamNormalizers,
            localComplete: true,
            remoteComplete: page.complete,
          })

          return { window, state, plan, cursor: page.cursor, considered: new Set(local.map(entity => entity.id)) }
        })

      /**
       * The fence every write of this drive passes: `runs.fence` answers inside the write's own transaction, so a drive
       * another process superseded writes nothing.
       */
      const fenceOf = (kernel: KernelShape, claim: { readonly runId: string; readonly epoch: number }) =>
        kernel.invoke(runsFence, claim).pipe(
          Effect.map(held => held.held),
          Effect.mapError(error => ({ message: error.message })),
        )

      /** The durable pass: read, record the plan, send every frozen write as its own activity, confirm each one. */
      const syncPass = (input: typeof SyncPassInput.Type) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const scope = yield* RunScope
          const guard = fenceOf(kernel, { runId: scope.runId, epoch: scope.epoch })
          const root = yield* rootOf(input.root)
          const { from, to } = yield* WorkstreamRepo.tipsOf({ root, from: input.from, to: input.to ?? 'trunk()' })
          const pass = yield* passOf({ root, backend: { id: input.backend, kind: input.kind }, from, to })
          const now = yield* Clock.currentTimeMillis
          yield* pass.state.record({
            plan: pass.plan,
            commit: to,
            now,
            cursor: pass.cursor ?? undefined,
            guard,
            considered: pass.considered,
            label: input.backend,
          })
          const pending = (yield* pass.state.intents).filter(intent => intent.state === 'pending')
          const answers = yield* Effect.forEach(
            pending,
            intent =>
              Effect.gen(function* () {
                const remote = yield* activity(
                  SyncStore.activityName(intent),
                  () =>
                    kernel.invoke(workstreamBackendWrite, {
                      backend: input.backend,
                      kind: input.kind,
                      request: { op: intent.op, remoteId: intent.remoteId, idempotencyKey: intent.idempotencyKey, patch: intent.patch },
                    }),
                  { output: Written },
                )
                yield* pass.state.confirm({ id: intent.id, generation: intent.generation, remote, guard })

                return remote
              }),
            { concurrency: 1 },
          )

          return {
            backend: input.backend,
            creates: pass.plan.creates.length,
            updates: pass.plan.updates.length,
            archives: pass.plan.archives.length,
            proposals: pass.plan.proposals.length,
            written: answers.length,
          }
        }).pipe(Effect.provideContext(services), Effect.withSpan('workstream sync pass'))

      const sync = (input: {
        readonly root?: string | undefined
        readonly from: string
        readonly to?: string | undefined
        readonly backend?: string | undefined
        readonly dryRun?: boolean | undefined
      }) =>
        Effect.gen(function* () {
          const root = yield* rootOf(input.root)
          const kernel = yield* Kernel
          const registered = yield* kernel.invoke(workstreamBackends, {})
          const selected = input.backend === undefined ? registered : registered.filter(backend => backend.id === input.backend)
          if (input.backend !== undefined && Array.isReadonlyArrayEmpty(selected))
            return yield* new WorkstreamFailure({
              message: `no tracker backend \`${input.backend}\`: ${Array.isReadonlyArrayEmpty(registered) ? 'none is registered' : `registered: ${registered.map(backend => backend.id).join(', ')}`}`,
              hint: 'Run `notre workstream backends` to list them, and `notre plugins list` to see which backend plugin is on.',
            })
          const { from, to } = yield* WorkstreamRepo.tipsOf({ root, from: input.from, to: input.to ?? 'trunk()' })
          const window = yield* readWindow({ root, from, to })
          const internal = internalNodesOf(window.after)
          const changed = projectionsOf({ from: window.before, to: window.after, changed: window.items })
          const projections = changed.filter(projection => !internal.has(projection.nodeId))
          const dryRun = input.dryRun ?? true
          const passes = yield* Effect.forEach(
            selected,
            backend =>
              Effect.gen(function* () {
                const pass = yield* passOf({ root, backend, from, to })
                if (dryRun) return { backend, plan: pass.plan, runId: null }
                const started = yield* kernel.invoke(runsStart, {
                  kind: 'workstream.sync',
                  input: { root, backend: backend.id, kind: backend.kind, from, to },
                  exclusiveKey: `workstream.sync:${backend.id}`,
                })

                return { backend, plan: pass.plan, runId: started.runId }
              }),
            { concurrency: 1 },
          )

          return { from: window.from, to: window.to, dryRun, backends: selected, projections, skipped: changed.length - projections.length, passes }
        }).pipe(Effect.provideContext(services), Effect.mapError(failureOf), Effect.withSpan('workstream sync'))

      const resolve = (root: string, ids: ReadonlyArray<string>, now: number) =>
        Effect.gen(function* () {
          const files = workFiles(yield* askSources(root))
          const nodes = new Map<string, ThreadWork['nodes'][number]>()
          for (const file of files) {
            nodes.set(file.id, { id: file.id, kind: file.kind, title: file.title, path: file.path, linkedAt: now })
            for (const item of file.items)
              if (item.id !== null) nodes.set(item.id, { id: item.id, kind: 'item', title: item.text, path: file.path, linkedAt: now })
            for (const ask of file.asks) nodes.set(ask.id, { id: ask.id, kind: 'ask', title: ask.text, path: file.path, linkedAt: now })
          }
          const missing = ids.filter(id => !nodes.has(id))
          if (missing.length > 0)
            return yield* new WorkstreamFailure({
              message: `no work file under ${roots.join(', ')} holds ${missing.join(', ')}`,
              hint: 'Check the id (`^id` on a checklist line, `id:` in front matter); `notre workstream check` lists the work files it reads.',
            })

          return ids.flatMap(id => {
            const node = nodes.get(id)
            return node === undefined ? [] : [node]
          })
        }).pipe(Effect.provideContext(services))

      const view = (threadId: string) => Effect.map(store.list(threadId), nodes => ({ threadId, nodes }))

      /** An ask's fields before a call changes it; none when it cannot be read, and the call then fails on its own. */
      const askBefore = (named: string | undefined, id: string) =>
        Effect.option(
          Effect.flatMap(projectOf(named), project =>
            Effect.map(locateAsk(project.root, id), found => ({ root: project.root, fields: WorkstreamHistory.askFields(found.ask) })),
          ),
        )

      /** The repository a call names, as the board keys it: a thread workspace reads as the workspace owning the store. */
      const projectOf = (named: string | undefined) =>
        Effect.flatMap(rootOf(named), root => Effect.provideContext(WorkstreamRepo.canonicalRoot(root), services))

      /** What each trunk commit did to the work items, by commit id: a landed commit never changes, so it is read once. */
      const commitChanges = new Map<string, ReadonlyArray<FieldChange>>()
      const commitCacheCap = 5_000
      /** The most trunk commits one history read walks (476 touched the work files in one week of 2026-12): cached after. */
      const historyCommits = 200
      /** The most entries a page shows when nothing asks for more: the last ~15 changes of the board. */
      const defaultHistoryLimit = 15

      /**
       * What a history read walks when nothing asks for the whole window: the newest commits are where a page of changes
       * comes from, and reading the rest is the 4-7 s `jj log --git` a page never needed. It widens (doubling) while the
       * page is not full, up to `historyCommits`.
       */
      const defaultHistoryCommits = 25

      /** The history entries one walk of trunk commits yields, from the changes its diffs showed. */
      const entriesOf = (
        commits: ReadonlyArray<{ readonly commit: string; readonly at: number; readonly name: string; readonly email: string; readonly title: string }>,
        root: string,
      ) =>
        commits.flatMap(commit =>
          (commitChanges.get(commit.commit) ?? []).map((change, index): HistoryEntry => ({
            id: `${commit.commit}:${String(index)}`,
            at: commit.at,
            project: root,
            item: change.item,
            title: null,
            field: change.field,
            before: change.before,
            after: change.after,
            actor: { kind: 'commit', id: commit.email, name: commit.name, onBehalfOf: null },
            source: 'commit',
            operation: null,
            commit: { id: commit.commit, title: commit.title },
            channel: null,
            thread: null,
          })),
        )

      /** The changes the trunk commits touching the work files show, newest first: what hand edits leave. */
      const commitHistory = (input: { readonly root: string; readonly since: number; readonly limit: number }) =>
        Effect.gen(function* () {
          const commits = yield* WorkstreamRepo.workCommits({ root: input.root, roots, since: input.since, limit: input.limit })
          const rootsKey = roots.join(',')
          if (commitChanges.size > commitCacheCap) commitChanges.clear()
          // A landed commit never changes, so what a read parsed is kept per installation: a page pays the diff once in
          // that commit's life, not once per run. This process's map saves the same commits within one turn.
          const cached = yield* history.cachedChanges({ roots: rootsKey, commits: commits.map(commit => commit.commit) })
          for (const [commit, changes] of cached) if (!commitChanges.has(commit)) commitChanges.set(commit, changes)
          const unread = commits.filter(commit => !commitChanges.has(commit.commit)).map(commit => commit.commit)
          const diffs = yield* WorkstreamRepo.workDiffs({ root: input.root, roots, commits: unread })
          const parsed = unread.map(commit => [commit, WorkstreamHistory.diffChanges(diffs.get(commit) ?? [])] as const)
          for (const [commit, changes] of parsed) commitChanges.set(commit, changes)
          yield* history.rememberChanges({ roots: rootsKey, changes: parsed })

          return { entries: entriesOf(commits, input.root), commits: commits.length }
        }).pipe(Effect.provideContext(services))

      /**
       * The words each work item and ask reads today, so a history row names work instead of a handle. The work files are
       * the working copy's (what the board shows), and a read that fails leaves the handles in place rather than failing
       * the history.
       */
      const titlesOf = (root: string) =>
        Effect.map(
          Effect.option(askSources(root).pipe(Effect.provideContext(services))),
          Option.match({
            onNone: () => new Map<string, string>(),
            onSome: sources =>
              new Map(
                workFiles(sources).flatMap(file => [
                  ...file.items.flatMap(item => (item.id === null ? [] : [[item.id, item.title] as const])),
                  ...file.asks.map(ask => [ask.id, ask.title] as const),
                ]),
              ),
          }),
        )

      /** One change `workstream.history` listed, by its id: a recorded row, or a field one trunk commit changed. */
      const changeOf = (input: { readonly root: string; readonly jj: boolean; readonly id: string }) =>
        Effect.gen(function* () {
          const missing = new WorkstreamFailure({
            message: `no change ${input.id} in the history of ${input.root}`,
            hint: 'Pass an entry id `notre workstream history --item <id>` lists (`op:12`, or `<commit>:<n>`).',
          })
          const recorded = /^op:(\d+)$/u.exec(input.id)
          if (recorded !== null) {
            const found = yield* history.entry({ root: input.root, seq: Number(recorded[1]) })
            if (found === undefined) return yield* missing
            if (found.field === 'thread')
              return yield* new WorkstreamFailure({
                message: `${input.id} links a thread: a link is not restored, it is removed`,
                hint: `Run \`notre workstream unlink --thread ${found.after ?? found.before ?? '<thread>'} --nodes ${found.item}\`.`,
              })
            return found
          }
          const committed = /^([0-9a-f]{40}):(\d+)$/u.exec(input.id)
          if (committed === null || !input.jj) return yield* missing
          const commit = committed[1] ?? ''
          const known = commitChanges.get(commit)
          const changes =
            known ?? WorkstreamHistory.diffChanges((yield* WorkstreamRepo.workDiffs({ root: input.root, roots, commits: [commit] })).get(commit) ?? [])
          const found = changes[Number(committed[2])]
          if (found === undefined) return yield* missing

          return found
        }).pipe(Effect.provideContext(services))

      /** An ask's line with one field put back, rendered; undefined for a field the history cannot write. */
      const askLineWith = (ask: AskLine, field: string, value: string | null): string | undefined => {
        const next = askWith(ask, field, value)
        return next === undefined ? undefined : WorkstreamMarkdown.renderAsk(next)
      }

      /** A thread's links before a call changes them, node id → the repository it was linked in. */
      const linksBefore = (input: { readonly threadId?: string | undefined }) =>
        Effect.option(
          Effect.gen(function* () {
            const threadId = yield* threadOf(input)
            const links = yield* store.all()

            return { threadId, roots: new Map(links.filter(link => link.threadId === threadId).map(link => [link.nodeId, link.root] as const)) }
          }),
        )

      const asksFileFailure = (error: { readonly message: string }) =>
        new WorkstreamFailure({
          message: `the asks file could not be read or written: ${error.message}`,
          hint: 'Check that the work file is writable and not locked, then retry; the file is unchanged.',
        })

      /** The ask `id` names in the work files, with the file that holds it; an id no file holds fails naming itself. */
      const locateAsk = (root: string, id: string) =>
        Effect.gen(function* () {
          // A message that names thirty ids looks them all up at once: they share the read, and none sees an older one.
          const files = yield* askFiles.same(root, Effect.map(askSources(root), workFiles))
          const found = files.flatMap(file => file.asks.map(ask => ({ ask, path: file.path }))).find(each => each.ask.id === id)
          const issue = found === undefined ? yield* capturedIssue(root) : null
          if (issue !== null) return yield* unreadableAsks(issue)
          if (found === undefined)
            return yield* new WorkstreamFailure({
              message: `no ask ^${id} in the work files under ${roots.join(', ')}`,
              hint: 'Capture it first (`notre workstream asks capture --apply`), or list the asks `node --run plans:check` reads.',
              reason: 'no-ask',
            })

          return { files, ...found }
        }).pipe(Effect.provideContext(services))

      /**
       * Every ask's id under `root`, then again when the set changed. It follows the files rather than our own writes: an
       * ask is also saved by another process, by a hand edit of a plan and by a landing. Nothing is read between changes.
       */
      const askIds = (root: string) =>
        Stream.unwrap(
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem
            const path = yield* Path.Path
            const captured = yield* capturedPath(root)
            const kept = captured === null ? [] : [path.dirname(captured)]
            // The first capture makes this folder, and a folder that does not exist yet cannot be watched.
            for (const folder of kept) yield* fs.makeDirectory(folder, { recursive: true }).pipe(Effect.mapError(asksFileFailure))
            const planned = yield* Effect.filter(
              roots.map(each => path.join(root, each)),
              folder => Effect.orElseSucceed(fs.exists(folder), () => false),
            )
            const folders = yield* Effect.forEach([...planned, ...kept], folder => Effect.map(Deferred.make<void>(), ready => ({ folder, ready })))
            const edits = Stream.mergeAll(
              folders.map(({ folder, ready }) => fs.watch(folder, { recursive: true, onReady: () => Deferred.doneUnsafe(ready, Effect.void) })),
              { concurrency: 'unbounded' },
            ).pipe(
              Stream.filter(event => event.path.endsWith('.md')),
              Stream.mapError(asksFileFailure),
              Stream.map(() => undefined),
            )
            // The first read waits for the watchers, so no ask is saved between the two unseen.
            const watching = Stream.fromEffect(Effect.forEach(folders, ({ ready }) => Deferred.await(ready), { discard: true }))
            const ids = askFiles
              .same(root, Effect.map(askSources(root), workFiles))
              .pipe(Effect.map(files => files.flatMap(file => file.asks.map(ask => ask.id)).toSorted()))

            return Stream.merge(edits, watching).pipe(
              settled({ quiet: '100 millis', atMost: '1 second' }),
              // A read that failed says nothing about the ids; the next edit reads again.
              Stream.mapEffect(() => Effect.option(ids)),
              Stream.filter(Option.isSome),
              Stream.map(found => ({ ids: found.value })),
              Stream.changesWith((a, b) => a.ids.join() === b.ids.join()),
            )
          }),
        ).pipe(Stream.provideContext(services))

      const pluginScope = yield* Effect.scope
      const followed = new Map<string, Stream.Stream<{ readonly ids: ReadonlyArray<string> }, WorkstreamFailure>>()

      /** One set of file watchers per repository however many pages follow it, and none while no page does. */
      const sharedAskIds = (root: string) =>
        Effect.gen(function* () {
          const known = followed.get(root)
          if (known !== undefined) return known
          const shared = yield* Stream.share(askIds(root), { capacity: 1, strategy: 'sliding', replay: 1 })
          followed.set(root, shared)

          return shared
        }).pipe(Scope.provide(pluginScope))

      /** Writes `ask` over the lines `locateAsk` found it on; every other line of the file stays. */
      const rewriteAsk = (input: { readonly root: string; readonly found: { readonly ask: AskLine; readonly path: string }; readonly ask: AskLine }) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const fullPath = path.resolve(input.root, input.found.path)
          const current = yield* fs.readFileString(fullPath).pipe(Effect.mapError(asksFileFailure))
          const lines = current.split('\n')
          const { line, lineEnd } = input.found.ask
          lines.splice(line - 1, lineEnd - line + 1, ...WorkstreamMarkdown.renderAsk(input.ask).split('\n'))
          yield* writeAskFile(fullPath, lines.join('\n'))
        })

      /** One ask as every channel reads it: evidence, commits, canonical ask and threads. */
      const viewOfAsk = (input: {
        readonly root: string
        readonly files: ReadonlyArray<WorkFile>
        readonly ask: AskLine
        readonly path: string
        readonly messages?: ReadonlyArray<{ readonly seq: number; readonly text: string }> | undefined
      }) =>
        Effect.gen(function* () {
          const answerSeq = input.ask.answer?.startsWith('#') === true ? Number(input.ask.answer.slice(1)) : null
          const answerMessage = answerSeq === null ? null : (input.messages?.find(message => message.seq === answerSeq) ?? null)
          const proven = yield* WorkstreamRepo.ancestors({ root: input.root, revisions: input.ask.revs })
          const threads = yield* store.threadsOf(input.ask.id)

          return {
            id: input.ask.id,
            text: input.ask.text,
            state: input.ask.state,
            seen: input.ask.seen,
            answer: input.ask.answer,
            revs: input.ask.revs,
            owner: input.ask.owner,
            dupe: input.ask.dupe,
            reason: input.ask.reason,
            title: input.ask.title,
            questions: input.ask.questions,
            claimed: input.ask.claimed,
            path: input.path,
            line: input.ask.line,
            canonical: input.ask.dupe !== null && input.files.some(file => file.asks.some(ask => ask.id === input.ask.dupe)) ? input.ask.dupe : null,
            answerMessage,
            commits: input.ask.revs.map(id => ({ id, onTrunk: proven.has(id) })),
            threads,
          }
        })

      /** What one project's rows are made of: its working copy's work files and its revisions; a failure names the project instead of failing the board. */
      const boardSourceOf = (input: {
        readonly landed: ReadonlyMap<string, string>
        readonly threads: ReadonlyMap<string, ReadonlyArray<{ id: string }>>
        readonly root: string
        readonly jj: boolean
        readonly since: number
        readonly changelog: boolean
      }) =>
        Effect.gen(function* () {
          const sources = yield* askSources(input.root)
          const files = workFiles(sources)
          const captured = yield* capturedPath(input.root)
          // The captured file lives outside the checkout, so trunk never annotates it: its own last write dates its asks.
          const capturedAt = captured === null ? null : yield* capturedWriteTime(captured)
          const revs = files.flatMap(file =>
            file.asks.flatMap(ask => {
              if (ask.state !== 'built' || ask.revs.length > 0) return ask.revs
              return (input.threads.get(ask.id) ?? []).flatMap(thread => input.landed.get(thread.id) ?? [])
            }),
          )
          // The cached read answers the same rows with a walk bounded by whether trunk moved; a cache that fails falls back
          // to the full read inside it, so the board never reads less than it did.
          const revisions = input.jj
            ? yield* readCachedBoardRevisions({ store: boardCache, root: input.root, roots, revs, since: input.changelog ? input.since : null })
            : []
          const written = input.jj ? yield* writtenTimes({ root: input.root, sources, files, captured: { path: captured, at: capturedAt } }) : undefined

          return {
            root: input.root,
            // The plans' rows stand when the captured asks cannot be read; the error says which line hides them.
            error: sources.filter(source => source.path === captured).map(source => WorkstreamMarkdown.unreadable(source))[0] ?? null,
            files,
            revisions,
            written,
          }
        }).pipe(
          Effect.provideContext(services),
          Effect.catchTag('WorkstreamFailure', failure =>
            Effect.succeed({ root: input.root, error: failure.message, files: [], revisions: [], written: undefined }),
          ),
        )

      /**
       * The bookmark each thread's workspace stands on. A jj repository answers for all its workspaces in one read
       * (`thread-<id>`, the name the workspace plugin gives them); any other project asks that plugin thread by thread.
       */
      const branchesOf = (input: { readonly root: string; readonly jj: boolean; readonly threads: ReadonlyArray<string> }) =>
        input.jj
          ? WorkstreamRepo.workspaceBookmarks({ root: input.root }).pipe(
              Effect.provideContext(services),
              Effect.orElseSucceed(() => new Map<string, string | null>()),
              Effect.map(found => input.threads.map(thread => ({ thread, branch: found.get(`thread-${thread}`) ?? null }))),
            )
          : Effect.forEach(
              input.threads,
              thread =>
                Effect.map(readOptional('workspaces.forgeInspection', { thread }), found => ({
                  thread,
                  branch: Option.getOrNull(Option.map(Option.flatMap(found, decodeWorkspaceBranch), read => read.branch)),
                })),
              { concurrency: 4 },
            )

      /**
       * The linked threads that hand requests to others: the threads they delegated to hold two or more different requests.
       * Such a thread is always busy, so its state says nothing about one request (orchestrator, 2026-12-25). A thread that
       * splits its own request among helpers is no orchestrator. One read per hundred threads counts their children, and
       * only a thread with two or more has them listed, archived ones too.
       */
      const orchestratorsOf = (links: ReadonlyArray<{ readonly threadId: string; readonly nodeId: string }>) =>
        Effect.gen(function* () {
          const requests = new Map<string, Set<string>>()
          for (const link of links) requests.set(link.threadId, (requests.get(link.threadId) ?? new Set()).add(link.nodeId))
          if (requests.size === 0) return new Set<string>()
          const counted = yield* Effect.forEach(Array.chunksOf([...requests.keys()], 100), threads =>
            Effect.map(readOptional('delegation.childCounts', { threads }), result => Option.flatMap(result, decodeChildCounts)),
          )
          const several = counted.flatMap(page => (Option.isNone(page) ? [] : page.value.counts.filter(each => each.count > 1).map(each => each.thread)))
          const found = yield* Effect.forEach(
            several,
            threadId =>
              Effect.map(readOptional('delegation.childThreads', { threadId, limit: 1000 }), result => {
                const children = Option.match(Option.flatMap(result, decodeChildThreads), { onNone: () => [], onSome: value => value.threads })
                return new Set(children.flatMap(child => [...(requests.get(child) ?? [])])).size > 1 ? [threadId] : []
              }),
            { concurrency: 4 },
          )

          return new Set(found.flat())
        })

      /** The board's one read: every project's rows, narrowed by the input's filters, plus the groups and counts a channel prints. */
      const readBoard = (input: BoardInput) =>
        Effect.gen(function* () {
          const now = input.now ?? (yield* Clock.currentTimeMillis)
          const since = input.since ?? now - 7 * day
          const changelog = input.changelog !== false
          const page = Option.flatMap(yield* readOptional('threads.list', { includeArchived: true, limit: 200 }), decodeThreadPage)
          const known = new Map(Option.match(page, { onNone: () => [], onSome: value => value.threads.map(thread => [thread.id, thread] as const) }))
          const links = yield* store.all()
          // A thread that works on nothing reads no repository: its card stays away for free.
          if (input.threadId !== undefined && !links.some(link => link.threadId === input.threadId))
            return { checkedAt: now, projects: [], threads: [], rows: [], groups: [], changelog: [], counts: WorkstreamBoard.counts([]), since }
          const named = yield* Effect.gen(function* () {
            if (input.threadId !== undefined) {
              const linkedIn = [...new Set(links.filter(link => link.threadId === input.threadId && link.root !== '').map(link => link.root))]
              if (linkedIn.length > 0) return linkedIn
              const project = known.get(input.threadId)?.project ?? null
              return project === null ? [yield* rootOf(undefined)] : [project]
            }
            if (input.roots !== undefined) return input.roots
            const projects = Option.flatMap(yield* readOptional('projects.list', { images: false }), decodeProjectList)

            if (Option.isSome(projects) && projects.value.projects.length > 0) return projects.value.projects.map(project => project.path)
            return [yield* rootOf(undefined)]
          })
          const canonical = yield* Effect.forEach(named, root => Effect.provideContext(WorkstreamRepo.canonicalRoot(root), services), { concurrency: 4 })
          const unique = [...new Map(canonical.map(each => [each.root, each])).values()]
          const linkRoots = [...new Set(links.map(link => link.root).filter(root => root !== ''))]
          const canonicalLinkRoots = new Map(
            yield* Effect.forEach(
              linkRoots,
              root => Effect.map(Effect.provideContext(WorkstreamRepo.canonicalRoot(root), services), each => [root, each.root] as const),
              {
                concurrency: 4,
              },
            ),
          )
          // A linked thread older than the page above keeps its real title too.
          const untitled = [...new Set(links.map(link => link.threadId))].filter(id => !known.has(id))
          const older = yield* Effect.forEach(Array.chunksOf(untitled, 100), threads =>
            Effect.map(readOptional('threads.titles', { threads }), found => Option.flatMap(found, decodeThreadTitles)),
          )
          const titles = new Map([
            ...[...known.values()].map(thread => [thread.id, thread.title] as const),
            ...older.flatMap(found => (Option.isNone(found) ? [] : found.value.threads.map(thread => [thread.id, thread.title] as const))),
          ])
          const titleOf = (id: string) => titles.get(id) ?? 'Untitled thread'
          /** A project's thread links: the ones resolved in it, and older ones that name no repository. */
          const threadsIn = (project: string) => {
            const threads = new Map<string, Array<{ id: string; title: string; at?: number }>>()
            for (const link of links) {
              if (link.root !== '' && canonicalLinkRoots.get(link.root) !== project) continue
              const list = threads.get(link.nodeId) ?? []
              list.push({ id: link.threadId, title: titleOf(link.threadId), at: link.linkedAt })
              threads.set(link.nodeId, list)
            }
            return threads
          }
          const ids = new Set(links.map(link => link.threadId))
          const [queued, pages, history] = yield* Effect.all(
            [
              Effect.map(readOptional('integrations.list', { status: ['queued', 'running'], limit: 500 }), result => Option.flatMap(result, decodeQueueList)),
              Effect.forEach(
                Array.chunksOf([...ids], 1000),
                threads => Effect.map(readOptional('threads.placementFacts', { threads }), result => Option.flatMap(result, decodeFacts)),
                { concurrency: 4 },
              ),
              ids.size === 0
                ? Effect.succeed(decodeLandings({ rows: [] }))
                : Effect.map(readOptional('landing.history', { limit: 200 }), result => Option.flatMap(result, decodeLandings)),
            ],
            { concurrency: 3 },
          )
          const active = new Set<string>()
          for (const page of pages) {
            if (Option.isNone(page)) continue
            for (const fact of page.value.facts)
              if (fact.state === 'working' || fact.backgroundJobs > 0 || (fact.wake !== null && fact.wake.dead === undefined)) active.add(fact.thread)
          }
          const orchestrators = yield* orchestratorsOf(links)
          // The ledger is newest first. A shared thread's push alone cannot say which request it finished.
          const shared = new Set<string>()
          const owner = new Map<string, string>()
          for (const link of links) {
            if (owner.has(link.threadId) && owner.get(link.threadId) !== link.nodeId) shared.add(link.threadId)
            owner.set(link.threadId, link.nodeId)
          }
          const landed = new Map<string, string>()
          if (Option.isSome(history))
            for (const row of history.value.rows) {
              const id = row.by?.replace(/^thread-/u, '')
              if (id && ids.has(id) && !shared.has(id) && !landed.has(id) && row.verdict === 'pushed' && row.sha && /^[a-f0-9]{7,64}$/u.test(row.sha))
                landed.set(id, row.sha)
            }
          const queue = new Map<string, { position: number; status: string }>()
          const perTarget = new Map<string, number>()
          for (const entry of Option.getOrElse(queued, () => [])) {
            const position = (perTarget.get(entry.target) ?? 0) + 1
            perTarget.set(entry.target, position)
            if (!queue.has(entry.thread)) queue.set(entry.thread, { position, status: entry.status })
          }
          const sources = yield* Effect.forEach(
            unique,
            each => boardSourceOf({ landed, threads: threadsIn(each.root), root: each.root, jj: each.jj, since, changelog }),
            { concurrency: 4 },
          )
          /** Every project's rows from what was read once, with the queue places known so far. */
          const projected = () =>
            sources.map(source => ({
              error: source.error,
              ...WorkstreamBoard.compute({
                project: source.root,
                files: source.files,
                revisions: source.revisions,
                threads: threadsIn(source.root),
                active,
                orchestrators,
                landed,
                queue,
                now,
                since,
                written: source.written,
              }),
            }))
          let boards = projected()
          // The fleet's landing queue fills the same field when it is visible: a built row whose thread workspace carries
          // the queued bookmark gets that line's place. It reads built rows and requests that may be waiting for a landing, so a project with none
          // costs one encode and no jj call, and any number of them costs one; `integrations.list` wins when both name a thread, since that queue lands it.
          const fleet = Option.map(Option.flatMap(yield* readOptional('landing.queue', {}), decodeFleetQueue), entries =>
            entries.filter(entry => ['queued', 'running', 'held', 'waiting'].includes(entry.status)),
          )
          if (Option.isSome(fleet) && fleet.value.length > 0) {
            const branches = (yield* Effect.forEach(
              boards,
              (board, index) => {
                const threads = [
                  ...new Set(
                    board.rows
                      .filter(row => row.stage === 'built' || (row.kind === 'ask' && unique[index]?.jj && row.stage === 'queued'))
                      .flatMap(row => row.threads.map(thread => thread.id)),
                  ),
                ]
                const project = unique[index]
                return threads.length === 0 || project === undefined ? Effect.succeed([]) : branchesOf({ ...project, threads })
              },
              { concurrency: 4 },
            )).flat()
            const places = WorkstreamBoard.fleetPlaces({ queue: fleet.value, branches })
            let added = false
            for (const [thread, place] of places) {
              if (queue.has(thread)) continue
              queue.set(thread, place)
              added = true
            }
            // Rewritten only when a row gained a place: the projection is pure, so this is the same board plus the queue.
            if (added) boards = projected()
          }
          const names = WorkstreamFilters.nameProjects(
            yield* Effect.forEach(unique, each => Effect.map(WorkstreamRepo.repositoryOf(each.root), repository => ({ root: each.root, repository })), {
              concurrency: 4,
            }),
          )
          const linkedThreads = new Map<string, Set<string>>()
          for (const [index, each] of unique.entries())
            for (const [node, threads] of threadsIn(each.root))
              for (const thread of threads) {
                if (input.threadId !== undefined && thread.id !== input.threadId) continue
                const nodes = linkedThreads.get(thread.id) ?? new Set<string>()
                // A duplicate ask has no row: the thread works on the ask that stands for it.
                nodes.add(`${each.root}:${boards[index]?.duplicates.get(node) ?? node}`)
                linkedThreads.set(thread.id, nodes)
              }
          const ofThread = input.threadId === undefined ? undefined : (linkedThreads.get(input.threadId) ?? new Set<string>())
          const rows = boards.flatMap(board => board.rows).filter(row => ofThread === undefined || WorkstreamFilters.worksOn(ofThread, row))
          const filtered = WorkstreamFilters.apply(rows, WorkstreamFilters.byRoot(input, names))
          /**
           * The reverse link, derived and never stored: the open questions whose own link names an item
           * (`plugins/agent-loop/README.md`). Read as the Questions plugin's own query so
           * the record stays the single source of truth and the plugin is replaceable; off, an item waits on nothing.
           */
          const openQuestions = Option.getOrElse(
            Option.flatMap(yield* readOptional('questions.list', { status: 'open', limit: 200 }), decodeOpenQuestions),
            (): ReadonlyArray<Question> => [],
          )

          const advice = input.now === undefined ? settings.stageAdvice : undefined
          if (advice && adviceDay !== Math.floor(now / day)) {
            adviceDay = Math.floor(now / day)
            for (const [key, value] of suggestions) if (!value) suggestions.delete(key)
          }
          const candidate =
            advice && input.threadId === undefined
              ? filtered.find(row => StageAdvice.unclear(row) && !suggestions.has(StageAdvice.fingerprint(row)))
              : undefined
          if (advice && candidate) {
            const key = StageAdvice.fingerprint(candidate)
            suggestions.set(key, undefined)
            yield* StageAdvice.suggest(sql, advice, candidate).pipe(
              Effect.flatMap(result => {
                if (!result) return Effect.void
                suggestions.set(result.key, result.suggestion)
                return changed
              }),
              reviewing.withPermits(1),
              Effect.forkIn(pluginScope),
            )
          }
          const waiting = filtered.map(entry => {
            const suggestion = advice && StageAdvice.unclear(entry) ? suggestions.get(StageAdvice.fingerprint(entry)) : undefined
            if (suggestion) return { ...entry, suggestion }
            return entry.kind === 'item' ? { ...entry, waitingQuestions: waitingQuestionsOf({ id: entry.id, questions: openQuestions }) } : entry
          })

          return {
            projects: names.map((each, index) => ({ ...each, error: boards[index]?.error ?? null })),
            threads: [...linkedThreads].map(([id, nodes]) => ({ id, title: titleOf(id), nodes: [...nodes] })),
            rows: waiting,
            groups: WorkstreamBoard.groups(waiting),
            changelog: !changelog ? [] : boards.flatMap(board => board.changelog).toSorted((left, right) => right.at - left.at),
            checkedAt: yield* Clock.currentTimeMillis,
            counts: WorkstreamBoard.counts(waiting),
            since,
          }
        }).pipe(Effect.provideContext(services), Effect.withSpan('workstream board'))

      /** The selected backends, refusing an unknown id with the list of the ones that are on. */
      const selectedBackends = (selected: string | undefined) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const registered = yield* kernel.invoke(workstreamBackends, {})
          const chosen = selected === undefined ? registered : registered.filter(backend => backend.id === selected)
          if (selected !== undefined && chosen.length === 0)
            return yield* new WorkstreamFailure({
              message: `no tracker backend \`${selected}\`: ${registered.length === 0 ? 'none is registered' : `registered: ${registered.map(backend => backend.id).join(', ')}`}`,
              hint: 'Run `notre workstream backends` to list them, and `notre plugins list` to see which backend plugin is on.',
            })

          return chosen
        })

      const proposals = (input: { readonly root?: string | undefined; readonly backend?: string | undefined }) =>
        Effect.gen(function* () {
          const chosen = yield* selectedBackends(input.backend)
          const all = yield* Effect.forEach(
            chosen,
            backend =>
              Effect.map(openSyncState({ sql, backend: backend.id }).proposals, rows =>
                rows.map(row => ({
                  backend: backend.id,
                  id: row.id,
                  localId: row.localId,
                  remoteId: row.remoteId,
                  field: row.field,
                  from: row.from,
                  to: row.to,
                  remoteVersion: row.remoteVersion,
                  state: row.state,
                  generation: row.generation,
                })),
              ),
            { concurrency: 1 },
          )

          return all.flat()
        }).pipe(Effect.mapError(failureOf), Effect.withSpan('workstream proposals'))

      const intake = (input: { readonly root?: string | undefined; readonly backend?: string | undefined; readonly windowMillis?: number | undefined }) =>
        Effect.gen(function* () {
          const root = yield* rootOf(input.root)
          const chosen = yield* selectedBackends(input.backend)
          const files = workFiles(yield* askSources(root))
          const pathOf = new Map(files.map(file => [file.id, file.path]))
          return yield* Intake.intakeProposals({
            root,
            states: chosen.map(backend => ({ backend: backend.id, state: openSyncState({ sql, backend: backend.id }) })),
            now: yield* Clock.currentTimeMillis,
            windowMillis: input.windowMillis ?? Intake.defaultIntakeWindowMillis,
            paths: localId => pathOf.get(localId),
          })
        }).pipe(Effect.provideContext(services), Effect.mapError(failureOf), Effect.withSpan('workstream intake'))

      /**
       * A landing's sync (B8): the same pass, started for the window the push landed, with every failure turned into a
       * warning. A landing that already pushed is never failed by its tracker.
       */
      const afterLanding = (input: {
        readonly root?: string | undefined
        readonly from: string
        readonly to?: string | undefined
        readonly backend?: string | undefined
      }) =>
        Effect.gen(function* () {
          const outcome = yield* Effect.result(sync({ ...input, dryRun: false }))
          if (outcome._tag === 'Failure')
            return {
              from: input.from,
              to: input.to ?? 'trunk()',
              started: [],
              warnings: [{ backend: input.backend ?? 'all', message: outcome.failure.message }],
            }

          return {
            from: outcome.success.from,
            to: outcome.success.to,
            started: outcome.success.passes.map(pass => ({ backend: pass.backend.id, runId: pass.runId })),
            warnings: [],
          }
        }).pipe(Effect.withSpan('workstream sync after landing'))

      return [
        contribute(workstreamBoardChanges).impl({
          name: 'events',
          strength: 'default',
          run: () =>
            Stream.unwrap(
              Kernel.use(kernel => {
                const signals = ['threads.countsChanges', 'installation.watch', 'integrations.watch'].map(id =>
                  kernel.streamEncoded(id, {}).pipe(
                    Stream.map(() => undefined),
                    Stream.catch(() => Stream.empty),
                  ),
                )
                return Effect.succeed(
                  Stream.mergeAll([Stream.fromPubSub(changes), ...signals], { concurrency: 'unbounded' }).pipe(
                    // Threads of a busy server change all the time, and one read of the board takes 0.7 s (median of 200, 2026-12-25).
                    Stream.groupedWithin(Number.MAX_SAFE_INTEGER, '15 seconds'),
                    Stream.map(() => ({})),
                  ),
                )
              }),
            ),
        }),
        contribute(workstreamBoard).impl({ name: 'jj', strength: 'default', run: readBoard }),
        contribute(workstreamSyncAfterLanding).impl({ name: 'jj', strength: 'default', run: input => afterLanding(input).pipe(Effect.tap(() => changed)) }),
        contribute(workstreamProposals).impl({ name: 'jj', strength: 'default', run: proposals }),
        contribute(workstreamIntake).impl({ name: 'jj', strength: 'default', run: intake }),
        contribute(workstreamAsksList).impl({
          name: 'jj',
          strength: 'default',
          run: input => {
            const roots = input.root === undefined ? undefined : [input.root]
            return Effect.map(readBoard({ ...input, roots, kind: 'ask', changelog: false }), board => ({ ...board, changelog: [] }))
          },
        }),
        /**
         * The workstream's ask rows in the Questions list (`plugins/agent-loop/README.md`):
         * its own ledger and stages, appended to `questions.board` instead of a second ask projection. With this
         * plugin off the list is the questions alone; a ledger this read cannot answer leaves those rows untouched.
         * It asks for the asks and no changelog: that part is most of the board's answer and the list draws none of it.
         */
        whenLoaded(
          contribute(questionsBoard).finalize({
            name: 'asks',
            map: (output, input) =>
              Effect.gen(function* () {
                if (input.direction === 'asked-me') return output
                const kernel = yield* Kernel
                const read = yield* kernel
                  .invoke(workstreamBoard, { kind: 'ask', changelog: false, ...(input.threadId === undefined ? {} : { threadId: input.threadId }) })
                  .pipe(Effect.orElseSucceed(() => ({ rows: [], changelog: [], projects: [], threads: [], counts: WorkstreamBoard.counts([]), since: 0 })))
                const status = input.status ?? 'all'
                const asks = askRowsOf(read.rows).filter(row => status === 'all' || row.status === status)
                const rows = input.direction === 'me-asked' ? asks : asks.length === 0 ? output.rows : [...output.rows, ...asks]
                const board = questionBoardOf(rows, { now: yield* Clock.currentTimeMillis, viewer: output.viewer })

                return { ...board, rows: board.rows.slice(0, input.limit ?? 100) }
              }).pipe(Effect.withSpan('questions board asks')),
          }),
        ),
        contribute(workstreamRecap).impl({
          name: 'jj',
          strength: 'default',
          run: input =>
            Effect.map(readWindow(input), result => ({
              from: result.from,
              to: result.to,
              items: result.items,
              unattributed: result.unattributed,
              unknown: result.unknown,
            })),
        }),
        contribute(workstreamChangelog).impl({
          name: 'jj',
          strength: 'default',
          run: input => Effect.map(readWindow(input), result => ({ from: result.from, to: result.to, ...WorkstreamRecap.changelog(result) })),
        }),
        contribute(workstreamBackends).impl({ name: 'registry', strength: 'default', run: () => Effect.succeed([]) }),
        contribute(workstreamSync).impl({ name: 'jj', strength: 'default', run: sync }),
        /**
         * The durable pass `workstream.sync` starts when it may write: one run per binding, exclusive by key, each write
         * fenced on the claim the drive holds (B4/B8). A failed pass fails its run and leaves the tracker as it was; the
         * caller that asked for the sync reads it with `runs.get`.
         */
        ...runKind({
          kind: 'workstream.sync',
          description:
            'One tracker sync pass: read the tracker, reconcile it against the work files with per-field ownership, record the plan and send its writes, each fenced on the drive that holds the run. preview() shows the same plan without writing.',
          input: SyncPassInput,
          output: SyncPassResult,
          startOperation: 'workstream.sync',
          run: syncPass,
        }).map(whenLoaded),
        contribute(workstreamCheck).impl({
          name: 'jj',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const root = yield* rootOf(input.root)
              const files = yield* askSources(root)
              const revisions = yield* WorkstreamRepo.pending({ root, revset: 'trunk()..@' })
              const proven = yield* WorkstreamRepo.ancestors({ root, revisions: WorkstreamCheck.landedRevs(files) })

              return { files: files.length, revisions: revisions.length, issues: WorkstreamCheck.run({ files, revisions, proven }) }
            }).pipe(Effect.provideContext(services), Effect.withSpan('workstream check')),
        }),
        contribute(workstreamLink).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const threadId = yield* threadOf(input)
              const root = yield* rootOf(input.root)
              const nodes = yield* resolve(root, [...new Set(input.nodes)], yield* Clock.currentTimeMillis)
              yield* store.link(threadId, root, nodes)
              yield* changed
              return yield* view(threadId)
            }).pipe(Effect.withSpan('workstream link', { attributes: { nodes: input.nodes.length } })),
        }),
        contribute(workstreamUnlink).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const threadId = yield* threadOf(input)
              yield* store.unlink(threadId, input.nodes)
              yield* changed
              return yield* view(threadId)
            }),
        }),
        contribute(workstreamThread).impl({ name: 'sqlite', strength: 'default', run: input => Effect.flatMap(threadOf(input), view) }),
        contribute(workstreamAsksGet).impl({
          name: 'jj',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const root = yield* rootOf(input.root)
              const found = yield* locateAsk(root, input.id)
              return yield* viewOfAsk({ root, files: found.files, ask: found.ask, path: found.path, messages: input.messages })
            }).pipe(Effect.provideContext(services), Effect.withSpan('workstream asks get')),
        }),
        contribute(workstreamAsksWatch).impl({
          name: 'files',
          strength: 'default',
          run: input => Stream.unwrap(Effect.flatMap(rootOf(input.root), sharedAskIds)),
        }),
        contribute(workstreamAsksCapture).impl({
          name: 'jj',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              // Read before the write lock is taken: a long thread must not hold up another session's capture.
              const said =
                input.messages === undefined ? yield* personMessages({ thread: yield* threadOf({ threadId: input.thread }), cursor: input.cursor }) : null
              const read = said === null ? {} : { read: said.read }
              const messages = said?.messages ?? input.messages ?? []
              const annotations = [...(said?.annotations ?? []), ...(input.annotations ?? [])]

              return yield* Effect.gen(function* () {
                const root = yield* rootOf(input.root)
                yield* readableCaptures(root)
                const files = workFiles(yield* askSources(root))
                const existing = files.flatMap(file => file.asks)
                const result = proposeCaptures({ messages, annotations, existing, cursor: input.cursor })
                if (input.apply !== true) return { applied: false, proposed: [...result.proposed], written: [], skipped: result.skipped, linked: [], ...read }
                const thread = input.thread ?? (yield* CurrentInvocation).scope.thread
                /** The thread these messages came from works on their asks, the new ones and the ones a file already held. */
                const linkAsks = (written: ReadonlyArray<{ readonly id: string; readonly title: string; readonly path: string }>) =>
                  Effect.gen(function* () {
                    if (thread === undefined) return []
                    const linkedAt = yield* Clock.currentTimeMillis
                    const before = new Set((yield* store.list(thread)).map(node => node.id))
                    const held = files.flatMap(each =>
                      each.asks.filter(ask => result.held.includes(ask.id)).map(ask => ({ id: ask.id, title: ask.text, path: each.path })),
                    )
                    const nodes = [...held, ...written].filter(node => !before.has(node.id)).map(node => ({ ...node, kind: 'ask' as const, linkedAt }))
                    yield* store.link(thread, root, nodes)

                    return nodes.map(node => node.id)
                  })
                const captured = input.path === undefined ? yield* capturedPath(root) : null
                const target = input.path ?? captured ?? `${roots[0] ?? 'plans'}/work/asks.md`
                const file = files.find(each => each.path === target)
                if (file === undefined && captured === null)
                  return yield* new WorkstreamFailure({
                    message: `no work file to capture into at ${target}`,
                    hint: 'Seed `plans/work/asks.md` with front matter `work: workstream` and an `id:` (plans/work/work-hierarchy.md §3), or pass --path <work file>.',
                  })
                const fs = yield* FileSystem.FileSystem
                const path = yield* Path.Path
                const fullPath = path.resolve(root, target)
                const current = file === undefined ? capturedSeed(root) : yield* fs.readFileString(fullPath).pipe(Effect.mapError(asksFileFailure))
                const ids = new Set(files.flatMap(each => each.asks.map(ask => ask.id)))
                const fresh = result.proposed.filter(proposal => !ids.has(proposal.id))
                if (fresh.length === 0)
                  return {
                    applied: true,
                    proposed: [...result.proposed],
                    written: [],
                    skipped: result.skipped + result.proposed.length,
                    linked: yield* linkAsks([]),
                    ...read,
                  }
                const lines = fresh.map(proposal =>
                  WorkstreamMarkdown.renderAsk({
                    id: proposal.id,
                    text: proposal.text,
                    checked: false,
                    state: proposal.state,
                    seen: proposal.seen,
                    answer: null,
                    revs: [],
                    owner: null,
                    dupe: proposal.dupe,
                    reason: proposal.reason,
                    questions: [],
                  }),
                )
                const endsWithNewline = current.endsWith('\n')
                const firstLine = current.split('\n').length + (endsWithNewline ? 0 : 1)
                yield* fs.makeDirectory(path.dirname(fullPath), { recursive: true }).pipe(Effect.mapError(asksFileFailure))
                yield* writeAskFile(fullPath, `${current}${endsWithNewline ? '' : '\n'}${lines.join('\n')}\n`)

                return {
                  applied: true,
                  proposed: [...result.proposed],
                  written: fresh.map((proposal, index) => ({ id: proposal.id, path: target, line: firstLine + index })),
                  skipped: result.skipped + (result.proposed.length - fresh.length),
                  linked: yield* linkAsks(fresh.map(proposal => ({ id: proposal.id, title: proposal.text, path: target }))),
                  ...read,
                }
              }).pipe(askWriting)
            }).pipe(Effect.provideContext(services), Effect.withSpan('workstream asks capture')),
        }),
        contribute(workstreamAsksExport).impl({
          name: 'jj',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const root = yield* rootOf(input.root)
              const target = input.path ?? `${roots[0] ?? 'plans'}/work/asks.md`
              const captured = yield* capturedPath(root)
              const fs = yield* FileSystem.FileSystem
              if (captured === null || !(yield* fs.exists(captured).pipe(Effect.mapError(asksFileFailure))))
                return { applied: input.apply === true, path: target, moved: [], skipped: [] }
              yield* readableCaptures(root)
              const files = workFiles(yield* askSources(root))
              const file = files.find(each => each.path === target)
              const source = files.find(each => each.path === captured)
              if (file === undefined)
                return yield* new WorkstreamFailure({
                  message: `no work file to export into at ${target}`,
                  hint: 'Seed `plans/work/asks.md` with front matter `work: workstream` and an `id:` (plans/work/work-hierarchy.md §3), or pass --path <work file>.',
                })
              const wanted = input.ids === undefined ? undefined : new Set(input.ids)
              const held = new Set(files.filter(each => each.path !== captured).flatMap(each => each.asks.map(ask => ask.id)))
              const chosen = (source?.asks ?? []).filter(ask => wanted === undefined || wanted.has(ask.id))
              const moving = chosen.filter(ask => !held.has(ask.id))
              const skipped = chosen.filter(ask => held.has(ask.id)).map(ask => ask.id)
              const path = yield* Path.Path
              const fullPath = path.resolve(root, target)
              const current = yield* fs.readFileString(fullPath).pipe(Effect.mapError(asksFileFailure))
              const endsWithNewline = current.endsWith('\n')
              const firstLine = current.split('\n').length + (endsWithNewline ? 0 : 1)
              const capturedLines = (yield* fs.readFileString(captured).pipe(Effect.mapError(asksFileFailure))).split('\n')
              const blocks = moving.map(ask => capturedLines.slice(ask.line - 1, ask.lineEnd))
              const moved = moving.map((ask, index) => ({
                id: ask.id,
                text: ask.text,
                line: firstLine + blocks.slice(0, index).reduce((sum, block) => sum + block.length, 0),
              }))
              if (input.apply !== true || moving.length === 0) return { applied: input.apply === true, path: target, moved, skipped }
              yield* writeAskFile(fullPath, `${current}${endsWithNewline ? '' : '\n'}${blocks.flat().join('\n')}\n`)
              const dropped = new Set(moving.flatMap(ask => Array.range(ask.line, ask.lineEnd)))
              yield* writeAskFile(captured, capturedLines.filter((_, index) => !dropped.has(index + 1)).join('\n'))

              return { applied: true, path: target, moved, skipped }
            }).pipe(askWriting, Effect.provideContext(services), Effect.withSpan('workstream asks export')),
        }),
        contribute(workstreamAsksStale).impl({
          name: 'jj',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const root = yield* rootOf(input.root)
              const files = workFiles(yield* askSources(root))
              const asks = files.flatMap(file => file.asks)
              const revs = yield* WorkstreamRepo.commitTimes({ root, revisions: asks.flatMap(ask => ask.revs) })
              const now = input.now ?? (yield* Clock.currentTimeMillis)

              const view = WorkstreamStale.compute({
                asks,
                messages: input.messages ?? [],
                revs,
                now,
                since: input.since,
                answeredHours: input.answeredHours ?? 12,
                builtHours: input.builtHours ?? 24,
                landedHours: input.landedHours ?? 48,
                expireDays: input.expireDays ?? 14,
                nudgeDays: input.nudgeDays ?? 7,
                maxAgentLines: input.maxAgentLines ?? 5,
                maxNudges: input.maxNudges ?? 3,
              })
              return {
                flags: [...view.flags],
                agentLines: [...view.agentLines],
                nudges: [...view.nudges],
                expired: [...view.expired],
                medianCloseMs: view.medianCloseMs,
              }
            }).pipe(Effect.provideContext(services), Effect.withSpan('workstream asks stale')),
        }),
        contribute(workstreamAsksClose).impl({
          name: 'jj',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const caller = (yield* CurrentInvocation).participant
              if (caller.kind === 'agent')
                return yield* new WorkstreamFailure({
                  message: 'only the person closes or declines an ask',
                  hint: 'Ask the owner to close it (`notre workstream asks close <id> --state closed-by-owner --words "..."`); a machine writes up to landed, never past it.',
                })
              const root = yield* rootOf(input.root)
              const found = yield* locateAsk(root, input.id)
              if (found.ask.state === 'closed-by-owner' || found.ask.state === 'declined')
                return yield* new WorkstreamFailure({
                  message: `ask ^${input.id} is already ${found.ask.state}`,
                  hint: 'A terminal ask does not move again; capture a new ask instead (`notre workstream asks capture`), or read this one with `notre workstream asks get`.',
                })
              const next: AskLine = { ...found.ask, state: input.state, answer: input.answer ?? found.ask.answer, reason: input.words, claimed: false }
              if (input.apply !== true) return { applied: false, ask: yield* viewOfAsk({ root, files: found.files, ask: next, path: found.path }) }
              yield* rewriteAsk({ root, found, ask: next })

              return { applied: true, ask: yield* viewOfAsk({ root, files: found.files, ask: next, path: found.path }) }
            }).pipe(askWriting, Effect.provideContext(services), Effect.withSpan('workstream asks close')),
        }),
        contribute(workstreamItemsMove).impl({
          name: 'jj',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const root = yield* rootOf(input.root)
              const sources = yield* WorkstreamRepo.workingFiles({ root, roots })
              const files = workFiles(sources)
              const holderOf = (id: string) => files.find(file => file.items.some(item => item.id === id))
              const unknown = [input.id, input.target].find(id => holderOf(id) === undefined)
              if (unknown !== undefined)
                return yield* new WorkstreamFailure({
                  message: `no item ^${unknown} in the work files under ${roots.join(', ')}`,
                  hint: 'Read the board again (`notre workstream board`); the item may have been closed or moved.',
                })
              const file = holderOf(input.id)
              const source = sources.find(each => each.path === file?.path)
              if (file === undefined || source === undefined || holderOf(input.target)?.path !== file.path)
                return yield* new WorkstreamFailure({
                  message: `^${input.id} and ^${input.target} are not in the same plan`,
                  hint: 'An item reorders only among its own plan’s items; move it to the other plan’s file by hand first.',
                })
              const moved = WorkstreamMarkdown.moveItem({ text: source.text, file, id: input.id, target: input.target, edge: input.edge })
              if (Result.isFailure(moved)) return yield* new WorkstreamFailure({ message: moved.failure, hint: 'Read the board again and retry.' })
              const path = yield* Path.Path
              yield* writeAskFile(path.resolve(root, file.path), moved.success.text)

              return { path: file.path, line: moved.success.line }
            }).pipe(askWriting, Effect.provideContext(services), Effect.withSpan('workstream items move')),
        }),
        contribute(workstreamAsksDecide).impl({
          name: 'jj',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const caller = (yield* CurrentInvocation).participant
              if (caller.kind === 'agent')
                return yield* new WorkstreamFailure({
                  message: 'only the person decides an ask',
                  hint: 'Ask the owner to decide it (`notre workstream asks decide <id> --option A --by owner`, or --words when it carries no question); a machine writes up to landed, never past it.',
                })
              const root = yield* rootOf(input.root)
              const found = yield* locateAsk(root, input.id)
              if (found.ask.state === 'closed-by-owner' || found.ask.state === 'declined')
                return yield* new WorkstreamFailure({
                  message: `ask ^${input.id} is already ${found.ask.state}`,
                  hint: 'A terminal ask does not move again; capture a new ask instead (`notre workstream asks capture`), or read this one with `notre workstream asks get`.',
                })
              const at = (input.question ?? 1) - 1
              const question = found.ask.questions[at]
              const option = input.option === undefined || input.option === '' ? undefined : input.option
              /** An ask with questions is decided by picking one; an ask without them by the person's own words. */
              const next: AskLine = yield* Effect.gen(function* () {
                if (found.ask.questions.length === 0) {
                  if (input.words === undefined)
                    return yield* new WorkstreamFailure({
                      message: `ask ^${input.id} carries no question to pick an option from`,
                      hint: 'Pass the decision in the person\'s words (`notre workstream asks decide <id> --words "..."`), or write a question with its options under the ask line first.',
                    })
                  return { ...found.ask, state: 'decided' as const, reason: input.words, claimed: false }
                }
                if (question === undefined)
                  return yield* new WorkstreamFailure({
                    message: `ask ^${input.id} has ${String(found.ask.questions.length)} question(s), not number ${String(input.question ?? 1)}`,
                    hint: 'Pass `question: <1-based place>` of the question to decide.',
                  })
                const labels = question.options.map(each => each.label)
                if (option === undefined)
                  return yield* new WorkstreamFailure({
                    message: `ask ^${input.id} offers ${labels.join(', ')}: the decision picks one`,
                    hint: `Pass one of the options as --option (${labels.join(', ')}).`,
                  })
                if (!labels.includes(option))
                  return yield* new WorkstreamFailure({
                    message: `ask ^${input.id} offers ${labels.join(', ')}, not ${option}`,
                    hint: `Pass one of the options as --option (${labels.join(', ')}).`,
                  })
                const date = input.date ?? new Date(yield* Clock.currentTimeMillis).toISOString().slice(0, 10)

                const questions = found.ask.questions.map((each, index) =>
                  index === at ? { ...each, decision: { option, date, by: 'owner' as const } } : each,
                )
                return {
                  ...found.ask,
                  questions,
                  state: found.ask.state === 'built' || found.ask.state === 'landed' ? found.ask.state : ('decided' as const),
                }
              })
              const settled: AskLine = { ...next, claimed: claimedOf(next) }
              if (input.apply !== true) return { applied: false, ask: yield* viewOfAsk({ root, files: found.files, ask: settled, path: found.path }) }
              yield* rewriteAsk({ root, found, ask: settled })

              return { applied: true, ask: yield* viewOfAsk({ root, files: found.files, ask: settled, path: found.path }) }
            }).pipe(askWriting, Effect.provideContext(services), Effect.withSpan('workstream asks decide')),
        }),
        contribute(workstreamAsksBuilt).impl({
          name: 'jj',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const root = yield* rootOf(input.root)
              const found = yield* locateAsk(root, input.id)
              const { ask } = found
              if (ask.dupe !== null)
                return yield* new WorkstreamFailure({
                  message: `ask ^${input.id} is a duplicate of ^${ask.dupe}`,
                  hint: `Mark ^${ask.dupe} instead: the board shows the canonical ask, not its duplicates.`,
                })
              if (ask.state === 'landed' || ask.state === 'closed-by-owner' || ask.state === 'declined')
                return yield* new WorkstreamFailure({
                  message: `ask ^${input.id} is already ${ask.state}`,
                  hint: 'It is past built and does not move back; capture a new ask for new work (`notre workstream asks capture`).',
                })
              if (ask.questions.some(question => question.decision === null))
                return yield* new WorkstreamFailure({
                  message: `ask ^${input.id} still carries a question the person has not decided`,
                  hint: 'Ask the owner to decide it first (`notre workstream asks decide <id> --option A --by owner`).',
                })
              const built: AskLine = { ...ask, state: 'built' }
              const next: AskLine = { ...built, claimed: claimedOf(built) }
              const apply = input.apply === true
              if (apply && ask.state !== 'built') yield* rewriteAsk({ root, found, ask: next })

              return { applied: apply, ask: yield* viewOfAsk({ root, files: found.files, ask: next, path: found.path }) }
            }).pipe(askWriting, Effect.provideContext(services), Effect.withSpan('workstream asks built')),
        }),
        contribute(workstreamAsksMerge).impl({
          name: 'jj',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const root = yield* rootOf(input.root)
              if (input.id === input.into)
                return yield* new WorkstreamFailure({
                  message: `ask ^${input.id} cannot be merged into itself`,
                  hint: 'Pass the canonical ask as --into: the one every digest shows, not the duplicate.',
                })
              const found = yield* locateAsk(root, input.id)
              const canonical = yield* locateAsk(root, input.into)
              if (canonical.ask.dupe !== null)
                return yield* new WorkstreamFailure({
                  message: `ask ^${input.into} is itself a duplicate of ^${canonical.ask.dupe}`,
                  hint: `Merge into ^${canonical.ask.dupe} instead: a canonical ask is never a duplicate.`,
                })
              const merged: AskLine = { ...found.ask, dupe: input.into }
              const moved = canonical.ask.answer === null || canonical.ask.revs.length === 0
              const canonicalNext: AskLine = {
                ...canonical.ask,
                answer: canonical.ask.answer ?? found.ask.answer,
                revs: canonical.ask.revs.length > 0 ? canonical.ask.revs : found.ask.revs,
              }
              const settled: AskLine = { ...canonicalNext, claimed: claimedOf(canonicalNext) }
              if (input.apply !== true)
                return {
                  applied: false,
                  merged: yield* viewOfAsk({ root, files: found.files, ask: merged, path: found.path }),
                  canonical: yield* viewOfAsk({ root, files: canonical.files, ask: settled, path: canonical.path }),
                }
              if (moved) {
                const fs = yield* FileSystem.FileSystem
                const path = yield* Path.Path
                const fullPath = path.resolve(root, canonical.path)
                const current = yield* fs.readFileString(fullPath).pipe(Effect.mapError(asksFileFailure))
                const lines = current.split('\n')
                lines.splice(canonical.ask.line - 1, canonical.ask.lineEnd - canonical.ask.line + 1, ...WorkstreamMarkdown.renderAsk(settled).split('\n'))
                yield* writeAskFile(fullPath, lines.join('\n'))
              }
              const fs = yield* FileSystem.FileSystem
              const path = yield* Path.Path
              const fullPath = path.resolve(root, found.path)
              const current = yield* fs.readFileString(fullPath).pipe(Effect.mapError(asksFileFailure))
              const lines = current.split('\n')
              lines.splice(found.ask.line - 1, found.ask.lineEnd - found.ask.line + 1, ...WorkstreamMarkdown.renderAsk(merged).split('\n'))
              yield* writeAskFile(fullPath, lines.join('\n'))

              return {
                applied: true,
                merged: yield* viewOfAsk({ root, files: found.files, ask: merged, path: found.path }),
                canonical: yield* viewOfAsk({ root, files: canonical.files, ask: settled, path: canonical.path }),
              }
            }).pipe(askWriting, Effect.provideContext(services), Effect.withSpan('workstream asks merge')),
        }),
        contribute(workstreamHistory).impl({
          name: 'sqlite',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const project = yield* projectOf(input.root)
              const since = input.since ?? (yield* Clock.currentTimeMillis) - 7 * day
              const everything = input.all === true
              const narrowed = input.item !== undefined || input.actor !== undefined
              const limit = input.limit ?? (everything ? 500 : defaultHistoryLimit)
              const recorded = yield* history.list({ root: project.root, item: input.item, actor: input.actor, since, limit })
              const recordedTotal = yield* history.count({ root: project.root, item: input.item, actor: input.actor, since })
              const actor = input.actor
              const read = (commits: number) =>
                project.jj ? commitHistory({ root: project.root, since, limit: commits }) : Effect.succeed({ entries: [] as const, commits: 0 })
              // A page of changes comes from the newest commits: walk `defaultHistoryCommits` of them, and widen (doubling)
              // only while that page is not full and the walk hit its cap. `all`, and a read narrowed to one item or
              // actor, walk the whole window instead: their pages are not sampled.
              let scope = everything || narrowed ? historyCommits : defaultHistoryCommits
              let walked = yield* read(scope)
              while (!everything && !narrowed && recordedTotal + walked.entries.length < limit && walked.commits >= scope && scope < historyCommits) {
                scope = Math.min(scope * 2, historyCommits)
                walked = yield* read(scope)
              }
              const committed = walked.entries.filter(
                entry =>
                  (input.item === undefined || entry.item === input.item) &&
                  (actor === undefined || actor === 'commit' || entry.actor.id === actor || entry.actor.name === actor),
              )
              const total = recordedTotal + committed.length
              const merged = [...recorded, ...committed].toSorted((left, right) => right.at - left.at).slice(0, limit)
              const titles = merged.length === 0 ? new Map<string, string>() : yield* titlesOf(project.root)

              const titleOf = (entry: HistoryEntry) =>
                titles.get(entry.item) ??
                // A row about a line's words carries them (an item changed and later removed may be gone from the files).
                (entry.field === 'text' || entry.field === 'created' || entry.field === 'removed' ? (entry.after ?? entry.before) : null) ??
                `^${entry.item}`
              return {
                entries: merged.map(entry => ({ ...entry, title: titleOf(entry) })),
                total,
                more: total - merged.length,
                commits: walked.commits,
              }
            }).pipe(Effect.withSpan('workstream history')),
        }),
        contribute(workstreamRestore).impl({
          name: 'jj',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              if ((yield* CurrentInvocation).participant.kind === 'agent')
                return yield* new WorkstreamFailure({
                  message: 'only the person restores a change',
                  hint: `Ask the owner to run \`notre workstream restore --change ${input.change} --apply\`; an agent reads the history, it does not undo it.`,
                })
              const project = yield* projectOf(input.root)
              const change = yield* changeOf({ root: project.root, jj: project.jj, id: input.change })
              const fs = yield* FileSystem.FileSystem
              const path = yield* Path.Path
              const files = workFiles(yield* askSources(project.root))
              const ask = files.flatMap(file => file.asks.map(each => ({ ask: each, path: file.path }))).find(each => each.ask.id === change.item)
              const item = files.flatMap(file => file.items.map(each => ({ item: each, path: file.path }))).find(each => each.item.id === change.item)
              const target = ask ?? item
              if (target === undefined)
                return yield* new WorkstreamFailure({
                  message: `no work file under ${roots.join(', ')} holds ^${change.item} any more`,
                  hint: 'A removed line comes back by restoring the file by hand (`jj restore --from <revision> <file>`); `notre workstream history --item <id>` names the commit that removed it.',
                })
              const fullPath = path.resolve(project.root, target.path)
              const lines = (yield* fs.readFileString(fullPath).pipe(Effect.mapError(asksFileFailure))).split('\n')
              const first = ask === undefined ? (item?.item.line ?? 1) : ask.ask.line
              const last = ask === undefined ? first : ask.ask.lineEnd
              const fields = ask === undefined ? WorkstreamHistory.itemFields(item?.item ?? { text: '', checked: false }) : WorkstreamHistory.askFields(ask.ask)
              const current = new Map(fields).get(change.field) ?? null
              if (current !== change.after)
                return yield* new WorkstreamFailure({
                  message: `${change.field} of ^${change.item} changed since: it reads ${current ?? 'nothing'}, not ${change.after ?? 'nothing'}`,
                  hint: 'Restore the newest change instead: `notre workstream history --item <id>` lists them, newest first.',
                })
              const rewritten =
                ask === undefined
                  ? WorkstreamHistory.itemLineWith({ line: lines[first - 1] ?? '', field: change.field, value: change.before })
                  : askLineWith(ask.ask, change.field, change.before)
              const parsed =
                rewritten === undefined
                  ? undefined
                  : WorkstreamMarkdown.parse({ path: target.path, text: ['---', 'work: workstream', 'id: 00000000', '---', rewritten].join('\n') })
              if (rewritten === undefined || parsed === undefined || (parsed.items.length === 0 && parsed.asks.length === 0))
                return yield* new WorkstreamFailure({
                  message: `the ${change.field} of ^${change.item} cannot be put back from the history`,
                  hint: "Edit that line by hand; the history keeps a status, a box and an ask's fields, not the Markdown of an item's words.",
                })
              const result = {
                item: change.item,
                field: change.field,
                from: current,
                to: change.before,
                path: target.path,
                line: first,
                before: lines.slice(first - 1, last).join('\n'),
                after: rewritten,
              }
              if (input.apply !== true) return { applied: false, ...result }
              lines.splice(first - 1, last - first + 1, ...rewritten.split('\n'))
              yield* writeAskFile(fullPath, lines.join('\n'))
              yield* history.record({
                root: project.root,
                operation: workstreamRestore.id,
                changes: [{ item: change.item, field: change.field, before: current, after: change.before }],
              })

              return { applied: true, ...result }
            }).pipe(askWriting, Effect.provideContext(services), Effect.withSpan('workstream restore')),
        }),
        /**
         * History (plugins/workstream/README.md): each mutation reads what it is about to change, runs,
         * and appends one row per changed field once its write succeeded; a preview, a refusal or a no-op appends nothing.
         */
        contribute(workstreamAsksClose).around({
          name: 'history',
          wrap: next => input =>
            Effect.gen(function* () {
              const before = yield* askBefore(input.root, input.id)
              const output = yield* next(input)
              if (output.applied && Option.isSome(before))
                yield* history.record({
                  root: before.value.root,
                  operation: workstreamAsksClose.id,
                  changes: WorkstreamHistory.fieldChanges({ item: input.id, before: before.value.fields, after: WorkstreamHistory.askFields(output.ask) }),
                })

              return output
            }),
        }),
        contribute(workstreamAsksDecide).around({
          name: 'history',
          wrap: next => input =>
            Effect.gen(function* () {
              const before = yield* askBefore(input.root, input.id)
              const output = yield* next(input)
              if (output.applied && Option.isSome(before))
                yield* history.record({
                  root: before.value.root,
                  operation: workstreamAsksDecide.id,
                  changes: WorkstreamHistory.fieldChanges({ item: input.id, before: before.value.fields, after: WorkstreamHistory.askFields(output.ask) }),
                })

              return output
            }),
        }),
        contribute(workstreamAsksBuilt).around({
          name: 'history',
          wrap: next => input =>
            Effect.gen(function* () {
              const before = yield* askBefore(input.root, input.id)
              const output = yield* next(input)
              if (output.applied && Option.isSome(before))
                yield* history.record({
                  root: before.value.root,
                  operation: workstreamAsksBuilt.id,
                  changes: WorkstreamHistory.fieldChanges({ item: input.id, before: before.value.fields, after: WorkstreamHistory.askFields(output.ask) }),
                })

              return output
            }),
        }),
        contribute(workstreamAsksMerge).around({
          name: 'history',
          wrap: next => input =>
            Effect.gen(function* () {
              const merged = yield* askBefore(input.root, input.id)
              const canonical = yield* askBefore(input.root, input.into)
              const output = yield* next(input)
              if (output.applied && Option.isSome(merged) && Option.isSome(canonical))
                yield* history.record({
                  root: merged.value.root,
                  operation: workstreamAsksMerge.id,
                  changes: [
                    ...WorkstreamHistory.fieldChanges({ item: input.id, before: merged.value.fields, after: WorkstreamHistory.askFields(output.merged) }),
                    ...WorkstreamHistory.fieldChanges({
                      item: input.into,
                      before: canonical.value.fields,
                      after: WorkstreamHistory.askFields(output.canonical),
                    }),
                  ],
                })

              return output
            }),
        }),
        contribute(workstreamAsksCapture).around({
          name: 'history',
          wrap: next => input =>
            Effect.gen(function* () {
              const output = yield* next(input)
              if (!output.applied || (output.written.length === 0 && output.linked.length === 0)) return output
              const thread = input.thread ?? (yield* CurrentInvocation).scope.thread ?? null
              const texts = new Map(output.proposed.map(proposal => [proposal.id, proposal.text] as const))
              yield* history.record({
                root: (yield* projectOf(input.root)).root,
                operation: workstreamAsksCapture.id,
                changes: [
                  ...output.written.map(written => ({ item: written.id, field: 'created', before: null, after: texts.get(written.id) ?? null })),
                  ...output.linked.map(id => ({ item: id, field: 'thread', before: null, after: thread })),
                ],
              })

              return output
            }),
        }),
        contribute(workstreamLink).around({
          name: 'history',
          wrap: next => input =>
            Effect.gen(function* () {
              const before = yield* linksBefore(input)
              const output = yield* next(input)
              if (Option.isNone(before)) return output
              const threadId = before.value.threadId
              yield* history.record({
                root: (yield* projectOf(input.root)).root,
                operation: workstreamLink.id,
                changes: output.nodes
                  .filter(node => !before.value.roots.has(node.id))
                  .map(node => ({ item: node.id, field: 'thread', before: null, after: threadId })),
              })

              return output
            }),
        }),
        contribute(workstreamUnlink).around({
          name: 'history',
          wrap: next => input =>
            Effect.gen(function* () {
              const before = yield* linksBefore(input)
              const output = yield* next(input)
              if (Option.isNone(before)) return output
              const threadId = before.value.threadId
              const kept = new Set(output.nodes.map(node => node.id))
              const removed = [...before.value.roots].filter(([node]) => input.nodes.includes(node) && !kept.has(node))
              const byRoot = Map.groupBy(removed, ([, root]) => root)
              for (const [root, nodes] of byRoot)
                yield* history.record({
                  root:
                    root === ''
                      ? root
                      : yield* Effect.provideContext(WorkstreamRepo.canonicalRoot(root), services).pipe(
                          Effect.map(project => project.root),
                          Effect.orElseSucceed(() => root),
                        ),
                  operation: workstreamUnlink.id,
                  changes: nodes.map(([node]): FieldChange => ({ item: node, field: 'thread', before: threadId, after: null })),
                })

              return output
            }),
        }),
        whenLoaded(exposures),
        ...(options.instructions === false ? [] : [whenLoaded(workstreamInstructions)]),
        contributeUi({
          plugin: 'workstream',
          entries: [workPanel, ...threadWorkEntries(options.threadWork ?? 'both'), workOpenCommand, threadWorkChip, askChip, askIdChip, askCodeChip],
        }),
      ]
    }),
  })
