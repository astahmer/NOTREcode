import { CurrentInvocation, type Invocation } from '@notrecode/kernel/invocation'
import { invoke } from '@notrecode/kernel/kernel-service'
import { type ModelMessage, type ModelRequest, modelsLimits, type PromptCache, type ToolSpec } from '@notrecode/models/contracts'
import { Effect } from 'effect'
import { assemblePrompt, threadMessages } from './context.ts'
import type { AgentMode, CompactResult } from './contracts.ts'
import { callModel } from './engine.ts'
import { postOnce } from './post-once.ts'
import { type CompactionMarker, Conversation, partKinds, type PruneKeep, type ThreadHistory } from './history.ts'
import { CompactingFor } from './turn-messages.ts'
import type { FrozenPrefixes } from './prompt-prefix.ts'
import type { ResolvedAgent, ResolvedCompaction, ResolvedMemory } from './settings.ts'

const summarizerBrief = [
  'You summarize the earlier part of a conversation between a user and a coding agent so the agent can continue without it.',
  'Keep: the goal and constraints the user stated, decisions made, files and commands involved, what was done and verified, and open problems.',
  'Drop: chit-chat, repeated tool output, and anything already superseded. Write plain prose and short lists, no preamble.',
  'Memory digests in the transcript are snapshots: only the latest version of each memory is current, and superseded versions were left out of this transcript.',
].join(' ')

const instructionHead = 'Summarize this conversation:'

/**
 * The summary request: the thread's prefix and cache key first, then the instruction as its last user turn. The cache
 * field is left off entirely when caching is off: an absent breakpoint is not an `undefined` one.
 */
const compactionRequest = (input: {
  readonly model: string
  readonly system: string
  readonly tools: ReadonlyArray<ToolSpec>
  readonly content: string
  readonly cache: PromptCache | undefined
}): ModelRequest => {
  const request = {
    model: input.model,
    system: input.system,
    tools: input.tools,
    messages: [{ role: 'user' as const, content: input.content }],
    purpose: 'compaction' as const,
  }
  return input.cache === undefined ? request : { ...request, cache: input.cache }
}

interface CompactInput {
  readonly threadId: string
  readonly agent: ResolvedAgent
  readonly model: string
  readonly settings: ResolvedCompaction
  readonly memory: ResolvedMemory
  readonly force: boolean
  readonly idempotencyKey: string | undefined
  /** The prompt the turn sends, so the estimate the threshold compares is the same one. */
  readonly mode: AgentMode
  /** The turn's own-memory role; the estimate must count the same memory block the turn sends. */
  readonly role?: string | undefined
  readonly dropTools: ReadonlyArray<string>
  readonly frozen: FrozenPrefixes | undefined
  /** The thread's prompt-cache request, so the summary reads the prefix the turn cached; undefined keeps caching off. */
  readonly cache: PromptCache | undefined
  /** The prompt's tokens as the caller measured them (provider usage plus the new tail), over the char estimate. */
  readonly measuredTokens?: number | undefined
}

const refusalOf = (input: { readonly keptTokens: number; readonly limit: number; readonly model: string }) =>
  `The system prompt, tool specs and recent turns a summary keeps already take about ${input.keptTokens} tokens, over the ${input.limit}-token compaction threshold of ${input.model}, so a summary cannot bring the prompt under it. Next: give the agent fewer tools, shorten its system prompt or AGENTS.md, lower the compaction setting keepRecentTurns, or switch to a model with a larger context window.`

type HistoryEntry = ThreadHistory['entries'][number]

/** What one summarizer request may carry, in characters: 4 per token, less the instruction it appends and a little headroom. */
const charsFor = (tokens: number) => Math.max(2_000, tokens * 4 - summarizerBrief.length - instructionHead.length - 64 - 200)

/**
 * A piece of transcript that has to fit `budget` characters: text that does not fit keeps its start and its end around a
 * count of what was cut, so the model still sees how the piece opened and how it ended.
 */
const clipped = (text: string, budget: number) => {
  if (text.length <= budget) return text
  const keep = Math.floor(budget / 2)
  return `${text.slice(0, keep)}\n[… ${text.length - keep * 2} characters cut …]\n${text.slice(text.length - keep)}`
}

/**
 * The head transcript cut into the requests that summarize it, greedily in seq order: whole head entries per chunk, each
 * transcript within `budgetChars`, and an entry that alone overflows clipped to its start and end. A head that already
 * fits is one chunk, the transcript today's single request sends.
 */
export const summaryChunks = (input: {
  readonly entries: ReadonlyArray<HistoryEntry>
  readonly first: { readonly summary: ThreadHistory['summary'] }
  readonly pruned: ReadonlyMap<string, PruneKeep>
  readonly budgetChars: number
}): ReadonlyArray<string> => {
  const chunks: Array<string> = []
  // The summary replaces the messages before the head, so it belongs to the first request only.
  const transcriptOf = (entries: ReadonlyArray<HistoryEntry>) =>
    Conversation.transcript(Conversation.toModelMessages({ entries, summary: chunks.length === 0 ? input.first.summary : undefined, pruned: input.pruned }))
  let current: Array<HistoryEntry> = []
  let length = Conversation.transcriptLength({ summary: input.first.summary, pruned: input.pruned })
  for (const entry of input.entries) {
    if (length.add(entry) > input.budgetChars && current.length > 0) {
      chunks.push(clipped(transcriptOf(current), input.budgetChars))
      current = []
      length = Conversation.transcriptLength({ summary: undefined, pruned: input.pruned })
      length.add(entry)
    }
    current.push(entry)
  }
  if (current.length > 0) chunks.push(clipped(transcriptOf(current), input.budgetChars))
  return chunks
}

/** The prompt a later chunk sends: what the earlier chunks answered, then the next part to fold into it. */
const continuation = (previous: string, transcript: string) =>
  `Summary so far:\n\n${previous}\n\nContinue it with this later part of the conversation:\n\n${transcript}`

/**
 * Answers the summary of a head that may be larger than the summarizer's window: one model call per chunk, each request
 * bounded, the later ones carrying the answer so far. The last answer is the summary the marker keeps. Every request
 * sends the thread's own system prompt and tools first, then the instruction as its last user turn, so a provider serves
 * that prefix from the cache the thread's last step wrote instead of billing the summarizer for it again.
 */
const summarize = Effect.fn('context compact summarize')(function* (input: {
  readonly chunks: ReadonlyArray<string>
  readonly budgetChars: number
  readonly model: string
  readonly as: Invocation
  readonly prefix: { readonly system: string; readonly tools: ReadonlyArray<ToolSpec> }
  readonly cache: PromptCache | undefined
}) {
  yield* Effect.annotateCurrentSpan({ chunks: input.chunks.length })
  let previous: string | undefined
  for (const chunk of input.chunks) {
    const content =
      previous === undefined
        ? `${summarizerBrief}\n\n${instructionHead}\n\n${chunk}`
        : `${summarizerBrief}\n\n${continuation(previous, clipped(chunk, Math.max(1_000, input.budgetChars - previous.length)))}`
    const answer = yield* callModel({
      request: compactionRequest({
        model: input.model,
        system: input.prefix.system,
        tools: input.prefix.tools,
        content,
        cache: input.cache,
      }),
      as: input.as,
    })
    previous = answer.text
  }

  return previous ?? ''
})

/** The invocation the marker and the summary call run as: the agent, for whoever asked. */
const asAgent = (agent: ResolvedAgent, caller: Invocation, threadId: string, correlationId: string): Invocation => ({
  participant:
    caller.participant.id === agent.participantId
      ? caller.participant
      : { id: agent.participantId, kind: 'agent', onBehalfOf: caller.participant.onBehalfOf ?? caller.participant },
  scope: { ...caller.scope, thread: threadId },
  correlationId,
})

/**
 * The default `context.compact`: prune large tool results older than the kept turns; if the prompt still passes the
 * threshold (or `force`), summarize everything before the kept turns with model calls, in as many bounded chunks as the
 * summarizer's window needs. The result is a marker message the prompt builder applies; stored messages never change.
 */
export const compactThread = (input: CompactInput) =>
  Effect.gen(function* () {
    const caller = yield* CurrentInvocation
    const messages = yield* threadMessages(input.threadId)
    if (input.idempotencyKey !== undefined) {
      const earlier = messages.find(message => message.correlationId === input.idempotencyKey && Conversation.markerOf(message) !== undefined)
      const marker = earlier === undefined ? undefined : Conversation.markerOf(earlier)
      if (earlier !== undefined && marker !== undefined)
        return {
          compacted: true,
          pruned: marker.pruned,
          summarizedThrough: marker.throughSeq,
          tokensBefore: marker.tokensBefore,
          tokensAfter: marker.tokensAfter,
          markerSeq: earlier.seq,
        } satisfies CompactResult
    }
    const reader = yield* CompactingFor
    // Asked for outside a turn, it leaves out what the newest step left out.
    const passed = reader === undefined ? messages.findLast(message => Conversation.stepOf(message) !== undefined) : undefined
    const { prompt } = yield* assemblePrompt({
      threadId: input.threadId,
      agent: input.agent,
      model: input.model,
      messages,
      ...(passed === undefined ? { reader } : { unread: Conversation.stepOf(passed)?.unread ?? [] }),
      memory: input.memory,
      role: input.role,
      mode: input.mode,
      dropTools: input.dropTools,
      frozen: input.frozen,
    })
    const limit = Math.floor(
      input.settings.windowOf(input.model, (yield* invoke(modelsLimits, { model: input.model }))?.contextWindow ?? null) *
        input.settings.thresholdOf(input.model),
    )
    const tokensBefore = input.measuredTokens ?? prompt.estimatedTokens
    const unchanged: CompactResult = { compacted: false, pruned: [], summarizedThrough: null, tokensBefore, tokensAfter: tokensBefore, markerSeq: null }
    if (!input.force && tokensBefore <= limit) return unchanged

    const history = prompt.history
    const keep = { headChars: input.settings.pruneHeadChars, tailChars: input.settings.pruneTailChars }
    // A summary stands for every message before its end, so it ends before the first one that still waits to be read.
    const { head, tail } = Conversation.split(history.entries, input.settings.keepRecentTurns, Math.min(Number.POSITIVE_INFINITY, ...prompt.unread))
    // Only results outside the live cached window: pruning one inside it would rewrite the bytes a provider cache holds.
    const window = new Set(Conversation.windowResults(history.entries))
    const newlyPruned = Conversation.largeResults(head, input.settings.pruneMinChars).filter(id => !history.pruned.has(id) && !window.has(id))
    const pruned = new Map([...history.pruned, ...newlyPruned.map(id => [id, keep] as const)])
    const estimate = (messagesAfter: ReadonlyArray<ModelMessage>) =>
      Math.ceil(JSON.stringify({ system: prompt.system, messages: messagesAfter, tools: prompt.tools }).length / 4)
    const afterPruningEstimate = estimate(Conversation.toModelMessages({ ...history, pruned }))
    // A caller-reported measurement keeps its scale: pruning only lowers it by what the char estimate says it saved.
    const afterPruning =
      input.measuredTokens === undefined ? afterPruningEstimate : Math.max(0, input.measuredTokens - Math.max(0, prompt.estimatedTokens - afterPruningEstimate))
    // A summary replaces only the head: what it keeps is the floor no summary can go below.
    const keptTokens = estimate(Conversation.toModelMessages({ entries: tail, summary: undefined, pruned }))
    const refusal = !input.force && afterPruning > limit && keptTokens > limit ? refusalOf({ keptTokens, limit, model: input.model }) : undefined

    const correlationId = input.idempotencyKey ?? caller.correlationId
    const as = asAgent(input.agent, caller, input.threadId, correlationId)
    const write = (marker: CompactionMarker) =>
      Effect.map(
        postOnce({
          threadId: input.threadId,
          parts: [{ _tag: 'Extension', kind: partKinds.compaction, data: { ...marker, pruned: [...marker.pruned] } }],
          key: correlationId,
          as,
        }),
        message =>
          ({
            compacted: true,
            pruned: marker.pruned,
            summarizedThrough: marker.throughSeq,
            tokensBefore,
            tokensAfter: marker.tokensAfter,
            markerSeq: message.seq,
          }) satisfies CompactResult,
      )

    if (head.length === 0 || refusal !== undefined || (!input.force && afterPruning <= limit)) {
      const refused = refusal === undefined ? {} : { refusal }
      if (newlyPruned.length === 0) return { ...unchanged, ...refused }
      const prunedOnly = yield* write({ summary: null, throughSeq: null, pruned: newlyPruned, kept: keep, tokensBefore, tokensAfter: afterPruning })
      return { ...prunedOnly, ...refused }
    }

    const skills = input.settings.keepLoadedSkills ? [...new Set([...(history.summary?.skills ?? []), ...Conversation.loadedSkills(head)])] : []
    const summaryModel = input.settings.model ?? input.model
    // The summarizer's own window bounds each request: a head larger than it is summarized in chunks, not in one failure.
    const budgetTokens = Math.floor(
      input.settings.windowOf(summaryModel, (yield* invoke(modelsLimits, { model: summaryModel }))?.contextWindow ?? null) *
        input.settings.thresholdOf(summaryModel),
    )
    const budgetChars = charsFor(budgetTokens)
    // Older memory snapshots a later reminder replaced are not worth summarizing: only the latest version survives.
    const superseded = Conversation.supersededMemorySeqs(messages)
    const summarizedHead = head.filter(entry => !superseded.has(entry.seq))
    const chunks = summaryChunks({ entries: summarizedHead, first: { summary: history.summary }, pruned, budgetChars })
    const answer = yield* summarize({
      chunks,
      budgetChars,
      model: summaryModel,
      as,
      prefix: { system: prompt.system, tools: prompt.tools },
      cache: input.cache,
    })
    const throughSeq = head.reduce((max, entry) => Math.max(max, entry.seq), 0)
    const summarized = {
      ...history,
      entries: history.entries.filter(entry => entry.seq > throughSeq),
      summary: { text: answer, throughSeq, skills },
      pruned,
    }
    const marker: CompactionMarker = {
      summary: answer,
      throughSeq,
      pruned: newlyPruned,
      kept: keep,
      tokensBefore,
      tokensAfter: estimate(Conversation.toModelMessages(summarized)),
    }
    return yield* write(skills.length === 0 ? marker : { ...marker, skills })
  }).pipe(Effect.withSpan('context compact', { attributes: { threadId: input.threadId, agent: input.agent.id, force: input.force } }))
