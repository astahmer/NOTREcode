import { SlotPlace } from '@notrecode/runs/slot-place'
import { usedYes } from '@notrecode/runtime-contracts/used-yes'
import { cutOffLine, cutOffPartKind, type Message as ThreadMessage, MessageAnchor, messageAnchorKind, type MessagePart } from '../follow-contracts.ts'
import { CompactedSummary, compactedSummaryPartKind, SummarySections } from '../compacted-summary-contracts.ts'
import { Interrupts, interruptPartKind } from '../interrupts.ts'
import { ModelChanges, modelChangePartKind } from '../model-changes.ts'
import { Quote, Quotes } from '../quotes.ts'
import { RemoteStalls, remoteStallPartKind } from '../remote-stalls.ts'
import { DraftCoauthorParts } from '@notrecode/drafts/coauthors'
import { withoutRepeats } from '../message-repeats.ts'
import { ToolNames } from '../tool-names.ts'
import { reasoningPartKind, TurnTriggers, turnTriggerPartKind } from '../turn-triggers.ts'
import { MailTexts } from '../mail-text.ts'
import { Uploading } from './uploading.ts'
import { Option, Schema } from 'effect'
import type { Json } from 'effect/Schema'

/**
 * Where a tool call stands, from its result part or the live `agent.events` of the running turn; `stopped`: its turn was
 * stopped before the call answered.
 */
const ToolStatus = Schema.Literals(['running', 'approval', 'done', 'failed', 'refused', 'stopped', 'interrupted', 'idle'])
type ToolStatus = typeof ToolStatus.Type

/**
 * How many bytes the page left out of what the row draws once opened (`dropped`): absent when it holds all of it. An open
 * row that is still cut says the rest is being read, and never passes its first line off as the whole.
 */
const Cut = Schema.optionalKey(Schema.Number)

/** The `cut` field of a row whose parts left out `dropped` bytes: none when nothing is missing. */
const cutOf = (...dropped: ReadonlyArray<number | undefined>) => {
  const total = dropped.reduce((sum: number, each) => sum + (each ?? 0), 0)
  return total === 0 ? {} : { cut: total }
}

const toolRowFields = {
  callId: Schema.String,
  tool: Schema.String,
  input: Schema.Json,
  result: Schema.UndefinedOr(Schema.Struct({ output: Schema.Json, isError: Schema.Boolean })),
  status: ToolStatus,
  cut: Cut,
}
export const ToolRow = Schema.TaggedStruct('Tool', toolRowFields)
export type ToolRow = typeof ToolRow.Type
/** `at`: when the step that called it was posted; `0` for a call of the step still streaming. */
const ToolItem = Schema.TaggedStruct('Tool', { ...toolRowFields, key: Schema.String, at: Schema.Number })

/** An attached file as the timeline draws it: a thumbnail for images, a chip for the rest. */
export const FileRef = Schema.Struct({
  uri: Schema.String,
  name: Schema.String,
  mediaType: Schema.String,
  size: Schema.UndefinedOr(Schema.Number),
  /** The `@ImageN` the person's text names this picture by: the bubble draws the picture there. */
  imageRef: Schema.optionalKey(Schema.String),
})
export type FileRef = typeof FileRef.Type

/** A sent attachment as the bubble draws it, with the `@ImageN` its picture is named by when it has one. */
const fileOf = (part: Extract<MessagePart, { readonly _tag: 'AttachmentRef' }>): FileRef => {
  const file = { uri: part.uri, name: part.name ?? part.uri, mediaType: part.mediaType, size: part.size }
  return part.imageRef === undefined ? file : { ...file, imageRef: part.imageRef }
}

/** A steering message's delivery, from `agent.events` `SteerDelivery`: queued → delivered → applied. */
export const SteerStatus = Schema.Struct({
  state: Schema.Literals(['queued', 'delivered', 'applied']),
  mode: Schema.Literals(['next-step', 'now']),
  /** Send now was pressed on it: on its way, or still without an answer after a few seconds. Its delivery clears it. */
  taking: Schema.optionalKey(Schema.Literals(['sending', 'slow'])),
  /** Why the last Send now did not send it: the message is back in its place, and the next press clears this. */
  refused: Schema.optionalKey(Schema.String),
  /** When the turn reads it, once it answered that nothing takes it sooner: at its next step, or when it ends. Pressing again changes nothing. */
  readAt: Schema.optionalKey(Schema.Literals(['step-end', 'turn-end'])),
  /** A message still in the queue, under its row's id: the running turn's end does not end its Send now. */
  row: Schema.optionalKey(Schema.Literal(true)),
  /** Send all answered for this row: its message says the rest itself, and the row only waits to leave the list. */
  sent: Schema.optionalKey(Schema.Literal(true)),
})
export type SteerStatus = typeof SteerStatus.Type

/**
 * What a queued steering message waits for (owner 2026-12-22: a steer sat "queued for the next step" for an hour beside a
 * long command, and nothing said which): the call the running turn is in, or the one it is parked on. `since` is when that
 * call started, `0` when the page never saw it start (a row read from a turn already running), so a clock is only read
 * from a start the page knows.
 */
export const SteerWait = Schema.Struct({
  tool: Schema.String,
  input: Schema.Json,
  since: Schema.Number,
  state: Schema.Literals(['running', 'approval', 'question']),
})
export type SteerWait = typeof SteerWait.Type

/**
 * The resolved author a renderer draws (`participant-chip.ts`): name, kind badge, initials and the fallback color, plus
 * the avatar once cached. The subset of `participants.resolve`'s `Profile` a renderer needs, decoded at the call site,
 * so the web app renders names whether or not the plugin is installed.
 */
export const AuthorName = Schema.Struct({
  name: Schema.String,
  kind: Schema.Literals(['human', 'agent', 'device', 'peer', 'service']),
  initials: Schema.String,
  color: Schema.Literals(['cobalt', 'green', 'ink']),
  /** The avatar as a `data:` URL, read from `participants.avatar` and kept on the page; absent renders the initials. */
  avatar: Schema.optionalKey(Schema.UndefinedOr(Schema.String)),
  /** The participant id behind a generated name, answered to the owner only: the author line's tooltip. */
  handle: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /**
   * The agent this author is (M33): its identity across installations, the handle its tone hashes from, its glyph and
   * its chosen tone slot. Absent for a person, and from a server older than the field, which draws the initial.
   */
  agent: Schema.optionalKey(
    Schema.NullOr(Schema.Struct({ identity: Schema.String, handle: Schema.String, glyph: Schema.String, tone: Schema.NullOr(Schema.Int) })),
  ),
})
export type AuthorName = typeof AuthorName.Type

/**
 * Someone else whose words a person's message holds, typed with them in the thread's shared composer (multiplayer M41,
 * D109): named on its author line, "Sam · with Lee", their face beside the name on hover. "you" when it is me.
 */
export const Coauthor = Schema.Struct({ id: Schema.String, name: Schema.String, authorName: Schema.optionalKey(AuthorName) })
export type Coauthor = typeof Coauthor.Type

/** What became of the files a message names, on the row that draws its text. */
const namedMediaFields = {
  /**
   * The copies its message carries of the files the text names (`AttachmentRef.named`), path as written → `artifact:`
   * uri: the page draws the copy where the text names the path, served over HTTP.
   */
  media: Schema.Record(Schema.String, Schema.String),
  /** Why a file the text names was not copied (the artifacts plugin's `artifacts.unshown-media` part), by path. */
  unshown: Schema.Record(Schema.String, Schema.String),
  /** The pixel size of each copy that has one, by `artifact:` uri: the page reserves the picture's box before it loads. */
  sizes: Schema.Record(Schema.String, Schema.Struct({ width: Schema.Number, height: Schema.Number })),
}

/** One row the timeline draws, as data: what `timelineItems` answers and the Effect UI timeline decodes. */
export const TimelineItem = Schema.Union([
  Schema.TaggedStruct('User', {
    mail: Schema.optionalKey(MailTexts.schema),
    key: Schema.String,
    messageId: Schema.String,
    /** Its place in the thread, which names its turn (`threads.turns`); absent until the server gave it one. */
    seq: Schema.optionalKey(Schema.Number),
    author: Schema.UndefinedOr(Schema.String),
    /** The resolved author behind `author`, when the caller passed `names`: the chip draws it. */
    authorName: Schema.UndefinedOr(AuthorName),
    text: Schema.String,
    cut: Cut,
    /** How many lines a folded mail's body holds in all, when the page carries only its first ones. */
    lines: Schema.optionalKey(Schema.Number),
    steer: Schema.UndefinedOr(SteerStatus),
    /** The call the turn it joined is in, while it waits: what its bubble names beside the words (10 s in). */
    wait: Schema.optionalKey(Schema.NullOr(SteerWait)),
    /** The messages sent right before this one that wait with it: its line speaks for all, its press starts at `first`. */
    together: Schema.optionalKey(Schema.Struct({ count: Schema.Int, first: Schema.String })),
    files: Schema.Array(FileRef),
    /** The passages of the thread it quotes, with the person's comments (annotations): drawn as quote blocks. */
    quotes: Schema.Array(Quote),
    /** When it was posted (ms since the epoch): the message's time on hover. */
    at: Schema.Number,
    /** Sent by this page and not acknowledged yet: drawn at once, marked as sending, instead of a bare "Working". */
    pending: Schema.optionalKey(Schema.Boolean),
    /** A `pending` one the server already holds, its copy not read back yet: nothing is on its way any more. */
    posted: Schema.optionalKey(Schema.Boolean),
    /** A `pending` one the server has not confirmed: the id it is sent again, taken back or deleted by. */
    press: Schema.optionalKey(Schema.Struct({ id: Schema.String, unconfirmed: Schema.Boolean, uploading: Schema.NullOr(Uploading) })),
    /** The others who typed it with its author, from the part the drafts plugin records on a co-typed send. */
    coauthors: Schema.optionalKey(Schema.Array(Coauthor)),
    /** Another agent's mail: the copies of the files it names and why the others have none, as `Prose` carries them. */
    named: Schema.optionalKey(Schema.Struct(namedMediaFields)),
  }),
  Schema.TaggedStruct('Prose', {
    key: Schema.String,
    /** The posted message it is part of; `''` for the streamed preview. */
    messageId: Schema.String,
    /** That message's place in the thread, where a fork from it cuts (`threads.fork` `atSeq`); absent while it streams. */
    seq: Schema.optionalKey(Schema.Number),
    author: Schema.UndefinedOr(Schema.String),
    authorName: Schema.UndefinedOr(AuthorName),
    text: Schema.String,
    live: Schema.Boolean,
    /** A streamed step that is over and waits for its posted copy (`TimelineInput.unposted`): nothing more arrives in it. */
    over: Schema.optionalKey(Schema.Boolean),
    /** When it was posted; `0` for the streamed preview. */
    at: Schema.Number,
    ...namedMediaFields,
    /** The workspace revision its message was written against (`workspace.anchor`): a file it names opens as it was then. */
    anchor: Schema.optionalKey(MessageAnchor),
  }),
  ToolItem,
  /**
   * DSH's process group: two or more settled tool calls in a row, one "Ran 3 commands, read 2 files" line until opened.
   * Open, each call is a line of its own; a call the reader opened is its whole row there, and keeps the group open.
   * `thoughts`: the Thought rows before and between its calls (owner round 52), each drawn before call `before`.
   */
  Schema.TaggedStruct('Calls', {
    key: Schema.String,
    open: Schema.Boolean,
    calls: Schema.Array(ToolItem),
    thoughts: Schema.Array(Schema.Struct({ key: Schema.String, text: Schema.String, cut: Cut, open: Schema.Boolean, before: Schema.Number })),
  }),
  /**
   * A message's `Extension` part a plugin draws (`timeline.part:<kind>`, a subagent's report): it stands for the
   * message, whose text is left out; `text` is that text, for a view that draws it. `data` is the part's own JSON. A kind whose slot item declares `group` merges
   * consecutive parts into one row, each part in `parts`; `at` is then the last part's time. `mine`: a person's own
   * message, drawn on their side.
   */
  Schema.TaggedStruct('Part', {
    key: Schema.String,
    kind: Schema.String,
    messageId: Schema.String,
    data: Schema.Json,
    at: Schema.Number,
    text: Schema.String,
    mine: Schema.optionalKey(Schema.Boolean),
    /** A person's own message: its place in the thread, which names its turn. */
    seq: Schema.optionalKey(Schema.Number),
    parts: Schema.optionalKey(Schema.Array(Schema.Struct({ messageId: Schema.String, at: Schema.Number, data: Schema.Json, text: Schema.String }))),
  }),
  /** `receipt`: the line under a thread's first answer naming the machine, account and model that handled it. */
  Schema.TaggedStruct('Notice', { key: Schema.String, text: Schema.String, receipt: Schema.optionalKey(Schema.Boolean) }),
  /**
   * The thread's summary, as the model wrote it when it compacted the prompt: the meeting notes read where the messages
   * they stand for were left out (`plans/work/thread-notes-layout.md`) — Topics, Decisions, Follow-ups, one line per
   * point, and a point that names the message it came from opens it. `closed`: the reader folded the notes away; the
   * notes longer than a row start folded, so their row says what they hold. A marker whose answer named no section is a
   * `Notice`, as it always was.
   */
  Schema.TaggedStruct('Summary', { key: Schema.String, sections: SummarySections, closed: Schema.Boolean }),
  /**
   * After the last item of a finished agent turn: where plugins draw the turn's summary (`timeline.turn.footer`).
   * `latest`: nothing follows it, no message and no running turn, so it ends the thread (dshfiles' newest-turn offers).
   */
  Schema.TaggedStruct('TurnEnd', { key: Schema.String, runId: Schema.String, latest: Schema.Boolean }),
  /**
   * DSH's fold: a finished turn's tool calls under one "Worked for 1m 12s" row, closed unless the reader opened it.
   * Failed calls and calls waiting on a person stay outside it. `ms` is from the message that started the turn to its last.
   */
  Schema.TaggedStruct('Fold', {
    key: Schema.String,
    runId: Schema.String,
    /** The tool calls folded, and how many of them failed: the line says both. */
    count: Schema.Number,
    failed: Schema.Number,
    /** The ones a thread that only reads did not run: a rule that held, not a failure. */
    refused: Schema.Number,
    /** The folded calls' tool names in run order: the closed fold can say "Read 1 file and ran 1 command" from them. */
    tools: Schema.Array(Schema.String),
    ms: Schema.Number,
    /** When the turn's last message came (epoch ms, 0 when unknown): the `ruled` work row (`web.workRow`) shows its time. */
    end: Schema.Number,
    open: Schema.Boolean,
  }),
  /**
   * What started a turn the person did not (dshfiles' "Message from another agent"): a background task that reported or a
   * message another agent sent. One collapsed row before the turn, opened to read what it said, so consecutive turns
   * read apart instead of as one answer.
   */
  Schema.TaggedStruct('Trigger', {
    key: Schema.String,
    runId: Schema.String,
    label: Schema.String,
    text: Schema.String,
    cut: Cut,
    at: Schema.Number,
    open: Schema.Boolean,
  }),
  /** A step's reasoning, posted: one collapsed "Thought" row the reader may open. */
  Schema.TaggedStruct('Thought', { key: Schema.String, text: Schema.String, cut: Cut, open: Schema.Boolean }),
  /**
   * A quiet centered line above a person's message that starts a new day or follows more than 30 minutes of quiet, and
   * above the thread's first message: `at` is that message's time, the view words it ("Today 21:40", "Dec 1, 09:12").
   * Above a message still on its way `at` is `0`, and `after` is the time of the message before it: the view, which
   * knows the time, draws the line when the server's copy will earn one, so the bubble never shifts as it settles.
   */
  Schema.TaggedStruct('Divider', { key: Schema.String, at: Schema.Number, after: Schema.optionalKey(Schema.Number) }),
  /**
   * "Since you left": above the first message someone else posted after the reader last read the thread. `seq` is that
   * place, so a plugin reading the line (a catch-up recap) starts where the line does.
   */
  Schema.TaggedStruct('Since', { key: Schema.String, at: Schema.Number, seq: Schema.Number }),
  /** Under the messages a side chat shares with its thread, once they are drawn: what follows is its own. It stands for a divider there. */
  Schema.TaggedStruct('SideStart', { key: Schema.String }),
  /** The turn is running: "Working for 12s", from `since` (the message that started it), with the newest thinking line. */
  /** `runId`: the running turn, whose slot (`timeline.turn.live`) plugins draw under the line; empty when unknown. */
  /** `tool`: the call it is in, once that call has run a while: the line names the work, not just its clock. */
  Schema.TaggedStruct('Working', {
    key: Schema.String,
    since: Schema.Number,
    thought: Schema.String,
    runId: Schema.String,
    tool: Schema.optionalKey(Schema.NullOr(SteerWait)),
    /** The turn has not started: its place in the line for a run slot, drawn instead of "Working" and its clock. */
    inLine: Schema.optionalKey(Schema.String),
    /** That place itself: the line explains it on a press. Absent when the turn waits for something else than a slot. */
    place: Schema.optionalKey(SlotPlace),
  }),
])
export type Item = typeof TimelineItem.Type

/**
 * Above this many points a compaction's notes start folded: ten of them, open, push a phone's conversation off its screen,
 * and the row they fold under keeps their counts (`plans/work/thread-notes-layout.md`). Fewer read open, because a person
 * who opened a compacted thread is there to read the notes.
 */
const notesFoldAt = 6

/** Whether a compaction's notes start folded: longer than `notesFoldAt` points, and the row is all that shows. */
const startsFolded = (sections: SummarySections): boolean => sections.reduce((all, section) => all + section.points.length, 0) > notesFoldAt

interface LiveStep {
  readonly runId: string
  readonly step: number
  readonly text: string
  /** The step's reasoning so far (`ReasoningDelta`); absent from a caller that draws no thinking. */
  readonly reasoning?: string
  readonly calls: ReadonlyArray<{ readonly callId: string; readonly operationId: string; readonly input: Json }>
}

export interface TimelineInput {
  readonly messages: ReadonlyArray<ThreadMessage>
  readonly live: LiveStep
  /** The steps streamed before `live` whose messages this page has not read yet, oldest first: drawn until it has. */
  readonly unposted?: ReadonlyArray<LiveStep>
  readonly toolStatus: Readonly<Record<string, 'running' | 'approval' | 'done' | 'failed'>>
  /** The local participant: their messages carry no name. */
  readonly me: string
  /** The id this person's own messages carry in a thread on a paired machine; absent on a thread of this server. */
  readonly meThere?: string | undefined
  /** The default agent's participant id: its messages carry no name either. */
  readonly defaultAuthor: string
  readonly busy: boolean
  /**
   * The CLI subagent this thread mirrors works since then, while the thread runs no turn of its own: the "Working" line
   * stands for it, timed from its start.
   */
  readonly subagentSince?: number | undefined
  /** The thread's running turn, for a page that opened mid-step and saw no `StepStarted`: `live.runId` wins when set. */
  readonly runId?: string
  /** The running turn waits out a rate limit (its card counts down): it does no work, so no "Working" line. */
  readonly waiting?: boolean
  /** The turn's place in the line for a run slot ("Waiting to start: 2 ahead, 20 of 20 slots taken"); empty once it runs. */
  readonly inLine?: string
  readonly place?: SlotPlace | null
  /** Steering messages by message id. */
  readonly steers?: Readonly<Record<string, SteerStatus>>
  /**
   * Display names by participant id, from `participants.resolve` (at most 200 ids per call). Optional: a caller that
   * passes nothing renders exactly the labels it rendered before the participants plugin existed, and the chip only
   * draws where a name resolved.
   */
  readonly names?: ReadonlyMap<string, AuthorName>
  /** The folds and thoughts the reader opened, by row key (the same list tool rows use). */
  readonly expanded?: ReadonlyArray<string>
  /**
   * Tools whose row carries a card a plugin draws under it (`timeline.card:<tool>`: a question, a checks receipt, an
   * artifact): DSH keeps those out of the fold, so the card a person reads or answers never hides behind "Worked for".
   */
  readonly pinned?: (tool: string) => boolean
  /** `web.toolCalls: open`: a finished turn's fold starts open, and its key in `expanded` closes it instead. */
  readonly foldsOpen?: boolean
  /** Open rows retained across a bulk fold action should not force their parent back open. */
  readonly nestedSelections?: ReadonlyArray<string> | undefined
  /** The newest seq the reader had read when the thread opened (`threads.seen`); 0 or absent draws no "Since you left". */
  readonly seenThrough?: number
  /** The last message a side chat shares with its thread; 0 or absent for any other thread. */
  readonly shares?: number
  /** When a side chat was made, while the messages it shares are folded away: the line above says it, so no divider repeats it. */
  readonly sharesUntil?: number
  /** `Extension` part kinds a plugin draws (`timeline.part:<kind>`): such a part stands for its message's text. */
  readonly partViews?: (kind: string) => boolean
  /** `Extension` part kinds whose slot item groups consecutive parts into one row (`SlotItem.group`). */
  readonly partGroups?: (kind: string) => boolean
  /** The part kind that draws a message of only this text (`SlotItem.fromText`), stored before the kind had a part. */
  readonly textKind?: (text: string) => string | undefined
  /**
   * This page's last fresh send, posted after the message of seq `after`: until the server's copy arrives it is drawn
   * as the last message, marked as sending, with no "Working" line (creating a thread with its own workspace takes
   * seconds). The first message of this reader's after `after` is that copy: it takes the row's key, so the bubble
   * settles in place instead of showing twice and jumping (owner 2026-12-14).
   */
  readonly sending?: {
    readonly after: number
    readonly text: string
    readonly files: ReadonlyArray<{ readonly name: string; readonly mediaType: string; readonly dataUrl: string; readonly imageRef?: string }>
    /**
     * The thread is another installation's (M49): the copy comes back under the person's peer key, a did, never `me`, so
     * the first human message under a did after `after` is it. The host's own people write under their plain ids.
     */
    readonly underPeerKey?: boolean
    /** The server answered that it holds the message: the row stops saying it is being sent. */
    readonly posted?: boolean
    /** Set until then; `unconfirmed`: it has waited long enough to say so. `uploading`: its files go first. */
    readonly press?: { readonly id: string; readonly unconfirmed: boolean; readonly uploading: Uploading | null }
    /**
     * The stored copy's seq, once known: that message alone is the echo, and the row at the bottom goes as soon as a
     * message at or after it is loaded. The copy itself can be above the loaded ones (a long thread lets go of far
     * messages, a reconnect reads the newest page): its words are not the last ones then.
     */
    readonly seq?: number
    /**
     * The correlation id the send was posted under, kept by the host on its copy: with it, that copy alone is the echo.
     * Under a peer key every person of every other installation writes under a did too, so with three installations
     * "the first did" could be someone else's words (M54). Absent or `''`: matched by author, as before.
     */
    readonly key?: string
  }
}

/** Whether a human message is this page's own send coming back (`TimelineInput.sending`). */
const echoesSend = (
  message: { readonly seq: number; readonly author: { readonly id: string }; readonly correlationId: string },
  me: string,
  sending: { readonly after: number; readonly underPeerKey?: boolean; readonly key?: string; readonly seq?: number },
): boolean => {
  if (sending.seq !== undefined) return message.seq === sending.seq
  // Also a copy that was here before the press: the same words sent again under the id they already had.
  if (sending.key !== undefined && sending.key !== '') return message.correlationId === sending.key
  if (message.seq <= sending.after) return false
  const author = message.author.id
  return me === '' || author === me || (sending.underPeerKey === true && author.startsWith('did:'))
}

/** The loop stamps each step's message with `{ runId, step }` under this extension kind. */
const stepKind = 'agent.step'
const ReasoningData = Schema.Struct({ text: Schema.String })
const decodeReasoning = Schema.decodeUnknownOption(ReasoningData)
/** The artifacts plugin's list of the paths an agent named that it could not copy, each with why. */
const unshownMediaKind = 'artifacts.unshown-media'

/**
 * Each path an agent named that the artifacts plugin could not copy, with why. Read field by field rather than through a
 * Schema: this module is in the page's entry chunk, and an entry that is not a path and a reason is skipped either way.
 */
const unshownOf = (message: ThreadMessage): ReadonlyArray<{ readonly path: string; readonly reason: string }> =>
  message.parts.flatMap(part => {
    const data = part._tag === 'Extension' && part.kind === unshownMediaKind ? part.data : null
    const items: Json = typeof data === 'object' && data !== null && 'items' in data ? (data['items'] ?? null) : null
    return typeof items === 'object' && items !== null
      ? Object.values(items).flatMap((item: Json) =>
          typeof item === 'object' && item !== null && 'path' in item && typeof item['path'] === 'string' && typeof item['reason'] === 'string'
            ? [{ path: item['path'], reason: item['reason'] }]
            : [],
        )
      : []
  })

/**
 * A bare name no file on the server ever had (`saved as image.png`): words, not a picture to open or to ask for again. The
 * artifacts plugin says so in the reason it records.
 */
const isNoFile = (item: { readonly path: string; readonly reason: string }) => !item.path.includes('/') && item.reason.includes('does not exist on the server')

/** A message's copies of the files its text names, and why the others were not copied. */
const namedMediaOf = (message: ThreadMessage) => ({
  media: Object.fromEntries(message.parts.flatMap(part => (part._tag === 'AttachmentRef' && part.named !== undefined ? [[part.named, part.uri]] : []))),
  unshown: Object.fromEntries(unshownOf(message).map(item => [item.path, item.reason])),
  sizes: Object.fromEntries(
    message.parts.flatMap(part =>
      part._tag === 'AttachmentRef' && part.width !== undefined && part.height !== undefined ? [[part.uri, { width: part.width, height: part.height }]] : [],
    ),
  ),
})
const decodeAnchor = Schema.decodeUnknownOption(MessageAnchor)

/** The revision a message was written against, when the workspace stamped one. */
const anchorOf = (message: ThreadMessage): MessageAnchor | undefined => {
  for (const part of message.parts) {
    const anchor = part._tag === 'Extension' && part.kind === messageAnchorKind ? Option.getOrUndefined(decodeAnchor(part.data)) : undefined
    if (anchor !== undefined) return anchor
  }
  return undefined
}

const StepStamp = Schema.Struct({ runId: Schema.String, step: Schema.Number })
const decodeStamp = Schema.decodeUnknownOption(StepStamp)

const readStamp = (message: ThreadMessage) => {
  for (const part of message.parts) if (part._tag === 'Extension' && part.kind === stepKind) return Option.getOrUndefined(decodeStamp(part.data))
  return undefined
}

/** A message never changes in place (a new copy is a new object), so its stamp is decoded once however often it is drawn. */
const stamps = new WeakMap<ThreadMessage, { readonly stamp: ReturnType<typeof readStamp> }>()

const stampOf = (message: ThreadMessage) => {
  const known = stamps.get(message)
  if (known !== undefined) return known.stamp
  const stamp = readStamp(message)
  stamps.set(message, { stamp })
  return stamp
}

/**
 * A stamped step's tool row keeps one key from the live step to its posted message: the row is the same row, so its
 * open disclosure and the focus on its head stay. The run and step are in it because a provider reuses a call id
 * across steps and runs. A message with no stamp (an external harness's step) falls back to the part it sits at.
 */
const toolKey = (stamp: { readonly runId: string; readonly step: number } | undefined, callId: string, fallback: string): string =>
  stamp === undefined ? fallback : `tool:${stamp.runId}:${stamp.step}:${callId}`

/** One step of one run, as the set of posted steps holds it: a live step found there gives way to its durable message. */
const stepKey = (step: { readonly runId: string; readonly step: number }): string => `${step.runId}:${String(step.step)}`

const nameOf = (id: string, names: ReadonlyMap<string, AuthorName> | undefined): string => names?.get(id)?.name ?? id.replace(/^agent:/, '')

/** The people a message records as having typed it with its author, each once, never its author. */
const coauthorsOf = (message: ThreadMessage, me: string, names: ReadonlyMap<string, AuthorName> | undefined): ReadonlyArray<Coauthor> => {
  const seen = new Set([message.author.id])
  return DraftCoauthorParts.of(message.parts).flatMap(person => {
    if (seen.has(person.id)) return []
    seen.add(person.id)
    if (person.id === me) return [{ id: person.id, name: 'you' }]
    const authorName = names?.get(person.id)
    return [authorName === undefined ? { id: person.id, name: nameOf(person.id, names) } : { id: person.id, name: authorName.name, authorName }]
  })
}

/**
 * Who the author acts for, when that is someone else: the last hop of its message chain, the person at the root. A
 * chain that ends at the author or at me names nobody.
 */
const principalNameOf = (message: ThreadMessage, me: string, names: ReadonlyMap<string, AuthorName> | undefined): string | undefined => {
  const principal = message.chain?.at(-1)
  if (principal === undefined || principal.id === message.author.id || principal.id === me) return undefined
  return nameOf(principal.id, names)
}

/** The tool that asks a person a question: a call of it waits on an answer, not on its own work. */
const questionTool = 'questions.ask'

/**
 * The call the running turn is in, for the rows that say what they wait for: the newest call still running, or the one
 * parked on a person (an approval, a question). A call nobody left running names nothing, so an idle or finished turn
 * adds no words anywhere.
 */
const callInFlight = (items: ReadonlyArray<Item>): SteerWait | undefined => {
  // The rows as drawn keep a running call inside its group ("Ran 3 commands"): it is the one the turn is in all the same.
  const calls = items.flatMap(item => (item._tag === 'Tool' ? [item] : item._tag === 'Calls' ? item.calls : []))
  const call = calls.findLast(item => item.status === 'running' || item.status === 'approval')
  if (call === undefined) return undefined
  const state = call.status === 'approval' ? 'approval' : TimelineRead.kernelTool(call.tool) === questionTool ? 'question' : 'running'
  return { tool: call.tool, input: call.input, since: call.at, state }
}

/**
 * Each queued steering message carries the call its turn is in: its own row says what it waits for, instead of a bare
 * "next step" beside a command that may run for an hour (owner 2026-12-22). A steer that already went keeps its words.
 */
const withWaits = (items: ReadonlyArray<Item>, inFlight: SteerWait | undefined): ReadonlyArray<Item> =>
  inFlight === undefined ? items : items.map(item => (item._tag === 'User' && item.steer?.state === 'queued' ? { ...item, wait: inFlight } : item))

/** A call's answer, with the bytes the page left out of it. */
interface CallResult {
  readonly answer: { readonly output: Json; readonly isError: boolean }
  readonly dropped: number | undefined
}

/** What a folded mail's card needs beside its first lines: how much is missing, and how many lines there are. */
const foldOf = (message: ThreadMessage) => {
  const texts = message.parts.flatMap(part => (part._tag === 'Text' ? [part] : []))
  const lines = texts.find(part => part.lines !== undefined)?.lines
  return { ...cutOf(...texts.map(part => part.dropped)), ...(lines === undefined ? {} : { lines }) }
}

/**
 * Messages sent one after another that wait for the same step say so once, under the last of them, instead of a line and
 * a Send now each (Send all left three that looked unsent). The line shows the state of the one that was pressed.
 */
const waitingTogether = (items: ReadonlyArray<Item>): ReadonlyArray<Item> => {
  const waits = (item: Item | undefined) =>
    item?._tag === 'User' && item.messageId !== '' && item.steer?.state === 'queued' && item.steer.mode === 'next-step' ? item : undefined
  let run: ReadonlyArray<Extract<Item, { readonly _tag: 'User' }>> = []

  return items.map((item, index) => {
    const waiting = waits(item)
    if (waiting === undefined) {
      run = []
      return item
    }
    run = [...run, waiting]
    if (waits(items[index + 1]) !== undefined) return { ...waiting, steer: undefined }
    const [first] = run
    if (first === undefined || run.length === 1) return item
    const told = run.find(each => each.steer?.taking !== undefined || each.steer?.refused !== undefined || each.steer?.readAt !== undefined) ?? first
    return { ...waiting, steer: told.steer, together: { count: run.length, first: first.messageId } }
  })
}

/**
 * What the posted half reads: every input but the ones a streamed word moves, so a caller can keep the half while a step
 * streams. Of the live step it reads the run alone.
 */
type PostedInput = Omit<TimelineInput, 'live' | 'unposted' | 'subagentSince' | 'waiting' | 'pinned' | 'foldsOpen'> & {
  readonly live: Pick<LiveStep, 'runId'>
}

/** The rows the thread's own messages draw, and what the live step and the folds continue from. */
export type PostedRows = ReturnType<typeof postedRows>

/** The posted half of a timeline: it reads every message, and nothing of the running step but its run. */
const postedRows = (input: PostedInput) => {
  const callKey = (stamp: { readonly runId: string; readonly step: number } | undefined, callId: string) => toolKey(stamp, callId, callId)
  const stepResults = new Map<string, CallResult>()
  // A CLI turn posts one message per line of its CLI, so a call's answer lands in a later step of the same run (QA rerun
  // 2026-12-12 N8: a settled subagent row read `Not run`): an answer posted without its call stands in for the run's call
  // of that id. One posted with its call stays that step's, as the native loop reuses a provider's call ids across steps.
  const runResults = new Map<string, CallResult>()
  // A line two runs stored is drawn once, in the run that stored it first; the answer may be in the other run alone.
  const messages = withoutRepeats(input.messages)
  const repeatedCalls = new Set<string>()
  // Most threads hold no such line and get their own list back: they pay no second look at it.
  if (messages !== input.messages) {
    const drawnOnce = new Set(messages)
    for (const message of input.messages) {
      if (drawnOnce.has(message)) continue
      for (const part of message.parts) if (part._tag === 'ToolCall') repeatedCalls.add(part.callId)
    }
  }
  const repeatedResults = new Map<string, CallResult>()
  const resultOf = (key: string, callId: string, runId: string) =>
    stepResults.get(key) ?? (runId === '' ? undefined : (runResults.get(`${runId}:${callId}`) ?? repeatedResults.get(callId)))
  // A stopped run's last call that answered with an error was killed by the stop (Claude Code reports it as a failure).
  const lastCallOfRun = new Map<string, string>()
  const steps = new Set<string>()
  for (const message of input.messages) {
    const stamp = stampOf(message)
    if (stamp !== undefined) steps.add(stepKey(stamp))
    const called = new Set(message.parts.flatMap(part => (part._tag === 'ToolCall' ? [part.callId] : [])))
    for (const part of message.parts) {
      if (part._tag === 'ToolResult') {
        const result = { answer: { output: part.output, isError: part.isError }, dropped: part.dropped }
        stepResults.set(callKey(stamp, part.callId), result)
        if (repeatedCalls.has(part.callId)) repeatedResults.set(part.callId, result)
        if (stamp !== undefined && !called.has(part.callId)) runResults.set(`${stamp.runId}:${part.callId}`, result)
      }
      if (part._tag === 'ToolCall' && stamp !== undefined) lastCallOfRun.set(stamp.runId, callKey(stamp, part.callId))
    }
  }

  // The runs someone stopped (`agent.interrupt`): a call of theirs that never answered was cut off, not left to run.
  const stoppedRuns = new Set(
    input.messages.flatMap(message =>
      message.parts.flatMap(part => (part._tag === 'Extension' && part.kind === interruptPartKind ? [Interrupts.decode(part.data)?.runId ?? ''] : [])),
    ),
  )
  const interrupted = (output: Json): boolean =>
    typeof output === 'object' && output !== null && !Array.isArray(output) && Object.getOwnPropertyDescriptor(output, 'status')?.value === 'interrupted'
  const refused = (output: Json): boolean =>
    typeof output === 'object' && output !== null && !Array.isArray(output) && Object.getOwnPropertyDescriptor(output, 'refused')?.value === true
  const statusOf = (key: string, callId: string, runId: string): ToolStatus => {
    const result = resultOf(key, callId, runId)?.answer
    const stopped = runId !== '' && stoppedRuns.has(runId)
    if (result !== undefined) {
      if (!result.isError) return 'done'
      if (interrupted(result.output)) return 'interrupted'
      if (refused(result.output)) return 'refused'
      return stopped && lastCallOfRun.get(runId) === key ? 'stopped' : 'failed'
    }
    if (stopped) return 'stopped'
    return input.toolStatus[callId] ?? (input.busy ? 'running' : 'idle')
  }

  const items: Array<Item> = []
  const expanded = new Set(input.expanded ?? [])
  // Which run each tool row belongs to, and when each run started (the message before it) and last posted.
  const runOfItem = new Map<string, string>()
  const runSpan = new Map<string, { start: number; end: number }>()
  let lastHumanAt = 0
  // The time of the message before the current one: a long gap or a new day earns a divider.
  let previousAt = input.sharesUntil ?? 0
  const seenThrough = input.seenThrough ?? 0
  let since = false
  const shares = input.shares ?? 0
  // The rule goes between a shared message and the first of its own, so never above everything.
  let sharing = false
  // The turn the agent rows so far belong to: a human message or another run's step ends it.
  let turn = ''
  // The call ids that turn already drew, so the live preview never draws one twice.
  const drawn = new Set<string>()
  /** Each run's first-answer receipt, drawn just before the end of that run. */
  const receipts = new Map<string, Item>()
  const endTurn = () => {
    if (turn !== '') items.push({ _tag: 'TurnEnd', key: `turn:${turn}`, runId: turn, latest: false })
    turn = ''
    drawn.clear()
  }
  const sending = input.sending
  const sentKey = sending === undefined ? '' : `sent:${sending.after}`
  let echoed = false
  for (const message of messages) {
    const isHuman = message.author.kind === 'human'
    const stamp = isHuman ? undefined : stampOf(message)
    const runId = stamp?.runId ?? ''
    if (runId !== turn) endTurn()
    turn = runId
    const mine = message.author.id === input.me || message.author.id === input.meThere
    const named = isHuman ? !mine : message.author.id !== input.defaultAuthor
    const principal = principalNameOf(message, input.me, input.names)
    let author: string | undefined = named ? nameOf(message.author.id, input.names) : undefined
    let authorName: AuthorName | undefined = named ? input.names?.get(message.author.id) : undefined
    if (author !== undefined && principal !== undefined) author = `${author} for ${principal}`
    if (isHuman) lastHumanAt = message.at
    if (!since && seenThrough > 0 && message.seq > seenThrough && !mine) {
      since = true
      items.push({ _tag: 'Since', key: 'since', at: message.at, seq: seenThrough })
    }
    // Decided before this message becomes the one the next is measured against.
    const starts = sharing && message.seq > shares
    if (starts) items.push({ _tag: 'SideStart', key: 'side-start' })
    sharing = message.seq <= shares
    const divided = !starts && needsDivider(previousAt, message.at)
    previousAt = message.at
    if (runId !== '') {
      const span = runSpan.get(runId)
      // A turn something other than a person started (its trigger part) began when that arrived, not at the last person.
      const begun = lastHumanAt === 0 || message.parts.some(part => part._tag === 'Extension' && part.kind === turnTriggerPartKind) ? message.at : lastHumanAt
      runSpan.set(runId, span === undefined ? { start: begun, end: message.at } : { ...span, end: message.at })
    }
    // Text meant only for the agent (`audience: 'agent'`) is left out of what the timeline draws.
    const text = message.parts.flatMap(part => (part._tag === 'Text' && part.audience === undefined ? [part.text] : [])).join('\n')
    const drawsPart = (part: ThreadMessage['parts'][number]) => part._tag === 'Extension' && (input.partViews?.(part.kind) ?? false)
    const viewed = message.parts.some(drawsPart)
    const claimed = message.parts.every(part => part._tag === 'Text') ? input.textKind?.(text) : undefined
    if (claimed !== undefined || (isHuman && viewed)) {
      if (divided) items.push({ _tag: 'Divider', key: `divider:${message.id}`, at: message.at })
      const drawn = claimed === undefined ? message.parts.filter(part => part._tag === 'Extension').filter(drawsPart) : [{ kind: claimed, data: null }]
      drawn.forEach((part, index) => {
        const key = `part:${message.id}:${index}`
        items.push({
          _tag: 'Part',
          key,
          kind: part.kind,
          messageId: message.id,
          data: part.data,
          at: message.at,
          text,
          ...(isHuman ? { mine: true, seq: message.seq } : {}),
        })
      })
      continue
    }
    // Another agent's mail is posted by `mail:<sender>`, a trigger, yet reads as a message to this thread: its card
    // (sender, the mail it answers, the body) is drawn on the person's side, not as this thread's own answer.
    const envelope = MailTexts.envelopeOf(message.parts, text)
    const mail = envelope === null ? MailTexts.parse(text) : { id: envelope.id, from: envelope.from, replyTo: envelope.replyTo, body: envelope.body }
    if (isHuman || mail !== null) {
      const files = message.parts.flatMap(part => (part._tag === 'AttachmentRef' ? [fileOf(part)] : []))
      const quotes = Quotes.of(message.parts)
      const echo = isHuman && sending !== undefined && !echoed && echoesSend(message, input.me, sending)
      if (echo) echoed = true
      const key = echo ? sentKey : message.id
      if (text.trim() !== '' || files.length > 0 || quotes.length > 0) {
        if (divided) items.push({ _tag: 'Divider', key: `divider:${key}`, at: message.at })
        const coauthors = isHuman ? coauthorsOf(message, input.me, input.names) : []
        items.push({
          _tag: 'User',
          key,
          messageId: message.id,
          seq: message.seq,
          author,
          authorName,
          text,
          ...(mail === null ? {} : { mail }),
          ...foldOf(message),
          steer: input.steers?.[message.id],
          files,
          quotes,
          at: message.at,
          ...(coauthors.length === 0 ? {} : { coauthors }),
          ...(isHuman ? {} : { named: namedMediaOf(message) }),
        })
      }
      continue
    }
    const anchor = anchorOf(message)
    const mediaNamed = { ...namedMediaOf(message), ...(anchor === undefined ? {} : { anchor }) }
    message.parts.forEach((part, index) => {
      const key = `${message.id}:${index}`
      if (part._tag === 'Extension' && drawsPart(part))
        items.push({ _tag: 'Part', key: `part:${key}`, kind: part.kind, messageId: message.id, data: part.data, at: message.at, text })
      if (part._tag === 'Text' && part.audience === undefined && part.text.trim() !== '' && !viewed) {
        items.push({
          _tag: 'Prose',
          key,
          messageId: message.id,
          seq: message.seq,
          author,
          authorName,
          text: part.text,
          live: false,
          at: message.at,
          ...mediaNamed,
        })
        if (runId !== '') runOfItem.set(key, runId)
        author = undefined
        authorName = undefined
      }
      if (part._tag === 'Extension' && part.kind === reasoningPartKind) {
        const thought = Option.getOrUndefined(decodeReasoning(part.data))
        if (thought !== undefined && thought.text.trim() !== '')
          items.push({ _tag: 'Thought', key: `thought:${key}`, text: thought.text, ...cutOf(part.dropped), open: expanded.has(`thought:${key}`) })
        if (runId !== '') runOfItem.set(`thought:${key}`, runId)
      }
      if (part._tag === 'ToolCall') {
        drawn.add(callKey(stamp, part.callId))
        if (runId !== '') runOfItem.set(toolKey(stamp, part.callId, key), runId)
        const result = resultOf(callKey(stamp, part.callId), part.callId, runId)
        items.push({
          _tag: 'Tool',
          key: toolKey(stamp, part.callId, key),
          callId: part.callId,
          tool: part.tool,
          input: part.input,
          result: result?.answer,
          ...cutOf(part.dropped, result?.dropped),
          status: statusOf(callKey(stamp, part.callId), part.callId, runId),
          at: message.at,
        })
      }
      if (part._tag === 'Extension' && part.kind === turnTriggerPartKind) {
        const trigger = TurnTriggers.decode(part.data)
        if (trigger !== undefined)
          items.push({
            _tag: 'Trigger',
            key: `trigger:${key}`,
            runId,
            label: TurnTriggers.label(trigger),
            text: trigger.text,
            ...cutOf(part.dropped),
            at: message.at,
            open: expanded.has(`trigger:${key}`),
          })
      }
      if (part._tag === 'Extension' && part.kind === compactedSummaryPartKind) {
        const sections = CompactedSummary.sectionsOf(part.data)
        // A marker written before sections, or one whose answer named none, says what it always said: one line.
        items.push(
          sections === undefined
            ? { _tag: 'Notice', key, text: 'Context compacted' }
            : {
                _tag: 'Summary',
                key,
                sections: sections.filter(section => section.points.length > 0),
                // Notes longer than a row start folded, the row keeping their counts: ten points push a phone's conversation
                // off its screen. `expanded` holds what the reader toggled, so a folded default reads inverted.
                closed: expanded.has(key) !== startsFolded(sections),
              },
        )
      }
      if (part._tag === 'Extension' && part.kind === modelChangePartKind) {
        const change = ModelChanges.decode(part.data)
        const first = change === undefined ? undefined : ModelChanges.receipt(change)
        // The first answer's receipt waits for its turn to end, so it reads under the answer rather than above it.
        if (first !== undefined)
          receipts.set(runId === '' ? (change?.runId ?? '') : runId, { _tag: 'Notice', key: `receipt:${key}`, text: first, receipt: true })
        else if (change !== undefined) items.push({ _tag: 'Notice', key, text: ModelChanges.describe(change) })
      }
      if (part._tag === 'Extension' && part.kind === cutOffPartKind) items.push({ _tag: 'Notice', key, text: cutOffLine })
      if (part._tag === 'Extension' && part.kind === remoteStallPartKind) {
        const stall = RemoteStalls.decode(part.data)
        if (stall !== undefined) items.push({ _tag: 'Notice', key, text: RemoteStalls.describe(stall) })
      }
      if (part._tag === 'Extension' && part.kind === interruptPartKind) {
        const interrupt = Interrupts.decode(part.data)
        // The page is the surface this reader stops turns from: a stop from another one names that one, never "you".
        if (interrupt !== undefined)
          items.push({
            _tag: 'Notice',
            key,
            text: Interrupts.describe(interrupt, { me: input.me, channel: 'web', nameOf: id => nameOf(id, input.names) }),
          })
      }
    })
  }

  // The last turn is finished unless it is the one still running.
  const running = !input.busy ? '' : input.live.runId === '' ? (input.runId ?? '') : input.live.runId
  // A trailing turn nobody stamped (an external harness's step) is still the one running, so its rows stay deduped.
  if (turn !== running && turn !== '') endTurn()
  if (sharing) items.push({ _tag: 'SideStart', key: 'side-start' })
  // A human message inside a run (a steer, a request for changes) splits it into segments: its footer follows the last
  // one only, never a run still going, so the run's footer slot is drawn once per timeline.
  const lastEnd = new Map<string, number>()
  items.forEach((item, index) => {
    if (item._tag === 'TurnEnd') lastEnd.set(item.runId, index)
  })
  const shown = groupParts(
    items
      .filter((item, index) => item._tag !== 'TurnEnd' || (item.runId !== running && lastEnd.get(item.runId) === index))
      .flatMap(item => {
        // A stopped turn did not answer: it reads Stopped, never "Answered on …".
        const first = item._tag === 'TurnEnd' && !stoppedRuns.has(item.runId) ? receipts.get(item.runId) : undefined
        return first === undefined ? [item] : [first, item]
      }),
    input.partGroups,
  )
  return { rows: shown, steps, drawn, runOfItem, runSpan, running, expanded, callKey, resultOf, statusOf, sentKey, echoed, previousAt }
}

/**
 * The thread as rows to draw: user bubbles, assistant prose, one row per tool call with its result folded in, and the
 * running step's streamed text and calls until its message is posted. Seq numbers, step stamps and ids stay out, except
 * in a row's key, which names the call's step so live and posted rows are one row (`toolKey`). `posted` is the half the
 * messages draw, from a caller that kept it for these same inputs.
 */
export const timelineItems = (input: TimelineInput, posted: PostedRows = postedRows(input)): ReadonlyArray<Item> => {
  const { drawn, runOfItem, runSpan, running, expanded, callKey, resultOf, statusOf, sentKey, echoed, previousAt } = posted
  const sending = input.sending
  // A copy: the kept half stays as it was for the next streamed word.
  const shown: Array<Item> = [...posted.rows]
  const stored = sending?.seq !== undefined && (input.messages.at(-1)?.seq ?? 0) >= sending.seq
  const pending = sending !== undefined && !echoed && !stored
  // Above the streamed steps: this page's last send started the turn they are of.
  if (pending) {
    if (shown.at(-1)?._tag !== 'SideStart') shown.push({ _tag: 'Divider', key: `divider:${sentKey}`, at: 0, after: previousAt })
    shown.push({
      _tag: 'User',
      key: sentKey,
      messageId: '',
      author: undefined,
      authorName: undefined,
      text: sending.text,
      steer: undefined,
      files: sending.files.map(file => {
        const ref = { uri: file.dataUrl, name: file.name, mediaType: file.mediaType, size: undefined }
        return file.imageRef === undefined ? ref : { ...ref, imageRef: file.imageRef }
      }),
      quotes: [],
      at: 0,
      pending: true,
      ...(sending.posted === true ? { posted: true } : sending.press === undefined ? {} : { press: sending.press }),
    })
  }
  for (const step of [...(input.unposted ?? []), input.live]) {
    if (step.runId === '' || posted.steps.has(stepKey(step))) continue
    if (step.text !== '')
      shown.push({
        _tag: 'Prose',
        // One row per step, so a step that is over keeps the row it streamed in.
        key: `live:${step.runId}:${step.step}`,
        messageId: '',
        author: undefined,
        authorName: undefined,
        text: step.text,
        live: true,
        ...(step === input.live ? {} : { over: true }),
        at: 0,
        media: {},
        unshown: {},
        sizes: {},
      })
    for (const call of step.calls)
      if (!drawn.has(callKey(step, call.callId)) && !drawn.has(call.callId))
        shown.push({
          _tag: 'Tool',
          key: toolKey(step, call.callId, `live:${call.callId}`),
          callId: call.callId,
          tool: call.operationId,
          input: call.input,
          result: resultOf(callKey(step, call.callId), call.callId, step.runId)?.answer,
          status: statusOf(callKey(step, call.callId), call.callId, step.runId),
          at: 0,
        })
  }
  // What the running turn is in the middle of, read before the Working line joins the rows (it is no call of its own): a
  // queued steer names it, and the Working line names it too once it has run a while.
  const inFlight = callInFlight(shown)
  // A turn parked on a person does no work: the approval card is the one signal, not a "Working" clock beside it.
  // A bare "Working" line with no clock and no thinking is the empty placeholder (owner 2026-12-15): it goes, the
  // composer's spinner and Stop already say the turn runs.
  const inLine = input.inLine ?? ''
  const place = input.place ?? null
  if (input.busy && inLine !== '')
    shown.push({ _tag: 'Working', key: 'working', since: 0, thought: '', runId: running, inLine, ...(place === null ? {} : { place }) })
  else if (input.busy && (!pending || sending.posted === true) && input.waiting !== true && !TimelineRead.parked(input.toolStatus)) {
    const since = TimelineRead.workingSince({ messages: input.messages, runId: running })
    const thought = lastLine(input.live.reasoning ?? '')
    if (since > 0 || thought !== '')
      shown.push({ _tag: 'Working', key: 'working', since, thought, runId: running, ...(inFlight === undefined ? {} : { tool: inFlight }) })
  } else if (!input.busy && !pending && input.subagentSince !== undefined)
    shown.push({ _tag: 'Working', key: 'working', since: input.subagentSince, thought: '', runId: '' })
  const pinned = input.pinned ?? (() => false)
  const grouped = groupCalls({
    items: foldWork({
      items: waitingTogether(withWaits(shown, inFlight)),
      runOfItem,
      runSpan,
      running,
      expanded,
      pinned,
      foldsOpen: input.foldsOpen ?? false,
      nestedSelections: input.nestedSelections,
    }),
    expanded,
    pinned,
  })
  // A "Since you left" line above nothing to read (owner 2026-12-14: a subagent's step stamps under it, then only the
  // live "Working" row) marks no news: it goes, so the reader is not sent to an empty place.
  const sinceAt = grouped.findIndex(item => item._tag === 'Since')
  const readable = sinceAt < 0 || grouped.slice(sinceAt + 1).some(item => !quietTags.has(item._tag))
  const kept = readable ? grouped : grouped.filter((_, index) => index !== sinceAt)
  const last = kept.at(-1)
  return last?._tag === 'TurnEnd' && !input.busy ? [...kept.slice(0, -1), { ...last, latest: true }] : kept
}

/** Rows that carry nothing new to read: the live clock, a turn's end, a day divider. */
const quietTags: ReadonlySet<Item['_tag']> = new Set(['Working', 'TurnEnd', 'Divider', 'Since', 'SideStart'])

/** The lines between messages: no rows of their own, so a window counts none of them. */
const ruleTags: ReadonlySet<Item['_tag']> = new Set(['Divider', 'Since', 'SideStart'])

/**
 * Runs of consecutive `Part` rows of a kind whose slot item groups them (`partGroups`) become one row: the first part,
 * every part in `parts` and the last part's time. A part of another kind, or a row between them, ends the run.
 */
const groupParts = (items: ReadonlyArray<Item>, groups: ((kind: string) => boolean) | undefined): Array<Item> => {
  if (groups === undefined) return [...items]
  const out: Array<Item> = []
  for (const item of items) {
    const last = out.at(-1)
    if (item._tag === 'Part' && groups(item.kind) && last?._tag === 'Part' && last.kind === item.kind && last.mine === item.mine) {
      const parts = [
        ...(last.parts ?? [{ messageId: last.messageId, at: last.at, data: last.data, text: last.text }]),
        { messageId: item.messageId, at: item.at, data: item.data, text: item.text },
      ]
      out[out.length - 1] = { ...last, at: item.at, parts }
    } else out.push(item)
  }
  return out
}

type ThoughtItem = Extract<Item, { readonly _tag: 'Thought' }>

/**
 * DSH's process groups: tool calls next to each other become one `Calls` row keyed by the first call, two or more, or
 * one still running. A running call joins its burst from the start (owner 2026-12-11: each call drew its own row for
 * half a second, then snapped into "Ran 5 commands"), so the row a burst draws never changes kind while it runs; its
 * head names the running call. A call waiting on a person or carrying a card stays its own row, and so ends a group; one the person opened there
 * stays its own row after they release it, until a second call joins. The Thought
 * rows before and between those calls collapse into the group (owner round 52); one after the last call is not part of
 * the run and keeps its row, and so do the thoughts of a lone call.
 */
const groupCalls = (input: {
  readonly items: ReadonlyArray<Item>
  readonly expanded: ReadonlySet<string>
  readonly pinned: (tool: string) => boolean
}): ReadonlyArray<Item> => {
  const groupable = (item: Item): item is typeof ToolItem.Type =>
    item._tag === 'Tool' && item.status !== 'approval' && item.status !== 'stopped' && !input.pinned(item.tool) && usedYesErrorOf(item) === ''
  const out: Array<Item> = []
  // The run in the order it was drawn, and the thoughts waiting for a call to follow them.
  let run: Array<typeof ToolItem.Type | ThoughtItem> = []
  let waiting: Array<ThoughtItem> = []
  const flush = () => {
    const calls = run.filter((item): item is typeof ToolItem.Type => item._tag === 'Tool')
    const [first] = calls
    const key = first === undefined ? '' : CallGroups.key(first.key)
    // The row a person opened while its call waited for them is the row they read on: released, it stays that row.
    const readAlone = first !== undefined && calls.length === 1 && input.expanded.has(first.callId) && !input.expanded.has(key)
    if (first !== undefined && (calls.length > 1 || (first.status === 'running' && !readAlone))) {
      let before = 0
      const placed = run.flatMap(item => {
        if (item._tag === 'Tool') {
          before += 1
          return []
        }
        return [{ key: item.key, text: item.text, ...cutOf(item.cut), open: item.open, before }]
      })
      const open = input.expanded.has(key) || calls.some(call => input.expanded.has(call.callId)) || placed.some(thought => thought.open)
      out.push({ _tag: 'Calls', key, open, calls, thoughts: placed })
    } else out.push(...run)
    out.push(...waiting)
    run = []
    waiting = []
  }
  for (const item of input.items) {
    if (groupable(item)) {
      run.push(...waiting, item)
      waiting = []
    } else if (item._tag === 'Thought') waiting.push(item)
    else {
      flush()
      out.push(item)
    }
  }
  flush()
  return out
}

/** A person's message after 30 minutes of quiet, on another day than the one before, or the thread's first. */
const quietMs = 30 * 60 * 1000
const needsDivider = (before: number, at: number): boolean =>
  before === 0 || at - before > quietMs || new Date(before).toDateString() !== new Date(at).toDateString()

/** The newest non-empty line of a reasoning stream, read from its end: what DSH's shimmer preview shows. */
const lastLine = (text: string): string => {
  const said = text.trimEnd()
  return said.slice(said.lastIndexOf('\n') + 1).trim()
}

/**
 * Folds each finished run's settled tool rows under one `Fold` row placed where the first of them was: the answer stays
 * in view, the work behind it is one line until opened. A call waiting on a person, and one that failed after their yes was
 * used, is never folded away.
 */
const foldWork = (input: {
  readonly items: ReadonlyArray<Item>
  readonly runOfItem: ReadonlyMap<string, string>
  readonly runSpan: ReadonlyMap<string, { readonly start: number; readonly end: number }>
  readonly running: string
  readonly expanded: ReadonlySet<string>
  readonly pinned: (tool: string) => boolean
  readonly foldsOpen: boolean
  readonly nestedSelections: ReadonlyArray<string> | undefined
}): ReadonlyArray<Item> => {
  // Claude can send a message after reporting results, then append a short tail. Keep multiline reports,
  // every block after the last tool and, even when the run ends on a tool, its last reply.
  const lastProse = new Map<string, number>()
  const lastTool = new Map<string, number>()
  for (const [index, item] of input.items.entries()) {
    const run = input.runOfItem.get(item.key)
    if (run === undefined) continue
    if (item._tag === 'Tool') lastTool.set(run, index)
    if (item._tag === 'Prose') lastProse.set(run, index)
  }
  const runOf = (item: Item, index: number): string | undefined => {
    if (
      item._tag === 'Tool' &&
      (item.status === 'approval' || item.status === 'running' || item.status === 'stopped' || input.pinned(item.tool) || usedYesErrorOf(item) !== '')
    )
      return undefined
    if (item._tag !== 'Tool' && item._tag !== 'Prose' && item._tag !== 'Thought') return undefined
    const run = input.runOfItem.get(item.key)
    if (run === undefined || run === input.running) return undefined
    if (item._tag === 'Prose') {
      const tool = lastTool.get(run)
      if (index === lastProse.get(run) || (tool !== undefined && index > tool) || item.text.trim().includes('\n')) return undefined
    }
    return run
  }
  const counts = new Map<string, { calls: number; failed: number; refused: number; tools: ReadonlyArray<string> }>()
  // The preference protects an open row when a turn finishes. An explicit bulk action can hide
  // that row without losing its selection, so reopening the turn restores the same tools and thoughts.
  const retained = input.nestedSelections === undefined ? undefined : new Set(input.nestedSelections)
  const opened = new Set<string>()
  for (const [index, item] of input.items.entries()) {
    const run = runOf(item, index)
    if (run === undefined) continue
    const count = counts.get(run) ?? { calls: 0, failed: 0, refused: 0, tools: [] }
    if (item._tag === 'Tool')
      counts.set(run, {
        calls: count.calls + 1,
        failed: count.failed + (item.status === 'failed' ? 1 : 0),
        refused: count.refused + (item.status === 'refused' ? 1 : 0),
        tools: [...count.tools, item.tool],
      })
    else counts.set(run, count)
    if (item._tag === 'Tool' && input.expanded.has(item.callId) && !retained?.has(item.callId)) opened.add(run)
    if (item._tag === 'Thought' && item.open && !retained?.has(item.key)) opened.add(run)
  }
  const placed = new Set<string>()
  return input.items.flatMap((item, index): ReadonlyArray<Item> => {
    const run = runOf(item, index)
    if (run === undefined) return [item]
    const key = `fold:${run}`
    const open = input.expanded.has(key) !== input.foldsOpen || opened.has(run)
    if (placed.has(key)) return open ? [item] : []
    placed.add(key)
    const span = input.runSpan.get(run)
    const count = counts.get(run) ?? { calls: 0, failed: 0, refused: 0, tools: [] }
    const fold: Item = {
      _tag: 'Fold',
      key,
      runId: run,
      count: count.calls,
      failed: count.failed,
      refused: count.refused,
      tools: count.tools,
      ms: span === undefined ? 0 : Math.max(0, span.end - span.start),
      end: span?.end ?? 0,
      open,
    }
    return open ? [fold, item] : [fold]
  })
}

/** Rows a thread draws at first; nearing the top adds as many again. */
export const timelinePage = 80
/**
 * The last `shown` rows (the live step included, it is last) and how many earlier ones are hidden. A divider is not a
 * row of its own: it rides with the message after it, so a page of 80 messages stays 80 rows.
 */
export const windowItems = (options: { readonly items: ReadonlyArray<Item>; readonly shown: number }) => {
  const rows = options.items.filter(item => !ruleTags.has(item._tag)).length
  const hidden = Math.max(0, rows - options.shown)
  let skipped = 0
  let start = 0
  while (start < options.items.length && skipped < hidden) {
    if (!ruleTags.has(options.items[start]?._tag ?? 'Divider')) skipped += 1
    start += 1
  }
  return { items: options.items.slice(start), earlier: hidden }
}

/** The first line that carries words, whitespace folded: what a failed call's error reads as inline. */
const firstNonEmptyLine = (text: string): string =>
  text
    .split('\n')
    .map(line => line.replaceAll(/\s+/gu, ' ').trim())
    .find(line => line !== '') ?? ''

/**
 * A failed tool answer's short error in one line: the message a structured error carries, its nested error, a
 * command's first stderr line, else its stdout, else its non-zero exit code. Never a stack or a whole output.
 */
const errorLineOf = (output: Json | undefined, depth = 0): string => {
  if (depth > 4 || output === undefined || output === null) return ''
  if (typeof output === 'string') return firstNonEmptyLine(output)
  if (typeof output === 'number' || typeof output === 'boolean') return ''
  if (Array.isArray(output)) {
    for (const entry of output) {
      const found = errorLineOf(entry, depth + 1)
      if (found !== '') return found
    }
    return ''
  }
  // SAFETY: `output` is decoded Json, and the checks above left only a JSON object here, so its own property is Json or undefined.
  const pick = (key: string): Json | undefined => Object.getOwnPropertyDescriptor(output, key)?.value as Json | undefined
  for (const key of ['message', 'reason', 'error', 'detail', 'hint']) {
    const found = errorLineOf(pick(key), depth + 1)
    if (found !== '') return found
  }
  const stderr: Json | undefined = pick('stderr')
  if (typeof stderr === 'string') {
    const line = firstNonEmptyLine(stderr)
    if (line !== '') return line
  }
  for (const key of ['stdout', 'output', 'text']) {
    const found = errorLineOf(pick(key), depth + 1)
    if (found !== '') return found
  }
  const exitCode: Json | undefined = pick('exitCode')
  if (typeof exitCode === 'number' && exitCode !== 0) return `exit ${String(exitCode)}`
  const tag: Json | undefined = pick('_tag')
  return typeof tag === 'string' ? tag : ''
}

/** The whole error of a change that failed after a person's yes was used, `''` for every other call. */
const usedYesErrorOf = (item: typeof ToolItem.Type): string => {
  if (item.status !== 'failed') return ''
  const line = errorLineOf(item.result?.output)
  return line.includes(usedYes) ? line : ''
}

/** A failed call's error, clipped to one short inline line. */
const shortErrorOf = (output: Json | undefined): string => {
  const line = errorLineOf(output)
  return line.length > 120 ? `${line.slice(0, 119)}…` : line
}

/**
 * The stored images a tool's result holds, `{ type: 'image', uri: 'artifact:…' }` anywhere in it (the artifacts plugin
 * keeps a tool's inline images that way: Claude Code's Read on a PNG, an MCP screenshot), in order, once each.
 */
/** A stored image a tool answered with, and its pixel size when the artifacts plugin read one. */
export interface ToolImage {
  readonly uri: string
  readonly width: number | null
  readonly height: number | null
}

const toolImagesOf = (output: Json, depth = 0): ReadonlyArray<ToolImage> => {
  if (depth > 6 || typeof output !== 'object' || output === null) return []
  if ('uri' in output && output['type'] === 'image' && typeof output['uri'] === 'string' && output['uri'].startsWith('artifact:')) {
    const width = 'width' in output && typeof output['width'] === 'number' ? output['width'] : null
    const height = 'height' in output && typeof output['height'] === 'number' ? output['height'] : null
    return [{ uri: output['uri'], width, height }]
  }
  const children: ReadonlyArray<Json> = Object.values(output)
  const found = children.flatMap(value => toolImagesOf(value, depth + 1))
  return found.filter((image, index) => found.findIndex(other => other.uri === image.uri) === index)
}

/** The conversation of each list of rows still held (`TimelineRead.conversation`). */
const conversations = new WeakMap<ReadonlyArray<Item>, ReadonlyArray<Item>>()

export class TimelineRead {
  static readonly kernelTool = ToolNames.kernel
  static readonly toolImages = (output: Json): ReadonlyArray<ToolImage> => toolImagesOf(output)
  static readonly usedYesError = usedYesErrorOf
  static readonly shortError = (output: Json | undefined): string => shortErrorOf(output)
  static readonly unshown = unshownOf
  static readonly isNoFile = isNoFile
  /** The call the running turn is in, or the one it is parked on (`SteerWait`). */
  static readonly inFlight = callInFlight
  /** Whether a human message is this page's own send coming back (`TimelineInput.sending`). */
  static readonly echoesSend = echoesSend
  /** The half of a timeline its posted messages draw, for a caller that keeps it while a step streams (`timelineItems`). */
  static readonly posted = postedRows
  /** The run and step a posted message is of, if it says so. */
  static readonly stampOf = stampOf
  /** A message posted at `at` after one posted at `before` (`0`: none) opens with a date line. */
  static readonly divides = (before: number, at: number): boolean => needsDivider(before, at)
  /** The turn waits on a person and on nothing else: a call is parked on an approval and none runs. */
  static readonly parked = (toolStatus: TimelineInput['toolStatus']): boolean => {
    const statuses = Object.values(toolStatus)
    return statuses.includes('approval') && !statuses.includes('running')
  }

  /**
   * The conversation alone (the rail's "User/Agent messages"): the person's messages and each agent turn's final answer,
   * its last prose before the turn ends, with the day lines, "Since you left" and the running turn. Tool calls, folds,
   * thoughts, notices and trigger rows are the work between them, so they drop out. The same rows give the same list: the
   * timeline redraws when its list changes, so a new one per draw redrew it for every key typed in the composer.
   */
  static readonly conversation = (items: ReadonlyArray<Item>): ReadonlyArray<Item> => {
    const known = conversations.get(items)
    if (known !== undefined) return known
    const kept: Array<Item> = []
    let answer: Item | undefined
    const closeTurn = () => {
      if (answer !== undefined) kept.push(answer)
      answer = undefined
    }
    for (const item of items) {
      if (item._tag === 'Prose') answer = item
      else if (item._tag === 'TurnEnd') {
        closeTurn()
        kept.push(item)
      } else if (item._tag === 'User' || ruleTags.has(item._tag) || item._tag === 'Working') {
        closeTurn()
        kept.push(item)
      }
    }
    closeTurn()
    conversations.set(items, kept)
    return kept
  }

  /**
   * When the running turn started, as every Working clock reads it (the timeline's "Working for 6s" and the composer
   * stack's Working row). The new run can arrive before its prompt: never reach past another run's answer.
   */
  static readonly workingSince = ({ messages, runId }: { readonly messages: ReadonlyArray<ThreadMessage>; readonly runId: string }): number => {
    if (runId === '') return 0
    const latest = messages.findLast(message => {
      if (message.author.kind === 'human') return true
      const stamp = stampOf(message)
      return stamp !== undefined && stamp.runId !== runId
    })
    return latest?.author.kind === 'human' ? latest.at : 0
  }
}

/** The rows of consecutive tool calls (`Calls`): how one is keyed and found again. */
export class CallGroups {
  /** The `expanded` entry that keeps the group led by the row `rowKey` open. */
  static readonly key = (rowKey: string) => `calls:${rowKey}`
  /** The run a tool row or a group of them belongs to, from its key (`toolKey`); empty when its step carries no stamp. */
  static readonly runOf = (rowKey: string): string => /^(?:calls:)?tool:(.+?):\d+:/u.exec(rowKey)?.[1] ?? ''
  /** The group drawn among `items` that holds the call `callId`. */
  static readonly of = (items: ReadonlyArray<Item>, callId: string) =>
    items.find((item): item is Extract<Item, { readonly _tag: 'Calls' }> => item._tag === 'Calls' && item.calls.some(call => call.callId === callId))
}

/** A person's long message, folded to its first lines until "Show all N lines" opens it (DSH's r10-img8). */
export class MessageLines {
  /** Past this many lines a message folds. */
  static readonly fold = MailTexts.fold
  /** One source line can still wrap past the fold in a narrow pane. */
  static readonly mayWrap = (text: string) => text.length > MessageLines.fold && !text.includes('\n')
  /** The `expanded` entry that keeps the message `messageId` open. */
  static readonly key = (messageId: string) => `lines:${messageId}`
}
