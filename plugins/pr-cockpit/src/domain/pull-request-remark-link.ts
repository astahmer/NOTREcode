import { ForgeHost } from './forge-repository.ts'
import { PullRequestNumber } from './pull-request.ts'
import { PullRequestTarget } from './pull-request-target.ts'

const KNOWN_HOSTS: ReadonlySet<string> = new Set(['github.com'])

const BASE_PATH = /^\/([^/\s]+)\/([^/\s]+)\/pull\/([1-9]\d*)\/?$/u
const CODE_PATH = /^\/([^/\s]+)\/([^/\s]+)\/pull\/([1-9]\d*)\/(files|changes)\/?$/u
const ANCHOR_FORMS = [
  { pattern: /^issuecomment-([1-9]\d*)$/iu, prefix: 'issuecomment-', use: 'anchor' },
  { pattern: /^pullrequestreview-([1-9]\d*)$/iu, prefix: 'pullrequestreview-', use: 'anchor' },
  { pattern: /^discussion_r([1-9]\d*)$/iu, prefix: 'discussion_r', use: 'anchor' },
  { pattern: /^r([1-9]\d*)$/iu, prefix: 'discussion_r', use: 'line' },
] as const

const numberFrom = (digits: string): number | null => {
  const number = Number(digits)
  return Number.isSafeInteger(number) && number >= 1 ? number : null
}

const canonicalAnchorOf = (text: string, use: (typeof ANCHOR_FORMS)[number]['use']): string | null => {
  for (const form of ANCHOR_FORMS) {
    if (form.use !== use) {
      continue
    }
    const matched = form.pattern.exec(text)
    if (matched === null) {
      continue
    }
    const number = numberFrom(matched[1] ?? '')
    return number === null ? null : `${form.prefix}${number}`
  }
  return null
}

const decodePathPart = (part: string): string | null => {
  try {
    const decoded = decodeURIComponent(part)
    return decoded !== '' && !/[/\\\s]/u.test(decoded) ? decoded : null
  } catch {
    return null
  }
}

const fragmentOf = (hash: string): string | null => {
  try {
    return decodeURIComponent(hash.slice(1))
  } catch {
    return null
  }
}

const anchorOfHash = (hash: string): string | null => {
  if (hash === '' || hash === '#') {
    return null
  }
  const fragment = fragmentOf(hash)
  return fragment === null ? null : canonicalAnchorOf(fragment, 'anchor')
}

const lineAnchorOfHash = (hash: string): string | null => {
  if (hash === '' || hash === '#') {
    return null
  }
  const fragment = fragmentOf(hash)
  return fragment === null ? null : canonicalAnchorOf(fragment, 'line')
}

// oxlint-disable-next-line antislop/no-export-bag -- the remark link parser: remark arrival, the detail panel and params, link presses and the domain tests parse and build remark anchors and pull request links together
export const parseRemarkAnchor = (anchor: string): string | null => canonicalAnchorOf(anchor, 'anchor')

export const remarkAnchorOfUrl = (url: string): string | null => {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return null
  }
  return anchorOfHash(parsed.hash) ?? (CODE_PATH.test(parsed.pathname) ? lineAnchorOfHash(parsed.hash) : null)
}

export interface PullRequestRemarkLink {
  readonly target: PullRequestTarget
  readonly remark: string | null
}

export const parsePullRequestRemarkLink = (address: string): PullRequestRemarkLink | null => {
  let parsed: URL
  try {
    parsed = new URL(address)
  } catch {
    return null
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return null
  }
  if (parsed.username !== '' || parsed.password !== '' || parsed.port !== '') {
    return null
  }
  const host = parsed.hostname.toLowerCase()
  if (!KNOWN_HOSTS.has(host)) {
    return null
  }
  const base = BASE_PATH.exec(parsed.pathname)
  const code = CODE_PATH.exec(parsed.pathname)
  const matched = base ?? code
  if (matched === null) {
    return null
  }
  const owner = decodePathPart(matched[1] ?? '')
  const name = decodePathPart(matched[2] ?? '')
  const number = numberFrom(matched[3] ?? '')
  if (owner === null || name === null || number === null) {
    return null
  }
  const hasHash = parsed.hash !== '' && parsed.hash !== '#'
  let remark: string | null
  if (code !== null) {
    remark = hasHash ? lineAnchorOfHash(parsed.hash) : null
    if (remark === null) {
      return null
    }
  } else {
    remark = hasHash ? anchorOfHash(parsed.hash) : null
    if (hasHash && remark === null) {
      return null
    }
  }
  return {
    target: PullRequestTarget.make({
      host: ForgeHost.make(host),
      repository: `${owner.toLowerCase()}/${name.toLowerCase()}`,
      number: PullRequestNumber.make(number),
    }),
    remark,
  }
}
