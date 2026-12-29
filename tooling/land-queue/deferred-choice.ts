import { links } from '@notrecode/integration-queue/lander-selection'
import { type DeferredKind, SystemDeferred } from './system-deferred.ts'

/**
 * Which left-out files the after-push list keeps (`system-plan-main.ts defer`). Every left-out system file stays; of the
 * other left-out files, the closest `unitLimit` stay and the rest are named as skipped. The cap always holds; the
 * setting only decides whether the unlinked unit files compete for those places. Lives beside the runner, not in it: the
 * runner (`system-deferred.ts`) is copied into an installed tool folder without the integration-queue package beside it.
 */

export const unitLimit = 300

export interface CutEntry {
  readonly kind: DeferredKind
  readonly file: string
  /** The selector's reason for a linked file, as `linked.unrun` writes it. */
  readonly reason?: string
  /** From `direct.unrun` or `moved.untested`: the line's own direct tests or likely reds. */
  readonly direct?: boolean
}

export interface DeferredChoice {
  readonly kept: ReadonlyArray<{ readonly kind: DeferredKind; readonly file: string }>
  readonly skipped: ReadonlyArray<string>
}

const packageOf = (file: string) => file.split('/').slice(0, 2).join('/')
const reasonKind = (reason: string | undefined) => (reason ?? '').split(' ')[0] ?? ''
const isManifest = (path: string) => path.split('/').at(-1) === 'package.json'
const namedPaths = (reason: string) => reason.slice('traced '.length).split(', ')
const isSystem = (entry: CutEntry) => entry.kind === 'own' || entry.kind === 'cut' || entry.kind === 'reached' || entry.file.endsWith('.system.test.ts')

/** The rank of a left-out unit file: lower is closer to the change. */
const closeness = (entry: CutEntry, changedPackages: ReadonlySet<string>) => {
  const reason = entry.reason ?? ''
  if (entry.direct === true || reason === 'failed an earlier gate' || reason.startsWith('failed an earlier gate ')) return 0
  const kind = reasonKind(reason)
  if (kind === 'joins' || kind === 'changed') return 1
  if (kind === 'traced' && namedPaths(reason).some(path => !isManifest(path))) return 2
  if (kind === 'probed') return 3
  if (changedPackages.has(packageOf(entry.file))) return 4
  if (kind === 'traced') return 5
  const linkRank = links.indexOf(kind)
  if (linkRank >= 0) return 6 + linkRank

  return 100
}

/**
 * Every left-out system file and the closest `unitLimit` other left-out files, in closeness order, with the rest named as
 * skipped. Ties keep the existing kind order (the order `cut_files_build` always wrote).
 */
export const chooseDeferred = (input: { readonly files: ReadonlyArray<CutEntry>; readonly changed?: ReadonlyArray<string> }): DeferredChoice => {
  const rankKind = (kind: DeferredKind) => SystemDeferred.kinds.indexOf(kind)
  const ordered = input.files
    .map((entry, index) => ({ entry, index }))
    .toSorted((a, b) => rankKind(a.entry.kind) - rankKind(b.entry.kind) || a.index - b.index)
    .map(({ entry }) => entry)
  const seen = new Set<string>()
  const unique: Array<CutEntry> = []
  for (const entry of ordered) {
    if (seen.has(entry.file)) continue
    seen.add(entry.file)
    unique.push(entry)
  }
  const system = unique.filter(isSystem)
  const changedPackages = new Set((input.changed ?? []).map(packageOf))
  const unit = unique
    .filter(entry => !isSystem(entry))
    .map((entry, index) => ({ entry, index, rank: closeness(entry, changedPackages) }))
    .toSorted((a, b) => a.rank - b.rank || a.index - b.index)
    .map(({ entry }) => entry)
  const kept = [...system.map(({ kind, file }) => ({ kind, file })), ...unit.slice(0, unitLimit).map(({ kind, file }) => ({ kind, file }))]
  const skipped = unit.slice(unitLimit).map(entry => entry.file)

  return { kept, skipped }
}
