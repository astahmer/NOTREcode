/* oxlint-disable antislop/no-export-bag -- the one slot-ordering seam: the layout view draws through `orderSlot` so the diagnostics stay out of the boot chunk, apps/web and the tests import `resolveSlot` and `orderContributions` by name, and a namespace class would put a level between them and the bundle that tree-shakes them apart. */
/**
 * Orders contributions that say `before` / `after` other ids, like kernel contributions declare their order: a
 * topological sort with ties broken by `rank` then id, so the result never depends on registration order. A cycle
 * keeps the tie-break order for the items in it and is reported, never thrown.
 */
export interface Orderable {
  readonly id: string
  readonly before?: ReadonlyArray<string> | undefined
  readonly after?: ReadonlyArray<string> | undefined
  /** Lower first among items no constraint orders; default 0. */
  readonly rank?: number | undefined
}

const compare = (left: Orderable, right: Orderable) => (left.rank ?? 0) - (right.rank ?? 0) || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0)

export interface OrderedContributions<A> {
  readonly ordered: ReadonlyArray<A>
  readonly cycle: ReadonlyArray<string>
}

export const orderContributions = <A extends Orderable>(items: ReadonlyArray<A>): OrderedContributions<A> => {
  const byId = new Map(items.map(item => [item.id, item]))
  const incoming = new Map(items.map(item => [item.id, new Set<string>()]))
  for (const item of items) {
    for (const later of item.before ?? []) if (byId.has(later) && later !== item.id) incoming.get(later)?.add(item.id)
    for (const earlier of item.after ?? []) if (byId.has(earlier) && earlier !== item.id) incoming.get(item.id)?.add(earlier)
  }
  const ordered: Array<A> = []
  const placed = new Set<string>()
  const remaining = [...items].sort(compare)
  while (remaining.length > 0) {
    const index = remaining.findIndex(item => [...(incoming.get(item.id) ?? [])].every(id => placed.has(id)))
    if (index === -1) break
    const [next] = remaining.splice(index, 1)
    if (next === undefined) break
    ordered.push(next)
    placed.add(next.id)
  }
  return { ordered: [...ordered, ...remaining], cycle: remaining.map(item => item.id) }
}

/** An orderable that may also stand in for another item of its slot. */
export interface SlotOrderable extends Orderable {
  /** The id of another item in the same slot this item stands in for. */
  readonly replace?: string | undefined
}

/**
 * A claim the slot could not honour, as data: an id that names nothing, two items claiming one target, a replacement
 * of a replacement, or an order cycle. Nothing is logged and nothing is thrown; a later slice surfaces these.
 */
export type SlotDiagnostic =
  | { readonly _tag: 'UnknownTarget'; readonly item: string; readonly field: 'replace' | 'before' | 'after'; readonly target: string }
  | { readonly _tag: 'ContestedReplace'; readonly target: string; readonly items: ReadonlyArray<string> }
  | { readonly _tag: 'ReplaceChain'; readonly item: string; readonly target: string }
  | { readonly _tag: 'Cycle'; readonly items: ReadonlyArray<string> }

export interface ResolvedSlot<A> {
  readonly ordered: ReadonlyArray<A>
  /** The ids of the items that were replaced, so a caller can say what it hid. */
  readonly replaced: ReadonlyArray<string>
  readonly diagnostics: ReadonlyArray<SlotDiagnostic>
}

/** Why a `replace` claim is void: it names nothing (or itself), or an item that itself replaces. */
const voidClaim = <A extends SlotOrderable>(byId: ReadonlyMap<string, A>, item: A, target: string) => {
  const replaced = byId.get(target)
  return replaced === undefined || target === item.id ? 'UnknownTarget' : replaced.replace === undefined ? undefined : 'ReplaceChain'
}

/**
 * Settles one slot's `replace` claims: a claim puts its item where the target was (inheriting the target's rank, and
 * its `before`/`after` when the replacement declares neither), hides the target, and moves every other item that named
 * the target to the replacement. A void claim drops its item; a contested target drops every claimant and keeps the
 * target. Never depends on registration order.
 */
const settle = <A extends SlotOrderable>(items: ReadonlyArray<A>) => {
  const byId = new Map(items.map(item => [item.id, item]))
  const claimants = new Map<string, Array<string>>()
  for (const item of items) {
    const target = item.replace
    if (target !== undefined && voidClaim(byId, item, target) === undefined) claimants.set(target, [...(claimants.get(target) ?? []), item.id])
  }
  /** The one item standing in for each target; a contested target has none. */
  const standingIn = new Map<string, string>()
  for (const [target, group] of claimants) if (group.length === 1) standingIn.set(target, group.join())
  const rewritten = (ids: ReadonlyArray<string> | undefined) => ids?.map(id => standingIn.get(id) ?? id)
  const resolved = items.flatMap(item => {
    const target = item.replace
    if (standingIn.has(item.id) || (target !== undefined && standingIn.get(target) !== item.id)) return []
    const inherited = target === undefined ? undefined : byId.get(target)
    const declaresOrder = item.before !== undefined || item.after !== undefined
    return [
      {
        ...item,
        rank: item.rank ?? inherited?.rank,
        before: rewritten(declaresOrder ? item.before : inherited?.before),
        after: rewritten(declaresOrder ? item.after : inherited?.after),
      },
    ]
  })
  return { byId, claimants, standingIn, resolved }
}

/** One slot as it draws: its replace claims settled, then ordered. The page needs no diagnostics to draw it. */
export const orderSlot = <A extends SlotOrderable>(items: ReadonlyArray<A>): ReadonlyArray<A> => orderContributions(settle(items).resolved).ordered

/** Diagnostics sort by tag, then by the item (the target of a contested replace, the members of a cycle). */
const diagnosticKey = (diagnostic: SlotDiagnostic) =>
  `${diagnostic._tag} ${diagnostic._tag === 'Cycle' ? diagnostic.items.join() : diagnostic._tag === 'ContestedReplace' ? diagnostic.target : diagnostic.item}`

/**
 * `orderSlot` with what it hid and every claim it could not honour, as data rather than silently dropped: a void or
 * contested `replace`, a `before`/`after` that names nothing, and an order cycle.
 */
export const resolveSlot = <A extends SlotOrderable>(items: ReadonlyArray<A>): ResolvedSlot<A> => {
  const { byId, claimants, standingIn, resolved } = settle(items)
  const diagnostics: Array<SlotDiagnostic> = []
  for (const item of items) {
    const target = item.replace
    const reason = target === undefined ? undefined : voidClaim(byId, item, target)
    if (target === undefined || reason === undefined) continue
    diagnostics.push(reason === 'UnknownTarget' ? { _tag: reason, item: item.id, field: 'replace', target } : { _tag: reason, item: item.id, target })
  }
  for (const [target, group] of claimants) if (group.length > 1) diagnostics.push({ _tag: 'ContestedReplace', target, items: group.sort() })
  const present = new Set(resolved.map(item => item.id))
  for (const item of resolved)
    for (const field of ['after', 'before'] as const)
      for (const target of item[field] ?? [])
        if (!present.has(target) && target !== item.id) diagnostics.push({ _tag: 'UnknownTarget', item: item.id, field, target })
  const { ordered, cycle } = orderContributions(resolved)
  if (cycle.length > 0) diagnostics.push({ _tag: 'Cycle', items: cycle })
  const sorted = diagnostics.map(diagnostic => [diagnosticKey(diagnostic), diagnostic] as const).sort(([l], [r]) => (l < r ? -1 : l > r ? 1 : 0))
  return { ordered, replaced: [...standingIn.keys()].sort(), diagnostics: sorted.map(([, diagnostic]) => diagnostic) }
}
