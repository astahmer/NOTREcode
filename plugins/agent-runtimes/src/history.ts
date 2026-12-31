import { Kernel } from '@notrecode/kernel/kernel-service'
import {
  cutOffPartKind,
  interruptPartKind,
  type Message,
  messagesList,
  ModelChanges,
  type ModelRef,
  modelChangePartKind,
  Quotes,
  type Thread,
} from '@notrecode/threads/contracts'
import { historyHint } from '@notrecode/threads/history-hint'
import { withoutRepeats } from '@notrecode/threads/message-repeats'
import { ReasoningEffort } from '@notrecode/runtime-contracts/reasoning-effort'
import { PairedCaller } from '@notrecode/runtime-contracts/servers'
import { MessagePages } from '@notrecode/threads/message-pages'
import { Effect, Option, Schema, Stream } from 'effect'
import { sessionMarkerKind, sessionSpentKind, unreadNoticeKind } from '@notrecode/agent-runtime-contracts/ids'
import { ExternalSpent } from '@notrecode/agent-runtime-contracts/turn'
import { SessionInstructions } from './contributed-instructions.ts'

const Page = 500
const FirstNewestPage = 25
/**
 * How far back a marker is looked for before the whole thread is. A page that finds fewer markers than it asked for reads
 * every message it may, and SQLite holds the whole server meanwhile (2026-12-24, a thread of 71,695 messages with 6
 * session markers, the newest 1,141 back: 7.6 s for the page of 25, 0.05 s for 500 messages, 0.44 s for 4,000).
 */
const MarkerReaches = [500, 4_000]
const participantIdOf = (agent: string) => `agent:${agent}`

/**
 * `account` is the ai-accounts account the session was created under (a session lives in that account's CLI profile);
 * `model` and `effort` are what the session was opened with, which a CLI that takes them on a new session only keeps;
 * `instructions` is what it was told of the documents plugins contribute, absent when nothing was; `compactWindow` is the
 * compaction window a trial gave it (`claudeCompactWindowTrial`), absent when none did.
 */
const SessionData = Schema.Struct({
  agent: Schema.String,
  sessionId: Schema.String,
  account: Schema.optionalKey(Schema.NullOr(Schema.String)),
  model: Schema.optionalKey(Schema.NullOr(Schema.String)),
  effort: Schema.optionalKey(ReasoningEffort),
  instructions: Schema.optionalKey(SessionInstructions),
  compactWindow: Schema.optionalKey(Schema.Number),
  /** The output cap the session was opened with (`claudeOutputCapTrial`), kept for life. */
  outputCap: Schema.optionalKey(Schema.Number),
  /** Whether the session was opened with the claude.ai skills listed by name (`claudeAiSkillsByName`); absent when it was not, kept for life. */
  skillNamesOnly: Schema.optionalKey(Schema.Boolean),
  /** The thread whose turn opened the session: a copy of the thread holds the same marker. */
  thread: Schema.optionalKey(Schema.String),
})
const decodeSession = Schema.decodeUnknownOption(SessionData)

const SpentData = Schema.Struct({
  agent: Schema.String,
  sessionId: Schema.String,
  spent: ExternalSpent,
  /** The CLI's name for the turn that just ended, and the last seq its prompt read: where a copy can start (`forkPoint`). */
  reached: Schema.optionalKey(Schema.String),
  through: Schema.optionalKey(Schema.Number),
})
const decodeSpent = Schema.decodeUnknownOption(SpentData)

/** The last seq a message's turn read: the agent loop's step stamp (`agent.step`). */
const StepRead = Schema.Struct({ promptThrough: Schema.Number })
const decodeStepReached = Schema.decodeUnknownOption(Schema.Struct({ reached: Schema.String }))
const decodeStepRead = Schema.decodeUnknownOption(StepRead)

/** The extension a steer written into a live warm session carries (`plugin.ts`): the running turn read that message on
 * its stdin, past the prompt it started with, so it is answered input and never sent again. */
export const steeredPartKind = 'agent.steered'

const SteeredData = Schema.Struct({ runId: Schema.String })
const decodeSteered = Schema.decodeUnknownOption(SteeredData)

const isSteered = (message: Message) => message.parts.some(part => part._tag === 'Extension' && part.kind === steeredPartKind)

/**
 * The steers one run read while it ran: messages posted into its warm session's stdin after it started. The run's journal
 * records the messages it started with, not these, so a drive resumed after a restart derives them from the thread.
 */
const steeredFor = (messages: ReadonlyArray<Message>, runId: string): ReadonlyArray<string> =>
  messages.flatMap(message =>
    message.parts.some(
      part => part._tag === 'Extension' && part.kind === steeredPartKind && Option.exists(decodeSteered(part.data), data => data.runId === runId),
    )
      ? [message.id]
      : [],
  )

/**
 * How far a message of the agent answered the thread: only the prompt its step stamp says it read. A direct
 * messages.send can follow unread input, so without a valid stamp it advances nothing. A
 * person's message posted while a turn ran is past that prompt and stays pending, even under the turn's later answers
 * (owner 2026-12-11: one joined a finishing turn, another arrived while a wake run posted, and both were skipped).
 */
const answeredThrough = (message: Message): number => {
  for (const part of message.parts) {
    if (part._tag !== 'Extension' || part.kind !== 'agent.step') continue
    const stamp = decodeStepRead(part.data)
    if (stamp._tag === 'Some') return Math.min(message.seq, stamp.value.promptThrough)
  }
  return 0
}

const lineEach = (messages: ReadonlyArray<Message>, options: { readonly codeMode?: boolean } = {}) =>
  messages.flatMap(message => {
    const text = promptLine(message, true, options).join('\n\n')
    return text === '' ? [] : [{ uuid: message.id, text, pictures: storedImagesOf(message) }]
  })

/** The plan a CLI's planning tool last published: Claude Code's `TodoWrite`, Codex's `update_plan`. */
const TodoInput = Schema.Struct({ todos: Schema.Array(Schema.Struct({ content: Schema.String, status: Schema.String })) })
const PlanInput = Schema.Struct({ plan: Schema.Array(Schema.Struct({ step: Schema.String, status: Schema.String })) })
const decodeTodos = Schema.decodeUnknownOption(TodoInput)
const decodePlan = Schema.decodeUnknownOption(PlanInput)
const planMark = (status: string) => (status === 'completed' ? '[x]' : status === 'in_progress' ? '[~]' : '[ ]')

const encoder = new TextEncoder()
const decoder = new TextDecoder()
const bytesOf = (text: string) => encoder.encode(text).length

/** Text cut to `max` UTF-8 bytes, marked when cut: a character the cut split decodes to U+FFFD, which is dropped. */
const clip = (text: string, max: number) => {
  const bytes = encoder.encode(text)
  if (bytes.length <= max) return text
  return `${decoder.decode(bytes.subarray(0, max - 3)).replace(/\uFFFD$/u, '')}…`
}

/** The newest entries that fit `budget` bytes, kept in thread order. */
const newestWithin = (entries: ReadonlyArray<string>, budget: number) => {
  const kept: Array<string> = []
  let used = 0
  for (const entry of entries.toReversed()) {
    used += bytesOf(entry) + 2
    if (used > budget) break
    kept.unshift(entry)
  }
  return kept
}

/** Budgets of the continuation brief, in UTF-8 bytes: about 4k tokens in all, the size of a long message. */
const briefBudget = { plan: 3_000, requests: 5_000, answers: 6_000, unresolved: 1_000, entry: 1_500 }

/** How far back a brief looks for a plan and for calls without a result, once its requests and answers are full. */
const BriefReach = 500

/** What the agent was asked and what it answered up to `after`, one line per message, as the brief quotes them. */
const recalled = (messages: ReadonlyArray<Message>, input: { readonly after: number; readonly agent: string }) => {
  const own = participantIdOf(input.agent)
  // The agent's own answers count wherever they sit: an answer is stamped with the prompt its turn read, so it can follow
  // input the frontier has not reached.
  const earlier = withoutRepeats(messages).filter(message => message.seq <= input.after || message.author.id === own)
  const answers = earlier.filter(message => message.author.id === own && !isNoticeOnly(message))
  // A steered message is kept: the old session read it mid-turn, the new one has not. Another agent's or a peer's text is
  // named, so it never reads as the person's words.
  const requests = earlier
    .filter(message => message.author.id !== own)
    .flatMap(message => {
      const text = promptLine(message).join('\n\n')
      // An agent's text already carries its id (`promptLine`).
      const who = message.author.kind === 'human' || message.author.kind === 'agent' ? '' : `${message.author.id}: `
      return text === '' ? [] : [`[seq ${String(message.seq)}] ${who}${clip(text, briefBudget.entry)}`]
    })
  const written = answers.flatMap(message => {
    const text = message.parts.flatMap(part => (part._tag === 'Text' ? [part.text] : [])).join('\n\n')
    return text.trim() === '' ? [] : [`[seq ${String(message.seq)}] ${clip(text, briefBudget.entry)}`]
  })

  return { earlier, answers, requests, written }
}

const sizeLabel = (size: number) => (size < 1024 ? `${size} B` : size < 1024 * 1024 ? `${Math.round(size / 1024)} KB` : `${(size / 1024 / 1024).toFixed(1)} MB`)

type Attachment = Extract<Message['parts'][number], { readonly _tag: 'AttachmentRef' }>

const isImage = (part: Attachment) => part.mediaType.startsWith('image/')

/** A picture the artifact store holds: the only kind a turn can read back and hand to a CLI. */
const isStoredImage = (part: Attachment) => isImage(part) && part.uri.startsWith('artifact:')

const storedImagesOf = (message: Message) => message.parts.filter((part): part is Attachment => part._tag === 'AttachmentRef' && isStoredImage(part))

/**
 * A file that reads as text: a long paste the composer turned into a file (owner 2026-12-22: a pasted message the CLI
 * was only told it could not read), a source file, a log.
 */
const isTextual = (mediaType: string) =>
  mediaType.startsWith('text/') ||
  /^application\/(json|xml|yaml|x-yaml|toml|x-toml|javascript|typescript|x-sh|sql|csv|x-ndjson)\b/.test(mediaType) ||
  /\+(json|xml|yaml)\b/.test(mediaType)

/** How much of one text attachment a prompt carries, in characters: about 50k tokens; the CLI reads on past it. */
const inlineTextLimit = 200_000

const ArtifactText = Schema.Struct({ text: Schema.NullOr(Schema.String), truncated: Schema.optionalKey(Schema.Boolean) })
const decodeArtifactText = Schema.decodeUnknownOption(ArtifactText)

/**
 * What the CLI is told about one attachment. A picture this turn hands the CLI is only named; one it cannot take is
 * named with `vision_look` (the `vision.look` operation as a tool), which describes it for a text-only reader; any other
 * file says it was not passed.
 */
const attachmentLine = (part: Attachment, images: boolean, options: { readonly codeMode?: boolean } = {}) => {
  const reference = part.imageRef === undefined ? '' : `${part.imageRef}: `
  const label = `${reference}${part.name ?? part.uri} (${part.mediaType}${part.size === undefined ? '' : `, ${sizeLabel(part.size)}`})`
  if (isStoredImage(part) && images) return `[image ${label}: attached to this message]`
  const instead = isImage(part)
    ? options.codeMode === true
      ? `inside a program, call \`tools.vision.look({ image: "${part.uri}", question: "your question" })\` to have a model with vision describe it; otherwise ask the person to describe it`
      : `if your tools include notrecode's vision_look, call it with image "${part.uri}" and your question to have a model with vision describe it; otherwise ask the person to describe it`
    : 'ask the person to describe it or to switch the thread to a notrecode model that reads files'
  return `[attachment ${label}, ${part.uri}: this agent CLI reads text only, so the file is not passed to this runtime; ${instead}]`
}

/** Says why the thread's input waits (`UnreadNotice`), in words for the person: no agent answers it or is answered by it. */
const isUnreadNotice = (message: Message): boolean => message.parts.some(part => part._tag === 'Extension' && part.kind === unreadNoticeKind)

/**
 * A message as the CLI reads it. Its text, and one line per attachment, so a file is named with what to do instead of
 * vanishing, and a message of screenshots alone is still input the CLI answers. `images` is whether this turn hands the
 * CLI the pictures themselves.
 */
const promptLine = (message: Message, images = false, options: { readonly codeMode?: boolean } = {}) => {
  if (isUnreadNotice(message)) return []
  const lines = message.parts.flatMap(part => {
    if (part._tag === 'AttachmentRef') return [attachmentLine(part, images, options)]
    if (part._tag !== 'Text') return []
    if (message.author.kind === 'agent') return [`[${message.author.id}] ${part.text}`]
    return [part.text]
  })
  // A person answering a question by quoting it says most of the answer in the comments (owner 2026-12-11: "resume"
  // carried two answered questions the CLI never read).
  const quotes = Quotes.of(message.parts)
  return quotes.length === 0 ? lines : [...lines, Quotes.prompt(quotes)]
}

/**
 * A message that only records a CLI session, who stopped the turn or why input waits is not an
 * answer to the thread, so it neither consumes the prompt before it nor marks where this runtime's own writing began.
 */
const isNoticeOnly = (message: Message): boolean =>
  isUnreadNotice(message) ||
  (message.parts.length > 0 &&
    message.parts.every(
      part =>
        part._tag === 'Extension' &&
        (part.kind === sessionMarkerKind || part.kind === sessionSpentKind || part.kind === interruptPartKind || part.kind === cutOffPartKind),
    ))

/**
 * Which of a thread's messages a read visits: those past `after`, without the ones the agent `notBy` wrote itself. `why`
 * is what needs them, in the person's words: a trace of a slow whole-thread read names its reader by it.
 */
interface HistoryRange {
  readonly threadId: string
  readonly why: string
  readonly after?: number
  readonly notBy?: string
}

/**
 * The thread as the external runtime reads it: the CLI's own session marker, the seq its last turn answered, the
 * pending prompt and the highest seq this turn may read. Separated from the run body so both the start path (which
 * decides whether there is anything to run) and the journaled body apply the same rules.
 */
export class ExternalThreadHistory {
  static readonly participantIdOf = participantIdOf
  /** Visits the thread's messages past `after` (all of them without it) a page at a time, holding no more than one page. */
  static readonly each = (input: HistoryRange & { readonly visit: (message: Message) => void }) =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      yield* MessagePages.each(page => kernel.invoke(messagesList, page), {
        query: {
          thread: input.threadId,
          limit: Page,
          ...(input.notBy === undefined ? {} : { notBy: participantIdOf(input.notBy) }),
        },
        after: input.after,
        why: input.why,
      }).pipe(Stream.runForEach(page => Effect.sync(() => page.messages.forEach(message => input.visit(message)))))
    })

  /** The thread's messages past `after`, or all of them without it. */
  static readonly since = (input: HistoryRange) =>
    Effect.gen(function* () {
      const all: Array<Message> = []
      yield* ExternalThreadHistory.each({ ...input, visit: message => all.push(message) })

      return all
    })

  /**
   * Whether someone may have posted input past `through` (the prompt a settled turn read). Reads only what others than the
   * agent wrote after it: a recovery pass asks this of up to 200 threads, several times a start, and a turn that wrote more
   * than a page itself left the answer open, so its thread was read back from the end, tool results whole (2026-12-24: 64 of
   * 170 threads, 17 with this filter). True when unsure (more than one page), so a caller reads the thread as before.
   */
  static readonly mayHaveInputPast = (input: { readonly threadId: string; readonly through: number; readonly agent: string }) =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const past = yield* kernel.invoke(messagesList, {
        thread: input.threadId,
        cursor: input.through,
        limit: FirstNewestPage,
        notBy: participantIdOf(input.agent),
      })

      return past.next !== null || ExternalThreadHistory.pendingThrough(past.messages, { after: input.through, agent: input.agent }) !== null
    })

  /** The thread's newest messages in seq order, read a page at a time from its end until `enough` holds for them. */
  static readonly newest = (input: { readonly threadId: string; readonly enough: (messages: ReadonlyArray<Message>) => boolean }) =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      // The frontier usually sits a few messages from the end: a small first page, growing, reads a long thread's few.
      const { messages } = yield* MessagePages.upTo(page => kernel.invoke(messagesList, page), {
        query: { thread: input.threadId, order: 'desc', limit: FirstNewestPage },
        atMost: Number.POSITIVE_INFINITY,
        enough: read => input.enough(read.toReversed()),
      })

      return messages.toReversed()
    })

  /** A missing id is an empty page too. Keep the thread order even when ids arrived out of order. */
  static readonly named = (input: { readonly threadId: string; readonly ids: ReadonlyArray<string> }) =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const pages = yield* Effect.forEach(
        [...new Set(input.ids)].filter(id => id.length > 0),
        around =>
          kernel
            .invoke(messagesList, { thread: input.threadId, around, limit: 1 })
            .pipe(Effect.map(page => page.messages.filter(message => message.id === around))),
      )

      return pages.flat().sort((left, right) => left.seq - right.seq)
    })

  /**
   * The thread's newest messages back to where its latest input begins (`lastInput`), for a retry or a fresh session that
   * sends it again. `live` drops input that no longer counts (a goal round of a goal that moved on): when it dropped the
   * input the read ended on, continue backwards from that page until a live input has its boundary.
   */
  static readonly toLastInput = <E, R>(input: {
    readonly threadId: string
    readonly agent: string
    readonly live: (messages: ReadonlyArray<Message>) => Effect.Effect<ReadonlyArray<Message>, E, R>
  }) =>
    Effect.gen(function* () {
      const holds = (messages: ReadonlyArray<Message>, oldest: number | undefined) => {
        const range = ExternalThreadHistory.lastInput(messages, input.agent)
        return oldest !== undefined && range !== null && oldest <= range.after
      }
      const read = yield* ExternalThreadHistory.newest({ threadId: input.threadId, enough: messages => holds(messages, messages[0]?.seq) })
      const messages = yield* input.live(read)
      if (messages.length === read.length || holds(messages, read[0]?.seq)) return messages
      const oldest = read[0]?.seq
      if (oldest === undefined || oldest <= 1) return messages
      const kernel = yield* Kernel
      let earlier = read
      let live = messages
      yield* MessagePages.each(page => kernel.invoke(messagesList, page), {
        query: { thread: input.threadId, order: 'desc' },
        after: oldest,
        why: 'a retry needs the previous live request when newer ones were withdrawn',
      }).pipe(
        Stream.mapEffect(page =>
          Effect.gen(function* () {
            earlier = [...page.messages.toReversed(), ...earlier]
            live = yield* input.live(earlier)

            return holds(live, earlier[0]?.seq)
          }),
        ),
        Stream.takeUntil(found => found),
        Stream.runDrain,
      )

      return live
    })

  /**
   * The first thing `pick` finds in the thread's messages carrying an extension of `kind`, read newest first through that
   * kind alone: the messages between are never loaded. Looks among the newest messages first (`MarkerReaches`), then in
   * the whole thread one marker at a time, so a rare marker does not make the page read on to the thread's start.
   */
  static readonly newestMarked = <A>(input: {
    readonly threadId: string
    readonly kind: string
    readonly pick: (messages: ReadonlyArray<Message>) => A | null
  }) =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      let after: number | undefined
      for (const within of [...MarkerReaches, undefined]) {
        const { messages } = yield* MessagePages.upTo(page => kernel.invoke(messagesList, page), {
          query: {
            thread: input.threadId,
            order: 'desc',
            limit: within === undefined ? 1 : FirstNewestPage,
            extension: input.kind,
            ...(within === undefined ? {} : { within }),
          },
          after,
          atMost: Number.POSITIVE_INFINITY,
          enough: read => input.pick(read.toReversed()) !== null,
        })
        const found = input.pick(messages.toReversed())
        if (found !== null) return found
        // The next reach starts below what this one read.
        after = messages.at(-1)?.seq ?? after
      }

      return null
    })

  /** The agent's latest stored session (`session`): from `read`, the thread's newest messages, else by its marker alone. */
  static readonly latestSession = (input: { readonly threadId: string; readonly read: ReadonlyArray<Message>; readonly agent: string }) => {
    const near = ExternalThreadHistory.session(input.read, input.agent)
    return near === null
      ? ExternalThreadHistory.newestMarked({
          threadId: input.threadId,
          kind: sessionMarkerKind,
          pick: messages => ExternalThreadHistory.session(messages, input.agent),
        })
      : Effect.succeed(near)
  }

  /** What the session last recorded spending (`spent`): from `read`, the thread's newest messages, else by its marker alone. */
  static readonly latestSpent = (input: {
    readonly threadId: string
    readonly read: ReadonlyArray<Message>
    readonly agent: string
    readonly sessionId: string
  }) => {
    const near = ExternalThreadHistory.spent(input.read, input.agent, input.sessionId)
    return near === null
      ? ExternalThreadHistory.newestMarked({
          threadId: input.threadId,
          kind: sessionSpentKind,
          pick: messages => ExternalThreadHistory.spent(messages, input.agent, input.sessionId),
        })
      : Effect.succeed(near)
  }

  /**
   * The thread's messages that settle what the agent has not answered: its newest ones back to one of its answers, and
   * what others wrote before those, past that answer's prompt (and past `below`). The agent's own messages between are
   * left out: a turn writes hundreds, each start read them all back, and 60 turns read 13.8 MB for the 0.13 MB their
   * prompts held (2026-12-24). They matter only behind input that may still wait, which one of them may have answered; an
   * answer counts at most through its own seq, so then the thread is read whole from that input on.
   */
  static readonly toFrontier = (input: { readonly threadId: string; readonly agent: string; readonly below?: number }) =>
    Effect.gen(function* () {
      const { threadId, agent } = input
      const newest = yield* ExternalThreadHistory.newest({ threadId, enough: read => ExternalThreadHistory.lastOwnSeq(read, agent) > 0 })
      const after = Math.min(ExternalThreadHistory.lastOwnSeq(newest, agent), input.below ?? Number.POSITIVE_INFINITY)
      const oldest = newest[0]?.seq
      if (oldest === undefined || oldest <= after + 1) return newest
      const before = (messages: ReadonlyArray<Message>, seq: number) => messages.filter(message => message.seq < seq)
      const others = before(
        yield* ExternalThreadHistory.since({ threadId, after, notBy: agent, why: 'a turn looks for input others left before its newest page' }),
        oldest,
      )
      const waiting = ExternalThreadHistory.pending(others, { after, through: oldest, agent }).find(message => promptLine(message).length > 0)
      if (waiting === undefined) return [...others, ...newest]
      const whole = before(
        yield* ExternalThreadHistory.since({ threadId, after: waiting.seq - 1, why: 'a turn reads the thread from the input that may still wait' }),
        oldest,
      )

      return [...before(others, waiting.seq), ...whole, ...newest]
    })

  /**
   * The model the thread last recorded a change to; null when it recorded none. Read through the changes alone, which have
   * their own index: most threads change model once, in their first answer, so a read from the end loaded the whole thread.
   */
  static readonly lastModel = (threadId: string) =>
    ExternalThreadHistory.newestMarked<ModelRef>({
      threadId,
      kind: modelChangePartKind,
      pick: messages => ModelChanges.changesOf(messages).at(-1)?.to ?? null,
    })

  /**
   * Highest seq the agent answered: everything after it is input this turn has not answered. A turn that failed on its
   * CLI's report alone posts the session marker and no answer, so a marker-only message leaves the frontier where it was
   * and the prompt it never answered stays pending; an answer counts only as far as its turn's prompt read.
   */
  static readonly lastOwnSeq = (messages: ReadonlyArray<Message>, agent: string): number =>
    messages.reduce((highest, message) => {
      if (message.author.kind !== 'agent' || message.author.id !== participantIdOf(agent)) return highest
      if (isNoticeOnly(message)) return highest
      return Math.max(highest, answeredThrough(message))
    }, 0)

  /**
   * Highest seq another agent answered: the input before it was read by the agent the thread moved on to. An agent that
   * writes from a paired server answers nothing here: its message is input.
   */
  static readonly lastOtherAnswerSeq = (messages: ReadonlyArray<Message>, agent: string): number =>
    messages.reduce(
      (highest, message) =>
        message.author.kind !== 'agent' || message.author.id === participantIdOf(agent) || PairedCaller.is(message.author.id) || isNoticeOnly(message)
          ? highest
          : Math.max(highest, message.seq),
      0,
    )

  /**
   * The CLI session stored by an earlier turn of the same agent: the account it ran as, and the model and the reasoning
   * effort it was opened with (null when that turn selected none), and the contributed instructions it was told; or null.
   */
  static readonly session = (
    messages: ReadonlyArray<Message>,
    agent: string,
  ): {
    readonly sessionId: string
    readonly account: string | null
    readonly model: string | null
    readonly effort: ReasoningEffort | null
    readonly instructions: SessionInstructions | null
    readonly compactWindow: number | null
    readonly outputCap: number | null
    /** Whether it was opened with the skills listed by name; false on a marker older than that field. */
    readonly skillNamesOnly: boolean
    /** The thread that opened it (null on a marker older than that field), and where its marker sits in this one. */
    readonly thread: string | null
    readonly seq: number
    readonly at: number
  } | null => {
    for (let index = messages.length - 1; index >= 0; index--) {
      const message = messages[index]
      if (message === undefined || message.author.kind !== 'agent' || message.author.id !== participantIdOf(agent)) continue
      for (const part of message.parts) {
        if (part._tag !== 'Extension' || part.kind !== sessionMarkerKind) continue
        const decoded = decodeSession(part.data)
        if (decoded._tag === 'Some' && decoded.value.agent === agent)
          return {
            sessionId: decoded.value.sessionId,
            account: decoded.value.account ?? null,
            model: decoded.value.model ?? null,
            effort: decoded.value.effort ?? null,
            instructions: decoded.value.instructions ?? null,
            compactWindow: decoded.value.compactWindow ?? null,
            outputCap: decoded.value.outputCap ?? null,
            skillNamesOnly: decoded.value.skillNamesOnly === true,
            thread: decoded.value.thread ?? null,
            seq: message.seq,
            at: message.at,
          }
      }
    }
    return null
  }

  /**
   * Whether a stored session belongs to the thread this one was copied from (a fork, an import): resumed as it is, this
   * thread's turns would be written into the other thread's conversation. A marker that names no thread is older than the
   * field: it was copied when it is older than the thread itself (all that tells once the origin is forgotten), when it is
   * not past the fork point, or when it was written before the import's export.
   */
  static readonly isInherited = (
    session: { readonly thread: string | null; readonly seq: number; readonly at: number },
    thread: Pick<Thread, 'id' | 'createdAt' | 'forkedFrom' | 'importedFrom'>,
  ): boolean =>
    session.thread === null
      ? session.at < thread.createdAt ||
        (thread.forkedFrom !== null && session.seq <= thread.forkedFrom.seq) ||
        (thread.importedFrom !== null && session.at <= thread.importedFrom.exportedAt)
      : session.thread !== thread.id

  /**
   * Where a copy of the session is cut: the CLI's message of the last step that left no tool call open, or the last turn
   * of a CLI that names its turns (Codex). Null when nothing recorded one, or when the agent went on to a later prompt
   * since, which a session cut there would not hold.
   */
  static readonly forkPoint = (messages: ReadonlyArray<Message>, input: { readonly agent: string; readonly marker: number }): string | null => {
    for (const message of messages.toReversed()) {
      if (message.seq <= input.marker) return null
      if (message.author.kind !== 'agent' || message.author.id !== participantIdOf(input.agent)) continue
      const point = message.parts.flatMap((part): ReadonlyArray<{ readonly at: string; readonly through: number }> => {
        if (part._tag !== 'Extension') return []
        if (part.kind === 'agent.step')
          return Option.toArray(decodeStepReached(part.data)).map(step => ({ at: step.reached, through: answeredThrough(message) }))
        const ended = part.kind === sessionSpentKind ? Option.getOrUndefined(decodeSpent(part.data)) : undefined
        return ended?.reached === undefined || ended.through === undefined ? [] : [{ at: ended.reached, through: ended.through }]
      })[0]
      if (point !== undefined) return point.through < ExternalThreadHistory.lastOwnSeq(messages, input.agent) ? null : point.at
    }
    return null
  }

  /** What a CLI session had spent when the agent's latest turn on it ended (`sessionSpentKind`), or null. */
  static readonly spent = (messages: ReadonlyArray<Message>, agent: string, sessionId: string): ExternalSpent | null => {
    for (let index = messages.length - 1; index >= 0; index--) {
      const message = messages[index]
      if (message === undefined || message.author.kind !== 'agent' || message.author.id !== participantIdOf(agent)) continue
      for (const part of message.parts) {
        if (part._tag !== 'Extension' || part.kind !== sessionSpentKind) continue
        const decoded = decodeSpent(part.data)
        if (decoded._tag === 'Some' && decoded.value.agent === agent && decoded.value.sessionId === sessionId) return decoded.value.spent
      }
    }
    return null
  }

  /** Highest seq of pending text, or null when nothing waits. */
  static readonly pendingThrough = (messages: ReadonlyArray<Message>, input: { readonly after: number; readonly agent: string }): number | null => {
    let highest: number | null = null
    for (const message of messages) {
      if (message.seq <= input.after || message.author.id === participantIdOf(input.agent) || isSteered(message) || promptLine(message).length === 0) continue
      highest = highest === null ? message.seq : Math.max(highest, message.seq)
    }
    return highest
  }

  /**
   * The range of the latest input, answered or not: from the agent's last writing before it, through the last message
   * with prompt text. What a fresh session sends again when nothing is pending (a turn that failed after it answered
   * part of it, or whose delivery is uncertain), or null on a thread with no input at all.
   */
  static readonly lastInput = (messages: ReadonlyArray<Message>, agent: string): { readonly after: number; readonly through: number } | null => {
    const through = ExternalThreadHistory.pendingThrough(messages, { after: 0, agent })
    if (through === null) return null
    const before = messages.filter(message => message.seq < through)
    return { after: ExternalThreadHistory.lastOwnSeq(before, agent), through }
  }

  /** The user input this turn sends: messages after `after` and up to `through`, never the agent's own writing or a notice that input waits. */
  static readonly pending = (messages: ReadonlyArray<Message>, input: { readonly after: number; readonly through: number; readonly agent: string }) =>
    withoutRepeats(messages).filter(
      message =>
        message.seq > input.after &&
        message.seq <= input.through &&
        message.author.id !== participantIdOf(input.agent) &&
        !isSteered(message) &&
        !isUnreadNotice(message),
    )

  /**
   * The messages with each stored text attachment's content in its place, so a text-only CLI reads a long paste or a
   * text file instead of being told it was not passed. `read` is `artifacts.get` with `include: "text"` for one id. An
   * attachment that cannot be read stays an attachment line; one past `inlineTextLimit` says where to read on.
   */
  static readonly withTexts = <E, R>(messages: ReadonlyArray<Message>, read: (id: string, maxChars: number) => Effect.Effect<unknown, E, R>) =>
    Effect.forEach(messages, message => {
      if (!message.parts.some(part => part._tag === 'AttachmentRef' && isTextual(part.mediaType) && part.uri.startsWith('artifact:')))
        return Effect.succeed(message)
      return ExternalThreadHistory.withAttachmentTexts(message.parts, read).pipe(Effect.map((parts): Message => ({ ...message, parts })))
    })

  static readonly attachmentLine = attachmentLine
  static readonly withAttachmentTexts = <E, R>(parts: Message['parts'], read: (id: string, maxChars: number) => Effect.Effect<unknown, E, R>) =>
    Effect.forEach(parts, part => {
      if (part._tag !== 'AttachmentRef' || !isTextual(part.mediaType) || !part.uri.startsWith('artifact:')) return Effect.succeed(part)
      const id = part.uri.slice('artifact:'.length)
      return read(id, inlineTextLimit).pipe(
        Effect.map((answer): Message['parts'][number] => {
          const stored = decodeArtifactText(answer)
          if (Option.isNone(stored) || stored.value.text === null) return part
          const label = `${part.name ?? part.uri} (${part.mediaType}${part.size === undefined ? '' : `, ${sizeLabel(part.size)}`})`
          const clipped =
            stored.value.truncated === true
              ? `\n[clipped at ${inlineTextLimit} characters; read on with artifacts.get {"id":"${id}","include":"text","offset":${inlineTextLimit}} (inside a program: tools.artifacts.get({ id: "${id}", include: "text", offset: ${inlineTextLimit} }))]`
              : ''
          const text = `[attachment ${label}, ${part.uri}: its text follows]\n<attachment name="${part.name ?? id}">\n${stored.value.text}\n</attachment>${clipped}`
          return { _tag: 'Text', text }
        }),
        Effect.orElseSucceed(() => part),
      )
    })

  /** The prompt text; `images` is whether the CLI receives the pending pictures themselves (`imagesOf`). */
  static readonly promptOf = (
    messages: ReadonlyArray<Message>,
    input: { readonly after: number; readonly through: number; readonly agent: string; readonly images?: boolean; readonly codeMode?: boolean },
  ) =>
    ExternalThreadHistory.pending(messages, input)
      .flatMap(message => promptLine(message, input.images, input))
      .join('\n\n')

  /** One message as a steer line: its text and attachment lines, joined as the prompt joins them. */
  static readonly steerLine = (message: Message, images: boolean, options: { readonly codeMode?: boolean } = {}) =>
    promptLine(message, images, options).join('\n\n')

  /**
   * The pending messages one by one, each with its id: a warm session takes each as its own stream-json line named by
   * that id, so its result says which messages it answered and a resumed session skips one it already had. Each line
   * names its own pictures (`imagesOf`), so the picture its text names travels on that line.
   */
  static readonly linesOf = (
    messages: ReadonlyArray<Message>,
    input: { readonly after: number; readonly through: number; readonly agent: string; readonly codeMode?: boolean },
  ) => lineEach(ExternalThreadHistory.pending(messages, input), input)

  /** The lines of the messages named, steers included: what a turn whose CLI ended by itself still has to answer. */
  static readonly linesNamed = (input: { readonly threadId: string; readonly ids: ReadonlyArray<string>; readonly codeMode?: boolean }) =>
    Effect.map(ExternalThreadHistory.named(input), messages => lineEach(messages, input))

  /** The steers one running turn read (`steeredFor`): the messages a drive resumed from its keeper also waits to answer. */
  static readonly steeredFor = steeredFor

  /**
   * The newest messages `continuationOf` needs: read back until the requests and the answers it quotes fill their budgets
   * and `BriefReach` messages were looked through for a plan. Until 2026-12-24 a brief of 16 KB read the whole thread:
   * 139 MB and 28.6 s in one of 73,048 messages, whose last 47 filled it.
   */
  static readonly forContinuation = (input: { readonly threadId: string; readonly after: number; readonly agent: string }) =>
    ExternalThreadHistory.newest({
      threadId: input.threadId,
      enough: read => {
        if (read.length < BriefReach) return false
        const { requests, written } = recalled(read, input)
        return newestWithin(requests, briefBudget.requests).length < requests.length && newestWithin(written, briefBudget.answers).length < written.length
      },
    })

  /**
   * What a fresh CLI session is told about the thread it continues, or null when the agent never answered in it. A
   * session that cannot be resumed (another account it could not be carried to, a lost session file, a fresh session
   * asked for) knew nothing before but the pending messages (owner 2026-12-11: the agent answered "resume" with no idea
   * what it was doing). Deterministic and bounded, no model call: the plan the agent last published, the person's latest
   * requests with what they quoted, the agent's latest answers, the tool calls that never got a result, and where to read
   * the rest. Fenced as context so the CLI never reads it as the person's words. `messages` is the thread, or its newest
   * part (`forContinuation`).
   */
  static readonly continuationOf = (
    messages: ReadonlyArray<Message>,
    input: {
      readonly after: number
      readonly agent: string
      readonly threadId: string
      readonly cause: string
      /**
       * How the session can read the rest: notrecode's tools (its MCP gateway), the `notre` CLI on this machine, or neither (a
       * worker, whose home holds no copy of the thread). `codeMode`: the gateway lists only `codemode.run`, so calls are
       * written `tools.<namespace>.<name>` inside a program.
       */
      readonly reach: 'tools' | 'cli' | 'none'
      readonly codeMode?: boolean
    },
  ): string | null => {
    const { earlier, answers, requests, written } = recalled(messages, input)
    if (answers.length === 0) return null
    const calls = earlier.flatMap(message => message.parts.flatMap(part => (part._tag === 'ToolCall' ? [{ part, seq: message.seq }] : [])))
    const results = new Set(earlier.flatMap(message => message.parts.flatMap(part => (part._tag === 'ToolResult' ? [part.callId] : []))))
    const planCall = calls.findLast(call => call.part.tool === 'TodoWrite' || call.part.tool === 'update_plan')
    const plan =
      planCall === undefined
        ? []
        : [
            ...Option.match(decodeTodos(planCall.part.input), {
              onNone: () => [],
              onSome: value => value.todos.map(todo => `- ${planMark(todo.status)} ${todo.content}`),
            }),
            ...Option.match(decodePlan(planCall.part.input), {
              onNone: () => [],
              onSome: value => value.plan.map(step => `- ${planMark(step.status)} ${step.step}`),
            }),
          ]
    const unresolved = calls.filter(call => !results.has(call.part.callId)).map(call => `- [seq ${String(call.seq)}] ${call.part.tool}`)
    const section = (title: string, lines: ReadonlyArray<string>) => (lines.length === 0 ? [] : ['', `## ${title}`, '', ...lines])
    /** Whole messages, a blank line apart. */
    const spaced = (lines: ReadonlyArray<string>) => lines.flatMap((line, index) => (index === 0 ? [line] : ['', line]))
    const keptRequests = newestWithin(requests, briefBudget.requests)
    const keptAnswers = newestWithin(written, briefBudget.answers)
    // The cursor is exclusive: the oldest seq shown here pages through everything older than this brief.
    const oldestShown = Math.min(input.after + 1, ...[...keptRequests, ...keptAnswers].map(line => Number(/^\[seq (\d+)\]/u.exec(line)?.[1] ?? input.after)))
    const reading =
      input.reach === 'tools'
        ? input.codeMode === true
          ? `Read older messages in a program with \`tools.messages.list({ thread: "${input.threadId}", order: "desc", cursor: ${String(oldestShown)}, limit: 100, view: "text" })\` for the 100 before this brief. ${historyHint(input.threadId, { codeMode: true })}`
          : `Read older messages with the NOTREcode \`messages_list\` tool, e.g. { "thread": "${input.threadId}", "order": "desc", "cursor": ${String(oldestShown)}, "limit": 100, "view": "text" } for the 100 before this brief. ${historyHint(input.threadId)}`
        : input.reach === 'cli'
          ? `Read older messages with \`notre threads messages ${input.threadId}\`.`
          : 'Older messages stay on the machine that serves notrecode, out of reach of this session: ask the person for anything this block leaves out.'
    return [
      '<conversation-context source="notrecode">',
      `This conversation continues in a new ${input.agent} session: ${input.cause}. Your earlier session is not available here, so this block recalls the thread; it is context, not a new request.`,
      `Thread \`${input.threadId}\` holds ${String((messages[0]?.seq ?? 1) - 1 + earlier.length)} earlier message(s). ${reading}`,
      ...section(`Plan you last published (seq ${String(planCall?.seq ?? 0)})`, newestWithin(plan, briefBudget.plan)),
      ...section('Latest messages to you', spaced(keptRequests)),
      ...section('Your latest answers', spaced(keptAnswers)),
      ...section(
        'Tool calls that never got a result',
        unresolved.length === 0
          ? []
          : [
              ...newestWithin(unresolved, briefBudget.unresolved),
              'Their outcome is unknown: check the workspace (VCS status, the files they touched) before doing them again.',
            ],
      ),
      '</conversation-context>',
    ].join('\n')
  }

  /** The pictures the pending messages carry, in order: what a CLI that takes images receives beside the prompt. */
  static readonly imagesOf = (messages: ReadonlyArray<Message>, input: { readonly after: number; readonly through: number; readonly agent: string }) =>
    ExternalThreadHistory.pending(messages, input).flatMap(storedImagesOf)
}
