/* oxlint-disable antislop/no-export-bag -- the `source` link parameter's one seam: write, read and name a source, used by the panel, the link builder and the opener alike. */
import { CodeSource } from '@notrecode/workspace/vcs-source-contracts'
import { Match, Option, Schema } from 'effect'

/**
 * A source as one compact URL value, so a viewer link stays readable and a person can type one:
 *
 * - `changeset:<thread>` — a thread's changes
 * - `rev:<revision>` — one revision against its first parent
 * - `range:<from>..<to>` — what `to` changed since it forked from `from`
 * - `pr:<number>` — a pull request
 * - `file:<revision>:<path>` — one file at a revision
 *
 * followed by any of `;root=<folder>`, `;thread=<thread>` and `;remote=<remote>`. A value escapes `%`, `;` and `:` (and
 * `.` inside a range's two ends) as `%XX`, so a revset such as `main..@` survives as one end of a range.
 */

const hexOf = (char: string) => `%${char.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`
const escape = (text: string) => text.replace(/[%;:]/gu, hexOf)
/** A range's end also escapes `.`, so its `..` is the one separator. */
const escapeEnd = (text: string) => text.replace(/[%;:.]/gu, hexOf)

/** Undoes `escape` only: any other `%` stays as it is, so a hand-typed value never fails to read. */
const unescape = (text: string) => text.replace(/%([0-9A-Fa-f]{2})/gu, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)))

const decodeSource = Schema.decodeUnknownOption(CodeSource)

/** The compact text of a source; `decode(encode(source))` gives it back. */
export const encodeSource = (source: CodeSource): string => {
  const head = Match.valueTags(source, {
    ChangeSet: each => `changeset:${escape(each.thread)}`,
    Revision: each => `rev:${escape(each.revision)}`,
    Range: each => `range:${escapeEnd(each.from)}..${escapeEnd(each.to)}`,
    PullRequest: each => `pr:${each.number}`,
    File: each => `file:${escape(each.revision)}:${escape(each.path)}`,
  })
  const extras = [
    source.root === undefined ? '' : `;root=${escape(source.root)}`,
    source._tag !== 'ChangeSet' && source.thread !== undefined ? `;thread=${escape(source.thread)}` : '',
    source._tag === 'PullRequest' && source.remote !== undefined ? `;remote=${escape(source.remote)}` : '',
  ]
  return head + extras.join('')
}

/** The source a compact text names, or none when it names nothing the viewer can read. */
export const decodeSourceText = (text: string): Option.Option<CodeSource> => {
  const [head = '', ...extras] = text.trim().split(';')
  const options: Record<string, string> = {}
  for (const extra of extras) {
    const at = extra.indexOf('=')
    if (at <= 0) return Option.none()
    options[extra.slice(0, at)] = unescape(extra.slice(at + 1))
  }
  const colon = head.indexOf(':')
  if (colon <= 0) return Option.none()
  const kind = head.slice(0, colon)
  const body = head.slice(colon + 1)
  const locator = { ...(options.root === undefined ? {} : { root: options.root }), ...(options.thread === undefined ? {} : { thread: options.thread }) }
  const candidate = (() => {
    switch (kind) {
      case 'changeset':
        return { _tag: 'ChangeSet', thread: unescape(body), ...(options.root === undefined ? {} : { root: options.root }) }
      case 'rev':
        return { _tag: 'Revision', ...locator, revision: unescape(body) }
      case 'range': {
        const parts = body.split('..')
        return parts.length === 2 ? { _tag: 'Range', ...locator, from: unescape(parts[0] ?? ''), to: unescape(parts[1] ?? '') } : null
      }
      case 'pr':
        return /^\d+$/u.test(body)
          ? { _tag: 'PullRequest', ...locator, number: Number(body), ...(options.remote === undefined ? {} : { remote: options.remote }) }
          : null
      case 'file': {
        const at = body.indexOf(':')
        return at <= 0 ? null : { _tag: 'File', ...locator, revision: unescape(body.slice(0, at)), path: unescape(body.slice(at + 1)) }
      }
      default:
        return null
    }
  })()
  return candidate === null ? Option.none() : decodeSource(candidate)
}

/** What a person reads for a source in a title or a tab: the thread's title (or `Changes`), `main..@`, `Pull request #12`, `src/a.ts @ main`. */
export const describeSource = (source: CodeSource, threadTitle = ''): string =>
  Match.valueTags(source, {
    ChangeSet: () => (threadTitle.trim() === '' ? 'Changes' : threadTitle),
    Revision: each => each.revision,
    Range: each => `${each.from}..${each.to}`,
    PullRequest: each => `Pull request #${each.number}`,
    File: each => `${each.path} @ ${each.revision}`,
  })
