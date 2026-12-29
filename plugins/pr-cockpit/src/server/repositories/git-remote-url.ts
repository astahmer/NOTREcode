import { Option, Schema } from 'effect'
import { RepositoryRef } from '../../domain/forge-repository.ts'

/** `git@host:owner/name.git`: scp-like SSH syntax, which has no scheme. */
const SCP_LIKE_REMOTE = /^(?:(?<user>[^@/\s]+)@)?(?<host>[^:/\s]+):(?<path>[^/\s].*)$/u

const SSH_SCHEMES = new Set(['ssh:', 'git+ssh:', 'ssh+git:'])
const NETWORK_SCHEMES = new Set(['http:', 'https:', 'git:', ...SSH_SCHEMES])

const decodeRepositoryRef = Schema.decodeUnknownOption(RepositoryRef)

const repositoryFromPath = (host: string, path: string): Option.Option<RepositoryRef> => {
  const segments = path
    .replace(/\.git\/?$/u, '')
    .split('/')
    .filter(segment => segment !== '')
  const name = segments.at(-1)
  if (name === undefined || segments.length < 2) {
    return Option.none()
  }
  return decodeRepositoryRef({ host: host.toLowerCase(), owner: segments.slice(0, -1).join('/'), name })
}

interface RemoteLocation {
  readonly host: string
  readonly path: string
  readonly sshDestination: string | null
}

const looksLikeSshOption = (part: string): boolean => part.startsWith('-')

const sshLocationOf = (user: string, host: string, path: string): Option.Option<RemoteLocation> =>
  [user, host].some(looksLikeSshOption) ? Option.none() : Option.some({ host, path, sshDestination: user === '' ? host : `${user}@${host}` })

const remoteLocationOf = (url: string): Option.Option<RemoteLocation> => {
  const trimmed = url.trim()
  // As git tells them apart: without `://`, `github-work:owner/name` names a host, though it parses as a URL of that scheme.
  if (trimmed.includes('://')) {
    if (!URL.canParse(trimmed)) {
      return Option.none()
    }
    const { protocol, username, hostname, pathname } = new URL(trimmed)
    if (!NETWORK_SCHEMES.has(protocol) || hostname === '') {
      return Option.none()
    }
    return SSH_SCHEMES.has(protocol) ? sshLocationOf(username, hostname, pathname) : Option.some({ host: hostname, path: pathname, sshDestination: null })
  }
  const scpLike = SCP_LIKE_REMOTE.exec(trimmed)?.groups
  return scpLike?.host === undefined || scpLike.path === undefined ? Option.none() : sshLocationOf(scpLike.user ?? '', scpLike.host, scpLike.path)
}

export const parseGitRemoteUrl = (url: string): Option.Option<RepositoryRef> =>
  Option.flatMap(remoteLocationOf(url), ({ host, path }) => repositoryFromPath(host, path))

/**
 * The `user@host` an SSH remote names, in the remote's own case: `ssh` matches the `Host` aliases of its configuration
 * case-sensitively, and a `Match user` block by the user.
 */
export const sshDestinationOfRemoteUrl = (url: string): Option.Option<string> =>
  Option.flatMap(remoteLocationOf(url), location => Option.fromNullishOr(location.sshDestination))
