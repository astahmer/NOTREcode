import { Schema } from 'effect'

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

/** A bookmark as one file name and one shell word: `/`, quotes and every other unsafe character escaped. */
const fileName = (branch: string) => encodeURIComponent(branch).replace(/[!'()*]/gu, char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)

export const WorkStamp = {
  envName,
  isWorkId,
  /** The sidecar file of one branch, under the queue's state directory. */
  file: (input: { readonly join: (...parts: ReadonlyArray<string>) => string; readonly directory: string; readonly branch: string }) =>
    input.join(input.directory, 'work-items', fileName(input.branch)),
  /** True when the description already names an item it advances or finishes. */
  names: (description: string) => named.test(description),
  /** The sidecar's text: one id per line, invalid ids dropped. */
  write: (items: ReadonlyArray<string>) => [...new Set(items.filter(isWorkId))].map(id => `${id}\n`).join(''),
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
