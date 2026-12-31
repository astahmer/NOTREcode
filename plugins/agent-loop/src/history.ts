import type { ModelMessage, ToolSpec, UserAttachment } from '@notrecode/models/contracts'
import { type Message, type MessagePart, ModelRef, Quotes } from '@notrecode/threads/contracts'
import { compactedSummaryPartKind, SummarySections } from '@notrecode/threads/contracts/compacted-summary'
import { Option, Schema } from 'effect'
import { CacheBreakSection } from './cache-break-section.ts'
import { contextInjectionRecipient, deltaOf } from './context-injection-delta.ts'
import { escapeHarnessTags } from './harness-tags.ts'
import { toolNameOf } from './tool-name.ts'

/** Extension part kinds the loop writes into its own messages. */
export const partKinds = {
  /** `{ runId, step, promptThrough }` on every message a step posts: the prompt that step saw ended at `promptThrough`. */
  step: 'agent.step',
  reasoning: 'agent.reasoning',
  /** A compaction marker: see `CompactionMarker`. */
  compaction: compactedSummaryPartKind,
} as const

/**
 * The bytes a step sent, hashed per section with `PromptPrefix.hash`: the next step compares its own request against
 * them to tell whether the provider cache served its prefix. Absent on steps recorded before this stamp.
 */
export const StepPrefix = Schema.Struct({
  tools: Schema.String,
  system: Schema.String,
  /** The hash of every message the step sent; `messages` says how many to compare. */
  history: Schema.String,
  messages: Schema.Int,
})
export type StepPrefix = typeof StepPrefix.Type

export const StepMeta = Schema.Struct({
  runId: Schema.String,
  step: Schema.Int,
  promptThrough: Schema.Int,
  /** Messages up to `promptThrough` the prompt left out: their writers may not join this turn, so the next one reads them. */
  unread: Schema.optionalKey(Schema.Array(Schema.Int)),
  /** The model that answered this step, so a page of the thread names the model without its older change part. */
  model: Schema.optionalKey(ModelRef),
  /** This step's request fingerprint; absent means unknown, so the next step records no break against it. */
  prefix: Schema.optionalKey(StepPrefix),
  /** The section that moved first since the previous stamped step, when this step's request did not extend it. */
  cacheBreak: Schema.optionalKey(CacheBreakSection),
  /** The step's stream was cut by an interrupt, a steer or a failure after some output: the text is partial. */
  interrupted: Schema.optionalKey(Schema.Boolean),
  /**
   * A CLI runtime's own context at this step (agent-runtimes): the prompt its latest request sent, and its compaction
   * window and threshold when the runtime knows them. The CLI compacts it, never this loop.
   */
  context: Schema.optionalKey(Schema.Struct({ tokens: Schema.Int, window: Schema.optionalKey(Schema.Int), compactAt: Schema.optionalKey(Schema.Int) })),
})
export type StepMeta = typeof StepMeta.Type

const ReasoningData = Schema.Struct({ text: Schema.String })

export const CompactionMarker = Schema.Struct({
  /** Replaces every message with `seq <= throughSeq` when present. */
  summary: Schema.NullOr(Schema.String),
  throughSeq: Schema.NullOr(Schema.Int),
  /** Tool-call ids whose results the prompt replaces with a placeholder. */
  pruned: Schema.Array(Schema.String),
  /** What each pruned result keeps; absent on markers written before head/tail pruning (whole result dropped). */
  kept: Schema.optionalKey(Schema.Struct({ headChars: Schema.Int, tailChars: Schema.Int })),
  /** Skills loaded before `throughSeq`, named under the summary. */
  skills: Schema.optionalKey(Schema.Array(Schema.String)),
  /**
   * The summary laid out as meeting notes (`plans/work/thread-notes-layout.md`): `plugins/threads/src/compacted-summary-contracts.ts` is the one Schema the timeline, the CLI and an agent
   * read. Absent on a marker written before sections, and on a summary
   * whose answer named no heading: both draw as the one line they always did.
   */
  sections: Schema.optionalKey(SummarySections),
  tokensBefore: Schema.Int,
  tokensAfter: Schema.Int,
})
export type CompactionMarker = typeof CompactionMarker.Type

const decodeStep = Schema.decodeUnknownOption(StepMeta)
const decodeReasoning = Schema.decodeUnknownOption(ReasoningData)
const decodeMarker = Schema.decodeUnknownOption(CompactionMarker)

const extension = <A>(parts: ReadonlyArray<MessagePart>, kind: string, decode: (data: Schema.Json) => Option.Option<A>) => {
  for (const part of parts) if (part._tag === 'Extension' && part.kind === kind) return Option.getOrUndefined(decode(part.data))
  return undefined
}

const markerOf = (message: Message) => extension(message.parts, partKinds.compaction, decodeMarker)
const stepOf = (message: Message) => extension(message.parts, partKinds.step, decodeStep)

const prunedPlaceholder = { pruned: 'Output removed to save context; call the tool again if you need it.' }

/** How much of a pruned result survives: characters from its start and from its end, cut to whole lines. */
export type PruneKeep = { readonly headChars: number; readonly tailChars: number }

/** Markers written before head/tail pruning kept nothing. */
const dropAll: PruneKeep = { headChars: 0, tailChars: 0 }

/**
 * The prompt-side view of a pruned result: the size sentinel plus the lines kept from its head and tail, so the model
 * can tell what it lost and re-read the boundaries. A keep that drops everything, or covers the whole result, stays the
 * old placeholder.
 */
export const prunedResult = (output: Schema.Json, keep: PruneKeep) => {
  const text = typeof output === 'string' ? output : JSON.stringify(output)
  if (keep.headChars + keep.tailChars === 0 || keep.headChars + keep.tailChars >= text.length) return prunedPlaceholder
  const rawHead = text.slice(0, keep.headChars)
  const head = rawHead.includes('\n') ? rawHead.slice(0, rawHead.lastIndexOf('\n') + 1) : rawHead
  const rawTail = keep.tailChars === 0 ? '' : text.slice(-keep.tailChars)
  const tail = rawTail.includes('\n') ? rawTail.slice(rawTail.indexOf('\n') + 1) : rawTail
  return {
    pruned: `${text.length - head.length - tail.length} characters removed from the middle to save context; call the tool again if you need them.`,
    head,
    tail,
  }
}

const missingResult = { error: 'No result: the turn stopped before this tool ran. Call it again if it is still needed.' }

/** Escapes harness tags inside tool result text so no tool output can forge a `<system-reminder>` block for the model. */
const escapeResult = (value: Schema.Json): Schema.Json => {
  if (typeof value === 'string') return escapeHarnessTags(value)
  if (Array.isArray(value)) return value.map(escapeResult)
  if (value === null || typeof value !== 'object') return value
  const escaped: { [key: string]: Schema.Json } = {}
  for (const [key, item] of Object.entries(value)) escaped[key] = escapeResult(item)
  return escaped
}

type Entry =
  | { readonly _tag: 'Self'; readonly seq: number; readonly message: Message }
  | {
      readonly _tag: 'User'
      readonly seq: number
      /** The stored message id: mention resolution is snapshotted once per message under it. */
      readonly id: string
      readonly text: string
      readonly attachments: ReadonlyArray<UserAttachment>
      /** False for a reminder, an agent's message or a service note: only a person's own message resolves mentions. */
      readonly person: boolean
    }
  | { readonly _tag: 'Injection'; readonly seq: number; readonly text: string }

export interface ThreadHistory {
  /** Conversation entries after the latest summary, in prompt order. */
  readonly entries: ReadonlyArray<Entry>
  readonly summary: { readonly text: string; readonly throughSeq: number; readonly skills: ReadonlyArray<string> } | undefined
  readonly pruned: ReadonlyMap<string, PruneKeep>
  /** Highest seq of any message considered, markers included. */
  readonly through: number
}

/** Attachments travel as references; the plugin owning the URI scheme (artifacts) resolves them before the model call. */
const userAttachments = (message: Message): ReadonlyArray<UserAttachment> =>
  message.parts.flatMap(part => {
    if (part._tag !== 'AttachmentRef') return []
    const ref = { _tag: 'Ref' as const, uri: part.uri, mediaType: part.mediaType }
    const named = part.name === undefined ? ref : { ...ref, name: part.name }
    const sized = part.size === undefined ? named : { ...named, size: part.size }
    return [part.imageRef === undefined ? sized : { ...sized, imageRef: part.imageRef }]
  })

const userText = (message: Message): string | undefined => {
  const pieces = message.parts.flatMap(part => {
    if (part._tag === 'Text') return [part.text]
    if (part._tag === 'AttachmentRef') {
      const label = part.imageRef === undefined ? '' : `${part.imageRef}: `
      return [`[attached ${label}${part.name ?? part.uri} (${part.mediaType})]`]
    }
    return []
  })
  // The passages a person quoted with their comments (annotations) follow what they wrote, so the model reads both.
  const quotes = Quotes.of(message.parts)
  if (quotes.length > 0) pieces.push(Quotes.prompt(quotes))
  if (pieces.length === 0) return undefined
  const text = pieces.join('\n')
  return message.author.kind === 'agent' ? `[${message.author.id}] ${text}` : text
}

/**
 * The turns the prompt keeps verbatim when no compaction setting names a number. That is the live cached window: the
 * prompt never prunes a result of one of these turns.
 */
const keepRecentTurns = 2

/** The tool result ids a message carries. */
const resultsOf = (message: Message): ReadonlyArray<string> => message.parts.flatMap(part => (part._tag === 'ToolResult' ? [part.callId] : []))

const entryResults = (entries: ReadonlyArray<Entry>): ReadonlyArray<string> => entries.flatMap(entry => (entry._tag === 'Self' ? resultsOf(entry.message) : []))

/**
 * The prune set a marker may apply: only results of the turns it summarized, meaning stored before the live window.
 * The live window starts at the oldest kept turn, and its results are the bytes a provider cache already holds, so
 * pruning one of them would rewrite the prefix the cache is keyed on.
 */
const markerPrune = (input: { readonly entriesIn: EntriesIn; readonly marker: CompactionMarker; readonly markerSeq: number }): ReadonlyArray<string> => {
  if (input.marker.pruned.length === 0) return []
  // A later turn must not make this marker start pruning a result it could not prune when written.
  const entries = input.entriesIn({ after: 0, before: input.markerSeq })
  const { head } = splitForCompaction(entries, keepRecentTurns)
  const through = input.marker.throughSeq
  const eligible = new Set(entryResults(through === null ? head : head.filter(entry => entry.seq <= through)))
  return input.marker.pruned.filter(id => eligible.has(id))
}

const isOwn = (message: Message, selfId: string) => message.author.kind === 'agent' && message.author.id === selfId

/** The results inside the live cached window: those of the kept turns, which no marker ever prunes. */
const windowResults = (entries: ReadonlyArray<Entry>): ReadonlyArray<string> => entryResults(splitForCompaction(entries, keepRecentTurns).tail)

/**
 * Reads a thread as one agent sees it. Messages the agent posted are its own turns; everything else is user input.
 * A user message posted while a step was running (seq after that step's `promptThrough`) is placed after the step's
 * output and tool results, so a steering message never splits a tool call from its result.
 */
const historyOf = (messages: ReadonlyArray<Message>, selfId: string): ThreadHistory => {
  const entriesIn = entriesReader(messages, selfId)
  const pruned = new Map<string, PruneKeep>()
  let summary: ThreadHistory['summary']
  let through = 0
  for (const message of messages) {
    through = Math.max(through, message.seq)
    if (!isOwn(message, selfId)) continue
    const marker = markerOf(message)
    if (marker === undefined) continue
    for (const id of markerPrune({ entriesIn, marker, markerSeq: message.seq })) pruned.set(id, marker.kept ?? dropAll)
    if (marker.summary !== null && marker.throughSeq !== null && (summary === undefined || marker.throughSeq >= summary.throughSeq))
      summary = { text: marker.summary, throughSeq: marker.throughSeq, skills: marker.skills ?? [] }
  }
  return { entries: entriesIn({ after: summary?.throughSeq ?? 0, before: Number.POSITIVE_INFINITY }), summary, pruned, through }
}

interface ReadEntry {
  readonly entry: Entry
  /** On an own step: the last message its prompt had read. */
  readonly promptThrough: number | undefined
  /** On an own step: the messages before that one its prompt had left out. */
  readonly unread?: ReadonlyArray<number> | undefined
}

const readEntry = (message: Message, selfId: string): ReadEntry | undefined => {
  if (isOwn(message, selfId)) {
    if (markerOf(message) !== undefined) return undefined
    const step = stepOf(message)

    return { entry: { _tag: 'Self', seq: message.seq, message }, promptThrough: step?.promptThrough, unread: step?.unread }
  }
  const recipient = contextInjectionRecipient(message)
  if (recipient !== undefined && recipient !== selfId) return undefined
  const text = userText(message)
  if (text === undefined) return undefined
  if (recipient !== undefined) return { entry: { _tag: 'Injection', seq: message.seq, text }, promptThrough: undefined }
  const person = message.author.kind !== 'agent' && message.author.kind !== 'service'
  return {
    entry: { _tag: 'User', seq: message.seq, id: message.id, text, attachments: userAttachments(message), person },
    promptThrough: undefined,
  }
}

/** The entries of the messages after `after` and before `before` (both excluded), in prompt order. */
type EntriesIn = (range: { readonly after: number; readonly before: number }) => ReadonlyArray<Entry>

/** Reads each message once, however many ranges are asked for: every compaction marker asks for its own. */
const entriesReader = (messages: ReadonlyArray<Message>, selfId: string): EntriesIn => {
  const known = new Map<Message, ReadEntry | undefined>()
  const read = (message: Message) => {
    if (!known.has(message)) known.set(message, readEntry(message, selfId))
    return known.get(message)
  }
  return range =>
    inPromptOrder(
      messages.flatMap(message => {
        const item = message.seq > range.after && message.seq < range.before ? read(message) : undefined
        return item === undefined ? [] : [item]
      }),
    )
}

/** Places what arrived while a step was running after the latest step whose prompt had not read it. */
const inPromptOrder = (items: ReadonlyArray<ReadEntry>): ReadonlyArray<Entry> => {
  const steps = items
    .flatMap(({ entry, promptThrough }) => (promptThrough === undefined ? [] : [{ promptThrough, latest: entry.seq }]))
    .sort((left, right) => left.promptThrough - right.promptThrough)
  // From here `latest` is the highest seq among the steps up to that one, so one lookup answers for all of them.
  for (const [index, step] of steps.entries()) step.latest = Math.max(step.latest, steps[index - 1]?.latest ?? 0)
  const passedBy = new Map<number, number>()
  for (const { entry, unread } of items) for (const seq of unread ?? []) passedBy.set(seq, Math.max(passedBy.get(seq) ?? 0, entry.seq))
  const keyOf = (seq: number) => {
    let low = 0
    let high = steps.length
    while (low < high) {
      const middle = (low + high) >>> 1
      if ((steps[middle]?.promptThrough ?? seq) < seq) low = middle + 1
      else high = middle
    }
    return Math.max(seq, steps[low - 1]?.latest ?? 0, passedBy.get(seq) ?? 0)
  }
  return items
    .map(({ entry }) => ({ entry, key: entry._tag === 'Self' ? entry.seq : keyOf(entry.seq), rank: entry._tag === 'Self' ? 0 : 1 }))
    .sort((left, right) => left.key - right.key || left.rank - right.rank || left.entry.seq - right.entry.seq)
    .map(item => item.entry)
}

const summaryPreface = (summary: { readonly text: string; readonly skills: ReadonlyArray<string> }, hint: string | undefined) => {
  const text = `Summary of the earlier thread (older messages were compacted):\n\n${summary.text}${hint === undefined ? '' : `\n\n${hint}`}`
  if (summary.skills.length === 0) return text
  return `${text}\n\nSkills loaded before this summary (their instructions still apply; call skills.get again only to reread a detail): ${summary.skills.join(', ')}`
}

/** Converts entries to model messages, closing tool calls that never got a result so the prompt stays valid. */
const toModelMessages = (
  history: Pick<ThreadHistory, 'entries' | 'summary' | 'pruned'>,
  /** `hint`: the line under a summary that says how to read what it left out. */
  options: { readonly known?: (toolName: string) => boolean; readonly hint?: string | undefined } = {},
): Array<ModelMessage> => {
  const known = options.known ?? (() => true)
  const out: Array<ModelMessage> = []
  const open = new Map<string, string>()
  const foreign = new Set<string>()
  const closeOpen = () => {
    if (open.size === 0) return
    const content = [...open].map(([id, name]) => ({ _tag: 'ToolResult' as const, id, name, result: missingResult, isError: true }))
    open.clear()
    const last = out.at(-1)
    if (last?.role === 'tool') out[out.length - 1] = { role: 'tool', content: [...last.content, ...content] }
    else out.push({ role: 'tool', content })
  }
  let lastInjection: ModelMessage | undefined
  const pushUser = (text: string, attachments: ReadonlyArray<UserAttachment> = []) => {
    closeOpen()
    const last = out.at(-1)
    const merge = last?.role === 'user' && last !== lastInjection
    const merged = merge ? [...(last.attachments ?? []), ...attachments] : attachments
    const content = merge ? `${last.content}\n\n${text}` : text
    const message: ModelMessage = merged.length === 0 ? { role: 'user', content } : { role: 'user', content, attachments: merged }
    if (merge) out[out.length - 1] = message
    else out.push(message)
  }
  if (history.summary) pushUser(summaryPreface(history.summary, options.hint))
  for (const entry of history.entries) {
    // Do not merge either neighbour into a reminder: the provider may already have cached that message.
    if (entry._tag === 'Injection') {
      closeOpen()
      lastInjection = { role: 'user', content: entry.text }
      out.push(lastInjection)
      continue
    }
    if (entry._tag === 'User') {
      pushUser(entry.text, entry.attachments)
      continue
    }
    const assistant: Array<Extract<ModelMessage, { role: 'assistant' }>['content'][number]> = []
    const results: Array<Extract<ModelMessage, { role: 'tool' }>['content'][number]> = []
    for (const part of entry.message.parts) {
      if (part._tag === 'Text') assistant.push({ _tag: 'Text', text: part.text })
      if (part._tag === 'Extension' && part.kind === partKinds.reasoning) {
        const reasoning = Option.getOrUndefined(decodeReasoning(part.data))
        if (reasoning) assistant.push({ _tag: 'Reasoning', text: reasoning.text })
      }
      if (part._tag === 'ToolCall') {
        const name = toolNameOf(part.tool)
        if (!known(name)) {
          foreign.add(part.callId)
          assistant.push({ _tag: 'Text', text: `[earlier agent CLI] called ${part.tool} with ${clip(JSON.stringify(part.input), 2_000)}` })
          continue
        }
        assistant.push({ _tag: 'ToolCall', id: part.callId, name, params: part.input })
      }
      if (part._tag === 'ToolResult') {
        if (foreign.has(part.callId)) {
          const output = typeof part.output === 'string' ? part.output : JSON.stringify(part.output)
          assistant.push({
            _tag: 'Text',
            text: `[earlier agent CLI] ${part.isError ? 'error' : 'result'}: ${clip(output, 4_000)}`,
          })
          continue
        }
        const name = open.get(part.callId)
        if (name === undefined) continue
        open.delete(part.callId)
        const keep = history.pruned.get(part.callId)
        results.push({
          _tag: 'ToolResult',
          id: part.callId,
          name,
          result: escapeResult(keep === undefined ? part.output : prunedResult(part.output, keep)),
          isError: part.isError,
        })
      }
    }
    if (assistant.length > 0) {
      closeOpen()
      out.push({ role: 'assistant', content: assistant })
      for (const part of assistant) if (part._tag === 'ToolCall') open.set(part.id, part.name)
    }
    if (results.length > 0) {
      const last = out.at(-1)
      if (last?.role === 'tool') out[out.length - 1] = { role: 'tool', content: [...last.content, ...results] }
      else out.push({ role: 'tool', content: results })
    }
  }
  closeOpen()
  return out
}

/**
 * The JSON length of a tool spec is fixed by the spec object, which `tools.ts` shares per operation: measuring each one
 * once keeps a 290-tool catalog out of the per-call stringify (the same trick `deferred.ts` uses for its own estimate).
 */
// oxlint-disable-next-line notrecode/no-module-state -- a cache by spec object; a fresh copy rebuilds it
const specLengths = new WeakMap<ToolSpec, number>()

const specLength = (spec: ToolSpec) => {
  const known = specLengths.get(spec)
  if (known !== undefined) return known
  const length = JSON.stringify(spec).length
  specLengths.set(spec, length)
  return length
}

/** The JSON length of a tool array: one pair of brackets, one comma between specs, each spec. */
const toolsLength = (tools: ReadonlyArray<ToolSpec>) => (tools.length === 0 ? 2 : tools.reduce((total, spec) => total + specLength(spec), 0) + tools.length + 1)

/**
 * `{"system":S,"messages":M,"tools":T}`, measured without serializing the tools again: 32 characters of keys and
 * punctuation frame the three values, and each value's own JSON is what `JSON.stringify(prompt)` would write.
 */
const promptLength = (prompt: { readonly system: string; readonly messages: ReadonlyArray<ModelMessage>; readonly tools: ReadonlyArray<ToolSpec> }) =>
  JSON.stringify(prompt.system).length + JSON.stringify(prompt.messages).length + toolsLength(prompt.tools) + 32

/** About four characters per token, as the models plugin estimates unreported usage. */
const estimateTokens = (prompt: { readonly system: string; readonly messages: ReadonlyArray<ModelMessage>; readonly tools: ReadonlyArray<ToolSpec> }) =>
  Math.ceil(promptLength(prompt) / 4)

/** User turns (runs of consecutive user entries) start at these entry indexes. */
const turnStarts = (entries: ReadonlyArray<Entry>) => {
  const starts: Array<number> = []
  let afterUser = false
  for (const [index, entry] of entries.entries()) {
    if (entry._tag === 'Injection') continue
    if (entry._tag === 'User' && !afterUser) starts.push(index)
    afterUser = entry._tag === 'User'
  }
  return starts
}

/**
 * Splits the history before the `keep`-th last user turn. The cut moves to an earlier turn until every kept message has
 * a higher seq than every summarized one, so "every message up to `throughSeq`" names exactly the summarized part.
 */
const splitForCompaction = (entries: ReadonlyArray<Entry>, keep: number, before = Number.POSITIVE_INFINITY) => {
  const starts = turnStarts(entries)
  let cut = starts.length >= keep ? (starts[starts.length - keep] ?? 0) : 0
  const maxSeq = (slice: ReadonlyArray<Entry>) => slice.reduce((max, entry) => Math.max(max, entry.seq), 0)
  const minSeq = (slice: ReadonlyArray<Entry>) => slice.reduce((min, entry) => Math.min(min, entry.seq), Number.POSITIVE_INFINITY)
  // A cut lands only before a user turn, so a tool call and its result are never split.
  while (cut > 0 && (entries[cut]?._tag !== 'User' || Math.min(before, minSeq(entries.slice(cut))) <= maxSeq(entries.slice(0, cut)))) cut--
  return { head: entries.slice(0, cut), tail: entries.slice(cut) }
}

/** Results in `entries` whose JSON is longer than `minChars`. */
const largeResults = (entries: ReadonlyArray<Entry>, minChars: number) =>
  entries.flatMap(entry =>
    entry._tag === 'Self'
      ? entry.message.parts.flatMap(part => (part._tag === 'ToolResult' && JSON.stringify(part.output).length > minChars ? [part.callId] : []))
      : [],
  )

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)} […${text.length - max} characters omitted]` : text)

const SkillLoad = Schema.Struct({ name: Schema.String })
const decodeSkillLoad = Schema.decodeUnknownOption(SkillLoad)
const skillTools = new Set(['skills.get', 'skills_get'])

/**
 * The skills loaded in these entries, in first-load order: a `skills.get` call whose result came back without an error.
 * A summary carrying them keeps an agent from reloading instructions it already followed.
 */
const loadedSkills = (entries: ReadonlyArray<Entry>): ReadonlyArray<string> => {
  const loaded = new Map<string, true>()
  const succeeded = new Set<string>()
  for (const entry of entries) {
    if (entry._tag !== 'Self') continue
    for (const part of entry.message.parts) if (part._tag === 'ToolResult' && !part.isError) succeeded.add(part.callId)
  }
  for (const entry of entries) {
    if (entry._tag !== 'Self') continue
    for (const part of entry.message.parts) {
      if (part._tag !== 'ToolCall' || !skillTools.has(part.tool) || !succeeded.has(part.callId)) continue
      const input = Option.getOrUndefined(decodeSkillLoad(part.input))
      if (input !== undefined) loaded.set(input.name, true)
    }
  }
  return [...loaded.keys()]
}

/**
 * The seqs of memory reminder messages a later memory update superseded: only the latest version of each memory
 * identity is current, so the summarizer reads that one and drops the older snapshots.
 */
const supersededMemorySeqs = (messages: ReadonlyArray<Message>): ReadonlySet<number> => {
  const identity = (item: { readonly kind: string; readonly key: string }) => `${item.kind}\u0000${item.key}`
  const latest = new Map<string, number>()
  for (const message of messages) {
    const delta = deltaOf(message)
    if (delta === undefined) continue
    for (const item of [...delta.changed, ...delta.removed]) if (item.kind === 'memory') latest.set(identity(item), message.seq)
  }
  const superseded = new Set<number>()
  for (const message of messages) {
    const delta = deltaOf(message)
    if (delta === undefined) continue
    const memories = delta.changed.filter(item => item.kind === 'memory')
    if (memories.length === 0) continue
    if (memories.every(item => (latest.get(identity(item)) ?? message.seq) > message.seq)) superseded.add(message.seq)
  }
  return superseded
}

const userLabel = 'User: '
const transcriptGap = '\n\n'

/**
 * The seq a summarizer may cite for this entry (`[#12]`): the message it came from, when that message carries words a
 * point of the summary can be about, which is the person's own message or an answer's text. A tool result, a reminder, an
 * injection and a message of only reasoning never hold a topic, a decision or a follow-up, so they carry no label.
 */
const citableSeq = (entry: Entry): number | undefined => {
  if (entry._tag === 'User') return entry.person ? entry.seq : undefined
  if (entry._tag !== 'Self') return undefined
  return entry.message.parts.some(part => part._tag === 'Text' && part.text.trim() !== '') ? entry.seq : undefined
}

/**
 * The head in the runs a summarizer reads as one piece: a run ends where no tool call is open, because an entry that
 * answers a call is read with the entry that made it — a result alone loses its call (and its name) and a call alone
 * reads as never answered. Two people's messages in a row also read apart, one block each, so a point can name either.
 */
const summaryGroups = (entries: ReadonlyArray<Entry>): ReadonlyArray<ReadonlyArray<Entry>> => {
  const groups: Array<Array<Entry>> = []
  let current: Array<Entry> = []
  let open = 0
  for (const entry of entries) {
    if (open === 0 && current.length > 0) {
      groups.push(current)
      current = []
    }
    current.push(entry)
    if (entry._tag === 'Self') {
      for (const part of entry.message.parts) {
        if (part._tag === 'ToolCall') open++
        if (part._tag === 'ToolResult') open = Math.max(0, open - 1)
      }
    }
  }
  if (current.length > 0) groups.push(current)
  return groups
}

/** A plain-text transcript for the summarizer. */
const transcriptOf = (messages: ReadonlyArray<ModelMessage>) =>
  messages
    .flatMap(message => {
      if (message.role === 'user') return [`${userLabel}${message.content}`]
      if (message.role === 'tool')
        return message.content.map(
          part => `Tool result (${part.name}${part.isError ? ', error' : ''}): ${escapeHarnessTags(clip(JSON.stringify(part.result), 4_000))}`,
        )
      return message.content.map(part => {
        if (part._tag === 'Text') return `Assistant: ${part.text}`
        if (part._tag === 'Reasoning') return `Assistant (thinking): ${clip(part.text, 2_000)}`
        return `Assistant called ${part.name} with ${clip(JSON.stringify(part.params), 2_000)}`
      })
    })
    .join(transcriptGap)

/** The agent's latest answer in text (a plan, a summary): its newest own message with text, markers aside. */
const latestText = (messages: ReadonlyArray<Message>, selfId: string) => {
  for (const message of messages.toReversed()) {
    if (message.author.kind !== 'agent' || message.author.id !== selfId || markerOf(message) !== undefined) continue
    const text = message.parts.flatMap(part => (part._tag === 'Text' ? [part.text] : [])).join('\n\n')
    if (text.trim().length > 0) return { seq: message.seq, text }
  }
  return undefined
}

/** How the loop reads a thread: its own turns, user input, compaction markers, and the prompt they become. */
export class Conversation {
  static readonly latestText = latestText
  static readonly of = historyOf
  static readonly markerOf = markerOf
  static readonly stepOf = stepOf
  static readonly toModelMessages = toModelMessages
  static readonly estimateTokens = estimateTokens
  static readonly split = splitForCompaction
  static readonly windowResults = windowResults
  static readonly largeResults = largeResults
  static readonly transcript = transcriptOf
  static readonly citableSeq = citableSeq
  static readonly summaryGroups = summaryGroups
  static readonly loadedSkills = loadedSkills
  static readonly supersededMemorySeqs = supersededMemorySeqs
}
