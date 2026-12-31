import { Command, Subscription, UiSchema } from '@effect/ui'
import { type Html, HtmlFiles } from '@effect/ui/html'
import type { ClockStyle } from '@notrecode/runtime-contracts/text'
import { pageCode, pagePart } from '@notrecode/web-plugin/page-part'
import { WaitingLine } from '@notrecode/web-plugin/waiting-line'
import { AgentEvent, agentEventsOperation, agentReads, type AccountRow, type AgentRow, ThreadModelRoute } from '@notrecode/web-plugin/agent-reads'
import { ReasoningEffort } from '@notrecode/runtime-contracts/reasoning-effort'
import { runsList, runsWatch, RunStates } from '@notrecode/runs/follow-contracts'
import { SlotPlace } from '@notrecode/runs/slot-place'
import { DraftCoauthorParts } from '@notrecode/drafts/coauthors'
import {
  Message as ThreadMessageSchema,
  type Message as ThreadMessage,
  MessagesEvent,
  messagesList,
  messagesWatch,
  threadsTurns,
  threadsWatch,
  TurnSummary,
} from '@notrecode/threads/follow-contracts'
import { type ThreadFacts, threadsFacts } from '../facts-contracts.ts'
import { ModelChanges } from '../model-changes.ts'
import { ReadingPlace } from './reload-scroll.ts'
import { loadChunk } from '@notrecode/web-plugin/chunk-load'
import { Mentions } from '@notrecode/runtime-contracts/mention-tokens'
import { changeEvents, changeSignals } from '@notrecode/web-plugin/change-signals'
import { watchOf } from '@notrecode/web-plugin/followed-watch'
import { composerRequest } from '@notrecode/web-plugin/composer-requests'
import { composerSeat } from '@notrecode/web-plugin/composer-route'
import { CopiedFile, CopiedMessage } from '@notrecode/web-plugin/copied-message'
import { Clock, Deferred, Duration, Effect, Equal, Layer, Match, Option, Queue, Record, Schedule, Schema, Stream } from 'effect'
import { classes, inlineError, phoneTargets } from '@notrecode/web-plugin/design'
import { css } from '@notrecode/design/css'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { describeError, explainError } from '@notrecode/web-plugin/errors'
import { Format } from '@notrecode/web-plugin/format'
import { scopedId } from '@notrecode/web-plugin/id-scope'
import { LiveRead } from '@notrecode/web-plugin/live-read'
import { threadStarts } from '@notrecode/web-plugin/thread-starts'
import { KernelClient } from '@notrecode/web-plugin/client'
import { Intent } from '@notrecode/web-plugin/client'
import { FleetLink, fleetHostOf, fleetLink } from '@notrecode/web-plugin/fleet-link'
import { ThreadRow } from '@notrecode/threads/thread-row'
import { ThreadAccess, ThreadRights } from '@notrecode/threads/web/thread-rights'
import { pageRegistry } from '@notrecode/web-plugin/page-registry'
import { PaletteCommand } from '@notrecode/web-plugin/palette-command'
import { ToolViews } from '@notrecode/runtime-contracts/tool-view'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'
import {
  AuthorName,
  CallGroups,
  type Item,
  MessageLines,
  type PostedRows,
  SteerStatus,
  type TimelineInput,
  timelineItems,
  timelinePage,
  TimelineRead,
  windowItems,
  type ToolRow,
} from '@notrecode/threads/timeline'
import { FindKind, FindMatch, findDefaultKinds } from './find-kinds.ts'
import type { FindSteps } from './find-steps.ts'
import { addedFilesNotice, Arriving, Attachments, earlyDrops, maxPending, Pending, PickedFile } from '@notrecode/threads/web/attachments'
import type { ComposerEvents } from '@notrecode/threads/web/composer-component'
import type { ComposerTrayEvents } from '@notrecode/threads/web/composer-tray-component'
import { drawComposerFacts } from '@notrecode/threads/web/composer-facts'
import { composerAnswers } from '@notrecode/web-plugin/composer-answers'
import { composerFieldIn } from '@notrecode/threads/web/composer-field'
import { DraftCaret, DraftEdit, DraftSelection, DraftStep, ImageDraft, RemovedImage } from '@notrecode/threads/web/image-draft'
import { ComposerRecall, PromptRecall, RecallStep } from '@notrecode/threads/web/composer-recall'
import { Drafts } from '@notrecode/threads/web/draft-store'
import { readStart, writeStart } from '@notrecode/threads/web/start-memory'
import { ComposerRouteSchema, readNewThreadRoute, writeNewThreadRoute } from '@notrecode/threads/web/new-thread-route'
import { AddMachineDraft, emptyMachineDraft } from '@notrecode/web-plugin/add-machine-draft'
import { CloneDraft, emptyCloneDraft } from '@notrecode/threads/web/clone-draft'
import { folderPicker } from '@notrecode/web-plugin/folder-picker'
import { defaultRecentThreads, RecentThread, remember } from '@notrecode/threads/web/recent-threads'
import { ResumedEvents } from '@notrecode/threads/web/resumed-events'
import type { TimelineEvents } from '@notrecode/threads/web/timeline-component'
import { KeptMessages, keepRest, noneKept, takeKept } from './kept-messages.ts'
import { MessageWindow, windowLimit } from './message-window.ts'
import { scrollMotion } from './scroll-motion.ts'
import { QueueEntry, QueueOutbox } from './queue-outbox.ts'
import { makeSteerOutbox } from './steer-outbox.ts'
import type { OwnCount } from './thread-line.ts'
import { LinkedFile, PageEdge, type TimelineFacts, timelineChannels } from '@notrecode/threads/web/timeline-facts'
import { pageSettings } from '@notrecode/web-plugin/page-settings'
import { ScrollPlace } from '@notrecode/web-plugin/scroll-place'
import { pageUrl } from '@notrecode/web-plugin/page-url'
import { ProfilePictures } from '@notrecode/web-plugin/profile-pictures'
import { ThreadReplayEvent, ThreadReplays, ThreadReplayState } from '@notrecode/threads/web/thread-replay'
import { onServerMachine, viewer } from '@notrecode/web-plugin/viewer'

/** The setting a thread's model route lives in (the models picker writes it with `models.route.set`). */
const routeSetting = 'agent-loop.modelRoute'

/** What the thread's next turn runs on, read by id: the models plugin owns it, and the shell takes no contract from it. */
const routeOperation = 'models.route.get'

/** The setting a thread's agent profile lives in (`agents.ofThread` reads it; `''` runs the installation's default one). */
const roleSetting = 'agent-loop.agent'

/** The setting a thread's approval mode lives in: `approvals.setMode` is its one writer, drafted here for a new thread. */
const modeSetting = 'approvals.mode'

/**
 * A drafted approval mode with a start on another machine: that machine's own server makes the thread and runs its first
 * turn, and the paired start carries no drafted settings, so the mode would be dropped there. Nothing is sent.
 */
class DraftedModeElsewhere extends Schema.TaggedError<DraftedModeElsewhere>()('DraftedModeElsewhere', {
  message: Schema.String,
  hint: Schema.String,
}) {}

/** Loaded with the first panel that draws it, as the islands were: the page's entry carries none of them. */
const Composer = pagePart('Composer', () => import('@notrecode/threads/web/composer-component').then(module => module.Composer))
const ComposerTray = pagePart('ComposerTray', () => import('@notrecode/threads/web/composer-tray-component').then(module => module.ComposerTray))
const ImageGallery = pagePart('ImageGallery', () => import('@notrecode/threads/web/image-gallery-component').then(module => module.ImageGallery))
const Timeline = pagePart('Timeline', () => import('@notrecode/threads/web/timeline-component').then(module => module.Timeline))
const SettingsFix = pagePart('SettingsFix', () => import('@notrecode/threads/web/settings-fix-component').then(module => module.SettingsFix))
const SteerGuard = pagePart('SteerGuard', () => import('@notrecode/threads/web/steer-guard-component').then(module => module.SteerGuard))

const FindBar = pagePart('FindBar', () => import('@notrecode/threads/web/find-bar-component').then(module => module.FindBar))
const ImageMenu = pagePart('ImageMenu', () => import('@notrecode/threads/web/image-menu-component').then(module => module.ImageMenu))

/**
 * The thread view as a part of the Effect UI shell (`plans/30-effect-ui.md` §6): the thread's messages, the
 * live step, the draft, the files, the run, the steering notes, the authors' names and the thumbnails, with
 * `messages.watch` (resumed by the transport) and live `agent.events`. The page's composer commands and the ui-control
 * snapshot read this Model; the timeline and the composer are `timeline-component.ts` and `composer-component.ts`.
 */

/** A thread started in its own workspace or on another machine (`thread-start.ts`): its own chunk, on first use. */
const startChunk = loadChunk(() => import('@notrecode/threads/web/thread-start'))
/** Settings' contract is a chunk of its own (bundle-budget.test.ts): an open thread's route read fetches it. */
/** File reading and thumbnails load with their own chunk on first use. */
const attachmentIo = loadChunk(() => import('@notrecode/threads/web/attachment-io'))

/** What is asked about a message nobody confirmed: its own chunk, fetched with the first such message. */
const unconfirmedChunk = loadChunk(() => import('@notrecode/threads/web/unconfirmed'))

/** Putting back the files a copied message carried loads with its own chunk, fetched by the first paste of one. */
const pasteRestore = loadChunk(() => import('@notrecode/threads/web/paste-restore'))

/** An image menu's Copy, Download and Show in Finder: their own chunk, fetched with the first pick. */
const imageActions = loadChunk(() => import('@notrecode/threads/web/image-actions'))

/** Playback's reads: their own chunk, fetched when a thread's playback opens. */
const replayReads = loadChunk(() => import('@notrecode/threads/web/replay-reads'))

/** What an image's right-click menu runs (`page.thread.image.copy|download|reveal`). */
const ImageAction = Schema.Literals(['copy', 'download', 'reveal'])

/**
 * Show in Finder opens a window on the server's screen: offered only while this page is served by this machine (a
 * loopback address), and for a stored file (`artifact:`); `artifacts.reveal` refuses every other caller anyway.
 */
const onThisMachine = onServerMachine(globalThis.location?.hostname ?? '')
const revealable = (uri: string) => onThisMachine && uri.startsWith('artifact:')

/** The reads behind a thread's pictures (`thread-pictures.ts`), loaded with the first one. */
const pictures = pageCode(() => import('./thread-pictures.ts'))

/** `seq`: the agent's message that names a path, which the server copies when the page may not read it. */
const ImageInput = Schema.Struct({ uri: Schema.String, threadId: Schema.String, seq: Schema.optionalKey(Schema.Int) })
export type ImageInput = typeof ImageInput.Type

const FullImageInput = Schema.Struct({ ...ImageInput.fields, after: Schema.Literals(['', 'ahead', 'copy', 'download']) })
export type FullImageInput = typeof FullImageInput.Type

/** The images a message names (`named-images.ts`): read with the first one, so the page's entry carries none of it. */
const namedImages = loadChunk(() => import('@notrecode/threads/web/named-images'))

const NamedImage = Schema.Struct({ uri: Schema.String, name: Schema.String })

/** A picked effort the agent loop accepts; anything else (the provider's default, `''`) sends none. */
const decodeEffort = Schema.decodeUnknownOption(ReasoningEffort)

/** The route a pick in this browser names: its account, when it names one, is the person's. */
const pickedRoute = (pick: { readonly model: string; readonly account: string; readonly effort: string }): ThreadModelRoute => {
  const route = { model: pick.model, effort: Option.getOrNull(decodeEffort(pick.effort)) }
  return pick.account === '' ? { ...route, account: null } : { ...route, account: pick.account, pickedBy: 'person' }
}

/**
 * A pick the composer's model seat kept, as the seat reports it to the card it sits on (`picker.applied`): the runtime
 * that answers, the model, who pays and its name, and the effort `''` when unsaid.
 */
const RoutePick = Schema.Struct({
  agent: Schema.String,
  model: Schema.String,
  account: Schema.String,
  accountName: Schema.String,
  effort: Schema.String,
})

/** The pick in a seat item's `picker.applied`, or none when it carries another shape. */
export const decodeRoutePick = Schema.decodeUnknownOption(RoutePick)

/** Why the page reads a thread's model route: see `ReceivedModelRoute`. */
const RouteReadFor = Schema.Literals(['opened', 'moved', 'written'])
type RouteReadFor = typeof RouteReadFor.Type

const LiveToolStatus = Schema.Literals(['running', 'approval', 'done', 'failed'])

/** A CLI subagent's work as the thread it is mirrored into shows it: at work since `since`, or failed. */
const MirroredWork = Schema.Struct({ state: Schema.Literals(['working', 'failed']), since: Schema.Number })
type MirroredWork = typeof MirroredWork.Type

/**
 * A thread that mirrors a CLI subagent has no turn of its own: `threads.facts` names its parent and the subagent's state
 * and start. A turn of the thread's own (a reply started one) is what the view follows instead.
 */
export class MirroredWorks {
  static readonly of = (facts: ThreadFacts | undefined): MirroredWork | null => {
    if (facts === undefined || facts.parent === null || facts.startedAt === null) return null
    if (facts.state === 'working') return { state: 'working', since: facts.startedAt }
    if (facts.state === 'failed') return { state: 'failed', since: facts.startedAt }
    return null
  }

  /** Since when the subagent works, while the thread runs no turn of its own; undefined otherwise. */
  static readonly workingSince = (model: { readonly runId: string; readonly busy: boolean; readonly mirrored: MirroredWork | null }): number | undefined =>
    model.runId !== '' || model.busy || model.mirrored?.state !== 'working' ? undefined : model.mirrored.since
}

/**
 * What the open thread's view takes from its row of `threads.facts`: the background CLI jobs its latest run still waits
 * on, and the work of the CLI subagent it mirrors. One read serves both, so a thread that opens or changes asks once.
 */
class OpenThreadFacts {
  private static readonly messagesOf = (threadId: string, facts: ThreadFacts | undefined): ReadonlyArray<ThreadViewMessage> => [
    ThreadViewMessage.ReceivedBackgroundJobs({
      thread: threadId,
      jobs: facts?.backgroundJobs ?? 0,
      reason: facts?.waitReason ?? '',
      working: facts?.state === 'working',
    }),
    ThreadViewMessage.ReceivedMirroredWork({ thread: threadId, work: MirroredWorks.of(facts) }),
  ]

  /** A source that fails says nothing more; the others go on. */
  private static readonly quietly = <A, E, R>(source: Stream.Stream<A, E, R>): Stream.Stream<A, never, R> => Stream.catch(source, () => Stream.empty)

  /**
   * Read on open, again after each run lifecycle change of the thread, and once the connection is back after a drop, so
   * the header's waiting state leaves the moment the last job ends, or as soon as the page can hear that it did. A thread
   * with a parent also reads when either of the two changes: a subagent's step posts here, its end posts in the parent.
   */
  static readonly follow = (threadId: string): Stream.Stream<ThreadViewMessage, never, KernelClient> =>
    Stream.unwrap(
      KernelClient.use(client =>
        Effect.gen(function* () {
          const parentKnown = yield* Deferred.make<string>()
          const read = client.invoke(threadsFacts, { threads: [threadId] }).pipe(
            Effect.map(answer => answer.facts[0]),
            Effect.tap(facts => (typeof facts?.parent === 'string' ? Deferred.succeed(parentKnown, facts.parent) : Effect.void)),
            Effect.map(facts => OpenThreadFacts.messagesOf(threadId, facts)),
          )
          // It says a reconnect too: a thread that only waits on its jobs is quiet, and its watch holds no cursor to resume from.
          const lifecycle = changeEvents({
            watch: [watchOf(runsWatch, { input: { threadId, fromNow: true }, about: entry => entry.event._tag === 'Lifecycle' })],
          })
          // Nothing is watched for a thread with no parent: it mirrors no subagent.
          const family = Stream.unwrap(
            Effect.map(Deferred.await(parentKnown), parent =>
              client.stream(threadsWatch, { limit: 0 }).pipe(
                Stream.filter(event => event._tag === 'Upserted' && (event.thread.id === threadId || event.thread.id === parent)),
                Stream.as(undefined),
              ),
            ),
          )
          const changes = Stream.merge(lifecycle, OpenThreadFacts.quietly(family))

          // A failed read skips only this update: the next change reads again.
          return LiveRead.follow({ changes, read }).pipe(Stream.flattenIterable)
        }),
      ),
    )
}

const SteerMode = Schema.Literals(['next-step', 'now'])

/** The revision of the shared composer draft a send claims (`drafts.claim`), so two presses of it post one message. */
const DraftClaim = Schema.Struct({ draftId: Schema.String, seq: Schema.Number, text: Schema.String })

/** `web.threadMarks`: the marks beside a thread, the Your messages button, or both; null is the marks. */
const ThreadMarks = Schema.NullOr(Schema.Literals(['rail', 'list', 'both']))

/** `web.afterSend`: a reader further up stays on the line they read after a send, or goes to their message. */
const AfterSend = Schema.Literals(['stay', 'go'])

/**
 * `web.threadMarksPlace`: where that button stands once `web.threadMarks` asks for it. `in-the-row` is the message box's
 * own row; `left-of-the-box` the free margin beside it, which becomes the row wherever that margin is too narrow;
 * `above-the-box` the row over the messages.
 */
const ThreadMarksPlaces = ['in-the-row', 'left-of-the-box', 'above-the-box'] as const
const ThreadMarksPlace = Schema.Literals(ThreadMarksPlaces)
type ThreadMarksPlace = typeof ThreadMarksPlace.Type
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
  /** The profile picture's content hash (`participants.avatar` reads its bytes); `null` or absent draws the initials. */
  avatar: Schema.optionalKey(Schema.NullOr(Schema.Struct({ hash: Schema.String }))),
  /** The agent an author is (M33): identity, handle, glyph and tone; absent for a person and from an older server. */
  agent: AuthorName.fields.agent,
})

/**
 * The message authors on screen, by participant id (`participants.resolve`, at most 200 ids per call). A thread with
 * another person in it names them: an invitation guest is `guest:<invite>:<n>` in the transport and `Bea` (or
 * `Guest 2`) here.
 */
const Names = Schema.Record(Schema.String, AuthorProfile)
const ResolvedProfiles = Schema.Struct({ profiles: Schema.Array(Schema.Struct({ participant: Schema.String, ...AuthorProfile.fields })) })
const decodeProfiles = Schema.decodeUnknownOption(ResolvedProfiles)
const decodePicture = Schema.decodeUnknownOption(Schema.Struct({ mediaType: Schema.String, base64: Schema.String }))

const StartMode = Drafts.Where.fields.mode
const StartVcs = Schema.NullOr(Schema.Literals(['jj', 'git', 'multi']))

/**
 * Where the new thread works (the start bar beside the folder chip): in the folder or a new workspace from `base`, on
 * this machine (`host: ''`) or a paired server. `vcs` is what the folder's options said; `null` runs in the folder only.
 */
const Start = Schema.Struct({ mode: StartMode, base: Schema.String, host: Schema.String, vcs: StartVcs })

/** The workspace a new thread starts in: made on its first send, before its first turn runs. */
const WorkspaceSetup = Schema.Struct({ project: Schema.String, base: Schema.String })

/**
 * The add flow open over the new-thread page (owner round 21): Clone a repository… into `parent` from `source`, or Add a
 * machine…. `null` while none is.
 */
const AddFlow = Schema.Struct({ flow: Schema.Literals(['clone', 'machine']), source: Schema.String, parent: Schema.String })

/** A fleet machine a pick starts NOTREcode on: `error` is why it did not start, whole (`''` while it runs). */
const StartingMachine = Schema.Struct({
  progress: Schema.String,
  host: Schema.String,
  name: Schema.String,
  error: Schema.String,
  /** It takes longer than most starts do. */
  slow: Schema.Boolean,
  /** Details is open under the line. */
  details: Schema.Boolean,
})

/** A thread that started on a paired server: the link that opens it there, signed in. */
const Elsewhere = Schema.Struct({ host: Schema.String, threadId: Schema.String, link: Schema.String })

/** Which server question an answer belongs to: the messages' own text, or the tool calls and their output. */
export const FindPart = Schema.Literals(['messages', 'tools'])
export type FindPart = typeof FindPart.Type

/** One message or tool call the server found the query in: `callId` is `''` for the message's own text. */
const FindHit = Schema.Struct({ id: Schema.String, seq: Schema.Int, callId: Schema.String, count: Schema.Int })

/** What the server answered for one part: its matches, where going older continues, and the thread's newest seq then. */
export const FindSlice = Schema.Struct({
  matches: Schema.Array(FindMatch),
  /** The seq from which `before` goes on; null when everything asked for was searched (or no answer yet). */
  searchedTo: Schema.NullOr(Schema.Number),
  newest: Schema.Number,
})
export type FindSlice = typeof FindSlice.Type

/** The request a failed ask ran, so Try again repeats it. */
const FindRetry = Schema.Struct({
  part: FindPart,
  before: Schema.optionalKey(Schema.Number),
  after: Schema.optionalKey(Schema.Number),
})

/**
 * Find in thread's state: the bar's fields, and the matches the server found (`messages.find`), merged with the loaded
 * messages' own. `index` names the current match (newest-first stepping, `find-in-thread.ts`); `opens` bumps so the
 * field focuses again.
 */
export const FindState = Schema.Struct({
  open: Schema.Boolean,
  query: Schema.String,
  /** What the bar searches: the person's messages, the agent's, the tool calls and their output (the segmented control). */
  kinds: Schema.Array(FindKind),
  opens: Schema.Int,
  index: Schema.Int,
  matches: Schema.Array(FindMatch),
  /** The thread holds more matches than the bar lists (500 occurrences, or 500 reached). */
  truncated: Schema.Boolean,
  /** A request runs or the messages still go on by themselves: the count is not final yet. */
  loading: Schema.Boolean,
  /** What the server answered for the message texts; null before it answered, or on a replay (`find-in-thread.ts`). */
  messageSlice: Schema.NullOr(FindSlice),
  /** What the server answered for the tool calls; null before it answered. */
  toolSlice: Schema.NullOr(FindSlice),
  /** The caller asked for tools and may not read them (`messages.find` `toolsHidden`). */
  toolsHidden: Schema.Boolean,
  /** Which questions are still being asked. */
  asking: Schema.Struct({ messages: Schema.Boolean, tools: Schema.Boolean }),
  /** Why the last request failed; `''` when none. */
  error: Schema.String,
  /** The question a failure came from, so Try again asks it again. */
  retry: Schema.NullOr(FindRetry),
  /** Where the reader was when the bar opened; null at the newest message (they follow again on close when no match is current). */
  returnPlace: Schema.NullOr(ReadingPlace),
  /** The reader's place waiting for its page before the bar's close puts them back. */
  restoreAfter: Schema.NullOr(ReadingPlace),
  /** The bar moved the reader since it opened; closing with no current match then puts them back. */
  moved: Schema.Boolean,
  /** Bumps on each jump: the marks bring the current word into view once per jump. */
  jumps: Schema.Int,
  /** Enter on the oldest tool match asked for the next older slice and steps to its newest match when it lands. */
  toolStep: Schema.Boolean,
})
export type FindState = typeof FindState.Type

/** The page a reader waits for at one end of the loaded messages, by the cursor it is read from. */
/** A page a reader waits for: the one before or after the loaded messages, or the newest one again (also below them). */
const PageAsk = Schema.Literals(['earlier', 'later', 'newest'])
/** One page asked for: `tries` counts how often, and names the ask whose word still counts. */
const PageAsked = Schema.Struct({ ask: PageAsk, cursor: Schema.Number, opened: Schema.Number, tries: Schema.Number })
/** `waitsFor` says what a page without an answer waits for: the server, or the connection to it. */
const PageLate = Schema.Struct({ edge: PageEdge, cursor: Schema.Number, reason: Schema.String, waitsFor: Schema.Literals(['server', 'connection']) })

/** What a read of files brought: the ones to attach, and the ones left out. */
const readBack = {
  items: Schema.Array(Pending),
  tooLarge: Schema.Array(Schema.String),
  /** The picked file each item was read from, so one taken out while it was read stays out (`dropped`). */
  sources: Schema.optionalKey(Schema.Array(PickedFile)),
  /** The limit those files are over, as this installation sets it (`artifacts.maxBytes`). */
  limit: Schema.optionalKey(Schema.Number),
  unreadable: Schema.Array(Schema.String),
  /** What was selected in the field as the read began: the pasted picture's name goes there. */
  selection: Schema.optionalKey(DraftSelection),
  /** Where the caret stood as it ended: the name goes there when the place of the paste was deleted meanwhile. */
  caret: Schema.optionalKey(DraftSelection),
}

export const SteerInput = Schema.Struct({
  runId: Schema.String,
  threadId: Schema.String,
  text: Schema.String,
  files: Schema.Array(Pending),
  /** The draft annotations the composer shows: the only ones the message carries. */
  annotations: Schema.optionalKey(Schema.Array(Schema.String)),
  mode: SteerMode,
  correlationId: Schema.String,
  claim: Schema.optionalKey(DraftClaim),
})
const steerOutbox = makeSteerOutbox(SteerInput)

export const ThreadViewModel = Schema.Struct({
  draftKey: Schema.optionalKey(Schema.String),
  threadId: Schema.String,
  title: Schema.String,
  messages: Schema.Array(ThreadMessageSchema),
  draft: Schema.String,
  /** The last draft this draw received from the composer field itself, not from a command or another page. */
  composerTyped: Schema.Boolean,
  /** How many times a non-keystroke update replaced the draft (a send cleared it, a command typed it, a recall restored it). */
  draftReplaces: Schema.Number,
  /** The draft the last of those took to send or queue it, null when it was no send: the field gives up that text only. */
  taken: Schema.NullOr(Schema.String),
  waitingSteers: Schema.Array(SteerInput),
  recoveredSteers: Schema.Array(steerOutbox.body),
  steerOrder: Schema.Number,
  /** The draft awaiting an acknowledgement; new typing is not part of this send. `queuing`: the entry it went to the queue as, `''` for a send or a steer. */
  sending: Schema.NullOr(
    Schema.Struct({
      queuing: Schema.String,
      draft: Schema.String,
      files: Schema.Array(Pending),
      place: Schema.NullOr(Schema.Int),
      steer: Schema.optionalKey(SteerInput),
      steerConfirmed: Schema.optionalKey(Schema.Boolean),
    }),
  ),
  /**
   * Where the queued message being edited stood (`agent.queue.remove`'s `place`): queuing the draft puts it back there
   * instead of last (owner 2026-12-23). Null for a draft that was never queued, and once the draft is sent or emptied.
   */
  queuePlace: Schema.NullOr(Schema.Int),
  /** The whole queue is being sent: every waiting row says so from the press on; `slow` once the server takes long. */
  sendingAll: Schema.NullOr(Schema.Literals(['sending', 'slow'])),
  /**
   * This page's queued drafts the queue card has not read back yet: drawn there as pending rows from the press, so the
   * words the composer gave up are always on screen, also after a reload (`QueueOutbox`). The card's next read
   * (`ReadQueue`) drops the ones the server holds, their stored rows taking their place.
   */
  queuing: Schema.Array(QueueEntry),
  /** The page's connection is gone, as last heard while a message with files was on its way (`uploadOf`). */
  offline: Schema.Boolean,
  /** The ids of the stored queue as the card read it last; null before its first answer. */
  queueIds: Schema.NullOr(Schema.Array(Schema.String)),
  /** How many of those Send all would send into the running turn, as of the same read: none once the turn refused them. */
  queueSendable: Schema.Number,
  queueGrouped: Schema.optionalKey(Schema.Boolean),
  /**
   * This page's last send that starts a turn, posted after the message of seq `after`: drawn as the last message until
   * the server's copy arrives, which then takes its row (`TimelineInput.sending`). Kept once posted, so that row keeps
   * its key; cleared when the send did not post. `key`: the press's id (`pressId`), which its copy carries as its
   * correlation id; `''` in a replay that recorded none. `posted`: the server holds the message, so its row stops saying
   * "Sending…" before the copy is read back. Until then the message is an entry of `queuing` too (`firstOf`). `seq`: the stored copy's
   * place, from the server's answer or from the copy itself; a message at or after it loaded, nothing is drawn last any more.
   */
  ownSend: Schema.NullOr(
    Schema.Struct({
      after: Schema.Number,
      text: Schema.String,
      files: Schema.Array(Pending),
      key: Schema.String,
      posted: Schema.optionalKey(Schema.Boolean),
      seq: Schema.optionalKey(Schema.Number),
      /** The connection went before its call answered: nothing on this page starts the turn any more. A late call still does. */
      lost: Schema.optionalKey(Schema.Boolean),
    }),
  ),
  /**
   * Messages whose words went back into the composer while the server may already have them, each with the id it was
   * sent under: pressing Send on the same words again uses that id, so the server never posts them twice. Edited words
   * are another message.
   */
  returned: Schema.Array(Schema.Struct({ key: Schema.String, text: Schema.String, files: Schema.Array(Pending), annotations: Schema.Array(Schema.String) })),
  /** What the person should know of a message they took back or deleted; `''` for nothing. The next send clears it. */
  notice: Schema.String,
  /** ↑ recall (`composer-recall.ts`): the earlier message the draft shows, while it is unedited. */
  recall: ComposerRecall,
  /** The running step from `agent.events`: a preview drawn in place until the step's message is posted. */
  live: LiveStep,
  /**
   * The steps that streamed here and are over, whose messages this page has not read yet: drawn above `live` until it
   * has. After a reconnect the next turn's events come before the stored messages do.
   */
  unposted: Schema.Array(LiveStep),
  toolStatus: Schema.Record(Schema.String, LiveToolStatus),
  /** The tool call the run is parked on, from `ApprovalNeeded`. */
  approvalCallId: Schema.String,
  /** Tool rows the reader opened. */
  expanded: Schema.Array(Schema.String),
  runId: Schema.String,
  runningPick: Schema.optionalKey(Schema.Struct({ runId: Schema.String, provider: Schema.String, model: Schema.String })),
  busy: Schema.Boolean,
  /** The thread's last run was read since the thread opened: until then `busy: false` says only that nobody knows yet. */
  turnKnown: Schema.Boolean,
  error: Schema.String,
  /** The wire tag behind a failed call's `error`, while its words show: a Settings section that fixes it draws a button. */
  errorTag: Schema.String,
  /** The server holds no thread at this id (a kept link to a purged one): the panel says so in the conversation's place. */
  missing: Schema.Boolean,
  /** The notice a refused Copy image, Download or Show in Finder left in `error`: the next image change or try clears it. */
  imageFailure: Schema.String,
  /** The participant this page is signed in as, and the agent choice for this thread: set by the picker. */
  me: Schema.String,
  agent: Schema.Struct({ id: Schema.String, model: Schema.String }),
  /** The agent was picked on this page: the last run's agent and model no longer replace it. */
  agentPicked: Schema.Boolean,
  /** A person picked the route in this box and no route written on the thread has replaced it: only such a one may. */
  routePicked: Schema.Boolean,
  route: Schema.NullOr(ThreadModelRoute),
  accountName: Schema.String,
  /** The reasoning effort picked for this thread's turns (a `ReasoningEffort`); `''` sends none and the provider decides. */
  effort: Schema.String,
  /** The installation's default agent, which a thread with no picker choice runs with. */
  defaultAgent: Schema.Struct({ id: Schema.String, model: Schema.String }),
  /**
   * The agent profile (role) picked in the composer's agent select on this page, apart from the model route: `''` is the
   * default profile, `null` means no pick here, so the thread's stored one (`threadAgent`) counts (`roleOf`).
   */
  role: Schema.NullOr(Schema.String),
  /** The ids `agents.list` names as profiles a person can pick (the loop's own, not a CLI runtime's). */
  profiles: Schema.Array(Schema.String),
  /** Delivery of the steering messages sent from this page, by message id. */
  steers: Schema.Record(Schema.String, SteerStatus),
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
  /** Counts what changes the queue: a message this page queued, a person's message that landed. Each reads the dock's queue part again. */
  queued: Schema.Number,
  /** `web.toolCalls: open`: a finished turn's work starts open instead of folded (Settings, `notre config set`). */
  foldsOpen: Schema.Boolean,
  /** A bulk fold action in this view overrides the preference, including for pages loaded later. */
  workFolds: Schema.NullOr(Schema.Struct({ open: Schema.Boolean, nested: Schema.Array(Schema.String) })),
  /** What Enter does while a turn runs (`web.busyEnter`). */
  busyEnter: Schema.Literals(['queue', 'steer']),
  /** What a new thread's empty composer says (`web.composerPlaceholder`); empty keeps the built-in line. */
  composerPlaceholder: Schema.String,
  /** What an open thread's empty composer says (`web.replyPlaceholder`); empty keeps the built-in line. */
  replyPlaceholder: Schema.String,
  tintOwnMessages: Schema.Boolean,
  /** Where a send leaves a reader who is further up (`web.afterSend`). */
  afterSend: AfterSend,
  /** What shows the thread's messages at a glance (`web.threadMarks`): the marks beside it, the Your messages button, or both. */
  threadMarks: ThreadMarks,
  recentThreads: Schema.Number,
  /** Where that button stands (`web.threadMarksPlace`). */
  threadMarksPlace: ThreadMarksPlace,
  /** Cmd/Ctrl is held over the composer: its seat previews steering instead of queueing. */
  modifierHeld: Schema.Boolean,
  /** How long a stopped turn may still run before Stop becomes Force stop (`web.forceStopAfter`, in milliseconds here). */
  forceStopAfterMillis: Schema.Number,
  /**
   * The turn Stop was pressed on, from the press until it settles; `force` once it ran past `forceStopAfterMillis`. `also`
   * is the sentence that names the background commands a Force stop ends, null until the server answered it.
   */
  stopping: Schema.NullOr(Schema.Struct({ runId: Schema.String, force: Schema.Boolean, also: Schema.NullOr(Schema.String) })),
  /** The conversation's text size in pixels (`web.fontSize`): the timeline and the composer, nothing else on the page. */
  fontSize: Schema.Number,
  /** The image the gallery shows (its attachment uri); `''` while it is closed. */
  gallery: Schema.String,
  /** The pictures of the queued message opened in the gallery (its "N images"): shown after the thread's own. */
  queuedImages: Schema.Array(Schema.Struct({ uri: Schema.String, name: Schema.String })),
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
  /** When the page went out of view or another tab of its group covered it (epoch ms), null while in view: only an absence of `awayAfter` or more draws a line. */
  away: Schema.NullOr(Schema.Number),
  /** This open's first snapshot arrived: with the place read, the open decides its line on what it holds (`settleLine`). */
  snapshotted: Schema.Boolean,
  /** Who wrote what the timeline draws, by participant id: the label a message carries instead of a transport id. */
  names: Names,
  /** Authors whose name was asked for: a snapshot repeats the same ids, and one ask per author is enough. */
  askedNames: Schema.Array(Schema.String),
  /** The authors' profile pictures as `data:` URLs by hash: `''` while one loads or after it failed (the initials stay). */
  pictures: Schema.Record(Schema.String, Schema.String),
  /** Files picked, dropped or pasted, sent with the next message. */
  pending: Schema.Array(Pending),
  /**
   * Files being read into the composer (a paste, a drop, a pick): `GotFiles` starts one, `AddedFiles` ends it. A Send or
   * Queue pressed while one is outstanding is held (`held`) until the last read lands, so the words and the picture never
   * travel apart (QA 2026-12-11: a Queue pressed before the thumbnail was ready sent the text and left the picture in the
   * next draft).
   */
  preparing: Schema.Number,
  /** The files those reads were given, by read: the tray draws them from the paste on, before their bytes are read. */
  arriving: Schema.Array(Arriving),
  /** The files taken out of the tray while their read ran: what it brings for them is left out. */
  dropped: Schema.Array(Arriving),
  /** Reads that ended before one started earlier: they wait for it, so the files keep the order they were pasted in. */
  early: Schema.Array(Schema.Struct({ read: Schema.Number, ...readBack })),
  /** How many reads of files this tab started: each names its own files in `arriving`. */
  reads: Schema.Number,
  /** The press a wait held back (a file being read, the last run not read yet): `''` when none waits, else what the person asked for. */
  held: Schema.Literals(['', 'send', 'queue', 'now']),
  draftCaret: Schema.optionalKey(Schema.NullOr(DraftCaret)),
  /** The tray's × or a picture's name rewrote the draft: the field takes each as an edit Undo steps back over, not as a new draft. */
  draftEdits: Schema.optionalKey(Schema.NullOr(Schema.Array(DraftEdit))),
  /** The drafts written while files are read, so a name read late finds the place of its paste (`ImageDraft.placeNow`). */
  trail: Schema.Array(DraftStep),
  /** Pictures taken out of this unsent draft: Undo brings back a name, and its picture returns from here. */
  removedImages: Schema.Array(RemovedImage),
  /**
   * What the attachment row's plugin items hold that a message carries without words (the annotations' drafts), by
   * thread and item (`IslandEvents.SendableChanged`): while this thread holds any, Send works on an empty draft, and a send
   * lists them (`annotations`), so a message carries only drafts its own composer showed.
   */
  sendable: Schema.Array(Schema.Struct({ threadId: Schema.String, item: Schema.String, ids: Schema.Array(Schema.String) })),
  /**
   * Thread settings the new thread's composer items drafted (`IslandEvents.ThreadSettingDrafted`, the tools a new thread
   * starts with), by key: written on the thread when its first message creates it, before that message's turn.
   */
  drafted: Schema.Record(Schema.String, Schema.String),
  localWhere: Schema.NullOr(Drafts.Where),
  /** The workspace a new thread was created to start in, until its first turn starts; null once it is made or for none. */
  setup: Schema.NullOr(WorkspaceSetup),
  creatingWorkspace: Schema.Boolean,
  /**
   * Where this page starts reading the thread's `agent.events`. `null`: live, from the moment it subscribes. `'run'`: it
   * just created the thread and waits for `agent.run` to answer, since a stream opened beside that call loses what the
   * turn says before the stream attaches (an approval is never said twice). A number: the bus offset the turn began at,
   * then the cursor of the last event read, so a tab back on screen resumes there and draws nothing twice.
   */
  agentFrom: Schema.NullOr(Schema.Union([Schema.Literal('run'), Schema.Int])),
  /** How often this page saw the thread record another model: its route is read again each time. */
  modelMoves: Schema.Number,
  /**
   * Image thumbnails by uri: sent attachments (`artifact:`) and the images messages name once read (a workspace path or
   * an artifact); `''` while loading or when unavailable.
   */
  thumbs: Schema.Record(Schema.String, Schema.String),
  /** The images named within a screen of the reader, the last to come near at the end. */
  near: Schema.Array(Schema.String),
  /** The near images being read ahead now, and every one whose turn has come. */
  ahead: Schema.Array(Schema.String),
  aheadDone: Schema.Array(Schema.String),
  /**
   * Stored images at full size by `artifact:` uri, read when the gallery shows one or Copy or Download wants its bytes:
   * a thumbnail is a small WebP (`artifacts.get` `include: "thumbnail"`), so the timeline never carries a whole photo.
   */
  full: Schema.Record(Schema.String, Schema.String),
  /** Images messages name that could not be read, by uri: why, in the page's words. */
  unreadable: Schema.Record(Schema.String, Schema.String),
  /** What an `artifact:` link names when its read found a stored file that is not a picture (a page, a PDF): opened, never drawn. */
  files: Schema.Record(Schema.String, LinkedFile),
  failedWhole: Schema.Array(Schema.String),
  /** The images the messages name, in order, read when the gallery opens: the gallery walks them after the attachments. */
  named: Schema.Array(NamedImage),
  /** Threads this panel showed, newest first: a reopened one draws them at once (`recent-threads.ts`). */
  recent: Schema.Array(RecentThread),
  /** Bumped by every open: each open reads a fresh `messages.watch` (a kept one already spent its snapshot). */
  opened: Schema.Number,
  /** Rows the timeline draws: the last `shown` (`timeline.ts` `windowItems`); nearing the top raises it. */
  shown: Schema.Number,
  /**
   * Work the reader's scroll asked for that waits for the scroll to rest (`scroll-motion.ts`): the rows drawn do not
   * change while a finger is down or the scroll glides. `trim` is the fewest messages a measure was due at, or null.
   */
  due: Schema.Struct({ earlier: Schema.Boolean, later: Schema.Boolean, trim: Schema.NullOr(Schema.Number) }),
  /**
   * What the top reserve reported (`timeline-component.ts` `HistoryReserve`): the pixels it can still give a page that
   * lands during a scroll, the height it fills back to at rest, and the measured height of one earlier page.
   */
  reserve: Schema.optionalKey(Schema.Struct({ room: Schema.Number, capacity: Schema.Number, page: Schema.Number })),
  /**
   * A jump to a message not loaded yet (`timeline.message.reveal`, Jump to message): the page around it is read, then its
   * row is drawn and revealed. Null when no jump waits.
   */
  seek: Schema.NullOr(
    Schema.Struct({
      messageId: Schema.String,
      root: Schema.String,
      /** Flash the whole message once it is in view; Find in thread does not, its own marks name the match. */
      wash: Schema.Boolean,
      /** A step inside the thread (a turn, one's own last message, Back): the view is put at the row, never moved there. */
      placed: Schema.optionalKey(Schema.Boolean),
      /**
       * A place rather than a message (a sub-thread's fork point, `threads.tree` `parent.seq`): the newest message at or
       * before it, read once its page is loaded. `messageId` is `''` until then.
       */
      seq: Schema.optionalKey(Schema.Number),
      /** The place a reader left: the pane puts it back at its own offset (`FollowTail`), so the row is drawn, not revealed. */
      restore: Schema.optionalKey(Schema.Boolean),
      /** Find in thread: its marks bring the matched word into view once the row is placed, never a row reveal. */
      find: Schema.optionalKey(Schema.Boolean),
      /** How often its page was asked for (`LoadAround`), 0 before the first: each ask is watched like a page's (`WatchPlace`). */
      tries: Schema.Number,
      /** What a page that is late waits for; absent while the first ask is young. */
      waitsFor: Schema.optionalKey(Schema.Literals(['server', 'connection'])),
      /** Find in thread: the tool call whose row opens once the message around it is loaded. */
      callId: Schema.optionalKey(Schema.String),
    }),
  ),
  /** The run waits out a rate limit or an outage (its run control counts down): the timeline draws no "Working" line. */
  waitingOut: Schema.Boolean,
  /** The turn's place in the line for a run slot, in words; `''` once it runs. The timeline says it instead of "Working". */
  inLine: Schema.String,
  /** That place itself, which its line explains on a press; null when the turn waits for something else than a slot. */
  place: Schema.NullOr(SlotPlace),
  /**
   * The CLI subagent this thread mirrors (`threads.facts` of a thread with no turn of its own): working since `since`, or
   * failed. Null when it mirrors none, or the subagent settled.
   */
  mirrored: Schema.NullOr(MirroredWork),
  /** Background CLI jobs the thread's latest run still waits on (`threads.facts.backgroundJobs`); `0` when none. */
  backgroundJobs: Schema.Number,
  /** What that run says it waits for (`threads.facts.waitReason`); `''` when none. */
  waitReason: Schema.String,
  /**
   * The run waits on a question it asked (`ApprovalView.question`): nothing runs, so the composer offers no Stop and says
   * the question is answered above.
   */
  answerWait: Schema.Boolean,
  /** Who the composer answers under its Answering chip (`composerAnswers`); `''` while it writes a normal message. */
  answering: Schema.String,
  /** The question that is, and the tab it waits in: files a person adds to the message box are for it. */
  answeringTo: Schema.optionalKey(Schema.Struct({ panel: Schema.String, question: Schema.String })),
  /**
   * The seq to read the page before the oldest loaded message from (`messages.list` with `order: "desc"`), from the
   * snapshot's `earlier`; null when the thread's first message is loaded, so nothing is left to ask for.
   */
  earlier: Schema.NullOr(Schema.Number),
  /**
   * The last message a side chat shares with the thread it was made from: the page draws and pages back to its own
   * messages only. `0` for any other thread, and once the person asked for the shared messages (`SharedHistory`).
   */
  after: Schema.Number,
  /** That same message, kept while the shared messages are drawn, so the timeline says where the side chat starts; `0` for any other thread. */
  shares: Schema.Number,
  /** When that side chat was made, in epoch milliseconds; 0 for any other thread. */
  sharesUntil: Schema.Number,
  /**
   * The whole thread's turns, read through `threads.turns` (`TurnSummary`): one light row per turn, no message body, so a
   * rail over a thread of thousands of messages reads once instead of paging through every message. The rail draws these,
   * which is why it covers the thread's first turn while the page still holds its newest page only.
   */
  turns: Schema.Array(TurnSummary),
  /** The thread and newest seq the turns were read for: a newer message reads them again, without a reload. */
  turnsFor: Schema.String,
  /** The turns read on its way (`LoadTurns`' `asked`), `''` when none: one at a time, and only its answer is taken. */
  turnsReading: Schema.String,
  /** The last read of the turns failed: with none held, the Messages list says so instead of naming an empty thread. */
  turnsMissed: Schema.Boolean,
  /** How many whole reads in a row lacked older turns the server still works out (`missingBefore`); `0` once the list is whole. */
  turnsPartial: Schema.Number,
  /**
   * Whether the held turns carry their words (label, preview, last words). The thread opens on the marks alone, which the
   * rail draws from, and reads the words once something shows them (`wordsWanted`): a long thread's words are most of
   * what its turns weigh, and the page parsed them while it started (n6yb4hcs).
   */
  turnsWords: Schema.Boolean,
  /** The Messages list opened, a hand reached the rail, or the page settled (`wordsAfter`): the next whole read carries the words. */
  wordsWanted: Schema.Boolean,
  /**
   * The seq the messages after the loaded window are read from (`messages.list` `asc`), once a press on the rail's oldest
   * turns showed a page that is not the newest (`Back to the newest message` reads the newest page again); null while the
   * loaded window reaches the newest message, which is what every thread starts as.
   */
  later: Schema.NullOr(Schema.Number),
  /** The messages let go on either side of the window: scrolling back draws them without the server. */
  kept: KeptMessages,
  /**
   * A jump's page is drawn but its row is not scrolled to yet: the reader still stands at the page's end, which is no wish
   * to read on, so the page after it is asked for once the row is in view (`RevealSettled`).
   */
  landing: Schema.Boolean,
  /**
   * The `later` at which the way to the newest message stopped, as the newest page was read before a message that is known
   * by now: the reader is taken on with the next page, unless they scroll away or jump. Any other `later` ends it.
   */
  stoppedAt: Schema.NullOr(Schema.Number),
  /** The message a jump drew, until its reveal settled: the timeline puts it at its place as it draws it. `''` for none. */
  jumpedTo: Schema.String,
  /**
   * The page a reader waits for in the grey rows and that did not come: it failed (`reason`), or takes long (`reason`
   * empty). It counts while that page is still the next one (`cursor`), so the page landing ends it.
   */
  late: Schema.NullOr(PageLate),
  /** The pages asked for at either end and not here yet: each is asked again by itself until it lands (`WatchPage`). */
  asking: Schema.Struct({ earlier: Schema.NullOr(PageAsked), later: Schema.NullOr(PageAsked) }),
  /**
   * The watch on the thread's messages, which carries its newest page and every new one: how often it was opened again
   * after it failed, and why it failed while nothing came since (`reason`, empty when it reads).
   */
  watch: Schema.Struct({ tries: Schema.Number, restarts: Schema.Number, reason: Schema.String }),
  /**
   * The newest seq the thread is known to hold, for a window that stops before it (`later`): a message that arrives
   * meanwhile is not drawn, and the page that would close the gap has to reach it.
   */
  latest: Schema.Number,
  /** The newest seq known to have a row, for a window that stops before it: `latest` counts records nobody is shown too. */
  latestDrawn: Schema.Number,
  /**
   * The window is where the reader is, not where the open put it: pages far from them were let go (`message-window.ts`),
   * a jump landed, or the open's unread line was reached. The open moves it to that line no more.
   */
  trimmed: Schema.Boolean,
  /** The rows come from an event log that is gone (`readAgain`): they stay drawn until the newest page replaces them. */
  stale: Schema.Boolean,
  /**
   * The reader follows the newest message (`thread-panel-part.ts` `Scrolled`); false while they read further up. Their
   * rows then stay whatever a new connection says of the thread: the text on screen is never taken away.
   */
  following: Schema.Boolean,
  /**
   * The newest seq this tab drew of this thread before it opened it: the page kept from the last mount
   * (`RecentThread`), which `messages.watch` resumes from so a reopen asks only for what came after it. `0` on a thread
   * the page holds nothing of, which opens on the newest page instead.
   */
  since: Schema.Number,
  /** Find in thread: an open bar reads the whole thread, then matches over every message (`find-in-thread.ts`). */
  find: FindState,
  /**
   * Playback (`replay/player.ts`): the tab is a recording, not a live session. Its streams are read directly instead of
   * through `StreamOptions.linger`, which exists to survive a live tab collection's restarts.
   */
  replay: Schema.Boolean,
  /** The folder the new thread will run in (the composer's folder chip, `threads.create`'s `project`); `''` is the server's own. */
  project: Schema.String,
  /** The person's folder the new thread goes into once it is made (a folder's `+` in the thread list); `''` for none. */
  listFolder: Schema.String,
  start: Start,
  /** The last thread this page started on a paired server, until the next send; `null` otherwise. */
  elsewhere: Schema.NullOr(Elsewhere),
  /** Bumped when this thread got its folder (`threads.setProject`): its folder chip reads the thread again. */
  folderSet: Schema.Number,
  addProject: Schema.Literals(['', 'machine', 'folder']),
  adding: Schema.NullOr(AddFlow),
  /** What Add a machine… held when it was last dismissed: the next open restores it, a pairing clears it (owner round 37 #7). */
  machineDraft: AddMachineDraft,
  /** What Clone a repository… held when it was last dismissed; a clone clears it. */
  cloneDraft: CloneDraft,
  cloneHost: Schema.String,
  cloneParent: Schema.String,
  /**
   * A computer pairing in the background (the add-flow council, r37 #7): the Runs on chip says so while it runs, and a
   * refusal waits there with its words until the form opens again to show them under the fields.
   */
  connecting: Schema.NullOr(Schema.Struct({ name: Schema.String, failed: Schema.Boolean, error: Schema.String })),
  /**
   * A fleet machine NOTREcode is being started on for this thread (`fleet.hostConnect`), or did not start on: the chip and
   * the line under it say so. A send pressed meanwhile is `held`, and the draft stays a draft until it goes.
   */
  starting: Schema.NullOr(StartingMachine),
  /** The chosen machine is asked for the page's folder now: a send waits for the answer (`held`). */
  checkingFolder: Schema.Boolean,
  /** The folder the chosen machine does not have: the page says so, with Choose folder, until a folder is chosen. */
  folderMissing: Schema.String,
  /** Back from Add a machine…: the start bar opens Runs on again (`hostMenuOpened` remounts it), until the menu answers. */
  reopenHost: Schema.Boolean,
  hostMenuOpened: Schema.Number,
  /** What this page's person may do on the thread (`thread-rights.ts`); null offers every action. */
  rights: ThreadRights,
  /** The link to the machine a paired server's thread lives on (`@notrecode/paired-servers/fleet-link`); null for a thread of this server. */
  fleetLink: Schema.NullOr(FleetLink),
  /**
   * Replay mode (`@notrecode/threads/web/thread-replay`): the thread as it was at a playhead, read-only, with the scrubber in the
   * composer's place; null for the live thread.
   */
  scrub: Schema.NullOr(ThreadReplayState),
})
export type ThreadViewModel = typeof ThreadViewModel.Type

const Profile = Schema.Struct({ participant: Schema.String, ...AuthorProfile.fields })

export const ThreadViewMessage = UiSchema.TaggedEnum({
  UpdatedDraft: { value: Schema.String },
  /** A keystroke from the composer field: the field already holds it, so the facts do not echo it back. */
  ComposerTyped: { value: Schema.String },
  /** A queued message taken back to edit: its words and its files return to the composer (`ImageDraft.restore`). */
  RestoredQueued: { text: Schema.String, files: Schema.Array(Pending), place: Schema.NullOr(Schema.Int) },
  /** A whole saved draft (the prompt stash): its words and its files replace the message box and its attachments. */
  RestoredDraft: { text: Schema.String, files: Schema.Array(Pending) },
  /** The composer's Answering chip moved (`composerAnswers`): the send seat answers `as`, or sends when `''`. */
  GotAnswering: { as: Schema.String, to: Schema.optionalKey(Schema.Struct({ panel: Schema.String, question: Schema.String })) },
  /** ↑ / ↓ / Escape in the message box (`page.composer.recall`): an earlier message of the person's, or back to the empty draft. */
  Recalled: { step: RecallStep },
  /** The folder chip picked where the new thread runs (`page.composer.folder`); `''` is the server's own folder. */
  ChoseFolder: { project: Schema.String },
  /** The start bar's Works pick (`page.composer.where`): in the folder, or a new workspace from `base`. */
  ChoseWhere: { mode: StartMode, base: Schema.String },
  /** The start bar's Runs on pick (`page.composer.host`): `''` is this machine, else a paired server's name. */
  ChoseHost: { host: Schema.String },
  /** Clone a repository… or Add a machine… opened (`page.composer.clone`, `page.composer.machine.add`); `name` prefills the machine form when Runs on picked an unpaired host. */
  OpenedAdd: { flow: Schema.Literals(['clone', 'machine']), source: Schema.String, parent: Schema.String, name: Schema.optionalKey(Schema.String) },
  /** The add flow closed: `result` is the cloned folder or the paired machine's name, `''` when dismissed; `draft` what was left typed. */
  ClosedAdd: {
    result: Schema.String,
    machineDraft: Schema.optionalKey(AddMachineDraft),
    cloneDraft: Schema.optionalKey(CloneDraft),
    /** Back to the picker the flow came from (Runs on, the folder chip), instead of closed. */
    back: Schema.optionalKey(Schema.Boolean),
  },
  /** Add a machine…'s Connect: the form closes and `servers.add` runs in the background. */
  ConnectMachine: { name: Schema.String, url: Schema.String, code: Schema.String, token: Schema.String, draft: AddMachineDraft },
  ConnectedMachine: { name: Schema.String, error: Schema.String },
  /** A fleet machine without NOTREcode was picked (or Try again): start it there, then pick it. `host` is its worker id. */
  StartedHost: { host: Schema.String, name: Schema.String },
  /** NOTREcode answers on that machine under the paired name `server`, or it did not start: `error`, whole, for Details. */
  HostReady: { host: Schema.String, server: Schema.String, error: Schema.String },
  HostProgress: { host: Schema.String, words: Schema.String },
  CreatingWorkspace: { threadId: Schema.String, active: Schema.Boolean },
  StartingSlowly: { host: Schema.String },
  /** Cancel start: the call ends, and the server undoes what it began. */
  CancelledStart: {},
  ToggledStartDetails: {},
  /** The waiting send is taken back: its text stays in the box, and the start goes on. */
  Unheld: {},
  /** Whether the chosen machine can open the folder the page had chosen. */
  CheckedFolder: { host: Schema.String, project: Schema.String, reachable: Schema.Boolean },
  /** The start bar's Runs on menu answered (a pick or a close): it no longer reopens. */
  AnsweredHostMenu: {},
  /** The command a draft named was handed to the page. */
  RanTypedCommand: {},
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
  /** Where this browser's new threads start on was kept for the next page (`new-thread-route.ts`). */
  RouteRemembered: {},
  /** The thread's own agent profile was stored (`agent-loop.agent`), so a reload keeps it. */
  RoleKept: {},
  /** The thread started on a paired server: the page offers the link that opens it there. */
  StartedElsewhere: { host: Schema.String, threadId: Schema.String, link: Schema.String },
  /** A side chat shows its own messages only (`after`, the last one it shares), or the shared ones as well (`0`). */
  SharedHistory: { after: Schema.Number },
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
  /** The whole thread's turns (`threads.turns`), one light row each: what the rail and the Messages list draw. */
  ReceivedTurns: {
    threadId: Schema.String,
    asked: Schema.String,
    /** The seq the read started from: the held turns before it stay. */
    from: Schema.Number,
    /** Null when the read failed: the turns held stay. */
    turns: Schema.NullOr(Schema.Array(TurnSummary)),
    /** The server still works out older turns: the list is read whole again in a while. */
    partial: Schema.Boolean,
    /** Whether the read asked for the words: without, the turns are marks only. */
    words: Schema.Boolean,
  },
  /** Time to read an unfinished list again; `partial` is the read it followed, so only the newest wait counts. */
  TurnsDue: { threadId: Schema.String, partial: Schema.Number },
  /** Something shows the turns' words: the Messages list, a hand on the rail, or the page settled after its first read. */
  WantedWords: { threadId: Schema.String },
  /**
   * The page of messages around a place the window did not hold. It replaces the loaded window, so the reader lands there
   * without reading or drawing what lies between it and the newest message.
   */
  ReceivedAround: {
    threadId: Schema.String,
    opened: Schema.Number,
    /** What was asked for: a message's id, or `''` with the seq of a place. */
    messageId: Schema.String,
    seq: Schema.Number,
    messages: Schema.Array(ThreadMessageSchema),
    next: Schema.NullOr(Schema.Number),
  },
  /** The newest page, read again: `Back to the newest message` while the window sits on an older page. */
  ReceivedTail: { threadId: Schema.String, opened: Schema.Number, messages: Schema.Array(ThreadMessageSchema), next: Schema.NullOr(Schema.Number) },
  /** A turn pressed on the rail or in the Messages list: its row scrolled to and washed, or the page around it read first. */
  OpenedTurn: { seq: Schema.Number },
  /** `Back to the newest message` while an older page is loaded: the newest page is read again. */
  ReturnedToNewest: {},
  /** The reader nears the end of a window that stops before the newest message: the page after it is read. */
  ShowedLater: {},
  /** The reader's scroll rested: the pages and rows it held land now, in one step. */
  ScrollRested: {},
  /** The top reserve measured itself: its room left, its full height, one page's height, and whether a page just landed. */
  HistoryMeasured: {
    threadId: Schema.String,
    opened: Schema.Number,
    room: Schema.Number,
    capacity: Schema.Number,
    page: Schema.Number,
    landed: Schema.Boolean,
  },
  /** The reader scrolled away from the place of the newer messages: they no longer wait for the newest one. */
  LeftLater: {},
  /** A page of messages failed (`reason`), or is not there yet after a while (`reason` empty). */
  /** A page asked for failed: it is asked again when its watch ends. */
  PageFailed: { threadId: Schema.String, opened: Schema.Number, late: PageLate },
  /** The watch on one ask ended: a page still not here says so and is asked for again. */
  PageWasLate: { threadId: Schema.String, asked: PageAsked, connected: Schema.Boolean },
  /** The watch on the page around a jump's message ended (`WatchPlace`): a jump that still waits says so and asks again. */
  PlaceWasLate: {
    threadId: Schema.String,
    opened: Schema.Number,
    messageId: Schema.String,
    seq: Schema.Number,
    tries: Schema.Number,
    connected: Schema.Boolean,
  },
  /** The watch on the messages ended with an error: it is opened again when `WaitForWatch` ends. */
  WatchFailed: { threadId: Schema.String, opened: Schema.Number, reason: Schema.String },
  /** The wait after a failed watch is over (`restarts`: the watch that failed), or Retry was pressed. */
  WatchedAgain: { threadId: Schema.String, opened: Schema.Number, restarts: Schema.Number },
  /** An ask without an answer was given up: a newer one runs. */
  PageAskEnded: {},
  /** Retry pressed over the grey rows that page left. */
  RetriedPage: { edge: PageEdge },
  ReceivedLater: {
    threadId: Schema.String,
    opened: Schema.Number,
    /** The `later` the read was asked from. */
    cursor: Schema.Number,
    messages: Schema.Array(ThreadMessageSchema),
    next: Schema.NullOr(Schema.Number),
  },
  /** Which loaded messages lie far from the pane (`MessageWindow.edges`): they are let go, and read again when neared. */
  MeasuredWindow: { threadId: Schema.String, opened: Schema.Number, from: Schema.NullOr(Schema.String), until: Schema.NullOr(Schema.String) },
  /** The reader came back to the newest message: what they scrolled through is let go. */
  ReachedNewest: {},
  LandedOnNewest: {},
  /**
   * Messages the page held cut (`dropped`), read again from `seq` on: the person opened or copied one, or searches them.
   * Carries the open it was asked under, so an answer for a tab that moved on is dropped.
   */
  ReceivedWhole: { threadId: Schema.String, opened: Schema.Number, seq: Schema.Number, messages: Schema.Array(ThreadMessageSchema) },
  /** Copy pressed on a message the page holds cut: it is read whole, and the timeline copies it once it is here. */
  NeededWhole: { messageId: Schema.String },
  /** The answers the pages of `threadId` held were dropped: the next read of any of them asks the server. */
  InvalidatedMessages: { threadId: Schema.String },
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
  SentByOther: { participant: Schema.String, at: Schema.Number, queuing: Schema.optionalKey(Schema.String) },
  /** The held steer's line is drawn, dated by the page's clock. */
  RaisedGuard: { now: Schema.Number },
  /** ⌘/Ctrl+Enter or the lightning button while a turn runs: interrupt it and send at once. */
  SubmittedNow: {},
  /** Cmd/Ctrl went down or up over the composer: the seat previews steering instead of queueing. */
  ModifierHeld: { held: Schema.Boolean },
  /** Alt+Enter or the queue button while a turn runs: send the draft as the next turn once this one completes. */
  SubmittedQueue: {},
  /** The server holds the entry: it waits in the queue, or went at once when the turn had ended. */
  QueuedMessage: { threadId: Schema.String, id: Schema.String },
  /** The server refused the entry: its words and files come back to the composer. */
  QueueFailed: { threadId: Schema.String, id: Schema.String, message: Schema.String },
  /** The connection ended before the answer: the entry may have arrived, so its row says it is not confirmed. */
  QueueUnanswered: { threadId: Schema.String, id: Schema.String, message: Schema.String },
  /** Whether an entry nobody confirmed reached the server (`agent.queue.find`); `unknown` when it did not say. */
  QueueLooked: { threadId: Schema.String, id: Schema.String, state: Schema.Literals(['queued', 'posted', 'missing', 'unknown']) },
  /** Another tab of this browser queued a message on the thread, or let go of one. */
  QueueOutboxChanged: { threadId: Schema.String },
  /** An unconfirmed row's Send again: the same message under the same id, once the server said it does not have it. */
  QueuedAgain: { id: Schema.String },
  /** A message the server has not confirmed goes back into the composer (Edit), or away (Delete). */
  TookBack: { id: Schema.String },
  DiscardedQueued: { id: Schema.String },
  /** What the server said of a waiting message taken back or deleted: it is gone, already sent, or no answer. */
  QueueWithdrawn: { threadId: Schema.String, id: Schema.String, state: Schema.Literals(['gone', 'posted', 'unknown']) },
  /** The connection went before the server confirmed the message sent under `key`. */
  SendUnanswered: { key: Schema.String },
  /** The server has `done` of the `total` files of the message sent under `key`; the message goes once it has them all. */
  Uploading: { key: Schema.String, done: Schema.Int, total: Schema.Int },
  /** The page's connection, heard while a message with files is on its way. */
  UploadLink: { offline: Schema.Boolean },
  /** That message has waited `unconfirmedAfter` for its answer. */
  SendLate: { key: Schema.String },
  /** The queue card read the stored queue again: the entries it now shows, or that went out at once, stop being pending. */
  ReadQueue: { grouped: Schema.optionalKey(Schema.Boolean), ids: Schema.Array(Schema.String), sendable: Schema.Number },
  /** The `web.*` settings the view follows (`preferences`) now, and after every settings change from any client. */
  ReceivedPreferences: {
    foldsOpen: Schema.Boolean,
    busyEnter: Schema.Literals(['queue', 'steer']),
    composerPlaceholder: Schema.String,
    replyPlaceholder: Schema.String,
    tintOwnMessages: Schema.Boolean,
    afterSend: AfterSend,
    fontSize: Schema.Number,
    forceStopAfterMillis: Schema.Number,
    threadMarks: ThreadMarks,
    recentThreads: Schema.Number,
    threadMarksPlace: ThreadMarksPlace,
  },
  ReceivedSeen: { thread: Schema.String, seq: Schema.Number, at: Schema.NullOr(Schema.Number) },
  /** The gallery: an image opened (a thumbnail, `page.thread.image.open`), the next or previous one, or closed. */
  OpenedImage: { uri: Schema.String },
  /** A queued message's "N images" (its row in the queue): the gallery opens on its first picture. */
  OpenedQueuedImages: { images: Schema.Array(Schema.Struct({ uri: Schema.String, name: Schema.String })) },
  SteppedImage: { delta: Schema.Number },
  ClosedImage: {},
  /** A right click on an image (a thumbnail, an image a message names, the gallery's): its menu opens at the pointer. */
  OpenedImageMenu: { uri: Schema.String, x: Schema.Number, y: Schema.Number },
  ClosedImageMenu: {},
  /** An image menu's entry, or `page.thread.image.copy|download|reveal`: the image `uri` copied, saved or shown in Finder. */
  ActedOnImage: { uri: Schema.String, action: ImageAction },
  /** An image action was refused (an image that could not be read, no clipboard): its notice stays until the next one. */
  ImageActionFailed: { message: Schema.String },
  /** The page went out of view, or another tab of its group covered it, at `at` (epoch ms): it reports nothing and its place stops following until it returns. */
  Left: { at: Schema.Number },
  /** The page came back into view at `at`: what arrived while it was hidden or covered is read now. */
  Returned: { at: Schema.Number },
  Saw: { seq: Schema.Number },
  /** A `threads.see` that did not land (the server restarting, a handoff): the place keeps following, the next report catches up. */
  SeeFailed: {},
  /** The server's place for this reader, read again after a long absence: another tab or device may have read on. */
  ReceivedPlace: { thread: Schema.String, seq: Schema.Number },
  /** `posted`: the create already posted `text` as the first message. */
  CreatedThread: {
    threadId: Schema.String,
    title: Schema.String,
    text: Schema.String,
    correlationId: Schema.String,
    posted: Schema.Boolean,
    setup: Schema.optionalKey(WorkspaceSetup),
  },
  /** The server holds the message, at `seq` (absent when the thread's creation posted it); its turn has not started yet. */
  PostedMessage: { key: Schema.String, seq: Schema.optionalKey(Schema.Number) },
  /** `eventsFrom`: the bus offset the turn's events begin after, when the runtime says it (`agent.run`). */
  StartedRun: { runId: Schema.String, eventsFrom: Schema.optionalKey(Schema.Int) },
  Steered: { runId: Schema.String, delivered: Schema.String, messageId: Schema.String, mode: SteerMode },
  ReceivedMessages: { event: MessagesEvent },
  /** `cursor` is where the event stands in `agent.events`; an event no stream delivered (a test's, a replay's) has none. */
  ReceivedAgentEvent: { event: AgentEvent, cursor: Schema.optionalKey(Schema.Int) },
  /** The server's event log began again (it restarted, or its home was restored); its events follow after `cursor`. */
  RestartedAgentEvents: { cursor: Schema.Int },
  ReceivedContext: {
    me: Schema.String,
    agentId: Schema.String,
    model: Schema.String,
    agents: Schema.Record(Schema.String, Schema.String),
    profiles: Schema.Array(Schema.String),
  },
  /** `participants.resolve` answered for the authors the timeline had no profile for. */
  ReceivedNames: { profiles: Schema.Array(Profile) },
  /** An author's profile picture arrived, or could not be read (`url: ''`). */
  ReceivedPicture: { hash: Schema.String, url: Schema.String },
  /** A person the timeline names may have a new picture (`ProfilePictures.changes`, M44): read their profiles again. */
  ProfilesChanged: {},
  /**
   * The thread's most recent run, read when the view opens (a reload shows the run state it ended in). `active`: it is
   * still queued, running or parked on a person, so the thread is working (Stop, the working line) until it settles.
   */
  ReceivedLastRun: { runId: Schema.String, active: Schema.Boolean, agent: Schema.String, model: Schema.String },
  /**
   * `why` it was read: the thread `opened`; it `moved` to another model by itself, which never replaces a pick made here;
   * or its own route was `written` (`page.models.effort`, the CLI, another tab), which wins over a pick here.
   */
  ReceivedModelRoute: { thread: Schema.String, route: ThreadModelRoute, accountName: Schema.String, runtime: Schema.String, why: RouteReadFor },
  /**
   * The composer's model seat kept a pick for this thread (`picker.applied`): an existing thread's route is written first
   * (`models.route.set`) and a new one takes it with its first message, so the panel — not the shell — shows it.
   */
  RoutePicked: { agent: Schema.String, model: Schema.String, account: Schema.String, accountName: Schema.String, effort: Schema.String },
  /**
   * What this browser's new threads start on (`composerSeat.newThread`, kept by `new-thread-route.ts`): a new thread with
   * no pick of its own starts there, so a model picked in another thread comes pre-picked here.
   */
  RememberedRoute: { route: Schema.NullOr(ComposerRouteSchema) },
  /**
   * Use for new threads saved what threads with no pick of their own start on (`NewThreadRouteForgotten`): the model this
   * browser kept for its new threads gives way, so the next one starts on the installation's route.
   */
  ForgotNewThreadRoute: {},
  /**
   * The composer's agent select picked a profile (`page.picker.agent`), `''` for the default one: the default profile is
   * no role of its own, so the pick that names it is `''` (one representation, as `roleOf` reads the stored one).
   */
  PickedAgent: { agent: Schema.String },
  /** `threads.access` answered for the open thread: the rights it names, null on a server without the members plugin. */
  ReceivedAccess: { thread: Schema.String, rights: ThreadRights },
  /** `web.servers` answered for the machine the open fleet thread lives on. */
  ReceivedFleetLink: { thread: Schema.String, link: Schema.NullOr(FleetLink) },
  /** `agents.ofThread` answered for the open thread: its agent's id and name (`''` when it has none). */
  ReceivedThreadAgent: { thread: Schema.String, id: Schema.String, name: Schema.String },
  /** `threads.facts` answered for the open thread: the work of the CLI subagent it mirrors, if any. */
  ReceivedMirroredWork: { thread: Schema.String, work: Schema.NullOr(MirroredWork) },
  /**
   * `threads.facts` answered for the open thread: how many background CLI jobs its latest run still waits on, and whether
   * a turn runs. A tab off screen follows no `agent.events`, so this is how it hears that a turn began.
   */
  ReceivedBackgroundJobs: { thread: Schema.String, jobs: Schema.Number, reason: Schema.String, working: Schema.Boolean },
  /** The thread's newest turn, read because its facts say one runs that this view does not follow (`FindTurn`). */
  FoundTurn: { thread: Schema.String, runId: Schema.String, active: Schema.Boolean },
  /** `runs.watch` saw the followed run reach a terminal state: the turn is over whatever runtime ran it. */
  RunSettled: { runId: Schema.String },
  /** The failed run was retried (`runs.retry`): it works again under the same id. */
  Retried: { runId: Schema.String },
  SetWorkFolds: { open: Schema.Boolean },
  ToggledTool: { callId: Schema.String },
  /** A queued steering message's Send now, from the timeline: take it now, without waiting for the command the turn is in. */
  /** `all`: Send all asks for its first message, so a turn that reads it at its next step refused nothing. */
  DeliverSteer: { messageId: Schema.String, all: Schema.optionalKey(Schema.Literal(true)) },
  /** A queued message's Send now, from its row above the composer: the row says it goes before the server answers. */
  SentQueued: { id: Schema.String },
  /** That send's answer: `posted` is the message the running turn now holds, `sent` false when nothing went. */
  QueuedSent: { id: Schema.String, sent: Schema.Boolean, posted: Schema.NullOr(Schema.String) },
  /** Send all, from the queue card, its shortcut or the palette: every waiting row says it goes before the server answers. */
  SentAllQueued: { mode: Schema.optionalKey(Schema.Literals(['next', 'split'])) },
  GroupChanged: { threadId: Schema.String, error: Schema.String },
  /** That send's answer: the rows that went, with the posted message the running turn holds, and the first that did not. */
  AllQueuedSent: {
    sent: Schema.Array(Schema.Struct({ id: Schema.String, posted: Schema.NullOr(Schema.String) })),
    stopped: Schema.NullOr(Schema.Struct({ id: Schema.String, reason: Schema.String })),
    error: Schema.String,
  },
  /** Send all has no answer yet: its rows say what they wait for. */
  SendAllSlow: {},
  /** "Ran 3 commands" pressed: the group holding the call `callId` opens, or closes with every call open in it. */
  ToggledCalls: { callId: Schema.String },
  /** A group's line pressed: the call opens to its whole row, scrolled into view in `root` and washed for a moment. */
  RevealedTool: { callId: Schema.String, root: Schema.String },
  /** `page.timeline.message.reveal` (the Media viewer's Jump to message): the message scrolled into view and washed. */
  RevealedMessage: { messageId: Schema.String, root: Schema.String, seq: Schema.optionalKey(Schema.Number) },
  /** "Your last message": the newest message this person sent, wherever it is in the thread. */
  RevealedOwn: { root: Schema.String },
  /** The pane puts a reader back at this message, or (null) the reader moved on before it was there. */
  RestoredPlace: { messageId: Schema.NullOr(Schema.String) },
  /** `page.timeline.turn.reveal` (the composer stack's subagent link): what plugins draw under a turn, scrolled into view. */
  RevealedTurn: { runId: Schema.String, root: Schema.String },
  /**
   * Find in thread: open it over this thread (`query` and `tools` as the bar would start). `place` is where the reader
   * stood when it opened (`null` at the newest message), so closing with no current match puts them back.
   */
  FindOpened: {
    query: Schema.optionalKey(Schema.String),
    kinds: Schema.optionalKey(Schema.Array(FindKind)),
    place: Schema.optionalKey(Schema.NullOr(ReadingPlace)),
  },
  FindClosed: {},
  /** The find field's text, searched as it is typed. */
  FindTyped: { value: Schema.String },
  /** Enter (older) or Shift+Enter (newer): the next match, wrapping at both ends. */
  FindStepped: { direction: Schema.Literals(['older', 'newer']) },
  /** The find bar's segmented scope: `all` selects every kind (`user`, `agent`, `tools`), a kind toggles itself. */
  FindScoped: { kind: Schema.Literals(['all', 'user', 'agent', 'tools']) },
  /** `messages.find` answered one part of the bar's question: its hits, newest first, and where going on continues. */
  FoundMessages: {
    threadId: Schema.String,
    opened: Schema.Number,
    query: Schema.String,
    kinds: Schema.Array(FindKind),
    part: FindPart,
    before: Schema.optionalKey(Schema.Number),
    after: Schema.optionalKey(Schema.Number),
    found: Schema.Array(FindHit),
    newest: Schema.Number,
    searchedTo: Schema.NullOr(Schema.Number),
    toolsHidden: Schema.Boolean,
  },
  /** `messages.find` did not answer: the bar says so and keeps its local matches. */
  FindMessagesFailed: {
    threadId: Schema.String,
    opened: Schema.Number,
    query: Schema.String,
    kinds: Schema.Array(FindKind),
    part: FindPart,
    before: Schema.optionalKey(Schema.Number),
    after: Schema.optionalKey(Schema.Number),
    message: Schema.String,
  },
  /** The bar's note pressed: ask the next older slice of tool calls. */
  FindMoreTools: {},
  /** Try again after a failed request. */
  FindRetried: {},
  /** The reader's place was put back (the bar closed). */
  FindRestored: {},
  /** The revealed row was drawn, or it never was (the call left the window). */
  RevealSettled: { found: Schema.Boolean },
  /** Replay mode: open, load, seek, play, follow, close (`@notrecode/threads/web/thread-replay`). */
  Replay: { event: ThreadReplayEvent },
  Interrupt: {},
  /** Force stop: the turn ran on past Stop, so it is taken from its drive and cancelled now (`agent.interrupt` `force`). */
  ForceStop: {},
  /** `agent.interrupt` answered with the run's state: `running` when the turn has not reached a step boundary yet. */
  Interrupted: { runId: Schema.String, state: Schema.String },
  /** The Stop (or, with `force`, the Force stop) never took: the turn runs on and its button can be pressed again. */
  StopFailed: { runId: Schema.String, force: Schema.Boolean, message: Schema.String, tag: Schema.String },
  /** A stopped turn still runs `forceStopAfterMillis` after Stop: Stop becomes Force stop. */
  StopOverdue: { runId: Schema.String },
  NamedBackground: { runId: Schema.String, also: Schema.NullOr(Schema.String) },
  SteerFailed: { message: Schema.String, text: Schema.optionalKey(Schema.String) },
  /** A queued steering message was taken now: its delivery flips the bubble itself, on `agent.events`. */
  SteerTaken: {},
  /** Send now has no answer yet: the row says why and what happens next. */
  SteerSlow: { messageId: Schema.String },
  /** Send all sent it and nothing takes it sooner: the turn reads it at its next step, or when it ends. */
  SteerWaits: { messageId: Schema.String, readAt: Schema.Literals(['step-end', 'turn-end']) },
  /** Send now did not send it: the message keeps its place in the queue and its row says the reason. */
  SteerRefused: { messageId: Schema.String, reason: Schema.String },
  SendFailed: { message: Schema.String, tag: Schema.String, posted: Schema.Boolean },
  Failed: { message: Schema.String, tag: Schema.optionalKey(Schema.String) },
  /** The watch of this thread was refused because the server holds none at its id. */
  FoundNoThread: { threadId: Schema.String },
  PickFiles: {},
  /** `byPerson` marks a pick or a paste: only those may go to the answer the message box writes, never a page command's files. */
  GotFiles: { files: Schema.Array(PickedFile), byPerson: Schema.optionalKey(Schema.Boolean) },
  /**
   * A message copied from this app was pasted into the composer: the words are already in the draft (the field inserts
   * them), and its files are read back into the tray as the copied message names them.
   */
  PastedCopy: { message: CopiedMessage },
  DeviceDraft: { key: Schema.String, id: Schema.String, pending: Schema.Array(Pending), notice: Schema.String },
  AddedFiles: {
    /** The read these files came from (`arriving`); absent for files a copied message brought back. */
    read: Schema.optionalKey(Schema.Number),
    ...readBack,
    /** The files came back from a copied message rather than from a pick or a paste: a missing one has another fix. */
    restored: Schema.optionalKey(Schema.Boolean),
  },
  /** The read of picked, dropped or pasted files failed outright: the composer says why and stops waiting for it. */
  FilesFailed: { message: Schema.String, read: Schema.optionalKey(Schema.Number) },
  RemovedFile: { index: Schema.Number },
  /** A file taken out of the tray before it was read. */
  RemovedArriving: { file: PickedFile },
  OpenedImageRef: { imageRef: Schema.String },
  LoadedThumb: { uri: Schema.String, dataUrl: Schema.String },
  /** An image at full size, read for the gallery (`''`, `'ahead'`) or for the Copy or Download that waited on it. */
  LoadedFull: { uri: Schema.String, dataUrl: Schema.String, after: Schema.Literals(['', 'ahead', 'copy', 'download']) },
  /** The browser has a picture the reader may look at next, or could not get it: its draw asks again. */
  FetchedAhead: { uri: Schema.String },
  /** An image a message names came within a screen of the reader, or left. */
  NearedImage: { uri: Schema.String, near: Schema.Boolean },
  /** An image a message names was hovered or focused: read it for its preview if it is not yet. */
  PreviewedImage: { uri: Schema.String },
  /** The images the messages name, read as the gallery opens on `open`. */
  ReceivedNamedImages: { images: Schema.Array(NamedImage), open: Schema.String },
  /** The paths new messages show in place (`![](path)`) with no copy beside them: read now, since they are drawn now. */
  ReceivedEmbeds: { uris: Schema.Array(Schema.String) },
  /** An image a message names could not be read (outside the workspace, missing, too large). */
  UnreadableImage: { uri: Schema.String, reason: Schema.String },
  /** An `artifact:` link a message names is a stored file that is not a picture: it is drawn as a file to open. */
  FoundFile: { uri: Schema.String, file: LinkedFile },
  /** Try again on a picture that is not shown: it is read once more, whatever refused it before. */
  RetriedImage: { uri: Schema.String },
  /** The named image paths the server says cannot be read, checked in one call when their messages arrived. */
  CheckedNamedImages: { unreadable: Schema.Array(Schema.Struct({ uri: Schema.String, reason: Schema.String })) },
  /** A drawn picture did not load from `src`: past its read handle's expiry it is read again, else it is unreadable. */
  BrokeImage: { uri: Schema.String, src: Schema.String },
  /** A plugin's item in the timeline (a revision chip) asked for a panel: the thread panel passes it to the shell. */
  OpenedPanel: { kind: Schema.String, params: Schema.Record(Schema.String, Schema.String) },
  /** An item of the composer's attachment row now holds `count` things a message carries without words. */
  ChangedSendable: { threadId: Schema.String, item: Schema.String, ids: Schema.Array(Schema.String) },
  /** A composer item of the new thread drafted a thread setting; `null` drops it. A thread that exists ignores it. */
  DraftedSetting: { key: Schema.String, value: Schema.NullOr(Schema.String) },
  /** `/` on an empty draft: the command list, the same one the Commands chip and ⌘K open. */
})
export type ThreadViewMessage = typeof ThreadViewMessage.Type

/** What the thread view tells the thread panel: a new turn started, or a thread was created. */
export type ThreadViewOut =
  | { readonly _tag: 'StartedRun'; readonly runId: string }
  | { readonly _tag: 'ThreadCreated'; readonly threadId: string }
  | { readonly _tag: 'OpenPanel'; readonly kind: string; readonly params: Record.ReadonlyRecord<string, string> }

const idleStep: LiveStep = { runId: '', step: 0, text: '', reasoning: '', calls: [] }

const failed = (error: unknown) => {
  const said = explainError(error)
  return Effect.succeed(ThreadViewMessage.Failed({ message: said.text, tag: said.tag }))
}

/** A read of messages that failed is asked twice more by itself, before the reader is told. */
const askAgain = { times: 2, schedule: Schedule.exponential('500 millis') } as const

/** How long grey rows stay silent about the page they wait for. */
const lateAfter = Duration.seconds(8)
/** The longest wait between two asks for the same page. */
const askAtMost = Duration.minutes(1)

/** How long the `tries`-th ask for a page is alone before the next one: 8 seconds, then twice as long each time, up to a minute. */
const askWait = (tries: number) => Duration.min(Duration.times(lateAfter, 2 ** Math.min(tries - 1, 6)), askAtMost)

/**
 * An ask for a page ends without an answer once the ask after the next one starts. A server that is slow, not silent,
 * still gets to answer the one before, and no more than two are ever under way for one page.
 */
const askLife = (tries: number) => Duration.sum(askWait(tries), askWait(tries + 1))

class LoadContext extends Command.Service<LoadContext>()('LoadContext', { args: {}, success: ThreadViewMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        agentReads
          .of()
          .agents(client, {})
          .pipe(
            Effect.orElseSucceed(() => []),
            Effect.map(agents => {
              const agent = agents.find(candidate => candidate.isDefault) ?? agents[0]
              return ThreadViewMessage.ReceivedContext({
                me: client.participant.id,
                // A page that may not list the agents (an invited guest) names none, so the server runs the thread's own.
                agentId: agent?.id ?? '',
                model: agent?.model ?? '',
                agents: Object.fromEntries(agents.flatMap(each => (each.name === undefined || each.name === '' ? [] : [[each.id, each.name] as const]))),
                profiles: agents.flatMap(each => (each.external === true || each.harness != null ? [] : [each.id])),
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
        client.invokeById('participants.resolve', { ids }, { readOnly: true }).pipe(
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

/** One author's profile picture, by its hash: `participants.avatar`'s bytes as a `data:` URL, `''` when it cannot be read. */
class LoadPicture extends Command.Service<LoadPicture>()('LoadPicture', { args: { hash: Schema.String }, success: ThreadViewMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ hash }) =>
        // A picture is named by its content hash, so this tab reads each one once and keeps it.
        client.invokeById('participants.avatar', { hash }, { readOnly: true, keep: true }).pipe(
          Effect.flatMap(answer => Effect.fromOption(decodePicture(answer))),
          Effect.map(bytes => ThreadViewMessage.ReceivedPicture({ hash, url: `data:${bytes.mediaType};base64,${bytes.base64}` })),
          // A picture that cannot be read leaves the initials: the author line never waits on it.
          Effect.orElseSucceed(() => ThreadViewMessage.ReceivedPicture({ hash, url: '' })),
        )
    }),
  )
}
/** A page of a thread's messages is asked for once, and read from the client until that thread's events drop it. */
const messagesOnce = { keep: true } as const
/** Such a page beside the window, which a jump ends at once (`giveWay`). */
const pageOnce = { ...messagesOnce, letGo: true } as const

/** Every ask after the first is a new one: sharing the read in flight would wait on the very one that does not answer. */
const pageRead = (tries: number) => (tries > 1 ? { correlationId: Intent.fresh() } : pageOnce)

/** Ends an ask nobody answered (`askLife`), so a lost answer holds nothing for the page's life. */
const endsWithoutAnswer =
  (tries: number) =>
  <E, R>(ask: Effect.Effect<ThreadViewMessage, E, R>) =>
    ask.pipe(Effect.timeoutOrElse({ duration: askLife(tries), orElse: () => Effect.succeed(ThreadViewMessage.PageAskEnded()) }))

const pageFailed = (page: { threadId: string; opened: number; edge: typeof PageEdge.Type; cursor: number; error: unknown }) =>
  Effect.succeed(
    ThreadViewMessage.PageFailed({
      threadId: page.threadId,
      opened: page.opened,
      late: { edge: page.edge, cursor: page.cursor, reason: explainError(page.error).text, waitsFor: 'server' },
    }),
  )

/**
 * The page before the oldest loaded message. A bounded open carries `earlier` (the snapshot's oldest seq); this reads one
 * page below it, so a thread longer than the first page is walked back one frame at a time instead of arriving whole.
 * `opened` is the open that asked (`ThreadViewModel.opened`): the answer is only this view's while that open is current.
 *
 * Every page a view reads is asked for once (`keep`): a page is immutable, so a frame drawn again, a seek or a second
 * view of the same thread is answered from the client, never the server. A thread's message events drop its pages
 * (`InvalidateMessages`), which is what makes the next read a fresh one.
 */
class LoadEarlier extends Command.Service<LoadEarlier>()('LoadEarlier', {
  args: { threadId: Schema.String, cursor: Schema.Number, opened: Schema.Number, tries: Schema.Number },
  success: ThreadViewMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ threadId, cursor, opened, tries }) =>
        client.invoke(messagesList, { thread: threadId, order: 'desc', cursor, limit: timelinePage, view: 'page' }, pageRead(tries)).pipe(
          Effect.retry(askAgain),
          Effect.map(page => ThreadViewMessage.ReceivedEarlier({ threadId, opened, cursor, messages: [...page.messages], next: page.next })),
          Effect.catch(error => pageFailed({ threadId, opened, edge: 'earlier', cursor, error })),
          endsWithoutAnswer(tries),
        )
    }),
  )
}

/** The find bar's code (`find-steps.ts`), set once `LoadFind` has loaded it: undefined until the bar is first opened. */
let findCode: typeof FindSteps | undefined

const findStepsCode = pageCode(() => import('./find-steps.ts'))
const findBarCode = pageCode(() => import('./find-bar-component.ts'))

/** The bar's rules and cases, and the bar's view: both load off the thread's first page, together, on the first open. */
const loadFindCode = Effect.all([findStepsCode, findBarCode], { concurrency: 'unbounded' }).pipe(
  Effect.map(([steps]) => {
    findCode = steps.FindSteps
  }),
)

/** Loads the bar's code, then hands back the message that asked for it, so the bar applies it once the code is there. */
const LoadFind = Command.make('LoadFind', { args: { message: ThreadViewMessage } }, ({ message }) => loadFindCode.pipe(Effect.as(message)))

/**
 * One part of the bar's question to the server (`messages.find`): the messages' own text and the tool calls are two
 * questions, so tool calls go older only on a press with their own cursor. The question and its answer are
 * `find-steps.ts`'s; this command runs them. A new key, scope, close or thread interrupts it (`Command.interrupt(FindMessages)`).
 */
class FindMessages extends Command.Service<FindMessages>()('FindMessages', {
  args: {
    threadId: Schema.String,
    opened: Schema.Number,
    query: Schema.String,
    kinds: Schema.Array(FindKind),
    part: FindPart,
    before: Schema.optionalKey(Schema.Number),
    after: Schema.optionalKey(Schema.Number),
  },
  group: ['part'],
  success: ThreadViewMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return args => findStepsCode.pipe(Effect.flatMap(code => code.FindSteps.messages(client, args)))
    }),
  )
}

/**
 * Every turn of the thread, one light row each (`threads.turns`): a few hundred short rows whatever the thread's length,
 * without a message body. A rail built from this covers the thread's first turn while the page holds only its newest page,
 * which a rail built from the loaded messages could not (`turn-rail-component.ts`).
 */
class LoadTurns extends Command.Service<LoadTurns>()('LoadTurns', {
  args: { threadId: Schema.String, asked: Schema.String, from: Schema.Number, words: Schema.Boolean },
  success: ThreadViewMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ threadId, asked: key, from, words }) =>
        client.invoke(threadsTurns, { thread: threadId, from, words }).pipe(
          Effect.map(answer =>
            ThreadViewMessage.ReceivedTurns({ threadId, asked: key, from, turns: [...answer.turns], partial: answer.missingBefore !== undefined, words }),
          ),
          // A rail that cannot read its turns draws no marks; the thread itself reads and answers as before.
          Effect.catch(() => Effect.succeed(ThreadViewMessage.ReceivedTurns({ threadId, asked: key, from, turns: null, partial: false, words }))),
        )
    }),
  )
}

/**
 * How long after the marks answered the words are read when nothing asked for them sooner: the page has drawn its first
 * screen by then (1 to 3.5 s after the connection in the second-tab measurements of 2026-12-24), so the larger read and
 * its parse stay off the start.
 */
const wordsAfter = Duration.seconds(2)

/** The read of the words, once the page settled: a Messages list or a hand on the rail asks sooner. */
class AwaitWords extends Command.Service<AwaitWords>()('AwaitWords', {
  args: { threadId: Schema.String },
  success: ThreadViewMessage,
}) {
  static readonly layer = this.toLayer(Effect.succeed(({ threadId }) => Effect.delay(Effect.succeed(ThreadViewMessage.WantedWords({ threadId })), wordsAfter)))
}

/** The wait before an unfinished list is read again: a second longer each time, ten at most. */
class AwaitTurns extends Command.Service<AwaitTurns>()('AwaitTurns', {
  args: { threadId: Schema.String, partial: Schema.Number },
  success: ThreadViewMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.succeed(({ threadId, partial }) => Effect.delay(Effect.succeed(ThreadViewMessage.TurnsDue({ threadId, partial })), Math.min(partial, 10) * 1000)),
  )
}

/**
 * What one jump to a message reads: about three screens of a desktop on each side of it, whatever number of messages that
 * is, as a page of `timelinePage` was often less than one screen once an agent's work had folded, and the reader saw grey
 * right under the message they went to (2026-12-24). In the owner's longest thread half of such reads weigh about 200 kB
 * before compression; `maxBytes` ends the heavy ones.
 */
const jumpPage = { limit: windowLimit, lines: 120, maxBytes: 300_000 } as const

/**
 * The page around a place the window does not hold: one read however far back it sits (Slack's and Discord's jump to a
 * date), never the history in between. A message is named by its id, a place (a fork point, the reader's unread line) by
 * its seq. `opened` is the open that asked: an answer for a tab that moved on draws nothing.
 */
class LoadAround extends Command.Service<LoadAround>()('LoadAround', {
  args: { threadId: Schema.String, opened: Schema.Number, messageId: Schema.String, seq: Schema.Number, tries: Schema.Number },
  success: ThreadViewMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ threadId, opened, messageId, seq, tries }) =>
        client
          .invoke(
            messagesList,
            {
              thread: threadId,
              order: 'asc',
              ...(messageId === '' ? { aroundSeq: seq } : { around: messageId }),
              ...jumpPage,
              view: 'page',
            },
            pageRead(tries),
          )
          .pipe(
            Effect.retry(askAgain),
            Effect.map(page => ThreadViewMessage.ReceivedAround({ threadId, opened, messageId, seq, messages: [...page.messages], next: page.next })),
            Effect.catch(failed),
            endsWithoutAnswer(tries),
          )
    }),
  )
}

/**
 * Waits for one ask's turn to be over (`askWait`): the page landing first makes it say nothing. It reads whether the page
 * is connected then, because a page that waits for the connection is not the server's to answer.
 */
class WatchPage extends Command.Service<WatchPage>()('WatchPage', { args: { threadId: Schema.String, asked: PageAsked }, success: ThreadViewMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ threadId, asked }) =>
        Effect.sleep(askWait(asked.tries)).pipe(
          Effect.andThen(Stream.runHead(client.status)),
          Effect.map(status => ThreadViewMessage.PageWasLate({ threadId, asked, connected: Option.getOrUndefined(status) === 'connected' })),
        )
    }),
  )
}

/** The page after the loaded window, for a reader coming back down to the newest message. */
class LoadLater extends Command.Service<LoadLater>()('LoadLater', {
  args: { threadId: Schema.String, opened: Schema.Number, cursor: Schema.Number, tries: Schema.Number },
  success: ThreadViewMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ threadId, opened, cursor, tries }) =>
        client.invoke(messagesList, { thread: threadId, order: 'asc', cursor, limit: timelinePage, view: 'page' }, pageRead(tries)).pipe(
          Effect.retry(askAgain),
          Effect.map(page => ThreadViewMessage.ReceivedLater({ threadId, opened, cursor, messages: [...page.messages], next: page.next })),
          Effect.catch(error => pageFailed({ threadId, opened, edge: 'later', cursor, error })),
          endsWithoutAnswer(tries),
        )
    }),
  )
}

/** Waits for one ask of a jump's page to be over, as `WatchPage` does for the pages at either end. */
class WatchPlace extends Command.Service<WatchPlace>()('WatchPlace', {
  args: { threadId: Schema.String, opened: Schema.Number, messageId: Schema.String, seq: Schema.Number, tries: Schema.Number },
  success: ThreadViewMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return place =>
        Effect.sleep(askWait(place.tries)).pipe(
          Effect.andThen(Stream.runHead(client.status)),
          Effect.map(status => ThreadViewMessage.PlaceWasLate({ ...place, connected: Option.getOrUndefined(status) === 'connected' })),
        )
    }),
  )
}

/** The wait between a watch on the messages that failed and the next one: as long as between two asks for a page. */
const WaitForWatch = Command.make(
  'WaitForWatch',
  { args: { threadId: Schema.String, opened: Schema.Number, restarts: Schema.Number, tries: Schema.Number } },
  ({ threadId, opened, restarts, tries }) => Effect.as(Effect.sleep(askWait(tries)), ThreadViewMessage.WatchedAgain({ threadId, opened, restarts })),
)

/**
 * The box a page command moves, or null when there is no page: a replay runs the view's commands without a DOM, and a
 * command that finds nothing to move still answers the message the recording holds.
 */
const boxOf = (id: string): HTMLElement | null => (typeof document === 'undefined' ? null : document.getElementById(id))

/** Reads which messages lie far from the pane, for the window that outgrew `windowLimit`. */
const MeasureWindow = Command.make(
  'MeasureWindow',
  { args: { threadId: Schema.String, opened: Schema.Number, scroller: Schema.String } },
  ({ threadId, opened, scroller }) =>
    Effect.sync(() => {
      const box = boxOf(scroller)
      const edges = box === null ? { from: null, until: null } : MessageWindow.edges(box)
      if (box !== null && (edges.from !== null || edges.until !== null)) MessageWindow.releaseFocus(box)
      return ThreadViewMessage.MeasuredWindow({ threadId, opened, ...edges })
    }),
)

/**
 * Puts the reader back at the place they had when the find bar opened: the newest message (following again), the saved
 * offset in the pane, or the saved message and its offset once its row is drawn.
 */
const RestoreFindPlace = Command.make('RestoreFindPlace', { args: { root: Schema.String, place: Schema.NullOr(ReadingPlace) } }, ({ root, place }) =>
  findStepsCode.pipe(Effect.flatMap(code => code.FindSteps.restorePlace({ root, place }))),
)

/** Runs the page command a sent `/<name> <words>` stands for, as a pick of its menu row does. */
const RunTypedCommand = Command.make('RunTypedCommand', { args: { command: PaletteCommand } }, ({ command }) =>
  Effect.sync(() => composerRequest({ _tag: 'RunPage', command })).pipe(Effect.as(ThreadViewMessage.RanTypedCommand())),
)

/**
 * The reversed box shows its end again, once the rows are drawn: the newest page replaced the window, or a jump that was
 * still landing took the reader away from it.
 */
const LandOnNewest = Command.make('LandOnNewest', { args: { scroller: Schema.String, later: Schema.NullOr(Schema.Number) } }, ({ scroller, later }) =>
  Effect.callback<ThreadViewMessage>(resume => {
    const box = boxOf(scroller)
    const done = () => resume(Effect.succeed(ThreadViewMessage.LandedOnNewest()))
    if (box === null) return done()
    ScrollPlace.sent(box)
    return Effect.sync(MessageWindow.showNewest(box, later, done))
  }),
)

const landOnNewest = (later: number | null) => LandOnNewest.make({ scroller: scopedId('thread-scroll'), later })

/**
 * The newest page again, for a reader coming back from a jump (`Back to the newest message`). `cursor` is where the loaded
 * messages end: the grey rows below them wait for this page too.
 */
class LoadTail extends Command.Service<LoadTail>()('LoadTail', {
  args: { threadId: Schema.String, opened: Schema.Number, cursor: Schema.Number, tries: Schema.Number },
  success: ThreadViewMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ threadId, opened, cursor, tries }) =>
        client.invoke(messagesList, { thread: threadId, order: 'desc', limit: timelinePage, view: 'page' }, pageRead(tries)).pipe(
          Effect.retry(askAgain),
          Effect.map(page => ThreadViewMessage.ReceivedTail({ threadId, opened, messages: [...page.messages], next: page.next })),
          Effect.catch(error => pageFailed({ threadId, opened, edge: 'later', cursor, error })),
          endsWithoutAnswer(tries),
        )
    }),
  )
}

/**
 * The thread's newest turn. The newest run is it nearly always: only a background wait standing on top of it is worth a
 * longer read.
 */
const newestTurn = (client: KernelClient['Service'], threadId: string) =>
  Effect.flatMap(client.invoke(runsList, { threadId, limit: 1 }), newest =>
    ThreadTurns.latest(newest) !== undefined || newest.length === 0 ? Effect.succeed(newest) : client.invoke(runsList, { threadId, limit: 5 }),
  ).pipe(Effect.map(ThreadTurns.latest))

/** The run behind a turn the thread's facts say is running, for a view that follows none (a tab off screen). */
class FindTurn extends Command.Service<FindTurn>()('FindTurn', { args: { thread: Schema.String }, success: ThreadViewMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ thread }) =>
        newestTurn(client, thread).pipe(
          Effect.map(turn =>
            ThreadViewMessage.FoundTurn({ thread, runId: turn?.runId ?? '', active: turn !== undefined && !RunStates.isTerminal(turn.state) }),
          ),
          // A failed read marks nothing: the next lifecycle change reads the facts again.
          Effect.orElseSucceed(() => ThreadViewMessage.FoundTurn({ thread, runId: '', active: false })),
        )
    }),
  )
}

/**
 * Messages the page holds cut (`dropped`), read again from `seq` on: the one whose row the person opened, copied or is
 * asked to approve, or a window of them for the find bar, which searches what no row draws yet.
 */
class LoadMessage extends Command.Service<LoadMessage>()('LoadMessage', {
  args: { threadId: Schema.String, opened: Schema.Number, seq: Schema.Number, retry: Schema.Boolean },
  success: ThreadViewMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ threadId, opened, seq, retry }) =>
        client
          .invoke(messagesList, { thread: threadId, order: 'asc', cursor: seq - 1, limit: 1 }, retry ? { correlationId: Intent.fresh() } : messagesOnce)
          .pipe(
            Effect.timeout(askLife(1)),
            Effect.map(page => ThreadViewMessage.ReceivedWhole({ threadId, opened, seq, messages: [...page.messages] })),
            Effect.orElseSucceed(() => ThreadViewMessage.ReceivedWhole({ threadId, opened, seq, messages: [] })),
          )
    }),
  )
}

const replayFailed = (error: unknown) => Effect.succeed(ThreadViewMessage.Replay({ event: ThreadReplayEvent.Failed({ reason: describeError(error) }) }))

/**
 * Replay mode's read: the thread's markers (`threads.replay`, as this reader) and the page of messages ending at the
 * marker it opens on. A failure is the mode's own line, never the thread's error notice.
 */
class LoadReplay extends Command.Service<LoadReplay>()('LoadReplay', { args: { threadId: Schema.String, at: Schema.String }, success: ThreadViewMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ threadId, at }) =>
        replayReads.pipe(
          Effect.flatMap(({ ReplayReads }) => ReplayReads.opened(client, threadId, at)),
          Effect.map(event => ThreadViewMessage.Replay({ event })),
          Effect.catch(replayFailed),
        )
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
        replayReads.pipe(
          Effect.flatMap(({ ReplayReads }) => ReplayReads.page(client, threadId, seq)),
          Effect.map(event => ThreadViewMessage.Replay({ event })),
          Effect.catch(replayFailed),
        )
    }),
  )
}

/**
 * A thread's message events (`messages.watch`) landed: the pages that could hold them are stale. Messages are only ever
 * appended, so a `desc` page whose cursor is at or below `from` (the lowest seq the event carries) holds none of them and
 * stays kept: scrolling back through a busy thread reads the client, not a server that may be stalled. The newest page
 * (no cursor), the pages above `from`, every `asc` page and the watch's own snapshot are dropped. Dropped by the thread
 * alone, so another thread's pages keep being read from the client.
 */
class InvalidateMessages extends Command.Service<InvalidateMessages>()('InvalidateMessages', {
  args: { threadId: Schema.String, from: Schema.Number },
  success: ThreadViewMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ threadId, from }) =>
        (client.invalidate === undefined
          ? Effect.void
          : Effect.all([
              client.invalidate({ operations: [messagesWatch.id], where: { thread: threadId } }),
              client.invalidate({ operations: [messagesList.id], where: { thread: threadId, order: 'asc' } }),
              client.invalidate({ operations: [messagesList.id], where: { thread: threadId, cursor: { above: from } } }),
            ])
        ).pipe(
          Effect.orElseSucceed(() => undefined),
          Effect.as(ThreadViewMessage.InvalidatedMessages({ threadId })),
        )
    }),
  )
}

/** The lowest seq a `messages.watch` event carries: the pages that end at or below it cannot hold any of its messages. */
const lowestSeq = (event: MessagesEvent): number =>
  event._tag === 'Delta' ? event.message.seq : Math.min(event.cursor, ...event.messages.map(message => message.seq))

/** The playhead in the address bar (`?at=`), so a link opens the replay where its sender was; `null` clears it. */
const WriteReplayUrl = Command.make('WriteReplayUrl', { args: { at: Schema.NullOr(Schema.String) } }, ({ at }) =>
  Effect.sync(() => {
    pageUrl.of().write({ at })
    return ThreadViewMessage.Replay({ event: ThreadReplayEvent.Settled() })
  }),
)

/** A group's line or `page.timeline.tool.reveal`: the opened row scrolled into view and washed (`call-reveal.ts`, lazy). */
const RevealCall = Command.make('RevealCall', { args: { root: Schema.String, callId: Schema.String } }, input =>
  pageCode(() => import('@notrecode/threads/web/call-reveal')).pipe(
    Effect.flatMap(({ CallReveal }) => CallReveal.reveal(input)),
    Effect.map(found => ThreadViewMessage.RevealSettled({ found })),
  ),
)

/** `page.timeline.turn.reveal`: the turn's footer (or its live slot while it runs) scrolled into view and washed. */
const RevealTurn = Command.make('RevealTurn', { args: { root: Schema.String, runId: Schema.String } }, input =>
  pageCode(() => import('@notrecode/threads/web/call-reveal')).pipe(
    Effect.flatMap(({ CallReveal }) => CallReveal.revealTurn(input)),
    Effect.map(found => ThreadViewMessage.RevealSettled({ found })),
  ),
)

/** `page.timeline.message.reveal`: the message's row scrolled into view and washed, once the thread draws it. */
const RevealMessage = Command.make(
  'RevealMessage',
  { args: { root: Schema.String, messageId: Schema.String, wash: Schema.Boolean, glide: Schema.Boolean } },
  input =>
    pageCode(() => import('@notrecode/threads/web/call-reveal')).pipe(
      Effect.flatMap(({ CallReveal }) => CallReveal.revealMessage(input)),
      Effect.map(found => ThreadViewMessage.RevealSettled({ found })),
    ),
)

/** Where the caret sits in this thread's composer: a picture added from a restore lands there too, as a pasted one does. */
const composerSelection = (threadId: string) => {
  const composer = globalThis.document?.getElementById('composer')
  const field = composer?.closest('[data-thread-panel]')?.getAttribute('data-thread-panel') === threadId && composer !== null ? composerFieldIn(composer) : null
  return field === null ? undefined : { value: field.value, start: field.selectionStart, end: field.selectionEnd }
}

type SeenSelection = ReturnType<typeof composerSelection>

/** What the field showed as a read began and as it ended, each absent when this thread's composer was not on the page. */
const placesOf = (selection: SeenSelection, caret: SeenSelection) => ({
  ...(selection === undefined ? {} : { selection }),
  ...(caret === undefined ? {} : { caret: { ...caret, start: caret.end } }),
})

/**
 * A copied message's files put back in the composer: each one is read from the artifact store, so the next message carries
 * the same picture or file rather than the Markdown that describes it. The attachments land through `AddedFiles`, exactly
 * as picked ones do (chips, `@ImageN` tokens, the tray), and a file the store no longer holds is named in the notice.
 */
class RestoreCopied extends Command.Service<RestoreCopied>()('RestoreCopied', {
  args: { files: Schema.Array(CopiedFile), threadId: Schema.String },
  success: ThreadViewMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ files, threadId }) =>
        Effect.gen(function* () {
          const selection = composerSelection(threadId)
          const restore = yield* pasteRestore
          const restored = yield* restore.restoredFiles(client, { files })

          const read = { items: restored.items, tooLarge: [], unreadable: restored.unreadable, restored: true }
          return ThreadViewMessage.AddedFiles({ ...read, ...placesOf(selection, composerSelection(threadId)) })
        }).pipe(Effect.catch(error => Effect.succeed(ThreadViewMessage.FilesFailed({ message: `could not bring the files back: ${describeError(error)}` }))))
    }),
  )
}

class ReadFiles extends Command.Service<ReadFiles>()('ReadFiles', {
  args: { files: Schema.Array(PickedFile), threadId: Schema.String, read: Schema.Number },
  success: ThreadViewMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ files, threadId, read: id }) =>
        Effect.gen(function* () {
          const selection = composerSelection(threadId)
          const io = yield* attachmentIo
          const read = { ...(yield* io.readFiles(client, files)), read: id }

          return ThreadViewMessage.AddedFiles({ ...read, ...placesOf(selection, composerSelection(threadId)) })
        }).pipe(Effect.catch(error => Effect.succeed(ThreadViewMessage.FilesFailed({ message: `could not read the file: ${describeError(error)}`, read: id }))))
    }),
  )
}

/**
 * One image as a data URL: a sent attachment's thumbnail or an image a message names, read with `artifacts.get` or, for a
 * path, `fs.readImage` in the thread's workspace (nothing outside it). An http(s) image needs no read: the page draws its
 * URL. A refusal says why, for the preview.
 */
class LoadThumb extends Command.Service<LoadThumb>()('LoadThumb', {
  args: ImageInput.fields,
  success: ThreadViewMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return input => pictures.pipe(Effect.flatMap(code => code.ThreadPictures.thumb(client, input)))
    }),
  )
}

/**
 * A picture whose drawn address failed (owner 2026-12-11: "lost" images in the gallery strip). A sent picture's address
 * carries a read handle that lasts `artifacts.handleTtlSeconds` (5 minutes by default), and the page kept it for as long
 * as the thread was open: past its expiry it is read again for a fresh handle; an address still valid that fails is a
 * picture the server cannot give, said as such, so a broken picture is never read in a loop.
 */
class RefreshImage extends Command.Service<RefreshImage>()('RefreshImage', {
  args: { uri: Schema.String, src: Schema.String, threadId: Schema.String },
  success: ThreadViewMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return input => pictures.pipe(Effect.flatMap(code => code.ThreadPictures.again(client, input)))
    }),
  )
}

/** A picture the reader is likely to look at next, fetched by the browser before it is drawn; a failure waits for the draw. */
const FetchAhead = Command.make(
  'FetchAhead',
  { args: { uri: Schema.String, src: Schema.String, priority: Schema.Literals(['high', 'low']) } },
  ({ uri, src, priority }) =>
    attachmentIo.pipe(
      Effect.flatMap(io => io.fetchAhead(src, priority)),
      Effect.ignore,
      Effect.as(ThreadViewMessage.FetchedAhead({ uri })),
    ),
)

/**
 * An image's whole bytes, for the gallery or for the Copy or Download that asked; a failure says so. `ahead` is the
 * picture beside the open one, or an open file whose preview is drawn: a failure only leaves it to be read when it is shown.
 */
class LoadFull extends Command.Service<LoadFull>()('LoadFull', {
  args: FullImageInput.fields,
  success: ThreadViewMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return input => pictures.pipe(Effect.flatMap(code => code.ThreadPictures.full(client, input)))
    }),
  )
}

/** The images the thread's messages name, in the order they are named, once each; then the gallery opens on `open`. */
const ReadNamedImages = Command.make('ReadNamedImages', { args: { texts: Schema.Array(Schema.String), open: Schema.String } }, ({ texts, open }) =>
  namedImages.pipe(
    Effect.map(({ NamedImages }) => ThreadViewMessage.ReceivedNamedImages({ images: NamedImages.of(texts), open })),
    Effect.orElseSucceed(() => ThreadViewMessage.ReceivedNamedImages({ images: [], open })),
  ),
)

/**
 * The local paths `texts` show in place (`![](path)`) that their message holds no copy of and no reason for (`skip`):
 * a person's message, or an answer posted where the copy is off. The page reads those through `fs.readImage`.
 */
/**
 * Every image path the texts name, checked in one `fs.checkImages` call: a broken link then looks broken before anyone
 * hovers it. Only its refusals come back; a failed check marks nothing, and the hover still reads.
 */
class CheckNamedImages extends Command.Service<CheckNamedImages>()('CheckNamedImages', {
  args: { entries: Schema.Array(Schema.Struct({ text: Schema.String, skip: Schema.Array(Schema.String) })), threadId: Schema.String },
  success: ThreadViewMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ entries, threadId }) =>
        namedImages.pipe(
          Effect.flatMap(({ NamedImages }) => NamedImages.unreadable(client, { entries, threadId })),
          Effect.orElseSucceed(() => []),
          Effect.map(unreadable => ThreadViewMessage.CheckedNamedImages({ unreadable })),
        )
    }),
  )
}

const ReadEmbeds = Command.make(
  'ReadEmbeds',
  { args: { entries: Schema.Array(Schema.Struct({ text: Schema.String, skip: Schema.Array(Schema.String) })) } },
  ({ entries }) =>
    namedImages.pipe(
      Effect.map(({ NamedImages }) => ThreadViewMessage.ReceivedEmbeds({ uris: NamedImages.embedded(entries) })),
      Effect.orElseSucceed(() => ThreadViewMessage.ReceivedEmbeds({ uris: [] })),
    ),
)

/** Copy image: the picture itself onto the clipboard; a refusal (no permission, an unreadable image) says so. */
const CopyImage = Command.make('CopyImage', { args: { src: Schema.String } }, ({ src }) =>
  imageActions.pipe(
    Effect.flatMap(actions => actions.ImageActions.copy(src)),
    Effect.as(ThreadViewMessage.ClosedImageMenu()),
    Effect.catch(error => Effect.succeed(ThreadViewMessage.ImageActionFailed({ message: describeError(error) }))),
  ),
)

const DownloadImage = Command.make('DownloadImage', { args: { src: Schema.String, name: Schema.String } }, ({ src, name }) =>
  imageActions.pipe(
    Effect.flatMap(actions => actions.ImageActions.download({ src, name })),
    Effect.as(ThreadViewMessage.ClosedImageMenu()),
    Effect.catch(error => Effect.succeed(ThreadViewMessage.ImageActionFailed({ message: describeError(error) }))),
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
          Effect.catch(error => Effect.succeed(ThreadViewMessage.ImageActionFailed({ message: describeError(error) }))),
        )
    }),
  )
}

const CreateInput = Schema.Struct({
  text: Schema.String,
  title: Schema.String,
  project: Schema.String,
  listFolder: Schema.String,
  start: Start,
  settings: Schema.Record(Schema.String, Schema.String),
  correlationId: Schema.String,
  /** No file waits to be attached: the text travels with the create. */
  textOnly: Schema.Boolean,
})
export type CreateInput = typeof CreateInput.Type

/**
 * The first message of a new thread names it. A plain thread is created with its text in the same call (`message`), so
 * a page closed right after Send never leaves a titled thread without its words (QA 2026-12-11 codex-b E); files still
 * follow the create, which their upload needs. The settings its composer drafted (the tools it starts with) are written
 * on it before the turn starts; one that cannot be written stops the turn instead of running it without them.
 */
class CreateThread extends Command.Service<CreateThread>()('CreateThread', {
  args: CreateInput.fields,
  success: ThreadViewMessage,
  // Send again replaces the create whose answer never came; the server makes one thread for both.
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return input => sendCode.pipe(Effect.flatMap(code => code.ThreadSend.create(client, input)))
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

/** Add a machine…'s Connect, run by the page so the person keeps typing while it pairs (`servers.add`). */
class PairMachine extends Command.Service<PairMachine>()('PairMachine', {
  args: { name: Schema.String, url: Schema.String, code: Schema.String, token: Schema.String },
  success: ThreadViewMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ name, url, code, token }) =>
        startChunk.pipe(
          Effect.flatMap(chunk => chunk.ThreadStart.pair(client, name, url, code, token)),
          Effect.map(paired => ThreadViewMessage.ConnectedMachine({ name: paired.name, error: '' })),
          Effect.catch(error => Effect.succeed(ThreadViewMessage.ConnectedMachine({ name, error: describeError(error) }))),
        )
    }),
  )
}

/**
 * Starts NOTREcode on a fleet machine and pairs it (`fleet.hostConnect`, a person's click only). Interrupting it, by
 * Cancel start or by closing the page, ends the call, and the server then stops what the call started.
 */
class StartMachine extends Command.Service<StartMachine>()('StartMachine', {
  args: { host: Schema.String },
  success: ThreadViewMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ host }) =>
        startChunk.pipe(
          Effect.flatMap(chunk => chunk.ThreadStart.connect(client, host)),
          Effect.map(({ server }) => ThreadViewMessage.HostReady({ host, server, error: '' })),
          Effect.catch(error => Effect.succeed(ThreadViewMessage.HostReady({ host, server: '', error: describeError(error) }))),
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
        startChunk.pipe(
          Effect.flatMap(chunk => chunk.ThreadStart.check(client, host, project)),
          Effect.map(reachable => ThreadViewMessage.CheckedFolder({ host, project, reachable })),
          Effect.orElseSucceed(() => ThreadViewMessage.CheckedFolder({ host, project, reachable: false })),
        )
    }),
  )
}

/**
 * The composer's agent select stores the thread's role as its `agent-loop.agent` (thread scope), so a reload and an
 * `agent.run` with no agent named keep it; `''` (the default profile) unsets it.
 */
class KeepThreadAgent extends Command.Service<KeepThreadAgent>()('KeepThreadAgent', {
  args: { thread: Schema.String, agent: Schema.String },
  success: ThreadViewMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return input => sendCode.pipe(Effect.flatMap(code => code.ThreadSend.keepAgent(client, input)))
    }),
  )
}

/**
 * Keeps the pick where this browser's new threads start on (`new-thread-route.ts`), so the next new-thread page starts on
 * it (owner, 2026-12-13) without the shell holding the picker's choice.
 */
const RememberNewThreadRoute = Command.make('RememberNewThreadRoute', { args: { route: Schema.NullOr(ComposerRouteSchema) } }, ({ route }) =>
  Effect.sync(() => writeNewThreadRoute(route)).pipe(Effect.as(ThreadViewMessage.RouteRemembered())),
)

/** The folder and machine this device picked, kept for its next new thread. */
const KeepStart = Command.make('KeepStart', { args: { project: Schema.String, host: Schema.String } }, start =>
  Effect.sync(() => {
    writeStart(start)
    return ThreadViewMessage.KeptStart()
  }),
)

// A cut download can be retried before the command starts, never by repeating the send.
const sendCode = pageCode(() => import('./thread-send.ts'))

/** The draft annotations a send names: none when it takes none. */
const naming = (annotations: ReadonlyArray<string>) => (annotations.length === 0 ? {} : { annotations })

/** A held steer's line is dated now, so it reads "Lee sent just now". */
const RaiseGuard = Command.make('RaiseGuard', { args: {} }, () => Effect.map(Clock.currentTimeMillis, now => ThreadViewMessage.RaisedGuard({ now })))

/** A thread another installation hosts is an owner-keyed `notre://…` resource. */
const hostedElsewhere = (threadId: string) => threadId.startsWith('notre://')

const SendInput = Schema.Struct({
  threadId: Schema.String,
  text: Schema.String,
  agentId: Schema.String,
  model: Schema.String,
  effort: Schema.String,
  /** The thread's picked route; `keepRoute` also stores it on the thread before the turn starts. */
  route: Schema.NullOr(ThreadModelRoute),
  keepRoute: Schema.Boolean,
  files: Schema.Array(Pending),
  /** The draft annotations the composer shows: the only ones the message carries. */
  annotations: Schema.optionalKey(Schema.Array(Schema.String)),
  /** The press's id: the server posts one message and starts one turn for it, however often it is sent. */
  correlationId: Schema.String,
  claim: Schema.optionalKey(DraftClaim),
  /** `threads.create` already posted the text as the thread's first message: only the turn is left to start. */
  posted: Schema.optionalKey(Schema.Boolean),
  /** The workspace this thread starts in: made before its first turn runs. */
  workspace: Schema.optionalKey(WorkspaceSetup),
  /** Thread settings the new thread's composer drafted, written on the thread before its first turn. */
  settings: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
})
export type SendInput = typeof SendInput.Type

/**
 * Posts a message and starts its turn, and says each once it happened: `PostedMessage` as soon as the server holds the
 * words, `StartedRun` when the turn runs. Both go in one call (`agent.prompt`) unless the page has work to do between
 * them, the message is there already, or another installation hosts the thread: a repeat is told by comparing the
 * message's time with the last turn's, which only one clock can. The draft annotations leave with the press
 * (`DraftAnnotations.carry`).
 */
class SendMessage extends Command.Service<SendMessage>()('SendMessage', {
  args: SendInput.fields,
  success: ThreadViewMessage,
  stream: true,
  // Send again replaces the send whose answer never came.
  mode: 'switch',
  group: ['threadId'],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return input => Stream.unwrap(sendCode.pipe(Effect.map(code => code.ThreadSend.send(client, input))))
    }),
  )
}

/** A message sent while a turn runs joins that turn at its next model call; it never starts a second run. */
class SteerTurn extends Command.Service<SteerTurn>()('SteerTurn', {
  args: SteerInput.fields,
  success: ThreadViewMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return input => sendCode.pipe(Effect.flatMap(code => code.ThreadSend.steer(client, input)))
    }),
  )
}

/** How long a message says "Sending…" before it says that nobody confirmed it. The time its files take does not count. */
const unconfirmedAfter = '10 seconds' as const

/** One press's sender id: `getRandomValues`, which a phone on plain HTTP over the LAN has (unlike `randomUUID`). */
const senderId = () => `send-${Array.from(globalThis.crypto.getRandomValues(new Uint8Array(12)), byte => byte.toString(16).padStart(2, '0')).join('')}`

/** The id one press goes by on every call it makes. A WebMCP call's own id leads it: that one repeats after a reload. */
const pressId = (correlationId: string) => (correlationId === '' ? senderId() : `${correlationId}-${senderId().slice('send-'.length)}`)

const QueueInput = Schema.Struct({
  threadId: Schema.String,
  /** The entry's id (`QueueEntry`), the sender id the server knows the press by. */
  id: Schema.String,
  text: Schema.String,
  files: Schema.Array(Pending),
  /** The draft annotations the composer shows: the only ones the queued message takes. */
  annotations: Schema.Array(Schema.String),
  claim: Schema.optionalKey(DraftClaim),
  /** Where the queued message this draft edits stood: it goes back there. */
  place: Schema.NullOr(Schema.Int),
  /** Send again on an unconfirmed entry: only a server that says it does not have it is sent it. */
  again: Schema.optionalKey(Schema.Boolean),
  /** Edit or Delete on an unconfirmed entry: whatever its add left on the server is taken out, after that add. */
  withdraw: Schema.optionalKey(Schema.Boolean),
})
export type QueueInput = typeof QueueInput.Type

/**
 * A message for after the running turn (`agent.queue.add`): it waits in the dock's queue part, unposted, with its
 * pictures and files (stored first, as `SendMessage` stores them, `@ImageN` names kept) and one sender id per press,
 * so a press the server already stored is never stored twice.
 */
class QueueTurn extends Command.Service<QueueTurn>()('QueueTurn', {
  args: QueueInput.fields,
  success: ThreadViewMessage,
  stream: true,
  // One at a time in a thread: a message whose pictures take long to store is not overtaken by the one pressed after it.
  mode: 'queue',
  group: ['threadId'],
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return input => Stream.unwrap(sendCode.pipe(Effect.map(code => code.ThreadSend.queueTurn(client, input))))
    }),
  )
}

/**
 * The whole queue sent into the running turn, top first, by the card's Send all and by Cmd+Enter on an empty draft
 * (dshfiles): the messages join the turn's next step instead of each opening a turn of its own.
 */
class SteerQueued extends Command.Service<SteerQueued>()('SteerQueued', {
  args: { threadId: Schema.String, mode: Schema.optionalKey(Schema.Literals(['next', 'split'])) },
  success: ThreadViewMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return input => sendCode.pipe(Effect.flatMap(code => code.ThreadSend.sendQueue(client, input)))
    }),
  )
}

/**
 * A queued steering message's Send now: the turn leaves the command it is in, so the message it already
 * holds is read now. Nothing is posted again — the copy the turn waits with is the one it reads. A refusal is said in that
 * message's own row, never in the composer, which holds other words.
 */
class TakeSteer extends Command.Service<TakeSteer>()('TakeSteer', {
  args: { runId: Schema.String, messageId: Schema.String, all: Schema.Boolean },
  success: ThreadViewMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return input => sendCode.pipe(Effect.flatMap(code => code.ThreadSend.takeSteer(client, input)))
    }),
  )
}

/**
 * Tells the server the reader saw the thread up to `seq`; the model asks only while the page is in view (`away`). A page a
 * program drives is answered the person's unmoved place: it has said what it shows, and does not say it again.
 */
class SeeThread extends Command.Service<SeeThread>()('SeeThread', {
  args: { threadId: Schema.String, seq: Schema.Number },
  success: ThreadViewMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ threadId, seq }) =>
        seenContracts.pipe(
          Effect.flatMap(contracts => client.invoke(contracts.threadsSee, { thread: threadId, seq })),
          Effect.map(seen => ThreadViewMessage.Saw({ seq: Math.max(seen.seq, seq) })),
          Effect.catch(() => Effect.succeed(ThreadViewMessage.SeeFailed())),
        )
    }),
  )
}

/** The server's place for this reader again, after a long absence; a failed read keeps the page's own. */
class ReadPlace extends Command.Service<ReadPlace>()('ReadPlace', {
  args: { threadId: Schema.String },
  success: ThreadViewMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ threadId }) =>
        seenContracts.pipe(
          Effect.flatMap(contracts => client.invoke(contracts.threadsSeen, { thread: threadId })),
          Effect.map(seen => ThreadViewMessage.ReceivedPlace({ thread: threadId, seq: seen.seq })),
          Effect.catch(() => Effect.succeed(ThreadViewMessage.ReceivedPlace({ thread: threadId, seq: 0 }))),
        )
    }),
  )
}

class InterruptTurn extends Command.Service<InterruptTurn>()('InterruptTurn', {
  args: { runId: Schema.String, force: Schema.Boolean },
  success: ThreadViewMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ runId, force }) =>
        agentReads
          .of()
          .interrupt(client, { runId, force })
          .pipe(
            Effect.map(stopped => ThreadViewMessage.Interrupted({ runId, state: stopped.state })),
            Effect.catch(error => {
              const said = explainError(error)
              return Effect.succeed(ThreadViewMessage.StopFailed({ runId, force, message: said.text, tag: said.tag }))
            }),
          )
    }),
  )
}

/** The turn a press did not end yet gets its Force stop once it ran this long past that press. */
const AwaitStop = Command.make('AwaitStop', { args: { runId: Schema.String, millis: Schema.Number } }, ({ runId, millis }) =>
  Effect.as(Effect.sleep(Duration.millis(millis)), ThreadViewMessage.StopOverdue({ runId })),
)

/** How often the names beside Force stop are read again while it is offered: a command may end, or start, meanwhile. */
const namesEveryMillis = 5_000

/** The background commands a Force stop of the turn would end, by name; null when the server could not say. */
class NameBackground extends Command.Service<NameBackground>()('NameBackground', {
  args: { runId: Schema.String, afterMillis: Schema.Number },
  success: ThreadViewMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ runId, afterMillis }) =>
        Effect.sleep(Duration.millis(afterMillis)).pipe(
          Effect.andThen(agentReads.of().backgroundCommands(client, { runId })),
          Effect.map(named => ThreadViewMessage.NamedBackground({ runId, also: named.text })),
          Effect.catch(() => Effect.succeed(ThreadViewMessage.NamedBackground({ runId, also: null }))),
        )
    }),
  )
}

/** Send now is answered well under a second; past this its row says what it waits for. */
const steerSlowAfterMillis = 4_000

const AwaitSteer = Command.make('AwaitSteer', { args: { messageId: Schema.String } }, ({ messageId }) =>
  Effect.as(Effect.sleep(Duration.millis(steerSlowAfterMillis)), ThreadViewMessage.SteerSlow({ messageId })),
)

/** Longer than a start took when it was measured (about 6 s with its pairing, on a busy Linux host). */
const startSlowAfterMillis = 15_000

const AwaitStart = Command.make('AwaitStart', { args: { host: Schema.String }, mode: 'switch' }, ({ host }) =>
  Effect.as(Effect.sleep(Duration.millis(startSlowAfterMillis)), ThreadViewMessage.StartingSlowly({ host })),
)

const AwaitSendAll = Command.make('AwaitSendAll', { args: {} }, () =>
  Effect.as(Effect.sleep(Duration.millis(steerSlowAfterMillis)), ThreadViewMessage.SendAllSlow()),
)

/** What the thread view's Commands need: the page's connection. */
const layer = Layer.mergeAll(
  LoadContext.layer,
  ResolveNames.layer,
  LoadPicture.layer,
  LoadEarlier.layer,
  FindMessages.layer,
  LoadMessage.layer,
  LoadTurns.layer,
  AwaitWords.layer,
  AwaitTurns.layer,
  LoadAround.layer,
  LoadTail.layer,
  WatchPage.layer,
  WatchPlace.layer,
  LoadLater.layer,
  FindTurn.layer,
  InvalidateMessages.layer,
  LoadReplay.layer,
  LoadReplayPage.layer,
  LoadThumb.layer,
  CheckNamedImages.layer,
  RestoreCopied.layer,
  ReadFiles.layer,
  RefreshImage.layer,
  LoadFull.layer,
  CreateThread.layer,
  SetThreadFolder.layer,
  SendMessage.layer,
  PairMachine.layer,
  StartMachine.layer,
  CheckFolder.layer,
  SteerTurn.layer,
  QueueTurn.layer,
  SteerQueued.layer,
  TakeSteer.layer,
  SeeThread.layer,
  ReadPlace.layer,
  InterruptTurn.layer,
  NameBackground.layer,
  RevealImage.layer,
  KeepThreadAgent.layer,
)

export type ThreadViewServices =
  | LoadContext
  | CheckNamedImages
  | LoadReplay
  | LoadReplayPage
  | InvalidateMessages
  | ResolveNames
  | LoadPicture
  | LoadEarlier
  | FindMessages
  | LoadMessage
  | LoadTurns
  | AwaitWords
  | AwaitTurns
  | LoadAround
  | LoadTail
  | WatchPage
  | WatchPlace
  | LoadLater
  | FindTurn
  | LoadThumb
  | SteerQueued
  | TakeSteer
  | RestoreCopied
  | ReadFiles
  | RefreshImage
  | LoadFull
  | CreateThread
  | SetThreadFolder
  | SendMessage
  | PairMachine
  | StartMachine
  | CheckFolder
  | SteerTurn
  | QueueTurn
  | SeeThread
  | ReadPlace
  | InterruptTurn
  | NameBackground
  | RevealImage
  | KeepThreadAgent

export interface ThreadViewStep {
  readonly model: ThreadViewModel
  readonly commands: ReadonlyArray<Command.Command<ThreadViewMessage, ThreadViewServices>>
  readonly out?: ThreadViewOut
}

/** Both participants.resolve and participants.watch take one page of ids. */
const profileLimit = 200

/** The author line also names the people who typed the message with its author (M41). */
const authorIds = (message: ThreadMessage) => [message.author.id, ...DraftCoauthorParts.of(message.parts).map(person => person.id)]

/** Author ids the timeline would draw that this page has neither resolved nor asked for. */
const missingNames = (model: ThreadViewModel, messages: ReadonlyArray<ThreadMessage>) =>
  [...new Set(messages.flatMap(authorIds))].filter(id => !(id in model.names) && !model.askedNames.includes(id)).slice(0, profileLimit)

/** Leave behind old picture versions and the pictures of authors this view no longer names. */
const profilesWithPictures = (model: ThreadViewModel, names: ThreadViewModel['names']) => {
  const hashes = new Set(Record.values(names).flatMap(profile => (profile.avatar == null ? [] : [profile.avatar.hash])))
  return { names, pictures: Record.filter(model.pictures, (_, hash) => hashes.has(hash)) }
}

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

/** The copies a message carries of the files it names: each path as written and its `artifact:` uri. */
const copiesIn = (message: ThreadMessage) =>
  message.parts.flatMap(part => (part._tag === 'AttachmentRef' && part.named !== undefined ? [{ path: part.named, uri: part.uri }] : []))

/** The paths a message names that it carries a copy of or a reason for: a scan of its text leaves them out. */
const coveredPaths = (message: ThreadMessage): ReadonlyArray<string> => [
  ...copiesIn(message).map(copy => copy.path),
  ...TimelineRead.unshown(message).map(item => item.path),
]

/** Only a text that names an image file is parsed for its paths. */
const imagePathHint = /\.(?:png|jpe?g|webp|gif|svg|avif|bmp)\b/iu

const copiesNamedPaths = (message: ThreadMessage) => ['agent', 'automation', 'service'].includes(message.author.kind)

const withThumbs = (model: ThreadViewModel, messages: ReadonlyArray<ThreadMessage>): ThreadViewStep => {
  const uris = missingThumbs(model.thumbs, messages)
  const texts = messages.map(message => ({ message, text: message.parts.flatMap(part => (part._tag === 'Text' ? [part.text] : [])).join('\n') }))
  // Only a text that shows something in place (`![`) is parsed, so a long thread costs nothing more to open.
  const embeds = texts.flatMap(entry => (entry.text.includes('![') ? [{ text: entry.text, skip: coveredPaths(entry.message) }] : []))
  // A path an agent names is copied by the server on its read, so only a read can tell it is broken.
  const named = texts.flatMap(entry =>
    !copiesNamedPaths(entry.message) && imagePathHint.test(entry.text) ? [{ text: entry.text, skip: coveredPaths(entry.message) }] : [],
  )
  // A picture refused as its message was posted is asked for again: its folder may be allowed since, or the file written.
  const refused = new Map(
    messages.flatMap(message =>
      TimelineRead.unshown(message).flatMap(item =>
        TimelineRead.isNoFile(item) || !imagePathHint.test(item.path) || item.path in model.thumbs || item.path in model.unreadable
          ? []
          : [[item.path, message.seq] as const],
      ),
    ),
  )
  return {
    model: { ...model, thumbs: { ...model.thumbs, ...Object.fromEntries([...uris, ...refused.keys()].map(uri => [uri, ''])) } },
    commands: [
      ...uris.map(uri => LoadThumb.make({ uri, threadId: model.threadId })),
      ...[...refused].map(([uri, seq]) => LoadThumb.make({ uri, threadId: model.threadId, seq })),
      ...(embeds.length === 0 ? [] : [ReadEmbeds.make({ entries: embeds })]),
      ...(named.length === 0 ? [] : [CheckNamedImages.make({ entries: named, threadId: model.threadId })]),
    ],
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

/** How much a part says the page left out of it: `0` when it holds all of it. */
const droppedFrom = (part: ThreadMessage['parts'][number]) => (part._tag === 'AttachmentRef' ? 0 : (part.dropped ?? 0))

/** How much the page left out of a message, over all its parts. */
const droppedFromMessage = (message: ThreadMessage) => message.parts.reduce((total, part) => total + droppedFrom(part), 0)

/** The `expanded` entries that open the row drawing the part at `index`: a call's id, or its row's own key (`timeline.ts`). */
const opensPart = (opened: ReadonlySet<string>, message: ThreadMessage, index: number) => {
  const part = message.parts[index]
  if (part === undefined) return false
  if (part._tag === 'ToolCall' || part._tag === 'ToolResult') return opened.has(part.callId)
  if (part._tag === 'Text') return opened.has(MessageLines.key(message.id))
  return opened.has(`thought:${message.id}:${index}`) || opened.has(`trigger:${message.id}:${index}`)
}

const readWhole = (model: ThreadViewModel, seq: number, retry = false) => LoadMessage.make({ threadId: model.threadId, opened: model.opened, seq, retry })

/**
 * The messages the page holds cut (`dropped`) whose row the person opened, or whose call waits for their approval: each
 * is read whole then. A row the page holds whole asks for nothing, and `messagesOnce` answers a second open of the same
 * row from the client. `among`: only the messages that just arrived, which the rows opened before them still need.
 */
const wholeBodies = (model: ThreadViewModel, among: ReadonlyArray<ThreadMessage> = model.messages) => {
  if (model.expanded.length === 0 && model.approvalCallId === '') return []
  const opened = new Set(model.approvalCallId === '' ? model.expanded : [...model.expanded, model.approvalCallId])
  return among
    .filter(message => !model.failedWhole.includes(message.id))
    .filter(message => message.parts.some((part, index) => droppedFrom(part) > 0 && opensPart(opened, message, index)))
    .map(message => readWhole(model, message.seq))
}

/** The page before the loaded window, read folded as the page draws it; `tries` counts the asks for it. */
const readEarlier = (model: ThreadViewModel, cursor: number, tries = 1) => LoadEarlier.make({ threadId: model.threadId, cursor, opened: model.opened, tries })

const edgeOf = (ask: typeof PageAsk.Type): typeof PageEdge.Type => (ask === 'earlier' ? 'earlier' : 'later')

/** One more ask for a page, and the watch that asks again when it brings nothing. */
const askPage = (model: ThreadViewModel, asked: typeof PageAsked.Type): ThreadViewStep => {
  const { threadId, opened } = model
  const { ask, cursor, tries } = asked
  return {
    model: { ...model, asking: { ...model.asking, [edgeOf(ask)]: asked } },
    commands: [
      ask === 'earlier'
        ? readEarlier(model, cursor, tries)
        : ask === 'later'
          ? LoadLater.make({ threadId, opened, cursor, tries })
          : LoadTail.make({ threadId, opened, cursor, tries }),
      WatchPage.make({ threadId, asked }),
    ],
  }
}

/**
 * The page the reader waits for at one end. One already asked for is not asked for twice: its watch does that. A person's
 * Retry (`now`) asks at once.
 */
const readPage = (model: ThreadViewModel, ask: typeof PageAsk.Type, now = false): ThreadViewStep => {
  const edge = edgeOf(ask)
  const cursor = model[edge]
  if (cursor === null || model.threadId === '') return only(model)
  const known = model.asking[edge]
  // The newest page is the same one wherever the window ends meanwhile.
  const same = known !== null && (known.cursor === cursor || known.ask === 'newest')
  const current = same && known.opened === model.opened ? known : null
  if (current === null) return askPage(model, { ask, cursor, opened: model.opened, tries: 1 })
  // The page after the window never takes the place of the newest one: the reader asked for that.
  if (!now && (current.ask === ask || current.ask === 'newest')) return only(model)
  return askPage(now ? { ...model, late: null } : model, { ...current, ask: now ? current.ask : ask, tries: current.tries + 1 })
}

/**
 * The pages on both sides of a place the reader jumped to, asked for with the jump and not once they scroll to its edge:
 * the first scroll after a jump goes either way, and an ask made at the edge shows grey for a whole answer.
 */
const readBeside = (step: ThreadViewStep): ThreadViewStep => {
  const later = readPage(step.model, 'later')
  const earlier = readPage(later.model, 'earlier')
  return { ...step, model: earlier.model, commands: [...step.commands, ...later.commands, ...earlier.commands] }
}

/** An answer came for the page asked for at one end, drawn or not: a later need of the same page asks for it again. */
const answeredPage = (model: ThreadViewModel, edge: typeof PageEdge.Type): ThreadViewModel =>
  model.asking[edge] === null ? model : { ...model, asking: { ...model.asking, [edge]: null } }

const steerOrder = { queued: 0, delivered: 1, applied: 2 } as const

/** Events can arrive before the steer's own answer: a state never moves back. */
const advanceSteer = (steers: ThreadViewModel['steers'], messageId: string, next: SteerStatus): ThreadViewModel['steers'] => {
  const current = steers[messageId]
  if (messageId === '' || (current !== undefined && steerOrder[current.state] >= steerOrder[next.state])) return steers
  return { ...steers, [messageId]: next }
}

/** A message without its Send now: neither on its way nor refused. */
const settledSteer = ({ state, mode, row }: SteerStatus): SteerStatus => (row === undefined ? { state, mode } : { state, mode, row })

/** A Send now's progress on a message that still waits: one already read keeps its state, whatever answer comes late. */
const takeSteer = (
  steers: ThreadViewModel['steers'],
  messageId: string,
  next: Pick<SteerStatus, 'taking' | 'refused' | 'readAt'>,
): ThreadViewModel['steers'] => {
  const current = steers[messageId]
  if (current === undefined || current.state !== 'queued') return steers
  return { ...steers, [messageId]: { ...settledSteer(current), ...next } }
}

/**
 * The steers without the queue rows whose message is in the thread and past waiting: with `messageId` that message was
 * read, without it the turn is over. A row's Send now would otherwise count as on its way for as long as the page is open.
 */
const landedRows = (model: ThreadViewModel, messageId?: string): ThreadViewModel['steers'] => {
  if (!Record.some(model.steers, steer => steer.row === true)) return model.steers
  const landed = new Set(model.messages.filter(item => messageId === undefined || item.id === messageId).map(item => item.correlationId))
  return Record.filter(model.steers, (steer, id) => steer.row !== true || !landed.has(id))
}

/**
 * The steers as the bubbles draw them. The server that drives the turn posts a queue row under the row's id, also while
 * this page's Send now on that row waits for its answer: the bubble then shows that press instead of offering a second one.
 * Once Send all answered (`sent`), the bubble says what its message waits for.
 */
const bubbleSteers = (model: ThreadViewModel): ThreadViewModel['steers'] => {
  if (!Record.some(model.steers, steer => steer.row === true && steer.taking !== undefined)) return model.steers
  const pressed = model.messages.flatMap(item => {
    const row = model.steers[item.correlationId]
    const own = model.steers[item.id]
    if (row?.row !== true || row.taking === undefined || row.sent === true || own?.state !== 'queued' || own.taking !== undefined || own.refused !== undefined)
      return []
    return [[item.id, { ...own, taking: row.taking }] as const]
  })
  return { ...model.steers, ...Object.fromEntries(pressed) }
}

/** Whether a person's message just landed: it may be a queue row another server sent, with no turn starting or ending here. */
const personLanded = (model: ThreadViewModel, arrived: ReadonlyArray<ThreadMessage>): boolean =>
  model.snapshotted && arrived.some(item => item.author.kind === 'human' && !model.messages.some(known => known.id === item.id))

const stepOf = (live: LiveStep, event: { readonly runId: string; readonly step: number }): LiveStep =>
  live.runId === event.runId && live.step === event.step ? live : { runId: event.runId, step: event.step, text: '', reasoning: '', calls: [] }

// A warm keeper may keep tasks alive, but no open call belongs to the next turn.
const idleTurn = (model: ThreadViewModel): ThreadViewModel => ({
  ...model,
  busy: false,
  modifierHeld: false,
  stopping: null,
  approvalCallId: '',
  toolStatus: Record.filter(model.toolStatus, status => status === 'done' || status === 'failed'),
  // Nothing is left to stop: a Send now of the ended turn is over too. A message still in the queue keeps its own: it starts the next.
  steers: Record.map(landedRows(model), steer =>
    (steer.taking === undefined && steer.readAt === undefined) || steer.row === true ? steer : settledSteer(steer),
  ),
})

/** The model with its live step kept among the unposted ones, unless it said nothing or its message is already read. */
const keepingLive = (model: ThreadViewModel): ThreadViewModel['unposted'] => {
  const { live, messages, unposted } = model
  const posted = messages.some(message => {
    const stamp = TimelineRead.stampOf(message)
    return stamp?.runId === live.runId && stamp.step === live.step
  })
  return live.runId === '' || posted || (live.text === '' && live.calls.length === 0) ? unposted : [...unposted, live]
}

/**
 * A turn that is over streams no more. Before the thread's messages were ever read, its last step stays until they are:
 * that read replaces it. Afterwards a step its turn never stored (a stopped one) goes with it.
 */
const settledLive = (model: ThreadViewModel): ThreadViewModel => ({
  ...model,
  live: idleStep,
  unposted: model.snapshotted ? model.unposted : keepingLive(model),
})

/** The unposted steps still waiting after `event`: a read of the thread has them all, a posted step those up to it. */
const unpostedAfter = (unposted: ThreadViewModel['unposted'], event: MessagesEvent): ThreadViewModel['unposted'] => {
  if (unposted.length === 0) return unposted
  if (event._tag === 'Snapshot') return []
  if (event.message.author.kind === 'human') return unposted
  const stamp = TimelineRead.stampOf(event.message)
  return stamp === undefined ? [] : unposted.filter(step => step.runId === stamp.runId && step.step > stamp.step)
}

/**
 * The thread read again from the start: the turn on screen came from a log that is gone, so its state goes, and
 * `opened` moves so the messages and the last run are asked for again. The rows stay drawn until the newest page
 * replaces them (`stale`), the reply that was streaming among them (`unposted`), and the draft and unsent messages are
 * the person's own. A playback asks for nothing.
 */
const readAgain = (model: ThreadViewModel, cursor: number): ThreadViewModel => {
  const idle = { ...idleTurn(model), live: idleStep, toolStatus: {}, runId: '' }
  if (model.replay) return idle

  return {
    ...idle,
    agentFrom: typeof model.agentFrom === 'number' ? cursor : model.agentFrom,
    opened: model.opened + 1,
    since: 0,
    stale: model.messages.length > 0,
    unposted: keepingLive(model),
    turnKnown: model.turnKnown && !model.busy,
    snapshotted: false,
  }
}

/**
 * A turn's end belongs to this page while the run it names is the one it shows, or before that run has an id. A run the
 * page stopped can end after the next turn began (the CLI settles its cancellation late): that answer is the end of a
 * turn nobody shows any more, and the turn that runs keeps its Stop.
 */
const endsTheTurn = (model: ThreadViewModel, runId: string) => model.runId === '' || runId === model.runId

const onAgentEvent = (model: ThreadViewModel, event: AgentEvent): ThreadViewModel => {
  const next = afterAgentEvent(model, event)
  if (next.live.runId === model.live.runId && next.live.step === model.live.step) return next
  // A step told again (its run resumed after a restart) replaces what it said before.
  return { ...next, unposted: keepingLive(model).filter(step => step.runId !== next.live.runId || step.step !== next.live.step) }
}

const afterAgentEvent = (model: ThreadViewModel, event: AgentEvent): ThreadViewModel => {
  return Match.valueTags(event, {
    StepStarted: (event): ThreadViewModel => ({ ...model, live: stepOf(idleStep, event) }),
    PartialDropped: (event): ThreadViewModel => {
      const live = stepOf(model.live, event)
      return { ...model, live: { ...live, text: '', reasoning: '' } }
    },
    TextDelta: (event): ThreadViewModel => {
      const live = stepOf(model.live, event)
      return { ...model, live: { ...live, text: `${live.text}${event.delta}` } }
    },
    ToolCalled: (event): ThreadViewModel => {
      const live = stepOf(model.live, event)
      return {
        ...model,
        live: { ...live, calls: [...live.calls, { callId: event.callId, operationId: event.operationId, input: event.input }] },
        toolStatus: { ...model.toolStatus, [event.callId]: 'running' },
      }
    },
    ToolFinished: (event): ThreadViewModel => ({
      ...model,
      toolStatus: { ...model.toolStatus, [event.callId]: event.isError ? 'failed' : 'done' },
      approvalCallId: model.approvalCallId === event.callId ? '' : model.approvalCallId,
    }),
    ApprovalNeeded: (event): ThreadViewModel => ({ ...model, toolStatus: { ...model.toolStatus, [event.callId]: 'approval' }, approvalCallId: event.callId }),
    TurnFinished: (event): ThreadViewModel => (endsTheTurn(model, event.runId) ? idleTurn(model) : model),
    Interrupted: (event): ThreadViewModel => (endsTheTurn(model, event.runId) ? idleTurn(model) : model),
    SteerDelivery: (event): ThreadViewModel => ({
      ...model,
      steers: advanceSteer(event.state === 'queued' ? model.steers : landedRows(model, event.messageId), event.messageId, {
        state: event.state,
        mode: event.mode,
      }),
    }),
    ReasoningDelta: (event): ThreadViewModel => {
      const live = stepOf(model.live, event)
      return { ...model, live: { ...live, reasoning: `${live.reasoning}${event.delta}` } }
    },
    Compacted: (): ThreadViewModel => model,
    StepFinished: (): ThreadViewModel => model,
  })
}

/** A replay draws the thread as it was at the playhead: no live step, no running call, nothing posted after it. */
const itemsOf = (model: ThreadViewModel) => (model.scrub !== null && model.scrub.status === 'ready' ? replayItemsOf(model, model.scrub) : liveItemsOf(model))

const replayItemsOf = (model: ThreadViewModel, scrub: ThreadReplayState) =>
  liveItemsOf({ ...model, messages: ThreadReplays.transcript(scrub), ownSend: null, live: idleStep, unposted: [], toolStatus: {}, busy: false, steers: {} })

/** A value kept for the exact inputs it was built from, compared by identity. */
interface Kept<A> {
  readonly inputs: ReadonlyArray<unknown>
  readonly value: A
}

/**
 * The value `build` gave for these messages and `inputs` last time, or a new one. Keyed by the message list, so two threads
 * drawn side by side each keep theirs, and a list nobody holds any more takes its value with it.
 */
const keptFor = <A>(
  kept: WeakMap<ReadonlyArray<ThreadMessage>, Kept<A>>,
  messages: ReadonlyArray<ThreadMessage>,
  inputs: ReadonlyArray<unknown>,
  build: () => A,
): A => {
  const known = kept.get(messages)
  if (known !== undefined && known.inputs.length === inputs.length && inputs.every((input, index) => input === known.inputs[index])) return known.value
  const value = build()
  kept.set(messages, { inputs, value })
  return value
}

const keptPosted = new WeakMap<ReadonlyArray<ThreadMessage>, Kept<PostedRows>>()

/** The rows the messages draw, kept while a step streams: a word that arrives reads no posted message again. */
const postedOf = (model: ThreadViewModel, input: TimelineInput): PostedRows =>
  keptFor(
    keptPosted,
    input.messages,
    [
      input.live.runId,
      input.runId,
      input.toolStatus,
      input.me,
      input.defaultAuthor,
      input.busy,
      input.steers,
      input.expanded,
      input.seenThrough,
      input.shares,
      input.sharesUntil,
      model.threadId,
      model.ownSend,
      // `input.names` is built from these two on each call.
      model.names,
      model.pictures,
      // The slots a plugin fills (`partViews`, `partGroups`, `textKind`).
      pageRegistry.of(),
      pageRegistry.of().version(),
    ],
    () => TimelineRead.posted(input),
  )

const liveItemsOf = (model: ThreadViewModel): ReadonlyArray<Item> => {
  const input = inputOf(model)
  // A window that stops before the newest message draws none of what follows that message: the step being written, the
  // working line, a message on its way. The run it is part of still counts as running, so its rows do not fold.
  if (model.later !== null) {
    const settled: TimelineInput = { ...input, live: { ...idleStep, runId: model.live.runId }, unposted: [] }
    return timelineItems(settled, postedOf(model, settled)).flatMap(item =>
      item._tag === 'Working' ? [] : [item._tag === 'TurnEnd' && item.latest ? { ...item, latest: false } : item],
    )
  }
  // A message this page sent shows at once, marked as sending, instead of a bare "Working": a new thread waits seconds
  // for its workspace before the message lands (owner 2026-12-11). A steer joins a running turn and is drawn by its
  // own status.
  const first = firstOf(model)
  const press = first === undefined ? {} : { press: { id: first.id, unconfirmed: first.state === 'unconfirmed', uploading: uploadOf(model, first) } }
  const whole: TimelineInput = model.ownSend === null ? input : { ...input, sending: { ...model.ownSend, ...underPeerKey(model), ...press } }
  return timelineItems(whole, postedOf(model, whole))
}

const ownMessages = new WeakMap<ReadonlyArray<ThreadMessage>, { readonly after: number; readonly own: ReadonlyArray<ThreadMessage> }>()

/** The loaded messages this page may draw: a side chat's own (`after`), else all. The same list for the same messages, as the rows are kept by it. */
const messagesOf = (model: ThreadViewModel): ReadonlyArray<ThreadMessage> => {
  if (model.after === 0) return model.messages
  const known = ownMessages.get(model.messages)
  if (known?.after === model.after) return known.own
  const own = model.messages.filter(message => message.seq > model.after)
  ownMessages.set(model.messages, { after: model.after, own })
  return own
}

/** The cursor of the page before the loaded messages; null when nothing before them is drawn (`after`). */
const earlierOf = (model: ThreadViewModel): number | null => (model.earlier !== null && model.earlier - 1 <= model.after ? null : model.earlier)

// Posted rows keep their input callbacks for as long as the message list lives. Defining these inside inputOf
// shares the avatar lookup's closure over model, keeping every preceding page through model.recent.
const timelineSlots: Pick<TimelineInput, 'pinned' | 'partViews' | 'partGroups'> = {
  pinned: tool => pageRegistry.of().hasItems(`timeline.card:${TimelineRead.kernelTool(tool)}`),
  partViews: kind => pageRegistry.of().hasItems(`timeline.part:${kind}`),
  partGroups: kind => pageRegistry.of().groups(`timeline.part:${kind}`),
}

const inputOf = (model: ThreadViewModel): TimelineInput => {
  return {
    messages: messagesOf(model),
    live: model.live,
    unposted: model.unposted,
    runId: model.runId,
    toolStatus: model.toolStatus,
    me: model.me,
    // Only the owner of both machines reads a thread there, and an installation calls its owner `local` until told otherwise.
    meThere: fleetHostOf(model.threadId) === '' ? undefined : 'local',
    defaultAuthor: `agent:${model.agent.id === '' ? model.threadAgent || 'default' : model.agent.id}`,
    busy: model.busy,
    subagentSince: MirroredWorks.workingSince(model),
    waiting: model.waitingOut,
    inLine: model.inLine,
    place: model.place,
    steers: bubbleSteers(model),
    names: new Map(
      Object.entries(model.names).map(([participant, profile]) => {
        const picture = profile.avatar == null ? '' : (model.pictures[profile.avatar.hash] ?? '')
        return [participant, { ...profile, avatar: picture === '' ? undefined : picture }]
      }),
    ),
    expanded: model.expanded,
    ...timelineSlots,
    textKind: pageRegistry.of().kindOfText,
    foldsOpen: model.workFolds?.open ?? model.foldsOpen,
    nestedSelections: model.workFolds?.nested,
    seenThrough: seenThrough(model),
    shares: model.shares,
    sharesUntil: model.after === 0 ? 0 : model.sharesUntil,
  }
}

/**
 * A press that cannot go yet waits on the page: while the composer reads files, so the words and the picture never travel
 * apart, and while the page has not read whether a turn runs, so it goes as the press it was.
 */
const heldFrom = (model: ThreadViewModel, held: ThreadViewModel['held']): ThreadViewStep => only({ ...model, held })

/** NOTREcode is being started on the machine this thread was put on, so nothing can be sent there yet. */
const startRuns = (model: ThreadViewModel) => model.starting !== null && model.starting.error === ''

/** A send cannot go now but will: the composer's files are read, the machine starts, or it is asked for the folder. */
const waitsToSend = (model: ThreadViewModel) => model.preparing > 0 || startRuns(model) || model.checkingFolder

/** After a wait ended: the press it held goes, unless another wait still runs. */
const releaseHeld = (step: ThreadViewStep): ThreadViewStep => {
  if (step.model.held === '' || waitsToSend(step.model)) return step
  const sent = update({ ...step.model, held: '' }, pressHeld(step.model.held))
  return { ...sent, commands: [...step.commands, ...sent.commands] }
}

/**
 * A thread just reopened: `busy: false` may only mean the page has not read whether a turn runs yet (`turnKnown`), so a
 * press waits on the page (`held`) rather than in the queue. `agent.queue.add` carries the words, the files and the
 * annotations only, while the start the press asked for also carries the agent of another installation it mentions, the
 * folder and route of a thread this page just made and the runtime picked here. A replay asks nothing of the thread: it
 * shows what the recording said.
 */
const turnUnread = (model: ThreadViewModel) => model.threadId !== '' && !model.turnKnown && !model.busy && !model.replay

/**
 * After the page read whether a turn runs (or asked and failed to): the press it held goes now, as the ordinary start it
 * was pressed as when no turn runs, and into the queue when one does -- never into a turn this page has only just seen.
 */
const releaseTurn = (step: ThreadViewStep): ThreadViewStep => {
  if (step.model.held !== 'send' || waitsToSend(step.model) || !step.model.turnKnown) return step
  const open: ThreadViewModel = { ...step.model, held: '' }
  const pressed = open.busy ? queuedDraft(open, '') : update(open, pressHeld('send'))
  return { model: pressed.model, commands: [...step.commands, ...pressed.commands] }
}

/** Ends a start, or puts its refusal away. A press it held goes back to being a draft. */
const withoutStart = (model: ThreadViewModel): ThreadViewStep =>
  model.starting === null
    ? only(model)
    : { model: { ...model, starting: null, held: '' }, commands: [Command.interrupt(StartMachine), Command.interrupt(AwaitStart)] }

/**
 * The new thread's machine changes. Its folder goes along when that machine has it: asked first, since a folder is a path
 * on one machine, and said on the page when it does not (`folderMissing`). Going back finds the folder left behind.
 */
const onHost = (model: ThreadViewModel, host: string): ThreadViewStep => {
  model = { ...model, localWhere: null }
  if (model.addProject) model = { ...model, addProject: 'folder', folderSet: model.folderSet + 1, reopenHost: false }
  const project = model.project === '' ? model.folderMissing : model.project
  const start = { mode: 'folder' as const, base: '', host, vcs: null }
  if (project === '') return { model: { ...model, start, folderMissing: '', checkingFolder: false }, commands: [KeepStart.make({ project: '', host })] }
  return { model: { ...model, project, start, folderMissing: '', checkingFolder: true }, commands: [CheckFolder.make({ host, project })] }
}

/** The message a held press replays once what it waits for is there (`held`). */
const pressHeld = (held: ThreadViewModel['held']): ThreadViewMessage =>
  held === 'queue' ? ThreadViewMessage.SubmittedQueue() : held === 'now' ? ThreadViewMessage.SubmittedNow() : ThreadViewMessage.Submitted({})

const only = (model: ThreadViewModel): ThreadViewStep => ({ model, commands: [] })

/** Every file of this read was taken out of the tray while it ran, which already ended the wait for it. */
const droppedWhole = (model: ThreadViewModel, id: number) => model.dropped.some(({ read }) => read === id) && !model.arriving.some(({ read }) => read === id)

const withoutDropped = (model: ThreadViewModel, id: number | undefined): ThreadViewModel =>
  model.dropped.length === 0 ? model : { ...model, dropped: model.dropped.filter(({ read }) => read !== id) }

/** After a read ended: a later one that ended before it (`early`) comes in now, unless another earlier read still runs. */
const nextRead = (model: ThreadViewModel): ThreadViewStep => {
  const next = model.early.find(entry => !model.arriving.some(({ read }) => read < entry.read))
  return next === undefined ? only(model) : update({ ...model, early: model.early.filter(entry => entry !== next) }, ThreadViewMessage.AddedFiles(next))
}

/** This thread's attachment row holds something a message carries without words: an empty draft sends it alone. */
const sendsAlone = (model: ThreadViewModel) => model.sendable.some(entry => entry.threadId === model.threadId && entry.ids.length > 0)

/** The draft ids this thread's attachment row holds: what a send from this composer lists, and the only drafts it carries. */
const annotationsOf = (model: ThreadViewModel) => {
  const ids = model.sendable.flatMap(entry => (entry.threadId === model.threadId ? entry.ids : []))
  return ids.length === 0 ? {} : { annotations: ids }
}

/**
 * What the attachment rows hold once this thread's went with a press, so the next press cannot take the same drafts. A
 * send that fails gives them back: the row shows them again and lists them again (`ChangedSendable`).
 */
const withoutSendable = (model: ThreadViewModel) => model.sendable.filter(entry => entry.threadId !== model.threadId)

/** The shared draft's revision a send of `text` claims; none while the composer is this page's own. */
const claimOf = (model: ThreadViewModel, text: string) =>
  model.shared.draftId === '' ? {} : { claim: { draftId: model.shared.draftId, seq: model.shared.seq, text } }

/**
 * A sent, queued or steered draft: the page's own input, so what others did before it counts as answered. The composer
 * empties at the press, whichever way the draft goes: the answer can take as long as the turn takes to start (a queued
 * message on a thread whose turn ended is posted and its turn started before `agent.queue.add` answers), and a field still
 * holding the words reads as a press that did nothing. A send that fails puts them back (`restoredFrom`).
 */
const sendingFrom = (model: ThreadViewModel, files: ThreadViewModel['pending'] = [], queuing = ''): ThreadViewModel => ({
  ...model,
  sending: { queuing, draft: model.draft, files, place: model.queuePlace },
  queuePlace: null,
  draft: '',
  pending: model.pending.filter(file => !files.includes(file)),
  sendable: withoutSendable(model),
  guard: null,
  notice: '',
})

/** The composer's message as an entry of `queuing`. */
const entryFrom = (model: ThreadViewModel, id: string, held: QueueEntry['held'] = ''): QueueEntry => ({
  id,
  text: model.draft.trim(),
  files: model.pending,
  place: model.queuePlace,
  annotations: annotationsOf(model).annotations ?? [],
  person: model.me,
  at: WallClock.currentTimeMillis(),
  state: 'sending',
  uploading: null,
  kept: false,
  held,
  lost: 0,
})

/**
 * A send that starts a turn (not a steer into one): the message also shows in the timeline at once (`ownSend`), and is
 * kept as an entry of `queuing` until the server has it. A replay keeps none: it has the answers.
 */
const sendingFresh = (model: ThreadViewModel, key: string): ThreadViewModel => ({
  ...sendingFrom(model, model.pending),
  ownSend: { after: Math.max(newestSeq(model), model.latest), text: model.draft.trim(), files: model.pending, key },
  queuing: model.replay ? model.queuing : [...model.queuing, entryFrom(model, key)],
})

/** Whether a message with files is on its way, which waits for the page's connection. */
const carriesFiles = (entry: QueueEntry) => entry.state === 'sending' && entry.files.length > 0

/** How far a message's files are, or that they wait for the connection: null once only the message itself is left to go. */
const uploadOf = (model: ThreadViewModel, entry: QueueEntry): QueueEntry['uploading'] =>
  model.offline && carriesFiles(entry) ? { done: entry.uploading?.done ?? 0, total: entry.files.length, offline: true } : entry.uploading

/** The entry of the send that starts a turn, while the server has not confirmed it. */
const firstOf = (model: ThreadViewModel) => model.queuing.find(entry => entry.id === model.ownSend?.key)

const withoutFirst = (model: ThreadViewModel): ThreadViewModel => {
  const first = firstOf(model)
  return first === undefined ? model : withoutEntry(model, first.id)
}

/** The id the composer's message is sent under: the one it had before, for the same words taken back or returned. */
const namedPress = (model: ThreadViewModel, correlationId: string) => {
  const { annotations = [] } = annotationsOf(model)
  const text = model.draft.trim()
  const before = model.returned.find(
    // The server took the annotations of a message that did arrive: fewer of them is still the same message.
    each => each.text === text && Equal.equals(each.files, model.pending) && annotations.every(id => each.annotations.includes(id)),
  )
  return before === undefined
    ? { key: pressId(correlationId), returned: model.returned }
    : { key: before.key, returned: model.returned.filter(each => each !== before) }
}

/** The place a draft made of two edited messages goes back to: the one nearer the front. */
const firstPlace = (one: number | null, other: number | null) => (one === null ? other : other === null ? one : Math.min(one, other))

const returnedFrom = ({ id, text, files, annotations }: QueueEntry): ThreadViewModel['returned'][number] => ({ key: id, text, files, annotations })

/**
 * A send that did not land: its words and pictures go back into the composer, before whatever was typed since. What was
 * pressed behind it stays on its rows with Send again, so the first one is retried alone, under its own key. With no
 * thread to hold rows, their words go back too, in the order they were pressed.
 */
const restoredFrom = (model: ThreadViewModel): ThreadViewModel => {
  const sent = model.sending
  if (sent === null) return model
  const homeless = model.threadId === '' ? model.queuing.filter(entry => entry.held !== '') : []
  const first = firstOf(model)
  return {
    ...model,
    ...ImageDraft.join([
      { text: sent.draft, items: sent.files },
      ...homeless.map(entry => ({ text: entry.text, items: entry.files })),
      { text: model.draft, items: model.pending.filter(file => !sent.files.includes(file)) },
    ]),
    ownSend: null,
    returned: first === undefined ? model.returned : [...model.returned, returnedFrom(first)],
    queuing: model.queuing
      .filter(entry => entry !== first && !homeless.includes(entry))
      .map(entry => (entry.held === '' ? entry : { ...entry, held: '', state: 'unconfirmed' })),
    queuePlace: firstPlace(sent.place, model.queuePlace),
  }
}

/** The send was answered: the field holds only what was typed since the press; files nobody posted come back. */
const sentFrom = (model: ThreadViewModel, postedFiles = true): ThreadViewModel => {
  const sent = model.sending
  return {
    ...withoutFirst(model),
    sending: null,
    pending: sent === null || postedFiles ? model.pending : [...sent.files, ...model.pending],
    error: '',
    others: null,
    guard: null,
    sentBy: null,
  }
}

/**
 * A steer of a shared draft right after another person sent or edited (D18: what changed since this page last sent, not
 * a timer) waits for the person's answer on an inline line: Steer anyway or Queue.
 */
const guarded = (model: ThreadViewModel, mode: typeof SteerMode.Type): ThreadViewStep | undefined =>
  model.shared.draftId === '' || model.others === null
    ? undefined
    : { model: { ...model, guard: { ...model.others, now: 0, mode } }, commands: [RaiseGuard.make()] }

/**
 * The draft pressed into the queue, with its pictures, files and annotations: it leaves the composer and shows at once as
 * the queue card's pending row. A press while the last send is still unanswered queues too: Send already emptied the
 * field, so what it holds now goes in order instead of being dropped, and that send keeps its own answer. Behind a send
 * that starts a turn, its thread perhaps still being made, the entry waits here (`withHeldSent`).
 */
const queuedDraft = (model: ThreadViewModel, correlationId: string): ThreadViewStep => {
  const text = model.draft.trim()
  const files = model.pending
  if ((model.threadId === '' && model.sending === null) || (text === '' && files.length === 0 && !sendsAlone(model))) return only(model)
  const { key: id, returned } = namedPress(model, correlationId)
  const more = model.sending !== null
  const held = startsTurn(model) ? 'new' : ''
  const entry = entryFrom(model, id, held)
  const left = more ? { ...model, draft: '', pending: [], queuePlace: null, sendable: withoutSendable(model), notice: '' } : sendingFrom(model, files, id)
  return {
    model: { ...left, returned, queuing: [...model.queuing, entry] },
    commands: held !== '' ? [] : [queueTurn(model, entry, more ? {} : claimOf(model, text))],
  }
}

/** `/<name> <words>` as the whole message: the name, then the words over any number of lines. */
const typedCommandPattern = /^\/([a-z][a-z0-9-]*)\s+(\S[\s\S]*)$/u

/**
 * The step that runs a draft naming a command that takes words (`ComposerCommand.words`: `/btw <question>`) in place of
 * posting it, or undefined: any other draft is a message. With files attached it is one too, since a command takes none.
 */
const typedCommand = (model: ThreadViewModel): ThreadViewStep | undefined => {
  if (model.threadId === '' || model.pending.length > 0) return undefined
  const [, slash = '', words = ''] = typedCommandPattern.exec(model.draft.trim()) ?? []
  const command = slash === '' ? undefined : pageRegistry.of().composerCommand(slash)
  if (command?.words === undefined || command.run._tag !== 'Page') return undefined

  return {
    model: { ...model, draft: '', queuePlace: null, notice: '' },
    commands: [RunTypedCommand.make({ command: { id: command.run.command, input: { ...command.run.input, [command.words]: words } } })],
  }
}

/** `agent.queue.add` for one entry, or what else is asked about it. */
const queueTurn = (
  { threadId }: ThreadViewModel,
  { id, text, files, annotations, place }: QueueEntry,
  more: Partial<Pick<Parameters<typeof QueueTurn.make>[0], 'claim' | 'again' | 'withdraw'>>,
) => QueueTurn.make({ threadId, id, text, files, annotations, place, ...more })

/** The send that is to start a turn is unanswered: a message queued now would reach an idle thread and go before it. */
const startsTurn = (model: ThreadViewModel) => model.sending !== null && model.sending.queuing === '' && model.runId === ''

/** What was pressed behind a send goes once that send has its turn, in the order it was pressed. */
const withHeldSent = (step: ThreadViewStep): ThreadViewStep => {
  const { model } = step
  if (model.threadId === '' || startsTurn(model) || !model.queuing.some(entry => entry.held !== '')) return step
  return {
    ...step,
    model: { ...model, queuing: model.queuing.map(entry => (entry.held === '' ? entry : { ...entry, held: '' })) },
    commands: [
      ...step.commands,
      ...model.queuing.filter(entry => entry.held !== '').map(entry => queueTurn(model, entry, entry.held === 'again' ? { again: true } : {})),
    ],
  }
}

/**
 * The entries this person's queue card draws: another person's, on a shared browser, wait for their own page, and the
 * message that starts a turn is drawn in the timeline.
 */
const ownQueuing = (model: ThreadViewModel) =>
  model.queuing.filter(entry => entry.id !== model.ownSend?.key && (entry.person === '' || model.me === '' || entry.person === model.me))

/** How many messages wait, the pressed ones no read holds yet included; undefined while neither says anything. */
const queuedCount = (model: ThreadViewModel): number | undefined => {
  const own = ownQueuing(model).map(entry => entry.id)
  return model.queueIds === null && own.length === 0 ? undefined : new Set([...(model.queueIds ?? []), ...own]).size
}

const entryOf = (model: ThreadViewModel, answer: { readonly threadId: string; readonly id: string }) =>
  answer.threadId === model.threadId ? model.queuing.find(entry => entry.id === answer.id) : undefined

const withEntry = (model: ThreadViewModel, id: string, change: Partial<QueueEntry>): ThreadViewModel => ({
  ...model,
  queuing: model.queuing.map(entry => (entry.id === id ? { ...entry, ...change } : entry)),
})

const withoutEntry = (model: ThreadViewModel, id: string): ThreadViewModel => ({ ...model, queuing: model.queuing.filter(entry => entry.id !== id) })

/** The composer's own wait ends with the entry it went to the queue as. */
const answeredFrom = (model: ThreadViewModel, id: string): ThreadViewModel => (model.sending?.queuing === id ? sentFrom(model) : model)

/** The server holds the entry: its row waits for the card's next read, asked by `queued`. */
const arrivedFrom = (model: ThreadViewModel, answer: { readonly threadId: string; readonly id: string }): ThreadViewModel =>
  entryOf(model, answer) === undefined ? model : { ...withEntry(answeredFrom(model, answer.id), answer.id, { state: 'queued' }), queued: model.queued + 1 }

/**
 * A draft of annotations alone while a turn runs: it goes to the queue, which takes the drafts with it (the annotations
 * plugin's `agent.queue.add` prepare).
 */
const annotationsAlone = (model: ThreadViewModel) => model.busy && model.draft.trim() === '' && model.pending.length === 0 && sendsAlone(model)

/** The whole queue sent at once: its rows say so in this same update, and a second press meanwhile sends nothing twice. */
const sendWholeQueue = (model: ThreadViewModel): ThreadViewStep =>
  model.threadId === '' || model.sendingAll !== null
    ? only(model)
    : { model: { ...model, sendingAll: 'sending' }, commands: [SteerQueued.make({ threadId: model.threadId }), AwaitSendAll.make({})] }

/** An empty draft over a running turn: Send now sends the whole queue into it (dshfiles' Cmd+Enter). */
const emptyOverTurn = (model: ThreadViewModel) =>
  model.busy && model.draft.trim() === '' && model.pending.length === 0 && model.sending === null && !annotationsAlone(model)

const steerNow = (model: ThreadViewModel, correlationId: string): ThreadViewStep => {
  if (model.busy && annotationsAlone(model)) return queuedDraft(model, correlationId)
  const text = model.draft.trim()
  if (emptyOverTurn(model)) return sendWholeQueue(model)
  if (!model.busy || (text === '' && model.pending.length === 0)) return only(model)
  if (model.runId === '' && model.sending === null) return queuedDraft(model, correlationId)
  const guard = guarded(model, 'now')
  if (guard !== undefined) return guard
  return pressSteer(model, text, 'now', correlationId)
}

const pressSteer = (model: ThreadViewModel, text: string, mode: typeof SteerMode.Type, correlationId: string): ThreadViewStep => {
  const input: typeof SteerInput.Type = {
    runId: model.runId,
    threadId: model.threadId,
    text,
    files: model.pending,
    mode,
    correlationId,
    ...annotationsOf(model),
    ...claimOf(model, text),
  }
  const at = WallClock.currentTimeMillis()
  const order = Math.max(at, model.steerOrder + 1)
  const state = model.sending === null ? 'sending' : 'waiting'
  const saved = model.replay || model.me === '' || model.threadId === '' ? undefined : steerOutbox.keep(model.me, { input, order, state }, at)
  if (saved?.kept === false) return only({ ...model, error: 'This browser could not save the message. Free some storage and send again.' })
  const steer = saved?.input ?? input
  const cleared = { ...sendingFrom(model, model.pending), steerOrder: order }
  if (model.sending === null && cleared.sending !== null)
    return { model: { ...cleared, sending: { ...cleared.sending, steer } }, commands: [SteerTurn.make(steer)] }
  return only({ ...cleared, sending: model.sending, waitingSteers: [...model.waitingSteers, steer] })
}

/** Both the queue read and the write reply can acknowledge a press. Take the next steer only once. */
const withWaitingSteer = (step: ThreadViewStep): ThreadViewStep => {
  const { model } = step
  if (model.waitingSteers.length === 0 || model.sending !== null) return step
  const [next, ...rest] = model.waitingSteers
  if (next === undefined) return step
  if (!model.busy || (next.runId !== '' && model.runId !== next.runId)) {
    const drafts = model.waitingSteers.map(steer => ({ text: steer.text, items: steer.files }))
    const restored = ImageDraft.join([...drafts, { text: model.draft, items: model.pending }])
    return { ...step, model: { ...model, ...restored, waitingSteers: [] } }
  }
  if (model.runId === '') return step
  const saved = model.replay ? undefined : steerOutbox.started({ ...next, person: model.me }, next.correlationId, model.runId)
  const steer = saved?.input ?? { ...next, runId: model.runId }
  const sending = { queuing: '', draft: next.text, files: next.files, place: null, steer }
  return {
    ...step,
    model: { ...model, waitingSteers: rest, sending },
    commands: [...step.commands, SteerTurn.make(steer)],
  }
}

/**
 * The agent and model a send names: none while the composer only shows the listed default, so the server starts the
 * thread on the installation's route ("Use for new threads") rather than on a default agent that has no model.
 */
const askedAgent = (model: ThreadViewModel): ThreadViewModel['agent'] =>
  !model.agentPicked && model.agent.id === model.defaultAgent.id && model.agent.model === model.defaultAgent.model ? { id: '', model: '' } : model.agent

/**
 * The role a pick of `agent` means: a profile that is the thread's own default is no role of its own, so its one
 * representation is `''` -- the one a stored `agent-loop.agent` and a pick from the agent select both use, checked
 * against the default agent `agents.list` names rather than by each caller.
 */
const roleNamed = (model: ThreadViewModel, agent: string): string => (agent === model.defaultAgent.id ? '' : agent)

/**
 * The thread's agent profile: this page's pick, else the one stored on the thread (`agents.ofThread`) when it is a
 * profile and not the default; `''` runs the default profile.
 */
const roleOf = (model: ThreadViewModel): string => {
  if (model.role !== null) return roleNamed(model, model.role)
  return model.profiles.includes(model.threadAgent) ? roleNamed(model, model.threadAgent) : ''
}

/** Who a send names: the role when there is one (its turn keeps the model route), else the picked runtime or agent. */
const sentAgent = (model: ThreadViewModel): ThreadViewModel['agent'] => {
  const role = roleOf(model)
  const asked = askedAgent(model)
  return role === '' ? asked : { id: role, model: model.route === null ? '' : asked.model }
}

/**
 * The agent of another installation a message is written to (M54): the first `@agent:<handle>@<did>` it mentions,
 * offered by the `@` list in a thread that installation shares. Its turn runs where that agent lives, on its model, so
 * the send names it in place of this page's pick (and no route of this page's): the message is delivered to it there.
 */
const peerAgentOf = (text: string): string | undefined =>
  Mentions.parse(text).find(mention => mention.kind === 'agent' && /^[^@]+@did:[^@]+$/u.test(mention.target))?.target

/** What starts the turn of a press: the thread and its first message, or the message in the thread there is. */
const startOf = (
  model: ThreadViewModel,
  press: Pick<QueueEntry, 'text' | 'files' | 'annotations'> & { readonly key: string; readonly posted?: boolean },
  claim: ReturnType<typeof claimOf> = {},
) => {
  const { key: correlationId, text, files, annotations, posted } = press
  // A new thread keeps its files pending until it exists; `CreatedThread` sends them.
  if (model.threadId === '')
    return CreateThread.make({
      text,
      title: text === '' ? (files[0]?.name ?? 'Files') : text,
      project: model.project,
      listFolder: model.listFolder,
      start: model.start,
      settings: model.drafted,
      correlationId,
      textOnly: files.length === 0,
    })
  const peer = peerAgentOf(text)
  const sent = peer === undefined ? sentAgent(model) : { id: peer, model: '' }
  return SendMessage.make({
    threadId: model.threadId,
    text,
    agentId: sent.id,
    model: sent.model,
    effort: model.effort,
    route: peer === undefined ? model.route : null,
    // A thread this page just made has not stored its route yet.
    keepRoute: model.agentFrom === 'run',
    files,
    correlationId,
    ...naming(annotations),
    ...(posted === undefined ? {} : { posted }),
    ...(model.setup === null ? {} : { workspace: model.setup }),
    ...(Object.keys(model.drafted).length === 0 ? {} : { settings: model.drafted }),
    ...claim,
  })
}

/** The message that starts a turn goes again under its own id; `posted`: the server has it and only its turn is left to start. */
const sendAgain = (model: ThreadViewModel, posted: boolean): ThreadViewStep => {
  const { ownSend } = model
  if (ownSend === null) return only(model)
  const { lost: _lost, ...open } = ownSend
  const { key, text, files } = open
  const annotations = firstOf(model)?.annotations ?? []
  return {
    model: { ...withEntry(model, key, { state: 'sending' }), ownSend: open, error: '' },
    commands: [startOf(model, posted ? { key, text, files: [], annotations: [], posted } : { key, text, files, annotations })],
  }
}

/**
 * The server has the message that starts a turn. `lost`: its call ended without an answer, so its turn may not have
 * started. A call that is only late goes on: asking again would cancel the start it waits for.
 */
const firstArrived = (model: ThreadViewModel, lost: boolean): ThreadViewStep => {
  const known = { ...withoutFirst(model), ownSend: model.ownSend === null ? null : { ...model.ownSend, posted: true } }
  if (!lost) return only(known)
  return model.runId === '' ? sendAgain(known, true) : only({ ...sentFrom(known), agentFrom: known.agentFrom === 'run' ? null : known.agentFrom })
}

const alreadySent = 'That message had already been sent.'
const sentBefore = 'The server may already have this message. Sending the same words again will not post it twice.'

/** Edit (`back`) or Delete on a message the server has not confirmed. */
const letGo = (model: ThreadViewModel, id: string, back: boolean): ThreadViewStep => {
  const entry = model.queuing.find(each => each.id === id)
  if (entry === undefined) return only(model)
  if (entry === firstOf(model)) {
    // Nothing is left to hold the rows of a thread that does not exist: their words go back in both cases.
    const { returned, ...restored } = restoredFrom(back || model.sending === null ? model : { ...model, sending: { ...model.sending, draft: '', files: [] } })
    const left = back ? { ...restored, returned } : model.threadId === '' ? { ...restored, returned: model.returned } : withoutFirst(model)
    return {
      model: {
        ...left,
        ownSend: null,
        sending: null,
        busy: model.busy && model.runId !== '',
        agentFrom: model.agentFrom === 'run' ? null : model.agentFrom,
        error: '',
        notice: back ? `Taken back. ${sentBefore}` : 'Deleted here. If the server already had it, it can still appear in a thread.',
      },
      commands: [model.threadId === '' ? Command.interrupt(CreateThread) : Command.interrupt(SendMessage, { threadId: model.threadId })],
    }
  }
  const left = withoutEntry(model.sending?.queuing === id ? { ...model, sending: null } : model, id)
  return {
    model: {
      ...left,
      notice: '',
      ...(back
        ? {
            ...ImageDraft.join([
              { text: entry.text, items: entry.files },
              { text: model.draft, items: model.pending },
            ]),
            queuePlace: firstPlace(entry.place, model.queuePlace),
            returned: [...model.returned, returnedFrom(entry)],
          }
        : {}),
      // Never sent: its annotations are still this page's to give back. The server gives back those it took.
      ...(entry.held === 'new' && entry.annotations.length > 0
        ? { sendable: [...model.sendable, { threadId: model.threadId, item: '', ids: entry.annotations }] }
        : {}),
    },
    commands: entry.held === 'new' ? [] : [queueTurn(model, entry, { withdraw: true })],
  }
}

// A reopened thread may already be on a different turn. These presses are evidence only,
// never input to withWaitingSteer or to the current draft.
const recoveredPresses = (person: string, threadId: string) => {
  const recoveredSteers = person === '' || threadId === '' ? [] : steerOutbox.recover({ person, threadId })
  return { recoveredSteers, steerOrder: recoveredSteers.at(-1)?.order ?? 0 }
}

const settleSteers = (before: ThreadViewModel, step: ThreadViewStep): ThreadViewStep => {
  const { model } = step
  if (model.replay || model.me === '' || (before.messages === model.messages && before.recoveredSteers === model.recoveredSteers)) return step
  const active = model.sending?.steerConfirmed ? undefined : model.sending?.steer
  if (!active && model.recoveredSteers.length === 0) return step
  const arrived = steerOutbox.receipts(
    { person: model.me, threadId: model.threadId },
    model.messages.filter(item => item.author.kind === 'human'),
  )
  const sending = active && model.sending && arrived(active) ? { ...model.sending, steerConfirmed: true } : model.sending
  const recoveredSteers = model.recoveredSteers.filter(entry => entry.state === 'waiting' || !arrived(entry.input))
  return sending === model.sending && recoveredSteers.length === model.recoveredSteers.length
    ? step
    : { ...step, model: { ...model, sending, recoveredSteers } }
}

/**
 * Messages came: one this page still waits for is here, whatever its own call says, so no message stands twice. One that
 * was taken back is named: its words are in the composer too.
 */
const landed = (before: ThreadViewModel, step: ThreadViewStep): ThreadViewStep => {
  const { model } = step
  if (model.replay || model.messages === before.messages || (model.queuing.length === 0 && model.returned.length === 0)) return step
  const idsIn = (messages: ThreadViewModel['messages']) =>
    new Set(messages.flatMap(message => (message.author.kind === 'human' ? [message.correlationId] : [])))
  const here = idsIn(model.messages)
  const first = firstOf(model)
  const waited = model.queuing.filter(entry => entry !== first && here.has(entry.id))
  const held = idsIn(before.messages)
  const next = waited.reduce((left, { id }) => ({ ...withoutEntry(answeredFrom(left, id), id), queued: left.queued + 1 }), model)
  const told = model.returned.some(({ key }) => here.has(key) && !held.has(key)) ? { ...next, notice: alreadySent } : next
  if (first === undefined || !here.has(first.id)) return told === model ? step : { ...step, model: told }
  const arrived = firstArrived(told, model.ownSend?.lost === true)
  return { ...step, model: arrived.model, commands: [...step.commands, ...arrived.commands] }
}

const submitted = (model: ThreadViewModel, correlationId: string): ThreadViewStep => {
  if (model.sending !== null) return queuedDraft(model, correlationId)
  // A press before the page read whether a turn runs waits on the page, not in the queue (`turnUnread`).
  if (turnUnread(model)) return heldFrom(model, 'send')
  if (model.busy && annotationsAlone(model)) return queuedDraft(model, correlationId)
  const text = model.draft.trim()
  if (model.busy && model.runId === '') return queuedDraft(model, correlationId)
  if (text === '' && model.pending.length === 0 && (model.busy || !sendsAlone(model))) return only(model)
  if (model.busy) return guarded(model, 'next-step') ?? pressSteer(model, text, 'next-step', correlationId)
  // A start on another machine takes no drafted settings: that machine's own server makes the thread and runs its first
  // turn, so the mode would be dropped and the thread would run under its mode, possibly full access, while the menu named
  // the one picked here. Nothing is sent: the words stay, and the reason names the two ways out.
  const elsewhere = model.threadId === '' && model.start.host !== '' ? model.drafted[modeSetting] : undefined
  if (elsewhere !== undefined) {
    const said = explainError(
      new DraftedModeElsewhere({
        message: `The approval mode you picked cannot be written on another machine, and that machine would run the thread under its own`,
        hint: 'Reset the approval mode to the one the thread inherits, or start the thread on this machine, then send',
      }),
    )
    return only({ ...model, error: said.text, errorTag: said.tag })
  }
  const named = namedPress(model, correlationId)
  // A replay sends nothing, and matches the copy by its author where the recording named no press.
  const key = model.replay ? correlationId : named.key
  const press = { key, text, files: model.pending, annotations: annotationsOf(model).annotations ?? [] }
  const left = { ...sendingFresh(model, key), returned: named.returned, busy: true }
  return {
    // The previous run is over: a run id set again means this send's run, or another page's that won the revision. Its
    // step goes too, or the finished turn reads as running until the new one starts and its footer blinks out and back.
    model: model.threadId === '' ? { ...left, elsewhere: null } : { ...left, runId: '', live: idleStep, unposted: [] },
    commands: [startOf(model, press, claimOf(model, text))],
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

/** A thread another installation hosts is opened by its resource id: this page's messages come back under its peer key. */
const underPeerKey = (model: ThreadViewModel) => ({ underPeerKey: hostedElsewhere(model.threadId) })

/** Whether a message is the stored copy of this page's last send. */
const echoesOwn =
  (model: ThreadViewModel) =>
  (message: ThreadMessage): boolean =>
    model.ownSend !== null && message.author.kind === 'human' && TimelineRead.echoesSend(message, model.me, { ...model.ownSend, ...underPeerKey(model) })

/** The stored copy was read: its place is kept, for when the copy is no longer among the loaded messages. */
const placedSend = (before: ThreadViewModel, model: ThreadViewModel): ThreadViewModel => {
  const sent = model.ownSend
  if (sent === null || sent.seq !== undefined || model.messages === before.messages) return model
  const copy = model.messages.find(echoesOwn(model))
  return copy === undefined ? model : { ...model, ownSend: { ...sent, seq: copy.seq } }
}

/**
 * The server's copy of this page's send shows the pictures the person picked, by their bytes, until nothing: its
 * thumbnails would otherwise blank the pictures the sending bubble already showed while they load.
 */
const sentThumbs = (model: ThreadViewModel, arrived: ReadonlyArray<ThreadMessage>): Record<string, string> => {
  const sent = model.ownSend
  if (sent === null) return {}
  const echoes = echoesOwn(model)
  const echo = arrived.find(echoes)
  if (echo === undefined || model.messages.some(echoes)) return {}
  const picked = sent.files.filter(file => Attachments.isImage(file.mediaType))
  const posted = echo.parts.flatMap(part => (part._tag === 'AttachmentRef' && Attachments.isImage(part.mediaType) ? [part] : []))
  return Object.fromEntries(
    posted.flatMap((part, index) => {
      const file = (part.imageRef === undefined ? undefined : picked.find(each => each.imageRef === part.imageRef)) ?? picked[index]
      return file === undefined ? [] : [[part.uri, file.dataUrl]]
    }),
  )
}

/**
 * Reads the thread's turns again when the thread or its newest message moved since the last read: a turn that arrives
 * while the page is open appears on the rail without a reload. Only the newest turn can still change, so the read starts
 * there (`from`); every message of a running agent asks, and the whole list is the size of the thread to read. One read at
 * a time: the messages that arrive meanwhile are read together once it answers.
 */
const withTurns = (step: ThreadViewStep): ThreadViewStep => {
  const model = step.model
  if (model.threadId === '' || model.replay) return step
  const newest = model.messages.reduce((top, item) => Math.max(top, item.seq), model.latest)
  const key = `${model.threadId}:${String(newest)}`
  if (key === model.turnsFor || model.turnsReading !== '') return step
  return askTurns(step, key, model.turns.at(-1)?.seq ?? 0)
}

/** A read of the newest turns always carries their words: they are few, and the rail's newest card shows them. */
const askTurns = (step: ThreadViewStep, key: string, from: number): ThreadViewStep => {
  const { threadId, turnsWords, wordsWanted } = step.model
  const asked = `${key}:${String(from)}`
  const words = from > 0 || turnsWords || wordsWanted
  return {
    ...step,
    model: { ...step.model, turnsFor: key, turnsReading: asked },
    commands: [...step.commands, LoadTurns.make({ threadId, asked, from, words })],
  }
}

/** The words, read whole once they are wanted, when no read is on its way: one on its way asks for them when it answers. */
const withWords = (step: ThreadViewStep): ThreadViewStep => {
  const { turnsWords, wordsWanted, turnsReading, turnsFor } = step.model
  return turnsWords || !wordsWanted || turnsReading !== '' || turnsFor === '' ? step : askTurns(step, turnsFor, 0)
}

/**
 * Whether the newest page read after the event log began again still belongs to the rows drawn. A thread restored from a
 * backup ends before them, or holds another message in the place of one of them.
 */
const sameThread = (model: ThreadViewModel, page: ReadonlyArray<ThreadMessage>): boolean => {
  const drawn = new Map(model.messages.map(item => [item.seq, item.id]))
  return newestIn(page) >= newestSeq(model) && page.every(item => (drawn.get(item.seq) ?? item.id) === item.id)
}

const receivedMessages = (before: ThreadViewModel, event: MessagesEvent): ThreadViewStep => {
  // A thread that names no model goes on with the one it last answered on, so one it records moves what the box names.
  const moved = event._tag === 'Delta' && ModelChanges.changeOf(event.message) !== undefined
  return joinedMessages(moved ? { ...before, modelMoves: before.modelMoves + 1 } : before, event)
}

const joinedMessages = (model: ThreadViewModel, event: MessagesEvent): ThreadViewStep => {
  const arrived = event._tag === 'Snapshot' ? event.messages : [event.message]
  const queued = personLanded(model, arrived) ? model.queued + 1 : model.queued
  if (model.stale) {
    // What the new log holds is unknown until its newest page arrives: a message alone would join rows that may be gone.
    if (event._tag === 'Delta') return only({ ...model, queued })
    // The server restarted: the thread is the same one, so a reader further up keeps the rows they are reading.
    if (!model.following && sameThread(model, event.messages)) return joinedMessages({ ...model, stale: false }, event)
    const read = joinedMessages(
      { ...model, stale: false, messages: [], kept: noneKept, earlier: null, later: null, latest: 0, latestDrawn: 0, trimmed: true },
      event,
    )
    return model.later === null ? read : { ...read, commands: [...read.commands, landOnNewest(read.model.later)] }
  }
  // A window that stops before the newest message (`later`): one arriving now would be drawn past a hole, so it waits for
  // the reader to come back down, which reads the pages up to it. A redialed socket's snapshot is news of the same kind:
  // it says how far the thread goes and leaves the reader where they are.
  if (model.later !== null) {
    return withTurns(
      only({
        ...model,
        queued,
        snapshotted: true,
        unposted: unpostedAfter(model.unposted, event),
        latest: arrived.reduce((top, item) => Math.max(top, item.seq), model.latest),
        latestDrawn: newestDrawn(model, arrived),
      }),
    )
  }
  // A bounded snapshot after a reopen can start past the cached rows: keep them only when they reach its page. A snapshot
  // is the newest page again.
  const pageStart = event._tag === 'Snapshot' ? event.earlier : undefined
  const reaches = pageStart === undefined || pageStart === null || model.messages.some(item => item.seq >= pageStart - 1)
  // The page starts past the rows of a reader further up: theirs stay, and the messages in between are read when they come
  // back down (`later`). Only a reader at the newest message is shown the new page.
  if (!reaches && !model.following && model.messages.length > 0) return joinedMessages({ ...model, later: newestSeq(model), trimmed: true }, event)
  const kept = reaches ? model.messages : model.messages.filter(item => item.seq >= pageStart)
  // A resumed watch (a redialed socket) pages from its cursor, so its `earlier` says nothing of the pages before the
  // cached rows: while those rows stay the oldest loaded, the page before them is still theirs to read.
  const cachedOldest = kept[0]?.seq
  const keepsCursor = cachedOldest !== undefined && cachedOldest < (arrived[0]?.seq ?? Number.POSITIVE_INFINITY)
  // A resumed watch snapshots only the messages after its cursor, so merge by id instead of replacing. The notice stays:
  // a new thread's first snapshot can land after its send failed, and holds the very message that got no answer.
  const messages = upsertAll(kept, arrived)
  // Keep the watch intact until the first page tells us which people this thread still needs.
  // Other reads in this thread (for example a "sent by" line) already have their ids in askedNames.
  const firstPage = !model.snapshotted && event._tag === 'Snapshot' && !model.replay && Record.size(model.names) > 0
  const needed = firstPage ? new Set([...messages.flatMap(authorIds), ...model.askedNames]) : undefined
  const loaded = withThumbs(
    {
      ...model,
      messages,
      ...(needed === undefined
        ? undefined
        : profilesWithPictures(
            model,
            Record.filter(model.names, (_, id) => needed.has(id)),
          )),
      queued,
      unposted: unpostedAfter(model.unposted, event),
      earlier: event._tag === 'Snapshot' && !keepsCursor ? (event.earlier ?? null) : model.earlier,
      thumbs: { ...sentThumbs(model, arrived), ...model.thumbs },
      snapshotted: model.snapshotted || event._tag === 'Snapshot',
      // More than a page arrived while the link was down: the reader is at the newest message and stays there. The line
      // this thread opened on is far above by now, and going to it would take them to messages they have read past.
      trimmed: model.trimmed || (model.snapshotted && !reaches),
    },
    arrived,
  )
  // A playback has no participants service to ask, and its archive holds no answer: it keeps the participant ids
  // the recording named. Asking would generate a message the recording never witnessed, so the run would stop as a
  // divergence (`replay/player.ts`) over a label that is only decorative.
  const nameless = loaded.model.replay ? [] : missingNames(loaded.model, arrived)
  // Following: a reply drawn as it arrives moves the place at once, so no line shows while the report is on its way.
  const place = loaded.model.seen
  const follows = place.thread === loaded.model.threadId && place.line === 'follow' && loaded.model.away === null
  const newest = loaded.model.messages.at(-1)?.seq ?? 0
  const seen = reportSeen({
    ...loaded.model,
    askedNames: [...loaded.model.askedNames, ...nameless],
    seen: follows ? { ...place, seq: Math.max(place.seq, newest) } : place,
  })
  const limited = bounded(seen)
  return withTurns({
    model: limited.model,
    commands: [
      ...loaded.commands,
      ...(nameless.length === 0 ? [] : [ResolveNames.make({ ids: nameless })]),
      ...limited.commands,
      // A playback reads nothing of its own: the recording holds the answers its reads got.
      ...(loaded.model.replay ? [] : wholeBodies(limited.model, arrived)),
    ],
  })
}

/**
 * Reports the newest message shown once this thread's place was read (reporting before would erase the "Since you left"
 * line the open is about to draw). A replay reads a recording, not the thread: it reports nothing.
 */
const reportSeen = (current: ThreadViewModel): ThreadViewStep => {
  const model = settleLine(current)
  const newest = model.messages.reduce((top, item) => Math.max(top, item.seq), 0)
  if (model.replay || model.away !== null || model.threadId === '' || model.seen.thread !== model.threadId || newest <= model.reported) return only(model)
  return { model, commands: [SeeThread.make({ threadId: model.threadId, seq: newest })] }
}

/**
 * Lets go of the pages far from the reader once the window holds more than `limit` messages: the pane says which are far
 * (`MeasureWindow`). Not while a read walks the thread on purpose: a jump and an open's unread line page back to
 * theirs, and a Find bar's restore waits for its row. The bar's own search asks the server, so trimming works while it is
 * open (`MeasuredWindow` keeps its match and jump place).
 */
const bounded = (step: ThreadViewStep, limit = windowLimit): ThreadViewStep => {
  const model = step.model
  if (model.messages.length <= limit || model.replay || model.scrub !== null || model.seek !== null || model.find.restoreAfter !== null) return step
  if (step.commands.some(command => command.name === 'LoadEarlier' || command.name === 'RevealMessage' || command.name === 'MeasureWindow')) return step
  // The rows drawn may not change while the scroll moves: measure once it rests (`ScrollRested`).
  if (scrollMotion.isMoving())
    return { ...step, model: { ...model, due: { ...model.due, trim: model.due.trim === null ? limit : Math.min(model.due.trim, limit) } } }
  return {
    ...step,
    commands: [...step.commands, MeasureWindow.make({ threadId: model.threadId, opened: model.opened, scroller: scopedId('thread-scroll') })],
  }
}

/**
 * Zulip lands on the first unread message however far back it is: a place up to a page above the loaded tail has that
 * page read, so the window still reaches the newest message; one further back moves the window there (`LoadAround`).
 */
const reachLine = (step: ThreadViewStep): ThreadViewStep => seekMessage(reachUnread(step))

type Said = Extract<Item, { readonly _tag: 'User' | 'Prose' }>
const isSaid = (item: Item): item is Said => item._tag === 'User' || item._tag === 'Prose'

/** The newest message the timeline draws at or before `seq`, else the first it draws after: a tool's own message has no row. */
const saidNear = (model: ThreadViewModel, seq: number): string | undefined => {
  const before = new Set(model.messages.filter(item => item.seq <= seq).map(item => item.id))
  const said = rowsOf(model).filter(isSaid)
  return (said.findLast(item => before.has(item.messageId)) ?? said[0])?.messageId
}

/** Whether the loaded window holds what a jump waits for; the end of the thread on either side is as far as it goes. */
const holds = (model: ThreadViewModel, seek: { readonly messageId: string; readonly seq?: number }): boolean => {
  if (seek.messageId !== '') return model.messages.some(item => item.id === seek.messageId)
  const place = seek.seq ?? 0
  return ((model.messages[0]?.seq ?? 0) <= place || model.earlier === null) && (model.later === null || place <= model.later)
}

/**
 * The newest message this person sent: among the loaded ones, else in the thread's turns, which name every message a
 * person sent however far back. Null while neither holds one.
 */
const ownNewest = (model: ThreadViewModel): { readonly messageId: string; readonly seq: number } | null => {
  if (model.me === '') return null
  const loaded = model.messages.findLast(item => item.author.kind === 'human' && item.author.id === model.me)
  const turn = model.turns.findLast(each => each.by === model.me)
  if (loaded !== undefined && loaded.seq >= (turn?.seq ?? 0)) return { messageId: loaded.id, seq: loaded.seq }
  return turn === undefined ? null : { messageId: '', seq: turn.seq }
}

/** What a jump under way says, at the composer's edge; `''` when none waits for its page. A kept place is not a jump. */
const goingWords = ({ seek }: ThreadViewModel): string => {
  if (seek === null || seek.tries === 0 || seek.restore === true) return ''
  if (seek.waitsFor === undefined) return 'Going to the message'
  return seek.waitsFor === 'server' ? 'Going to the message: waiting for the server' : 'Going to the message: waiting for the connection'
}

/**
 * Ends the reads of the pages beside the window, which a jump is about to replace: the server takes a thread's pages in
 * turn. They stay asked for (`asking`), so their watch asks again if the jump brings nothing.
 */
const giveWay = (model: ThreadViewModel): ThreadViewStep['commands'] => {
  const { earlier, later } = model.asking
  return [...(earlier === null ? [] : [Command.interrupt(LoadEarlier)]), ...(later === null ? [] : [Command.interrupt(LoadLater)])]
}

/** One more ask for the page around a jump's message, and the watch that asks again when it brings nothing. */
const askPlace = (step: ThreadViewStep, seek: NonNullable<ThreadViewModel['seek']>): ThreadViewStep => {
  const { threadId, opened } = step.model
  const tries = seek.tries + 1
  const place = { threadId, opened, messageId: seek.messageId, seq: seek.seq ?? 0, tries }
  return {
    ...step,
    model: { ...step.model, seek: { ...seek, tries } },
    commands: [...step.commands, ...giveWay(step.model), LoadAround.make(place), WatchPlace.make(place)],
  }
}

/**
 * Telegram's and Slack's jump to an old message: the page around a message the window does not hold is read once, then
 * the drawn rows grow to its row and the row is revealed. Nothing between it and the newest message is read or drawn.
 */
const seekMessage = (step: ThreadViewStep): ThreadViewStep => {
  const model = step.model
  const seek = model.seek
  if (seek === null || model.messages.length === 0) return step
  if (!holds(model, seek) && !model.replay) return seek.tries > 0 ? step : askPlace(step, seek)
  // Find in thread, a match inside a tool call: open its row once the page around its message landed.
  if (seek.callId !== undefined && seek.callId !== '' && !model.replay) {
    const callId = seek.callId
    const expanded = model.expanded.includes(callId) ? model.expanded : [...model.expanded, callId]
    const next = { ...model, expanded, seek: null, stoppedAt: null, trimmed: true }
    return {
      ...step,
      model: next,
      commands: [...step.commands, RevealCall.make({ root: seek.root, callId }), ...wholeBodies(next)],
    }
  }
  // A message a side chat only shares with its thread was asked for by name: the shared ones are drawn, never a miss.
  const sought = model.messages.find(item => item.id === seek.messageId)?.seq ?? seek.seq ?? Infinity
  if (sought <= model.after) return seekMessage({ ...step, model: { ...model, after: 0 } })
  const rows = rowsOf(model)
  const drawn = rows.some(item => isSaid(item) && item.messageId === seek.messageId)
  const messageId = drawn ? seek.messageId : saidNear(model, model.messages.find(item => item.id === seek.messageId)?.seq ?? seek.seq ?? 0)
  if (messageId === undefined) return { ...step, model: { ...model, seek: null } }
  const at = rows.findIndex(item => isSaid(item) && item.messageId === messageId)
  const below = rows.slice(at).filter(item => item._tag !== 'Divider' && item._tag !== 'Since' && item._tag !== 'SideStart').length
  // Only a row the reader's page already drew may be scrolled to: one read or drawn for this jump, or stepped to inside
  // the thread, is put at its place.
  const glide = seek.placed !== true && seek.tries === 0 && below <= model.shown
  // A find jump relies on its marks while the bar is open; closed while the page loaded, the row is revealed instead.
  const findMarked = seek.find === true && model.find.open
  const jumpedTo = glide || seek.restore === true || findMarked ? '' : messageId
  const linked = seek.wash && drawn && seek.messageId !== '' && !seek.restore
  const key = MessageLines.key(messageId)
  const expanded =
    seek.find === true && findCode !== undefined
      ? findCode.unfoldedFor(model, messageId)
      : linked && !model.expanded.includes(key)
        ? [...model.expanded, key]
        : model.expanded
  const next = { ...model, seek: null, stoppedAt: null, trimmed: true, shown: Math.max(model.shown, below), jumpedTo, expanded }
  return {
    ...step,
    // The reader went somewhere: an unread line read later must not pull the window away from it. A find match in a cut
    // message opens its row, so that message is read whole (`wholeBodies` answers the rows it already holds).
    model: next,
    commands: [
      ...step.commands,
      ...(seek.restore === true || findMarked ? [] : [RevealMessage.make({ root: seek.root, messageId, wash: seek.wash, glide })]),
      ...((linked || seek.find === true) && !model.replay ? wholeBodies(next) : []),
    ],
  }
}

/**
 * The find bar's helpers in this file. Each runs the bar's code (`find-steps.ts`) once `LoadFind` has loaded it; a closed
 * bar needs none of it, so its step comes back as it is.
 */
const findLoading = (model: ThreadViewModel, message: ThreadViewMessage): ThreadViewStep => ({ model, commands: [LoadFind.make({ message })] })

const refreshFind = (step: ThreadViewStep, arrivals = false): ThreadViewStep =>
  step.model.find.open && findCode !== undefined ? findCode.refresh(step, arrivals) : step

/** Puts the reader's saved place back once its row is loaded, after the bar closed. */
const restoreFindIfReady = (step: ThreadViewStep): ThreadViewStep =>
  step.model.find.restoreAfter === null || findCode === undefined ? step : findCode.restore(step)

/**
 * Whether the bar offers older tool calls: the bar is open on tool calls, more wait behind the slice, and the listed
 * matches hold room under the limit. One rule for the button the bar draws and the press that asks the server.
 */
const olderToolsOffered = (find: FindState): boolean => findCode !== undefined && findCode.olderToolsOffered(find)

const newestIn = (messages: ReadonlyArray<ThreadMessage>): number => messages.reduce((top, item) => Math.max(top, item.seq), 0)

/** The `later` a page leaves: null once it reaches the newest message known, which can have arrived while it was read. */
const gapAfter = (page: ReadonlyArray<ThreadMessage>, latest: number): number | null => (newestIn(page) >= latest ? null : newestIn(page))

/** The seqs of `messages` the timeline draws a row of their own for: a runtime's records and a tool's own message have none. */
const drawnSeqs = (messages: ReadonlyArray<ThreadMessage>, rows: ReadonlyArray<Item>): ReadonlyArray<number> => {
  const drawn = new Set(rows.flatMap(row => ('messageId' in row ? [row.messageId] : [])))
  return messages.filter(message => drawn.has(message.id)).map(message => message.seq)
}

/** `latestDrawn` once `messages` are known too, drawn here or not. */
const newestDrawn = (model: ThreadViewModel, messages: ReadonlyArray<ThreadMessage>): number => {
  const alone = { ...model, messages, scrub: null, ownSend: null, live: idleStep, unposted: [], busy: false }
  return Math.max(model.latestDrawn, ...drawnSeqs(messages, itemsOf(alone)))
}

/**
 * How many messages after `seq` the timeline draws, by its own rows. `more`: at least that many, as the window stops
 * before the newest one or does not reach back to `seq`.
 */
const drawnAfter = (model: ThreadViewModel, seq: number) => ({
  count: drawnSeqs(model.messages, rowsOf({ ...model, scrub: null })).filter(each => each > seq).length,
  more: (model.later !== null && model.latestDrawn > Math.max(seq, newestSeq(model))) || (model.earlier !== null && model.earlier > seq + 1),
})

/** The newest message this view holds: where a search starts, and dshfiles' "reader's place". */
const newestSeq = (model: ThreadViewModel): number => model.messages.at(-1)?.seq ?? 0

/** The page before the window joins it. */
const joinedEarlier = (model: ThreadViewModel, page: ReadonlyArray<ThreadMessage>, next: number | null): ThreadViewStep => {
  const loaded = withThumbs({ ...answeredPage(model, 'earlier'), messages: upsertAll(model.messages, page), earlier: next, error: '' }, page)
  // A page read again after its rows were let go brings an opened call's body cut: it is read whole again.
  const commands = [...loaded.commands, ...wholeBodies(loaded.model, page)]
  const joined = restoreFindIfReady(refreshFind(reachLine({ model: { ...loaded.model, shown: loaded.model.shown + timelinePage }, commands })))
  return bounded(joined)
}

/** Takes the reader to the newest message; where the loaded messages stop before it, the way goes on with the next page. */
const toNewest = (step: ThreadViewStep): ThreadViewStep => ({
  model: { ...step.model, stoppedAt: step.model.later },
  commands: [...step.commands, landOnNewest(step.model.later)],
})

/** The page after the window joins it. */
const joinedLater = (model: ThreadViewModel, page: ReadonlyArray<ThreadMessage>, next: number | null): ThreadViewStep => {
  const later = page.length === 0 ? null : next === null ? gapAfter(page, model.latest) : newestIn(page)
  const joined = { ...answeredPage(model, 'later'), messages: upsertAll(model.messages, page), later, error: '' }
  // The rows drawn are counted from the end, and a page of messages with tool calls is more rows than messages: a fixed
  // step would take the difference from the top, where the reader of a jump stands.
  const added = rowsOf(joined).length - rowsOf(model).length
  const loaded = withThumbs({ ...joined, shown: model.shown + Math.max(timelinePage, added) }, page)
  const seen = reportSeen(loaded.model)
  const read = bounded(restoreFindIfReady(refreshFind({ ...seen, commands: [...loaded.commands, ...seen.commands, ...wholeBodies(loaded.model, page)] })))
  const goesOn = model.stoppedAt !== null && model.stoppedAt === model.later && model.seek === null && !model.find.open
  return goesOn ? toNewest(read) : read
}

/** The page the reader comes near: the messages let go there are drawn again at once, and only others are asked for. */
const nextPage = (model: ThreadViewModel, edge: typeof PageEdge.Type): ThreadViewStep => {
  // The newest page is on its way to replace the window: the reader asked for that.
  const page = edge === 'later' && model.asking.later?.ask === 'newest' ? undefined : takeKept(model.kept, edge, model[edge], timelinePage)
  if (page === undefined) return readPage(model, edge)
  const held = { ...model, kept: page.kept }
  return edge === 'earlier' ? joinedEarlier(held, page.messages, page.next) : joinedLater(held, page.messages, page.next)
}

/**
 * While the scroll moves, a page the reader nears is read ahead but its rows are not drawn yet: the answer is kept
 * (`kept`) and joins when the scroll rests (`landHeld`). A jump or the newest page being asked is never held back.
 */
const heldPage = (model: ThreadViewModel, edge: typeof PageEdge.Type): ThreadViewStep => {
  const due = { ...model.due, [edge]: true }
  const holding = { ...model, due }
  const cursor = holding[edge]
  if (cursor === null) return only(holding)
  const kept = holding.kept[edge]
  if (kept !== null && kept.at === cursor) return only(holding)
  if (edge === 'later' && holding.asking.later?.ask === 'newest') return only(holding)
  return readPage(holding, edge)
}

/** An answer that lands while the scroll moves: kept in the model, joining nothing until it rests. */
const holdPage = (
  model: ThreadViewModel,
  edge: typeof PageEdge.Type,
  cursor: number,
  messages: ReadonlyArray<ThreadMessage>,
  next: number | null,
): ThreadViewModel => ({
  ...answeredPage(model, edge),
  // A page asked at rest sets no due edge; its answer held by a scroll still has to land when the scroll rests.
  due: { ...model.due, [edge]: true },
  kept: { ...model.kept, [edge]: { at: cursor, messages: [...messages], beyond: next } },
})

/** At most one measure of the window in one step: joining several kept pages asks for it once. */
const onceMeasured = (step: ThreadViewStep): ThreadViewStep => {
  let seen = false
  const commands = step.commands.filter(command => {
    if (command.name !== 'MeasureWindow') return true
    if (seen) return false
    seen = true
    return true
  })
  return commands.length === step.commands.length ? step : { ...step, commands }
}

/**
 * Everything the reader's scroll held lands in one step once it rests: each kept page at either edge joins (an
 * answer read while moving, or rows let go earlier), all loaded rows are drawn, and a measure that was due runs.
 */
const landHeld = (model: ThreadViewModel): ThreadViewStep => {
  const { earlier, later, trim } = model.due
  if (!earlier && !later && trim === null) return only(model)
  let step: ThreadViewStep = only({ ...model, due: { earlier: false, later: false, trim: null } })
  const collect = (next: ThreadViewStep): void => {
    step = { ...step, model: next.model, commands: [...step.commands, ...next.commands] }
  }
  if (earlier)
    for (;;) {
      const cursor = step.model.earlier
      const side = step.model.kept.earlier
      if (cursor === null || side === null || side.at !== cursor) break
      if (side.messages.length === 0) {
        step = { ...step, model: { ...step.model, earlier: side.beyond, kept: { ...step.model.kept, earlier: null } } }
        continue
      }
      const page = takeKept(step.model.kept, 'earlier', cursor, timelinePage)
      if (page === undefined) break
      collect(joinedEarlier({ ...step.model, kept: page.kept }, page.messages, page.next))
    }
  if (later)
    for (;;) {
      const cursor = step.model.later
      const side = step.model.kept.later
      if (cursor === null || side === null || side.at !== cursor) break
      if (side.messages.length === 0) {
        collect(joinedLater({ ...step.model, kept: { ...step.model.kept, later: null } }, [], side.beyond))
        continue
      }
      const page = takeKept(step.model.kept, 'later', cursor, timelinePage)
      if (page === undefined) break
      collect(joinedLater({ ...step.model, kept: page.kept }, page.messages, page.next))
    }
  const rows = rowsOf(step.model).filter(row => row._tag !== 'Divider' && row._tag !== 'Since').length
  if (rows > step.model.shown) step = { ...step, model: { ...step.model, shown: rows } }
  let result = step
  if (trim !== null) result = bounded(result, trim)
  result = bounded(result, windowLimit)
  return onceMeasured(result)
}

/** Whether the top reserve reported room for one more earlier page. */
const reserveFits = (model: ThreadViewModel): boolean => {
  const reserve = model.reserve
  return reserve !== undefined && reserve.page > 0 && reserve.room >= reserve.page
}

/** An earlier page joined during a scroll: one page only, and never the one that ends the thread (that waits for rest). */
const landInMotion = (model: ThreadViewModel, messages: ReadonlyArray<ThreadMessage>, next: number | null): ThreadViewStep | undefined => {
  const reserve = model.reserve
  if (!scrollMotion.isMoving() || next === null || reserve === undefined || !reserveFits(model)) return undefined
  const joined = joinedEarlier({ ...model, due: { ...model.due, earlier: false } }, messages, next)
  return {
    ...joined,
    model: { ...joined.model, reserve: { ...reserve, room: Math.max(0, reserve.room - reserve.page) } },
  }
}

/** A kept earlier page lands during a scroll once the reserve it waited on has room for it. */
const landKeptInMotion = (model: ThreadViewModel): ThreadViewStep | undefined => {
  if (!scrollMotion.isMoving() || !reserveFits(model) || model.earlier === null) return undefined
  const page = takeKept(model.kept, 'earlier', model.earlier, timelinePage)
  if (page === undefined || page.messages.length === 0) return undefined
  return landInMotion({ ...model, kept: page.kept }, page.messages, page.next)
}

const reachUnread = (step: ThreadViewStep): ThreadViewStep => {
  const model = step.model
  const seen = model.seen
  const oldest = model.messages[0]?.seq
  if (model.replay || model.trimmed || model.seek !== null || oldest === undefined) return step
  if (seen.thread !== model.threadId || seen.seq === 0 || seen.line === 'follow') return step
  const earlier = earlierOf(model)
  const place = Math.max(seen.seq, model.after)
  if (oldest > place && earlier !== null) {
    const { threadId, opened } = model
    const read = oldest - place <= timelinePage ? readEarlier(model, earlier) : LoadAround.make({ threadId, opened, messageId: '', seq: place, tries: 1 })
    return { ...step, commands: [...step.commands, read] }
  }
  const rows = rowsOf(model).length
  if (rows <= model.shown) return step
  // The drawn window may not grow while the scroll moves: it widens when the scroll rests.
  if (scrollMotion.isMoving()) return { ...step, model: { ...model, due: { ...model.due, earlier: true } } }
  return { ...step, model: { ...model, shown: rows } }
}

/**
 * The open decides its line once it holds both its place and its first snapshot: replies past the place were missed, and
 * whatever arrives after is read live. Deciding later, at the first report's answer, counted a reply drawn meanwhile (a
 * busy run's next tool row) as missed.
 */
const settleLine = (model: ThreadViewModel): ThreadViewModel => {
  const seen = model.seen
  if (!model.snapshotted || seen.thread !== model.threadId || seen.line !== 'pending') return model
  // A thread this reader never read (place 0: an import, a thread shared with them) opens with nothing to mark: holding
  // place 0 drew no line and kept every later absence from drawing one.
  const missed = seen.seq > 0 && model.messages.some(item => item.seq > seen.seq && item.author.id !== model.me)
  return { ...model, seen: missed ? { ...seen, line: 'hold' } : { ...seen, seq: Math.max(seen.seq, newestSeq(model)), line: 'follow' } }
}

/** The place after a report landed: an open with replies past it holds its line, a page that reads on follows. */
const sawUpTo = (model: ThreadViewModel, seq: number): ThreadViewModel['seen'] => {
  const seen = model.seen
  if (seen.thread !== model.threadId || seen.line === 'hold') return seen
  const opensOnLine = seen.line === 'pending' && seen.seq > 0 && model.messages.some(item => item.seq > seen.seq && item.author.id !== model.me)
  return opensOnLine ? { ...seen, line: 'hold' } : { ...seen, seq: Math.max(seen.seq, seq), line: 'follow' }
}

/**
 * How long the page must be out of view before what arrived meanwhile gets a "Since you left" line (owner 2026-12-14:
 * the line showed up while the thread was in front of them). A glance at another tab, a window covering the browser for
 * a moment, is not leaving.
 */
const awayAfter = 2 * 60_000

/** Back in view after a short absence, or with the place already held: the page reads on and reports what it shows. */
const readOn = (model: ThreadViewModel): ThreadViewStep => {
  const seen = model.seen
  const follows = seen.thread === model.threadId && seen.line === 'follow'
  return reportSeen({ ...model, away: null, seen: follows ? { ...seen, seq: Math.max(seen.seq, newestSeq(model)) } : seen })
}

/**
 * Back from a long absence: the replies past the place are missed, unless another tab or device read them meanwhile.
 * The server's place is read first; the page stays away (reporting nothing) until it answers.
 */
const returned = (model: ThreadViewModel, at: number): ThreadViewStep => {
  if (model.away === null) return reportSeen(model)
  if (model.replay || at - model.away < awayAfter || model.seen.thread !== model.threadId || model.seen.line === 'hold') return readOn(model)
  return { model, commands: [ReadPlace.make({ threadId: model.threadId })] }
}

const placed = (model: ThreadViewModel, thread: string, seq: number): ThreadViewStep => {
  if (thread !== model.threadId || model.seen.thread !== model.threadId || model.away === null) return only(model)
  const place = Math.max(model.seen.seq, seq)
  // A window that stops before the newest message does not hold what arrived meanwhile: it only knows how far it goes.
  const missed = (model.later !== null && model.latest > place) || model.messages.some(item => item.seq > place && item.author.id !== model.me)
  return reportSeen({
    ...model,
    away: null,
    seen: missed ? { ...model.seen, seq: place, line: 'hold' } : { ...model.seen, seq: Math.max(place, newestSeq(model)), line: 'follow' },
  })
}

/** Replay mode's step, its effects turned into this view's Commands; an edit or a tool call opens its row as a reveal does. */
const replayed = (model: ThreadViewModel, event: ThreadReplayEvent): ThreadViewStep => {
  if (model.threadId === '' || model.replay) return only(model)
  const stepped = ThreadReplays.step(model.scrub, event)
  const effected = stepped.effects.reduce<ThreadViewStep>(
    (done, effect) => {
      return Match.valueTags(effect, {
        Load: (effect): ThreadViewStep => ({ ...done, commands: [...done.commands, LoadReplay.make({ threadId: model.threadId, at: effect.at })] }),
        Page: (effect): ThreadViewStep => ({ ...done, commands: [...done.commands, LoadReplayPage.make({ threadId: model.threadId, seq: effect.seq })] }),
        Url: (effect): ThreadViewStep => ({ ...done, commands: [...done.commands, WriteReplayUrl.make({ at: effect.at })] }),
        Reveal: (effect): ThreadViewStep => {
          const revealed = update(done.model, ThreadViewMessage.RevealedTool({ callId: effect.callId, root: 'thread-scroll' }))
          return { ...done, model: revealed.model, commands: [...done.commands, ...revealed.commands] }
        },
      })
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
  ].slice(0, profileLimit)
  return ids.length === 0
    ? step
    : { ...step, model: { ...step.model, askedNames: [...step.model.askedNames, ...ids] }, commands: [...step.commands, ResolveNames.make({ ids })] }
}

/** The files a draft that now reads `draft` holds, and the ones waiting for its Undo. */
const typedInto = (model: ThreadViewModel, draft: string) => {
  const { pending, removed } = ImageDraft.follow({ pending: model.pending, removed: model.removedImages, draft })
  return { pending, removedImages: removed }
}

const removedAt = (model: ThreadViewModel, index: number) => {
  const { removed, edit, ...left } = ImageDraft.drop({ draft: model.draft, pending: model.pending, removed: model.removedImages, index })
  return { ...left, removedImages: removed, draftEdits: ImageDraft.chain(model.draftEdits, edit) }
}

const update = (model: ThreadViewModel, message: ThreadViewMessage): ThreadViewStep => {
  return Match.valueTags(message, {
    // The `@` stays the character the person typed, at the caret they typed it in: the completion reads this draft from
    // the field itself (`mention-composer.ts`), so a keystroke costs the page nothing but the draft it records.
    RestoredQueued: (message): ThreadViewStep => {
      const restored = ImageDraft.restore({ draft: model.draft, pending: model.pending, text: message.text, items: message.files })
      return only({
        ...model,
        ...restored,
        queuePlace: firstPlace(message.place, model.queuePlace),
        draftCaret: { value: restored.draft, offset: restored.draft.length },
        sentBy: null,
      })
    },
    RestoredDraft: (message): ThreadViewStep =>
      only({
        ...model,
        draft: message.text,
        pending: message.files,
        composerTyped: false,
        draftCaret: { value: message.text, offset: message.text.length },
        draftEdits: null,
        recall: null,
        queuePlace: null,
        removedImages: [],
        trail: [],
        sentBy: null,
        guard: null,
      }),
    UpdatedDraft: (message): ThreadViewStep =>
      only({
        ...model,
        draft: message.value,
        composerTyped: false,
        draftCaret: null,
        ...typedInto(model, message.value),
        // Another page's send clears the shared field too: only a new draft ends the "sent by" line.
        sentBy: message.value === '' ? model.sentBy : null,
        guard: message.value.trim() === '' ? null : model.guard,
      }),
    ComposerTyped: (message): ThreadViewStep =>
      only({
        ...model,
        draft: message.value,
        composerTyped: true,
        draftCaret: null,
        ...typedInto(model, message.value),
        sentBy: message.value === '' ? model.sentBy : null,
        guard: message.value.trim() === '' ? null : model.guard,
      }),
    GotAnswering: (message): ThreadViewStep => only({ ...model, answering: message.as, ...(message.to === undefined ? {} : { answeringTo: message.to }) }),
    SharedRevision: (message): ThreadViewStep => only({ ...model, shared: { draftId: message.draftId, seq: message.seq } }),
    EditedByOther: (message): ThreadViewStep => {
      const others = { participant: message.participant, kind: 'edited' as const, at: message.at }
      // An edit named after the fact (its caret arrived behind it) names a line already held for it.
      const guard =
        model.guard !== null && model.guard.participant === '' && model.guard.at === message.at
          ? { ...model.guard, participant: message.participant }
          : model.guard
      return nameOf({ ...model, others, guard }, message.participant)
    },
    // A run id set since the press is the winner's run, already followed: the page stays busy with it.
    SentByOther: (message): ThreadViewStep =>
      nameOf(
        {
          ...sentFrom(message.queuing === undefined ? model : withoutEntry(model, message.queuing), false),
          ownSend: null,
          sentBy: { participant: message.participant, at: message.at },
          busy: model.busy && model.runId !== '',
        },
        message.participant,
      ),
    RaisedGuard: (message): ThreadViewStep => only(model.guard === null ? model : { ...model, guard: { ...model.guard, now: message.now } }),
    Recalled: (message): ThreadViewStep => {
      const next = PromptRecall.step({ draft: model.draft, recall: model.recall, step: message.step, prompts: PromptRecall.prompts(model.messages) })
      return only(next === null ? model : { ...model, ...next })
    },
    // Only a thread that does not exist yet picks where it runs: a thread never moves.
    ChoseFolder: (message): ThreadViewStep =>
      model.threadId === ''
        ? {
            model: {
              ...model,
              project: message.project,
              // Leave the add flow's directory listing behind. The normal chip reads the newly added project.
              folderSet: model.addProject === 'folder' ? model.folderSet + 1 : model.folderSet,
              addProject: '',
              folderMissing: '',
              // The folder a held press waited on is no longer the one asked about: the person presses Send again.
              checkingFolder: false,
              held: message.project === model.project && !model.checkingFolder ? model.held : '',
              localWhere: message.project === model.project ? model.localWhere : null,
              start: message.project === model.project ? { ...model.start, vcs: null } : { ...emptyModel.start, host: model.start.host },
            },
            commands: [KeepStart.make({ project: message.project, host: model.start.host })],
          }
        : only(model),
    KeptStart: (): ThreadViewStep => only(model),
    RouteRemembered: (): ThreadViewStep => only(model),
    RoleKept: (): ThreadViewStep => only(model),
    AskedFolder: (): ThreadViewStep => (model.threadId === '' ? only(model) : { model, commands: [OpenFolderPicker.make()] }),
    // Only a thread with no folder takes one; `threads.setProject` refuses a thread that already works in a folder.
    SetFolder: (message): ThreadViewStep =>
      model.threadId === '' || message.project === ''
        ? only(model)
        : { model: { ...model, error: '' }, commands: [SetThreadFolder.make({ threadId: model.threadId, project: message.project })] },
    FolderSet: (message): ThreadViewStep =>
      only(message.error === '' ? { ...model, folderSet: model.folderSet + 1 } : { ...model, error: `The folder was not set: ${message.error}` }),
    ChoseWhere: (message): ThreadViewStep =>
      only(
        model.threadId === ''
          ? {
              ...model,
              localWhere: model.start.host === '' ? { mode: message.mode, base: message.base } : null,
              start: { ...model.start, mode: message.mode, base: message.base },
            }
          : model,
      ),
    // Picking any machine that is ready ends a start on another one, also "This machine" while the start had not moved it.
    ChoseHost: (message): ThreadViewStep => {
      if (model.threadId !== '') return only(model)
      const ended = withoutStart(model)
      if (message.host === model.start.host && !model.addProject) return ended
      const picked = onHost({ ...ended.model, held: '' }, message.host)
      return { ...picked, commands: [...ended.commands, ...picked.commands] }
    },
    StartedHost: (message): ThreadViewStep =>
      model.threadId === ''
        ? {
            model: {
              ...model,
              held: model.starting?.host === message.host ? model.held : '',
              starting: { host: message.host, name: message.name, progress: '', error: '', slow: false, details: false },
            },
            commands: [StartMachine.make({ host: message.host }), AwaitStart.make({ host: message.host })],
          }
        : only(model),
    // An answer for a start the person ended or replaced is dropped.
    HostReady: (message): ThreadViewStep => {
      const starting = model.starting
      if (starting === null || starting.host !== message.host || starting.error !== '') return only(model)
      const waited = Command.interrupt(AwaitStart)
      if (message.error !== '')
        return { model: { ...model, held: '', starting: { ...starting, error: message.error, slow: false, details: false } }, commands: [waited] }
      const picked = onHost({ ...model, starting: null }, message.server)
      return releaseHeld({ ...picked, commands: [waited, ...picked.commands] })
    },
    CreatingWorkspace: ({ threadId, active }): ThreadViewStep => only(model.threadId === threadId ? { ...model, creatingWorkspace: active } : model),
    HostProgress: ({ host, words }): ThreadViewStep =>
      only(model.starting?.host === host && startRuns(model) ? { ...model, starting: { ...model.starting, progress: words } } : model),
    StartingSlowly: (message): ThreadViewStep =>
      only(model.starting?.host === message.host && startRuns(model) ? { ...model, starting: { ...model.starting, slow: true } } : model),
    CancelledStart: (): ThreadViewStep => withoutStart(model),
    ToggledStartDetails: (): ThreadViewStep =>
      only(model.starting === null ? model : { ...model, starting: { ...model.starting, details: !model.starting.details } }),
    Unheld: (): ThreadViewStep => only({ ...model, held: '' }),
    // Only a thread that does not exist yet picks where it runs, so only the new-thread page adds a folder or a machine.
    OpenedAdd: (message): ThreadViewStep =>
      only(
        model.threadId === ''
          ? {
              ...model,
              cloneDraft:
                message.flow === 'clone' && (model.cloneHost !== model.start.host || model.cloneParent !== message.parent || message.source !== '')
                  ? emptyCloneDraft
                  : model.cloneDraft,
              adding: { flow: message.flow, source: message.source, parent: message.parent },
              // What was typed for that machine stays; another machine's address and code do not carry over to it.
              machineDraft:
                message.name === undefined || message.name === '' || message.name === model.machineDraft.name
                  ? model.machineDraft
                  : { ...emptyMachineDraft, name: message.name },
            }
          : model,
      ),
    ConnectMachine: (message): ThreadViewStep => ({
      model: { ...model, adding: null, machineDraft: message.draft, connecting: { name: message.name, failed: false, error: '' } },
      commands: [PairMachine.make({ name: message.name, url: message.url, code: message.code, token: message.token })],
    }),
    // A paired computer is picked, unless the person has since picked one to start; the folder the page had chosen stays
    // when that computer can open it (Sol, r37 #7).
    ConnectedMachine: (message): ThreadViewStep => {
      if (message.error !== '') return only({ ...model, connecting: { name: message.name, failed: true, error: message.error } })
      const paired = { ...model, connecting: null, machineDraft: emptyMachineDraft }
      return model.starting === null ? update(paired, ThreadViewMessage.ChoseHost({ host: message.name })) : only(paired)
    },
    CheckedFolder: (message): ThreadViewStep => {
      if (message.host !== model.start.host || message.project !== model.project) return only(model)
      const checked = { ...model, checkingFolder: false }
      if (message.reachable) return releaseHeld({ model: checked, commands: [KeepStart.make({ project: model.project, host: model.start.host })] })
      return {
        // Never sent without the folder the person wrote it for: they choose one there, or press Send again.
        model: { ...checked, project: '', held: '', folderMissing: message.project },
        commands: [KeepStart.make({ project: '', host: model.start.host })],
      }
    },
    RanTypedCommand: (): ThreadViewStep => only(model),
    AnsweredHostMenu: (): ThreadViewStep => only(model.reopenHost ? { ...model, reopenHost: false } : model),
    PressedChooseFolder: (): ThreadViewStep => ({ model, commands: [OpenFolderPicker.make()] }),
    // A cloned folder is picked on the machine it was cloned on; a paired machine is picked and starts from its own folder.
    ClosedAdd: (message): ThreadViewStep => {
      const flow = model.adding?.flow
      const closed = {
        ...model,
        adding: null,
        // The refusal was shown under the fields: closing the form puts it away.
        connecting: flow === 'machine' && model.connecting?.failed === true ? null : model.connecting,
        reopenHost: flow === 'machine' && message.back === true ? true : model.reopenHost,
        hostMenuOpened: flow === 'machine' && message.back === true ? model.hostMenuOpened + 1 : model.hostMenuOpened,
        machineDraft: flow === 'machine' ? (message.machineDraft ?? emptyMachineDraft) : model.machineDraft,
        cloneHost: flow === 'clone' ? model.start.host : model.cloneHost,
        cloneParent: flow === 'clone' ? (model.adding?.parent ?? '') : model.cloneParent,
        cloneDraft: flow === 'clone' ? (message.cloneDraft ?? emptyCloneDraft) : model.cloneDraft,
      }
      if (flow === 'clone' && message.back === true) return { model: closed, commands: [OpenFolderPicker.make()] }
      if (message.result === '' || flow === undefined) return only(closed)
      return update(
        closed,
        flow === 'clone' ? ThreadViewMessage.ChoseFolder({ project: message.result }) : ThreadViewMessage.ChoseHost({ host: message.result }),
      )
    },
    // An answer for a folder or host the page has left since is dropped.
    LoadedStart: (message): ThreadViewStep =>
      only(
        model.threadId === '' && message.project === model.project && message.host === model.start.host
          ? {
              ...model,
              start: {
                ...model.start,
                vcs: message.vcs,
                mode: message.vcs === null ? 'folder' : (model.localWhere?.mode ?? message.mode),
                base: model.localWhere?.base ?? message.base,
              },
            }
          : model,
      ),
    StartedElsewhere: (message): ThreadViewStep =>
      only({ ...sentFrom(model), ownSend: null, busy: false, elsewhere: { host: message.host, threadId: message.threadId, link: message.link } }),
    SharedHistory: (message): ThreadViewStep => {
      if (message.after === model.after) return only(model)
      const next = { ...model, after: message.after }
      // Another part of the history is drawn: the answers held are about the part before, so the question is asked again.
      return model.find.open && findCode !== undefined ? findCode.startFind(next, next.find, next.find.matches[next.find.index], true) : only(next)
    },
    ShowedEarlier: (): ThreadViewStep => {
      // While the scroll moves the page is read ahead but no row changes: it joins when the scroll rests.
      if (scrollMotion.isMoving()) return heldPage(model, 'earlier')
      // A page that already holds hidden rows draws them; once none are left, the page before it is read on demand.
      const hidden = windowItems({ items: rowsOf(model), shown: model.shown }).earlier
      if (hidden > 0 || earlierOf(model) === null) return only({ ...model, shown: model.shown + timelinePage })
      return nextPage(model, 'earlier')
    },
    SubmittedNow: (): ThreadViewStep => {
      if (waitsToSend(model)) return heldFrom(model, 'now')
      return model.starting === null ? (typedCommand(model) ?? steerNow(model, '')) : only(model)
    },
    ModifierHeld: (message): ThreadViewStep => only({ ...model, modifierHeld: message.held }),
    Submitted: (message): ThreadViewStep => {
      if (waitsToSend(model)) return heldFrom(model, 'send')
      // The machine did not start: Send waits for Try again, or for another machine.
      if (model.starting !== null) return only(model)
      if (message.anyway !== true) return typedCommand(model) ?? submitted(model, message.correlationId ?? '')
      // Steer anyway: the person answered the guard, in the way they first asked.
      const answered = { ...model, others: null, guard: null }
      return model.guard?.mode === 'now' ? steerNow(answered, message.correlationId ?? '') : submitted(answered, message.correlationId ?? '')
    },
    CreatedThread: (message): ThreadViewStep => {
      threadStarts.begin(message.threadId)
      const made = { ...model, threadId: message.threadId, title: message.title, setup: message.setup ?? null, agentFrom: 'run' as const }
      const { posted } = message
      return {
        model: { ...(posted ? firstArrived(made, false).model : made), drafted: {} },
        commands: [
          startOf(made, {
            key: message.correlationId,
            text: message.text,
            files: model.sending?.files ?? model.pending,
            annotations: firstOf(model)?.annotations ?? [],
            posted,
          }),
        ],
        out: { _tag: 'ThreadCreated', threadId: message.threadId },
      }
    },
    PickFiles: (): ThreadViewStep => ({
      model,
      commands: [HtmlFiles.pick(picked => ThreadViewMessage.GotFiles({ files: picked.files, byPerson: true }), { multiple: true })],
    }),
    GotFiles: (message): ThreadViewStep => {
      if (message.files.length === 0) return only(model)
      const files = message.files.slice(0, maxPending - model.pending.length)
      const read = model.reads + 1
      return {
        model: { ...model, preparing: model.preparing + 1, reads: read, arriving: [...model.arriving, ...files.map(file => ({ read, file }))] },
        commands: [ReadFiles.make({ files, threadId: model.threadId, read })],
      }
    },
    // A copied message's files come back as attachments, as a paste of the files themselves would bring them (its words
    // are already in the draft, and its quotes are the annotations' to restore). It waits like a read, so Send holds.
    PastedCopy: (message): ThreadViewStep => {
      const files = message.message.files.slice(0, maxPending - model.pending.length)
      return files.length === 0
        ? only(model)
        : { model: { ...model, preparing: model.preparing + 1 }, commands: [RestoreCopied.make({ files, threadId: model.threadId })] }
    },
    DeviceDraft: (message): ThreadViewStep => {
      if (message.key !== (model.threadId || (model.draftKey ?? ''))) return only(model)
      if (message.notice) return only({ ...model, notice: message.notice })
      if (model.pending.length || !Drafts.current(message.key, message.id)) return only(model)
      const restored = Drafts.rebind({ draft: model.draft, pending: message.pending, place: model.queuePlace, sent: null })
      // The retry reads the same files as the composer, even when their bytes arrived after the words.
      const sent = model.threadId === '' ? Drafts.read(message.key)?.sent : null
      const returned = sent ? model.returned.map(entry => (entry.key === sent.key ? { ...entry, files: restored.pending } : entry)) : model.returned
      return only({ ...model, draft: restored.draft, pending: restored.pending, returned })
    },
    AddedFiles: (message): ThreadViewStep => {
      const { read: id } = message
      if (id !== undefined && model.arriving.some(entry => entry.read < id)) return only({ ...model, early: [...model.early, { ...message, read: id }] })
      if (id !== undefined && droppedWhole(model, id)) return nextRead(withoutDropped(model, id))
      const cleared = withoutImageFailure(withoutDropped(model, id))
      const trail = ImageDraft.trace(model.trail, model.draft)
      const { edit, ...added } = ImageDraft.add({
        draft: model.draft,
        pending: model.pending,
        items: message.items.filter((_, at) => !model.dropped.some(entry => entry.read === id && entry.file === message.sources?.[at])),
        place: ImageDraft.placeNow(trail, message.selection) ?? ImageDraft.placeNow(trail, message.caret),
      })
      const read = {
        ...cleared,
        ...added,
        // The field moves its own caret with the edit: the person may be typing elsewhere by now.
        ...(edit === null
          ? {}
          : { draftCaret: null, draftEdits: ImageDraft.chain(model.draftEdits, edit), trail: ImageDraft.trace(trail, edit.value, edit.at) }),
        error: addedFilesNotice(message) ?? cleared.error,
        preparing: Math.max(0, model.preparing - 1),
        arriving: model.arriving.filter(entry => entry.read !== message.read),
      }
      // A press that waited for this read goes now, with everything it read (`held`).
      return read.held === '' || waitsToSend(read) ? nextRead(read) : releaseHeld(only(read))
    },
    FilesFailed: (message): ThreadViewStep => {
      if (message.read !== undefined && droppedWhole(model, message.read)) return nextRead(withoutDropped(model, message.read))
      return nextRead({
        ...withoutDropped(model, message.read),
        preparing: Math.max(0, model.preparing - 1),
        arriving: model.arriving.filter(entry => entry.read !== message.read),
        held: '',
        error: message.message,
        errorTag: '',
      })
    },
    OpenedImageRef: (message): ThreadViewStep => {
      const index = model.pending.findIndex(file => file.imageRef === message.imageRef)
      return index < 0 ? only(model) : update(model, ThreadViewMessage.OpenedImage({ uri: pendingUri(index) }))
    },
    RemovedFile: (message): ThreadViewStep =>
      only({
        ...withoutImageFailure(model),
        draftCaret: null,
        ...removedAt(model, message.index),
      }),
    RemovedArriving: (message): ThreadViewStep => {
      const entry = model.arriving.find(({ file }) => file === message.file)
      if (entry === undefined) return only(model)
      const left = { ...model, arriving: model.arriving.filter(each => each !== entry), dropped: [...model.dropped, entry] }
      if (!droppedWhole(left, entry.read)) return only(left)
      // Nothing of that read is wanted any more: a Send stops waiting for it, and one already pressed goes now.
      const ended = { ...left, preparing: Math.max(0, left.preparing - 1) }
      return ended.held === '' || waitsToSend(ended) ? nextRead(ended) : releaseHeld(only(ended))
    },
    DraftedSetting: (message): ThreadViewStep => {
      if (model.threadId !== '') return only(model)
      const { [message.key]: _replaced, ...others } = model.drafted
      return only({ ...model, drafted: message.value === null ? others : { ...others, [message.key]: message.value } })
    },
    ChangedSendable: (message): ThreadViewStep => {
      const others = model.sendable.filter(entry => entry.threadId !== message.threadId || entry.item !== message.item)
      return only({
        ...model,
        sendable: message.ids.length > 0 ? [...others, { threadId: message.threadId, item: message.item, ids: message.ids }] : others,
      })
    },
    LoadedThumb: (message): ThreadViewStep => {
      const next = {
        ...model,
        thumbs: { ...model.thumbs, [message.uri]: message.dataUrl },
        unreadable: Record.remove(model.unreadable, message.uri),
        ahead: without(model.ahead, message.uri),
      }
      // The open picture can be drawn now (or its address was refreshed), or one beside it can.
      const awaited = message.uri === next.gallery || besideOpen(next).includes(message.uri)
      return awaited && message.dataUrl !== '' ? readGallery(next) : readAhead(next)
    },
    FetchedAhead: (message): ThreadViewStep => readAhead({ ...model, ahead: without(model.ahead, message.uri) }),
    NearedImage: (message): ThreadViewStep => {
      const others = without(model.near, message.uri)
      const next = { ...model, near: message.near ? [...others, message.uri] : others }
      // A stored file a message links is asked what it is as it comes near: only a picture is drawn as one, the rest open as files.
      if (!message.near || !message.uri.startsWith('artifact:') || message.uri in model.thumbs || message.uri in model.unreadable) return readAhead(next)
      const asked = readNamed(next, [message.uri])
      const ahead = readAhead(asked.model)
      return { model: ahead.model, commands: [...asked.commands, ...ahead.commands] }
    },
    LoadedFull: (message): ThreadViewStep => {
      if (message.after === 'ahead') {
        const { [message.uri]: _waiting, ...others } = model.full
        const isOpen = message.uri === model.gallery
        if (message.dataUrl === '') return isOpen ? readGallery({ ...model, full: others }, message.uri) : readAhead({ ...model, full: others })
        const known = { ...model, full: { ...others, [message.uri]: message.dataUrl } }
        const read = isOpen ? readGallery(known) : readAhead(known)
        return fetchable(message.dataUrl)
          ? { ...read, commands: [FetchAhead.make({ uri: '', src: message.dataUrl, priority: 'high' }), ...read.commands] }
          : read
      }
      // A save's bytes are handed on, never kept: a whole picture as a data: text would stay for the thread's life.
      if (message.after !== '') return { model, commands: [imageAction({ action: message.after, uri: message.uri, src: message.dataUrl, model })] }
      const next = { ...model, full: { ...model.full, [message.uri]: message.dataUrl } }
      return message.uri === next.gallery ? readGallery(next) : readAhead(next)
    },
    PostedMessage: ({ key, seq }): ThreadViewStep =>
      model.ownSend?.key === key
        ? firstArrived(seq === undefined ? model : { ...model, ownSend: { ...model.ownSend, seq } }, false)
        : only(withoutEntry(model, key)),
    SendUnanswered: (message): ThreadViewStep => {
      if (model.ownSend?.key !== message.key) return only(model)
      if (model.ownSend.posted === true) return firstArrived(model, true)
      const lost = { ...model, ownSend: { ...model.ownSend, lost: true } }
      return only(withEntry(lost, message.key, { state: 'unconfirmed', uploading: null }))
    },
    Uploading: ({ key, done, total }): ThreadViewStep => only(withEntry(model, key, { state: 'sending', uploading: done < total ? { done, total } : null })),
    UploadLink: ({ offline }): ThreadViewStep => only(offline === model.offline ? model : { ...model, offline }),
    SendLate: (message): ThreadViewStep => {
      const first = firstOf(model)
      return only(
        first?.id === message.key && first.state === 'sending' && uploadOf(model, first) === null
          ? withEntry(model, first.id, { state: 'unconfirmed' })
          : model,
      )
    },
    StartedRun: (message): ThreadViewStep => {
      const acknowledged = {
        ...sentFrom(model),
        setup: null,
        creatingWorkspace: false,
        agentFrom: model.agentFrom === 'run' ? (message.eventsFrom ?? null) : model.agentFrom,
      }
      // A warm turn can start and finish on the event stream before agent.run answers. Acknowledge the draft, not a second start.
      if (message.runId === model.runId) return only(acknowledged)
      return {
        model: { ...acknowledged, runId: message.runId, busy: true },
        commands: [],
        out: { _tag: 'StartedRun', runId: message.runId },
      }
    },
    Steered: (message): ThreadViewStep => {
      const steer = model.sending?.steer
      if (steer && !model.replay && !model.sending?.steerConfirmed) steerOutbox.drop({ ...steer, person: model.me }, steer.correlationId)
      // A runtime that cannot read a steer mid-turn queues it instead (`delivered: 'queued'`, no message id): the
      // message is saved, so it settles like `QueuedMessage` and there is no bubble to advance.
      if (message.delivered === 'queued') return only({ ...sentFrom(model), queued: model.queued + 1 })
      const steers = advanceSteer(model.steers, message.messageId, { state: 'queued', mode: message.mode })
      return message.delivered === 'new-run' && message.runId !== model.runId
        ? { model: { ...sentFrom(model), runId: message.runId, busy: true, steers }, commands: [], out: { _tag: 'StartedRun', runId: message.runId } }
        : only({ ...sentFrom(model), steers })
    },
    SteerFailed: (message): ThreadViewStep =>
      model.sending?.steerConfirmed ? only(sentFrom(model)) : only({ ...restoredFrom(model), ownSend: model.ownSend, sending: null, error: message.message }),
    SteerTaken: (): ThreadViewStep => only(model),
    SteerSlow: (message): ThreadViewStep =>
      model.steers[message.messageId]?.taking === 'sending'
        ? only({ ...model, steers: takeSteer(model.steers, message.messageId, { taking: 'slow' }) })
        : only(model),
    SteerWaits: (message): ThreadViewStep => only({ ...model, steers: takeSteer(model.steers, message.messageId, { readAt: message.readAt }) }),
    SteerRefused: (message): ThreadViewStep => only({ ...model, steers: takeSteer(model.steers, message.messageId, { refused: message.reason }) }),
    SubmittedQueue: (): ThreadViewStep => {
      if (waitsToSend(model)) return heldFrom(model, 'queue')
      return model.starting === null ? (typedCommand(model) ?? queuedDraft(model, '')) : only(model)
    },
    QueuedMessage: (message): ThreadViewStep => only(arrivedFrom(model, message)),
    QueueFailed: (message): ThreadViewStep => {
      const entry = entryOf(model, message)
      if (entry === undefined) return only(model)
      const refused = { ...withoutEntry(model, entry.id), error: message.message, errorTag: '' }
      if (model.sending?.queuing === entry.id) return only({ ...restoredFrom(refused), ownSend: model.ownSend, sending: null })
      return only({
        ...refused,
        ...ImageDraft.join([
          { text: entry.text, items: entry.files },
          { text: model.draft, items: model.pending },
        ]),
        queuePlace: firstPlace(entry.place, model.queuePlace),
      })
    },
    QueueUnanswered: (message): ThreadViewStep => {
      if (entryOf(model, message) === undefined) return only(model)
      const unconfirmed = withEntry(answeredFrom(model, message.id), message.id, { state: 'unconfirmed', uploading: null })
      return only(message.message === '' ? unconfirmed : { ...unconfirmed, error: message.message })
    },
    QueueLooked: (message): ThreadViewStep => {
      const entry = entryOf(model, message)
      const first = entry !== undefined && entry === firstOf(model)
      if (message.state === 'queued' || message.state === 'posted')
        return first ? firstArrived(model, model.ownSend?.lost === true) : only(arrivedFrom(model, message))
      if (entry?.state !== 'checking') return only(model)
      if (entry.kept || first) {
        const uploading = QueueOutbox.progress(message.threadId, entry.id)
        return only(withEntry(model, entry.id, { state: uploading ? 'checking' : 'unconfirmed', uploading }))
      }
      // Another tab let go of it and the server does not have it: it was deleted, or its words are back in that composer.
      return only(message.state === 'missing' ? withoutEntry(model, entry.id) : model)
    },
    QueueOutboxChanged: (message): ThreadViewStep => {
      if (message.threadId !== model.threadId) return only(model)
      const queuing = QueueOutbox.merged(model.threadId, model.queuing)
      return only(queuing === model.queuing ? model : { ...model, queuing })
    },
    QueuedAgain: (message): ThreadViewStep => {
      const entry = model.queuing.find(each => each.id === message.id && each.state === 'unconfirmed')
      if (entry === undefined) return only(model)
      const { id } = entry
      if (entry === firstOf(model)) return sendAgain(model, false)
      if (startsTurn(model)) return only(withEntry(model, id, { state: 'sending', held: 'again' }))
      return {
        model: { ...withEntry(model, id, { state: 'sending' }), error: '' },
        commands: [queueTurn(model, entry, { again: true })],
      }
    },
    TookBack: (message): ThreadViewStep => letGo(model, message.id, true),
    DiscardedQueued: (message): ThreadViewStep => letGo(model, message.id, false),
    QueueWithdrawn: (message): ThreadViewStep => {
      if (message.threadId !== model.threadId) return only(model)
      const read = { ...model, queued: model.queued + 1 }
      if (message.state === 'gone') return only(read)
      return only({ ...read, notice: message.state === 'posted' ? alreadySent : 'The server did not answer: that message may still be sent.' })
    },
    ReadQueue: (message): ThreadViewStep => {
      const stored = new Set(message.ids)
      const arrived = model.sending !== null && stored.has(model.sending.queuing) ? sentFrom(model) : model
      const waits = (entry: QueueEntry) => entry.state !== 'queued' && !stored.has(entry.id)
      return only({
        ...arrived,
        queueIds: message.ids,
        queueSendable: message.sendable,
        queueGrouped: message.grouped === true,
        queuing: model.queuing.every(waits) ? model.queuing : model.queuing.filter(waits),
      })
    },
    ReceivedPreferences: (message): ThreadViewStep =>
      only({
        ...model,
        foldsOpen: message.foldsOpen,
        busyEnter: message.busyEnter,
        composerPlaceholder: message.composerPlaceholder,
        replyPlaceholder: message.replyPlaceholder,
        tintOwnMessages: message.tintOwnMessages,
        afterSend: message.afterSend,
        fontSize: message.fontSize,
        forceStopAfterMillis: message.forceStopAfterMillis,
        threadMarks: message.threadMarks,
        recentThreads: message.recentThreads,
        recent: model.recent.slice(0, message.recentThreads),
        threadMarksPlace: message.threadMarksPlace,
      }),
    // The gallery walks every image the thread holds: the ones its messages name are read as it opens, then loaded.
    OpenedQueuedImages: (message): ThreadViewStep => {
      const first = message.images[0]
      if (first === undefined) return only(model)
      const uris = message.images.map(image => image.uri).filter(uri => !(uri in model.thumbs))
      const opened = withFull({
        ...model,
        queuedImages: message.images,
        gallery: first.uri,
        thumbs: { ...model.thumbs, ...Object.fromEntries(uris.map(uri => [uri, ''])) },
      })
      return { model: opened.model, commands: [...uris.map(uri => LoadThumb.make({ uri, threadId: model.threadId })), ...opened.commands] }
    },
    OpenedImage: (message): ThreadViewStep => {
      const texts = model.messages.flatMap(item => item.parts.flatMap(part => (part._tag === 'Text' ? [part.text] : [])))
      // A path its message carries a copy of opens that copy.
      const uri = model.messages.flatMap(copiesIn).findLast(copy => copy.path === message.uri)?.uri ?? message.uri
      const known = imagesOf(model).some(image => image.uri === uri)
      const opened = withFull(known ? { ...model, gallery: uri } : model)
      return { model: opened.model, commands: [ReadNamedImages.make({ texts, open: uri }), ...opened.commands] }
    },
    ReceivedNamedImages: (message): ThreadViewStep => {
      const next = { ...model, named: message.images }
      const open = next.gallery === '' && imagesOf(next).some(image => image.uri === message.open) ? { ...next, gallery: message.open } : next
      return readGallery(open)
    },
    PreviewedImage: (message): ThreadViewStep => readNamed(model, [message.uri]),
    ReceivedEmbeds: (message): ThreadViewStep => readNamed(model, message.uris),
    FoundFile: (message): ThreadViewStep => {
      // Its thumbnail stays empty, so nothing reads it again; the timeline draws it as a file.
      const next = { ...model, files: { ...model.files, [message.uri]: message.file }, ahead: without(model.ahead, message.uri) }
      return readAhead(next)
    },
    UnreadableImage: (message): ThreadViewStep => {
      const next = { ...model, unreadable: { ...model.unreadable, [message.uri]: message.reason }, ahead: without(model.ahead, message.uri) }
      return message.uri === next.gallery ? readGallery(next) : readAhead(next)
    },
    RetriedImage: ({ uri }): ThreadViewStep => {
      const again = readNamed({ ...model, thumbs: Record.remove(model.thumbs, uri), unreadable: Record.remove(model.unreadable, uri) }, [uri])
      return { ...again, model: { ...again.model, unreadable: { ...again.model.unreadable, [uri]: 'Trying again…' } } }
    },
    CheckedNamedImages: (message): ThreadViewStep => {
      const broken = message.unreadable.filter(image => !model.thumbs[image.uri] && namingSeq(model, image.uri) === undefined)
      return broken.length === 0
        ? only(model)
        : only({ ...model, unreadable: { ...model.unreadable, ...Object.fromEntries(broken.map(image => [image.uri, image.reason])) } })
    },
    BrokeImage: (message): ThreadViewStep => {
      // Only the address a picture is drawn from now: an older one's error arrives after its refresh already landed.
      if (model.thumbs[message.uri] !== message.src && model.full[message.uri] !== message.src) return only(model)
      const { [message.uri]: _full, ...full } = model.full
      return {
        model: { ...model, full, thumbs: { ...model.thumbs, [message.uri]: '' } },
        commands: [RefreshImage.make({ uri: message.uri, src: message.src, threadId: model.threadId })],
      }
    },
    OpenedPanel: (message): ThreadViewStep => ({ model, commands: [], out: { _tag: 'OpenPanel', kind: message.kind, params: message.params } }),
    SteppedImage: (message): ThreadViewStep => {
      const images = imagesOf(model)
      const at = images.findIndex(image => image.uri === model.gallery)
      const next = images[Math.max(0, Math.min(images.length - 1, at + message.delta))]
      return withFull(at === -1 || next === undefined ? model : { ...model, gallery: next.uri })
    },
    ClosedImage: (): ThreadViewStep => readAhead({ ...model, gallery: '' }),
    OpenedImageMenu: (message): ThreadViewStep => only({ ...model, imageMenu: { uri: message.uri, x: message.x, y: message.y } }),
    ClosedImageMenu: (): ThreadViewStep => only({ ...model, imageMenu: null }),
    ImageActionFailed: (message): ThreadViewStep => only({ ...model, error: message.message, errorTag: '', imageFailure: message.message }),
    ActedOnImage: (message): ThreadViewStep => {
      const closed = { ...withoutImageFailure(model), imageMenu: null }
      if (message.action === 'reveal')
        return revealable(message.uri)
          ? { model: closed, commands: [RevealImage.make({ uri: message.uri })] }
          : only({ ...closed, error: 'Show in Finder works for a stored image, on the machine NOTREcode runs on: download the image instead.' })
      const image = imagesOf(model).find(each => each.uri === message.uri) ?? httpOf(message.uri)
      if (image === undefined || image.src === '') return only({ ...closed, error: 'The image is still loading: retry in a moment.' })
      // A save hands what it has to a link of this page, and a browser follows an address of another origin instead of
      // saving it: what the thread holds for this picture is read as bytes whenever it is not bytes already.
      if (hasWhole(image.uri) && !(model.full[image.uri] ?? '').startsWith('data:'))
        return { model: closed, commands: [loadFull(model, image.uri, message.action)] }
      return { model: closed, commands: [imageAction({ action: message.action, uri: image.uri, src: image.src, model: closed })] }
    },
    ReceivedSeen: (message): ThreadViewStep =>
      reachLine(reportSeen({ ...model, seen: { thread: message.thread, seq: message.seq, at: message.at, line: 'pending' }, reported: message.seq })),
    Left: (message): ThreadViewStep => only(model.away === null ? { ...model, away: message.at } : model),
    Returned: (message): ThreadViewStep => returned(model, message.at),
    ReceivedPlace: (message): ThreadViewStep => placed(model, message.thread, message.seq),
    Saw: (message): ThreadViewStep => only({ ...model, reported: Math.max(model.reported, message.seq), seen: sawUpTo(model, message.seq) }),
    SeeFailed: (): ThreadViewStep => only(model),
    WatchFailed: (message): ThreadViewStep => {
      if (message.threadId !== model.threadId || message.opened !== model.opened) return only(model)
      const { restarts, tries } = model.watch
      const watch = { restarts, tries: tries + 1, reason: message.reason }
      const { threadId, opened } = message
      return { model: { ...model, seek: null, watch }, commands: [WaitForWatch.make({ threadId, opened, restarts, tries: watch.tries })] }
    },
    WatchedAgain: (message): ThreadViewStep => {
      const { restarts, reason } = model.watch
      if (message.threadId !== model.threadId || message.opened !== model.opened || message.restarts !== restarts || reason === '') return only(model)
      // Its newest page says how far the thread goes by now, as after a lost connection: the rows drawn stay.
      return only({ ...model, since: 0, watch: { ...model.watch, restarts: restarts + 1 } })
    },
    ReceivedMessages: (message): ThreadViewStep => {
      const reading = model.watch.tries === 0 ? model : { ...model, watch: { ...model.watch, tries: 0, reason: '' } }
      const next =
        message.event._tag === 'Snapshot'
          ? reachLine(receivedMessages(reading, message.event))
          : receivedMessages(othersFrom(reading, message.event), message.event)
      const settled = restoreFindIfReady(refreshFind(next, true))
      // Playback has no page cache. Even a no-op invalidation would emit an unrecorded InvalidatedMessages.
      if (model.replay) return settled
      // The thread changed: the pages this tab (or another view of it) holds are from before this event, so the next read
      // of any of them asks the server. Nothing else drops them, which is why a render or a seek never reads them again.
      return { ...settled, commands: [...settled.commands, InvalidateMessages.make({ threadId: model.threadId, from: lowestSeq(message.event) })] }
    },
    ReceivedNames: (message): ThreadViewStep => {
      // Each picture is read once per view, whatever the number of its author's messages: a hash is the picture's content.
      const hashes = [...new Set(message.profiles.flatMap(profile => (profile.avatar == null ? [] : [profile.avatar.hash])))].filter(
        hash => model.pictures[hash] === undefined,
      )
      return {
        model: {
          ...model,
          // Merged: one answer names the authors it asked for, and an answer for another author arrives on its own.
          names: {
            ...model.names,
            ...Object.fromEntries(
              message.profiles.map(profile => [
                profile.participant,
                {
                  name: profile.name,
                  kind: profile.kind,
                  initials: profile.initials,
                  color: profile.color,
                  handle: profile.handle ?? null,
                  avatar: profile.avatar ?? null,
                  agent: profile.agent ?? null,
                },
              ]),
            ),
          },
          pictures: { ...model.pictures, ...Object.fromEntries(hashes.map(hash => [hash, ''])) },
        },
        commands: hashes.map(hash => LoadPicture.make({ hash })),
      }
    },
    ReceivedPicture: (message): ThreadViewStep => only({ ...model, pictures: { ...model.pictures, [message.hash]: message.url } }),
    ProfilesChanged: (): ThreadViewStep => {
      const ids = facePeople(model)
      // ReceivedNames replaces each answered profile whole: a new hash loads its picture, a removed one leaves the initials.
      return model.replay || ids.length === 0 ? only(model) : { model, commands: [ResolveNames.make({ ids })] }
    },
    // The whole thread's turns, for the rail and the Messages list: one light row each, however few of them the page holds.
    ReceivedTurns: (message): ThreadViewStep => {
      if (message.threadId !== model.threadId || message.asked !== model.turnsReading) return only(model)
      const { from, turns } = message
      const held = turns === null ? model.turns : [...model.turns.filter(turn => turn.seq < from), ...turns]
      const whole = from === 0
      // A partial read says nothing of the turns before it: the whole one that waits its turn does.
      const again = turns === null ? whole && model.turnsPartial > 0 : message.partial && (whole || model.turnsPartial === 0)
      const settled = whole && turns !== null ? 0 : model.turnsPartial
      const turnsPartial = again ? model.turnsPartial + 1 : settled
      const turnsWords = whole && turns !== null ? message.words : model.turnsWords
      // A read of the words that failed is asked again by the next thing that shows them, not in a loop.
      const wordsWanted = turns === null && message.words && !model.turnsWords ? false : model.wordsWanted
      const marksOnly = whole && turns !== null && !message.words && !wordsWanted
      const read = withWords(withTurns(only({ ...model, turnsReading: '', turnsMissed: turns === null, turnsPartial, turns: held, turnsWords, wordsWanted })))
      const waits = [
        ...(again ? [AwaitTurns.make({ threadId: model.threadId, partial: turnsPartial })] : []),
        ...(marksOnly ? [AwaitWords.make({ threadId: model.threadId })] : []),
      ]
      return waits.length === 0 ? read : { ...read, commands: [...read.commands, ...waits] }
    },
    WantedWords: (message): ThreadViewStep =>
      message.threadId !== model.threadId || model.threadId === '' || model.replay || model.turnsWords || model.wordsWanted
        ? only(model)
        : withWords(only({ ...model, wordsWanted: true })),
    TurnsDue: (message): ThreadViewStep => {
      if (message.threadId !== model.threadId || message.partial !== model.turnsPartial) return only(model)
      if (model.turnsReading !== '') return { model, commands: [AwaitTurns.make({ threadId: model.threadId, partial: message.partial })] }
      return askTurns(only(model), model.turnsFor, 0)
    },
    /**
     * A turn pressed on the rail or in the Messages list, or Back: the view is put at its row, with no mark and no glide
     * (owner, 2026-12-27), when the page holds it, else once the messages around it are read (`LoadAround`), one read
     * however far back the turn sits.
     */
    OpenedTurn: (message): ThreadViewStep =>
      model.threadId === '' || model.replay
        ? only(model)
        : seekMessage(
            only({
              ...model,
              // A turn is named by its place: its message's id is not sent.
              seek: { messageId: '', seq: message.seq, root: scopedId('thread-scroll'), wash: false, placed: true, tries: 0 },
            }),
          ),
    ReceivedAround: (message): ThreadViewStep => {
      if (message.threadId !== model.threadId || message.opened !== model.opened) return only(model)
      // A second jump pressed meanwhile still waits for its own page.
      const answered = model.seek !== null && model.seek.messageId === message.messageId && (model.seek.seq ?? 0) === message.seq
      if (message.messages.length === 0) return only(answered ? { ...model, seek: null } : model)
      // The reader went somewhere else while this page was read: it must not replace the messages in front of them.
      if (!answered && model.trimmed) return only(model)
      const newest = Math.max(model.latest, newestIn(model.messages))
      const oldest = message.messages[0]?.seq ?? 0
      // The page replaces the window: the messages after it are not loaded any more, so the watch stops appending (`later`)
      // and no row is drawn with a hole before it. `Back to the newest message` reads the newest page again.
      const page = withThumbs(
        {
          ...model,
          messages: [...message.messages],
          earlier: oldest <= 1 ? null : oldest,
          later: message.next === null ? gapAfter(message.messages, newest) : newestIn(message.messages),
          latest: newest,
          latestDrawn: newestDrawn(model, model.messages),
          trimmed: true,
          // Pages asked for around the window this one replaces: an answer to them must not take the reader away again.
          asking: { earlier: null, later: null },
          error: '',
        },
        message.messages,
      )
      const landed = seekMessage({
        commands: [...page.commands, ...wholeBodies(page.model)],
        model: { ...page.model, shown: Math.max(timelinePage, rowsOf(page.model).length) },
      })
      const landing = !model.find.open && landed.commands.some(command => command.name === 'RevealMessage' || command.name === 'RevealCall')
      const there = restoreFindIfReady(refreshFind({ ...landed, model: { ...landed.model, landing, seek: answered ? null : landed.model.seek } }))
      return landing ? readBeside(there) : there
    },
    ReceivedTail: (message): ThreadViewStep => {
      if (message.threadId !== model.threadId || message.opened !== model.opened || model.asking.later?.ask !== 'newest') return only(model)
      const page = withThumbs(
        {
          ...answeredPage(model, 'later'),
          messages: message.messages.toSorted((left, right) => left.seq - right.seq),
          earlier: message.next,
          shown: timelinePage,
          later: gapAfter(message.messages, model.latest),
          landing: false,
          error: '',
        },
        message.messages,
      )
      const settled = reportSeen(page.model)
      const step = { ...settled, commands: [...page.commands, ...settled.commands, ...wholeBodies(page.model)] }
      return restoreFindIfReady(model.seek !== null || model.find.open ? refreshFind(seekMessage(step)) : toNewest(step))
    },
    // An answer that comes once they read elsewhere would take the text from under them (`ReceivedTail`).
    LeftLater: (): ThreadViewStep => {
      const away = model.stoppedAt === null ? model : { ...model, stoppedAt: null }
      return away.asking.later?.ask === 'newest' && !away.landing
        ? only({ ...answeredPage(away, 'later'), late: away.late?.edge === 'later' ? null : away.late })
        : only(away)
    },
    ShowedLater: (): ThreadViewStep => (model.landing ? only(model) : scrollMotion.isMoving() ? heldPage(model, 'later') : nextPage(model, 'later')),
    ScrollRested: (): ThreadViewStep => {
      if (scrollMotion.isMoving()) return only(model)
      const landed = landHeld(model)
      const reserve = landed.model.reserve
      return reserve === undefined || reserve.room === reserve.capacity
        ? landed
        : { ...landed, model: { ...landed.model, reserve: { ...reserve, room: reserve.capacity } } }
    },
    HistoryMeasured: (message): ThreadViewStep => {
      if (message.threadId !== model.threadId || message.opened !== model.opened) return only(model)
      const previous = model.reserve
      const page = message.landed && message.page > 0 ? message.page : previous !== undefined && previous.page > 0 ? previous.page : message.page
      if (
        !scrollMotion.isMoving() &&
        previous !== undefined &&
        previous.room === message.room &&
        previous.capacity === message.capacity &&
        previous.page === page
      )
        return only(model)
      const measured: ThreadViewModel = { ...model, reserve: { room: message.room, capacity: message.capacity, page } }
      return landKeptInMotion(measured) ?? only(measured)
    },
    PageFailed: (message): ThreadViewStep => {
      const { edge, cursor } = message.late
      if (message.threadId !== model.threadId || message.opened !== model.opened || model[edge] !== cursor) return only(model)
      return only({ ...model, late: message.late, seek: null })
    },
    PageWasLate: (message): ThreadViewStep => {
      const { asked, connected } = message
      const edge = edgeOf(asked.ask)
      const known = model.asking[edge]
      // The watch of an ask that a newer one replaced, or of a page answered since.
      if (message.threadId !== model.threadId || known === null || known.opened !== asked.opened || known.cursor !== asked.cursor) return only(model)
      if (known.tries !== asked.tries) return only(model)
      // The newest page is the same one wherever the window ends meanwhile.
      if (asked.opened === model.opened && asked.ask === 'newest' && model.later !== null && model.later !== asked.cursor)
        return askPage(model, { ...asked, cursor: model.later, tries: asked.tries + 1 })
      // The reader's window moved off this page: nobody waits for it, and a later need asks from the start.
      if (asked.opened !== model.opened || model[edge] !== asked.cursor) return only(answeredPage(model, edge))
      // A page that failed says why until it lands: a wait after it knows less.
      const reason = model.late?.edge === edge && model.late.cursor === asked.cursor ? model.late.reason : ''
      const late = { edge, cursor: asked.cursor, reason, waitsFor: connected ? ('server' as const) : ('connection' as const) }
      return askPage({ ...model, late }, { ...asked, tries: asked.tries + 1 })
    },
    PlaceWasLate: (message): ThreadViewStep => {
      const seek = model.seek
      if (message.threadId !== model.threadId || message.opened !== model.opened || seek === null) return only(model)
      if (seek.messageId !== message.messageId || (seek.seq ?? 0) !== message.seq || seek.tries !== message.tries) return only(model)
      return askPlace(only(model), { ...seek, waitsFor: message.connected ? 'server' : 'connection' })
    },
    PageAskEnded: (): ThreadViewStep => only(model),
    RetriedPage: (message): ThreadViewStep => readPage(model, message.edge, true),
    ReceivedLater: (message): ThreadViewStep => {
      if (message.threadId !== model.threadId || message.opened !== model.opened) return only(model)
      // The newest page was asked for since, and replaces the window.
      if (model.asking.later?.ask === 'newest') return only(model)
      if (message.cursor !== model.later) return only(model.asking.later?.cursor === message.cursor ? answeredPage(model, 'later') : model)
      if (scrollMotion.isMoving()) return only(holdPage(model, 'later', message.cursor, message.messages, message.next))
      return joinedLater(model, message.messages, message.next)
    },
    MeasuredWindow: (message): ThreadViewStep => {
      if (message.threadId !== model.threadId || message.opened !== model.opened || model.seek !== null) return only(model)
      // The pane was measured before the jump scrolled it: what it shows is not where the reader is about to be.
      if (model.landing) return only(model)
      // Letting rows go changes the rows drawn: it waits for the scroll to rest.
      if (scrollMotion.isMoving()) return only({ ...model, due: { ...model.due, trim: model.due.trim ?? windowLimit } })
      const messages = MessageWindow.cut(model.messages, message)
      if (messages === model.messages) return only(model)
      // The bar keeps its current match loaded.
      const match = model.find.open ? model.find.matches[model.find.index] : undefined
      if (match !== undefined && model.messages.some(item => item.id === match.messageId) && !messages.some(item => item.id === match.messageId))
        return only(model)
      const [oldest, newest] = [messages[0]?.seq ?? 0, messages.at(-1)?.seq ?? 0]
      return only({
        ...model,
        messages,
        kept: keepRest(model.kept, model, messages),
        earlier: messages[0] === model.messages[0] ? model.earlier : oldest,
        later: messages.at(-1) === model.messages.at(-1) ? model.later : newest,
        latest: Math.max(model.latest, newestSeq(model)),
        latestDrawn: newestDrawn(model, model.messages),
        trimmed: true,
      })
    },
    ReachedNewest: (): ThreadViewStep => (model.later === null ? bounded(only(model), timelinePage) : only(model)),
    LandedOnNewest: (): ThreadViewStep => only(model.landing ? { ...model, landing: false } : model),
    // It ends a jump that still waits: `trimmed` keeps that page, and the unread line's, from taking the reader away again.
    ReturnedToNewest: (): ThreadViewStep => readPage(model.seek === null ? model : { ...model, seek: null, trimmed: true }, 'newest'),
    ReceivedEarlier: (message): ThreadViewStep => {
      // Only the open that asked can take the answer, and only the page it is still waiting for: a reply for a thread
      // this tab left, for an open it has since replaced, or a second answer for a page already joined draws nothing.
      if (message.threadId !== model.threadId || message.opened !== model.opened) return only(model)
      if (message.cursor !== model.earlier) return only(model.asking.earlier?.cursor === message.cursor ? answeredPage(model, 'earlier') : model)
      if (scrollMotion.isMoving()) {
        return landInMotion(model, message.messages, message.next) ?? only(holdPage(model, 'earlier', message.cursor, message.messages, message.next))
      }
      return joinedEarlier(model, message.messages, message.next)
    },
    // Messages the page held cut, read again: the same open's answer only. Each replaces the copy the page holds when it
    // carries more of it, so a window read for its words never cuts a call the person has open, and a message the page
    // does not hold (past the window a jump loaded) leaves no hole.
    ReceivedWhole: (message): ThreadViewStep => {
      if (message.threadId !== model.threadId || message.opened !== model.opened) return only(model)
      const held = model.messages.find(item => item.seq === message.seq)
      if (held === undefined || droppedFromMessage(held) === 0) return only(model)
      const fuller = message.messages.filter(item => item.id === held.id && droppedFromMessage(item) === 0)
      if (fuller.length === 0) return only({ ...model, failedWhole: [...new Set([...model.failedWhole, held.id])] })
      const next = withThumbs({ ...model, messages: upsertAll(model.messages, fuller), failedWhole: without(model.failedWhole, held.id) }, fuller)
      return restoreFindIfReady(refreshFind(next))
    },
    NeededWhole: (message): ThreadViewStep => {
      const held = model.messages.find(item => item.id === message.messageId)
      if (held === undefined) return only(model)
      const retry = model.failedWhole.includes(held.id)
      return { model: retry ? { ...model, failedWhole: without(model.failedWhole, held.id) } : model, commands: [readWhole(model, held.seq, retry)] }
    },
    // The pages were already dropped by the call that asked; the watch's own commands carry on from here.
    InvalidatedMessages: (): ThreadViewStep => only(model),
    RestartedAgentEvents: (message): ThreadViewStep => only(readAgain(model, message.cursor)),
    ReceivedAgentEvent: (message): ThreadViewStep => {
      const drawn = onAgentEvent(model, message.event)
      // A page still waiting for its turn's offset keeps waiting: the offset, not an event heard before it, says where to begin.
      const next = message.cursor === undefined || model.agentFrom === 'run' ? drawn : { ...drawn, agentFrom: message.cursor }
      // A turn another person started (or this page's own, ahead of its answer): the page follows it, so Enter queues for
      // the agent instead of starting a second run, and Stop reaches it.
      const event = message.event
      return !model.replay && event._tag === 'StepStarted' && event.runId !== '' && event.runId !== model.runId
        ? { model: { ...next, runId: event.runId, busy: true }, commands: [], out: { _tag: 'StartedRun', runId: event.runId } }
        : { model: next, commands: event._tag === 'ApprovalNeeded' && !model.replay ? wholeBodies(next) : [] }
    },
    ReceivedContext: (message): ThreadViewStep =>
      only({
        ...model,
        // A page that may not list the agents (an invited guest) names none, and that answer may come after
        // `agents.ofThread` named the thread's own agent: an empty list keeps the names the page has, so the seat never
        // falls back to an agent's id.
        agentNames: Object.keys(message.agents).length === 0 ? model.agentNames : message.agents,
        profiles: message.profiles,
        me: message.me,
        ...(message.me === model.me || model.replay
          ? {}
          : {
              ...recoveredPresses(message.me, model.threadId),
              waitingSteers: model.me === '' ? model.waitingSteers : [],
              sending: model.me !== '' && model.sending?.steer ? null : model.sending,
            }),
        defaultAgent: { id: message.agentId, model: message.model },
        agent: model.agent.id === '' ? { id: message.agentId, model: message.model } : model.agent,
      }),
    ReceivedModelRoute: (message): ThreadViewStep =>
      message.thread !== model.threadId || (model.agentPicked && message.why === 'opened') || (model.routePicked && message.why !== 'written')
        ? only(model)
        : only({
            ...model,
            agent: { id: message.runtime || model.agent.id, model: message.route.model },
            agentPicked: true,
            routePicked: false,
            route: message.route,
            accountName: message.accountName,
            effort: message.route.effort ?? '',
          }),
    // The seat kept a pick for this thread: its card runs the next turn on it, and this browser's next new thread starts
    // on it too (`new-thread-route.ts`, the model picked last in any thread). An existing thread already wrote it.
    RoutePicked: (message): ThreadViewStep => {
      const effort = Option.getOrNull(decodeEffort(message.effort)) ?? ''
      return {
        model: {
          ...model,
          agent: { id: message.agent, model: message.model },
          agentPicked: true,
          routePicked: true,
          route: pickedRoute({ model: message.model, account: message.account, effort: message.effort }),
          accountName: message.accountName,
          effort,
        },
        commands: [
          RememberNewThreadRoute.make({
            route: { agent: message.agent, model: message.model, effort, account: message.account, accountName: message.accountName },
          }),
        ],
      }
    },
    // A new thread with nothing picked of its own starts where this browser last picked, as the seat showed it there.
    RememberedRoute: (message): ThreadViewStep =>
      message.route === null || message.route.model === '' || model.threadId !== '' || model.agentPicked || model.role !== null
        ? only(model)
        : only({
            ...model,
            agent: { id: message.route.agent, model: message.route.model },
            agentPicked: true,
            route: pickedRoute(message.route),
            accountName: message.route.accountName,
            effort: Option.getOrNull(decodeEffort(message.route.effort)) ?? '',
          }),
    // Use for new threads names what new threads start on: the model kept here gives way, as it did in the shell before the
    // pick moved into this panel. A thread that is open keeps its own route: the button touches none.
    ForgotNewThreadRoute: (): ThreadViewStep => ({ model, commands: [RememberNewThreadRoute.make({ route: null })] }),
    // The composer's agent select: the profile that names the thread's own default is that same pick in one
    // representation, `''` (the check the shell used to make with the panel's own default agent).
    PickedAgent: (message): ThreadViewStep => {
      const thread = model.threadId
      const role = roleNamed(model, message.agent)
      const { [roleSetting]: _replaced, ...others } = model.drafted
      const drafted = thread !== '' ? model.drafted : role === '' ? others : { ...others, [roleSetting]: role }
      return { model: { ...model, role, drafted }, commands: thread === '' ? [] : [KeepThreadAgent.make({ thread, agent: role })] }
    },
    ReceivedLastRun: (message): ThreadViewStep => {
      // The thread keeps the agent and model its last run recorded across a restart or a reload, unless picked here.
      const known = {
        ...model,
        turnKnown: true,
        ...(message.active && message.model !== '' ? { runningPick: { runId: message.runId, provider: message.agent, model: message.model } } : {}),
      }
      const resumed = message.agent === '' || model.agentPicked ? known : { ...known, agent: { id: message.agent, model: message.model } }
      // The opening read may trail live events. Only a terminal snapshot of the same turn can advance them.
      if (model.runId !== '' && model.runId === message.runId && !message.active) return releaseTurn(only(idleTurn(settledLive(resumed))))
      return releaseTurn(
        message.runId === '' || model.busy || model.runId !== ''
          ? only(resumed)
          : { model: { ...resumed, runId: message.runId, busy: message.active }, commands: [], out: { _tag: 'StartedRun', runId: message.runId } },
      )
    },
    ReceivedAccess: (message): ThreadViewStep => (message.thread === model.threadId ? only({ ...model, rights: message.rights }) : only(model)),
    ReceivedFleetLink: (message): ThreadViewStep => (message.thread === model.threadId ? only({ ...model, fleetLink: message.link }) : only(model)),
    ReceivedThreadAgent: (message): ThreadViewStep =>
      message.thread === model.threadId
        ? only({
            ...model,
            threadAgent: message.id,
            agentNames: message.name === '' ? model.agentNames : { ...model.agentNames, [message.id]: message.name },
          })
        : only(model),
    ReceivedMirroredWork: (message): ThreadViewStep => (message.thread === model.threadId ? only({ ...model, mirrored: message.work }) : only(model)),
    ReceivedBackgroundJobs: (message): ThreadViewStep =>
      message.thread !== model.threadId
        ? only(model)
        : {
            model: { ...model, backgroundJobs: message.jobs, waitReason: message.reason },
            commands: message.working && !model.busy ? [FindTurn.make({ thread: message.thread })] : [],
          },
    // The facts may trail the turn: a run this view already followed, or one it follows now, is not a new turn.
    FoundTurn: (message): ThreadViewStep =>
      message.thread !== model.threadId || !message.active || model.busy || message.runId === model.runId
        ? only(model)
        : { model: { ...model, runId: message.runId, busy: true }, commands: [], out: { _tag: 'StartedRun', runId: message.runId } },
    SetWorkFolds: ({ open }): ThreadViewStep => {
      const expanded = model.expanded.filter(key => !key.startsWith('fold:'))
      return only({ ...model, workFolds: { open, nested: expanded }, expanded })
    },
    ToggledTool: (message): ThreadViewStep => {
      const next = {
        ...model,
        expanded: model.expanded.includes(message.callId) ? model.expanded.filter(open => open !== message.callId) : [...model.expanded, message.callId],
      }
      return { model: next, commands: wholeBodies(next) }
    },
    DeliverSteer: (message): ThreadViewStep => {
      const { messageId } = message
      const steer = model.steers[messageId]
      // A second press, a key held down or a press on a message already read: the first one is under way.
      if (steer === undefined || steer.state !== 'queued' || steer.taking !== undefined) return only(model)
      if (model.runId === '')
        return only({ ...model, steers: takeSteer(model.steers, messageId, { refused: 'No turn is running: send it as a new message.' }) })
      return {
        model: { ...model, steers: takeSteer(model.steers, messageId, { taking: 'sending' }) },
        commands: [TakeSteer.make({ runId: model.runId, messageId, all: message.all === true }), AwaitSteer.make({ messageId })],
      }
    },
    SentQueued: (message): ThreadViewStep => {
      const { id } = message
      if (model.steers[id]?.taking !== undefined) return only(model)
      return {
        model: { ...model, steers: { ...model.steers, [id]: { state: 'queued', mode: 'next-step', taking: 'sending', row: true } } },
        commands: [AwaitSteer.make({ messageId: id })],
      }
    },
    QueuedSent: (message): ThreadViewStep => {
      const { id, posted } = message
      if (!message.sent) return only({ ...model, steers: Record.filter(model.steers, (_, key) => key !== id) })
      // It started a turn of its own. The row keeps its words until the queue is read again without it.
      if (posted === null) return only(model)
      // The running turn holds it now, as it holds any steer: from here on it is that message's own Send now.
      const steers = advanceSteer(model.steers, posted, { state: 'queued', mode: 'next-step' })
      return update({ ...model, steers }, ThreadViewMessage.DeliverSteer({ messageId: posted }))
    },
    SentAllQueued: ({ mode }): ThreadViewStep => (mode ? { model, commands: [SteerQueued.make({ threadId: model.threadId, mode })] } : sendWholeQueue(model)),
    GroupChanged: ({ threadId, error }): ThreadViewStep =>
      threadId !== model.threadId ? only(model) : only({ ...model, queued: model.queued + 1, ...(error ? { error, errorTag: '' } : {}) }),
    SendAllSlow: (): ThreadViewStep => (model.sendingAll === 'sending' ? only({ ...model, sendingAll: 'slow' }) : only(model)),
    AllQueuedSent: (message): ThreadViewStep => {
      // Another thread was opened meanwhile: the answer is about the one left, which reads its own queue when it opens.
      if (model.sendingAll === null) return only(model)
      // What went no longer waits: the thread's line stops counting it here, not at the card's next read.
      const went = new Set(message.sent.map(one => one.id))
      const queueIds = model.queueIds === null ? null : model.queueIds.filter(id => !went.has(id))
      const answered = { ...model, sendingAll: null, queued: model.queued + 1, queueIds, queueSendable: 0 }
      if (message.error !== '') return only({ ...answered, error: `Could not send the queue: ${message.error}`, errorTag: '' })
      // Each row keeps saying it goes until the queue is read again without it; one already in the thread has no row left.
      const landed = new Set(model.messages.map(item => item.correlationId))
      const waiting = { state: 'queued', mode: 'next-step', row: true } as const
      const rows = message.sent
        .filter(one => !landed.has(one.id))
        .map(one => [one.id, { ...waiting, taking: 'sending' as const, sent: true as const }] as const)
      const { stopped } = message
      const kept = stopped === null ? [] : [[stopped.id, { ...waiting, refused: `Still queued: ${stopped.reason}` }] as const]
      const steers = message.sent.reduce(
        (known, one) => (one.posted === null ? known : advanceSteer(known, one.posted, { state: 'queued', mode: 'next-step' })),
        { ...model.steers, ...Object.fromEntries([...rows, ...kept]) },
      )
      // The first one makes the turn read now, and the others follow it in order: taking a later one would put it in front.
      const first = message.sent[0]?.posted ?? null
      return first === null || model.runId === ''
        ? only({ ...answered, steers })
        : update({ ...answered, steers }, ThreadViewMessage.DeliverSteer({ messageId: first, all: true }))
    },
    ToggledCalls: (message): ThreadViewStep => {
      const group = CallGroups.of(rowsOf(model), message.callId)
      if (group === undefined) return only(model)
      if (!group.open)
        return {
          ...only({ ...model, expanded: [...model.expanded, group.key] }),
          commands: wholeBodies({ ...model, expanded: [...model.expanded, group.key] }),
        }
      const closing = new Set([group.key, ...group.calls.map(call => call.callId)])
      return only({ ...model, expanded: model.expanded.filter(open => !closing.has(open)) })
    },
    RevealedTool: (message): ThreadViewStep => {
      // An explicit reveal can reach even a call that was open before Collapse all.
      const next = {
        ...model,
        expanded: model.expanded.includes(message.callId) ? model.expanded : [...model.expanded, message.callId],
        workFolds: model.workFolds === null ? null : { ...model.workFolds, nested: model.workFolds.nested.filter(key => key !== message.callId) },
      }
      return { model: next, commands: [RevealCall.make({ root: message.root, callId: message.callId }), ...wholeBodies(next)] }
    },
    RevealedTurn: (message): ThreadViewStep => ({ model, commands: [RevealTurn.make({ root: message.root, runId: message.runId })] }),
    RevealedOwn: (message): ThreadViewStep => {
      const own = ownNewest(model)
      return own === null ? only(model) : seekMessage(only({ ...model, seek: { ...own, root: message.root, wash: false, placed: true, tries: 0 } }))
    },
    RevealedMessage: (message): ThreadViewStep =>
      seekMessage(
        only({
          ...model,
          seek:
            message.seq === undefined
              ? { messageId: message.messageId, root: message.root, wash: true, tries: 0 }
              : { messageId: '', root: message.root, wash: true, seq: message.seq, tries: 0 },
        }),
      ),
    RestoredPlace: (message): ThreadViewStep => {
      if (message.messageId === null) return only(model.seek?.restore === true ? { ...model, seek: null } : model)
      if (model.replay || model.find.open || (model.seek !== null && model.seek.restore !== true)) return only(model)
      const seek = { messageId: message.messageId, root: scopedId('thread-scroll'), wash: false, restore: true, tries: 0 }
      return seekMessage(only({ ...model, trimmed: true, seek }))
    },
    FindOpened: (message): ThreadViewStep => (findCode === undefined ? findLoading(model, message) : findCode.cases(model).FindOpened(message)),
    FindClosed: (): ThreadViewStep => (findCode === undefined ? bounded(only(model)) : findCode.cases(model).FindClosed()),
    FindTyped: (message): ThreadViewStep => (findCode === undefined ? findLoading(model, message) : findCode.cases(model).FindTyped(message)),
    FindStepped: (message): ThreadViewStep => (findCode === undefined ? only(model) : findCode.cases(model).FindStepped(message)),
    FindScoped: (message): ThreadViewStep => (findCode === undefined ? findLoading(model, message) : findCode.cases(model).FindScoped(message)),
    FindMoreTools: (): ThreadViewStep => (findCode === undefined ? only(model) : findCode.cases(model).FindMoreTools()),
    FindRetried: (): ThreadViewStep => (findCode === undefined ? only(model) : findCode.cases(model).FindRetried()),
    FoundMessages: (message): ThreadViewStep => (findCode === undefined ? only(model) : findCode.cases(model).FoundMessages(message)),
    FindMessagesFailed: (message): ThreadViewStep => (findCode === undefined ? only(model) : findCode.cases(model).FindMessagesFailed(message)),
    FindRestored: (): ThreadViewStep => only(model),
    // A reader who scrolled past the page while the jump landed stands among grey rows whose ask was not taken
    // (`ShowedLater`), and nothing says it again: the page below is read as soon as the jump is over.
    RevealSettled: (): ThreadViewStep => {
      if (!model.landing) return only(model.jumpedTo === '' ? model : { ...model, jumpedTo: '' })
      // The newest message was pressed while the jump still placed its own: the press is the later wish, so it wins.
      if (model.asking.later?.ask === 'newest') return { model: { ...model, jumpedTo: '' }, commands: [landOnNewest(model.later)] }
      return nextPage({ ...model, landing: false, jumpedTo: '' }, 'later')
    },
    Replay: (message): ThreadViewStep => replayed(model, message.event),
    // Pressed twice, a turn is asked to stop once: the first press already counts towards Force stop. Pressed before the
    // turn has its id, the press is kept and goes with it.
    Interrupt: (): ThreadViewStep => {
      if (model.runId === '') return only(model.busy ? { ...model, stopping: { runId: '', force: false, also: null } } : model)
      return model.stopping?.runId === model.runId ? only(model) : stopPressed(model, false)
    },
    ForceStop: (): ThreadViewStep => (model.runId === '' || viewer.guest() ? only(model) : stopPressed(model, true)),
    RunSettled: (message): ThreadViewStep => (message.runId === model.runId ? only(idleTurn(settledLive(model))) : only(model)),
    Retried: (message): ThreadViewStep => only({ ...model, runId: message.runId, busy: true, error: '' }),
    Interrupted: (message): ThreadViewStep => {
      // The answer names the run the page pressed Stop on: a turn it no longer shows, so the one that runs now keeps
      // its Stop (`endsTheTurn`).
      if (!endsTheTurn(model, message.runId)) return only(model)
      // A turn that has not reached a step boundary still runs: it stays busy, and stopping, until it settles.
      if (message.runId !== model.runId) return only({ ...model, busy: false, stopping: null })
      // A cancelled or paused turn is over here at once: its live step and the call it was running go with it, so the
      // timeline row settles to Stopped instead of keeping the call's running status until another read arrives.
      return only(message.state === 'running' ? model : idleTurn({ ...model, live: idleStep }))
    },
    StopFailed: (message): ThreadViewStep => {
      if (message.runId !== model.runId || !model.busy) return only(model)
      const told = { ...model, error: message.message, errorTag: message.tag }
      // A turn the server does not know is no turn to stop: the composer sends again.
      if (message.tag === 'AgentRunNotFound') return only(idleTurn(told))
      return only({ ...told, stopping: message.force ? { runId: message.runId, force: true, also: model.stopping?.also ?? null } : null })
    },
    StopOverdue: (message): ThreadViewStep =>
      model.busy && model.runId === message.runId && model.stopping?.runId === message.runId
        ? {
            model: { ...model, stopping: { runId: message.runId, force: true, also: model.stopping.also } },
            // A guest is offered no Force stop, and is not told the names of the commands.
            commands: viewer.guest() ? [] : [NameBackground.make({ runId: message.runId, afterMillis: 0 })],
          }
        : only(model),
    NamedBackground: (message): ThreadViewStep => {
      const { stopping } = model
      if (!model.busy || model.runId !== message.runId || stopping?.runId !== message.runId || !stopping.force) return only(model)
      return {
        model: { ...model, stopping: { ...stopping, also: message.also } },
        commands: [NameBackground.make({ runId: message.runId, afterMillis: namesEveryMillis })],
      }
    },
    SendFailed: (message): ThreadViewStep =>
      only({
        ...(message.posted || model.ownSend?.posted === true ? sentFrom(model) : restoredFrom(model)),
        sending: null,
        // No turn to wait for: the thread is watched live, as any open thread is.
        agentFrom: model.agentFrom === 'run' ? null : model.agentFrom,
        busy: model.busy && model.runId !== '',
        error: message.message,
        errorTag: message.tag,
      }),
    // A read that failed answers like one that did: no turn this page can see runs, so a press it held goes.
    Failed: (message): ThreadViewStep =>
      releaseTurn(only({ ...model, busy: false, turnKnown: true, seek: null, error: message.message, errorTag: message.tag ?? '' })),
    // Nothing this browser kept of it is drawn either: the server no longer has it, so no turn of it runs.
    FoundNoThread: (message): ThreadViewStep =>
      only(message.threadId === model.threadId ? { ...model, missing: true, busy: false, turnKnown: true, messages: [] } : model),
  })
}

/** The press itself draws Stopping, before the server answers; the one wait for Force stop starts with it. */
const stopPressed = (model: ThreadViewModel, force: boolean): ThreadViewStep => ({
  model: { ...model, stopping: { runId: model.runId, force: false, also: model.stopping?.runId === model.runId ? model.stopping.also : null } },
  commands: [InterruptTurn.make({ runId: model.runId, force }), AwaitStop.make({ runId: model.runId, millis: model.forceStopAfterMillis })],
})

/** An image action's refusal is over once the images change or the person tries again: its notice goes with it. */
const withoutImageFailure = (model: ThreadViewModel): ThreadViewModel =>
  model.imageFailure === '' ? model : { ...model, imageFailure: '', error: model.error === model.imageFailure ? '' : model.error }

/**
 * A send or a steer pressed further up (`web.afterSend`): the reader stays on the line they read, or goes to their message,
 * for which the newest page is read when it is not loaded. Only the press moves them, never the server's answer to it. A
 * queued message shows above the composer, so it moves nobody.
 */
const afterPress = (before: ThreadViewModel, step: ThreadViewStep): ThreadViewStep => {
  const { afterSend, later, sending } = step.model
  const held = step.model.waitingSteers.length > before.waitingSteers.length
  if (afterSend === 'stay' || (!held && (sending?.queuing !== '' || before.sending?.queuing === ''))) return step
  // `following` is no guide here: a busy page hears of a scroll after the press. At the newest message the landing moves nothing.
  if (later === null) return { ...step, commands: [...step.commands, landOnNewest(later)] }
  const read = readPage(step.model, 'newest')
  return { ...step, model: read.model, commands: [...step.commands, ...read.commands] }
}

/** A file that left the draft and went with no message: the server lets go of the bytes that went ahead. */
const dropRemoved = (before: ThreadViewModel, after: ThreadViewModel) => {
  const kept = [after.pending, after.sending?.files ?? [], ...after.queuing.map(entry => entry.files), ...after.waitingSteers.map(steer => steer.files)]
    .flat()
    .map(file => file.upload)
  for (const { upload } of before.pending) if (upload !== undefined && !kept.includes(upload)) earlyDrops.get(upload)?.()
}

/** A Stop pressed before the turn had its id goes as soon as it has one; a turn that never started leaves nothing to stop. */
const withEarlyStop = (step: ThreadViewStep): ThreadViewStep => {
  const { busy, runId, stopping } = step.model
  if (stopping?.runId !== '') return step
  if (!busy) return { ...step, model: { ...step.model, stopping: null } }
  if (runId === '') return step
  const pressed = stopPressed(step.model, false)
  return { ...pressed, commands: [...step.commands, ...pressed.commands] }
}

/** A draft emptied by hand is no longer the edited message: what is typed next goes last, as any new message does. */
const withoutStalePlace = (step: ThreadViewStep): ThreadViewStep =>
  step.model.queuePlace === null || step.model.draft !== '' || step.model.pending.length > 0 || sendsAlone(step.model)
    ? step
    : { ...step, model: { ...step.model, queuePlace: null } }

/**
 * What this browser keeps of the composer. While a thread is being made no thread id holds its messages yet, so they are
 * kept as the New thread page's draft: a reload before the server answers brings their words back.
 */
const keptDraft = (model: ThreadViewModel) => {
  const { draft, pending, queuePlace, returned } = makesThread(model) ? restoredFrom(model) : model
  const text = draft.trim()
  const before = returned.findLast(each => each.text === text)
  const { project, drafted, start } = model
  const where = model.localWhere ?? (makesThread(model) ? { mode: start.mode, base: start.base } : null)
  return {
    draft,
    pending,
    place: queuePlace,
    sent: before === undefined ? null : { key: before.key, text, annotations: before.annotations },
    ...(model.threadId === '' && start.host === '' && (where !== null || Object.keys(drafted).length > 0) ? { picks: { project, where, drafted } } : {}),
  }
}

const makesThread = (model: ThreadViewModel) => model.threadId === '' && model.sending !== null

/** The composer as this browser kept it. */
const draftFrom = (kept: ReturnType<typeof Drafts.read>, localProject?: string): Partial<ThreadViewModel> =>
  kept === null
    ? {}
    : {
        draft: kept.draft,
        pending: kept.pending,
        queuePlace: kept.place,
        ...(kept.picks !== undefined && kept.picks.project === localProject
          ? { drafted: kept.picks.drafted, localWhere: kept.picks.where, start: { ...emptyModel.start, ...kept.picks.where } }
          : {}),
        ...(kept.sent === null ? {} : { returned: [{ ...kept.sent, files: kept.pending }], notice: sentBefore }),
      }

/** A tag belongs to the words `Failed` drew: any other change of the notice drops it, so no stale fix stays beside it. */
const updateKeepingTag = (model: ThreadViewModel, message: ThreadViewMessage): ThreadViewStep => {
  const pressed = withWaitingSteer(afterPress(model, update(model, message)))
  const stepped = withEarlyStop(withHeldSent(landed(model, settleSteers(model, pressed))))
  const placed = message._tag === 'ComposerTyped' || message._tag === 'UpdatedDraft' ? withoutStalePlace(stepped) : stepped
  const updated = { ...placed, model: placedSend(model, placed.model) }
  const replaced = updated.model.threadId === model.threadId && updated.model.draft !== model.draft && message._tag !== 'ComposerTyped'
  const sends =
    updated.model.draft === '' &&
    (updated.model.sending !== model.sending || updated.model.queuing !== model.queuing || updated.model.waitingSteers !== model.waitingSteers)
  const counted = replaced ? { ...updated.model, draftReplaces: updated.model.draftReplaces + 1, taken: sends ? model.draft : null } : updated.model
  // The page's edits are over once the draft moves on, and a sent draft's removed pictures belong to nothing any more.
  const drawnEdits = counted.draftEdits ?? null
  const over = drawnEdits !== null && drawnEdits.at(-1)?.value !== counted.draft
  const forgets = sends && counted.removedImages.length > 0
  // Only drafts written while files are read say where a paste's place went.
  const trail = counted.preparing > 0 ? ImageDraft.trace(counted.trail, counted.draft) : counted.trail.length > 0 ? [] : counted.trail
  const edited =
    over || forgets || trail !== counted.trail
      ? { ...counted, trail, ...(over ? { draftEdits: null } : {}), ...(forgets ? { removedImages: [] } : {}) }
      : counted
  // The press is in this browser before the words leave the kept draft, so no reload in between loses them.
  // What was pressed before the thread existed is kept as soon as it has an id to be kept under.
  const created = message._tag === 'CreatedThread'
  const keeps = !model.replay && edited.threadId !== '' && (created || edited.threadId === model.threadId)
  const queuing = keeps ? QueueOutbox.keep(edited.threadId, created ? [] : model.queuing, edited.queuing) : edited.queuing
  // The words of a thread that now exists are kept under its id: the next New thread starts empty (QA 2026-12-11 row 5).
  if (created) Drafts.save({ threadId: model.draftKey ?? '', draft: '', pending: [], place: null, sent: null })
  const redrafted = edited.draft !== model.draft || edited.pending !== model.pending || edited.queuePlace !== model.queuePlace
  const creates = edited.threadId === '' && (edited.sending !== model.sending || edited.queuing !== model.queuing)
  const repicked = edited.threadId === '' && (edited.localWhere !== model.localWhere || edited.drafted !== model.drafted)
  if (created || (edited.threadId === model.threadId && (redrafted || creates || repicked)))
    Drafts.save({ threadId: edited.threadId || (edited.draftKey ?? ''), ...keptDraft(edited) })
  if (edited.pending !== model.pending) dropRemoved(model, edited)
  const drawn = edited === updated.model && queuing === edited.queuing ? updated : { ...updated, model: { ...edited, queuing } }
  // Only a composer keystroke's draw is skipped back to the composer; every other update draws facts again.
  const next = message._tag !== 'ComposerTyped' && drawn.model.composerTyped ? { ...drawn, model: { ...drawn.model, composerTyped: false } } : drawn
  return next.model.error === model.error || message._tag === 'Failed' || message._tag === 'SendFailed' || message._tag === 'StopFailed'
    ? next
    : { ...next, model: { ...next.model, errorTag: '' } }
}

/**
 * A thread tab's live streams outlive the shell's Subscription restarts (`StreamOptions.linger`, plans/17 WB5):
 * `agent.events` chunks sent while a stream restarted were lost. A replay reads the recorded stream itself: nothing
 * lingers across a restart the archive never recorded.
 */
const lingerFor = (replay: boolean, key: string) => (replay ? {} : { linger: { key, duration: Duration.seconds(5) } })

/**
 * `prefix` is the panel's (`subscriptions`): each panel counts its own opens, so a thread another panel showed a moment
 * ago under the same count must not hand this panel that panel's queue, whose snapshot was already read there.
 *
 * `since` is the newest seq the tab already drew of this thread (`ThreadViewModel.since`): a reopen resumes the watch
 * after it, so the server sends what came after the kept page instead of that page again. A thread the page holds
 * nothing of opens on the newest page (`tail`).
 */
const watchMessages = (threadId: string, opened: number, replay: boolean, since: number, prefix = '', restarts = 0) =>
  Stream.unwrap(
    KernelClient.use(client =>
      // A live open reads the newest page, or only what follows the page this tab kept; a replay asks for exactly what
      // its recording asked for, so an archive recorded before paging stays replayable byte for byte.
      Effect.gen(function* () {
        const line = WaitingLine.of(client)
        const key = `${prefix}${threadId}`
        // What the page draws around the messages waits for them; a kept page or a replay has them already.
        yield* replay || since > 0 ? line.shown(key) : line.opens(key)

        line.threads.add(key)

        return client
          .stream(
            messagesWatch,
            replay
              ? { thread: threadId }
              : since > 0
                ? { thread: threadId, cursor: since, view: 'page' }
                : { thread: threadId, tail: timelinePage, view: 'page' },
            lingerFor(replay, `${prefix}messages:${opened}:${restarts}`),
          )
          .pipe(
            Stream.map(event => {
              line.release(key)
              return event
            }),
            Stream.ensuring(
              Effect.sync(() => {
                line.threads.delete(key)
                line.release(key)
              }),
            ),
          )
      }),
    ),
  ).pipe(
    Stream.map(event => ThreadViewMessage.ReceivedMessages({ event })),
    Stream.catch(error =>
      Stream.make(
        explainError(error).tag === 'ThreadNotFound'
          ? ThreadViewMessage.FoundNoThread({ threadId })
          : // A recording is played once: what failed in it is not asked again.
            replay
            ? ThreadViewMessage.Failed({ message: describeError(error) })
            : ThreadViewMessage.WatchFailed({ threadId, opened, reason: explainError(error).text }),
      ),
    ),
  )

/**
 * Each panel lingers under its own key: panels sharing a thread must each receive its terminal events. `after` is where
 * the panel reads from. For a thread this page just created that is where its first turn began, and the thread's other
 * readers ask for the same events on the same request. Later it is the last event the panel drew before it left the
 * screen: what came since is read first, then the live stream every reader of the thread shares.
 */
const watchAgent = (threadId: string, replay: boolean, prefix = '', after: number | null = null) =>
  Stream.unwrap(
    KernelClient.use(client =>
      Effect.map(threadStarts.opened(threadId), begins => {
        const events = (from: number | null, linger = {}) => agentReads.of().events(client, from === null ? { threadId } : { threadId, after: from }, linger)
        const lingers = lingerFor(replay, `${prefix}agent`)
        if (after === null || replay || begins) return events(replay ? null : after, lingers)

        return ResumedEvents.of({ after, live: events(null, lingers), missed: events(after) })
      }),
    ),
  ).pipe(
    Stream.map(reading =>
      'restarted' in reading
        ? ThreadViewMessage.RestartedAgentEvents({ cursor: reading.cursor })
        : ThreadViewMessage.ReceivedAgentEvent({ event: reading.event, cursor: reading.cursor }),
    ),
    Stream.catch(error => Stream.make(ThreadViewMessage.Failed({ message: describeError(error) }))),
  )

/**
 * The thread's turns among its runs: every run but the one that waits on a CLI session's background work, whose kind
 * the external runtime names `<turn kind>.background`.
 */
export class ThreadTurns {
  static readonly latest = <Run extends { readonly runId: string; readonly kind: string }>(runs: ReadonlyArray<Run>): Run | undefined =>
    runs.find(run => !run.kind.endsWith('.background'))
}

// A reopened thread shows the state its latest turn ended in; a live turn overwrites it when it starts. A run that only
// waits on a CLI session's background work is no turn, and while it waits the thread is not working (owner 2026-12-12: "Working · Thinking" stood there with only subagents at work, as dshfiles never does).
const readLastRun = (threadId: string): Stream.Stream<ThreadViewMessage, never, KernelClient> =>
  Stream.fromEffect(
    KernelClient.use(client => newestTurn(client, threadId)).pipe(
      Effect.map(turn => {
        return ThreadViewMessage.ReceivedLastRun({
          runId: turn?.runId ?? '',
          active: turn !== undefined && !RunStates.isTerminal(turn.state),
          agent: turn?.agent?.id ?? '',
          model: turn?.agent?.model ?? '',
        })
      }),
      Effect.catch(failed),
    ),
  )

const routeNamesWithin = '10 seconds'

const readModelRoute = (thread: string, why: RouteReadFor): Stream.Stream<ThreadViewMessage, never, KernelClient> =>
  thread === ''
    ? Stream.empty
    : Stream.unwrap(
        KernelClient.use(client =>
          Effect.gen(function* () {
            const saved = pageSettings.of().thread({ thread, key: routeSetting })
            // The server decides what the next turn runs on (its own pick, its agent's, the one it last ran on, else "Use for
            // new threads"). A paired server's thread, or a server without the models plugin, answers the setting alone.
            const found = yield* ThreadRow.hostOf(thread) === ''
              ? client.invokeById(routeOperation, { target: { _tag: 'Thread', thread } }, { readOnly: true }).pipe(Effect.catch(() => saved))
              : saved
            const decoded = Schema.decodeUnknownOption(ThreadModelRoute)(found)
            if (Option.isNone(decoded)) return Stream.empty
            const route = decoded.value
            // A paired server's thread runs there: its agents and accounts are that machine's, read through its link.
            const host = ThreadRow.hostOf(thread)
            const readAgents: Effect.Effect<ReadonlyArray<AgentRow>, unknown, KernelClient> = host === ''
              ? agentReads.of().agents(client, { model: route.model })
              : fleetLink.of().catalog.agents(host, { model: route.model })
            const readAccounts: Effect.Effect<ReadonlyArray<AccountRow>, unknown, KernelClient> = host === ''
              ? agentReads.of().accounts(client)
              : fleetLink.of().catalog.accounts(host)
            // Bounded: a server slow to list its agents or accounts still gets the chip its route, named by the account id.
            const [agents, accounts] = yield* Effect.all(
              [
                readAgents.pipe(
                  Effect.timeout(routeNamesWithin),
                  Effect.orElseSucceed(() => []),
                ),
                route.account === null
                  ? Effect.succeed([])
                  : readAccounts.pipe(
                      Effect.timeout(routeNamesWithin),
                      Effect.orElseSucceed(() => []),
                    ),
              ],
              { concurrency: 'unbounded' },
            )

            // The CLI that runs the model; none for a model the native loop runs.
            const runtime = agents.find(agent => agent.external === true)?.id ?? ''
            const accountName = accounts.find(view => view.account.id === route.account)?.account.displayName ?? route.account ?? ''
            return Stream.make(ThreadViewMessage.ReceivedModelRoute({ thread, route, accountName, runtime, why }))
          }),
        ).pipe(Effect.orElseSucceed(() => Stream.empty)),
      )

/**
 * The thread's route, then again each time a route is written anywhere (`page.models.effort`, the CLI, another tab). One
 * written elsewhere (another thread, "Use for new threads") may move a thread that keeps none, and is no route of its own.
 * `moved`: the thread recorded that it runs on another model since the page opened it.
 */
const followModelRoute = (thread: string, moved: boolean): Stream.Stream<ThreadViewMessage, never, KernelClient> =>
  thread === ''
    ? Stream.empty
    : Stream.concat(
        readModelRoute(thread, moved ? 'moved' : 'opened'),
        changeSignals({ settings: key => key === routeSetting }).pipe(
          Stream.switchMap(() =>
            Stream.unwrap(
              pageSettings
                .of()
                .threadSets({ thread, key: routeSetting })
                .pipe(
                  Effect.orElseSucceed(() => false),
                  Effect.map(own => readModelRoute(thread, own ? 'written' : 'moved')),
                ),
            ),
          ),
        ),
      )

/**
 * The person's rights on the thread, read by id: the members plugin owns `threads.access`, and the shell takes no
 * contract from it. Any failure (no members plugin, a refusal) leaves them unknown, which refuses nothing on the page.
 * The header's audience badge and the composer's line read the same answer as they appear, so they share one.
 */
const readAccess = (threadId: string): Stream.Stream<ThreadViewMessage, never, KernelClient> =>
  Stream.fromEffect(
    KernelClient.use(client => client.invokeById('threads.access', { thread: threadId }, { readOnly: true, maxAge: 10_000 })).pipe(
      Effect.map(answer => ThreadViewMessage.ReceivedAccess({ thread: threadId, rights: ThreadAccess.rightsOf(answer) })),
      Effect.catch(() => Effect.succeed(ThreadViewMessage.ReceivedAccess({ thread: threadId, rights: null }))),
    ),
  )

/** Who the thread's turns run when the page names no agent; a server without the operation leaves the seat's wording. */
const readThreadAgent = (threadId: string): Stream.Stream<ThreadViewMessage, never, KernelClient> =>
  Stream.fromEffect(
    KernelClient.use(client => agentReads.of().ofThread(client, { thread: threadId })).pipe(
      Effect.map(agent => ThreadViewMessage.ReceivedThreadAgent({ thread: threadId, id: agent.id, name: agent.name ?? '' })),
      Effect.catch(() => Effect.succeed(ThreadViewMessage.ReceivedThreadAgent({ thread: threadId, id: '', name: '' }))),
    ),
  )

/**
 * An external CLI runtime publishes no `TurnFinished` on `agent.events`, so the run's own lifecycle is what ends the turn:
 * without it the composer kept Stop and Steer after the answer landed.
 */
const watchRun = (runId: string, replay: boolean, prefix: string) =>
  Stream.unwrap(KernelClient.use(client => Effect.succeed(client.stream(runsWatch, { runId }, lingerFor(replay, `${prefix}run`))))).pipe(
    Stream.filter(entry => entry.event._tag === 'Lifecycle' && RunStates.isTerminal(entry.event.state)),
    Stream.map(() => ThreadViewMessage.RunSettled({ runId })),
    Stream.catch(error => Stream.make(ThreadViewMessage.Failed({ message: describeError(error) }))),
  )

/** `prefix` keeps two panels' keys apart in one shell instance (a key may appear once per instance). */
/** The reader's-place operations load with the first opened thread, not with the page. */
const seenContracts = loadChunk(() => import('@notrecode/threads/seen'))

/** Where the reader had read the thread; a server without the operation draws no "Since you left". */
const readSeen = (threadId: string): Stream.Stream<ThreadViewMessage, never, KernelClient> =>
  Stream.fromEffect(
    seenContracts.pipe(
      Effect.flatMap(contracts => KernelClient.use(client => client.invoke(contracts.threadsSeen, { thread: threadId }))),
      Effect.map(seen => ThreadViewMessage.ReceivedSeen({ thread: threadId, seq: seen.seq, at: seen.at })),
      Effect.catch(() => Effect.succeed(ThreadViewMessage.ReceivedSeen({ thread: threadId, seq: 0, at: null }))),
    ),
  )

/**
 * What the tab tells the model of its own view: away unless it is in view (`onScreen`, and the page visible), and a tab
 * that was not away says nothing as it starts — only a tab that left hears of its return. A covered tab counts as away,
 * so the thread behind another tab of its group reports nothing read.
 */
const viewMessage = (given: { readonly inView: boolean; readonly away: boolean; readonly at: number }): ThreadViewMessage | null =>
  given.inView ? (given.away ? ThreadViewMessage.Returned({ at: given.at }) : null) : ThreadViewMessage.Left({ at: given.at })

/**
 * The page leaving view and coming back, with when. A page that opens hidden (a background tab) starts away, and so does
 * a tab another one of its group covers (`onScreen` false); both report nothing until they are in view again.
 */
const returns = (onScreen: boolean, away: boolean): Stream.Stream<ThreadViewMessage> =>
  Stream.callback<ThreadViewMessage>(queue =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const inView = () => onScreen && document.visibilityState === 'visible'
        const onChange = () => {
          const said = viewMessage({ inView: inView(), away, at: WallClock.currentTimeMillis() })
          if (said !== null) Queue.offerUnsafe(queue, said)
        }
        onChange()
        document.addEventListener('visibilitychange', onChange)
        return onChange
      }),
      onChange => Effect.sync(() => document.removeEventListener('visibilitychange', onChange)),
    ).pipe(Effect.andThen(Effect.never)),
  )

/** The conversation's text size when `web.fontSize` is unset or out of its range (the setting's Schema default). */
const defaultFontSize = 14

/** `web.forceStopAfter` when unset or out of its range (the setting's Schema default, 10 seconds). */
const defaultForceStopAfterMillis = 10_000

/** The setting values as the view reads them: anything unset or unreadable keeps its default. */
type SettingValue = Schema.Json | undefined
const preferencesOf = (values: {
  readonly toolCalls: SettingValue
  readonly busyEnter: SettingValue
  readonly composerPlaceholder?: SettingValue
  readonly replyPlaceholder?: SettingValue
  readonly tintOwnMessages?: SettingValue
  readonly afterSend?: SettingValue
  readonly fontSize: SettingValue
  readonly forceStopAfter?: SettingValue
  readonly threadMarks?: SettingValue
  readonly recentThreads?: SettingValue
  readonly threadMarksPlace?: SettingValue
}) =>
  ThreadViewMessage.ReceivedPreferences({
    foldsOpen: values.toolCalls === 'open',
    busyEnter: values.busyEnter === 'steer' ? 'steer' : 'queue',
    composerPlaceholder: typeof values.composerPlaceholder === 'string' ? values.composerPlaceholder.trim() : '',
    replyPlaceholder: typeof values.replyPlaceholder === 'string' ? values.replyPlaceholder.trim() : '',
    tintOwnMessages: values.tintOwnMessages !== false,
    afterSend: values.afterSend === 'stay' ? 'stay' : 'go',
    fontSize:
      typeof values.fontSize === 'number' && Number.isInteger(values.fontSize) && values.fontSize >= 13 && values.fontSize <= 18
        ? values.fontSize
        : defaultFontSize,
    forceStopAfterMillis:
      typeof values.forceStopAfter === 'number' && Number.isInteger(values.forceStopAfter) && values.forceStopAfter >= 1 && values.forceStopAfter <= 600
        ? values.forceStopAfter * 1_000
        : defaultForceStopAfterMillis,
    recentThreads:
      typeof values.recentThreads === 'number' && Number.isInteger(values.recentThreads) && values.recentThreads >= 0
        ? values.recentThreads
        : defaultRecentThreads,
    threadMarks: values.threadMarks === 'rail' || values.threadMarks === 'list' || values.threadMarks === 'both' ? values.threadMarks : null,
    threadMarksPlace: ThreadMarksPlaces.find(place => place === values.threadMarksPlace) ?? 'in-the-row',
  })

/**
 * The web settings the view follows, now and after each change: `web.toolCalls` (folded or open), `web.busyEnter` (what
 * Enter does while a turn runs), `web.afterSend` (stay, or go to the message sent), `web.fontSize` (the conversation's text size), `web.forceStopAfter` (when Stop becomes
 * Force stop) and `web.threadMarks` (the marks beside the thread, the Your messages button, or both). A page without the config
 * plugin keeps the defaults.
 */
// `Stream.suspend`: the shell names `pageSettings` at boot, after this module loads; reading the view here woke up on
// the empty default and a phone never heard `web.threadMarks: 'list'` (its rail and 44 px gutter stayed drawn).
const preferences: Stream.Stream<ThreadViewMessage, never, KernelClient> = Stream.suspend(() =>
  pageSettings
    .of()
    .follow([
      'web.toolCalls',
      'web.busyEnter',
      'web.afterSend',
      'web.tintOwnMessages',
      'web.fontSize',
      'web.forceStopAfter',
      'web.threadMarks',
      'web.recentThreads',
      'web.threadMarksPlace',
      'web.composerPlaceholder',
      'web.replyPlaceholder',
    ])
    .pipe(
      Stream.map(
        ([
          toolCalls,
          busyEnter,
          afterSend,
          tintOwnMessages,
          fontSize,
          forceStopAfter,
          threadMarks,
          recentThreads,
          threadMarksPlace,
          composerPlaceholder,
          replyPlaceholder,
        ]) =>
          preferencesOf({
            toolCalls,
            busyEnter,
            afterSend,
            tintOwnMessages,
            fontSize,
            forceStopAfter,
            threadMarks,
            recentThreads,
            threadMarksPlace,
            composerPlaceholder,
            replyPlaceholder,
          }),
      ),
    ),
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
      Stream.concat(Stream.make(undefined), pageUrl.of().changes).pipe(
        Stream.map(() => pageUrl.of().read()),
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
              pageCode(() => import('@notrecode/threads/web/presenter')).pipe(Effect.map(module => module.presenterMoves({ participant, threadId }))),
            ).pipe(Stream.map(at => replay(ThreadReplayEvent.Presented({ participant, name, at })))),
          ),
        ]),
  ]
}

/**
 * The people whose faces the timeline draws: the authors it named who are not agents (an agent wears its own tile, and
 * its look changes with its definition, not its profile picture). Sorted, so the same people follow one subscription.
 */
const facePeople = (model: ThreadViewModel) =>
  Object.entries(model.names)
    .filter(([, profile]) => profile.kind !== 'agent')
    .map(([id]) => id)
    .toSorted()
    .slice(0, profileLimit)

type Looked = { readonly id: string; readonly state: 'queued' | 'posted' | 'missing' | 'unknown' }

/** Asks whether each entry nobody confirmed reached the server; nothing is known while the code that asks does not load. */
const looked = (threadId: string, entries: ReadonlyArray<QueueEntry>): Stream.Stream<Looked, never, KernelClient> =>
  Stream.unwrap(
    Effect.match(unconfirmedChunk, {
      onSuccess: ({ Unconfirmed }): Stream.Stream<Looked, never, KernelClient> => Unconfirmed.look(threadId, entries),
      onFailure: () =>
        Stream.concat(
          Stream.fromIterable(entries.map(({ id }): Looked => ({ id, state: 'unknown' }))),
          Stream.unwrap(
            Effect.delay(
              Effect.sync(() => looked(threadId, entries)),
              '5 seconds',
            ),
          ),
        ),
    }),
  )

const lookFor = (threadId: string, entries: ReadonlyArray<QueueEntry>) =>
  Stream.map(looked(threadId, entries), ({ id, state }) => ThreadViewMessage.QueueLooked({ threadId, id, state }))

/** `panel` prefixes each key (the shell passes the panel id) and names the composer whose Answering chip the seat follows; `onScreen` is false for a tab another one covers, and such a tab counts as away (`Left`) until it is shown. */
const subscriptions = <M>(
  model: ThreadViewModel,
  wrap: (message: ThreadViewMessage) => M,
  panel = '',
  onScreen = true,
): ReadonlyArray<Subscription.Subscription<M, KernelClient>> => {
  const prefix = panel === '' ? '' : `${panel}/`
  const { agentFrom } = model
  const first = firstOf(model)
  const unread = [...ownQueuing(model), ...(first === undefined ? [] : [first])].filter(entry => entry.state === 'checking' || entry.state === 'unconfirmed')
  return [
    ...(model.starting !== null && model.starting.error === ''
      ? [
          Subscription.make(`${prefix}hostProgress`, model.starting.host, host =>
            fleetLink
              .of()
              .links.startProgress(host)
              .pipe(Stream.map(words => wrap(ThreadViewMessage.HostProgress({ host, words })))),
          ),
        ]
      : []),
    ...(model.replay
      ? []
      : [
          Subscription.make(`${prefix}deviceDraft`, [model.threadId || (model.draftKey ?? ''), model.opened], ([key]) =>
            Drafts.follow(key).pipe(Stream.map(result => wrap(ThreadViewMessage.DeviceDraft({ key, ...result })))),
          ),
        ]),
    ...(first?.state === 'sending' && uploadOf(model, first) === null
      ? [
          Subscription.make(`${prefix}late`, first.id, key =>
            Stream.fromEffect(Effect.as(Effect.sleep(unconfirmedAfter), wrap(ThreadViewMessage.SendLate({ key })))),
          ),
        ]
      : []),
    ...(model.queuing.some(carriesFiles)
      ? [
          Subscription.make(`${prefix}uploadLink`, model.threadId, () =>
            Stream.unwrap(KernelClient.use(client => Effect.succeed(client.status))).pipe(
              Stream.map(status => wrap(ThreadViewMessage.UploadLink({ offline: status !== 'connected' }))),
            ),
          ),
        ]
      : []),
    Subscription.make(`${prefix}preferences`, preferences.pipe(Stream.map(wrap))),
    // The composer decides whether a send answers the waiting question; the seat follows (`ComposerBar.send`).
    Subscription.make(
      `${prefix}answering`,
      composerAnswers
        .of(panel)
        .changes.pipe(Stream.map(answer => wrap(ThreadViewMessage.GotAnswering({ as: answer.as, to: { panel, question: answer.question } })))),
    ),
    ...(model.threadId === ''
      ? [
          // The seat publishes where this browser's new threads start on as it mounts; a new thread with nothing picked of
          // its own starts there (a pick made in another thread comes pre-picked here).
          Subscription.make(
            `${prefix}newThreadRoute`,
            composerSeat.newThread.changes.pipe(Stream.map(route => wrap(ThreadViewMessage.RememberedRoute({ route })))),
          ),
        ]
      : [
          Subscription.make(
            `${prefix}messages`,
            [model.threadId, model.opened, model.replay, model.since, model.watch.restarts],
            ([threadId, opened, replay, since, restarts]) => watchMessages(threadId, opened, replay, since, prefix, restarts).pipe(Stream.map(wrap)),
          ),
          // Only a tab on screen draws a turn's deltas. Off screen, `facts` says a turn began and `run` that it ended.
          // The offset stays out of the key: it moves with every event, and only a stream that opens again reads it.
          ...(agentFrom === 'run' || !onScreen
            ? []
            : [
                Subscription.make(`${prefix}agent`, [model.threadId, model.replay], ([threadId, replay]) =>
                  watchAgent(threadId, replay, prefix, agentFrom).pipe(Stream.map(wrap)),
                ),
              ]),
          Subscription.make(`${prefix}lastRun`, [model.threadId, model.opened], ([threadId]) => readLastRun(threadId).pipe(Stream.map(wrap))),
          Subscription.make(`${prefix}modelRoute`, [model.threadId, model.modelMoves], ([threadId, moves]) =>
            followModelRoute(threadId, moves > 0).pipe(Stream.map(wrap)),
          ),
          ...(model.replay
            ? []
            : [
                Subscription.make(`${prefix}seen`, model.threadId, threadId => readSeen(threadId).pipe(Stream.map(wrap))),
                Subscription.make(`${prefix}access`, model.threadId, threadId => readAccess(threadId).pipe(Stream.map(wrap))),
                Subscription.make(`${prefix}fleet`, model.threadId, threadId =>
                  fleetLink
                    .of()
                    .links.watch(threadId)
                    .pipe(Stream.map(link => wrap(ThreadViewMessage.ReceivedFleetLink({ thread: threadId, link })))),
                ),
                Subscription.make(`${prefix}threadAgent`, model.threadId, threadId => readThreadAgent(threadId).pipe(Stream.map(wrap))),
                Subscription.make(`${prefix}facts`, model.threadId, threadId => OpenThreadFacts.follow(threadId).pipe(Stream.map(wrap))),
                ...model.queuing
                  .filter(entry => entry.state === 'sending' && entry.uploading !== null)
                  .map(entry =>
                    Subscription.make(`${prefix}upload/${entry.id}`, [model.threadId, entry.uploading?.done ?? -1, entry.uploading?.total ?? -1], () =>
                      QueueOutbox.renew(model.threadId, entry),
                    ),
                  ),
                Subscription.make(`${prefix}outbox`, model.threadId, threadId =>
                  QueueOutbox.changes(threadId).pipe(Stream.map(() => wrap(ThreadViewMessage.QueueOutboxChanged({ threadId })))),
                ),
                ...(unread.length === 0
                  ? []
                  : [
                      Subscription.make(`${prefix}arrived`, [model.threadId, unread.map(entry => entry.id).join(' ')], ([threadId]) =>
                        lookFor(threadId, unread).pipe(Stream.map(wrap)),
                      ),
                    ]),
                // A tab another one covers starts away, and one that was away hears of its return: `away` is a dep so
                // that the cover and the page's own visibility reach the model as the same `Left`/`Returned`.
                Subscription.make(`${prefix}visible`, [model.threadId, onScreen, model.away !== null], ([, onScreen, away]) =>
                  returns(onScreen, away).pipe(Stream.map(wrap)),
                ),
                // The authors' faces were read once; a picture changed since (theirs, saved here, or seen on coming back)
                // reads them again, so the timeline redraws it with no reload (M44).
                ...(facePeople(model).length === 0
                  ? []
                  : [
                      Subscription.make(`${prefix}faces`, facePeople(model).join(','), ids =>
                        ProfilePictures.changes(ids.split(',')).pipe(Stream.map(() => wrap(ThreadViewMessage.ProfilesChanged()))),
                      ),
                    ]),
              ]),
        ]),
    ...replaySubscriptions(model, wrap, prefix),
    ...(model.busy && model.runId !== ''
      ? [Subscription.make(`${prefix}run`, [model.runId, model.replay], ([runId, replay]) => watchRun(runId, replay, prefix).pipe(Stream.map(wrap)))]
      : []),
    Subscription.make(`${prefix}paste`, model.threadId, threadId =>
      Attachments.pasted(threadId).pipe(
        Stream.map(pasted =>
          pasted._tag === 'Files'
            ? wrap(ThreadViewMessage.GotFiles({ files: pasted.files, byPerson: true }))
            : wrap(ThreadViewMessage.PastedCopy({ message: pasted.message })),
        ),
      ),
    ),
  ]
}

/** One connection stream this view reads, named by the operation whose recorded call opens it. */
interface RecordedStream {
  readonly operation: string
  readonly stream: Stream.Stream<ThreadViewMessage, never, KernelClient>
}

const emptyModel: ThreadViewModel = {
  threadId: '',
  title: '',
  messages: [],
  kept: noneKept,
  draft: '',
  composerTyped: false,
  draftReplaces: 0,
  taken: null,
  waitingSteers: [],
  recoveredSteers: [],
  steerOrder: 0,
  sending: null,
  queuePlace: null,
  sendingAll: null,
  queuing: [],
  offline: false,
  queueIds: null,
  queueSendable: 0,
  ownSend: null,
  returned: [],
  notice: '',
  recall: null,
  live: idleStep,
  unposted: [],
  toolStatus: {},
  approvalCallId: '',
  expanded: [],
  runId: '',
  busy: false,
  turnKnown: false,
  error: '',
  errorTag: '',
  missing: false,
  imageFailure: '',
  me: '',
  agent: { id: '', model: '' },
  agentPicked: false,
  routePicked: false,
  route: null,
  accountName: '',
  effort: '',
  defaultAgent: { id: '', model: '' },
  role: null,
  profiles: [],
  steers: {},
  agentNames: {},
  threadAgent: '',
  shared: { draftId: '', seq: 0 },
  sentBy: null,
  others: null,
  guard: null,
  queued: 0,
  foldsOpen: false,
  workFolds: null,
  busyEnter: 'queue',
  composerPlaceholder: '',
  replyPlaceholder: '',
  tintOwnMessages: true,
  afterSend: 'go',
  threadMarks: null,
  recentThreads: defaultRecentThreads,
  threadMarksPlace: 'in-the-row',
  modifierHeld: false,
  forceStopAfterMillis: defaultForceStopAfterMillis,
  stopping: null,
  fontSize: defaultFontSize,
  seen: { thread: '', seq: 0, at: null, line: 'pending' },
  reported: 0,
  away: null,
  snapshotted: false,
  gallery: '',
  queuedImages: [],
  imageMenu: null,
  names: {},
  askedNames: [],
  pictures: {},
  pending: [],
  removedImages: [],
  preparing: 0,
  arriving: [],
  dropped: [],
  early: [],
  trail: [],
  reads: 0,
  held: '',
  sendable: [],
  drafted: {},
  localWhere: null,
  setup: null,
  creatingWorkspace: false,
  agentFrom: null,
  modelMoves: 0,
  near: [],
  ahead: [],
  aheadDone: [],
  thumbs: {},
  full: {},
  unreadable: {},
  files: {},
  failedWhole: [],
  named: [],
  recent: [],
  opened: 0,
  shown: timelinePage,
  due: { earlier: false, later: false, trim: null },
  reserve: { room: 0, capacity: 0, page: 0 },
  late: null,
  asking: { earlier: null, later: null },
  seek: null,
  waitingOut: false,
  inLine: '',
  place: null,
  mirrored: null,
  backgroundJobs: 0,
  waitReason: '',
  answerWait: false,
  answering: '',
  earlier: null,
  after: 0,
  shares: 0,
  sharesUntil: 0,
  turns: [],
  turnsFor: '',
  turnsReading: '',
  turnsMissed: false,
  turnsPartial: 0,
  turnsWords: false,
  wordsWanted: false,
  later: null,
  landing: false,
  stoppedAt: null,
  jumpedTo: '',
  latest: 0,
  latestDrawn: 0,
  trimmed: false,
  stale: false,
  following: true,
  since: 0,
  watch: { tries: 0, restarts: 0, reason: '' },
  find: {
    open: false,
    query: '',
    kinds: [...findDefaultKinds],
    opens: 0,
    index: -1,
    matches: [],
    truncated: false,
    loading: false,
    messageSlice: null,
    toolSlice: null,
    toolsHidden: false,
    asking: { messages: false, tools: false },
    error: '',
    retry: null,
    returnPlace: null,
    restoreAfter: null,
    moved: false,
    jumps: 0,
    toolStep: false,
  },
  replay: false,
  project: '',
  listFolder: '',
  start: { mode: 'folder', base: '', host: '', vcs: null },
  elsewhere: null,
  folderSet: 0,
  addProject: '',
  adding: null,
  machineDraft: emptyMachineDraft,
  cloneDraft: emptyCloneDraft,
  cloneHost: '',
  cloneParent: '',
  connecting: null,
  starting: null,
  checkingFolder: false,
  folderMissing: '',
  reopenHost: false,
  hostMenuOpened: 0,
  rights: null,
  fleetLink: null,
  scrub: null,
}

/**
 * Where this browser's new threads start on (`new-thread-route.ts`): the model picked last in any thread, as its seat
 * named it; nothing when none is kept, so the page falls back to the installation's route.
 */
const rememberedRoute = (): Partial<ThreadViewModel> => {
  const route = readNewThreadRoute()
  if (route === null) return {}
  const effort = Option.getOrNull(decodeEffort(route.effort)) ?? ''
  return {
    agent: { id: route.agent, model: route.model },
    agentPicked: true,
    route: pickedRoute(route),
    accountName: route.accountName,
    effort,
  }
}

/**
 * Who this page speaks for, as the shell already knows it: the connection's welcome names the participant before any
 * server read can answer (`page-mount.ts`), so the first timeline draw has it. Without it, my own message is drawn as
 * someone else's until `LoadContext`'s agents read lands, and its author line and "Since" line come and go.
 */
const meNow = () => Option.getOrElse(viewer.participant, () => '')

/** A fresh view with the New thread page's kept draft, and its open-time read of who this page is and the default agent. */
const init = (): ThreadViewStep => {
  // The folder and machine this device chose last, never the server's own folder.
  const remembered = readStart()
  const started = { ...emptyModel, me: meNow(), project: remembered.project, start: { ...emptyModel.start, host: remembered.host } }
  const localProject = remembered.host === '' ? remembered.project : undefined
  return { model: { ...started, ...draftFrom(Drafts.read(''), localProject) }, commands: [LoadContext.make()] }
}

/**
 * Only a direct switch between live threads keeps the face watch. Guests' access can change independently
 * of profiles. Agents change in the agent directory, which the watch does not follow. A pending or failed
 * picture needs a fresh lookup in the new view.
 */
const carriedPeople = (current: ThreadViewModel, threadId: string) => {
  if (current.replay || current.threadId === '' || threadId === '' || current.me === '' || current.me !== meNow() || viewer.guest()) return undefined
  const watched = new Set(facePeople(current))
  const names = Record.filter(
    current.names,
    (profile, id) => watched.has(id) && (profile.avatar == null || (current.pictures[profile.avatar.hash] ?? '') !== ''),
  )
  return profilesWithPictures(current, names)
}

/** The slice the shell writes when the person picks a thread (or starts one: an empty id): a fresh view, same identity. */
export const openThread = (
  current: ThreadViewModel,
  threadId: string,
  title: string,
  choice:
    | {
        readonly id: string
        readonly model: string
        readonly effort?: string
        readonly route?: ThreadModelRoute | null
        readonly accountName?: string
        readonly role?: string
      }
    | undefined,
  project = '',
  draftKey = '',
  listFolder = '',
): ThreadViewModel => {
  // The New thread page asked for again while its thread is being made: that message keeps its place on screen.
  if (threadId === '' && makesThread(current)) return { ...current, opened: current.opened + 1 }
  const recent = remember({
    recent: current.recent,
    limit: current.recentThreads,
    left: { threadId: current.threadId, messages: current.messages, earlier: current.earlier, later: current.later, thumbs: current.thumbs },
  })
  const shown = recent.find(entry => entry.threadId === threadId)
  const first = firstOf(current)
  // A new thread with no choice of its own starts where this browser last picked (`rememberedRoute`).
  const picked = choice === undefined && threadId === '' ? rememberedRoute() : {}
  // A new-thread tab that names no folder starts where this device chose last.
  const remembered = threadId === '' && project === '' ? readStart() : { project, host: '' }
  const me = current.me === '' ? meNow() : current.me
  return {
    ...emptyModel,
    // The page's identity with the view, as `init` gives it: another thread's messages are told apart from mine from the
    // first draw, without waiting on this thread's reads.
    me,
    ...(current.replay ? {} : recoveredPresses(me, threadId)),
    start: { ...emptyModel.start, host: remembered.host },
    ...(threadId === '' && draftKey !== '' ? { draftKey } : {}),
    ...draftFrom(Drafts.read(threadId || draftKey), threadId === '' && remembered.host === '' ? remembered.project : undefined),
    // A press still on its way when the same thread opens again keeps its row; another thread's are the browser's copies.
    // The one that starts a turn waits in the queue card from here on, where it is asked about.
    queuing:
      current.threadId === threadId
        ? current.queuing.map(entry => (entry === first ? { ...entry, state: entry.kept ? ('checking' as const) : ('unconfirmed' as const) } : entry))
        : QueueOutbox.read(threadId),
    queueIds: current.threadId === threadId ? current.queueIds : null,
    queueGrouped: current.threadId === threadId && current.queueGrouped === true,
    queueSendable: current.threadId === threadId ? current.queueSendable : 0,
    // By thread: a reopened thread whose row items stay mounted says nothing again.
    sendable: current.sendable,
    // The page this tab drew of the thread last time, with the seqs it spans: it is drawn at once, a reopen resumes the
    // watch after its newest message and the page before its oldest is still one read away. A page that starts at the
    // thread's first message leaves nothing to page back to (`earlier: null`, as the server's own snapshot says).
    messages: shown?.messages ?? [],
    earlier: shown?.earlier ?? null,
    // A page left far above the newest message comes back as it was: the watch then reads the newest page only, which
    // says how far the thread goes.
    since: shown === undefined || shown.later !== null ? 0 : (shown.messages.at(-1)?.seq ?? 0),
    later: shown?.later ?? null,
    trimmed: (shown?.later ?? null) !== null,
    stale: false,
    thumbs: shown?.thumbs ?? {},
    recent,
    opened: current.opened + 1,
    // The same thread shown again while idle keeps what was read; a turn that ran is asked about again.
    turnKnown: current.threadId === threadId && current.turnKnown && !current.busy,
    // The settings are the page's: their stream says them once and stays quiet when only the thread changes.
    foldsOpen: current.foldsOpen,
    workFolds: current.threadId === threadId ? current.workFolds : null,
    busyEnter: current.busyEnter,
    composerPlaceholder: current.composerPlaceholder,
    replyPlaceholder: current.replyPlaceholder,
    fontSize: current.fontSize,
    forceStopAfterMillis: current.forceStopAfterMillis,
    threadMarks: current.threadMarks,
    tintOwnMessages: current.tintOwnMessages,
    recentThreads: current.recentThreads,
    afterSend: current.afterSend,
    agentNames: current.agentNames,
    ...carriedPeople(current, threadId),
    defaultAgent: current.defaultAgent,
    profiles: current.profiles,
    role: choice?.role ?? null,
    agent: picked.agent ?? (choice === undefined ? current.defaultAgent : { id: choice.id, model: choice.model }),
    agentPicked: choice !== undefined || picked.agentPicked === true,
    route: choice?.route ?? picked.route ?? null,
    accountName: choice?.accountName ?? picked.accountName ?? '',
    effort: choice?.effort ?? picked.effort ?? '',
    threadId,
    title,
    project: remembered.project,
    listFolder: threadId === '' ? listFolder : '',
  }
}

/**
 * The place the timeline draws its "Since you left" line at: a place that follows what the page shows draws none, also
 * while the page is away and the place stands still.
 */
const seenThrough = (model: ThreadViewModel): number => {
  if (model.seen.thread !== model.threadId || model.seen.line === 'follow') return 0
  // The place was let go with the pages around it: a line above the first row left would mark the wrong message.
  if (model.trimmed && (model.messages[0]?.seq ?? 0) > model.seen.seq + 1) return 0
  return model.seen.seq
}

/**
 * The reader's place while its "Since you left" line waits outside the loaded window, or 0: the catch-up row's jump asks
 * for the page around it, since the timeline has no line to scroll to.
 */
const placeAway = (model: ThreadViewModel): number => {
  const { thread, line, seq } = model.seen
  const [oldest, newest] = [model.messages[0]?.seq, model.messages.at(-1)?.seq]
  if (model.replay || thread !== model.threadId || line !== 'hold' || oldest === undefined || newest === undefined) return 0
  return oldest > seq + 1 || (model.later !== null && newest <= seq) ? seq : 0
}

/** The rows `itemsOf` drew for a thread's last inputs: a keystroke in the composer redraws the view, not the rows. */
const keptRows = new WeakMap<ReadonlyArray<ThreadMessage>, Kept<ReadonlyArray<Item>>>()

const rowsOf = (model: ThreadViewModel): ReadonlyArray<Item> => {
  // The registry's version: a plugin's card registered after the rows were drawn pins its tool out of the fold.
  const first = firstOf(model)
  const inputs = [
    model.messages,
    model.after,
    model.shares,
    model.sharesUntil,
    model.ownSend,
    // What the row of the first message says and offers (`press`); its id is `ownSend.key`.
    first?.state,
    first?.uploading,
    model.offline,
    model.runId,
    model.scrub,
    // A window that stops before the newest message draws no live or unposted step: a streamed chunk leaves its rows alone.
    model.later === null ? model.live : model.live.runId,
    model.later === null ? model.unposted : null,
    model.toolStatus,
    model.me,
    model.agent.id,
    model.busy,
    model.waitingOut,
    model.inLine,
    model.place,
    model.steers,
    model.names,
    model.pictures,
    model.expanded,
    seenThrough(model),
    // Kept per thread now, so each of these redraws the rows itself instead of waiting for another thread's draw.
    model.threadAgent,
    model.foldsOpen,
    model.workFolds,
    MirroredWorks.workingSince(model),
    pageRegistry.of(),
    pageRegistry.of().version(),
  ]
  return keptFor(keptRows, model.messages, inputs, () => itemsOf(model))
}

/**
 * The window of the rows last drawn, by the rows' identity: `windowItems` slices a new array, and a channel that saw new
 * `items` on every draw would redraw the whole timeline for each composer keystroke (`verification/bench/web-frame`).
 */
const windows = new WeakMap<ReadonlyArray<Item>, { readonly shown: number; readonly visible: ReturnType<typeof windowItems> }>()

const windowOf = (rows: ReadonlyArray<Item>, shown: number) => {
  const known = windows.get(rows)
  if (known !== undefined && known.shown === shown) return known.visible
  const visible = windowItems({ items: rows, shown })
  windows.set(rows, { shown, visible })
  return visible
}

/** A missing body belongs to its row even when the row joins a call and a separate result. */
const failedRows = (model: ThreadViewModel) => {
  const rows: { [key: string]: string } = {}
  if (model.failedWhole.length === 0) return rows
  for (const message of model.messages) {
    if (!model.failedWhole.includes(message.id)) continue
    message.parts.forEach((part, index) => {
      if (droppedFrom(part) === 0) return
      if (part._tag === 'ToolCall' || part._tag === 'ToolResult') rows[part.callId] = message.id
      else if (part._tag === 'Text') rows[MessageLines.key(message.id)] = message.id
      else {
        rows[`thought:${message.id}:${index}`] = message.id
        rows[`trigger:${message.id}:${index}`] = message.id
      }
    })
  }
  return rows
}

/** What the timeline draws for one Model: its rows, windowed. */
const timelineFactsOf = (model: ThreadViewModel): TimelineFacts => {
  const visible = windowOf(rowsOf(model), model.shown)
  const earlier = earlierOf(model)
  // A thread's seqs are contiguous from 1 (`store.ts` allocates `MAX(seq) + 1`), so the oldest loaded seq counts the
  // messages before it. The rows the window still hides are above the drawn ones too, and are drawn from the model.
  const hidden = visible.earlier
  return {
    scope: scopedId('').replace(/^--/u, ''),
    threadId: model.threadId,
    items: visible.items,
    tintOwnMessages: model.tintOwnMessages,
    earlier: hidden > 0 || earlier !== null,
    later: model.later,
    below: model.later === null ? 0 : Math.max(1, model.latest - model.later),
    landing: model.landing,
    jumpedTo: model.jumpedTo,
    opened: model.opened,
    late:
      model.late !== null && model[model.late.edge] === model.late.cursor
        ? { edge: model.late.edge, reason: model.late.reason, waitsFor: model.late.waitsFor }
        : null,
    newestAsked: model.later !== null && model.asking.later?.ask === 'newest',
    above: (earlier === null ? 0 : earlier - 1 - model.after) + hidden,
    expanded: model.expanded,
    thumbs: model.thumbs,
    unreadable: model.unreadable,
    files: model.files,
    ...(model.failedWhole.length === 0 ? {} : { failedWhole: failedRows(model) }),
  }
}

/**
 * The thread view as a playback reads it (`replay/player.ts`): the slice a recording opens on, and the streams that
 * slice subscribes to, built by the same functions the Subscriptions use. The player pulls those streams by hand, so
 * delivery order is the recording's rather than a fiber scheduler's.
 */
export const Recording = {
  /** The opening slice of a recording: a fresh view, marked so its streams are read directly, never lingering. */
  open: (
    current: ThreadViewModel,
    threadId: string,
    title: string,
    choice:
      | {
          readonly id: string
          readonly model: string
          readonly effort?: string
          readonly route?: ThreadModelRoute | null
          readonly accountName?: string
          readonly role?: string
        }
      | undefined,
  ): ThreadViewModel => ({
    ...openThread({ ...current, replay: true }, threadId, title, choice),
    // Nothing crosses into a playback: its authors are not named from the page the recording was opened on.
    names: emptyModel.names,
    pictures: emptyModel.pictures,
    replay: true,
  }),
  streams: (model: ThreadViewModel): ReadonlyArray<RecordedStream> => [
    { operation: messagesWatch.id, stream: model.threadId === '' ? Stream.empty : watchMessages(model.threadId, model.opened, model.replay, model.since) },
    { operation: agentEventsOperation, stream: model.threadId === '' ? Stream.empty : watchAgent(model.threadId, model.replay) },
    { operation: runsList.id, stream: model.threadId === '' ? Stream.empty : readLastRun(model.threadId) },
    { operation: routeOperation, stream: readModelRoute(model.threadId, 'opened') },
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
  /** Another call the same approval decides. */
  callId = model.approvalCallId,
): {
  readonly tool: string
  readonly summary: string
  readonly target: string
  readonly operation: string
  readonly input: typeof Schema.Json.Type
  readonly cut?: number
} | null => {
  if (callId === '') return null
  const row = rowsOf(model).find((item): item is ToolRow & { readonly key: string; readonly at: number } => item._tag === 'Tool' && item.callId === callId)
  if (row === undefined) return null
  const view = pageRegistry.of().toolView(TimelineRead.kernelTool(row.tool))
  return {
    tool: Format.toolLabel(row.tool),
    summary: Format.summarizeInput(row.input),
    target: view === undefined ? '' : ToolViews.summary(view, row),
    operation: row.tool,
    input: row.input,
    ...(row.cut === undefined ? {} : { cut: row.cut }),
  }
}

const fromTimeline = (event: Exclude<typeof TimelineEvents.Type, { readonly _tag: 'ToldLine' }>): ThreadViewMessage => {
  return Match.valueTags(event, {
    SetWorkFolds: ({ open }): ThreadViewMessage => ThreadViewMessage.SetWorkFolds({ open }),
    ToggledTool: (event): ThreadViewMessage => ThreadViewMessage.ToggledTool({ callId: event.callId }),
    DeliverSteer: (event): ThreadViewMessage =>
      ThreadViewMessage.DeliverSteer(event.all === true ? { messageId: event.messageId, all: true } : { messageId: event.messageId }),
    SendAgain: (event): ThreadViewMessage => ThreadViewMessage.QueuedAgain({ id: event.id }),
    TakeBack: (event): ThreadViewMessage => ThreadViewMessage.TookBack({ id: event.id }),
    Discard: (event): ThreadViewMessage => ThreadViewMessage.DiscardedQueued({ id: event.id }),
    ToggledCalls: (event): ThreadViewMessage => ThreadViewMessage.ToggledCalls({ callId: event.callId }),
    RevealedTool: (event): ThreadViewMessage => ThreadViewMessage.RevealedTool({ callId: event.callId, root: event.root }),
    SoughtMessage: (event): ThreadViewMessage => ThreadViewMessage.RevealedMessage({ messageId: event.messageId, root: event.root }),
    SoughtPlace: (event): ThreadViewMessage => ThreadViewMessage.RevealedMessage({ messageId: '', root: event.root, seq: event.seq }),
    ShowedEarlier: (): ThreadViewMessage => ThreadViewMessage.ShowedEarlier(),
    ShowedLater: (): ThreadViewMessage => ThreadViewMessage.ShowedLater(),
    ScrollRested: (): ThreadViewMessage => ThreadViewMessage.ScrollRested(),
    HistoryMeasured: (event): ThreadViewMessage => ThreadViewMessage.HistoryMeasured(event),
    LeftLater: (): ThreadViewMessage => ThreadViewMessage.LeftLater(),
    RetriedPage: (event): ThreadViewMessage => ThreadViewMessage.RetriedPage({ edge: event.edge }),
    ReturnedToNewest: (): ThreadViewMessage => ThreadViewMessage.ReturnedToNewest(),
    NeededWhole: (event): ThreadViewMessage => ThreadViewMessage.NeededWhole({ messageId: event.messageId }),
    OpenedImage: (event): ThreadViewMessage => ThreadViewMessage.OpenedImage({ uri: event.uri }),
    BrokeImage: (event): ThreadViewMessage => ThreadViewMessage.BrokeImage({ uri: event.uri, src: event.src }),
    RetriedImage: (event): ThreadViewMessage => ThreadViewMessage.RetriedImage({ uri: event.uri }),
    NearedImage: (event): ThreadViewMessage => ThreadViewMessage.NearedImage({ uri: event.uri, near: event.near }),
    PreviewedImage: (event): ThreadViewMessage => ThreadViewMessage.PreviewedImage({ uri: event.uri }),
    OpenedPanel: (event): ThreadViewMessage => ThreadViewMessage.OpenedPanel({ kind: event.kind, params: event.params }),
    OpenedImageMenu: (event): ThreadViewMessage => ThreadViewMessage.OpenedImageMenu({ uri: event.uri, x: event.x, y: event.y }),
  })
}

/** A file still in the composer, as the gallery names it: it has no artifact uri until it is sent. */
const pendingUri = (index: number) => `pending:${index}`

const httpImage = /^https?:\/\//iu

/** An http(s) image a message names, which the gallery may not list yet: the page draws its address. */
/**
 * Whether the page's preview of an image may be a smaller copy of it, so the gallery, Copy and Download read the whole
 * one: a stored image or a file of the workspace, not a web address, a picture still in the draft or one held as data.
 */
const hasWhole = (uri: string) => uri !== '' && !httpImage.test(uri) && !uri.startsWith('pending:') && !uri.startsWith('data:')

const loadFull = (model: ThreadViewModel, uri: string, after: '' | 'ahead' | 'copy' | 'download') => {
  const seq = uri.startsWith('artifact:') ? undefined : namingSeq(model, uri)
  return LoadFull.make({ uri, threadId: model.threadId, after, ...(seq === undefined ? {} : { seq }) })
}

/** The images a step away from the one the gallery shows, the next one first. */
const besideOpen = (model: ThreadViewModel) => {
  const images = imagesOf(model)
  const at = images.findIndex(image => image.uri === model.gallery)
  return at === -1 ? [] : [images[at + 1], images[at - 1]].flatMap(image => (image === undefined ? [] : [image.uri]))
}

/**
 * Asks for what the gallery needs next, none of it waiting for a place (`readAhead`): the preview of the image it shows,
 * once that is there its whole file and the previews a step away, and only then the whole files a step away. A whole file
 * is megabytes on the one connection, and the server may answer it before a preview asked for earlier: it is never asked
 * for while the image in front of the reader has nothing to draw. `failed` is an image whose whole file just failed: its
 * preview stays, and it is read again when the reader comes back to it.
 */
const withFull = (model: ThreadViewModel, failed = ''): ThreadViewStep => {
  if (model.gallery === '') return only(model)
  const readable = (uri: string) => hasWhole(uri) && model.unreadable[uri] === undefined
  const drawn = (uri: string) => (model.thumbs[uri] ?? '') !== ''
  const open = readable(model.gallery) ? [model.gallery] : []
  if (!open.every(drawn)) return readNamed(model, open)
  const beside = besideOpen(model).filter(readable)
  const previews = readNamed(model, beside)
  const openRead = open.every(uri => uri === failed || (model.full[uri] ?? '') !== '')
  const wanted = (openRead ? beside.filter(drawn) : open).filter(uri => model.full[uri] === undefined)
  return {
    model: { ...previews.model, full: { ...model.full, ...Object.fromEntries(wanted.map(uri => [uri, ''])) } },
    // A path's preview says why when it cannot be read: the whole file's read stays quiet.
    commands: [...wanted.map(uri => loadFull(model, uri, uri === model.gallery && uri.startsWith('artifact:') ? '' : 'ahead')), ...previews.commands],
  }
}

/** What the open gallery needs next, then what may be read ahead beside it. */
const readGallery = (model: ThreadViewModel, failed = ''): ThreadViewStep => {
  const opened = withFull(model, failed)
  const ahead = readAhead(opened.model)
  return { ...ahead, commands: [...opened.commands, ...ahead.commands] }
}

/** Whether the browser fetches this address itself; bytes held as data are here already. */
const fetchable = (src: string) => src !== '' && !src.startsWith('data:')

const imageAction = (input: { readonly action: 'copy' | 'download'; readonly uri: string; readonly src: string; readonly model: ThreadViewModel }) =>
  input.action === 'copy'
    ? CopyImage.make({ src: input.src })
    : DownloadImage.make({ src: input.src, name: imagesOf(input.model).find(image => image.uri === input.uri)?.name ?? input.uri })

const httpOf = (uri: string) => (httpImage.test(uri) ? { uri, name: uri.split('/').at(-1) ?? uri, src: uri } : undefined)

/** The latest message an agent, a trigger or a service posted that names `uri`: the server copies the paths it names. */
const namingSeq = (model: ThreadViewModel, uri: string) =>
  model.messages.findLast(message => copiesNamedPaths(message) && message.parts.some(part => part._tag === 'Text' && part.text.includes(uri)))?.seq

const namedByPerson = (model: ThreadViewModel, uri: string) =>
  model.messages.some(message => !copiesNamedPaths(message) && message.parts.some(part => part._tag === 'Text' && part.text.includes(uri)))

/** Reads the named images not read, being read or refused yet; an http(s) one needs no read. */
const readNamed = (model: ThreadViewModel, uris: ReadonlyArray<string>): ThreadViewStep => {
  const missing = [...new Set(uris)].filter(uri => !httpImage.test(uri) && !(uri in model.thumbs) && !(uri in model.unreadable))
  return {
    model: missing.length === 0 ? model : { ...model, thumbs: { ...model.thumbs, ...Object.fromEntries(missing.map(uri => [uri, ''])) } },
    commands: missing.map(uri => {
      const seq = uri.startsWith('artifact:') ? undefined : namingSeq(model, uri)
      return LoadThumb.make(seq === undefined ? { uri, threadId: model.threadId } : { uri, threadId: model.threadId, seq })
    }),
  }
}

const without = (uris: ReadonlyArray<string>, uri: string) => uris.filter(other => other !== uri)

/** How many pictures are read ahead at once: the server answers everything on one thread, and the reader's own asks come first. */
const aheadAtOnce = 2

/** Whether a file the reader pointed at, opened or is a step from is still being read: nothing more is read ahead meanwhile. */
const readerWaits = (model: ThreadViewModel) =>
  Object.entries(model.thumbs).some(([uri, src]) => src === '' && !uri.startsWith('artifact:') && !(uri in model.unreadable) && !model.ahead.includes(uri)) ||
  Object.entries(model.full).some(([uri, src]) => src === '' && !uri.startsWith('artifact:'))

/** The files of the open gallery's strip with no preview yet, the farthest from the open picture first. */
const unreadInStrip = (model: ThreadViewModel) => {
  const images = imagesOf(model)
  const open = images.findIndex(image => image.uri === model.gallery)
  return images
    .map((image, at) => ({ uri: image.uri, far: Math.abs(at - open) }))
    .filter(({ uri }) => hasWhole(uri) && !(uri in model.thumbs) && !(uri in model.unreadable))
    .toSorted((left, right) => right.far - left.far)
    .map(({ uri }) => uri)
}

/** The pictures named within a screen of the reader and not read yet, the last to come near at the end. */
const unreadNear = (model: ThreadViewModel) =>
  model.near.filter(uri => {
    if (httpImage.test(uri) || uri in model.unreadable || model.aheadDone.includes(uri) || model.ahead.includes(uri)) return false
    return uri.startsWith('artifact:') ? fetchable(model.thumbs[uri] ?? '') : !(uri in model.thumbs) && namedByPerson(model, uri)
  })

/**
 * Reads the pictures the reader may look at next, `aheadAtOnce` together: those named within a screen of them, the last
 * to come near first, or, with the gallery open, the ones of its strip, nearest first. One that leaves before its turn is
 * not read, and none starts while a picture the reader asked for is being read. A stored picture's bytes go to the
 * browser's cache once its address is known; a path a person's message names comes as data. An agent's path waits for
 * its copy, or for the strip.
 */
const readAhead = (model: ThreadViewModel): ThreadViewStep => {
  if (readerWaits(model)) return only(model)
  const waiting = model.gallery === '' ? unreadNear(model) : unreadInStrip(model)
  const next = waiting.toReversed().slice(0, Math.max(0, aheadAtOnce - model.ahead.length))
  if (next.length === 0) return only(model)
  const read = readNamed(
    { ...model, ahead: [...model.ahead, ...next], aheadDone: [...model.aheadDone, ...next] },
    next.filter(uri => !uri.startsWith('artifact:')),
  )
  return {
    ...read,
    commands: [
      ...read.commands,
      ...next.filter(uri => uri.startsWith('artifact:')).map(uri => FetchAhead.make({ uri, src: model.thumbs[uri] ?? '', priority: 'low' })),
    ],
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
      return src === undefined || src === '' ? [] : [{ uri: part.uri, name: part.name ?? part.uri, src, thumb: model.thumbs[part.uri] || src, number: at + 1 }]
    })
  })
  // A path a message carries a copy of is that copy, already among the attachments; a refused one is there once it loaded.
  const copied = new Set(model.messages.flatMap(message => copiesIn(message).map(copy => copy.path)))
  const refused = new Set(model.messages.flatMap(message => TimelineRead.unshown(message).map(item => item.path)))
  const named = model.named
    .filter(
      image =>
        !(image.uri in model.files) &&
        !attached.some(sent => sent.uri === image.uri) &&
        !copied.has(image.uri) &&
        (!refused.has(image.uri) || (model.thumbs[image.uri] ?? '') !== ''),
    )
    .map(image => ({
      uri: image.uri,
      name: image.name,
      src: httpImage.test(image.uri) ? image.uri : model.full[image.uri] || (model.thumbs[image.uri] ?? ''),
      thumb: httpImage.test(image.uri) ? image.uri : (model.thumbs[image.uri] ?? ''),
      number: null,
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
    return src === undefined || src === '' || attached.some(sent => sent.uri === uri)
      ? []
      : [{ uri, name: 'Tool image', src: model.full[uri] || src, thumb: src, number: null }]
  })
  const queued = model.queuedImages.flatMap((image, at) => {
    const src = model.full[image.uri] || model.thumbs[image.uri]
    return src === undefined || src === '' || attached.some(sent => sent.uri === image.uri)
      ? []
      : [{ uri: image.uri, name: image.name, src, thumb: model.thumbs[image.uri] || src, number: at + 1 }]
  })
  return [
    ...attached,
    ...fromTools,
    ...named,
    ...drafted.map(({ file, index }, at) => ({
      uri: pendingUri(index),
      name: file.name,
      src: file.dataUrl,
      thumb: file.dataUrl,
      number: at + 1,
    })),
    ...queued,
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
          // A refused Copy image over the gallery says so in it: the thread’s own notice lies under the dialog.
          notice: model.imageFailure,
        },
        onEmit: event =>
          Match.typeTags<typeof event, M | undefined>()({
            Closed: () => inputs.wrap(ThreadViewMessage.ClosedImage()),
            Stepped: event => inputs.wrap(ThreadViewMessage.SteppedImage({ delta: event.delta })),
            OpenedMenu: event => inputs.wrap(ThreadViewMessage.OpenedImageMenu({ uri: event.uri, x: event.x, y: event.y })),
            ClosedMenu: () => inputs.wrap(ThreadViewMessage.ClosedImageMenu()),
            BrokeImage: event => inputs.wrap(ThreadViewMessage.BrokeImage({ uri: event.uri, src: event.src })),
            PickedMenu: event =>
              model.imageMenu === null ? undefined : inputs.wrap(ThreadViewMessage.ActedOnImage({ uri: model.imageMenu.uri, action: event.action })),
          })(event),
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
  return Match.valueTags(event, {
    Typed: (event): ThreadViewMessage => ThreadViewMessage.ComposerTyped({ value: event.value }),
    Recalled: (event): ThreadViewMessage => ThreadViewMessage.Recalled({ step: event.step }),
    OpenedImage: (event): ThreadViewMessage => ThreadViewMessage.OpenedImageRef({ imageRef: event.imageRef }),
    Submitted: (): ThreadViewMessage => ThreadViewMessage.Submitted({}),
    SubmittedNow: (): ThreadViewMessage => ThreadViewMessage.SubmittedNow(),
    ModifierHeld: (event): ThreadViewMessage => ThreadViewMessage.ModifierHeld({ held: event.held }),
    SubmittedQueue: (): ThreadViewMessage => ThreadViewMessage.SubmittedQueue(),
    SharedRevision: (event): ThreadViewMessage => ThreadViewMessage.SharedRevision({ draftId: event.draftId, seq: event.seq }),
    EditedByOther: (event): ThreadViewMessage => ThreadViewMessage.EditedByOther({ participant: event.participant, at: event.at }),
  })
}

const fromTray = (event: typeof ComposerTrayEvents.Type): ThreadViewMessage => {
  return Match.valueTags(event, {
    RemovedFile: (event): ThreadViewMessage => ThreadViewMessage.RemovedFile({ index: event.index }),
    RemovedArriving: (event): ThreadViewMessage => ThreadViewMessage.RemovedArriving({ file: event.file }),
    OpenedPending: (event): ThreadViewMessage => ThreadViewMessage.OpenedImage({ uri: pendingUri(event.index) }),
  })
}

const noticeStyles = {
  error: css.class({ marginBottom: 1 }),
  elsewhere: css.class({ marginTop: 0, marginBottom: 1, color: 'fg-muted', fontSize: 'sm' }),
  watch: css.class({ display: 'flex', alignItems: 'center', gap: 2, marginBottom: 1, color: 'fg-muted', fontSize: 'sm', overflowWrap: 'anywhere' }),
  /** No box of its own: the tray is the attachment row's item, beside a plugin's chip. */
  files: css.class({ display: 'contents' }),
}

interface ThreadViewInputs<M> {
  /** The shell draws the timeline in its scroll column; above the composer card its notices, then the card's field. */
  readonly part: 'timeline' | 'notices' | 'composer' | 'files' | 'find'
  /** The layout's panel id: the composer's and the timeline's facts channels (`composer-facts.ts`, `timeline-facts.ts`). */
  readonly panel: string
  /** The rail's "User/Agent messages": the person's messages and the agent's final answers only. */
  readonly conversationOnly?: boolean
  /** `web.clockStyle` as the panel holds it: the timeline's rows draw their times in it. */
  readonly clockStyle?: ClockStyle
  /** The thread's one line, which the timeline draws last (`thread-line.ts`); the panel keeps whether its bands show. */
  readonly line?: {
    readonly open: boolean
    readonly asks?: boolean
    /** The count this page draws itself, before any answer (`thread-line.ts`). */
    readonly own?: typeof OwnCount.Type
    /** The facts the line leaves out: what a card in the thread's foot already shows (`thread-line.ts`). */
    readonly omit?: ReadonlyArray<string>
    /** Band ids that stand as buttons in the jump row while live (`threads.edgeBands`): the line leaves them out too. */
    readonly edgeBands?: ReadonlyArray<string>
    readonly version: string
    readonly id: string
    readonly controls: string
    readonly onTold: (told: 'Pressed' | 'Left' | 'Emptied') => M
  }
  readonly wrap: (message: ThreadViewMessage) => M
}

/** The timeline: this draw's rows, windowed, published on the tab's channel the component reads. */
const timelineView = <M>(h: Html.H<M>, model: ThreadViewModel, inputs: ThreadViewInputs<M>) => {
  const facts = timelineFactsOf(model)
  const line = inputs.line
  timelineChannels.of(inputs.panel).publish(inputs.conversationOnly === true ? { ...facts, items: TimelineRead.conversation(facts.items) } : facts)
  return h.div
    .key(`timeline:${inputs.panel}`)
    .attr('data-timeline-island', '')
    .children(
      Timeline(h, {
        key: `timeline:${inputs.panel}`,
        props: {
          panel: inputs.panel,
          clockStyle: inputs.clockStyle ?? 'none',
          ...(line === undefined
            ? {}
            : {
                line: {
                  open: line.open,
                  ...(line.asks === undefined ? {} : { asks: line.asks }),
                  ...(line.own === undefined ? {} : { own: line.own }),
                  ...(line.omit === undefined ? {} : { omit: [...line.omit] }),
                  ...(line.edgeBands === undefined ? {} : { edgeBands: [...line.edgeBands] }),
                  version: line.version,
                  id: line.id,
                  controls: line.controls,
                },
              }),
        },
        onEmit: event => (event._tag === 'ToldLine' ? line?.onTold(event.told) : inputs.wrap(fromTimeline(event))),
      }),
      ...(model.threadId === '' ? [] : imageOverlays(h, model, inputs)),
    )
}

/**
 * The open image and its menu, over the page. A thread draws them with its timeline, which a commenter reads without a
 * composer; a thread not made yet has no timeline, so its composer draws them: a pasted image opens before the first send.
 */
const imageOverlays = <M>(h: Html.H<M>, model: ThreadViewModel, inputs: ThreadViewInputs<M>) => [
  ...galleryView(h, model, inputs),
  ...imageMenuView(h, model, inputs),
]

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

/** A machine the fleet's connection reaches answers on this server only, so its thread opens in this page and not at its own address. */
const reachedOnlyFromHere = (link: string): boolean => URL.canParse(link) && ['127.0.0.1', 'localhost', '[::1]'].includes(new URL(link).hostname)

/** Above the card: the last send's error. */
const noticesView = <M>(h: Html.H<M>, model: ThreadViewModel, inputs: ThreadViewInputs<M>) => {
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
    ...model.recoveredSteers.map(({ input, state }) =>
      h.p
        .class(noticeStyles.elsewhere)
        .attr('data-recovered-steer', input.correlationId)
        .children(state === 'waiting' ? 'Not sent. ' : 'Delivery unconfirmed. ', input.text, ...input.files.map(file => ` ${file.name}`)),
    ),
    ...(model.notice === '' ? [] : [h.p.attr('id', scopedId('thread-notice')).attr('role', 'status').class(noticeStyles.elsewhere).children(model.notice)]),
    ...(model.error === ''
      ? []
      : [
          h.p
            .attr('id', errorId)
            .class(classes(inlineError, noticeStyles.error))
            .attr('role', 'alert')
            .children(model.error, model.errorTag !== '' && SettingsFix(h, { key: `fix:${inputs.panel}:${model.errorTag}`, props: { need: model.errorTag } })),
        ]),
    ...(model.watch.reason === ''
      ? []
      : [
          h.div
            .attr('id', scopedId('thread-watch-failed'))
            .class(noticeStyles.watch)
            .attr('role', 'status')
            .children(
              h.span.children(`The newest messages did not load: ${model.watch.reason} Trying again by itself.`),
              h.button
                .attr('type', 'button')
                .class(classes(buttonClasses.ghost, phoneTargets))
                .on('click', inputs.wrap(ThreadViewMessage.WatchedAgain({ threadId: model.threadId, opened: model.opened, restarts: model.watch.restarts })))
                .children('Retry'),
            ),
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
              reachedOnlyFromHere(model.elsewhere.link)
                ? h.a.attr('href', `/?thread=${encodeURIComponent(`server:${model.elsewhere.host}/${model.elsewhere.threadId}`)}`).children('Open it')
                : h.a.attr('href', model.elsewhere.link).attr('target', '_blank').attr('rel', 'noopener').children(`Open it on ${model.elsewhere.host}`),
            ),
        ]),
  )
}

/** The field's own `minHeight` (`composer-component.ts`), held while its lazy island loads so the card never grows under it. */
const composerHost = css.class({ minHeight: '44px' })

/** The card's field: the thread view's facts are published here, where this draw knows them. */
const composerView = <M>(h: Html.H<M>, model: ThreadViewModel, inputs: ThreadViewInputs<M>) => {
  const facts = {
    scope: scopedId('').replace(/^--/u, ''),
    threadId: model.threadId,
    sideChat: model.shares !== 0,
    opened: model.opened,
    draft: model.draft,
    draftReplaces: model.draftReplaces,
    taken: model.taken,
    draftCaret: model.draftCaret ?? null,
    draftEdits: model.draftEdits ?? null,
    recalling: PromptRecall.showing(model.recall, model.draft),
    busy: model.busy,
    subagentWorking: MirroredWorks.workingSince(model) !== undefined,
    answerWait: model.answerWait,
    inLine: model.place !== null,
    runId: model.runId,
    pending: model.pending,
    preparing: model.preparing,
    arriving: model.arriving,
    busyEnter: model.busyEnter,
    ...(model.threadId === '' ? { draftProject: model.project, draftHost: model.start.host } : {}),
    ...(model.composerPlaceholder === '' ? {} : { newPlaceholder: model.composerPlaceholder }),
    ...(model.replyPlaceholder === '' ? {} : { replyPlaceholder: model.replyPlaceholder }),
    sendsQueued: emptyOverTurn(model) && model.sendingAll === null && model.queueSendable > 1 ? model.queueSendable : 0,
  }
  drawComposerFacts({ panel: inputs.panel, facts, typed: model.composerTyped })
  // DSH keeps a thread's unsent draft and files across a switch and a reload: this browser holds them (`draft-store.ts`).
  if (!makesThread(model)) Drafts.keep(model.threadId || (model.draftKey ?? ''), keptDraft(model))
  return h.div
    .key(`composer:${inputs.panel}`)
    .attr('data-composer-island', '')
    .class(composerHost)
    .children(
      Composer(h, { key: `composer:${inputs.panel}`, props: { panel: inputs.panel }, onEmit: event => inputs.wrap(fromComposer(event)) }),
      ...(model.threadId === '' ? imageOverlays(h, model, inputs) : []),
    )
}

/** The card's files, the core item of its attachment row (`thread.composer.attachments`): they read the composer's facts. */
const filesView = <M>(h: Html.H<M>, inputs: ThreadViewInputs<M>) =>
  h.div
    .key(`files:${inputs.panel}`)
    .attr('data-files-island', '')
    .class(noticeStyles.files)
    .children(ComposerTray(h, { key: `files:${inputs.panel}`, props: { panel: inputs.panel }, onEmit: event => inputs.wrap(fromTray(event)) }))

/**
 * Find in thread (`find-bar-component.ts`, loaded with the first search). Closed, the bar stays drawn as one empty element
 * that clears its marks; a thread nobody searched draws none.
 */
const findView = <M>(h: Html.H<M>, model: ThreadViewModel, inputs: ThreadViewInputs<M>) => {
  const { find } = model
  if (!find.open && find.opens === 0) return null
  const match = find.matches[find.index]
  return FindBar(h, {
    key: `find:${inputs.panel}`,
    props: {
      open: find.open,
      opens: find.opens,
      root: scopedId('thread-scroll'),
      countId: scopedId('find-count'),
      query: find.query,
      kinds: find.kinds,
      index: find.index,
      count: find.matches.length,
      truncated: find.truncated,
      loading: find.loading,
      toolsMore: olderToolsOffered(find),
      toolsHidden: find.toolsHidden,
      error: find.error,
      jumps: find.jumps,
      match: match === undefined || match.callId !== '' ? null : { messageId: match.messageId, occurrence: match.occurrence },
      // The cut bytes count too: a cut message replaced by its whole one repaints the marks, which the count alone misses.
      drawn: `${String(model.messages.length)}:${String(model.shown)}:${String(model.messages.reduce((total, item) => total + droppedFromMessage(item), 0))}`,
    },
    onEmit: event =>
      inputs.wrap(
        Match.valueTags(event, {
          Closed: (): ThreadViewMessage => ThreadViewMessage.FindClosed(),
          Typed: ({ value }): ThreadViewMessage => ThreadViewMessage.FindTyped({ value }),
          Stepped: ({ direction }): ThreadViewMessage => ThreadViewMessage.FindStepped({ direction }),
          Scoped: ({ kind }): ThreadViewMessage => ThreadViewMessage.FindScoped({ kind }),
          Asked: ({ what }): ThreadViewMessage => (what === 'tools' ? ThreadViewMessage.FindMoreTools() : ThreadViewMessage.FindRetried()),
        }),
      ),
  })
}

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
    case 'find':
      return findView(h, model, inputs)
  }
}

/** The thread view part: what the thread panel part calls for its thread. */
export class ThreadViewPart {
  static readonly sending = {
    naming,
    attachmentIo,
    unconfirmedChunk,
    startChunk,
    hostedElsewhere,
    routeSetting,
    decodeEffort,
    unconfirmedAfter,
    modeSetting,
    roleSetting,
  }
  /** The find bar's code (`find-steps.ts`) loads through this: the first open of the bar, the replay player, the tests. */
  static readonly loadFind = loadFindCode
  /** The helpers `find-steps.ts` runs the bar with: the thread view's own, handed over once the bar's code is loaded. */
  static readonly finding = {
    only,
    bounded,
    seekMessage,
    readPage,
    messagesOf,
    newestSeq,
    boxOf,
    RevealCall,
    FindMessages,
    RestoreFindPlace,
  }
  /** The bar's refresh after a step: with the bar closed it is the step itself, before any of the bar's code loads. */
  static readonly refreshFind = refreshFind
  static readonly ownNewest = ownNewest
  static readonly goingWords = goingWords
  static readonly layer = layer
  static readonly init = init
  static readonly update = updateKeepingTag
  static readonly sendsAlone = sendsAlone
  static readonly startRuns = startRuns
  static readonly subscriptions = subscriptions
  static readonly view = view
  /** The timeline rows a draw shows: what a test reads to see whether a "Since you left" line is drawn. */
  static readonly rows = rowsOf
  /** What a tab announces about its own view: what a test reads to see that a covered tab counts as away. */
  static readonly viewMessage = viewMessage
  static readonly placeAway = placeAway
  static readonly drawnAfter = drawnAfter
  /** What this page pressed into the queue, and how many wait there with the ones the server holds. */
  static readonly ownQueuing = ownQueuing
  static readonly uploadOf = uploadOf
  static readonly queuedCount = queuedCount
  static readonly preferencesOf = preferencesOf
  static readonly roleOf = roleOf
  /** The timeline's chunk, fetched ahead of its first draw: a new thread's page has no timeline until its first send. */
  static readonly preloadTimeline = () => Timeline.preload()
}
