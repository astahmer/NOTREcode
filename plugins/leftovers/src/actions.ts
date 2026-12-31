import { ContentHash } from '@notrecode/kernel/hash'
import { Clock, FileSystem, Path, Effect } from 'effect'
import {
  type ActionResult,
  type IgnoredFile,
  type Leftover,
  type LeftoverAction,
  type LeftoverDetail,
  type LeftoverPreview,
  LeftoverFailure,
  type PreviewItem,
} from './contracts.ts'
import { CleanupPlan } from './plan.ts'
import { SavedFiles } from './saved.ts'
import { Reasons } from './reason.ts'

/**
 * The receipt and the judgement behind every write, kept out of the plugin's wiring so both can be tested as data.
 * A receipt is built from the same snapshot as the row it came from, which is what lets the panel print the same numbers
 * in both places; the token over its items' stable facts is what a write takes back, so a receipt can never act on a
 * world that moved under it.
 */

/** The facts a token covers: nothing a scan may change without the receipt changing too. */
const stableFacts = (item: Leftover) =>
  [
    item.id,
    item.path ?? '',
    item.removable ? 'r' : 'k',
    Reasons.of(item).join('+'),
    String(item.commits ?? 0),
    String(item.ignoredFiles ?? 0),
    String(item.sizeBytes ?? -1),
    item.detail ?? '',
    item.blocker ?? '',
  ].join(':')

/** One row's part of the token. */
const segmentOf = (item: Leftover, outcome: PreviewItem['outcome']) => `${item.id}:${stableFacts(item)}:${outcome}`

/** One receipt over a selection, by action, from the list as it is now. */
const receiptOf = (input: {
  readonly action: LeftoverAction
  readonly ids: ReadonlyArray<string>
  readonly items: ReadonlyArray<Leftover>
  /** What each kind reported, so a copy under an owner that is off says which plugin to enable. */
  readonly kinds?: ReadonlyArray<{ readonly kind: string; readonly state: string }> | undefined
  /** The person's home, written `~` in the notes. */
  readonly userHome?: string | undefined
}): LeftoverPreview => {
  const byId = new Map(input.items.map(item => [item.id, item]))
  const planned: Array<{ item: Leftover; outcome: PreviewItem['outcome']; note: string | null }> = []
  for (const id of input.ids) {
    const item = byId.get(id)
    if (item === undefined) {
      planned.push({
        item: gone(id),
        outcome: 'skipped',
        note:
          input.kinds?.find(report => report.kind === id.slice(0, id.indexOf(':')))?.state === 'unavailable'
            ? `Enable the plugin that owns ${id.slice(0, id.indexOf(':'))} leftovers, or drop it from leftovers.kinds.`
            : 'Not a current leftover: run leftovers.list again.',
      })
      continue
    }
    planned.push({ item, ...judgeOf(input.action, item, input.userHome) })
  }
  const will = planned.filter(entry => entry.outcome === 'will')
  const blocked = planned.filter(entry => entry.outcome === 'blocked')
  const skipped = planned.filter(entry => entry.outcome === 'skipped')
  const bytes =
    input.action === 'remove' || input.action === 'rescue'
      ? will.reduce<number | null>(
          (sum, entry) => (entry.item.sizeBytes === null || entry.item.sizeBytes === undefined ? sum : (sum ?? 0) + entry.item.sizeBytes),
          null,
        )
      : null
  return {
    action: input.action,
    steps: [input.action],
    items: planned.map(entry => ({
      id: entry.item.id,
      title: entry.item.title,
      path: entry.item.path ?? null,
      outcome: entry.outcome,
      commits: entry.item.commits ?? 0,
      files: entry.item.ignoredFiles ?? 0,
      bytes: entry.item.sizeBytes ?? null,
      note: entry.note,
    })),
    bytes,
    counts: { will: will.length, blocked: blocked.length, skipped: skipped.length },
    // A hash: the receipt shows its items' words itself, and a token is only compared.
    token: ContentHash.long(planned.map(entry => segmentOf(entry.item, entry.outcome)).join('|')),
    blocked: will.length === 0 ? (blocked[0]?.note ?? null) : null,
  }
}

/** One row's answer to an action: whether it will act, and why not. */
interface Judgement {
  readonly outcome: PreviewItem['outcome']
  readonly note: string | null
}

/** An id the list no longer holds: a row the receipt names and never asks the owner about again. */
const gone = (id: string): Leftover => ({
  id,
  kind: id.slice(0, id.indexOf(':')),
  title: id,
  detail: 'No longer listed.',
  since: null,
  removable: false,
  blocker: null,
  owner: null,
  ownerGone: false,
})

/** Whether one action can act on one leftover now, and why not: the one place every write re-checks it. */
const judgeOf = (action: LeftoverAction, item: Leftover, userHome?: string): Judgement => {
  const reasons = Reasons.of(item)
  const commits = item.commits ?? 0
  const files = item.ignoredFiles ?? 0
  const inUse = item.inUse ?? null
  const held = inUse === null ? null : `a session is using it (${inUse.by}${inUse.pid === null ? '' : ` ${inUse.pid}`})`
  switch (action) {
    case 'land':
      if (reasons.includes('unreadable')) return { outcome: 'blocked', note: item.blocker ?? 'Its owner could not read it: read it again first.' }
      if (commits === 0) return { outcome: 'blocked', note: 'It holds no commit to land.' }
      if (held !== null) return { outcome: 'blocked', note: `${held}: land when the turn stops.` }
      return { outcome: 'will', note: null }
    case 'abandon':
      if (reasons.includes('unreadable')) return { outcome: 'blocked', note: item.blocker ?? 'Its owner could not read it: read it again first.' }
      if (commits === 0) return { outcome: 'blocked', note: 'It holds no commit to abandon.' }
      if (held !== null) return { outcome: 'blocked', note: `${held}: abandon when the turn stops.` }
      return { outcome: 'will', note: null }
    case 'rescue':
      if (files === 0) return { outcome: 'blocked', note: 'It holds no ignored file to save.' }
      if (item.path === null || item.path === undefined) return { outcome: 'blocked', note: 'Its folder is already gone.' }
      return { outcome: 'will', note: item.brief ?? null }
    case 'remove':
      if (held !== null) return { outcome: 'blocked', note: `${held}: remove it when the turn stops.` }
      if (reasons.includes('unlanded')) return { outcome: 'blocked', note: `It holds ${commits} commit(s) nothing durable keeps: land or abandon them first.` }
      if (reasons.includes('ignored-files')) return { outcome: 'blocked', note: `It holds ${files} ignored file(s): save them first.` }
      if (reasons.includes('pictures')) return { outcome: 'blocked', note: item.blocker ?? 'It holds files to look at: look at them, then delete it yourself.' }
      if (reasons.includes('unreadable')) return { outcome: 'blocked', note: item.blocker ?? 'Its owner could not read it: remove it after reading it again.' }
      return { outcome: 'will', note: CleanupPlan.savedOf(item, userHome) }
  }
}

/** What a write answers when the receipt it was handed no longer matches the world. */
const staleMessage = 'Nothing was done: something changed after you were asked. Check the list and try again.'

/** The same answer, naming the row that no longer goes as the receipt said, and the files that would have been lost with it. */
const staleOf = (input: {
  readonly expected: string
  readonly action: LeftoverAction
  readonly ids: ReadonlyArray<string>
  readonly items: ReadonlyArray<Leftover>
}): string => {
  const asked = new Set(input.ids)
  const stopped = input.items
    .filter(item => asked.has(item.id))
    .map(item => ({ item, ...judgeOf(input.action, item) }))
    .find(({ item, outcome }) => outcome === 'blocked' && !input.expected.includes(segmentOf(item, outcome)))
  if (stopped === undefined) return staleMessage
  const { item, note } = stopped
  const files = item.ignoredFiles ?? 0
  if (input.action !== 'remove' || files === 0 || !(note ?? '').includes('save them first'))
    return `Nothing was done: “${item.title}” changed after you were asked: ${note ?? 'it cannot be acted on now.'}`
  const them = files === 1 ? 'it' : 'them'

  return `Nothing was deleted, and nothing else was changed. “${item.title}” now holds ${files === 1 ? '1 unsaved file' : `${String(files)} unsaved files`}${item.brief === undefined ? '' : `: ${item.brief}`}. Save ${them}, then try again.`
}

/** What a write answers when the caller is not a person. */
export const refusedToAgent = new LeftoverFailure({
  message: 'only a person may land, abandon, rescue or remove leftovers',
  hint: 'Ask the person at this installation to decide in the Leftovers panel, or run `notre leftovers` themselves.',
})

/** The detail of one leftover from its owner's seam, or the reason the row cannot expand. */
const detailsOf = (
  input: { readonly ids: ReadonlyArray<string>; readonly olderThanDays: number; readonly project: string | null },
  invokeDetail: (input: {
    readonly ids: ReadonlyArray<string>
    readonly olderThanDays: number
    readonly project: string | null
  }) => Effect.Effect<ReadonlyArray<LeftoverDetail>, unknown>,
): Effect.Effect<ReadonlyArray<LeftoverDetail>> =>
  invokeDetail(input).pipe(
    Effect.catch(error =>
      Effect.succeed(
        input.ids.map((id): LeftoverDetail => ({
          id,
          path: null,
          target: null,
          commits: [],
          files: [],
          inUse: null,
          sizeBytes: null,
          error: `Its owner could not list what it holds (${error instanceof Error ? error.message : String(error)}).`.slice(0, 400),
        })),
      ),
    ),
  )

/** Copy the ignored files a leftover holds into `destination`, keeping its relative paths. */
const rescueFiles = (input: {
  readonly fs: FileSystem.FileSystem
  readonly path: Path.Path
  readonly home: string
  readonly id: string
  readonly root: string
  readonly files: ReadonlyArray<IgnoredFile>
  readonly destination: string | undefined
}) =>
  Effect.gen(function* () {
    const stamp = yield* Clock.currentTimeMillis
    const destination = input.destination ?? SavedFiles.folderOf(input.path, { home: input.home, id: input.id, at: stamp })
    yield* input.fs.makeDirectory(destination, { recursive: true })
    const saved = yield* Effect.forEach(
      input.files,
      file =>
        Effect.gen(function* () {
          const to = input.path.join(destination, file.path.replace(/^\/+/u, ''))
          yield* input.fs.makeDirectory(input.path.dirname(to), { recursive: true })
          yield* input.fs.copyFile(input.path.join(input.root, file.path), to)
          const copied = yield* input.fs.stat(to)

          return { path: file.path, to, sizeBytes: Number(copied.size) }
        }),
      { concurrency: 4 },
    )

    return { destination, saved }
  }).pipe(Effect.mapError(leftoverMessage))

const leftoverMessage = (error: unknown): LeftoverFailure =>
  new LeftoverFailure({
    message: error instanceof Error ? error.message : String(error),
    hint: 'Check that the folder still exists and that it can be read, then try again.',
  })

/** One write's per-id answers, in the order asked. */
interface Results {
  readonly results: ReadonlyArray<ActionResult>
}

/** Everything a write did not answer is reported, never assumed done. */
const resultsOf = (ids: ReadonlyArray<string>, answered: ReadonlyMap<string, ActionResult>): Results => ({
  results: ids.map(id => answered.get(id) ?? { id, done: false, message: 'Not a current leftover: run leftovers.list again.' }),
})

const groupIdsByKind = (ids: ReadonlyArray<string>): ReadonlyMap<string, ReadonlyArray<string>> => {
  const groups = new Map<string, Array<string>>()
  for (const id of ids) {
    const kind = id.slice(0, id.indexOf(':'))
    const group = groups.get(kind)
    if (group === undefined) groups.set(kind, [id])
    else group.push(id)
  }
  return groups
}

/** The receipt, the judgement and the bulk helpers the plugin's writes share: one namespace, so a write and its preview agree by construction. */
export class Actions {
  static readonly receiptOf = receiptOf
  static readonly judgeOf = judgeOf
  static readonly staleOf = staleOf
  static readonly detailsOf = detailsOf
  static readonly rescueFiles = rescueFiles
  static readonly resultsOf = resultsOf
  static readonly groupIdsByKind = groupIdsByKind
}
