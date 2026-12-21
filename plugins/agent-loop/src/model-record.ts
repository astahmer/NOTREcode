import { Kernel } from '@notrecode/kernel/kernel-service'
import type { Finish } from '@notrecode/models/contracts'
import { type ModelChange, ModelChanges, type ModelRef, messagesList, modelChangePartKind } from '@notrecode/threads/contracts'
import { Effect } from 'effect'

/** How far back a turn looks for the thread's last model change: 200 changes back, and a page holds only changes. */
const scanPages = 10
const pageSize = 20

/**
 * The model the thread last recorded, newest change first; null when no change is within reach (a new thread). Only the
 * messages that carry a change are read: a page of the thread's own messages weighed 574 kB on a 40 × 20 kB thread, for
 * one 300-byte part (`.tmp/sync-s6/2026-12-20/`).
 */
const latest = Effect.fn('agent-loop latest')(function* (threadId: string) {
  const kernel = yield* Kernel
  let cursor: number | undefined
  for (let page = 0; page < scanPages; page++) {
    const page = { thread: threadId, order: 'desc' as const, limit: pageSize, extension: modelChangePartKind }
    const read = yield* kernel.invoke(messagesList, cursor === undefined ? page : { ...page, cursor })
    for (const message of read.messages) {
      const change = ModelChanges.changeOf(message)
      if (change !== undefined) return change
    }
    if (read.next === null) return null
    cursor = read.next
  }

  return null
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
