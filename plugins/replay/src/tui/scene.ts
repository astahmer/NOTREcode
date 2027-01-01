import { agentEvents, agentInterrupt, agentRun, agentsList, agentSteer } from '@notrecode/agent-loop/contracts'
import { agentContext } from '@notrecode/agent-loop/context'
import { questionsList } from '@notrecode/agent-loop/questions'
import { goalsGet, goalsPause, goalsResume } from '@notrecode/goals/contracts'
import type { AnyOperation } from '@notrecode/kernel/operation'
import { modelsList } from '@notrecode/models/contracts'
import type { Projector } from '@notrecode/replay'
import { runsList, runsWatch } from '@notrecode/runs/contracts'
import { messagesSend, messagesWatch, threadsCreate, threadsList, threadsSearch, threadsWatch } from '@notrecode/threads/contracts'
import { tuiPairOp } from '@notrecode/tui-mcp/contracts'
import { uiStatusItems } from '@notrecode/runtime-contracts/status-items'
import { uiContributions } from '@notrecode/runtime-contracts/ui-contribution'

/**
 * What a TUI session calls and what a capture may write, in one place: recording (`notre replay record`), the replay
 * player and the fixtures all read these two lists, so a recording is decoded through exactly the contracts that made it
 * and scrubbed by exactly the projector set the player assumes (`@notrecode/replay`).
 */

/** The operations a TUI session calls, for the player to decode recorded answers through. */
export const tuiReplayOperations: ReadonlyArray<AnyOperation> = [
  threadsCreate,
  threadsList,
  threadsSearch,
  threadsWatch,
  messagesSend,
  messagesWatch,
  agentRun,
  agentSteer,
  agentInterrupt,
  agentEvents,
  agentContext,
  agentsList,
  modelsList,
  questionsList,
  runsList,
  runsWatch,
  goalsGet,
  goalsPause,
  goalsResume,
  // The terminal's own lease: recorded so a replay shows the chip the session had, and answered from the archive.
  tuiPairOp,
  uiStatusItems,
  // The slot items, cards and keys plugins declare: the first call a session makes once its status items loaded.
  uiContributions,
]

/**
 * Which payloads a capture may write whole. A field the projector does not name is not redacted into a marker — the call
 * is left unrecorded and the footer says why, because a replay comparing the real input against a marker would diverge.
 */
export const tuiReplayProjectors: ReadonlyArray<Projector> = [
  { operations: ['threads.create'], fields: ['title'] },
  { operations: ['threads.list'], fields: ['limit', 'project', 'includeArchived'] },
  { operations: ['threads.watch'], fields: ['project', 'includeArchived'] },
  { operations: ['messages.send'], fields: ['thread', 'parts'] },
  { operations: ['messages.watch'], fields: ['thread', 'cursor', 'tail'] },
  // The page a bounded open leaves out: the cursor it pages back from, and the page size the view asked for.
  { operations: ['messages.list'], fields: ['thread', 'cursor', 'order', 'limit'] },
  { operations: ['agent.run'], fields: ['threadId', 'wait', 'agent', 'model'] },
  // The TUI's own interrupt: the run it stops and the constant reason it sends, never free text from the session.
  { operations: ['agent.interrupt'], fields: ['runId', 'reason'] },
  { operations: ['agent.events'], fields: ['threadId', 'runId', 'after'] },
  { operations: ['agent.context'], fields: ['threadId', 'agent', 'model', 'summary'] },
  { operations: ['runs.list'], fields: ['states', 'kind', 'threadId', 'project', 'limit'] },
  { operations: ['runs.watch'], fields: ['runId', 'after', 'threadId'] },
  { operations: ['goals.get'], fields: ['id', 'threadId'] },
  { operations: ['goals.pause'], fields: ['id', 'threadId'] },
  { operations: ['goals.resume'], fields: ['id', 'threadId'] },
  { operations: ['questions.list'], fields: ['status', 'threadId', 'limit'] },
  { operations: ['agents.list'], fields: [] },
  { operations: ['models.list'], fields: [] },
  { operations: ['threads.search'], fields: ['query', 'limit'] },
  // A lease input is a tag and an id: the id names the lease the recording held, and carries no payload.
  { operations: ['tui.pair'], fields: ['_tag', 'pairing'] },
  { operations: ['ui.contributions'], fields: [] },
  // Solo, shared or team, asked once connected: the palette offers the first Share on it.
  { operations: ['sharing.status'], fields: [] },
  // The starters plugin's draft suggestions, read by the id its `DraftSuggestion` declares.
  { operations: ['starters.list'], fields: [] },
  { operations: ['ui.statusItems'], fields: ['threadId'] },
  // The status line's facts: one setting's key, the open thread, and the approval mode and health it shows.
  { operations: ['config.resolve'], fields: ['key', 'threadId'] },
  { operations: ['health.list'], fields: [] },
  { operations: ['approvals.getMode'], fields: ['project', 'thread'] },
  // The thread cards plugins declare through `ui.contributions`: each query names the open thread, nothing else.
  { operations: ['workstream.board'], fields: ['threadId'] },
  // The delegation column's rows (subagents, background jobs): the open thread, and nothing else leaves the session.
  { operations: ['delegation.threadSubagents'], fields: ['threadId'] },
  { operations: ['delegation.threadBackgroundJobs'], fields: ['threadId'] },
  // The workspace's Changes card and the integration queue's Landing card: the open thread and the card's own filters.
  { operations: ['workspaces.changes'], fields: ['thread'] },
  { operations: ['integrations.list'], fields: ['thread', 'status', 'dismissed'] },
  { operations: ['reviews.waiting'], fields: ['threadId'] },
  { operations: ['todos.get'], fields: ['threadId'] },
  { operations: ['questions.board'], fields: ['threadId'] },
  { operations: ['machine.where'], fields: ['thread'] },
  { operations: ['triggers.list'], fields: ['threadId', 'enabled'] },
  { operations: ['threads.subscriptions'], fields: ['thread'] },
  { operations: ['branchMap.counts'], fields: ['thread'] },
  { operations: ['annotations.list'], fields: ['threadId'] },
]
