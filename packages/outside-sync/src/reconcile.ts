import type { Schema } from 'effect'
import type { Fields, Link, LocalEntity, Ownership, Plan, RemoteEntity } from './contracts.ts'

/**
 * The level-triggered three-way reconcile (packages/outside-sync/README.md): local state at a scanned
 * commit, the stored base and whatever remote state was read decide, per field and by its declared owner, what to
 * push, apply, propose or settle. Pure: the same inputs always plan the same writes, and nothing is decided by time.
 */

type Json = typeof Schema.Json.Type

/** Rewrites a value's representation (whitespace, rendering, an id for a name) before comparing; never merges values. */
type Normalizer = (value: Json) => Json

interface PlanInput {
  readonly ownership: Ownership
  readonly local: ReadonlyArray<LocalEntity>
  readonly links: ReadonlyArray<Link>
  /** Only what this run read: an entity missing here is unknown, never deleted. */
  readonly remote: ReadonlyArray<RemoteEntity>
  /**
   * Fields waiting on a person (an open or accepted proposal), keyed by `blockKey`, with the remote value the proposal
   * holds: never pushed meanwhile, and proposed again only when the remote moved past that value.
   */
  readonly blocked: ReadonlyMap<string, Json>
  readonly normalizers?: Readonly<Record<string, Normalizer>> | undefined
  /** False when the local read skipped something (a malformed file): an absent entity is then unknown, never archived. */
  readonly localComplete: boolean
  /** True when `remote` is every entity of the binding (every page read): only then is a linked entity missing from it gone. */
  readonly remoteComplete: boolean
  /** Linked entities the consumer took out of scope (still local, no longer synced): listed, never archived. */
  readonly outOfScope?: ReadonlySet<string> | undefined
}

const blockKey = (input: { readonly localId: string; readonly field: string }) => `${input.localId}\u0000${input.field}`

/** JSON with sorted object keys, so two equal values compare equal whatever order their keys arrived in. */
const canonical = (value: Json | undefined): string => {
  if (value === undefined) return 'undefined'
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(each => canonical(each)).join(',')}]`
  const entries = Object.entries(value).toSorted(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
  return `{${entries.map(([key, each]) => `${JSON.stringify(key)}:${canonical(each)}`).join(',')}}`
}

const fieldsOwnedBy = (ownership: Ownership, owner: 'local' | 'remote' | 'create') =>
  Object.entries(ownership)
    .filter(([, each]) => each === owner)
    .map(([field]) => field)

const pick = (fields: Fields, names: ReadonlyArray<string>): Fields =>
  Object.fromEntries(names.flatMap(name => (name in fields ? [[name, fields[name] ?? null]] : [])))

const plan = (input: PlanInput): Plan => {
  const same = (field: string, left: Json | undefined, right: Json | undefined) => {
    const normalize = input.normalizers?.[field]
    if (normalize === undefined || left === undefined || right === undefined) return canonical(left) === canonical(right)
    return canonical(normalize(left)) === canonical(normalize(right))
  }
  const localOwned = fieldsOwnedBy(input.ownership, 'local')
  // A create-owned field is the remote's once created: compared, and applied, like a remote-owned one.
  const createOwned = fieldsOwnedBy(input.ownership, 'create')
  const remoteOwned = [...fieldsOwnedBy(input.ownership, 'remote'), ...createOwned]
  const compared = [...localOwned, ...remoteOwned]
  const links = new Map(input.links.map(link => [link.localId, link]))
  const remotes = new Map(input.remote.map(entity => [entity.remoteId, entity]))
  const creates: Array<Plan['creates'][number]> = []
  const updates: Array<Plan['updates'][number]> = []
  const archives: Array<Plan['archives'][number]> = []
  const applies: Array<Plan['applies'][number]> = []
  const proposals: Array<Plan['proposals'][number]> = []
  const settles: Array<Plan['settles'][number]> = []
  const adopts: Array<Plan['adopts'][number]> = []
  const withdrawals: Array<Plan['withdrawals'][number]> = []
  const unpromoted: Array<Plan['unpromoted'][number]> = []
  const remoteMissing: Array<Plan['remoteMissing'][number]> = []
  const leftScope: Array<Plan['leftScope'][number]> = []

  for (const entity of input.local) {
    const link = links.get(entity.id)
    if (link === undefined || link.remoteId === null) {
      creates.push({ localId: entity.id, patch: pick(entity.fields, [...localOwned, ...createOwned]) })
      continue
    }
    const remote = remotes.get(link.remoteId)
    if (link.base === null) {
      if (remote === undefined) continue
      const differences = localOwned.filter(field => !same(field, entity.fields[field], remote.fields[field]))
      adopts.push({ localId: entity.id, remoteId: link.remoteId, base: pick(remote.fields, compared), version: remote.version, differences })
      continue
    }
    const base = link.base
    if (remote === undefined && input.remoteComplete && !link.archived) {
      remoteMissing.push({ localId: entity.id, remoteId: link.remoteId })
      continue
    }
    if (!link.promoted) {
      const differences = localOwned.filter(field => remote !== undefined && !same(field, entity.fields[field], remote.fields[field]))
      unpromoted.push({ localId: entity.id, remoteId: link.remoteId, differences })
      continue
    }
    const patch: Record<string, Json> = {}
    const expectedBase: Record<string, Json> = {}
    const applied: Record<string, Json> = {}
    const settled: Record<string, Json> = {}
    for (const field of localOwned) {
      const mine = entity.fields[field]
      const agreed = base[field]
      const theirs = remote?.fields[field]
      const key = blockKey({ localId: entity.id, field })
      const blocked = input.blocked.has(key)
      if (remote !== undefined && same(field, mine, theirs)) {
        if (!same(field, mine, agreed)) settled[field] = mine ?? null
        else if (blocked) withdrawals.push({ localId: entity.id, field })
        continue
      }
      if (blocked && (remote === undefined || same(field, theirs, agreed))) {
        if (remote !== undefined) withdrawals.push({ localId: entity.id, field })
        continue
      }
      if (blocked && same(field, theirs, input.blocked.get(key))) continue
      // A newer remote value refreshes the waiting proposal in place; nothing is pushed over it meanwhile.
      if (remote !== undefined && !same(field, theirs, agreed)) {
        proposals.push({ localId: entity.id, remoteId: link.remoteId, field, from: mine ?? null, to: theirs ?? null, remoteVersion: remote.version })
        continue
      }
      if (!same(field, mine, agreed)) {
        patch[field] = mine ?? null
        expectedBase[field] = agreed ?? null
      }
    }
    if (remote !== undefined)
      for (const field of remoteOwned) if (!same(field, remote.fields[field], base[field])) applied[field] = remote.fields[field] ?? null
    if (Object.keys(patch).length > 0) updates.push({ localId: entity.id, remoteId: link.remoteId, patch, expectedBase })
    if (Object.keys(applied).length > 0) applies.push({ localId: entity.id, fields: applied })
    if (Object.keys(settled).length > 0) settles.push({ localId: entity.id, fields: settled })
  }

  const present = new Set(input.local.map(entity => entity.id))
  for (const link of input.links) {
    if (present.has(link.localId) || link.remoteId === null || link.archived) continue
    if (input.outOfScope?.has(link.localId) === true) leftScope.push({ localId: link.localId, remoteId: link.remoteId })
    else if (input.localComplete && link.promoted) archives.push({ localId: link.localId, remoteId: link.remoteId })
  }

  return { creates, updates, archives, applies, proposals, settles, adopts, withdrawals, unpromoted, remoteMissing, leftScope }
}

/**
 * The check an adapter runs just before a write, after reading the entity: only the fields the frozen patch writes are
 * compared with what the patch expected, so an edit to another field (an assignee) is never a conflict. Each conflict
 * becomes a proposal instead of a write.
 */
const conflicts = (input: {
  readonly patch: Fields
  readonly expectedBase: Fields
  readonly current: Fields
  readonly normalizers?: Readonly<Record<string, Normalizer>> | undefined
}): ReadonlyArray<{ readonly field: string; readonly expected: Json; readonly current: Json }> =>
  Object.keys(input.patch).flatMap(field => {
    const expected = input.expectedBase[field]
    const current = input.current[field] ?? null
    if (expected === undefined) return []
    const normalize = input.normalizers?.[field] ?? ((value: Json) => value)
    return canonical(normalize(expected)) === canonical(normalize(current)) ? [] : [{ field, expected, current }]
  })

export const SyncReconcile = { plan, blockKey, conflicts }
