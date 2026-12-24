import { ContentHash } from '@notrecode/kernel/hash'
import type { CacheBreakSection } from './cache-break-section.ts'
import type { StepPrefix } from './history.ts'
import { PromptPrefix } from './prompt-prefix.ts'

/** The part of a model request a provider cache keys on, in the order the provider reads it. */
export interface CacheRequest {
  readonly system: string
  readonly tools: ReadonlyArray<unknown>
  readonly messages: ReadonlyArray<unknown>
}

/**
 * The history's hash, and the hash of its first `upTo` messages, from one pass. Both are what `PromptPrefix.hash` answers
 * for the JSON of the same array: a long thread's messages are the largest text a step holds, so each one is written out
 * and read once, and the whole array never becomes one string.
 */
const historyHashes = (messages: ReadonlyArray<unknown>, upTo: number) => {
  let open = ContentHash.of('[')
  let kept = ContentHash.short(']', open)
  messages.forEach((message, index) => {
    // An array writes a value JSON has no form for as `null`.
    open = ContentHash.of(`${index === 0 ? '' : ','}${JSON.stringify(message) ?? 'null'}`, open)
    if (index < upTo) kept = ContentHash.short(']', open)
  })

  return { whole: ContentHash.short(']', open), kept }
}

/** One step's fingerprint, and the section that broke the cache since the step before it. */
interface CacheBreakReading {
  readonly prefix: StepPrefix
  readonly section: CacheBreakSection | undefined
}

/**
 * What a step sent, hashed per section, and which section moved first since the step before it. A provider serves its
 * cache from the longest prefix two requests share, so the first section that differs is the one that cost the miss.
 */
export class CacheBreak {
  /**
   * `prefix` is the request's fingerprint: one hash per section, plus the message count the next step compares up to.
   *
   * `section` is what broke the cache since `previous`, or `undefined` when this request extends the previous one's
   * bytes. `tools` and `system` come before any message in a provider's cache order, so they win over a rewritten
   * history; a history whose kept part moved was rewritten by a compaction when one landed since, else by the loop.
   */
  static readonly of = (input: {
    readonly previous: StepPrefix | undefined
    readonly request: CacheRequest
    /** Whether a compaction marker was posted above the previous step. */
    readonly compactedSince: boolean
  }): CacheBreakReading => {
    const { previous, request } = input
    const history = historyHashes(request.messages, previous?.messages ?? 0)
    const prefix: StepPrefix = {
      tools: PromptPrefix.hash(JSON.stringify(request.tools)),
      system: PromptPrefix.hash(request.system),
      history: history.whole,
      messages: request.messages.length,
    }
    const moved = (): CacheBreakSection | undefined => {
      if (previous === undefined) return undefined
      if (prefix.tools !== previous.tools) return 'tools'
      if (prefix.system !== previous.system) return 'system'
      if (history.kept !== previous.history) return input.compactedSince ? 'compaction' : 'history'
      return undefined
    }

    return { prefix, section: moved() }
  }
}
