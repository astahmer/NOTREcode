import { Schema } from 'effect'

/**
 * Which part of a request moved first, in the order a provider cache reads it. In a module of its own: `agent.context`'s
 * contract names it, and a client of that contract must not carry `history.ts`, which builds the model's messages.
 */
export const CacheBreakSection = Schema.Literals(['tools', 'system', 'compaction', 'history'])
export type CacheBreakSection = typeof CacheBreakSection.Type
