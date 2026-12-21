import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'
import { PeerError } from './peer-contracts.ts'
import { ResourceId } from './resources.ts'

/** One call a peer routes to the thread's host: the resource it is about, the operation to run there and its input. */
const ForwardedThreadCall = Schema.Struct({
  thread: ResourceId,
  operation: Schema.String,
  input: Schema.Json,
})
export type ForwardedThreadCall = typeof ForwardedThreadCall.Type

/**
 * What a caller forwards to the installation hosting a thread: the real operation to run and its input as JSON. The
 * operation is a literal, so a grant names the family once instead of growing a peer id for every run operation.
 */
const forward = <const Ops extends readonly [string, ...string[]]>(ops: Ops) =>
  Schema.Struct({ ...ForwardedThreadCall.fields, operation: Schema.Literals(ops) })

/**
 * Read, watch, act on and manage a shared thread on the installation that hosts it: the run, its journal, the thread row
 * and its presence stay there, and the caller reads them through these internal operations instead of a copy. Reading,
 * watching and acting ride the grant that already authorizes the same thing on the thread (`messages.list`,
 * `messages.watch`, `messages.send`); approving, renaming and the archive holds have their own names, so sharing a
 * thread never lets a peer approve its runs, rename it, or read why it is held.
 */
export const peersThreadRead = defineOperation({
  id: 'peers.thread.read',
  kind: 'query',
  description:
    'Reads a shared thread from the installation hosting it: its runs (runs.list, runs.get), its export (threads.export), who watches it there (presence.get) and its composer draft (drafts.get), answered with owner-keyed run ids and the thread as its resource id. Internal: a peer calls it, and its grant needs messages.list on the thread (messages.send too for drafts.get: the draft is for co-editors).',
  input: forward(['runs.list', 'runs.get', 'threads.export', 'presence.get', 'drafts.get']),
  output: Schema.Json,
  error: PeerError,
})

export const peersThreadWatch = defineOperation({
  id: 'peers.thread.watch',
  kind: 'subscription',
  description:
    'Streams a shared thread from the installation hosting it: the lifecycle and activity events of runs.watch and the live progress of agent.events, the live edits and carets of its composer draft (drafts.watch), and who watches it there (presence.changed), as JSON elements. Internal: a peer calls it, and its grant needs messages.watch on the thread (messages.send too for drafts.watch: the draft is for co-editors).',
  input: forward(['runs.watch', 'agent.events', 'drafts.watch', 'presence.changed']),
  output: Schema.Json,
  error: PeerError,
})

export const peersThreadAct = defineOperation({
  id: 'peers.thread.act',
  kind: 'mutation',
  description:
    'Steers or interrupts a run of a shared thread on the installation hosting it (agent.steer, agent.interrupt), opens, edits, adds a moved message to, moves a caret in or claims a send of its composer draft (drafts.open, drafts.update, drafts.append, drafts.cursor, drafts.claim), keeps or ends the peer’s presence lease on it (presence.watch, presence.leave) and marks the peer typing in its composer (presence.typing), as the peer participant, so the host’s own membership, budget and approval guards decide. The run or the draft must belong to the named thread. Internal: a peer calls it, and its grant needs messages.send on the thread. Runs only when a peer participant asked.',
  input: forward([
    'agent.steer',
    'agent.interrupt',
    'drafts.open',
    'drafts.update',
    'drafts.append',
    'drafts.cursor',
    'drafts.claim',
    'presence.watch',
    'presence.leave',
    'presence.typing',
  ]),
  output: Schema.Json,
  error: PeerError,
})

export const peersThreadApprove = defineOperation({
  id: 'peers.thread.approve',
  kind: 'mutation',
  description:
    'Approves or rejects the approval a run of a shared thread waits for, on the installation hosting it (runs.approve, runs.reject), recording the peer participant as the approver. Internal: a peer calls it, and it needs its own grant (peers.thread.approve), which sharing a thread does not include. Runs only when a peer participant asked.',
  input: forward(['runs.approve', 'runs.reject']),
  output: Schema.Json,
  error: PeerError,
})

export const peersThreadManage = defineOperation({
  id: 'peers.thread.manage',
  kind: 'mutation',
  description:
    'Renames, archives or restores a shared thread on the installation hosting it (threads.rename, threads.archive, threads.unarchive), and reads why it is held back from auto-archive there (threads.archiveHolds), as the peer participant, so the host’s own membership, budget and approval guards decide. Internal: a peer calls it, and it needs its own grant (peers.thread.manage), which sharing a thread does not include. Runs only when a peer participant asked.',
  input: forward(['threads.rename', 'threads.archive', 'threads.unarchive', 'threads.archiveHolds']),
  output: Schema.Json,
  error: PeerError,
})
