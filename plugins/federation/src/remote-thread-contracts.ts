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
    'Reads a shared thread from the installation hosting it: its runs (runs.list, runs.get), its export (threads.export), who watches it there (presence.get), its composer draft (drafts.get), the agents a co-editor may write to there (agents.list: who each is, never what it runs with) and their profiles (participants.resolve, of that installation’s own agents only), answered with owner-keyed run ids and the thread as its resource id. Internal: another installation calls it, and its grant needs messages.list on the thread (messages.send too for drafts.get and for the whole agents.list: the draft and the agents to write to are for co-editors; a share that only reads is answered the agents it names).',
  input: forward(['runs.list', 'runs.get', 'threads.export', 'presence.get', 'drafts.get', 'agents.list', 'participants.resolve']),
  output: Schema.Json,
  error: PeerError,
})

export const peersThreadWatch = defineOperation({
  id: 'peers.thread.watch',
  kind: 'subscription',
  description:
    'Streams a shared thread from the installation hosting it: the lifecycle and activity events of runs.watch and the live progress of agent.events, the live edits and carets of its composer draft (drafts.watch), who watches it there (presence.changed) and where one of that installation’s own agents works in it (presence.whereabouts), as JSON elements. Internal: another installation calls it, and its grant needs messages.watch on the thread (messages.send too for drafts.watch: the draft is for co-editors).',
  input: forward(['runs.watch', 'agent.events', 'drafts.watch', 'presence.changed', 'presence.whereabouts']),
  output: Schema.Json,
  error: PeerError,
})

// The thread heartbeat and leave are the thread room's detailed membership operations (P4).
export const roomWrites = ['presence.room.join', 'presence.room.set', 'presence.room.leave', 'presence.watch', 'presence.leave'] as const
export const peersThreadRoom = defineOperation({
  id: 'peers.thread.room',
  kind: 'mutation',
  description:
    'Updates the caller’s presence in a shared thread’s rooms on its host. Requires messages.list on the owner. Runs only when the person asks by opening, using or leaving the surface.',
  input: forward(roomWrites),
  output: Schema.Json,
  error: PeerError,
})

export const peersThreadAct = defineOperation({
  id: 'peers.thread.act',
  kind: 'mutation',
  description:
    'Steers or stops a run of a shared thread on the installation hosting it (agent.steer, agent.interrupt), opens, edits, adds a moved message to, moves a caret in or claims a send of its composer draft (drafts.open, drafts.update, drafts.append, drafts.cursor, drafts.claim), marks the other installation typing in its composer (presence.typing) and runs one of that installation’s own agents on the thread for a message written to it (agent.run, naming the agent only: the host picks the model and pays, and refuses an agent its roster does not offer, one disabled included), as the participant of another installation, so the host’s own membership, budget and permission guards decide. The run or the draft must belong to the named thread. Internal: another installation calls it, and its grant needs messages.send on the thread. Runs only when a participant of another installation asked.',
  input: forward([
    'agent.steer',
    'agent.interrupt',
    'drafts.open',
    'drafts.update',
    'drafts.append',
    'drafts.cursor',
    'drafts.claim',
    'presence.typing',
    'agent.run',
  ]),
  output: Schema.Json,
  error: PeerError,
})

export const peersThreadApprove = defineOperation({
  id: 'peers.thread.approve',
  kind: 'mutation',
  description:
    'Answers the permission request a run of a shared thread waits for, on the installation hosting it (runs.approve, runs.reject), recording the participant of another installation as the approver. Internal: another installation calls it, and it needs its own grant (peers.thread.approve), which sharing a thread does not include. Runs only when a participant of another installation asked.',
  input: forward(['runs.approve', 'runs.reject']),
  output: Schema.Json,
  error: PeerError,
})

export const peersThreadManage = defineOperation({
  id: 'peers.thread.manage',
  kind: 'mutation',
  description:
    'Renames, archives or restores a shared thread on the installation hosting it (threads.rename, threads.archive, threads.unarchive), and reads why it is held back from auto-archive there (threads.archiveHolds), as the participant of another installation, so the host’s own membership, budget and permission guards decide. Internal: another installation calls it, and it needs its own grant (peers.thread.manage), which sharing a thread does not include. Runs only when a participant of another installation asked.',
  input: forward(['threads.rename', 'threads.archive', 'threads.unarchive', 'threads.archiveHolds']),
  output: Schema.Json,
  error: PeerError,
})
