import { TextKit } from '@notrecode/runtime-contracts/text'
import type { ForkKind, ForkRemote, SyncReason, UpstreamRevision } from './contracts.ts'

/** `git@github.com:a/b.git`, `https://github.com/a/b`, `ssh://git@github.com/a/b.git` → `github.com/a/b`; a path stays a path. */
const repositoryOf = (url: string) =>
  url
    .trim()
    .toLowerCase()
    .replace(/^[a-z+]+:\/\//u, '')
    .replace(/^[^@/]+@/u, '')
    .replace(/^([^/:]+):(?!\/)/u, '$1/')
    .replace(/\/+$/u, '')
    .replace(/\.git$/u, '')

/**
 * What the checkout is, from its remotes (GitHub's fork model): the upstream remote beside another one is a fork; a
 * checkout whose only remote is upstream, or whose origin points at upstream's repository, is a clone; no remote at all is
 * a local checkout. A fork without an upstream remote yet still follows `upstreamUrl` (`fork.fetch` adds it).
 */
/** What the checkout is, and the remote that names upstream in it. */
interface ForkPlace {
  readonly kind: ForkKind
  readonly remote: string
  readonly present: boolean
}

const classify = (input: { readonly remotes: ReadonlyArray<ForkRemote>; readonly upstreamRemote: string; readonly upstreamUrl: string }): ForkPlace => {
  if (input.remotes.length === 0) return { kind: 'local', remote: input.upstreamRemote, present: false }
  const named = input.remotes.find(remote => remote.name === input.upstreamRemote)
  if (named !== undefined) return { kind: input.remotes.length === 1 ? 'clone' : 'fork', remote: named.name, present: true }
  const same = input.remotes.find(remote => repositoryOf(remote.url) === repositoryOf(input.upstreamUrl))
  if (same !== undefined) return { kind: 'clone', remote: same.name, present: true }
  return { kind: 'fork', remote: input.upstreamRemote, present: false }
}

const conventional = /^(?<type>[a-z]+)(?:\((?<scope>[^)]*)\))?(?<breaking>!)?:\s/iu

/** A Conventional Commit subject's kind: a security fix (its type, its scope, a CVE or a fix about a vulnerability) first. */
const kindOf = (subject: string): Pick<UpstreamRevision, 'kind' | 'visible'> => {
  const parts = conventional.exec(subject)?.groups
  const type = parts?.['type']?.toLowerCase() ?? ''
  const scope = parts?.['scope']?.toLowerCase() ?? ''
  const security =
    type === 'security' || scope.split(/[,/ ]/u).includes('security') || /\bCVE-\d{4}-\d+/iu.test(subject) || (type === 'fix' && /vulnerab/iu.test(subject))
  if (security) return { kind: 'security', visible: true }
  if (type === 'feat' || type === 'fix' || type === 'perf') return { kind: type, visible: true }
  return { kind: 'other', visible: parts?.['breaking'] === '!' }
}

const releaseTag = /^v?\d+\.\d+\.\d+(?:[-+][\w.]+)?$/u

/** Only version tags count as releases (`v0.4.0`, `0.4.0-rc.1`). */
const releases = (tags: ReadonlyArray<string>) => tags.filter(tag => releaseTag.test(tag))

/**
 * When to sync (owner round 26): a release upstream tagged, a security fix, or `afterChanges` user-visible changes; each
 * switchable. Nothing is due while the fork is not behind.
 */
const suggest = (input: {
  readonly behind: number
  readonly releases: ReadonlyArray<string>
  readonly security: number
  readonly userVisible: number
  readonly onRelease: boolean
  readonly onSecurity: boolean
  readonly afterChanges: number
}): ReadonlyArray<SyncReason> => {
  if (input.behind === 0) return []
  const [latest] = input.releases
  return [
    ...(input.onSecurity && input.security > 0
      ? [{ kind: 'security' as const, text: `${TextKit.plural({ count: input.security, one: 'security fix' })} landed upstream` }]
      : []),
    ...(input.onRelease && latest !== undefined
      ? [
          {
            kind: 'release' as const,
            text: input.releases.length === 1 ? `Upstream released ${latest}` : `Upstream released ${latest} and ${input.releases.length - 1} more`,
          },
        ]
      : []),
    ...(input.afterChanges > 0 && input.userVisible >= input.afterChanges
      ? [{ kind: 'changes' as const, text: `${TextKit.plural({ count: input.userVisible, one: 'change a person can see' })} landed upstream` }]
      : []),
  ]
}

export class ForkRules {
  static readonly repositoryOf = repositoryOf
  static readonly classify = classify
  static readonly kindOf = kindOf
  static readonly releases = releases
  static readonly suggest = suggest
}
