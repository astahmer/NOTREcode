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
} from './contracts.ts'
import { Receipts } from './receipt.ts'
import { SavedFiles } from './saved.ts'

/**
 * The receipt and the judgement behind every write, kept out of the plugin's wiring so both can be tested as data.
 * A receipt is built from the same snapshot as the row it came from, which is what lets the panel print the same numbers
 * in both places; the token over its items' stable facts is what a write takes back, so a receipt can never act on a
 * world that moved under it.
 */

/** One receipt over a selection. Its token is a hash: the receipt shows its items' words itself, and a token is only compared. */
const receiptOf = (input: Parameters<typeof Receipts.of>[0]): LeftoverPreview => {
  const receipt = Receipts.of(input)

  return { ...receipt, token: ContentHash.long(receipt.token) }
}

/** Whether a caller's token is this receipt's: the hash a preview answered, or the facts the panel froze from its own rows. */
const accepts = (expected: string, receipt: LeftoverPreview): boolean => expected === receipt.token || ContentHash.long(expected) === receipt.token

/** What a write answers when the receipt it was handed no longer matches the world. */
const staleMessage = 'Nothing was done: something changed after you were asked. Check the list and retry.'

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
    .map(item => ({ item, ...Receipts.judgeOf(input.action, item) }))
    .find(({ item, outcome }) => outcome === 'blocked' && !input.expected.includes(Receipts.segmentOf(item, outcome)))
  if (stopped === undefined) return staleMessage
  const { item, note } = stopped
  const files = item.ignoredFiles ?? 0
  if (input.action !== 'remove' || files === 0 || !(note ?? '').includes('save them first'))
    return `Nothing was done: “${item.title}” changed after you were asked: ${note ?? 'it cannot be acted on now.'}`
  const them = files === 1 ? 'it' : 'them'

  return `Nothing was deleted, and nothing else was changed. “${item.title}” now holds ${files === 1 ? '1 unsaved file' : `${String(files)} unsaved files`}${item.brief === undefined ? '' : `: ${item.brief}`}. Save ${them}, then retry.`
}

/** What a write answers when the caller is not a person. */
export const refusedToAgent = new LeftoverFailure({
  message: 'only a person may land, abandon, keep a copy or remove leftovers',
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
    hint: 'Check that the folder still exists and that it can be read, then retry.',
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
  static readonly judgeOf = Receipts.judgeOf
  static readonly accepts = accepts
  static readonly staleOf = staleOf
  static readonly detailsOf = detailsOf
  static readonly rescueFiles = rescueFiles
  static readonly resultsOf = resultsOf
  static readonly groupIdsByKind = groupIdsByKind
}
