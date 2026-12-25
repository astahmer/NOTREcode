import { Effect, FileSystem, Option, Path, Schema } from 'effect'

/**
 * WH25/WH16 (plans/work/work-hierarchy.md): a landed revision that names no work gets `Work-Item: <id>` trailers from
 * the work the queuing thread is linked to. `landing.enqueue` knows the thread and reads its links; the lander, on
 * another host, rewrites the commits. Between the two the items ride a file beside the ledger
 * (`<state>/work-items/<branch>`), which the lane passes to the gate as `LAND_WORK_ITEMS`, and `carry-change-ids`
 * appends them while it rewrites each replayed commit. A revision that already names an item keeps its own.
 */

/** A work id: 8 characters of Crockford base32, the workstream plugin's `WorkId`. */
const WorkId = Schema.String.check(Schema.isPattern(/^[0-9a-hjkmnp-tv-z]{8}$/u))

const isWorkId = Schema.is(WorkId)

/** The trailer keys that already attribute a revision: the stamp never adds to one that carries either. */
const named = /^Work-(?:Item|Done):[ \t]*\S+[ \t]*$/mu

const envName = 'LAND_WORK_ITEMS'

/**
 * What `workstream.thread` answers, enough of it to name the ids the thread works on: the queue needs no workstream plugin.
 * An ask only written in the thread (`written-in`) is no work of its commits.
 */
const ThreadLinks = Schema.Struct({ nodes: Schema.Array(Schema.Struct({ id: Schema.String, relation: Schema.String })) })
const idsOf = (links: Option.Option<typeof ThreadLinks.Type>): ReadonlyArray<string> =>
  Option.match(links, {
    onNone: () => [],
    onSome: found =>
      found.nodes
        .filter(node => node.relation === 'worked-on')
        .map(node => node.id)
        .filter(isWorkId),
  })

/** A bookmark as one file name and one shell word: `/`, quotes and every other unsafe character escaped. */
const fileName = (branch: string) => encodeURIComponent(branch).replace(/[!'()*]/gu, char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)

const sidecarOf = (input: { readonly join: (...parts: ReadonlyArray<string>) => string; readonly directory: string; readonly branch: string }) =>
  input.join(input.directory, 'work-items', fileName(input.branch))

const write = (items: ReadonlyArray<string>) => [...new Set(items.filter(isWorkId))].map(id => `${id}\n`).join('')

/**
 * What the lander stamps on one queued line, for both entry points (`landing.enqueue`, `landq.sh enqueue`): revisions
 * that name no work get the thread's linked ids, carried by the file beside the ledger; a line every revision of which
 * names its own work, or a thread with no link, leaves no file. A line attributed to nothing still queues, with a
 * warning that says how to link it.
 */
const intake = Effect.fn('fleet queue work stamp')(function* <R>(input: {
  readonly directory: string
  readonly branch: string
  /** The descriptions of the line's revisions, `origin/main..tip`. */
  readonly descriptions: ReadonlyArray<string>
  readonly thread: string | undefined
  /** The ids the thread is linked to; read only when a revision names no work. */
  readonly linked: (thread: string) => Effect.Effect<ReadonlyArray<string>, never, R>
}) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const file = sidecarOf({ join: path.join, directory: input.directory, branch: input.branch })
  const unnamed = input.descriptions.filter(text => !named.test(text)).length
  const linked = unnamed === 0 || input.thread === undefined ? [] : yield* input.linked(input.thread)
  if (unnamed === 0 || linked.length === 0) {
    yield* fs.remove(file, { force: true }).pipe(Effect.ignore)
    if (unnamed === 0) return { workItems: [], warning: null }
    const who = input.thread === undefined ? 'no thread queued it' : `thread ${input.thread} is linked to no work`

    return {
      workItems: [],
      warning: `${String(unnamed)} of ${String(input.descriptions.length)} revisions of ${input.branch} name no work and ${who}, so the recap will list them unattributed. Link the thread with \`workstream.link\` (threadId, nodes) and enqueue again, or add \`Work-Item: <id>\` to the description.`,
    }
  }
  yield* fs.makeDirectory(path.dirname(file), { recursive: true }).pipe(Effect.ignore)
  yield* fs.writeFileString(file, write(linked))

  return { workItems: linked, warning: null }
})

export const WorkStamp = {
  envName,
  isWorkId,
  /** The sidecar file of one branch, under the queue's state directory. */
  file: sidecarOf,
  ThreadLinks,
  /** The work ids a decoded `workstream.thread` answer says the thread works on; none when the answer did not decode. */
  linkedIds: idsOf,
  intake,
  /** True when the description already names an item it advances or finishes. */
  names: (description: string) => named.test(description),
  /** The sidecar's text: one id per line, invalid ids dropped. */
  write,
  read: (text: string): ReadonlyArray<string> => [
    ...new Set(
      text
        .split('\n')
        .map(line => line.trim())
        .filter(isWorkId),
    ),
  ],
  /** The gate's env prefix, `LAND_WORK_ITEMS='l-a=id,id l-b=id' `, or nothing when no branch carries an item. */
  env: (lines: ReadonlyArray<{ readonly branch: string; readonly items: ReadonlyArray<string> }>) => {
    const pairs = lines.filter(line => line.items.length > 0).map(line => `${fileName(line.branch)}=${line.items.filter(isWorkId).join(',')}`)

    return pairs.length === 0 ? '' : `${envName}='${pairs.join(' ')}' `
  },
  /** One branch's items from the env value the gate carries. */
  itemsOf: (value: string, branch: string): ReadonlyArray<string> => {
    const pair = value
      .split(/\s+/u)
      .map(each => each.split('='))
      .find(([key]) => key === fileName(branch))

    return (pair?.[1] ?? '').split(',').filter(isWorkId)
  },
  /**
   * The commit message with `Work-Item:` trailers appended, unless it already names work or there is nothing to add. The
   * trailers join the message's last paragraph when that paragraph is already a trailer block (`Changelog: …`), so git
   * and the recap read them as one block.
   */
  stamp: (message: string, items: ReadonlyArray<string>) => {
    const ids = [...new Set(items.filter(isWorkId))]
    if (ids.length === 0 || named.test(message)) return message
    const body = message.replace(/\n+$/u, '')
    const last = body.slice(body.lastIndexOf('\n\n') + 2)
    const trailerBlock = body.includes('\n\n') && last.split('\n').every(line => /^[A-Z][\w-]*:\s/u.test(line))
    const lines = ids.map(id => `Work-Item: ${id}`).join('\n')

    return `${body}${trailerBlock ? '\n' : '\n\n'}${lines}\n`
  },
} as const
