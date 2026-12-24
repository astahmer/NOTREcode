import { Kernel } from '@notrecode/kernel/kernel-service'
import type { Finish } from '@notrecode/models/contracts'
import { type ModelChange, ModelChanges, type ModelRef, messagesList, modelChangePartKind } from '@notrecode/threads/contracts'
import { MessagePages } from '@notrecode/threads/message-pages'
import { Effect, Option } from 'effect'

/** How far back a turn looks for the thread's last model change: 200 changes, and a page holds only changes. */
const scanned = 200
const pageSize = 20

/**
 * The model the thread last recorded, newest change first; null when no change is within reach (a new thread). Only the
 * messages that carry a change are read: a page of the thread's own messages weighed 574 kB on a 40 × 20 kB thread, for
 * one 300-byte part (`.tmp/sync-s6/2026-12-20/`).
 */
const latest = Effect.fn('agent-loop latest')(function* (threadId: string) {
  const kernel = yield* Kernel
  const { found } = yield* MessagePages.upTo(input => kernel.invoke(messagesList, input), {
    query: { thread: threadId, order: 'desc', limit: pageSize, extension: modelChangePartKind },
    atMost: scanned,
    until: message => ModelChanges.changeOf(message) !== undefined,
  })

  return Option.getOrNull(Option.flatMapNullishOr(found, ModelChanges.changeOf))
})

const same = (a: ModelRef, b: ModelRef) => a.model === b.model && a.effort === b.effort

const providerOf = (model: string) => model.split('/')[0] ?? model

/**
 * The change one answer makes against the thread's last recorded change, or undefined when it answered on the same
 * model and effort. `by` is whose choice a `selected` or `effort` change was; automatic changes name nobody.
 */
const next = (input: {
  readonly last: ModelChange | null
  readonly finish: Finish
  readonly requested: string
  readonly by: string
  readonly runId: string
}): ModelChange | undefined => {
  const to: ModelRef = { model: input.finish.model, provider: input.finish.provider, effort: input.finish.reasoningEffort ?? null }
  const from = input.last?.to ?? null
  if (from !== null && same(from, to)) return undefined
  const base = { to, runId: input.runId }
  const failed = input.finish.fallbackFrom
  if (failed !== undefined)
    return {
      ...base,
      from: from ?? { model: failed.model, provider: providerOf(failed.model), effort: to.effort },
      reason: 'failover',
      by: null,
      detail: `${failed.model} failed: ${failed.reason}`,
    }
  if (from === null) return { ...base, from: null, reason: 'initial', by: input.by, detail: null }
  if (input.last?.reason === 'failover' && to.model === input.requested && input.last.from?.model === to.model)
    return { ...base, from, reason: 'restored', by: null, detail: null }
  return { ...base, from, reason: from.model === to.model ? 'effort' : 'selected', by: input.by, detail: null }
}

export const ModelRecord = { latest, next } as const
