import { Download } from '@notrecode/artifacts/download'
import { ArtifactRejected } from '@notrecode/artifacts/contracts'
import { sniffMediaType } from '@notrecode/artifacts/sniff'
import { Effect, Schema } from 'effect'
import { Base64 } from 'effect/encoding'
import type { HttpClient } from 'effect/http'
import { PullRequestRefused } from './pull-request-contracts.ts'
import { PullRequestImageType } from './repository-pull-request-contracts.ts'

/**
 * The pictures a pull request description shows (`vcs.pullRequest.image`). A description is written by anyone, so its
 * addresses choose nothing: a GitHub one is read from GitHub's own hosts without the token, every redirect checked, and
 * the token only ever goes to the forge's API, for a file of the repository that is being read.
 */

/** A file kept in the repository being read, at a commit, branch or tag. */
export interface RepositoryFile {
  readonly _tag: 'File'
  readonly ref: string
  readonly path: string
}

/** A file attached to a GitLab project: its secret folder and its name. */
export interface ProjectUpload {
  readonly _tag: 'Upload'
  readonly secret: string
  readonly name: string
}

/** An address of the forge's API with the credential it takes. */
export interface AuthorizedAddress {
  readonly url: string
  readonly headers: Readonly<Record<string, string>>
}

export interface PullRequestImage {
  readonly mediaType: typeof PullRequestImageType.Type
  readonly base64: string
}

const maxBytes = 10 * 1024 * 1024
const timeoutSeconds = 20

const refused = (message: string) => new PullRequestRefused({ message, hint: 'Open the pull request on its forge to see the picture.' })

const notRead = refused('This picture could not be read from the forge.')
const elsewhere = refused('This picture is not a file of the forge or of this repository, so it is not loaded.')

/** Where GitHub keeps what a description attaches: its CDN hosts, and the bucket an attachment's address redirects to. */
const githubFiles = (url: URL) => url.hostname === 'github.com' || url.hostname.endsWith('.githubusercontent.com')
const githubBucket = 'github-production-user-asset-6210df.s3.amazonaws.com'

/** An https address on the default port, with no credentials written in it. */
const plainHttps = (url: URL) => url.protocol === 'https:' && url.port === '' && url.username === '' && url.password === ''

const parse = (address: string, base?: string): URL | null => (URL.canParse(address, base) ? new URL(address, base) : null)

/** A path's segments, decoded; null when one does not decode. */
const segmentsOf = (pathname: string): ReadonlyArray<string> | null => {
  try {
    return pathname.split('/').filter(Boolean).map(decodeURIComponent)
  } catch {
    return null
  }
}

const same = (left: string, right: string) => left.toLowerCase() === right.toLowerCase()

/** The file of `owner/repo` a GitHub address names, or null for any other address. */
const githubFile = (url: URL, owner: string, repo: string): RepositoryFile | null => {
  const [first = '', second = '', ...rest] = segmentsOf(url.pathname) ?? []
  if (!same(first, owner) || !same(second, repo)) return null
  const place = url.hostname === 'raw.githubusercontent.com' ? rest : rest[0] === 'blob' || rest[0] === 'raw' ? rest.slice(1) : []
  const [ref, ...path] = place
  return ref === undefined || path.length === 0 ? null : { _tag: 'File', ref, path: path.join('/') }
}

/** The attached file or repository file of `project` a GitLab address names; `/uploads/…` is relative to the project. */
const gitlabFile = (address: string, web: string, project: string): RepositoryFile | ProjectUpload | null => {
  const url = parse(address.startsWith('/uploads/') ? `${web}/${project}${address}` : address, `${web}/`)
  const root = parse(`${web}/`)
  if (url === null || root === null || url.origin !== root.origin || !url.pathname.startsWith(root.pathname)) return null
  const segments = segmentsOf(url.pathname.slice(root.pathname.length)) ?? []
  const own = project.split('/')
  // `/-/project/<id>/uploads/…` is how GitLab writes a new attachment; the API still reads it from this project alone.
  const numbered = segments[0] === '-' && segments[1] === 'project' ? segments.slice(3) : null
  const rest = numbered ?? (own.every((part, index) => same(part, segments[index] ?? '')) ? segments.slice(own.length) : [])
  const [kind, secret, name] = rest
  if (kind === 'uploads' && secret !== undefined && name !== undefined && rest.length === 3) return { _tag: 'Upload', secret, name }
  if (numbered !== null || rest[0] !== '-' || (rest[1] !== 'raw' && rest[1] !== 'blob')) return null
  const [ref, ...path] = rest.slice(2)
  return ref === undefined || path.length === 0 ? null : { _tag: 'File', ref, path: path.join('/') }
}

const isPicture = Schema.is(PullRequestImageType)

const download = (input: {
  readonly url: URL
  readonly http: HttpClient.HttpClient
  readonly allowed: (url: URL) => boolean
  readonly maxRedirects: number
  readonly headers?: Readonly<Record<string, string>>
}): Effect.Effect<PullRequestImage, PullRequestRefused> =>
  Download.fetchUrl({
    url: input.url,
    http: input.http,
    headers: input.headers,
    maxBytes,
    maxRedirects: input.maxRedirects,
    fetchTimeoutSeconds: timeoutSeconds,
    guardUrl: url =>
      input.allowed(url) ? Effect.void : Effect.fail(new ArtifactRejected({ reason: 'blocked-url', message: elsewhere.message, hint: elsewhere.hint })),
    name: undefined,
    mediaType: undefined,
  }).pipe(
    // The download's own words name an artifact and its settings, which mean nothing on this page.
    Effect.mapError(error =>
      error.reason === 'too-large' ? refused('This picture is over 10 MB, so it is not loaded.') : error.reason === 'blocked-url' ? elsewhere : notRead,
    ),
    Effect.flatMap(({ bytes }) => {
      const mediaType = sniffMediaType({ bytes })
      return isPicture(mediaType)
        ? Effect.succeed({ mediaType, base64: Base64.encode(bytes) })
        : Effect.fail(refused('This file is not a PNG, JPEG, GIF or WebP picture, so it is not drawn.'))
    }),
  )

/** A file read with the token: from the API's own address, and no redirect is followed. */
const authorized = (http: HttpClient.HttpClient, address: AuthorizedAddress) => {
  const url = parse(address.url)
  return url === null ? Effect.fail(notRead) : download({ url, http, headers: address.headers, allowed: () => true, maxRedirects: 0 })
}

export const PullRequestImages = {
  github: (input: {
    readonly address: string
    readonly owner: string
    readonly repo: string
    readonly http: HttpClient.HttpClient
    readonly fileRequest: (file: RepositoryFile) => Effect.Effect<AuthorizedAddress, PullRequestRefused>
  }): Effect.Effect<PullRequestImage, PullRequestRefused> => {
    const url = parse(input.address)
    if (url === null || !plainHttps(url) || !githubFiles(url)) return Effect.fail(elsewhere)
    // `/blob/` is GitHub's page about a file; `/raw/` is the file.
    const file = githubFile(url, input.owner, input.repo)
    if (url.hostname === 'github.com') url.pathname = url.pathname.replace(/^(\/[^/]+\/[^/]+)\/blob\//u, '$1/raw/')
    const anonymous = download({
      url,
      http: input.http,
      allowed: hop => plainHttps(hop) && (githubFiles(hop) || hop.hostname === githubBucket),
      maxRedirects: 3,
    })
    // A private repository answers an anonymous read with 404.
    return file === null
      ? anonymous
      : anonymous.pipe(Effect.catch(() => input.fileRequest(file).pipe(Effect.flatMap(address => authorized(input.http, address)))))
  },
  gitlab: (input: {
    readonly address: string
    readonly project: string
    readonly apiBase: string
    readonly http: HttpClient.HttpClient
    readonly fileRequest: (file: RepositoryFile | ProjectUpload) => Effect.Effect<AuthorizedAddress, PullRequestRefused>
  }): Effect.Effect<PullRequestImage, PullRequestRefused> => {
    const file = gitlabFile(input.address, input.apiBase.replace(/\/+$/u, '').replace(/\/api\/v4$/u, ''), input.project)
    return file === null ? Effect.fail(elsewhere) : input.fileRequest(file).pipe(Effect.flatMap(address => authorized(input.http, address)))
  },
}
