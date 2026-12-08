import { Command, Component, Mount, Subscription, UiSchema } from '@effect/ui'
import { type Html, HtmlFiles } from '@effect/ui/html'
import { AgentEvent, agentEvents, agentInterrupt, agentRun, agentSteer, agentsList, agentsOfThread, isAgentProgress } from '@maocode/agent-loop/contracts'
import { runsList, runsWatch, RunStates } from '@maocode/runs/contracts'
import {
  Message as ThreadMessageSchema,
  type Message as ThreadMessage,
  MessagesEvent,
  messagesList,
  messagesSend,
  messagesWatch,
  threadsCreate,
  threadsReplay,
  ThreadTitles,
} from '@maocode/threads/contracts'
import { loadChunk } from '@maocode/web-plugin/chunk-load'
import { Clock, Duration, Effect, Layer, Option, Queue, Schema, Stream, type Types } from 'effect'
import { classes, inlineError } from '../../design/common.ts'
import { css } from '../../design/css.ts'
import { describeError, explainError } from '../../errors.ts'
import { Format } from '../../format.ts'
import { scopedId } from '../../id-scope.ts'
import { KernelClient } from '../../kernel-client.ts'
import { HostCall } from '@maocode/web-plugin/host-call'
import { ThreadAccess, ThreadRights } from './thread-rights.ts'
import { pageRegistry } from '../page-registry.ts'
import { ToolViews } from '@maocode/runtime-contracts/tool-view'
import { directStreams, makeKeptStreams } from '../../kept-streams.ts'
import { CallGroups, type Item, type SteerStatus, timelineItems, timelinePage, TimelineRead, windowItems, type ToolRow } from '../../timeline.ts'
import { Attachments, maxPending, Pending, PickedFile } from '../../views/attachments.ts'
import type { ComposerEvents } from '../../views/composer-component.ts'
import type { ComposerTrayEvents } from '../../views/composer-tray-component.ts'
import { composerChannels } from '../../views/composer-facts.ts'
import { ComposerRecall, PromptRecall, RecallStep } from '../../views/composer-recall.ts'
import { keepDraft, readDraft } from '../../views/draft-store.ts'
import { readStart, writeStart } from '../../views/start-memory.ts'
import { AddMachineDraft, CloneDraft, emptyCloneDraft, emptyMachineDraft } from '../../views/add-flow-drafts.ts'
import { folderPicker } from '@maocode/web-plugin/folder-picker'
import { Starters } from '../../views/starters-mount.ts'
import { RecentThread, remember } from '../../views/recent-threads.ts'
import type { TimelineEvents } from '../../views/timeline-component.ts'
import { type TimelineFacts, timelineChannels } from '../../views/timeline-facts.ts'
import { followWebSettings } from '../../web-settings.ts'
import { PageUrl } from '../../url-state.ts'
import { replayPageSize, ThreadReplayEvent, ThreadReplays, ThreadReplayState } from '../../replay/thread-replay.ts'
import { onServerMachine } from '@maocode/web-plugin/viewer'
import { Picker } from '../../views/picker.ts'

/** Loaded with the first panel that draws it, as the islands were: the page's entry carries none of them. */
const Composer = Component.lazy('Composer', () => import('../../views/composer-component.ts').then(module => module.Composer))
const ComposerTray = Component.lazy('ComposerTray', () => import('../../views/composer-tray-component.ts').then(module => module.ComposerTray))
const ImageGallery = Component.lazy('ImageGallery', () => import('../../views/image-gallery-component.ts').then(module => module.ImageGallery))
const Timeline = Component.lazy('Timeline', () => import('../../views/timeline-component.ts').then(module => module.Timeline))
const SettingsFix = Component.lazy('SettingsFix', () => import('../../views/settings-fix-component.ts').then(module => module.SettingsFix))
const SteerGuard = Component.lazy('SteerGuard', () => import('../../views/steer-guard-component.ts').then(module => module.SteerGuard))

const ImageMenu = Component.lazy('ImageMenu', () => import('../../views/image-menu-component.ts').then(module => module.ImageMenu))

/**
 * The thread view as a part of the Effect UI shell (`plans/30-effect-ui.md` §6): the thread's messages, the
 * live step, the draft, the files, the run, the steering notes, the authors' names and the thumbnails, with
 * `messages.watch` (resumed by the transport) and live `agent.events`. The page's composer commands and the ui-control
 * snapshot read this Model; the timeline and the composer are `timeline-component.ts` and `composer-component.ts`.
 */

/** A thread started in its own workspace or on another machine (`thread-start.ts`): its own chunk, on first use. */
const startChunk = loadChunk(() => import('./thread-start.ts'))

/** File reading and thumbnails load with their own chunk on first use. */
const attachmentIo = loadChunk(() => import('./attachment-io.ts'))

/** An image menu's Copy, Download and Show in Finder: their own chunk, fetched with the first pick. */
const imageActions = loadChunk(() => import('./image-actions.ts'))

/** What an image's right-click menu runs (`page.thread.image.copy|download|reveal`). */
const ImageAction = Schema.Literals(['copy', 'download', 'reveal'])

/**
 * Show in Finder opens a window on the server's screen: offered only while this page is served by this machine (a
 * loopback address), and for a stored file (`artifact:`); `artifacts.reveal` refuses every other caller anyway.
 */
const onThisMachine = onServerMachine(globalThis.location?.hostname ?? '')
const revealable = (uri: string) => onThisMachine && uri.startsWith('artifact:')

/** What a message names (`inline-refs.ts`): read with the first gallery opened, so the page's entry carries none of it. */
const inlineRefs = loadChunk(() => import('@maocode/web-plugin/inline-refs'))

const NamedImage = Schema.Struct({ uri: Schema.String, name: Schema.String })

/** A picked effort the agent loop accepts; anything else (the provider's default, `''`) sends none. */
const decodeEffort = Schema.decodeUnknownOption(Schema.Literals(['low', 'medium', 'high']))

const LiveToolStatus = Schema.Literals(['running', 'approval', 'done', 'failed'])

const SteerMode = Schema.Literals(['next-step', 'now'])
const SteerEntry = Schema.Struct({ state: Schema.Literals(['queued', 'delivered', 'applied']), mode: SteerMode })

/** The revision of the shared composer draft a send claims (`drafts.claim`), so two presses of it post one message. */
const DraftClaim = Schema.Struct({ draftId: Schema.String, seq: Schema.Number, text: Schema.String })

/** Another person's input since this page last sent: a message they posted, or an edit of the shared draft. */
const OthersInput = Schema.Struct({ participant: Schema.String, kind: Schema.Literals(['sent', 'edited']), at: Schema.Number })

const LiveStep = Schema.Struct({
  runId: Schema.String,
  step: Schema.Number,
  text: Schema.String,
  reasoning: Schema.String,
  calls: Schema.Array(Schema.Struct({ callId: Schema.String, operationId: Schema.String, input: Schema.Json })),
})
type LiveStep = typeof LiveStep.Type

/**
 * The fields of a `participants.resolve` profile the timeline draws: the author's name, kind, initials and color, and
 * the id behind a generated name (`Guest 2`) when the viewer is the owner.
 */
const AuthorProfile = Schema.Struct({
  name: Schema.String,
  kind: Schema.Literals(['human', 'agent', 'device', 'peer', 'service']),
  initials: Schema.String,
  color: Schema.Literals(['cobalt', 'green', 'ink']),
  handle: Schema.optionalKey(Schema.NullOr(Schema.String)),
})

/**
 * The message authors on screen, by participant id (`participants.resolve`, at most 200 ids per call). A thread with
 * another person in it names them: an invitation guest is `guest:<invite>:<n>` in the transport and `Bea` (or
 * `Guest 2`) here.
 */
const Names = Schema.Record(Schema.String, AuthorProfile)
const ResolvedProfiles = Schema.Struct({ profiles: Schema.Array(Schema.Struct({ participant: Schema.String, ...AuthorProfile.fields })) })
const decodeProfiles = Schema.decodeUnknownOption(ResolvedProfiles)

const Starter = Schema.Struct({ id: Schema.String, title: Schema.String, prompt: Schema.String })

const StartMode = Schema.Literals(['folder', 'workspace'])
const StartVcs = Schema.NullOr(Schema.Literals(['jj', 'git', 'multi']))

/**
 * Where the new thread works (the start bar beside the folder chip): in the folder or a new workspace from `base`, on
 * this machine (`host: ''`) or a paired server. `vcs` is what the folder's options said; `null` runs in the folder only.
 */
const Start = Schema.Struct({ mode: StartMode, base: Schema.String, host: Schema.String, vcs: StartVcs })

/**
 * The add flow open over the new-thread page (owner round 21): Clone a repository… into `parent` from `source`, or Add a
 * machine…. `null` while none is.
 */
const AddFlow = Schema.Struct({ flow: Schema.Literals(['clone', 'machine']), source: Schema.String, parent: Schema.String })

/** A thread that started on a paired server: the link that opens it there, signed in. */
const Elsewhere = Schema.Struct({ host: Schema.String, threadId: Schema.String, link: Schema.String })

export const ThreadViewModel = Schema.Struct({
  threadId: Schema.String,
  title: Schema.String,
  messages: Schema.Array(ThreadMessageSchema),
  draft: Schema.String,
  /** ↑ recall (`composer-recall.ts`): the earlier message the draft shows, while it is unedited. */
  recall: ComposerRecall,
  starters: Schema.Array(Starter),
  /** The running step from `agent.events`: a preview drawn in place until the step's message is posted. */
  live: LiveStep,
  toolStatus: Schema.Record(Schema.String, LiveToolStatus),
  /** The tool call the run is parked on, from `ApprovalNeeded`. */
  approvalCallId: Schema.String,
  /** Tool rows the reader opened. */
  expanded: Schema.Array(Schema.String),
  runId: Schema.String,
  busy: Schema.Boolean,
  error: Schema.String,
  /** The wire tag behind a failed call's `error`, while its words show: a Settings section that fixes it draws a button. */
  errorTag: Schema.String,
  /** The participant this page is signed in as, and the agent choice for this thread: set by the picker. */
  me: Schema.String,
  agent: Schema.Struct({ id: Schema.String, model: Schema.String }),
  /** The agent was picked on this page: the last run's agent and model no longer replace it. */
  agentPicked: Schema.Boolean,
  /** The reasoning effort picked for this thread's turns (`low`, `medium`, `high`); `''` sends none and the provider decides. */
  effort: Schema.String,
  /** The installation's default agent, which a thread with no picker choice runs with. */
  defaultAgent: Schema.Struct({ id: Schema.String, model: Schema.String }),
  /** Delivery of the steering messages sent from this page, by message id. */
  steers: Schema.Record(Schema.String, SteerEntry),
  /** The agents' names by id (`agents.list`): the seat says who a queued message is for. */
  agentNames: Schema.Record(Schema.String, Schema.String),
  /** The open thread's own agent (`agents.ofThread`): who a page that names no agent (a guest's) sends and queues for. */
  threadAgent: Schema.String,
  /**
   * The thread's shared composer draft and the revision this page's editor last saw (multiplayer M9): a send claims it.
   * `draftId` is `''` while the composer is this page's own.
   */
  shared: Schema.Struct({ draftId: Schema.String, seq: Schema.Number }),
  /** The shared draft's revision this page pressed Send on went first from another page: who sent it, and when. */
  sentBy: Schema.NullOr(Schema.Struct({ participant: Schema.String, at: Schema.Number })),
  /** The newest input another person made since this page last sent: a steer after it asks first (D18). */
  others: Schema.NullOr(OthersInput),
  /** A steer held for an answer, drawn inline above the composer: Steer anyway or Queue. `now` dates the line. */
  guard: Schema.NullOr(Schema.Struct({ ...OthersInput.fields, now: Schema.Number, mode: SteerMode })),
  /** Messages this page queued for after the running turn: each one reads the dock's queue part again. */
  queued: Schema.Number,
  /** `web.toolCalls: open`: a finished turn's work starts open instead of folded (Settings, `mao config set`). */
  foldsOpen: Schema.Boolean,
  /** What Enter does while a turn runs (`web.busyEnter`). */
  busyEnter: Schema.Literals(['queue', 'steer']),
  /** The conversation's text size in pixels (`web.fontSize`): the timeline and the composer, nothing else on the page. */
  fontSize: Schema.Number,
  /** The image the gallery shows (its attachment uri); `''` while it is closed. */
  gallery: Schema.String,
  /** An image's right-click menu, at the pointer; null while closed. */
  imageMenu: Schema.NullOr(Schema.Struct({ uri: Schema.String, x: Schema.Number, y: Schema.Number })),
  /**
   * Where the reader had read this thread when it opened (`threads.seen`): the "Since you left" line stays there.
   * `line` is decided at the first report: `hold` keeps the place (the thread opened on a line, or replies came while the
   * page was hidden), `follow` moves it with what the page showed, so a reply read as it arrives draws no line. `at` is
   * when the reader had last read it (null: never), kept for the panel's life: what the context column counts as new.
   */
  seen: Schema.Struct({
    thread: Schema.String,
    seq: Schema.Number,
    at: Schema.NullOr(Schema.Number),
    line: Schema.Literals(['pending', 'follow', 'hold']),
  }),
  /** The newest seq this page told the server it showed (`threads.see`). */
  reported: Schema.Number,
  /** Who wrote what the timeline draws, by participant id: the label a message carries instead of a transport id. */
  names: Names,
  /** Authors whose name was asked for: a snapshot repeats the same ids, and one ask per author is enough. */
  askedNames: Schema.Array(Schema.String),
  /** Files picked, dropped or pasted, sent with the next message. */
  pending: Schema.Array(Pending),
  /**
   * What the attachment row's plugin items hold that a message carries without words (the annotations' drafts), by
   * thread and item (`IslandEvents.SendableChanged`): while this thread's count is above 0, Send works on an empty draft.
   */
  sendable: Schema.Array(Schema.Struct({ threadId: Schema.String, item: Schema.String, count: Schema.Number })),
  /**
   * Thread settings the new thread's composer items drafted (`IslandEvents.ThreadSettingDrafted`, the tools a new thread
   * starts with), by key: written on the thread when its first message creates it, before that message's turn.
   */
  drafted: Schema.Record(Schema.String, Schema.String),
  /**
   * Image thumbnails by uri: sent attachments (`artifact:`) and the images messages name once read (a workspace path or
   * an artifact); `''` while loading or when unavailable.
   */
  thumbs: Schema.Record(Schema.String, Schema.String),
  /**
   * Stored images at full size by `artifact:` uri, read when the gallery shows one or Copy or Download wants its bytes:
   * a thumbnail is a small WebP (`artifacts.get` `include: "thumbnail"`), so the timeline never carries a whole photo.
   */
  full: Schema.Record(Schema.String, Schema.String),
  /** Images messages name that could not be read, by uri: why, in the page's words. */
  unreadable: Schema.Record(Schema.String, Schema.String),
  /** The images the messages name, in order, read when the gallery opens: the gallery walks them after the attachments. */
  named: Schema.Array(NamedImage),
  /** Threads this panel showed, newest first: a reopened one draws them at once (`recent-threads.ts`). */
  recent: Schema.Array(RecentThread),
  /** Bumped by every open: each open reads a fresh `messages.watch` (a kept one already spent its snapshot). */
  opened: Schema.Number,
  /** Rows the timeline draws: the last `shown` (`timeline.ts` `windowItems`); nearing the top raises it. */
  shown: Schema.Number,
  /**
   * A jump to a message not loaded yet (`timeline.message.reveal`, Jump to message): the pages before are read until it
   * is, then its row is drawn and revealed. Null when no jump waits.
   */
  seek: Schema.NullOr(Schema.Struct({ messageId: Schema.String, root: Schema.String })),
  /** The run waits out a rate limit or an outage (its run control counts down): the timeline draws no "Working" line. */
  waitingOut: Schema.Boolean,
  /**
   * The seq to read the page before the oldest loaded message from (`messages.list` with `order: "desc"`), from the
   * snapshot's `earlier`; null when the thread's first message is loaded, so nothing is left to ask for.
   */
  earlier: Schema.NullOr(Schema.Number),
  /**
   * Playback (`replay/player.ts`): the tab is a recording, not a live session. Its streams are read directly instead of
   * through `kept-streams.ts`, which exists to survive a live tab collection's restarts.
   */
  replay: Schema.Boolean,
  /** The folder the new thread will run in (the composer's folder chip, `threads.create`'s `project`); `''` is the server's own. */
  project: Schema.String,
  start: Start,
  /** The last thread this page started on a paired server, until the next send; `null` otherwise. */
  elsewhere: Schema.NullOr(Elsewhere),
  /** Bumped when this thread got its folder (`threads.setProject`): its folder chip reads the thread again. */
  folderSet: Schema.Number,
  adding: Schema.NullOr(AddFlow),
  /** What Add a machine… held when it was last dismissed: the next open restores it, a pairing clears it (owner round 37 #7). */
  machineDraft: AddMachineDraft,
  /** What Clone a repository… held when it was last dismissed; a clone clears it. */
  cloneDraft: CloneDraft,
  /**
   * A computer pairing in the background (the add-flow council, r37 #7): the Runs on chip says so while it runs, and a
   * refusal waits there with its words until the form opens again to show them under the fields.
   */
  connecting: Schema.NullOr(Schema.Struct({ name: Schema.String, failed: Schema.Boolean, error: Schema.String })),
  /** The folder the newly paired computer could not open: Choose folder sits beside the picker until a folder is chosen. */
  folderMissing: Schema.String,
  /** Back from Add a machine…: the start bar opens Runs on again (`hostMenuOpened` remounts it), until the menu answers. */
  reopenHost: Schema.Boolean,
  hostMenuOpened: Schema.Number,
  /** What this page's person may do on the thread (`thread-rights.ts`); null offers every action. */
  rights: ThreadRights,
  /**
   * Replay mode (`replay/thread-replay.ts`): the thread as it was at a playhead, read-only, with the scrubber in the
   * composer's place; null for the live thread.
   */
  scrub: Schema.NullOr(ThreadReplayState),
})
export type ThreadViewModel = typeof ThreadViewModel.Type

const Profile = Schema.Struct({ participant: Schema.String, ...AuthorProfile.fields })

export const ThreadViewMessage = UiSchema.TaggedEnum({
  UpdatedDraft: { value: Schema.String },
  /** ↑ / ↓ / Escape in the message box (`page.composer.recall`): an earlier message of the person's, or back to the empty draft. */
  Recalled: { step: RecallStep },
  /** The folder chip picked where the new thread runs (`page.composer.folder`); `''` is the server's own folder. */
  ChoseFolder: { project: Schema.String },
  /** The start bar's Works pick (`page.composer.where`): in the folder, or a new workspace from `base`. */
  ChoseWhere: { mode: StartMode, base: Schema.String },
  /** The start bar's Runs on pick (`page.composer.host`): `''` is this machine, else a paired server's name. */
  ChoseHost: { host: Schema.String },
  /** Clone a repository… or Add a machine… opened (`page.composer.clone`, `page.composer.machine.add`). */
  OpenedAdd: { flow: Schema.Literals(['clone', 'machine']), source: Schema.String, parent: Schema.String },
  /** The add flow closed: `result` is the cloned folder or the paired machine's name, `''` when dismissed; `draft` what was left typed. */
  ClosedAdd: {
    result: Schema.String,
    machineDraft: Schema.optionalKey(AddMachineDraft),
    cloneDraft: Schema.optionalKey(CloneDraft),
    /** Back to the picker the flow came from (Runs on, the folder chip), instead of closed. */
    back: Schema.optionalKey(Schema.Boolean),
  },
  /** Add a machine…'s Connect: the form closes and `servers.add` runs in the background. */
  ConnectMachine: { name: Schema.String, url: Schema.String, code: Schema.String, draft: AddMachineDraft },
  ConnectedMachine: { name: Schema.String, error: Schema.String },
  /** Whether the newly paired computer can open the folder the page had chosen. */
  CheckedFolder: { host: Schema.String, project: Schema.String, reachable: Schema.Boolean },
  /** The start bar's Runs on menu answered (a pick or a close): it no longer reopens. */
  AnsweredHostMenu: {},
  /** Choose folder, beside the picker after a new computer could not open the folder. */
  PressedChooseFolder: {},
  /** What the chosen folder can start from on the chosen host, with the pick remembered for it. */
  LoadedStart: { project: Schema.String, host: Schema.String, vcs: StartVcs, base: Schema.String, mode: StartMode },
  /** A plain chat's folder picked (its folder chip, `page.thread.folder`): `threads.setProject`. */
  SetFolder: { project: Schema.String },
  /** `threads.setProject` answered: `error` is `''` once the thread works in `project`. */
  FolderSet: { project: Schema.String, error: Schema.String },
  /** `page.thread.folder.pick` (a refused tool's Pick a folder): the thread's folder picker opens. */
  AskedFolder: {},
  /** This device's folder and machine were kept for the next new thread (`start-memory.ts`). */
  KeptStart: {},
  /** The thread started on a paired server: the page offers the link that opens it there. */
  StartedElsewhere: { host: Schema.String, threadId: Schema.String, link: Schema.String },
  ReceivedStarters: { tasks: Schema.Array(Starter) },
  SelectedStarter: { id: Schema.String },
  /** Nearing the top of a long thread (or page.timeline.earlier): draw the rows the page already holds, or read the page before it. */
  ShowedEarlier: {},
  /**
   * One page of older messages, read with `messages.list`; `next` is the cursor of the page before it. It carries the
   * thread, open and cursor it was asked for (`threadId`, `opened`, `cursor`), so an answer that lands after the tab was
   * retargeted or reopened — or a second answer for a page already joined — is dropped instead of reshaping this view.
   */
  ReceivedEarlier: {
    threadId: Schema.String,
    opened: Schema.Number,
    cursor: Schema.Number,
    messages: Schema.Array(ThreadMessageSchema),
    next: Schema.NullOr(Schema.Number),
  },
  /**
   * `correlationId`: the WebMCP call that sent it (`webmcp:page.composer.send:<n>`), carried by the kernel calls.
   * `anyway`: the inline guard's Steer anyway, so a steer right after another person's send goes through.
   */
  Submitted: { correlationId: Schema.optionalKey(Schema.String), anyway: Schema.optionalKey(Schema.Boolean) },
  /** The shared composer draft's revision this page's editor saw (`drafts.watch`); `draftId: ''` once it is local again. */
  SharedRevision: { draftId: Schema.String, seq: Schema.Number },
  /** Another person's edit reached the shared draft (the editor whose caret moved last). */
  EditedByOther: { participant: Schema.String, at: Schema.Number },
  /** `drafts.claim` refused: another page sent this revision first, so this one sent nothing. */
  SentByOther: { participant: Schema.String, at: Schema.Number },
  /** The held steer's line is drawn, dated by the page's clock. */
  RaisedGuard: { now: Schema.Number },
  /** ⌘/Ctrl+Enter or the lightning button while a turn runs: interrupt it and send at once. */
  SubmittedNow: {},
  /** Alt+Enter or the queue button while a turn runs: send the draft as the next turn once this one completes. */
  SubmittedQueue: {},
  /** `agent.queue.add` answered: the draft waits in the dock's queue (or went at once when the turn had ended). */
  QueuedMessage: {},
  /** `web.toolCalls`, `web.busyEnter` and `web.fontSize` now, and after every settings change from any client. */
  ReceivedPreferences: { foldsOpen: Schema.Boolean, busyEnter: Schema.Literals(['queue', 'steer']), fontSize: Schema.Number },
  ReceivedSeen: { thread: Schema.String, seq: Schema.Number, at: Schema.NullOr(Schema.Number) },
  /** The gallery: an image opened (a thumbnail, `page.thread.image.open`), the next or previous one, or closed. */
  OpenedImage: { uri: Schema.String },
  SteppedImage: { delta: Schema.Number },
  ClosedImage: {},
  /** A right click on an image (a thumbnail, an image a message names, the gallery's): its menu opens at the pointer. */
  OpenedImageMenu: { uri: Schema.String, x: Schema.Number, y: Schema.Number },
  ClosedImageMenu: {},
  /** An image menu's entry, or `page.thread.image.copy|download|reveal`: the image `uri` copied, saved or shown in Finder. */
  ActedOnImage: { uri: Schema.String, action: ImageAction },
  /** The page came back into view: what arrived while it was hidden is read now. */
  Returned: {},
  Saw: { seq: Schema.Number },
  CreatedThread: { threadId: Schema.String, title: Schema.String, text: Schema.String, correlationId: Schema.String },
  StartedRun: { runId: Schema.String },
  Steered: { runId: Schema.String, delivered: Schema.String, messageId: Schema.String, mode: SteerMode },
  ReceivedMessages: { event: MessagesEvent },
  ReceivedAgentEvent: { event: AgentEvent },
  ReceivedContext: { me: Schema.String, agentId: Schema.String, model: Schema.String, agents: Schema.Record(Schema.String, Schema.String) },
  /** `participants.resolve` answered for the authors the timeline had no profile for. */
  ReceivedNames: { profiles: Schema.Array(Profile) },
  /**
   * The thread's most recent run, read when the view opens (a reload shows the run state it ended in). `active`: it is
   * still queued, running or parked on a person, so the thread is working (Stop, the working line) until it settles.
   */
  ReceivedLastRun: { runId: Schema.String, active: Schema.Boolean, agent: Schema.String, model: Schema.String },
  /** `threads.access` answered for the open thread: the rights it names, null on a server without the members plugin. */
  ReceivedAccess: { thread: Schema.String, rights: ThreadRights },
  /** `agents.ofThread` answered for the open thread: its agent's id and name (`''` when it has none). */
  ReceivedThreadAgent: { thread: Schema.String, id: Schema.String, name: Schema.String },
  /** `runs.watch` saw the followed run reach a terminal state: the turn is over whatever runtime ran it. */
  RunSettled: { runId: Schema.String },
  /** The failed run was retried (`runs.retry`): it works again under the same id. */
  Retried: { runId: Schema.String },
  ToggledTool: { callId: Schema.String },
  /** "Ran 3 commands" pressed: the group holding the call `callId` opens, or closes with every call open in it. */
  ToggledCalls: { callId: Schema.String },
  /** A group's line pressed: the call opens to its whole row, scrolled into view in `root` and washed for a moment. */
  RevealedTool: { callId: Schema.String, root: Schema.String },
  /** `page.timeline.message.reveal` (the Media viewer's Jump to message): the message scrolled into view and washed. */
  RevealedMessage: { messageId: Schema.String, root: Schema.String },
  /** The revealed row was drawn, or it never was (the call left the window). */
  RevealSettled: { found: Schema.Boolean },
  /** Replay mode: open, load, seek, play, follow, close (`replay/thread-replay.ts`). */
  Replay: { event: ThreadReplayEvent },
  Interrupt: {},
  Interrupted: {},
  SteerFailed: { message: Schema.String },
  Failed: { message: Schema.String, tag: Schema.optionalKey(Schema.String) },
  PickFiles: {},
  GotFiles: { files: Schema.Array(PickedFile) },
  AddedFiles: { items: Schema.Array(Pending), tooLarge: Schema.Array(Schema.String), unreadable: Schema.Array(Schema.String) },
  RemovedFile: { index: Schema.Number },
  LoadedThumb: { uri: Schema.String, dataUrl: Schema.String },
  /** A stored image at full size, read for the gallery (`after: ''`) or for the Copy or Download that waited on it. */
  LoadedFull: { uri: Schema.String, dataUrl: Schema.String, after: Schema.Literals(['', 'copy', 'download']) },
  /** An image a message names was hovered or focused: read it for its preview if it is not yet. */
  PreviewedImage: { uri: Schema.String },
  /** The images the messages name, read as the gallery opens on `open`. */
  ReceivedNamedImages: { images: Schema.Array(NamedImage), open: Schema.String },
  /** The paths new messages show in place (`![](path)`) with no copy beside them: read now, since they are drawn now. */
  ReceivedEmbeds: { uris: Schema.Array(Schema.String) },
  /** An image a message names could not be read (outside the workspace, missing, too large). */
  UnreadableImage: { uri: Schema.String, reason: Schema.String },
  /** A plugin's item in the timeline (a revision chip) asked for a panel: the thread panel passes it to the shell. */
  OpenedPanel: { kind: Schema.String, params: Schema.Record(Schema.String, Schema.String) },
  /** An item of the composer's attachment row now holds `count` things a message carries without words. */
  ChangedSendable: { threadId: Schema.String, item: Schema.String, count: Schema.Number },
  /** A composer item of the new thread drafted a thread setting; `null` drops it. A thread that exists ignores it. */
  DraftedSetting: { key: Schema.String, value: Schema.NullOr(Schema.String) },
  /** `/` on an empty draft: the command list, the same one the Commands chip and ⌘K open. */
})
export type ThreadViewMessage = typeof ThreadViewMessage.Type

/** What the thread view tells the thread panel: a new turn started, or a thread was created. */
export type ThreadViewOut =
  | { readonly _tag: 'StartedRun'; readonly runId: string }
  | { readonly _tag: 'ThreadCreated'; readonly threadId: string }
  | { readonly _tag: 'OpenPanel'; readonly kind: string; readonly params: Readonly<Record<string, string>> }

const idleStep: LiveStep = { runId: '', step: 0, text: '', reasoning: '', calls: [] }

const failed = (error: unknown) => {
  const said = explainError(error)
  return Effect.succeed(ThreadViewMessage.Failed({ message: said.text, tag: said.tag }))
}

/** Request options for a kernel call a WebMCP call asked for; none for the user's own. */
const correlated = (correlationId: string) => (correlationId === '' ? undefined : { correlationId })

class LoadContext extends Command.Service<LoadContext>()('LoadContext', { args: {}, success: ThreadViewMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      return () =>
        client.invoke(agentsList, {}).pipe(
          Effect.orElseSucceed(() => []),
          Effect.map(agents => {
            const agent = agents.find(candidate => candidate.isDefault) ?? agents[0]
            return ThreadViewMessage.ReceivedContext({
              me: client.participant.id,
              // A page that may not list the agents (an invited guest) names none, so the server runs the thread's own.
              agentId: agent?.id ?? '',
              model: agent?.model ?? '',
              agents: Object.fromEntries(agents.flatMap(each => (each.name === undefined || each.name === '' ? [] : [[each.id, each.name] as const]))),
            })
          }),
        )
    }),
  )
}

/** The authors the timeline draws but has no profile for: one `participants.resolve` call names them (`Bea`). */
class ResolveNames extends Command.Service<ResolveNames>()('ResolveNames', { args: { ids: Schema.Array(Schema.String) }, success: ThreadViewMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      return ({ ids }) =>
        client.invokeById('participants.resolve', { ids }).pipe(
          Effect.flatMap(answer => Effect.fromOption(decodeProfiles(answer))),
          Effect.map(profiles => ThreadViewMessage.ReceivedNames({ profiles: [...profiles.profiles] })),
          Effect.match({
            // A message never loses its author because a name could not be read: the label keeps the participant id, as a
            // caret does when its profile is missing (an older server, no participants plugin, a caller that may not read
            // profiles). This decorates a message that already arrived; it reports nothing else.
            onFailure: () => ThreadViewMessage.ReceivedNames({ profiles: [] }),
            onSuccess: message => message,
          }),
        )
    }),
  )
}

/**
 * The page before the oldest loaded message. A bounded open carries `earlier` (the snapshot's oldest seq); this reads one
 * page below it, so a thread longer than the first page is walked back one frame at a time instead of arriving whole.
 * `opened` is the open that asked (`ThreadViewModel.opened`): the answer is only this view's while that open is current.
 */
class LoadEarlier extends Command.Service<LoadEarlier>()('LoadEarlier', {
  args: { threadId: Schema.String, cursor: Schema.Number, opened: Schema.Number },
  success: ThreadViewMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      return ({ threadId, cursor, opened }) =>
        client.invoke(messagesList, { thread: threadId, order: 'desc', cursor, limit: timelinePage }).pipe(
          Effect.map(page => ThreadViewMessage.ReceivedEarlier({ threadId, opened, cursor, messages: [...page.messages], next: page.next })),
          Effect.catch(failed),
        )
    }),
  )
}

/**
 * Replay mode's read: the thread's markers (`threads.replay`, as this reader) and the page of messages ending at the
 * marker it opens on. A failure is the mode's own line, never the thread's error notice.
 */
class LoadReplay extends Command.Service<LoadReplay>()('LoadReplay', { args: { threadId: Schema.String, at: Schema.String }, success: ThreadViewMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      return ({ threadId, at }) =>
        Effect.gen(function* () {
          const replay = yield* client.invoke(threadsReplay, { thread: threadId })
          const seq = (replay.markers.find(marker => marker.id === at) ?? replay.markers.at(-1))?.seq ?? replay.through
          const page = yield* client.invoke(messagesList, { thread: threadId, order: 'desc', cursor: seq + 1, limit: replayPageSize })
          return ThreadViewMessage.Replay({ event: ThreadReplayEvent.Loaded({ replay, messages: page.messages.toReversed() }) })
        }).pipe(Effect.catch(error => Effect.succeed(ThreadViewMessage.Replay({ event: ThreadReplayEvent.Failed({ reason: describeError(error) }) }))))
    }),
  )
}

/** The page of messages that ends at a playhead outside the one loaded. */
class LoadReplayPage extends Command.Service<LoadReplayPage>()('LoadReplayPage', {
  args: { threadId: Schema.String, seq: Schema.Number },
  success: ThreadViewMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      return ({ threadId, seq }) =>
        client.invoke(messagesList, { thread: threadId, order: 'desc', cursor: seq + 1, limit: replayPageSize }).pipe(
          Effect.map(page => ThreadViewMessage.Replay({ event: ThreadReplayEvent.Paged({ messages: page.messages.toReversed() }) })),
          Effect.catch(error => Effect.succeed(ThreadViewMessage.Replay({ event: ThreadReplayEvent.Failed({ reason: describeError(error) }) }))),
        )
    }),
  )
}

/** The playhead in the address bar (`?at=`), so a link opens the replay where its sender was; `null` clears it. */
const WriteReplayUrl = Command.make('WriteReplayUrl', { args: { at: Schema.NullOr(Schema.String) } }, ({ at }) =>
  Effect.sync(() => {
    PageUrl.write({ at })
    return ThreadViewMessage.Replay({ event: ThreadReplayEvent.Settled() })
  }),
)

/** A group's line or `page.timeline.tool.reveal`: the opened row scrolled into view and washed (`call-reveal.ts`, lazy). */
const RevealCall = Command.make('RevealCall', { args: { root: Schema.String, callId: Schema.String } }, input =>
  Effect.promise(() => import('../../views/call-reveal.ts')).pipe(
    Effect.flatMap(({ CallReveal }) => CallReveal.reveal(input)),
    Effect.map(found => ThreadViewMessage.RevealSettled({ found })),
  ),
)

/** `page.timeline.message.reveal`: the message's row scrolled into view and washed, once the thread draws it. */
const RevealMessage = Command.make('RevealMessage', { args: { root: Schema.String, messageId: Schema.String } }, input =>
  Effect.promise(() => import('../../views/call-reveal.ts')).pipe(
    Effect.flatMap(({ CallReveal }) => CallReveal.revealMessage(input)),
    Effect.map(found => ThreadViewMessage.RevealSettled({ found })),
  ),
)

/** What a read left out, in the composer's notice: files over the limit, and folders or files the browser could not read. */
const addedFilesNotice = (read: { readonly tooLarge: ReadonlyArray<string>; readonly unreadable: ReadonlyArray<string> }): string | undefined => {
  const parts = [
    ...(read.tooLarge.length === 0 ? [] : [`Too large to attach (over 20 MB): ${read.tooLarge.join(', ')}. Attach a smaller file.`]),
    ...(read.unreadable.length === 0 ? [] : [`Not attached: ${read.unreadable.join(', ')}. A folder cannot be attached: drop the files inside it.`]),
  ]
  return parts.length === 0 ? undefined : parts.join(' ')
}

const ReadFiles = Command.make('ReadFiles', { args: { files: Schema.Array(PickedFile) } }, ({ files }) =>
  attachmentIo.pipe(
    Effect.flatMap(io => io.readFiles(files)),
    Effect.map(read => ThreadViewMessage.AddedFiles(read)),
    Effect.catch(error => Effect.succeed(ThreadViewMessage.Failed({ message: `could not read the file: ${describeError(error)}` }))),
  ),
)

/**
 * One image as a data URL: a sent attachment's thumbnail or an image a message names, read with `artifacts.get` or, for a
 * path, `fs.readImage` in the thread's workspace (nothing outside it). An http(s) image needs no read: the page draws its
 * URL. A refusal says why, for the preview.
 */
class LoadThumb extends Command.Service<LoadThumb>()('LoadThumb', { args: { uri: Schema.String, threadId: Schema.String }, success: ThreadViewMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      return ({ uri, threadId }) =>
        attachmentIo.pipe(
          Effect.flatMap(io => io.loadImage(client, { uri, threadId, size: 'thumbnail' })),
          Effect.map(dataUrl => ThreadViewMessage.LoadedThumb({ uri, dataUrl })),
          Effect.catch(error => Effect.succeed(ThreadViewMessage.UnreadableImage({ uri, reason: describeError(error) }))),
        )
    }),
  )
}

/** A stored image's whole bytes, for the gallery or for the Copy or Download that asked; a failure says so. */
class LoadFull extends Command.Service<LoadFull>()('LoadFull', {
  args: { uri: Schema.String, threadId: Schema.String, after: Schema.Literals(['', 'copy', 'download']) },
  success: ThreadViewMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      return ({ uri, threadId, after }) =>
        attachmentIo.pipe(
          Effect.flatMap(io => io.loadImage(client, { uri, threadId, size: 'full' })),
          Effect.map(dataUrl => ThreadViewMessage.LoadedFull({ uri, dataUrl, after })),
          Effect.catch(error => Effect.succeed(ThreadViewMessage.Failed({ message: `could not read the image: ${describeError(error)}` }))),
        )
    }),
  )
}

/** The images the thread's messages name, in the order they are named, once each; then the gallery opens on `open`. */
const ReadNamedImages = Command.make('ReadNamedImages', { args: { texts: Schema.Array(Schema.String), open: Schema.String } }, ({ texts, open }) =>
  inlineRefs.pipe(
    Effect.map(refs => {
      const images = new Map(texts.flatMap(text => refs.InlineRefs.imagesOf(text)).map(image => [image.uri, image.name]))
      return ThreadViewMessage.ReceivedNamedImages({ images: [...images].map(([uri, name]) => ({ uri, name })), open })
    }),
    Effect.orElseSucceed(() => ThreadViewMessage.ReceivedNamedImages({ images: [], open })),
  ),
)

/**
 * The local paths `texts` show in place (`![](path)`) that their message holds no copy of and no reason for (`skip`):
 * a person's message, or an answer posted where the copy is off. The page reads those through `fs.readImage`.
 */
const ReadEmbeds = Command.make(
  'ReadEmbeds',
  { args: { entries: Schema.Array(Schema.Struct({ text: Schema.String, skip: Schema.Array(Schema.String) })) } },
  ({ entries }) =>
    inlineRefs.pipe(
      Effect.map(refs =>
        ThreadViewMessage.ReceivedEmbeds({
          uris: entries.flatMap(entry =>
            refs.InlineRefs.embedsOf(entry.text)
              .filter(embed => embed.kind === 'image' && !httpImage.test(embed.uri) && !embed.uri.startsWith('artifact:') && !entry.skip.includes(embed.uri))
              .map(embed => embed.uri),
          ),
        }),
      ),
      Effect.orElseSucceed(() => ThreadViewMessage.ReceivedEmbeds({ uris: [] })),
    ),
)

/** Copy image: the picture itself onto the clipboard; a refusal (no permission, an unreadable image) says so. */
const CopyImage = Command.make('CopyImage', { args: { src: Schema.String } }, ({ src }) =>
  imageActions.pipe(
    Effect.flatMap(actions => actions.ImageActions.copy(src)),
    Effect.as(ThreadViewMessage.ClosedImageMenu()),
    Effect.catch(error => Effect.succeed(ThreadViewMessage.Failed({ message: describeError(error) }))),
  ),
)

const DownloadImage = Command.make('DownloadImage', { args: { src: Schema.String, name: Schema.String } }, ({ src, name }) =>
  imageActions.pipe(
    Effect.flatMap(actions => actions.ImageActions.download({ src, name })),
    Effect.as(ThreadViewMessage.ClosedImageMenu()),
    Effect.catch(error => Effect.succeed(ThreadViewMessage.Failed({ message: describeError(error) }))),
  ),
)

/** Show in Finder: `artifacts.reveal` on the server, whose refusal (a remote caller, a store with no files) is the notice. */
class RevealImage extends Command.Service<RevealImage>()('RevealImage', { args: { uri: Schema.String }, success: ThreadViewMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      return ({ uri }) =>
        imageActions.pipe(
          Effect.flatMap(actions => actions.ImageActions.reveal(client, uri)),
          Effect.as(ThreadViewMessage.ClosedImageMenu()),
          Effect.catch(error => Effect.succeed(ThreadViewMessage.Failed({ message: describeError(error) }))),
        )
    }),
  )
}

/**
 * The first message of a new thread names it; the thread is created before the message is sent. The settings its
 * composer drafted (the tools it starts with) are written on it first, so the first turn already runs with them; one
 * that cannot be written stops the send instead of running the turn without it.
 */
class CreateThread extends Command.Service<CreateThread>()('CreateThread', {
  args: {
    text: Schema.String,
    title: Schema.String,
    project: Schema.String,
    start: Start,
    settings: Schema.Record(Schema.String, Schema.String),
    correlationId: Schema.String,
  },
  success: ThreadViewMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      // The start chunk loads only when a new thread drafted a setting: most first messages carry none.
      const settle = (threadId: string, settings: Readonly<Record<string, string>>, correlationId: string) =>
        Object.keys(settings).length === 0
          ? Effect.void
          : Effect.flatMap(startChunk, chunk => chunk.ThreadStart.settle(client, { threadId, settings, correlationId }))
      return ({ text, title, project, start, settings, correlationId }) => {
        const named = ThreadTitles.fromMessage(title)
        const isolated = start.mode === 'workspace' && start.vcs !== null
        // No folder is a plain chat: its tools ask for one instead of using the server's own folder.
        if (start.host === '' && !isolated)
          return client.invoke(threadsCreate, project === '' ? { title: named, folder: 'none' } : { title: named, project }, correlated(correlationId)).pipe(
            Effect.tap(thread => settle(thread.id, settings, correlationId)),
            Effect.map(thread => ThreadViewMessage.CreatedThread({ threadId: thread.id, title: thread.title, text, correlationId })),
            Effect.catch(failed),
          )
        // Its own workspace, or another machine: the owner plugins' operations, in a chunk of their own.
        return startChunk.pipe(
          Effect.flatMap(chunk =>
            chunk.ThreadStart.startThread(client, {
              title: named,
              text,
              project,
              host: start.host,
              workspace: isolated ? { base: start.base } : null,
              correlationId,
            }),
          ),
          Effect.tap(started => (started._tag === 'here' ? settle(started.threadId, settings, correlationId) : Effect.void)),
          Effect.map(started =>
            started._tag === 'here'
              ? ThreadViewMessage.CreatedThread({ threadId: started.threadId, title: started.title, text, correlationId })
              : ThreadViewMessage.StartedElsewhere({ host: start.host, threadId: started.threadId, link: started.link }),
          ),
          Effect.catch(failed),
        )
      }
    }),
  )
}

/** A plain chat gets the folder it needs without starting over (`threads.setProject`). */
class SetThreadFolder extends Command.Service<SetThreadFolder>()('SetThreadFolder', {
  args: { threadId: Schema.String, project: Schema.String },
  success: ThreadViewMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      return ({ threadId, project }) =>
        startChunk.pipe(
          Effect.flatMap(chunk => chunk.ThreadStart.setFolder(client, { threadId, project })),
          Effect.as(ThreadViewMessage.FolderSet({ project, error: '' })),
          Effect.catch(error => Effect.succeed(ThreadViewMessage.FolderSet({ project, error: describeError(error) }))),
        )
    }),
  )
}

/** The focused thread's folder picker opens where its chip sits (the focused tab keeps the plain ids). */
const OpenFolderPicker = Command.make('OpenFolderPicker', { args: {} }, () =>
  Effect.sync(() => {
    folderPicker.open('thread-folder')
    return ThreadViewMessage.KeptStart()
  }),
)

const decodePairedMachine = Schema.decodeUnknownEffect(Schema.Struct({ name: Schema.String }))
const decodeFolderListing = Schema.decodeUnknownEffect(Schema.Struct({ directory: Schema.String, home: Schema.String }))

/** Add a machine…'s Connect, run by the page so the person keeps typing while it pairs (`servers.add`). */
class PairMachine extends Command.Service<PairMachine>()('PairMachine', {
  args: { name: Schema.String, url: Schema.String, code: Schema.String },
  success: ThreadViewMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      return ({ name, url, code }) =>
        client.invokeById('servers.add', code === '' ? { name, url } : { name, url, code }).pipe(
          Effect.flatMap(decodePairedMachine),
          Effect.map(paired => ThreadViewMessage.ConnectedMachine({ name: paired.name, error: '' })),
          Effect.catch(error => Effect.succeed(ThreadViewMessage.ConnectedMachine({ name, error: describeError(error) }))),
        )
    }),
  )
}

/** Whether `host` can open `project`: its folder listing answers that very folder (`projects.browse`, read-only). */
class CheckFolder extends Command.Service<CheckFolder>()('CheckFolder', {
  args: { host: Schema.String, project: Schema.String },
  success: ThreadViewMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      return ({ host, project }) =>
        HostCall.call(client, { host, operation: 'projects.browse', input: { path: `${project.replace(/\/+$/u, '')}/` } }).pipe(
          Effect.flatMap(decodeFolderListing),
          Effect.map(listed => {
            const wanted = project.replace(/\/+$/u, '')
            const reachable = listed.directory === wanted || listed.directory === wanted.replace(/^~(?=\/|$)/u, listed.home)
            return ThreadViewMessage.CheckedFolder({ host, project, reachable })
          }),
          Effect.orElseSucceed(() => ThreadViewMessage.CheckedFolder({ host, project, reachable: false })),
        )
    }),
  )
}

/** The folder and machine this device picked, kept for its next new thread. */
const KeepStart = Command.make('KeepStart', { args: { project: Schema.String, host: Schema.String } }, start =>
  Effect.sync(() => {
    writeStart(start)
    return ThreadViewMessage.KeptStart()
  }),
)

/**
 * Claims the shared draft's revision before a send leaves (`drafts.claim`, its contract loaded with the first shared send):
 * `SentByOther` when another page sent it first, nothing to report otherwise. A server that cannot answer (no drafts
 * plugin, an older one) sends anyway: a missed claim costs a duplicate at worst, never a lost message.
 */
const claimFirst = (client: typeof KernelClient.Service, claim: typeof DraftClaim.Type | undefined) =>
  claim === undefined
    ? Effect.succeed(Option.none<ThreadViewMessage>())
    : Effect.promise(() => import('@maocode/drafts/contracts')).pipe(
        Effect.flatMap(({ draftsClaim }) => client.invoke(draftsClaim, claim)),
        Effect.map(answer => (answer.claimed ? Option.none() : Option.some(ThreadViewMessage.SentByOther({ participant: answer.by, at: answer.at })))),
        Effect.orElseSucceed(() => Option.none<ThreadViewMessage>()),
      )

/** A held steer's line is dated now, so it reads "Lee sent just now". */
const RaiseGuard = Command.make('RaiseGuard', { args: {} }, () => Effect.map(Clock.currentTimeMillis, now => ThreadViewMessage.RaisedGuard({ now })))

class SendMessage extends Command.Service<SendMessage>()('SendMessage', {
  args: {
    threadId: Schema.String,
    text: Schema.String,
    agentId: Schema.String,
    model: Schema.String,
    effort: Schema.String,
    files: Schema.Array(Pending),
    correlationId: Schema.String,
    claim: Schema.optionalKey(DraftClaim),
  },
  success: ThreadViewMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      return ({ threadId, text, agentId, model, effort, files, correlationId, claim }) =>
        Effect.gen(function* () {
          const lost = yield* claimFirst(client, claim)
          if (Option.isSome(lost)) return lost.value
          const attached =
            files.length === 0 ? [] : yield* attachmentIo.pipe(Effect.flatMap(io => io.uploadAttachments(client, { threadId, files, correlationId })))
          const parts: typeof messagesSend.input.Type.parts = [...(text === '' ? [] : [{ _tag: 'Text' as const, text }]), ...attached]
          yield* client.invoke(messagesSend, { thread: threadId, parts }, correlated(correlationId))
          const input: Types.Mutable<typeof agentRun.input.Type> = { threadId }
          if (agentId !== '') input.agent = agentId
          if (model !== '') input.model = model
          const reasoningEffort = decodeEffort(effort)
          if (Option.isSome(reasoningEffort)) input.reasoningEffort = reasoningEffort.value
          const run = yield* client.invoke(agentRun, input, correlated(correlationId))
          return ThreadViewMessage.StartedRun({ runId: run.runId })
        }).pipe(Effect.catch(failed))
    }),
  )
}

/** A message sent while a turn runs joins that turn at its next model call; it never starts a second run. */
class SteerTurn extends Command.Service<SteerTurn>()('SteerTurn', {
  args: { runId: Schema.String, text: Schema.String, mode: SteerMode, correlationId: Schema.String, claim: Schema.optionalKey(DraftClaim) },
  success: ThreadViewMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      return ({ runId, text, mode, correlationId, claim }) =>
        claimFirst(client, claim).pipe(
          Effect.flatMap(lost =>
            Option.isSome(lost)
              ? Effect.succeed(lost.value)
              : client.invoke(agentSteer, { runId, text, mode }, correlated(correlationId)).pipe(
                  Effect.map(result =>
                    ThreadViewMessage.Steered({
                      runId: result.runId,
                      delivered: result.delivered,
                      messageId: result.messageId ?? '',
                      mode: result.mode ?? mode,
                    }),
                  ),
                ),
          ),
          Effect.catch(error => Effect.succeed(ThreadViewMessage.SteerFailed({ message: describeError(error) }))),
        )
    }),
  )
}

/** A message for after the running turn (`agent.queue.add`): it waits in the dock's queue part, unposted. */
class QueueTurn extends Command.Service<QueueTurn>()('QueueTurn', {
  args: { threadId: Schema.String, text: Schema.String, claim: Schema.optionalKey(DraftClaim) },
  success: ThreadViewMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      return ({ threadId, text, claim }) =>
        Effect.gen(function* () {
          const lost = yield* claimFirst(client, claim)
          if (Option.isSome(lost)) return lost.value
          // The queue's contract loads with the first queued message, not with the page.
          const { agentQueueAdd } = yield* Effect.promise(() => import('@maocode/agent-loop/queue'))
          yield* client.invoke(agentQueueAdd, { threadId, text })
          return ThreadViewMessage.QueuedMessage()
        }).pipe(Effect.catch(error => Effect.succeed(ThreadViewMessage.SteerFailed({ message: `Could not queue it: ${describeError(error)}` }))))
    }),
  )
}

/** Tells the server the reader saw the thread up to `seq`, only while the page is in view: a hidden tab reads nothing. */
class SeeThread extends Command.Service<SeeThread>()('SeeThread', {
  args: { threadId: Schema.String, seq: Schema.Number },
  success: ThreadViewMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      return ({ threadId, seq }) =>
        document.visibilityState !== 'visible'
          ? Effect.succeed(ThreadViewMessage.Saw({ seq: 0 }))
          : seenContracts.pipe(
              Effect.flatMap(contracts => client.invoke(contracts.threadsSee, { thread: threadId, seq })),
              Effect.map(seen => ThreadViewMessage.Saw({ seq: seen.seq })),
              Effect.catch(() => Effect.succeed(ThreadViewMessage.Saw({ seq: 0 }))),
            )
    }),
  )
}

class InterruptTurn extends Command.Service<InterruptTurn>()('InterruptTurn', { args: { runId: Schema.String }, success: ThreadViewMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      return ({ runId }) =>
        client.invoke(agentInterrupt, { runId }).pipe(
          Effect.map(() => ThreadViewMessage.Interrupted()),
          Effect.catch(failed),
        )
    }),
  )
}

/** What the thread view's Commands need: the page's connection. */
const layer = Layer.mergeAll(
  LoadContext.layer,
  ResolveNames.layer,
  LoadEarlier.layer,
  LoadReplay.layer,
  LoadReplayPage.layer,
  LoadThumb.layer,
  LoadFull.layer,
  CreateThread.layer,
  SetThreadFolder.layer,
  SendMessage.layer,
  PairMachine.layer,
  CheckFolder.layer,
  SteerTurn.layer,
  QueueTurn.layer,
  SeeThread.layer,
  InterruptTurn.layer,
  RevealImage.layer,
)

type ThreadViewServices =
  | LoadContext
  | LoadReplay
  | LoadReplayPage
  | ResolveNames
  | LoadEarlier
  | LoadThumb
  | LoadFull
  | CreateThread
  | SetThreadFolder
  | SendMessage
  | PairMachine
  | CheckFolder
  | SteerTurn
  | QueueTurn
  | SeeThread
  | InterruptTurn
  | RevealImage

export interface ThreadViewStep {
  readonly model: ThreadViewModel
  readonly commands: ReadonlyArray<Command.Command<ThreadViewMessage, ThreadViewServices>>
  readonly out?: ThreadViewOut
}

/** Author ids the timeline would draw that this page has neither resolved nor asked for, in one batch (≤200). */
const missingNames = (model: ThreadViewModel, messages: ReadonlyArray<ThreadMessage>) =>
  [
    ...new Set(messages.flatMap(message => (message.author.id in model.names || model.askedNames.includes(message.author.id) ? [] : [message.author.id]))),
  ].slice(0, 200)

/**
 * Thumbnails to fetch: image attachments of `messages` not loaded or requested yet, and the videos an answer shows from
 * its copies (their address, which the page streams from).
 */
const missingThumbs = (thumbs: ThreadViewModel['thumbs'], messages: ReadonlyArray<ThreadMessage>) => [
  ...new Set(
    messages.flatMap(message =>
      message.parts.flatMap(part => {
        if (part._tag === 'ToolResult') return TimelineRead.toolImages(part.output).flatMap(image => (image.uri in thumbs ? [] : [image.uri]))
        return part._tag === 'AttachmentRef' &&
          (Attachments.isImage(part.mediaType) || (part.named !== undefined && part.mediaType.startsWith('video/'))) &&
          !(part.uri in thumbs)
          ? [part.uri]
          : []
      }),
    ),
  ),
]

/** The paths a message names that it carries a copy of or a reason for: the page never reads those itself. */
const coveredPaths = (message: ThreadMessage): ReadonlyArray<string> => [
  ...message.parts.flatMap(part => (part._tag === 'AttachmentRef' && part.named !== undefined ? [part.named] : [])),
  ...TimelineRead.unshown(message).map(item => item.path),
]

const withThumbs = (model: ThreadViewModel, messages: ReadonlyArray<ThreadMessage>): ThreadViewStep => {
  const uris = missingThumbs(model.thumbs, messages)
  // Only a text that shows something in place (`![`) is parsed, so a long thread costs nothing more to open.
  const embeds = messages.flatMap(message => {
    const text = message.parts.flatMap(part => (part._tag === 'Text' ? [part.text] : [])).join('\n')
    return text.includes('![') ? [{ text, skip: coveredPaths(message) }] : []
  })
  return {
    model: { ...model, thumbs: { ...model.thumbs, ...Object.fromEntries(uris.map(uri => [uri, ''])) } },
    commands: [...uris.map(uri => LoadThumb.make({ uri, threadId: model.threadId })), ...(embeds.length === 0 ? [] : [ReadEmbeds.make({ entries: embeds })])],
  }
}

/**
 * Merges a batch by id and sorts once: a snapshot of a long thread arrives as one batch, and upserting it one message
 * at a time copied and re-sorted the whole list per message (10 000 messages froze the page for 3 s).
 */
const upsertAll = (messages: ReadonlyArray<ThreadMessage>, arrived: ReadonlyArray<ThreadMessage>): ReadonlyArray<ThreadMessage> => {
  const byId = new Map(messages.map(message => [message.id, message]))
  for (const next of arrived) byId.set(next.id, next)
  return [...byId.values()].sort((left, right) => left.seq - right.seq)
}

const steerOrder = { queued: 0, delivered: 1, applied: 2 } as const

/** Events can arrive before the steer's own answer: a state never moves back. */
const advanceSteer = (steers: ThreadViewModel['steers'], messageId: string, next: SteerStatus): ThreadViewModel['steers'] => {
  const current = steers[messageId]
  if (messageId === '' || (current !== undefined && steerOrder[current.state] >= steerOrder[next.state])) return steers
  return { ...steers, [messageId]: next }
}

const stepOf = (live: LiveStep, event: { readonly runId: string; readonly step: number }): LiveStep =>
  live.runId === event.runId && live.step === event.step ? live : { runId: event.runId, step: event.step, text: '', reasoning: '', calls: [] }

const onAgentEvent = (model: ThreadViewModel, event: AgentEvent): ThreadViewModel => {
  switch (event._tag) {
    case 'StepStarted':
      return { ...model, live: stepOf(idleStep, event) }
    case 'TextDelta': {
      const live = stepOf(model.live, event)
      return { ...model, live: { ...live, text: `${live.text}${event.delta}` } }
    }
    case 'ToolCalled': {
      const live = stepOf(model.live, event)
      return {
        ...model,
        live: { ...live, calls: [...live.calls, { callId: event.callId, operationId: event.operationId, input: event.input }] },
        toolStatus: { ...model.toolStatus, [event.callId]: 'running' },
      }
    }
    case 'ToolFinished':
      return {
        ...model,
        toolStatus: { ...model.toolStatus, [event.callId]: event.isError ? 'failed' : 'done' },
        approvalCallId: model.approvalCallId === event.callId ? '' : model.approvalCallId,
      }
    case 'ApprovalNeeded':
      return { ...model, toolStatus: { ...model.toolStatus, [event.callId]: 'approval' }, approvalCallId: event.callId }
    case 'TurnFinished':
      return { ...model, busy: false, approvalCallId: '' }
    case 'Interrupted':
      // A stopped turn's calls never finish: a call that waited on a person or ran reads as not run, not as still waiting.
      return {
        ...model,
        busy: false,
        approvalCallId: '',
        toolStatus: Object.fromEntries(Object.entries(model.toolStatus).filter(([, status]) => status === 'done' || status === 'failed')),
      }
    case 'SteerDelivery':
      return { ...model, steers: advanceSteer(model.steers, event.messageId, { state: event.state, mode: event.mode }) }
    case 'ReasoningDelta': {
      const live = stepOf(model.live, event)
      return { ...model, live: { ...live, reasoning: `${live.reasoning}${event.delta}` } }
    }
    case 'Compacted':
    case 'StepFinished':
      return model
  }
}

/** A replay draws the thread as it was at the playhead: no live step, no running call, nothing posted after it. */
const itemsOf = (model: ThreadViewModel) => (model.scrub !== null && model.scrub.status === 'ready' ? replayItemsOf(model, model.scrub) : liveItemsOf(model))

const replayItemsOf = (model: ThreadViewModel, scrub: ThreadReplayState) =>
  liveItemsOf({ ...model, messages: ThreadReplays.transcript(scrub), live: idleStep, toolStatus: {}, busy: false, steers: {} })

const liveItemsOf = (model: ThreadViewModel) =>
  timelineItems({
    messages: model.messages,
    live: model.live,
    toolStatus: model.toolStatus,
    me: model.me,
    defaultAuthor: `agent:${model.agent.id === '' ? model.threadAgent || 'default' : model.agent.id}`,
    busy: model.busy,
    waiting: model.waitingOut,
    steers: model.steers,
    names: new Map(Object.entries(model.names)),
    expanded: model.expanded,
    pinned: tool => pageRegistry.slotItems(`timeline.card:${tool}`).length > 0,
    partViews: kind => pageRegistry.slotItems(`timeline.part:${kind}`).length > 0,
    foldsOpen: model.foldsOpen,
    seenThrough: model.seen.thread === model.threadId ? model.seen.seq : 0,
  })

const only = (model: ThreadViewModel): ThreadViewStep => ({ model, commands: [] })

/** This thread's attachment row holds something a message carries without words: an empty draft sends it alone. */
const sendsAlone = (model: ThreadViewModel) => model.sendable.some(entry => entry.threadId === model.threadId && entry.count > 0)

/** The shared draft's revision a send of `text` claims; none while the composer is this page's own. */
const claimOf = (model: ThreadViewModel, text: string) =>
  model.shared.draftId === '' ? {} : { claim: { draftId: model.shared.draftId, seq: model.shared.seq, text } }

/** A sent, queued or steered draft: the page's own input, so what others did before it counts as answered. */
const sentFrom = (model: ThreadViewModel): ThreadViewModel => ({ ...model, draft: '', error: '', others: null, guard: null, sentBy: null })

/**
 * A steer of a shared draft right after another person sent or edited (D18: what changed since this page last sent, not
 * a timer) waits for the person's answer on an inline line: Steer anyway or Queue.
 */
const guarded = (model: ThreadViewModel, mode: typeof SteerMode.Type): ThreadViewStep | undefined =>
  model.shared.draftId === '' || model.others === null
    ? undefined
    : { model: { ...model, guard: { ...model.others, now: 0, mode } }, commands: [RaiseGuard.make()] }

const steerNow = (model: ThreadViewModel, correlationId: string): ThreadViewStep => {
  const text = model.draft.trim()
  if (text === '' || !model.busy || model.runId === '') return only(model)
  return (
    guarded(model, 'now') ?? {
      model: sentFrom(model),
      commands: [SteerTurn.make({ runId: model.runId, text, mode: 'now', correlationId, ...claimOf(model, text) })],
    }
  )
}

const submitted = (model: ThreadViewModel, correlationId: string): ThreadViewStep => {
  const text = model.draft.trim()
  if ((text === '' && (model.busy || (model.pending.length === 0 && !sendsAlone(model)))) || (model.busy && model.runId === '')) return only(model)
  if (model.busy)
    return (
      guarded(model, 'next-step') ?? {
        model: sentFrom(model),
        commands: [SteerTurn.make({ runId: model.runId, text, mode: 'next-step', correlationId, ...claimOf(model, text) })],
      }
    )
  // A new thread keeps its files pending until it exists; `CreatedThread` sends them.
  if (model.threadId === '')
    return {
      model: { ...model, draft: '', busy: true, error: '', elsewhere: null },
      commands: [
        CreateThread.make({
          text,
          title: text === '' ? (model.pending[0]?.name ?? 'Files') : text,
          project: model.project,
          start: model.start,
          settings: model.drafted,
          correlationId,
        }),
      ],
    }
  return {
    // The previous run is over: a run id set again means this send's run, or another page's that won the revision.
    model: { ...sentFrom(model), busy: true, runId: '', pending: [] },
    commands: [
      SendMessage.make({
        threadId: model.threadId,
        text,
        agentId: model.agent.id,
        model: model.agent.model,
        effort: model.effort,
        files: model.pending,
        correlationId,
        ...claimOf(model, text),
      }),
    ],
  }
}

/** Asks for the name of a participant the page has none for, once (a guard line or a "sent by" line names them). */
const nameOf = (model: ThreadViewModel, participant: string): ThreadViewStep =>
  participant === '' || model.replay || participant in model.names || model.askedNames.includes(participant)
    ? only(model)
    : { model: { ...model, askedNames: [...model.askedNames, participant] }, commands: [ResolveNames.make({ ids: [participant] })] }

/** Another person's message arrived live: a steer after it asks first. Snapshots are history, not news. */
const othersFrom = (model: ThreadViewModel, event: MessagesEvent): ThreadViewModel => {
  if (event._tag !== 'Delta' || model.me === '') return model
  const author = event.message.author
  return author.kind !== 'human' || author.id === model.me ? model : { ...model, others: { participant: author.id, kind: 'sent', at: event.message.at } }
}

const receivedMessages = (model: ThreadViewModel, event: MessagesEvent): ThreadViewStep => {
  const arrived = event._tag === 'Snapshot' ? event.messages : [event.message]
  // A bounded snapshot after a reopen can start past the cached rows: keep them only when they reach its page.
  const pageStart = event._tag === 'Snapshot' ? event.earlier : undefined
  const reaches = pageStart === undefined || pageStart === null || model.messages.some(item => item.seq >= pageStart - 1)
  const kept = reaches ? model.messages : model.messages.filter(item => item.seq >= pageStart)
  // A resumed watch snapshots only the messages after its cursor, so merge by id instead of replacing. The notice stays:
  // a new thread's first snapshot can land after its send failed, and holds the very message that got no answer.
  const loaded = withThumbs(
    { ...model, messages: upsertAll(kept, arrived), earlier: event._tag === 'Snapshot' ? (event.earlier ?? null) : model.earlier },
    arrived,
  )
  // A playback has no participants service to ask, and its archive holds no answer: it keeps the participant ids
  // the recording named. Asking would generate a message the recording never witnessed, so the run would stop as a
  // divergence (`replay/player.ts`) over a label that is only decorative.
  const nameless = loaded.model.replay ? [] : missingNames(loaded.model, arrived)
  // Following: a reply drawn as it arrives moves the place at once, so no line shows while the report is on its way.
  const place = loaded.model.seen
  const follows = place.thread === loaded.model.threadId && place.line === 'follow'
  const newest = loaded.model.messages.at(-1)?.seq ?? 0
  const seen = reportSeen({
    ...loaded.model,
    askedNames: [...loaded.model.askedNames, ...nameless],
    seen: follows ? { ...place, seq: Math.max(place.seq, newest) } : place,
  })
  return {
    model: seen.model,
    commands: [...loaded.commands, ...(nameless.length === 0 ? [] : [ResolveNames.make({ ids: nameless })]), ...seen.commands],
  }
}

/**
 * Reports the newest message shown once this thread's place was read (reporting before would erase the "Since you left"
 * line the open is about to draw). A replay reads a recording, not the thread: it reports nothing.
 */
const reportSeen = (model: ThreadViewModel): ThreadViewStep => {
  const newest = model.messages.reduce((top, item) => Math.max(top, item.seq), 0)
  if (model.replay || model.threadId === '' || model.seen.thread !== model.threadId || newest <= model.reported) return only(model)
  return { model, commands: [SeeThread.make({ threadId: model.threadId, seq: newest })] }
}

/** Messages an open reads back to reach its "Since you left" line; a place older than that opens on the oldest read. */
const lineReach = 1_000

/**
 * Zulip lands on the first unread message however far back it is: while the reader's place is older than the loaded
 * tail, the page before it is read, and once the line is loaded every row read is drawn (at most `lineReach`).
 */
const reachLine = (step: ThreadViewStep): ThreadViewStep => seekMessage(reachUnread(step))

/**
 * Telegram's and Slack's jump to an old message: while the message a jump waits for is older than the loaded pages, the
 * page before is read (one read at a time, shared with the unread line's); once it is loaded, the window grows to draw
 * its row and the row is revealed. A thread whose first message is loaded without it reveals what it can.
 */
const seekMessage = (step: ThreadViewStep): ThreadViewStep => {
  const model = step.model
  const seek = model.seek
  if (seek === null || model.messages.length === 0) return step
  const loaded = model.messages.some(item => item.id === seek.messageId)
  if (!loaded && model.earlier !== null)
    return step.commands.some(command => command.name === 'LoadEarlier')
      ? step
      : { ...step, commands: [...step.commands, LoadEarlier.make({ threadId: model.threadId, cursor: model.earlier, opened: model.opened })] }
  const rows = rowsOf(model)
  const at = rows.findIndex(item => (item._tag === 'User' || item._tag === 'Prose') && item.messageId === seek.messageId)
  const below = at === -1 ? 0 : rows.slice(at).filter(item => item._tag !== 'Divider' && item._tag !== 'Since').length
  return {
    ...step,
    model: { ...model, seek: null, shown: Math.max(model.shown, below) },
    commands: [...step.commands, RevealMessage.make({ root: seek.root, messageId: seek.messageId })],
  }
}

const reachUnread = (step: ThreadViewStep): ThreadViewStep => {
  const model = step.model
  const seen = model.seen
  const oldest = model.messages[0]?.seq
  if (model.replay || oldest === undefined || seen.thread !== model.threadId || seen.seq === 0 || seen.line === 'follow') return step
  if (oldest > seen.seq && model.earlier !== null)
    return model.messages.length >= lineReach
      ? step
      : { ...step, commands: [...step.commands, LoadEarlier.make({ threadId: model.threadId, cursor: model.earlier, opened: model.opened })] }
  const rows = rowsOf(model).length
  return rows > model.shown ? { ...step, model: { ...model, shown: rows } } : step
}

/**
 * A page that could not report (hidden, or the call failed) holds the place where it last reported: the replies it
 * missed get the line.
 */
const sawUpTo = (model: ThreadViewModel, seq: number): ThreadViewModel['seen'] => {
  const seen = model.seen
  if (seen.thread !== model.threadId || seen.line === 'hold') return seen
  if (seq === 0) return { ...seen, seq: Math.min(seen.seq, model.reported), line: 'hold' }
  const opensOnLine = seen.line === 'pending' && model.messages.some(item => item.seq > seen.seq && item.author.id !== model.me)
  return opensOnLine ? { ...seen, line: 'hold' } : { ...seen, seq: Math.max(seen.seq, seq), line: 'follow' }
}

/** Replay mode's step, its effects turned into this view's Commands; an edit or a tool call opens its row as a reveal does. */
const replayed = (model: ThreadViewModel, event: ThreadReplayEvent): ThreadViewStep => {
  if (model.threadId === '' || model.replay) return only(model)
  const stepped = ThreadReplays.step(model.scrub, event)
  const effected = stepped.effects.reduce<ThreadViewStep>(
    (done, effect) => {
      switch (effect._tag) {
        case 'Load':
          return { ...done, commands: [...done.commands, LoadReplay.make({ threadId: model.threadId, at: effect.at })] }
        case 'Page':
          return { ...done, commands: [...done.commands, LoadReplayPage.make({ threadId: model.threadId, seq: effect.seq })] }
        case 'Url':
          return { ...done, commands: [...done.commands, WriteReplayUrl.make({ at: effect.at })] }
        case 'Reveal': {
          const revealed = update(done.model, ThreadViewMessage.RevealedTool({ callId: effect.callId, root: 'thread-scroll' }))
          return { ...done, model: revealed.model, commands: [...done.commands, ...revealed.commands] }
        }
      }
    },
    { model: { ...model, scrub: stepped.state }, commands: [] },
  )
  return event._tag === 'Loaded' ? askReplayNames(effected, event.replay.markers) : effected
}

/** The people a replay's markers name that the page has not resolved yet: Who reads names, never participant ids. */
const askReplayNames = (step: ThreadViewStep, markers: ReadonlyArray<{ readonly actor: string }>): ThreadViewStep => {
  const ids = [
    ...new Set(
      markers.flatMap(marker =>
        marker.actor.startsWith('agent:') || marker.actor.startsWith('run:') || marker.actor in step.model.names || step.model.askedNames.includes(marker.actor)
          ? []
          : [marker.actor],
      ),
    ),
  ].slice(0, 200)
  return ids.length === 0
    ? step
    : { ...step, model: { ...step.model, askedNames: [...step.model.askedNames, ...ids] }, commands: [...step.commands, ResolveNames.make({ ids })] }
}

const update = (model: ThreadViewModel, message: ThreadViewMessage): ThreadViewStep => {
  switch (message._tag) {
    // The `@` stays the character the person typed, at the caret they typed it in: the completion reads this draft from
    // the field itself (`mention-composer.ts`), so a keystroke costs the page nothing but the draft it records.
    case 'UpdatedDraft':
      return only({
        ...model,
        draft: message.value,
        // Another page's send clears the shared field too: only a new draft ends the "sent by" line.
        sentBy: message.value === '' ? model.sentBy : null,
        guard: message.value.trim() === '' ? null : model.guard,
      })
    case 'SharedRevision':
      return only({ ...model, shared: { draftId: message.draftId, seq: message.seq } })
    case 'EditedByOther': {
      const others = { participant: message.participant, kind: 'edited' as const, at: message.at }
      // An edit named after the fact (its caret arrived behind it) names a line already held for it.
      const guard =
        model.guard !== null && model.guard.participant === '' && model.guard.at === message.at
          ? { ...model.guard, participant: message.participant }
          : model.guard
      return nameOf({ ...model, others, guard }, message.participant)
    }
    case 'SentByOther':
      // A run id set since the press is the winner's run, already followed: the page stays busy with it.
      return nameOf({ ...model, sentBy: { participant: message.participant, at: message.at }, busy: model.busy && model.runId !== '' }, message.participant)
    case 'RaisedGuard':
      return only(model.guard === null ? model : { ...model, guard: { ...model.guard, now: message.now } })
    case 'Recalled': {
      const next = PromptRecall.step({ draft: model.draft, recall: model.recall, step: message.step, prompts: PromptRecall.prompts(model.messages) })
      return only(next === null ? model : { ...model, ...next })
    }
    // Only a thread that does not exist yet picks where it runs: a thread never moves.
    case 'ChoseFolder':
      return model.threadId === ''
        ? {
            model: { ...model, project: message.project, folderMissing: '', start: { ...model.start, vcs: null } },
            commands: [KeepStart.make({ project: message.project, host: model.start.host })],
          }
        : only(model)
    case 'KeptStart':
      return only(model)
    case 'AskedFolder':
      return model.threadId === '' ? only(model) : { model, commands: [OpenFolderPicker.make()] }
    // Only a thread with no folder takes one; `threads.setProject` refuses a thread that already works in a folder.
    case 'SetFolder':
      return model.threadId === '' || message.project === ''
        ? only(model)
        : { model: { ...model, error: '' }, commands: [SetThreadFolder.make({ threadId: model.threadId, project: message.project })] }
    case 'FolderSet':
      return only(message.error === '' ? { ...model, folderSet: model.folderSet + 1 } : { ...model, error: `The folder was not set: ${message.error}` })
    case 'ChoseWhere':
      return only(model.threadId === '' ? { ...model, start: { ...model.start, mode: message.mode, base: message.base } } : model)
    // A folder is a path on one machine: another host starts again from its own folder.
    case 'ChoseHost':
      return model.threadId === '' && message.host !== model.start.host
        ? {
            model: { ...model, project: '', start: { mode: 'folder', base: '', host: message.host, vcs: null } },
            commands: [KeepStart.make({ project: '', host: message.host })],
          }
        : only(model)
    // Only a thread that does not exist yet picks where it runs, so only the new-thread page adds a folder or a machine.
    case 'OpenedAdd':
      return only(model.threadId === '' ? { ...model, adding: { flow: message.flow, source: message.source, parent: message.parent } } : model)
    case 'ConnectMachine':
      return {
        model: { ...model, adding: null, machineDraft: message.draft, connecting: { name: message.name, failed: false, error: '' } },
        commands: [PairMachine.make({ name: message.name, url: message.url, code: message.code })],
      }
    // A paired computer is picked; the folder the page had chosen stays when that computer can open it (Sol, r37 #7).
    case 'ConnectedMachine': {
      if (message.error !== '') return only({ ...model, connecting: { name: message.name, failed: true, error: message.error } })
      const paired = { ...model, connecting: null, machineDraft: emptyMachineDraft }
      if (model.threadId !== '' || model.project === '') return update(paired, ThreadViewMessage.ChoseHost({ host: message.name }))
      return {
        model: { ...paired, start: { mode: 'folder', base: '', host: message.name, vcs: null } },
        commands: [CheckFolder.make({ host: message.name, project: model.project })],
      }
    }
    case 'CheckedFolder': {
      if (message.host !== model.start.host || message.project !== model.project) return only(model)
      if (message.reachable) return { model, commands: [KeepStart.make({ project: model.project, host: model.start.host })] }
      return {
        model: { ...model, project: '', folderMissing: message.project },
        commands: [KeepStart.make({ project: '', host: model.start.host })],
      }
    }
    case 'AnsweredHostMenu':
      return only(model.reopenHost ? { ...model, reopenHost: false } : model)
    case 'PressedChooseFolder':
      return { model, commands: [OpenFolderPicker.make()] }
    // A cloned folder is picked on the machine it was cloned on; a paired machine is picked and starts from its own folder.
    case 'ClosedAdd': {
      const flow = model.adding?.flow
      const closed = {
        ...model,
        adding: null,
        // The refusal was shown under the fields: closing the form puts it away.
        connecting: flow === 'machine' && model.connecting?.failed === true ? null : model.connecting,
        reopenHost: flow === 'machine' && message.back === true ? true : model.reopenHost,
        hostMenuOpened: flow === 'machine' && message.back === true ? model.hostMenuOpened + 1 : model.hostMenuOpened,
        machineDraft: flow === 'machine' ? (message.machineDraft ?? emptyMachineDraft) : model.machineDraft,
        cloneDraft: flow === 'clone' ? (message.cloneDraft ?? emptyCloneDraft) : model.cloneDraft,
      }
      if (flow === 'clone' && message.back === true) return { model: closed, commands: [OpenFolderPicker.make()] }
      if (message.result === '' || flow === undefined) return only(closed)
      return update(
        closed,
        flow === 'clone' ? ThreadViewMessage.ChoseFolder({ project: message.result }) : ThreadViewMessage.ChoseHost({ host: message.result }),
      )
    }
    // An answer for a folder or host the page has left since is dropped.
    case 'LoadedStart':
      return only(
        model.threadId === '' && message.project === model.project && message.host === model.start.host
          ? { ...model, start: { ...model.start, vcs: message.vcs, mode: message.vcs === null ? 'folder' : message.mode, base: message.base } }
          : model,
      )
    case 'StartedElsewhere':
      return only({ ...model, busy: false, pending: [], elsewhere: { host: message.host, threadId: message.threadId, link: message.link } })
    case 'ReceivedStarters':
      return only({ ...model, starters: message.tasks })
    case 'SelectedStarter':
      return only({ ...model, draft: model.starters.find(task => task.id === message.id)?.prompt ?? model.draft })
    case 'ShowedEarlier': {
      // A page that already holds hidden rows draws them; once none are left, the page before it is read on demand.
      const hidden = windowItems({ items: rowsOf(model), shown: model.shown }).earlier
      if (hidden > 0 || model.earlier === null) return only({ ...model, shown: model.shown + timelinePage })
      return { model, commands: [LoadEarlier.make({ threadId: model.threadId, cursor: model.earlier, opened: model.opened })] }
    }
    case 'SubmittedNow':
      return steerNow(model, '')
    case 'Submitted': {
      if (message.anyway !== true) return submitted(model, message.correlationId ?? '')
      // Steer anyway: the person answered the guard, in the way they first asked.
      const answered = { ...model, others: null, guard: null }
      return model.guard?.mode === 'now' ? steerNow(answered, message.correlationId ?? '') : submitted(answered, message.correlationId ?? '')
    }
    case 'CreatedThread':
      return {
        model: { ...model, threadId: message.threadId, title: message.title, pending: [], drafted: {} },
        commands: [
          SendMessage.make({
            threadId: message.threadId,
            text: message.text,
            agentId: model.agent.id,
            model: model.agent.model,
            effort: model.effort,
            files: model.pending,
            correlationId: message.correlationId,
          }),
        ],
        out: { _tag: 'ThreadCreated', threadId: message.threadId },
      }
    case 'PickFiles':
      return { model, commands: [HtmlFiles.pick(picked => ThreadViewMessage.GotFiles({ files: picked.files }), { multiple: true })] }
    case 'GotFiles':
      return message.files.length === 0 || model.busy
        ? only(model)
        : { model, commands: [ReadFiles.make({ files: message.files.slice(0, maxPending - model.pending.length) })] }
    case 'AddedFiles':
      return only({
        ...model,
        pending: [...model.pending, ...message.items].slice(0, maxPending),
        error: addedFilesNotice(message) ?? model.error,
      })
    case 'RemovedFile':
      return only({ ...model, pending: model.pending.filter((_, at) => at !== message.index) })
    case 'DraftedSetting': {
      if (model.threadId !== '') return only(model)
      const { [message.key]: _replaced, ...others } = model.drafted
      return only({ ...model, drafted: message.value === null ? others : { ...others, [message.key]: message.value } })
    }
    case 'ChangedSendable': {
      const others = model.sendable.filter(entry => entry.threadId !== message.threadId || entry.item !== message.item)
      return only({
        ...model,
        sendable: message.count > 0 ? [...others, { threadId: message.threadId, item: message.item, count: message.count }] : others,
      })
    }
    case 'LoadedThumb':
      return only({ ...model, thumbs: { ...model.thumbs, [message.uri]: message.dataUrl } })
    case 'LoadedFull': {
      const next = { ...model, full: { ...model.full, [message.uri]: message.dataUrl } }
      if (message.after === '') return only(next)
      return { model: next, commands: [imageAction({ action: message.after, uri: message.uri, src: message.dataUrl, model: next })] }
    }
    case 'StartedRun':
      return { model: { ...model, runId: message.runId, busy: true, error: '' }, commands: [], out: { _tag: 'StartedRun', runId: message.runId } }
    case 'Steered': {
      const steers = advanceSteer(model.steers, message.messageId, { state: 'queued', mode: message.mode })
      return message.delivered === 'new-run'
        ? { model: { ...model, runId: message.runId, busy: true, error: '', steers }, commands: [], out: { _tag: 'StartedRun', runId: message.runId } }
        : only({ ...model, error: '', steers })
    }
    case 'SteerFailed':
      return only({ ...model, error: message.message })
    case 'SubmittedQueue': {
      const text = model.draft.trim()
      if (text === '' || model.threadId === '') return only(model)
      return { model: sentFrom(model), commands: [QueueTurn.make({ threadId: model.threadId, text, ...claimOf(model, text) })] }
    }
    case 'QueuedMessage':
      return only({ ...model, queued: model.queued + 1 })
    case 'ReceivedPreferences':
      return only({ ...model, foldsOpen: message.foldsOpen, busyEnter: message.busyEnter, fontSize: message.fontSize })
    // The gallery walks every image the thread holds: the ones its messages name are read as it opens, then loaded.
    case 'OpenedImage': {
      const texts = model.messages.flatMap(item => item.parts.flatMap(part => (part._tag === 'Text' ? [part.text] : [])))
      const known = imagesOf(model).some(image => image.uri === message.uri)
      const opened = withFull(known ? { ...model, gallery: message.uri } : model)
      return { model: opened.model, commands: [ReadNamedImages.make({ texts, open: message.uri }), ...opened.commands] }
    }
    case 'ReceivedNamedImages': {
      const next = { ...model, named: message.images }
      const open = next.gallery === '' && imagesOf(next).some(image => image.uri === message.open) ? { ...next, gallery: message.open } : next
      // A path a message carries a copy of, or a reason for, is never read by the page itself.
      const covered = new Set(model.messages.flatMap(coveredPaths))
      const opened = withFull(open)
      const read = readNamed(
        opened.model,
        message.images.map(image => image.uri).filter(uri => !covered.has(uri)),
      )
      return { ...read, commands: [...read.commands, ...opened.commands] }
    }
    case 'PreviewedImage':
      return readNamed(model, [message.uri])
    case 'ReceivedEmbeds':
      return readNamed(model, message.uris)
    case 'UnreadableImage':
      return only({ ...model, unreadable: { ...model.unreadable, [message.uri]: message.reason } })
    case 'OpenedPanel':
      return { model, commands: [], out: { _tag: 'OpenPanel', kind: message.kind, params: message.params } }
    case 'SteppedImage': {
      const images = imagesOf(model)
      const at = images.findIndex(image => image.uri === model.gallery)
      const next = images[Math.max(0, Math.min(images.length - 1, at + message.delta))]
      return withFull(at === -1 || next === undefined ? model : { ...model, gallery: next.uri })
    }
    case 'ClosedImage':
      return only({ ...model, gallery: '' })
    case 'OpenedImageMenu':
      return only({ ...model, imageMenu: { uri: message.uri, x: message.x, y: message.y } })
    case 'ClosedImageMenu':
      return only({ ...model, imageMenu: null })
    case 'ActedOnImage': {
      const closed = { ...model, imageMenu: null }
      if (message.action === 'reveal')
        return revealable(message.uri)
          ? { model: closed, commands: [RevealImage.make({ uri: message.uri })] }
          : only({ ...closed, error: 'Show in Finder works for a stored image, on the machine maocode runs on: download the image instead.' })
      const image = imagesOf(model).find(each => each.uri === message.uri) ?? httpOf(message.uri)
      if (image === undefined || image.src === '') return only({ ...closed, error: 'The image is still loading: try again in a moment.' })
      if (stored(image.uri) && !model.full[image.uri])
        return { model: closed, commands: [LoadFull.make({ uri: image.uri, threadId: model.threadId, after: message.action })] }
      return { model: closed, commands: [imageAction({ action: message.action, uri: image.uri, src: image.src, model: closed })] }
    }
    case 'ReceivedSeen':
      return reachLine(reportSeen({ ...model, seen: { thread: message.thread, seq: message.seq, at: message.at, line: 'pending' }, reported: message.seq }))
    case 'Returned':
      return reportSeen(model)
    case 'Saw':
      return only({ ...model, reported: Math.max(model.reported, message.seq), seen: sawUpTo(model, message.seq) })
    case 'ReceivedMessages':
      return message.event._tag === 'Snapshot'
        ? reachLine(receivedMessages(model, message.event))
        : receivedMessages(othersFrom(model, message.event), message.event)
    case 'ReceivedNames':
      return only({
        ...model,
        // Merged: one answer names the authors it asked for, and an answer for another author arrives on its own.
        names: {
          ...model.names,
          ...Object.fromEntries(
            message.profiles.map(profile => [
              profile.participant,
              { name: profile.name, kind: profile.kind, initials: profile.initials, color: profile.color, handle: profile.handle ?? null },
            ]),
          ),
        },
      })
    case 'ReceivedEarlier': {
      // Only the open that asked can take the answer, and only the page it is still waiting for: a reply for a thread
      // this tab left, for an open it has since replaced, or a second answer for a page already joined draws nothing.
      if (message.threadId !== model.threadId || message.opened !== model.opened || message.cursor !== model.earlier) return only(model)
      const loaded = withThumbs({ ...model, messages: upsertAll(model.messages, message.messages), earlier: message.next, error: '' }, message.messages)
      return reachLine({ model: { ...loaded.model, shown: loaded.model.shown + timelinePage }, commands: loaded.commands })
    }
    case 'ReceivedAgentEvent': {
      const next = onAgentEvent(model, message.event)
      // A turn another person started (or this page's own, ahead of its answer): the page follows it, so Enter queues for
      // the agent instead of starting a second run, and Stop reaches it.
      const event = message.event
      return !model.replay && event._tag === 'StepStarted' && event.runId !== '' && event.runId !== model.runId
        ? { model: { ...next, runId: event.runId, busy: true }, commands: [], out: { _tag: 'StartedRun', runId: event.runId } }
        : only(next)
    }
    case 'ReceivedContext':
      return only({
        ...model,
        agentNames: message.agents,
        me: message.me,
        defaultAgent: { id: message.agentId, model: message.model },
        agent: model.agent.id === '' ? { id: message.agentId, model: message.model } : model.agent,
      })
    case 'ReceivedLastRun': {
      // The thread keeps the agent and model its last run recorded across a restart or a reload, unless picked here.
      const resumed = message.agent === '' || model.agentPicked ? model : { ...model, agent: { id: message.agent, model: message.model } }
      return message.runId === '' || model.busy
        ? only(resumed)
        : { model: { ...resumed, runId: message.runId, busy: message.active }, commands: [], out: { _tag: 'StartedRun', runId: message.runId } }
    }
    case 'ReceivedAccess':
      return message.thread === model.threadId ? only({ ...model, rights: message.rights }) : only(model)
    case 'ReceivedThreadAgent':
      return message.thread === model.threadId
        ? only({
            ...model,
            threadAgent: message.id,
            agentNames: message.name === '' ? model.agentNames : { ...model.agentNames, [message.id]: message.name },
          })
        : only(model)
    case 'ToggledTool':
      return only({
        ...model,
        expanded: model.expanded.includes(message.callId) ? model.expanded.filter(open => open !== message.callId) : [...model.expanded, message.callId],
      })
    case 'ToggledCalls': {
      const group = CallGroups.of(rowsOf(model), message.callId)
      if (group === undefined) return only(model)
      if (!group.open) return only({ ...model, expanded: [...model.expanded, group.key] })
      const closing = new Set([group.key, ...group.calls.map(call => call.callId)])
      return only({ ...model, expanded: model.expanded.filter(open => !closing.has(open)) })
    }
    case 'RevealedTool':
      return {
        model: model.expanded.includes(message.callId) ? model : { ...model, expanded: [...model.expanded, message.callId] },
        commands: [RevealCall.make({ root: message.root, callId: message.callId })],
      }
    case 'RevealedMessage':
      return seekMessage(only({ ...model, seek: { messageId: message.messageId, root: message.root } }))
    case 'RevealSettled':
      return only(model)
    case 'Replay':
      return replayed(model, message.event)
    case 'Interrupt':
      return model.runId === '' ? only(model) : { model, commands: [InterruptTurn.make({ runId: model.runId })] }
    case 'RunSettled':
      return message.runId === model.runId ? only({ ...model, busy: false, live: idleStep, approvalCallId: '' }) : only(model)
    case 'Retried':
      return only({ ...model, runId: message.runId, busy: true, error: '' })
    case 'Interrupted':
      return only({ ...model, busy: false })
    case 'Failed':
      return only({ ...model, busy: false, error: message.message, errorTag: message.tag ?? '' })
  }
}

/** A tag belongs to the words `Failed` drew: any other change of the notice drops it, so no stale fix stays beside it. */
const updateKeepingTag = (model: ThreadViewModel, message: ThreadViewMessage): ThreadViewStep => {
  const next = update(model, message)
  return next.model.error === model.error || message._tag === 'Failed' ? next : { ...next, model: { ...next.model, errorTag: '' } }
}

/**
 * A thread tab's live streams outlive the shell's Subscription restarts (`kept-streams.ts`, plans/17 WB5): `agent.events`
 * chunks sent while a stream restarted were lost.
 */
const liveStreams = makeKeptStreams<ThreadViewMessage>({ grace: '5 seconds' })

/** A replay reads the recorded stream itself: nothing is kept across a restart the archive never recorded. */
const readStream = (
  replay: boolean,
  key: string,
  source: Stream.Stream<ThreadViewMessage, never, KernelClient>,
): Stream.Stream<ThreadViewMessage, never, KernelClient> => (replay ? directStreams.stream(key, source) : liveStreams.stream(key, source))

/**
 * `prefix` is the panel's (`subscriptions`): each panel counts its own opens, so a thread another panel showed a moment
 * ago under the same count must not hand this panel that panel's queue, whose snapshot was already read there.
 */
const watchMessages = (threadId: string, opened: number, replay: boolean, prefix = '') =>
  readStream(
    replay,
    `${prefix}messages:${threadId}:${opened}`,
    Stream.unwrap(
      KernelClient.use(client =>
        // A live open reads the newest page; a replay asks for exactly what its recording asked for, so an archive
        // recorded before paging stays replayable byte for byte.
        Effect.succeed(client.stream(messagesWatch, replay ? { thread: threadId } : { thread: threadId, tail: timelinePage })),
      ),
    ).pipe(
      Stream.map(event => ThreadViewMessage.ReceivedMessages({ event })),
      Stream.catch(error => Stream.make(ThreadViewMessage.Failed({ message: describeError(error) }))),
    ),
  )

const watchAgent = (threadId: string, replay: boolean) =>
  readStream(
    replay,
    `agent:${threadId}`,
    Stream.unwrap(KernelClient.use(client => Effect.succeed(client.stream(agentEvents, { threadId })))).pipe(
      Stream.filter(isAgentProgress),
      Stream.map(({ event }) => ThreadViewMessage.ReceivedAgentEvent({ event })),
      Stream.catch(error => Stream.make(ThreadViewMessage.Failed({ message: describeError(error) }))),
    ),
  )

// A reopened thread shows the state its latest run ended in; a live turn overwrites it when it starts.
const readLastRun = (threadId: string): Stream.Stream<ThreadViewMessage, never, KernelClient> =>
  Stream.fromEffect(
    KernelClient.use(client => client.invoke(runsList, { threadId, limit: 1 })).pipe(
      Effect.map(runs =>
        ThreadViewMessage.ReceivedLastRun({
          runId: runs[0]?.runId ?? '',
          active: runs[0] !== undefined && !RunStates.isTerminal(runs[0].state),
          agent: runs[0]?.agent?.id ?? '',
          model: runs[0]?.agent?.model ?? '',
        }),
      ),
      Effect.catch(failed),
    ),
  )

/**
 * The person's rights on the thread, read by id: the members plugin owns `threads.access`, and the shell takes no
 * contract from it. Any failure (no members plugin, a refusal) leaves them unknown, which refuses nothing on the page.
 */
const readAccess = (threadId: string): Stream.Stream<ThreadViewMessage, never, KernelClient> =>
  Stream.fromEffect(
    KernelClient.use(client => client.invokeById('threads.access', { thread: threadId })).pipe(
      Effect.map(answer => ThreadViewMessage.ReceivedAccess({ thread: threadId, rights: ThreadAccess.rightsOf(answer) })),
      Effect.catch(() => Effect.succeed(ThreadViewMessage.ReceivedAccess({ thread: threadId, rights: null }))),
    ),
  )

/** Who the thread's turns run when the page names no agent; a server without the operation leaves the seat's wording. */
const readThreadAgent = (threadId: string): Stream.Stream<ThreadViewMessage, never, KernelClient> =>
  Stream.fromEffect(
    KernelClient.use(client => client.invoke(agentsOfThread, { thread: threadId })).pipe(
      Effect.map(agent => ThreadViewMessage.ReceivedThreadAgent({ thread: threadId, id: agent.id, name: agent.name ?? '' })),
      Effect.catch(() => Effect.succeed(ThreadViewMessage.ReceivedThreadAgent({ thread: threadId, id: '', name: '' }))),
    ),
  )

/**
 * An external CLI runtime publishes no `TurnFinished` on `agent.events`, so the run's own lifecycle is what ends the turn:
 * without it the composer kept Stop and Steer after the answer landed.
 */
const watchRun = (runId: string, replay: boolean) =>
  readStream(
    replay,
    `run:${runId}`,
    Stream.unwrap(KernelClient.use(client => Effect.succeed(client.stream(runsWatch, { runId })))).pipe(
      Stream.filter(entry => entry.event._tag === 'Lifecycle' && RunStates.isTerminal(entry.event.state)),
      Stream.map(() => ThreadViewMessage.RunSettled({ runId })),
      Stream.catch(error => Stream.make(ThreadViewMessage.Failed({ message: describeError(error) }))),
    ),
  )

/** `prefix` keeps two panels' keys apart in one shell instance (a key may appear once per instance). */
/** The reader's-place operations load with the first opened thread, not with the page. */
const seenContracts = loadChunk(() => import('@maocode/threads/seen'))

/** Where the reader had read the thread; a server without the operation draws no "Since you left". */
const readSeen = (threadId: string): Stream.Stream<ThreadViewMessage, never, KernelClient> =>
  Stream.fromEffect(
    seenContracts.pipe(
      Effect.flatMap(contracts => KernelClient.use(client => client.invoke(contracts.threadsSeen, { thread: threadId }))),
      Effect.map(seen => ThreadViewMessage.ReceivedSeen({ thread: threadId, seq: seen.seq, at: seen.at })),
      Effect.catch(() => Effect.succeed(ThreadViewMessage.ReceivedSeen({ thread: threadId, seq: 0, at: null }))),
    ),
  )

const returns: Stream.Stream<ThreadViewMessage> = Stream.callback<ThreadViewMessage>(queue =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const onChange = () => {
        if (document.visibilityState === 'visible') Queue.offerUnsafe(queue, ThreadViewMessage.Returned())
      }
      document.addEventListener('visibilitychange', onChange)
      return onChange
    }),
    onChange => Effect.sync(() => document.removeEventListener('visibilitychange', onChange)),
  ).pipe(Effect.andThen(Effect.never)),
)

/** The conversation's text size when `web.fontSize` is unset or out of its range (the setting's Schema default). */
const defaultFontSize = 14

/** The setting values as the view reads them: anything unset or unreadable keeps its default. */
type SettingValue = Schema.Json | undefined
const preferencesOf = (values: { readonly toolCalls: SettingValue; readonly busyEnter: SettingValue; readonly fontSize: SettingValue }) =>
  ThreadViewMessage.ReceivedPreferences({
    foldsOpen: values.toolCalls === 'open',
    busyEnter: values.busyEnter === 'steer' ? 'steer' : 'queue',
    fontSize:
      typeof values.fontSize === 'number' && Number.isInteger(values.fontSize) && values.fontSize >= 13 && values.fontSize <= 18
        ? values.fontSize
        : defaultFontSize,
  })

/**
 * The web settings the view follows, now and after each change: `web.toolCalls` (folded or open), `web.busyEnter` (what
 * Enter does while a turn runs) and `web.fontSize` (the conversation's text size). A page without the config plugin
 * keeps the defaults.
 */
const preferences: Stream.Stream<ThreadViewMessage, never, KernelClient> = followWebSettings(['web.toolCalls', 'web.busyEnter', 'web.fontSize']).pipe(
  Stream.map(([toolCalls, busyEnter, fontSize]) => preferencesOf({ toolCalls, busyEnter, fontSize })),
)

/** The delay between two markers while a replay plays at 1x. */
const replayTickMillis = 800

/**
 * Replay mode's clocks and sources: a `?at=` in the address bar (a shared link, Back and Forward) opens it on that
 * marker, a playing replay ticks marker to marker, and a followed presenter's playhead moves this one (lazy).
 */
const replaySubscriptions = <M>(
  model: ThreadViewModel,
  wrap: (message: ThreadViewMessage) => M,
  prefix: string,
): ReadonlyArray<Subscription.Subscription<M, KernelClient>> => {
  if (model.threadId === '' || model.replay) return []
  const replay = (event: ThreadReplayEvent) => wrap(ThreadViewMessage.Replay({ event }))
  const scrub = model.scrub
  const follow = scrub?.follow ?? null
  return [
    Subscription.make(`${prefix}replayUrl`, [model.threadId, model.opened], ([threadId]) =>
      Stream.concat(Stream.make(undefined), PageUrl.changes).pipe(
        Stream.map(() => PageUrl.read()),
        Stream.filter(url => url.thread === threadId && url.at !== ''),
        Stream.map(url => replay(ThreadReplayEvent.Opened({ at: url.at }))),
      ),
    ),
    ...(scrub !== null && scrub.playing
      ? [
          Subscription.make(`${prefix}replayTick`, String(scrub.speed), speed =>
            Stream.tick(Duration.millis(Math.round(replayTickMillis / Number(speed)))).pipe(
              Stream.drop(1),
              Stream.map(() => replay(ThreadReplayEvent.Ticked())),
            ),
          ),
        ]
      : []),
    ...(follow === null
      ? []
      : [
          Subscription.make(`${prefix}replayPresenter`, [model.threadId, follow.participant, follow.name], ([threadId, participant, name]) =>
            Stream.unwrap(
              Effect.promise(() => import('../../replay/presenter.ts')).pipe(Effect.map(module => module.presenterMoves({ participant, threadId }))),
            ).pipe(Stream.map(at => replay(ThreadReplayEvent.Presented({ participant, name, at })))),
          ),
        ]),
  ]
}

const subscriptions = <M>(
  model: ThreadViewModel,
  wrap: (message: ThreadViewMessage) => M,
  prefix = '',
): ReadonlyArray<Subscription.Subscription<M, KernelClient>> => [
  Subscription.make(`${prefix}preferences`, preferences.pipe(Stream.map(wrap))),
  ...(model.threadId === ''
    ? []
    : [
        Subscription.make(`${prefix}messages`, [model.threadId, model.opened, model.replay], ([threadId, opened, replay]) =>
          watchMessages(threadId, opened, replay, prefix).pipe(Stream.map(wrap)),
        ),
        Subscription.make(`${prefix}agent`, [model.threadId, model.replay], ([threadId, replay]) => watchAgent(threadId, replay).pipe(Stream.map(wrap))),
        Subscription.make(`${prefix}lastRun`, model.threadId, threadId => readLastRun(threadId).pipe(Stream.map(wrap))),
        ...(model.replay
          ? []
          : [
              Subscription.make(`${prefix}seen`, model.threadId, threadId => readSeen(threadId).pipe(Stream.map(wrap))),
              Subscription.make(`${prefix}access`, model.threadId, threadId => readAccess(threadId).pipe(Stream.map(wrap))),
              Subscription.make(`${prefix}threadAgent`, model.threadId, threadId => readThreadAgent(threadId).pipe(Stream.map(wrap))),
              Subscription.make(`${prefix}visible`, model.threadId, () => returns.pipe(Stream.map(wrap))),
            ]),
      ]),
  ...replaySubscriptions(model, wrap, prefix),
  ...(model.busy && model.runId !== ''
    ? [Subscription.make(`${prefix}run`, [model.runId, model.replay], ([runId, replay]) => watchRun(runId, replay).pipe(Stream.map(wrap)))]
    : []),
  ...(model.busy
    ? []
    : [
        Subscription.make(`${prefix}paste`, model.threadId, threadId =>
          Attachments.pasted(threadId).pipe(Stream.map(files => wrap(ThreadViewMessage.GotFiles({ files })))),
        ),
      ]),
]

/** One connection stream this view reads, named by the operation whose recorded call opens it. */
interface RecordedStream {
  readonly operation: string
  readonly stream: Stream.Stream<ThreadViewMessage, never, KernelClient>
}

const emptyModel: ThreadViewModel = {
  threadId: '',
  title: '',
  messages: [],
  draft: '',
  recall: null,
  starters: [],
  live: idleStep,
  toolStatus: {},
  approvalCallId: '',
  expanded: [],
  runId: '',
  busy: false,
  error: '',
  errorTag: '',
  me: '',
  agent: { id: '', model: '' },
  agentPicked: false,
  effort: '',
  defaultAgent: { id: '', model: '' },
  steers: {},
  agentNames: {},
  threadAgent: '',
  shared: { draftId: '', seq: 0 },
  sentBy: null,
  others: null,
  guard: null,
  queued: 0,
  foldsOpen: false,
  busyEnter: 'queue',
  fontSize: defaultFontSize,
  seen: { thread: '', seq: 0, at: null, line: 'pending' },
  reported: 0,
  gallery: '',
  imageMenu: null,
  names: {},
  askedNames: [],
  pending: [],
  sendable: [],
  drafted: {},
  thumbs: {},
  full: {},
  unreadable: {},
  named: [],
  recent: [],
  opened: 0,
  shown: timelinePage,
  seek: null,
  waitingOut: false,
  earlier: null,
  replay: false,
  project: '',
  start: { mode: 'folder', base: '', host: '', vcs: null },
  elsewhere: null,
  folderSet: 0,
  adding: null,
  machineDraft: emptyMachineDraft,
  cloneDraft: emptyCloneDraft,
  connecting: null,
  folderMissing: '',
  reopenHost: false,
  hostMenuOpened: 0,
  rights: null,
  scrub: null,
}

/** A fresh view with the New thread page's kept draft, and its open-time read of who this page is and the default agent. */
const init = (): ThreadViewStep => {
  const kept = readDraft('')
  // The folder and machine this device chose last, never the server's own folder.
  const remembered = readStart()
  const started = { ...emptyModel, project: remembered.project, start: { ...emptyModel.start, host: remembered.host } }
  return { model: kept === null ? started : { ...started, draft: kept.draft, pending: kept.pending }, commands: [LoadContext.make()] }
}

/** The slice the shell writes when the user picks a thread (or starts one: an empty id): a fresh view, same identity. */
export const openThread = (
  current: ThreadViewModel,
  threadId: string,
  title: string,
  choice: { readonly id: string; readonly model: string; readonly effort?: string } | undefined,
  project = '',
): ThreadViewModel => {
  const recent = remember({ recent: current.recent, left: { threadId: current.threadId, messages: current.messages, thumbs: current.thumbs } })
  const shown = recent.find(entry => entry.threadId === threadId)
  const kept = readDraft(threadId)
  // A new-thread tab that names no folder starts where this device chose last.
  const remembered = threadId === '' && project === '' ? readStart() : { project, host: '' }
  return {
    ...emptyModel,
    start: { ...emptyModel.start, host: remembered.host },
    draft: kept?.draft ?? '',
    pending: kept?.pending ?? [],
    // By thread: a reopened thread whose row items stay mounted says nothing again.
    sendable: current.sendable,
    messages: shown?.messages ?? [],
    thumbs: shown?.thumbs ?? {},
    recent,
    opened: current.opened + 1,
    me: current.me,
    agentNames: current.agentNames,
    defaultAgent: current.defaultAgent,
    agent: choice === undefined ? current.defaultAgent : { id: choice.id, model: choice.model },
    agentPicked: choice !== undefined,
    effort: choice?.effort ?? '',
    threadId,
    title,
    project: remembered.project,
  }
}

/** The rows one draw computed, and the Model fields they came from. */
interface RowsMemo {
  readonly inputs: ReadonlyArray<unknown>
  readonly items: ReadonlyArray<Item>
}

/** The rows `itemsOf` drew for the last draw's inputs: a keystroke in the composer redraws the view, not the rows. */
let lastRows: RowsMemo = { inputs: [], items: [] }

const rowsOf = (model: ThreadViewModel): ReadonlyArray<Item> => {
  // The registry's version: a plugin's card registered after the rows were drawn pins its tool out of the fold.
  const inputs = [
    model.messages,
    model.scrub,
    model.live,
    model.toolStatus,
    model.me,
    model.agent.id,
    model.busy,
    model.waitingOut,
    model.steers,
    model.names,
    model.expanded,
    pageRegistry.version(),
  ]
  if (inputs.length === lastRows.inputs.length && inputs.every((input, index) => input === lastRows.inputs[index])) return lastRows.items
  lastRows = { inputs, items: itemsOf(model) }
  return lastRows.items
}

/**
 * The window of the rows last drawn, by the rows' identity: `windowItems` slices a new array, and a channel that saw new
 * `items` on every draw would redraw the whole timeline for each composer keystroke (`bench/web-frame`).
 */
const windows = new WeakMap<ReadonlyArray<Item>, { readonly shown: number; readonly visible: ReturnType<typeof windowItems> }>()

const windowOf = (rows: ReadonlyArray<Item>, shown: number) => {
  const known = windows.get(rows)
  if (known !== undefined && known.shown === shown) return known.visible
  const visible = windowItems({ items: rows, shown })
  windows.set(rows, { shown, visible })
  return visible
}

/** What the timeline draws for one Model: its rows, windowed. */
const timelineFactsOf = (model: ThreadViewModel): TimelineFacts => {
  const visible = windowOf(rowsOf(model), model.shown)
  // A thread's seqs are contiguous from 1 (`store.ts` allocates `MAX(seq) + 1`), so the oldest loaded seq counts the
  // messages before it. The rows the window still hides are above the drawn ones too, and are drawn from the model.
  const hidden = visible.earlier
  return {
    scope: scopedId('').replace(/^--/u, ''),
    threadId: model.threadId,
    items: visible.items,
    earlier: hidden > 0 || model.earlier !== null,
    above: (model.earlier === null ? 0 : model.earlier - 1) + hidden,
    drawn: Math.max(1, model.messages.length - hidden),
    expanded: model.expanded,
    thumbs: model.thumbs,
    unreadable: model.unreadable,
  }
}

/**
 * The thread view as a playback reads it (`replay/player.ts`): the slice a recording opens on, and the streams that
 * slice subscribes to, built by the same functions the Subscriptions use. The player pulls those streams by hand, so
 * delivery order is the recording's rather than a fiber scheduler's.
 */
export const Recording = {
  /** The opening slice of a recording: a fresh view, marked so its streams are read directly (`kept-streams.ts`). */
  open: (
    current: ThreadViewModel,
    threadId: string,
    title: string,
    choice: { readonly id: string; readonly model: string; readonly effort?: string } | undefined,
  ): ThreadViewModel => ({
    ...openThread(current, threadId, title, choice),
    replay: true,
  }),
  streams: (model: ThreadViewModel): ReadonlyArray<RecordedStream> => [
    { operation: messagesWatch.id, stream: model.threadId === '' ? Stream.empty : watchMessages(model.threadId, model.opened, model.replay) },
    { operation: agentEvents.id, stream: model.threadId === '' ? Stream.empty : watchAgent(model.threadId, model.replay) },
    { operation: runsList.id, stream: model.threadId === '' ? Stream.empty : readLastRun(model.threadId) },
  ],
  /** What the timeline draws at one waypoint: the replay page shows one per recorded input. */
  timeline: (model: ThreadViewModel): TimelineFacts => timelineFactsOf(model),
}

/**
 * The call the run waits on, for the approval card: its tool, a one-line summary of its arguments and its main target,
 * the line its tool's declared view draws (`{input.command}`, `{input.path}`); a redacted call fills none (D24).
 */
export const pendingCall = (
  model: ThreadViewModel,
): { readonly tool: string; readonly summary: string; readonly target: string; readonly operation: string; readonly input: typeof Schema.Json.Type } | null => {
  if (model.approvalCallId === '') return null
  const row = rowsOf(model).find(
    (item): item is ToolRow & { readonly key: string; readonly at: number } => item._tag === 'Tool' && item.callId === model.approvalCallId,
  )
  if (row === undefined) return null
  const view = pageRegistry.toolView(row.tool)
  return {
    tool: Format.toolLabel(row.tool),
    summary: Format.summarizeInput(row.input),
    target: view === undefined ? '' : ToolViews.summary(view, row),
    operation: row.tool,
    input: row.input,
  }
}

const fromTimeline = (event: typeof TimelineEvents.Type): ThreadViewMessage => {
  switch (event._tag) {
    case 'ToggledTool':
      return ThreadViewMessage.ToggledTool({ callId: event.callId })
    case 'ToggledCalls':
      return ThreadViewMessage.ToggledCalls({ callId: event.callId })
    case 'RevealedTool':
      return ThreadViewMessage.RevealedTool({ callId: event.callId, root: event.root })
    case 'ShowedEarlier':
      return ThreadViewMessage.ShowedEarlier()
    case 'OpenedImage':
      return ThreadViewMessage.OpenedImage({ uri: event.uri })
    case 'PreviewedImage':
      return ThreadViewMessage.PreviewedImage({ uri: event.uri })
    case 'OpenedPanel':
      return ThreadViewMessage.OpenedPanel({ kind: event.kind, params: event.params })
    case 'OpenedImageMenu':
      return ThreadViewMessage.OpenedImageMenu({ uri: event.uri, x: event.x, y: event.y })
  }
}

/** A file still in the composer, as the gallery names it: it has no artifact uri until it is sent. */
const pendingUri = (index: number) => `pending:${index}`

const httpImage = /^https?:\/\//iu

/** An http(s) image a message names, which the gallery may not list yet: the page draws its address. */
/** A stored image: its thumbnail is a small copy, so the gallery, Copy and Download read the whole one. */
const stored = (uri: string) => uri.startsWith('artifact:')

/** The image the gallery shows, read at full size once if it is a stored one. */
const withFull = (model: ThreadViewModel): ThreadViewStep =>
  stored(model.gallery) && model.full[model.gallery] === undefined
    ? {
        model: { ...model, full: { ...model.full, [model.gallery]: '' } },
        commands: [LoadFull.make({ uri: model.gallery, threadId: model.threadId, after: '' })],
      }
    : only(model)

const imageAction = (input: { readonly action: 'copy' | 'download'; readonly uri: string; readonly src: string; readonly model: ThreadViewModel }) =>
  input.action === 'copy'
    ? CopyImage.make({ src: input.src })
    : DownloadImage.make({ src: input.src, name: imagesOf(input.model).find(image => image.uri === input.uri)?.name ?? input.uri })

const httpOf = (uri: string) => (httpImage.test(uri) ? { uri, name: uri.split('/').at(-1) ?? uri, src: uri } : undefined)

/** Reads the named images not read, being read or refused yet; an http(s) one needs no read. */
const readNamed = (model: ThreadViewModel, uris: ReadonlyArray<string>): ThreadViewStep => {
  const missing = [...new Set(uris)].filter(uri => !httpImage.test(uri) && !(uri in model.thumbs) && !(uri in model.unreadable))
  return {
    model: missing.length === 0 ? model : { ...model, thumbs: { ...model.thumbs, ...Object.fromEntries(missing.map(uri => [uri, ''])) } },
    commands: missing.map(uri => LoadThumb.make({ uri, threadId: model.threadId })),
  }
}

/**
 * Every image the gallery steps through: the thread's attachments, then the images its messages name (DSH's strip, an
 * empty frame until read), then the ones attached to the draft. A sent or drafted image keeps its number among its
 * message's images, the "Image 2" the message means, counted before the unread ones are left out.
 */
const imagesOf = (model: ThreadViewModel) => {
  const attached = model.messages.flatMap(message => {
    const images = message.parts.flatMap(part => (part._tag === 'AttachmentRef' && Attachments.isImage(part.mediaType) ? [part] : []))
    return images.flatMap((part, at) => {
      const src = model.full[part.uri] || model.thumbs[part.uri]
      return src === undefined || src === '' ? [] : [{ uri: part.uri, name: part.name ?? part.uri, src, place: { number: at + 1, of: images.length } }]
    })
  })
  // A path a message carries a copy of is that copy, already among the attachments.
  const copied = new Set(model.messages.flatMap(coveredPaths))
  const named = model.named
    .filter(image => !attached.some(sent => sent.uri === image.uri) && !copied.has(image.uri))
    .map(image => ({
      uri: image.uri,
      name: image.name,
      src: httpImage.test(image.uri) ? image.uri : model.full[image.uri] || (model.thumbs[image.uri] ?? ''),
      place: null,
    }))
  const drafted = model.pending.flatMap((file, index) => (Attachments.isImage(file.mediaType) ? [{ file, index }] : []))
  // What tools answered with (a screenshot, a picture a tool read), once each, in the order the thread holds them.
  const fromTools = [
    ...new Set(
      model.messages.flatMap(message =>
        message.parts.flatMap(part => (part._tag === 'ToolResult' ? TimelineRead.toolImages(part.output).map(image => image.uri) : [])),
      ),
    ),
  ].flatMap(uri => {
    const src = model.thumbs[uri]
    return src === undefined || src === '' || attached.some(sent => sent.uri === uri) ? [] : [{ uri, name: 'Tool image', src, place: null }]
  })
  return [
    ...attached,
    ...fromTools,
    ...named,
    ...drafted.map(({ file, index }, at) => ({ uri: pendingUri(index), name: file.name, src: file.dataUrl, place: { number: at + 1, of: drafted.length } })),
  ]
}

/** The gallery over the timeline, drawn only while an image is open: its chunk loads with the first one. */
const galleryView = <M>(h: Html.H<M>, model: ThreadViewModel, inputs: ThreadViewInputs<M>) => {
  if (model.gallery === '') return []
  const images = imagesOf(model)
  return [
    h.div.key(`gallery:${inputs.panel}`).children(
      ImageGallery(h, {
        key: `gallery:${inputs.panel}`,
        props: {
          images,
          index: Math.max(
            0,
            images.findIndex(image => image.uri === model.gallery),
          ),
          menu: model.imageMenu === null ? null : { ...model.imageMenu, revealable: revealable(model.imageMenu.uri) },
        },
        onEmit: event => {
          switch (event._tag) {
            case 'Closed':
              return inputs.wrap(ThreadViewMessage.ClosedImage())
            case 'Stepped':
              return inputs.wrap(ThreadViewMessage.SteppedImage({ delta: event.delta }))
            case 'OpenedMenu':
              return inputs.wrap(ThreadViewMessage.OpenedImageMenu({ uri: event.uri, x: event.x, y: event.y }))
            case 'ClosedMenu':
              return inputs.wrap(ThreadViewMessage.ClosedImageMenu())
            case 'PickedMenu':
              return model.imageMenu === null ? undefined : inputs.wrap(ThreadViewMessage.ActedOnImage({ uri: model.imageMenu.uri, action: event.action }))
          }
        },
      }),
    ),
  ]
}

/** An image's right-click menu, while open: its chunk loads with the first right click. The gallery draws its own. */
const imageMenuView = <M>(h: Html.H<M>, model: ThreadViewModel, inputs: ThreadViewInputs<M>) => {
  const open = model.imageMenu
  if (open === null || model.gallery !== '') return []
  return [
    h.div.key(`image-menu:${inputs.panel}`).children(
      ImageMenu(h, {
        key: `image-menu:${inputs.panel}:${open.uri}:${open.x}:${open.y}`,
        props: { uri: open.uri, x: open.x, y: open.y, revealable: revealable(open.uri) },
        onEmit: event =>
          inputs.wrap(event._tag === 'Closed' ? ThreadViewMessage.ClosedImageMenu() : ThreadViewMessage.ActedOnImage({ uri: open.uri, action: event.action })),
      }),
    ),
  ]
}

const fromComposer = (event: typeof ComposerEvents.Type): ThreadViewMessage => {
  switch (event._tag) {
    case 'Typed':
      return ThreadViewMessage.UpdatedDraft({ value: event.value })
    case 'Recalled':
      return ThreadViewMessage.Recalled({ step: event.step })
    case 'Submitted':
      return ThreadViewMessage.Submitted({})
    case 'SubmittedNow':
      return ThreadViewMessage.SubmittedNow()
    case 'SubmittedQueue':
      return ThreadViewMessage.SubmittedQueue()
    case 'SharedRevision':
      return ThreadViewMessage.SharedRevision({ draftId: event.draftId, seq: event.seq })
    case 'EditedByOther':
      return ThreadViewMessage.EditedByOther({ participant: event.participant, at: event.at })
  }
}

const fromTray = (event: typeof ComposerTrayEvents.Type): ThreadViewMessage => {
  switch (event._tag) {
    case 'RemovedFile':
      return ThreadViewMessage.RemovedFile({ index: event.index })
    case 'OpenedPending':
      return ThreadViewMessage.OpenedImage({ uri: pendingUri(event.index) })
  }
}

const noticeStyles = {
  starters: css.class({ marginBottom: 1 }),
  error: css.class({ marginBottom: 1 }),
  elsewhere: css.class({ marginTop: 0, marginBottom: 1, color: 'fg-muted', fontSize: 'sm' }),
  /** No box of its own: the tray is the attachment row's item, beside a plugin's chip. */
  files: css.class({ display: 'contents' }),
}

interface ThreadViewInputs<M> {
  /** The shell draws the timeline in its scroll column; above the composer card its notices, then the card's field. */
  readonly part: 'timeline' | 'notices' | 'composer' | 'files'
  /** The layout's panel id: the composer's and the timeline's facts channels (`composer-facts.ts`, `timeline-facts.ts`). */
  readonly panel: string
  /** The shell drew no first-run card: an empty thread may offer its starter tasks (one prompt at a time). */
  readonly showStarters?: boolean
  readonly wrap: (message: ThreadViewMessage) => M
}

/** The timeline: this draw's rows, windowed, published on the tab's channel the component reads. */
const timelineView = <M>(h: Html.H<M>, model: ThreadViewModel, inputs: ThreadViewInputs<M>) => {
  timelineChannels.of(inputs.panel).publish(timelineFactsOf(model))
  return h.div
    .key(`timeline:${inputs.panel}`)
    .attr('data-timeline-island', '')
    .children(
      Timeline(h, { key: `timeline:${inputs.panel}`, props: { panel: inputs.panel }, onEmit: event => inputs.wrap(fromTimeline(event)) }),
      ...galleryView(h, model, inputs),
      ...imageMenuView(h, model, inputs),
    )
}

/** A participant as the page names them: the profile's name, else the id. */
const personOf = (model: ThreadViewModel, participant: string) => (participant === '' ? 'Someone' : (model.names[participant]?.name ?? participant))

/** The held steer (multiplayer M9, D18), keyed by what it holds: a new hold draws a new line. */
const guardView = <M>(h: Html.H<M>, model: ThreadViewModel, inputs: ThreadViewInputs<M>) => {
  const guard = model.guard
  if (guard === null) return []
  const person = personOf(model, guard.participant)
  return [
    SteerGuard(h, {
      key: `guard:${inputs.panel}:${person}:${guard.kind}:${String(guard.at)}:${String(guard.now)}`,
      props: { scope: scopedId('').replace(/^--/u, ''), person, kind: guard.kind, at: guard.at, now: guard.now },
      onEmit: event => inputs.wrap(event._tag === 'Anyway' ? ThreadViewMessage.Submitted({ anyway: true }) : ThreadViewMessage.SubmittedQueue()),
    }),
  ]
}

/** Above the card: the empty thread's starter tasks (VISION §2.14) and the last send's error. */
const noticesView = <M>(h: Html.H<M>, model: ThreadViewModel, inputs: ThreadViewInputs<M>) => {
  const starters = inputs.showStarters === true && model.threadId === '' && model.messages.length === 0
  const errorId = scopedId('thread-error')
  return h.div.children(
    ...guardView(h, model, inputs),
    ...(model.sentBy === null
      ? []
      : [
          h.p
            .attr('id', scopedId('thread-sent-by'))
            .attr('role', 'status')
            .class(noticeStyles.elsewhere)
            .children(`Sent by ${personOf(model, model.sentBy.participant)}`),
        ]),
    ...(starters
      ? [
          h.div
            .key(`starters:${inputs.panel}`)
            .class(noticeStyles.starters)
            .onMount(
              Starters({}).pipe(
                Mount.map(out =>
                  inputs.wrap(
                    out._tag === 'Received' ? ThreadViewMessage.ReceivedStarters({ tasks: out.tasks }) : ThreadViewMessage.SelectedStarter({ id: out.id }),
                  ),
                ),
              ),
            ),
        ]
      : []),
    ...(model.error === ''
      ? []
      : [
          h.p
            .attr('id', errorId)
            .class(classes(inlineError, noticeStyles.error))
            .attr('role', 'alert')
            .children(model.error, model.errorTag === '' ? false : SettingsFix(h, { key: `fix:${model.errorTag}`, props: { need: model.errorTag } })),
        ]),
    ...(model.elsewhere === null || model.threadId !== ''
      ? []
      : [
          h.p
            .attr('id', scopedId('thread-elsewhere'))
            .attr('role', 'status')
            .class(noticeStyles.elsewhere)
            .children(
              `Started on ${model.elsewhere.host}. `,
              h.a.attr('href', model.elsewhere.link).attr('target', '_blank').attr('rel', 'noopener').children(`Open it on ${model.elsewhere.host}`),
            ),
        ]),
  )
}

/** The field's own `minHeight` (`composer-component.ts`), held while its lazy island loads so the card never grows under it. */
const composerHost = css.class({ minHeight: '44px' })

/** The card's field: the thread view's facts are published here, where this draw knows them. */
const composerView = <M>(h: Html.H<M>, model: ThreadViewModel, inputs: ThreadViewInputs<M>) => {
  composerChannels.of(inputs.panel).publish({
    scope: scopedId('').replace(/^--/u, ''),
    threadId: model.threadId,
    draft: model.draft,
    recalling: PromptRecall.showing(model.recall, model.draft),
    busy: model.busy,
    runId: model.runId,
    pending: model.pending,
    busyEnter: model.busyEnter,
  })
  // DSH keeps a thread's unsent draft and files across a switch and a reload: this browser holds them (`draft-store.ts`).
  keepDraft(model.threadId, model.draft, model.pending)
  return h.div
    .key(`composer:${inputs.panel}`)
    .attr('data-composer-island', '')
    .class(composerHost)
    .children(Composer(h, { key: `composer:${inputs.panel}`, props: { panel: inputs.panel }, onEmit: event => inputs.wrap(fromComposer(event)) }))
}

/** The card's files, the core item of its attachment row (`thread.composer.attachments`): they read the composer's facts. */
const filesView = <M>(h: Html.H<M>, inputs: ThreadViewInputs<M>) =>
  h.div
    .key(`files:${inputs.panel}`)
    .attr('data-files-island', '')
    .class(noticeStyles.files)
    .children(ComposerTray(h, { key: `files:${inputs.panel}`, props: { panel: inputs.panel }, onEmit: event => inputs.wrap(fromTray(event)) }))

const view = <M>(h: Html.H<M>, model: ThreadViewModel, inputs: ThreadViewInputs<M>) => {
  switch (inputs.part) {
    case 'timeline':
      return timelineView(h, model, inputs)
    case 'notices':
      return noticesView(h, model, inputs)
    case 'files':
      return filesView(h, inputs)
    case 'composer':
      return composerView(h, model, inputs)
  }
}

/** The thread view part: what the thread panel part calls for its thread. */
export class ThreadViewPart {
  static readonly layer = layer
  static readonly init = init
  static readonly update = updateKeepingTag
  static readonly sendsAlone = sendsAlone
  static readonly subscriptions = subscriptions
  static readonly view = view
  static readonly preferencesOf = preferencesOf
}
