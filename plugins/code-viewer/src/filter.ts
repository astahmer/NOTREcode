/* oxlint-disable antislop/no-export-bag -- the filter bar's one seam: the panel parses the text, drops a chip and keeps the files with these, and a namespace class would only add a level between the panel and its filter. */
import type { SourceFile } from '@notrecode/workspace/vcs-source-contracts'

/**
 * The tree's filter bar, GitHub's and Linear's query habit: words, and `key:value` tokens that become chips.
 *
 * - `status:added|modified|deleted|renamed|copied` (or its letter `A M D R C`)
 * - `lang:<extension or language>` — `lang:ts` keeps `.ts` files
 * - `path:<part>` — the path holds it
 * - `is:viewed` / `is:unviewed`
 * - `changed:only` — files whose lines changed (a rename or copy with no line changed is left out)
 * - `generated:hide|only` — lockfiles, `*.gen.*`, minified and snapshot files; shown by default
 *
 * A leading `-` negates a token (`-status:deleted`). A bare word matches the path. A token whose key or value the bar does
 * not know is kept as an invalid chip, so a typo shows instead of silently matching nothing.
 */

export const filterKeys = ['status', 'lang', 'path', 'is', 'changed', 'generated'] as const
export type FilterKey = (typeof filterKeys)[number]

export interface FilterToken {
  readonly key: FilterKey | 'text'
  readonly value: string
  readonly negated: boolean
  /** The token as typed, so a chip's remove drops exactly it. */
  readonly raw: string
}

export interface ParsedFilter {
  readonly tokens: ReadonlyArray<FilterToken>
  /** Tokens the bar could not read, as typed, each with the reason. */
  readonly invalid: ReadonlyArray<{ readonly raw: string; readonly reason: string }>
}

/** A status word or its letter, as typed in lower case. */
const statuses = new Map<string, SourceFile['status']>([
  ['added', 'added'],
  ['modified', 'modified'],
  ['deleted', 'deleted'],
  ['renamed', 'renamed'],
  ['copied', 'copied'],
  ['a', 'added'],
  ['m', 'modified'],
  ['d', 'deleted'],
  ['r', 'renamed'],
  ['c', 'copied'],
])

const isKey = (key: string): key is FilterKey => filterKeys.some(known => known === key)

const allowed = {
  status: value => (!statuses.has(value.toLowerCase()) ? 'status is added, modified, deleted, renamed or copied' : null),
  lang: value => (value === '' ? 'lang names an extension, such as lang:ts' : null),
  path: value => (value === '' ? 'path names part of a path' : null),
  is: value => (value === 'viewed' || value === 'unviewed' ? null : 'is is viewed or unviewed'),
  changed: value => (value === 'only' ? null : 'changed is only'),
  generated: value => (value === 'hide' || value === 'only' || value === 'show' ? null : 'generated is hide, show or only'),
} satisfies Readonly<Record<FilterKey, (value: string) => string | null>>

/** The tokens of a filter text, in the order typed. */
export const parseFilter = (text: string): ParsedFilter => {
  const tokens: Array<FilterToken> = []
  const invalid: Array<{ readonly raw: string; readonly reason: string }> = []
  for (const raw of text.split(/\s+/u).filter(word => word !== '')) {
    const negated = raw.startsWith('-') && raw.length > 1
    const body = negated ? raw.slice(1) : raw
    const colon = body.indexOf(':')
    if (colon <= 0) {
      tokens.push({ key: 'text', value: body.toLowerCase(), negated, raw })
      continue
    }
    const key = body.slice(0, colon).toLowerCase()
    const value = body.slice(colon + 1)
    if (!isKey(key)) {
      invalid.push({ raw, reason: `${key}: is not a filter; use ${filterKeys.map(each => `${each}:`).join(' ')}` })
      continue
    }
    const reason = allowed[key](value)
    if (reason !== null) invalid.push({ raw, reason })
    else tokens.push({ key, value: value.toLowerCase(), negated, raw })
  }
  return { tokens, invalid }
}

/** The filter text without one token: a chip's remove. */
export const withoutToken = (text: string, raw: string): string => {
  const words = text.split(/\s+/u).filter(word => word !== '')
  const at = words.indexOf(raw)
  return (at === -1 ? words : [...words.slice(0, at), ...words.slice(at + 1)]).join(' ')
}

const generatedNames = new Set(['pnpm-lock.yaml', 'package-lock.json', 'yarn.lock', 'bun.lockb', 'cargo.lock', 'go.sum', 'poetry.lock', 'flake.lock'])

/** A file a tool wrote rather than a person: a lockfile, `*.gen.*`, a minified bundle or a test snapshot. */
export const isGenerated = (path: string): boolean => {
  const name = (path.split('/').at(-1) ?? '').toLowerCase()
  return (
    generatedNames.has(name) ||
    /\.gen\.[a-z0-9]+$/u.test(name) ||
    /\.min\.(js|css)$/u.test(name) ||
    name.endsWith('.snap') ||
    path.split('/').includes('__snapshots__')
  )
}

const extensionOf = (path: string) => {
  const name = path.split('/').at(-1) ?? ''
  const dot = name.lastIndexOf('.')
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : name.toLowerCase()
}

/** A language name and the extensions it covers, so `lang:typescript` keeps `.tsx` files too. */
const languageAliases = new Map<string, ReadonlyArray<string>>([
  ['typescript', ['ts', 'tsx', 'mts', 'cts']],
  ['javascript', ['js', 'jsx', 'mjs', 'cjs']],
  ['rust', ['rs']],
  ['python', ['py']],
  ['markdown', ['md', 'mdx']],
  ['go', ['go']],
])

const holds = (token: FilterToken, file: SourceFile, viewed: boolean): boolean => {
  const path = file.path.toLowerCase()
  switch (token.key) {
    case 'text':
    case 'path':
      return path.includes(token.value) || (file.oldPath?.toLowerCase().includes(token.value) ?? false)
    case 'status':
      return file.status === statuses.get(token.value)
    case 'lang': {
      const extension = extensionOf(file.path)
      return extension === token.value || (languageAliases.get(token.value)?.includes(extension) ?? false)
    }
    case 'is':
      return token.value === 'viewed' ? viewed : !viewed
    case 'changed':
      return (file.additions ?? 1) + (file.deletions ?? 1) > 0
    case 'generated':
      return token.value === 'only' ? isGenerated(file.path) : token.value === 'hide' ? !isGenerated(file.path) : true
  }
}

/** The files a filter keeps, in the order given. */
export const filterFiles = <F extends SourceFile>(files: ReadonlyArray<F>, filter: ParsedFilter, viewed: (path: string) => boolean): ReadonlyArray<F> =>
  files.filter(file => filter.tokens.every(token => holds(token, file, viewed(file.path)) !== token.negated))
