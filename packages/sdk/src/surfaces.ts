import { agentContext } from '@notrecode/agent-loop/context'
import { agentEvents, agentInterrupt, agentRun, agentsGet, agentsList, agentSteer, agentTools, contextCompact } from '@notrecode/agent-loop/contracts'
import { toolsList } from '@notrecode/runtime-contracts/exposure'
import { eventsPublish, eventsRecent, eventsWatch } from '@notrecode/mcp/contracts/events'
import { toolsSearch } from '@notrecode/mcp/contracts/search'
import {
  runsApprove,
  runsCancel,
  runsGet,
  runsKinds,
  runsList,
  runsPause,
  runsReject,
  runsResume,
  runsRetry,
  runsStart,
  runsWatch,
} from '@notrecode/runs/contracts'
import { presenceLeave, presenceList, presenceWatch } from '@notrecode/presence/contracts/heartbeat'
import {
  messagesList,
  messagesSend,
  messagesWatch,
  threadsArchive,
  threadsCreate,
  threadsExport,
  threadsFork,
  threadsGet,
  threadsImport,
  threadsList,
  threadsRename,
  threadsSearch,
  threadsUnarchive,
  threadsWatch,
} from '@notrecode/threads/contracts'

/**
 * The stable first-party surfaces the namespaced client binds (`client.threads.create(...)`), by contract object, so
 * inputs and outputs keep their decoded types (dates, unions, typed errors). Anything else is `client.call(op | id)`.
 */
export const surfaces = {
  threads: {
    create: threadsCreate,
    get: threadsGet,
    list: threadsList,
    search: threadsSearch,
    watch: threadsWatch,
    rename: threadsRename,
    archive: threadsArchive,
    unarchive: threadsUnarchive,
    fork: threadsFork,
    export: threadsExport,
    import: threadsImport,
  },
  messages: { send: messagesSend, list: messagesList, watch: messagesWatch },
  presence: { list: presenceList, watch: presenceWatch, leave: presenceLeave },
  agent: {
    run: agentRun,
    steer: agentSteer,
    interrupt: agentInterrupt,
    events: agentEvents,
    context: agentContext,
    tools: agentTools,
    compact: contextCompact,
  },
  agents: { list: agentsList, get: agentsGet },
  runs: {
    start: runsStart,
    get: runsGet,
    list: runsList,
    watch: runsWatch,
    approve: runsApprove,
    reject: runsReject,
    cancel: runsCancel,
    pause: runsPause,
    resume: runsResume,
    retry: runsRetry,
    kinds: runsKinds,
  },
  tools: { list: toolsList, search: toolsSearch },
  events: { watch: eventsWatch, recent: eventsRecent, publish: eventsPublish },
} as const

export type Surfaces = typeof surfaces
